/**
 * dsh-court · protocol.js —— 职官、职权、提示词与文书解析
 *
 * 制度依据（原始文献，详见 docs/history-sansheng-liubu.md）：
 *  · 严耕望《唐代文化约论》：「凡有政事，先由中书取旨撰拟诏敕，付门下审覆，再下尚书施行。」
 *  · 《唐六典·卷二》：「吏部尚书一人，正三品……掌天下官吏选授、勋封考课之政令。」
 *  · 《唐六典·卷二》（铨选文书流程）：「乃上门下省，给事中读，黄门侍郎省，侍中审，然后进甲以闻。」
 *  · 顾炎武《日知录》：「唐制：凡诏敕皆经门下省，事有不便，得以封还，而给事中有驳正违失之掌，著于《六典》。」
 *  · 《资治通鉴》卷一九三（贞观三年）：「中书、门下，机要之司，诏敕有不便者，皆应论执。」
 *  · 钱穆《中国历代政治得失》：门下反对诏书，「即将原诏书批注送还，称为『涂归』」。
 *
 * 本文件是纯数据 + 纯函数，零外部依赖（只 import 同目录的 doctrine.js：作业条规）。
 */

import { doctrineBlock, doctrineLine } from './doctrine.js'

/* ───────────────────────── 权力线（谁决定什么） ───────────────────────── */

export const POWER_LINES = {
  emperor: {
    office: '皇帝',
    power: '最终裁决权（画敕/御批）',
    duty: '受奏疏、定取舍、可否决；但依制度不能绕过中书门下直接成敕。',
    limit: '不经中书、门下，不成其为敕（「不经凤阁鸾台，何名为敕」）。',
  },
  taizi: {
    office: '太子（分拣官）',
    // 参照 cft0808/edict 的「太子分拣」：闲聊直接回，旨意才建朝议——省下一整场朝议的开销
    power: '分拣权（受理 / 不必开朝）',
    duty: '接旨先分拣：闲谈、寒暄、问一句就答的，直接回复不必开朝；确是旨意的，提炼标题、目标与验收口径再移交中书省。',
    limit: '只分拣不拟敕、不办案；不得改变皇帝的意图，也不得替中书省拆解任务。',
  },
  zhongshu: {
    office: '中书省（中书令 / 中书舍人）',
    power: '出令权（取旨拟敕）',
    duty: '承接旨意，撰拟诏敕，把「要什么」分解成可执行的敕令。',
    limit: '所拟仅是敕草，未经门下审覆不得下行。',
  },
  menxia: {
    office: '门下省（侍中 / 给事中）',
    power: '审覆权与封驳权（封还 / 涂归）',
    duty: '审读敕草，可准奏，也可封驳驳回并附涂改意见，退回中书重拟。',
    limit: '只审不办；不得代为拟敕，只能驳与议。',
  },
  shangshu: {
    office: '尚书省（尚书令 / 左右仆射 / 都省）',
    power: '奉行权与勾检稽核权',
    duty: '承接已审定的敕令，分派六部施行，稽核进度，覆核成果，汇总奏疏。',
    limit: '不得改敕；执行中发现敕令不可行，须覆奏请旨，不得擅自变更。',
  },
  liubu: {
    office: '六部（尚书 / 侍郎 / 二十四司）',
    power: '执行权（在本部职权范围内办事）',
    duty: '按敕令办案，出具证据与交付物，如实回报成败与遗留。',
    limit: '越部办事须覆奏；不得自开朝议（防止递归）。',
  },
  yushitai: {
    office: '御史台（台院 / 殿院 / 察院）',
    power: '独立监察权（弹劾 / 按劾）',
    duty: '不属六部，独立稽察六部办案的虚实：造假、越权、未验证、擅改敕令者弹劾。',
    limit: '只察不办，不得代六部执行。',
  },
};

/* ───────────────────────── 状态机（参照 cft0808/edict 的九态流转，本插件另加 Blocked，共 10 键） ───────────────────────── */

/**
 * 朝议生命周期状态机。参照 cft0808/edict（三省六部·OpenClaw）的
 * `_STATE_FLOW`：Pending → Taizi → Zhongshu → Menxia → Assigned → Doing → Review → Done，
 * 外加封驳退回（Menxia→Zhongshu）、阻滞（Blocked）、中止（Cancelled）。
 *
 * 与 edict 的差别（诚实标注）：edict 是常驻多 Agent 服务，状态转移靠看板 API + 定时派发；
 * 本插件跑在 DSH 的 subagents 原语上，一场朝议即一次函数调用链，故状态机用于
 * **校验 + 观测 + 停滞处理**（重试 / 升级 / 回滚），不做跨进程的派发。
 */
export const STATE_FLOW = {
  Pending: { cn: '待处理', who: '皇帝', next: 'Taizi' },
  Taizi: { cn: '太子分拣', who: '太子', next: 'Zhongshu' },
  Zhongshu: { cn: '中书拟敕', who: '中书省', next: 'Menxia' },
  Menxia: { cn: '门下审覆', who: '门下省', next: 'Assigned' },
  Assigned: { cn: '尚书派工', who: '尚书省', next: 'Doing' },
  Doing: { cn: '六部办案', who: '六部（二十四司承差）', next: 'Review' },
  Review: { cn: '台省覆核', who: '御史台 ∥ 尚书都省', next: 'Done' },
  Done: { cn: '退朝', who: '皇帝', next: null },
  Blocked: { cn: '阻滞', who: '—', next: null },
  Cancelled: { cn: '中止', who: '皇帝', next: null },
};

/** 合法流转边（from → to）。'*' 表示任意状态。 */
export const STATE_EDGES = [
  ['Pending', 'Taizi', '下旨'],
  // 未设太子分拣时（taizi:false）敕令直达中书省；少了这条边，整场朝议的状态机会空转在 Pending
  // （真实朝议的礼部覆核实测抓到：taizi:false 时 4 次流转全被拒，state 一直是 Pending）
  ['Pending', 'Zhongshu', '下旨：未设太子分拣，直达中书省'],
  ['Taizi', 'Zhongshu', '分拣：确认是旨意，移交中书省'],
  ['Taizi', 'Cancelled', '分拣：闲谈而已，不必开朝（直接回复）'],
  ['Zhongshu', 'Menxia', '敕草提交门下省审覆'],
  ['Menxia', 'Zhongshu', '封驳：退回中书重拟'],
  ['Menxia', 'Assigned', '准奏：敕令下行'],
  ['Assigned', 'Doing', '都省派工，分派六部（各部再下发二十四司）'],
  ['Doing', 'Review', '六部办案结束，进入台省覆核'],
  ['Review', 'Done', '奏疏已成，退朝'],
  // 预留边：御批驳回再议。当前实现只把朱批答案记进 rescript.note，**没有自动退回重审的路径**
  // （真实朝议的刑部覆核抓到这条「口径超实」，已如实标注，不假称已实现）。
  ['Review', 'Menxia', '御批驳回再议：退回门下重审（预留边，暂无自动路径）'],
  ['*', 'Blocked', '停滞 / 阻滞'],
  ['Blocked', '*', '恢复：回到阻滞前的状态'],
  ['*', 'Cancelled', '散朝 / 叫停'],
];

/** 状态中文名（面板与回执用）。 */
export const stateCn = (s) => (STATE_FLOW[s] && STATE_FLOW[s].cn) || s || '—';

/**
 * 是否允许 from → to。
 * Blocked 特殊：任何状态都可进 Blocked，Blocked 只能回到进它之前那个状态（run.blockedFrom）。
 */
export function canTransition(from, to, blockedFrom) {
  const f = from || 'Pending';
  if (f === to) return true;
  // 通配边必须**逐个目标**匹配：EDGES 里同时有 ['*','Blocked'] 与 ['*','Cancelled']，
  // 早先遇到前一条就 return，会让 Blocked→Cancelled 永远被判非法（阻滞中的朝议散不掉）。
  // 因此先按精确边判定，再单独处理两条通配目标。
  for (const [a, b] of STATE_EDGES) {
    if (a === '*' || b === '*') continue;
    if (a === f && b === to) return true;
  }
  if (to === 'Blocked') return true;                    // 任何状态都可进阻滞
  if (to === 'Cancelled') return true;                  // 任何状态都可散朝/叫停
  if (f === 'Blocked') return to === blockedFrom;       // 阻滞只能回到进它之前的状态
  return false;
}

/** 从某状态出发可去的状态（面板据此渲染时间线与合法操作）。 */
export function nextStates(from, blockedFrom) {
  const f = from || 'Pending';
  const out = [];
  for (const [a, b] of STATE_EDGES) {
    if (a === f && !out.includes(b)) out.push(b);
    else if (a === '*' && b === 'Cancelled' && !out.includes('Cancelled')) out.push('Cancelled');
    else if (a === '*' && b === 'Blocked' && f !== 'Blocked' && !out.includes('Blocked')) out.push('Blocked');
    else if (a === 'Blocked' && b === '*' && f === 'Blocked' && blockedFrom && !out.includes(blockedFrom)) out.push(blockedFrom);
  }
  return out;
}

/* ───────────────────────── 旨库（圣旨模板，参照 edict 的「旨库」） ───────────────────────── */

/**
 * 旨库模板：一行一条，面板给「复制」按钮，用户贴进对话即可下旨。
 * 参照 cft0808/edict 的 9 个预设模板（周报/代码审查/API 设计/竞品分析…），
 * 换成「一件大事交给朝堂办」的九种常见口径。
 */
export const EDICT_TEMPLATES = [
  { id: 'health-check', name: '全面体检', edict: '给 {目录} 做一次全面体检：找出真实缺陷并按优先级修复，跑通既有测试。', context: '只修真实缺陷，不做无关重构；每处改动要留下可复现的命令与输出。' },
  { id: 'code-review', name: '代码审查', edict: '审查 {文件/目录} 的实现质量与边界条件，列出问题清单并逐条给出可验证的修法。', context: '按严重度排序；能用反例证伪的，给出反例。' },
  { id: 'feature', name: '功能落地', edict: '在 {项目} 中实现 {功能}：接口、实现、测试、文档一并到位。', context: '先读现有约定再动手；改动尽量小且可回滚。' },
  { id: 'bug-hunt', name: '疑难排障', edict: '定位并修复 {现象}：给出根因证据（日志/最小复现），修好后证明不再复现。', context: '禁止只改表象；根因未定前不要批量改动。' },
  { id: 'refactor', name: '结构改造', edict: '重构 {模块} 的结构：{目标}，行为保持不变且测试全绿。', context: '分步提交，每步都能回退；不要顺手改无关代码。' },
  { id: 'perf', name: '性能优化', edict: '为 {对象} 做性能分析与优化：给出优化前后可复现的测量数据。', context: '先测后改；没有数据的优化不算成果。' },
  { id: 'docs', name: '文档补齐', edict: '为 {项目} 补齐 {文档类型}：{范围}，并核对与代码实际行为一致。', context: '以代码为准，不许照着愿望写文档。' },
  { id: 'research', name: '并行调研', edict: '并行调研 {N 个方向}，给出对比结论与推荐方案。', context: '每个方向给出信息来源与不确定性，不要编造数据。' },
  { id: 'release', name: '发布准备', edict: '为 {版本} 做发布准备：变更清单、迁移说明、回滚方案、发布前检查。', context: '回滚方案必须可执行并验证过。' },
];

/* ───────────────────────── 六部（执行线） ───────────────────────── */

/**
 * 每部：史实职掌 → 现代职能映射 → 工具权限。
 * `source` 为制度史依据（可视化面板与提示词都会带上，用于约束模型不要越权）。
 */
export const MINISTRIES = [
  {
    id: 'li',
    name: '吏部',
    ranks: '尚书（正三品）·侍郎（正四品上）·四司：吏部司、司封、司勋、考功',
    duty: '掌天下官吏选授、勋封考课之政令（《唐六典》卷二）',
    modern: '人员与编排：角色分工、职责边界、协作协议、验收标准（考课「四善二十七最」）',
    focus: '谁来做、怎么分工、接口契约是否写清、验收标准是否可判',
    source: '《唐六典·卷二》：「吏部尚书一人，正三品……掌天下官吏选授、勋封考课之政令。」',
    tools: ['read', 'write', 'edit', 'glob', 'grep'],
  },
  {
    id: 'hu',
    name: '户部',
    ranks: '尚书·侍郎·四司：户部司、度支、金部、仓部',
    duty: '掌天下户口井田之政令，度支国用、金宝仓储',
    modern: '资源与成本：预算、耗时、token/磁盘开销、依赖与配额、可持续性',
    focus: '代价是否清楚、是否会失控、依赖是否齐备、有无更省的路径',
    source: '《唐六典·卷三》户部尚书掌天下户口、井田之政令；度支掌国用。',
    tools: ['read', 'glob', 'grep', 'pwsh'],
  },
  {
    id: 'li2',
    name: '礼部',
    ranks: '尚书·侍郎·四司：礼部司、祠部、膳部、主客',
    duty: '掌礼仪、祭祀、贡举、蕃客之事',
    modern: '对外与文档：对外接口、README/文档、命名与体例、兼容与承诺、对外话术',
    focus: '别人能不能照着用、体例是否统一、对外承诺是否兑现',
    source: '《唐六典·卷四》礼部掌天下礼仪、贡举之政令。',
    tools: ['read', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch'],
  },
  {
    id: 'bing',
    name: '兵部',
    ranks: '尚书·侍郎·四司：兵部司、职方、驾部、库部',
    duty: '掌天下武官选授、军籍、军械、驿传之政令',
    modern: '攻坚与执行：构建、运行、测试、调试、修复、落地（含命令验证）',
    focus: '能不能真跑起来、失败怎么修、是否留下可复现的命令与输出',
    source: '《唐六典·卷五》兵部掌天下武官选授及地图、车马、甲械之政令。',
    tools: ['read', 'write', 'edit', 'glob', 'grep', 'pwsh'],
  },
  {
    id: 'xing',
    name: '刑部',
    ranks: '尚书·侍郎·四司：刑部司、都官、比部、司门',
    duty: '掌天下刑法及徒隶、勾覆、关禁之政令',
    modern: '审查与校验：安全、边界、反例、回归风险、合规、证据链与复核',
    focus: '有没有反例能证伪、边界在哪、结论有无证据、会不会误伤既有功能',
    source: '《唐六典·卷六》刑部掌天下刑法及徒隶、勾覆、关禁之政令。',
    tools: ['read', 'glob', 'grep', 'pwsh'],
  },
  {
    id: 'gong',
    name: '工部',
    ranks: '尚书·侍郎·四司：工部司、屯田、虞部、水部',
    duty: '掌天下百工、屯田、山泽之政令（土木工役、水利）',
    modern: '工程与实现：代码实现、结构调整、文件落地、机械性改造与批处理',
    focus: '改动是否最小且到位、是否留下可维护的结构、有无半成品',
    source: '《唐六典·卷七》工部掌天下百工、屯田、山泽之政令。',
    tools: ['read', 'write', 'edit', 'glob', 'grep', 'pwsh'],
  },
];

/** 独立监察线：御史台（不属六部，与三省并行） */
export const CENSORATE = {
  id: 'yushitai',
  name: '御史台',
  ranks: '御史大夫·御史中丞·台院/殿院/察院',
  duty: '掌以刑法典章纠正百官之罪恶（《唐六典》卷十三）',
  modern: '独立稽察：抽检六部产出虚实、识别造假与越权、核验证据是否可复现',
  source: '《唐六典》卷十三《御史台》独立成卷，不隶六部。',
  tools: ['read', 'glob', 'grep'],
};

/**
 * 内侍监（御前计度线，v0.6.0 新增）：审查 token、限制 token 的岗位——**直接与皇帝、太子对接**。
 *
 * 为什么用这个名字（用户指定，名字取自古籍）：内侍省是御前近侍，掌「在内侍奉、出入宫掖、
 * 宣传制令」，长官内侍监从三品——正是「御前用度由谁盯着、超了由谁奏止」的那个位置。
 *
 * 史料两条并记（不把后置之官硬塞进《唐六典》）：
 *  · 《唐六典》卷十二·内侍省：开元时内侍省长官为「内侍四人，从四品上」，掌在内供奉、宣传制令；
 *  · 《新唐书》卷四七《百官二》内侍省：「内侍监二人，从三品」——内侍监之为长官，系天宝十三载所置（高力士）。
 * 本插件按后者取「内侍监」为官称，取其「御前传宣 + 计度用度」之意。
 *
 * 工程口径：内侍监**不派 agent**（计度是算术，不是问对——再拉一个 LLM 来数 token 本身就是靡费）：
 * 数字取 DSH 的 tokenUsage 会话投影（ctx.sessionProjections）实测值，取不到就如实记「未报」，
 * 不估算、不编数。位置在干线上「皇帝 → 内侍监 → 太子」之间：御前计度，先于分拣。
 */
export const COMPTROLLER = {
  id: 'neishijian',
  scope: 'neishijian',
  name: '内侍监',
  head: '内侍监',
  rank: '从三品',
  power: '传宣·计度',
  modern: 'token 计度与限额：掌御前用度之数，量入为出、超则奏止（数字取 token 计实测，不估算）；额度可调（运行中加/减皆可）、各部立红线，可用额度跌破红线即上奏皇帝与内侍监；散场后照原旨重开的场次，历次用度并账呈报',
  duty: '掌在内侍奉、出入宫掖、宣传制令（御前用度之数归其计度）',
  source: '《新唐书》卷四七《百官二》内侍省「内侍监二人，从三品」；《唐六典》卷十二·内侍省条（见 README 说明）',
};

/** token 数的可读写法（1234 → 1.2k，1234567 → 1.23M）。 */
export function fmtTokens(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v < 1000) return String(v);
  if (v < 1000000) return (v / 1000).toFixed(v < 10000 ? 1 : 0) + 'k';
  return (v / 1000000).toFixed(2) + 'M';
}

/**
 * 时刻的短写法（HH:MM，本地时区）——奏文要标「立案于几时」（v0.9.0）。
 * 实测口径差（审计抓到）：奏文是**立案时刻**的快照，结账段是**当前账**，
 * 两条并列而数字不同（已用 277k／可用 4.72M 对 可用 4.66M）——不标时刻就容易读成自相矛盾。
 */
export function clockOf(at) {
  const d = new Date(Number(at) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 数值表归一：Map / 普通对象都吃（引擎内部用 Map，快照与存档用普通对象）。 */
export function asNumMap(v) {
  if (v instanceof Map) return new Map(v);
  return new Map(Object.entries(v || {}));
}

/**
 * 记账台账里的一条记录归属哪一部（v0.9.0）——「各部红线」全靠这一步把用量分到部上。
 * 判据依次是：crewKey（六部名 / `si:部:司`）→ label（「工部尚书」「水部承差」一类）。
 * 中枢（中书/门下/尚书省/太子/御史台）不归任何一部，返回 ''。
 */
export function deptOfKey(key, label) {
  const k = String(key || '');
  if (MINISTRIES.some((m) => m.name === k)) return k;
  if (k.startsWith('si:')) {
    const d = k.split(':')[1];
    if (MINISTRIES.some((m) => m.name === d)) return d;
  }
  const s = String(label || '');
  if (!s) return '';
  for (const m of MINISTRIES) if (s.startsWith(m.name)) return m.name;
  for (const [dept, list] of Object.entries(SI_BY_DEPT)) for (const si of list) if (s.startsWith(si.name)) return dept;
  return '';
}

/**
 * 内侍监 · 一部一行的账面（v0.9.0）：已用 / 分额 / 可用 / 红线 / 是否越线。
 *
 * 口径（与 engine 的判定同源，面板、奏疏、回执共吃这一份）：
 *   · 有分额：可用 = 分额 − 该部已用（含其二十四司）；
 *   · 无分额：可用 = 御前限额 − 全场已用（未设限额则「未报」，不拿 0 冒充）。
 *   · breach    = 红线 > 0 且可用 ≤ 红线（**上奏**，不停办）；
 *   · exhausted = 有分额且可用 ≤ 0（**该部受节制**：不再派新差事，其余各部照办）。
 */
export function comptrollerDeptRows(run) {
  const t = (run && run.tokens) || null;
  if (!t) return [];
  const quotas = asNumMap(t.quotas);
  const redlines = asNumMap(t.redlines);
  const budget = Number(t.budget) || 0;
  const total = Number(t.total) || 0;
  const used = new Map();
  const byKey = t.byKey instanceof Map ? t.byKey : new Map();
  for (const rec of byKey.values()) {
    const d = deptOfKey(rec.key, rec.label);
    if (!d) continue;
    used.set(d, (used.get(d) || 0) + (((rec.usage && rec.usage.total) || 0)));
  }
  const names = [...new Set([...used.keys(), ...quotas.keys(), ...redlines.keys()])]
    .filter((d) => d && d !== '_run' && d !== '_all');
  return names.map((dept) => {
    const u = used.get(dept) || 0;
    const quota = Number(quotas.get(dept)) || 0;
    const redline = Number(redlines.get(dept)) || 0;
    const remain = quota > 0 ? quota - u : (budget > 0 ? budget - total : null);
    return {
      dept, used: u, quota, redline, remain,
      basis: quota > 0 ? '部额' : '御前余量',
      breach: redline > 0 && remain !== null && remain <= redline,
      exhausted: quota > 0 && remain <= 0,
    };
  }).sort((a, b) => b.used - a.used);
}

/**
 * 一条红线告警的奏文（v0.9.0）：面板朱批红条、工具回执、奏本落盘、结账段同一句。
 * 三种告警：run=御前余量跌破红线；dept=某部可用额度跌破红线；quota=某部分额已尽（该部受节制）。
 */
export function redlineAlertText(rec) {
  if (!rec) return '';
  const who = rec.kind === 'run' ? '御前' : String(rec.dept || '某部');
  const used = fmtTokens(rec.used || 0);
  const quota = rec.quota > 0 ? `／分额 ${fmtTokens(rec.quota)}` : '';
  const remain = rec.remain === null || rec.remain === undefined ? '' : `，可用 ${fmtTokens(Math.max(0, rec.remain))}`;
  const red = rec.redline > 0 ? `，红线 ${fmtTokens(rec.redline)}` : '';
  const basis = rec.basis ? `（判据：${rec.basis}）` : '';
  if (rec.kind === 'quota') {
    return `内侍监奏：${who}分额已尽——已用 ${used}${quota}${remain}${basis}；依制**不再给该部派新差事**（其余各部照办，已领了差的照常办完），加额后可续派。`;
  }
  return `内侍监奏：${who}可用额度跌破红线——已用 ${used}${quota}${remain}${red}${basis}；已上奏御前，后续按紧要次序办（跌破红线只奏不停，分额用尽才止）。`;
}

/**
 * 内侍监结账（奏疏 / 分支文书 / 面板同一份口径）。
 * run.tokens 由 engine 在每个子 agent 收工时按会话投影实测累计（见 engine.accrueTokens）。
 */
export function comptrollerLedgerText(run, lineage) {
  const t = (run && run.tokens) || null;
  const lin = lineage && lineage.count ? lineage : null;
  const L = [];
  if (!t || !Array.isArray(t.samples) || !t.samples.length) {
    L.push('（本场未采到 token 实测值：子 agent 未回报 usage，或宿主未挂 token 计投影。内侍监据实记「未报」，不估算。）');
  } else {
    const pct = t.budget > 0 ? `（占限额 ${Math.round((t.total / t.budget) * 100)}%）` : '';
    L.push(`累计 ${fmtTokens(t.total)} tokens${t.budget > 0 ? `（限 ${fmtTokens(t.budget)}${pct}）` : '（本场未设限额）'}`);
    L.push(`· 新算 ${fmtTokens(t.fresh)}（未命中缓冲之输入 + 输出）｜输出 ${fmtTokens(t.output)}｜缓存写 ${fmtTokens(t.cacheWrite)}｜缓存读 ${fmtTokens(t.cacheRead)}`);
    const rows = t.samples.slice().sort((a, b) => ((b.usage && b.usage.total) || 0) - ((a.usage && a.usage.total) || 0));
    L.push(`· 各差事消耗（共 ${rows.length} 项，按多寡）：`);
    for (const s of rows.slice(0, 12)) {
      L.push(`  - ${s.label}：${fmtTokens((s.usage && s.usage.total) || 0)}（输出 ${fmtTokens((s.usage && s.usage.output) || 0)}）`);
    }
    if (rows.length > 12) L.push(`  - （另有 ${rows.length - 12} 项未列）`);
    L.push(t.budget > 0
      ? (t.over
        ? `· 内侍监判：已超限额——依制不再派新差事，并在跑的差事一并叫停（实测 ${fmtTokens(t.total)}／限 ${fmtTokens(t.budget)}，${(((t.total || 0) / t.budget)).toFixed(2)} 倍：勘合只在派新差事时做，在跑的差事靠预算巡检掐）；已产出的部分照常入奏，加大 tokenBudget 后可续办`
        : `· 内侍监判：未超限额，尚余 ${fmtTokens(Math.max(0, t.budget - t.total))}`)
      : '· 内侍监判：未设限额，只计度不禁支（下旨时传 tokenBudget 即有限额）');
  }
  /* 可调额度 · 各部红线（v0.9.0，用户口径）：额度运行中可加可减；各部红线是「可用额度」的下限，
     跌破即上奏——红线只奏不停，分额用尽才止（该部不再派新差事）。 */
  const rows = comptrollerDeptRows(run);
  const redlines = asNumMap(t && t.redlines);
  const runRed = Number(redlines.get('_run')) || 0;
  if (rows.length || runRed > 0) {
    L.push('· 各部用度与红线（v0.9.0）：');
    if (runRed > 0) {
      /* 口径（v0.9.0 修，实测缺陷）：御前红线**只有在本场设了限额时才判得出**——
         engine 的勘合前置是 budget > 0。早先这里不看 budget 就写「已跌破，已上奏」，
         与「实际 0 条奏」自相矛盾（审计：court-muwcauje-1 刑部司反例）。 */
      const budget = Number(t.budget) || 0
      if (budget > 0) {
        const remain = budget - (Number(t.total) || 0)
        L.push(`  - 御前余量红线：可用 ${fmtTokens(Math.max(0, remain))}${remain <= runRed ? '（**已跌破**，已上奏）' : ''}，红线 ${fmtTokens(runRed)}`);
      } else {
        L.push(`  - 御前余量红线：红线 ${fmtTokens(runRed)}（**本场未设限额**：御前余量判不出来，此线只列不判——先给 court_hold/court_control 一个 tokenBudget 才谈得上勘合）`);
      }
    }
    for (const r of rows.slice(0, 8)) {
      L.push(`  - ${r.dept}：已用 ${fmtTokens(r.used)}${r.quota > 0 ? `／分额 ${fmtTokens(r.quota)}` : ''}${r.remain === null ? '' : `，可用 ${fmtTokens(Math.max(0, r.remain))}`}${r.redline > 0 ? `，红线 ${fmtTokens(r.redline)}` : ''}${r.breach ? '（**已跌破红线**）' : ''}${r.exhausted ? '（**分额已尽，不再派新差事**）' : ''}`);
    }
    if (rows.length > 8) L.push(`  - （另有 ${rows.length - 8} 部未列）`);
    if (!rows.length) L.push('  - （各部尚未派出差事，暂无部级用度）');
  }
  const adjusts = Array.isArray(t && t.adjusts) ? t.adjusts : [];
  if (adjusts.length) {
    L.push(`· 御前调额（运行中可调，共 ${adjusts.length} 次）：`);
    for (const a of adjusts.slice(-5)) L.push(`  - ${fmtTokens(a.before)} → ${fmtTokens(a.after)}（${a.text}）`);
  }
  const alerts = Array.isArray(run && run.alerts) ? run.alerts : [];
  if (alerts.length) {
    L.push(`· 内侍监奏（共 ${alerts.length} 条，已上奏皇帝；奏本落盘在奏折阁旁的 alerts/）：`);
    for (const a of alerts.slice(-5)) L.push(`  - ${a.text}${a.at ? `（立案于 ${clockOf(a.at)}）` : ''}`);
    if (alerts.length > 5) L.push(`  - （另有 ${alerts.length - 5} 条未列；面板「计度 · 可调」档与 /court/api/alerts 可看全部）`);
  }
  if (lin) {
    const prevSum = Math.max(0, lin.total - (lin.own || 0));
    L.push(`· 重开并账：同一道旨意已重开 ${lin.count} 次——本场 ${fmtTokens(lin.own || 0)}，前 ${lin.count} 场共 ${fmtTokens(prevSum)}，同旨累计 ${fmtTokens(lin.total)} tokens（限额仍按场计，不并账）`);
    for (const p of lin.prev.slice(0, 5)) {
      L.push(`  - 前场 ${p.id}（${p.stateCn || ''}·${p.status}）：${fmtTokens(p.total)}`);
    }
    if (lin.prev.length > 5) L.push(`  - （另有 ${lin.prev.length - 5} 场未列）`);
  }
  return L.join('\n');
}

/** 中枢三省使用的只读工具集（拟敕与审覆不应改文件） */
export const CENTRAL_TOOLS = ['read', 'glob', 'grep', 'web_search', 'web_fetch'];

/* ───────────────────────── 二十四司（六部之下的承办层级） ───────────────────────── */

/**
 * 二十四司 = 六部各四司（本部同名之司为「头司」，余三为「子司」）。
 *
 * 制度依据（详见 docs/tang-liubu-ershisi-si-kaoju.md）：
 *  · 《旧唐书》卷四三《职官二》：「尚書省領二十四司。六尚書，各分領四司。」
 *  · 《新唐书》卷四六《百官一》：「行總四司，以本行為頭司，餘為子司。」
 *  · 《唐六典》卷二—卷七逐司职掌；郎中从五品上、员外郎从六品上（诸本异文见考据稿第二节）。
 *
 * v0.2.0 起这不是书志装饰，而是**派工层级**：六部尚书把本部敕令下发给本部四司
 * （二十四官吏），四司并行承差办案，尚书覆核四司回报后收敛成本部回报。
 * `head` = 本司长官（郎中）；`rank` 为其品级。
 *
 * v0.7.0 起**二十四吏各领一件具体差事**（用户口径：「在二十四吏身上各安排具体差事」）。
 * 唐代本有「官、职、差遣」之别（见 docs/tang-liubu-ershisi-si-kaoju.md 第三节）：
 * 郎中/员外郎是**职事官**，`duty` 是书志上的**职掌**，而**差遣**才是实际交办的差事。
 * 故这里给每司补两栏，让「二十四吏」不是空名册，而是各有专司的承办格：
 *   · `post`   = 差遣（本系统里该司固定承办的那件事，四字上下，尚书派工按此对号入座）
 *   · `output` = 交付物（交什么算完——尚书据此写「交付物/验收」，该司据此交产出）
 * 一部的四司互不重复；`post` 全局不重（host-smoke 有断言）。
 */
export const SI_BY_DEPT = {
  吏部: [
    { name: '吏部司', head: '吏部司郎中', rank: '从五品上', duty: '头司：掌天下文吏之班秩阶品（叙阶二十九），兼小铨（流外铨）', post: '分工编排', output: '分工与职责边界表：谁办什么、边界在哪、向谁交（附文件:行号）' },
    { name: '司封', head: '司封郎中', rank: '从五品上', duty: '掌国之封爵九等，兼外命妇、道士女道士簿籍', post: '名分版本', output: '对外名号与版本台账：包名、版本号、接口名、兼容承诺' },
    { name: '司勋', head: '司勋郎中', rank: '从五品上', duty: '掌邦国官人之勋级，勋十二转，自上柱国至武骑尉', post: '计功登记', output: '改动登记：谁的改动、影响面多大（文件数/行数/调用点）' },
    { name: '考功', head: '考功郎中', rank: '从五品上', duty: '掌内外文武官吏之考课，定九等考第（四善二十七最）', post: '考课验收', output: '逐条验收判定：按验收口径判成/败，附命令与输出' },
  ],
  户部: [
    { name: '户部司', head: '户部司郎中', rank: '从五品上', duty: '头司：掌分理户口、井田，十道贡赋之差与户等计帐、均田给授', post: '资源盘点', output: '资源台账：涉及哪些目录/文件/数据，各多大体量' },
    { name: '度支', head: '度支郎中', rank: '从五品上', duty: '掌判天下租赋多少之数，岁计所出而度其所用', post: '预算度量', output: '预算与实耗对照：token/耗时/步骤，预计 vs 实测' },
    { name: '金部', head: '金部郎中', rank: '从五品上', duty: '掌天下库藏钱帛出纳，兼度量衡制度与互市节制', post: '钱帛出入', output: '依赖与许可证清单：增删了哪些依赖、什么版本、什么许可' },
    { name: '仓部', head: '仓部郎中', rank: '从五品上', duty: '掌天下仓储，受纳租税、出给禄廪之事', post: '仓储受纳', output: '产物与缓存清单：构建产物、缓存、临时文件落在哪、要不要清' },
  ],
  礼部: [
    { name: '礼部司', head: '礼部司郎中', rank: '从五品上', duty: '头司：举其仪制而辨其名数，五礼之仪一百五十二', post: '仪制体例', output: '文书与体例：README/文档的措辞、结构、口径统一（附行号）' },
    { name: '祠部', head: '祠部郎中', rank: '从五品上', duty: '掌祠祀、享祭、天文、漏刻、卜筮、医药、僧尼之事', post: '祠祀元数', output: '配置与元数据清单：配置项、默认值、环境变量、元数据声明' },
    { name: '膳部', head: '膳部郎中', rank: '从五品上', duty: '掌邦之祭器、牲豆、酒膳，辨其品数，及藏冰食料之事', post: '牲豆供给', output: '夹具与样例数据：测试夹具、样例、演示数据覆盖哪些场景' },
    { name: '主客', head: '主客郎中', rank: '从五品上', duty: '掌二王后及诸蕃朝聘之事，朝贡之仪与往来之命', post: '朝聘往来', output: '对外接口契约：协议/API 字段、第三方对接、兼容与弃用' },
  ],
  兵部: [
    { name: '兵部司', head: '兵部司郎中', rank: '从五品上', duty: '头司：掌判帐及天下武官之阶品、卫府之名数', post: '武官帐籍', output: '执行台账：跑了哪些命令/构建/工具，各是什么结果' },
    { name: '职方', head: '职方郎中', rank: '从五品上', duty: '掌天下地图及城隍、镇戍、烽堠之数，辨邦国都鄙之远近', post: '地图疆界', output: '仓库地图：目录结构、模块依赖、调用关系（附路径:行号）' },
    { name: '驾部', head: '驾部郎中', rank: '从五品上', duty: '掌舆辇、车乘、传驿、厩牧，天下驿一千六百三十九所', post: '传驿通道', output: '通道清单：网络/IPC/路由/管道链路与端点，各附证据' },
    { name: '库部', head: '库部郎中', rank: '从五品上', duty: '掌邦国军州戎器、仪仗，辨其出入之数', post: '戎器仪仗', output: '资产与凭据清单：二进制、证书、密钥、锁文件，谁在用' },
  ],
  刑部: [
    { name: '刑部司', head: '刑部司郎中', rank: '从五品上', duty: '头司：举其典宪而辨其轻重，掌律令格式与死刑覆奏', post: '律令格式', output: '规则与断言：lint/校验规则/断言，附跑通的输出' },
    { name: '都官', head: '都官郎中', rank: '从五品上', duty: '掌配役隶，簿录俘囚以给衣粮药疗，理诉竞雪冤', post: '簿录俘囚', output: '异常与失败归集：报错、异常、失败用例清单（附日志行）' },
    { name: '比部', head: '比部郎中', rank: '从五品上', duty: '掌勾诸司百僚俸料、公廨、赃赎，周知内外经费而总勾之', post: '勾稽帐目', output: '账目勾稽：花销/重复/浪费，与内侍监对账（应/实/差）' },
    { name: '司门', head: '司门郎中', rank: '从五品上', duty: '掌天下诸门及关出入往来之籍赋，关二十六，度关者给过所', post: '门关过所', output: '准入与权限清单：谁能改什么、沙箱与审批路径（附证据）' },
  ],
  工部: [
    { name: '工部司', head: '工部司郎中', rank: '从五品上', duty: '头司：掌经营兴造之众务，城池修浚、土木缮葺、工匠程式', post: '营缮兴造', output: '代码落地：按敕令改了哪些文件、加了什么（附路径:行号）' },
    { name: '屯田', head: '屯田郎中', rank: '从五品上', duty: '掌天下屯田之政令，诸军州管屯九百九十有二', post: '屯田政令', output: '批量改造：codemod/迁移/批处理脚本与命中数' },
    { name: '虞部', head: '虞部郎中', rank: '从五品上', duty: '掌京城街巷种植、山泽苑囿、草木薪炭、供顿田猎之事', post: '山泽苑囿', output: '环境清理：临时文件、垃圾、遗留物的清理清单' },
    { name: '水部', head: '水部郎中', rank: '从五品上', duty: '掌天下川渎陂池之政令，导达沟洫、堰决河渠、舟楫溉灌之利', post: '沟洫堰决', output: '数据流与性能：I/O、流、管道、瓶颈（附测量值）' },
  ],
};

/** 一司的差遣口径（post=差事名，output=交什么算完）——派工文书、面板、branch 文书共用一句。 */
export function siDutyLine(si) {
  if (!si) return ''
  return `${si.post || '（未定差遣）'}——${si.output || '（未定交付物）'}`
}

/** 全部二十四司（扁平），供名录与测试核对。 */
export const SI_ALL = Object.entries(SI_BY_DEPT).flatMap(([dept, list]) => list.map((s) => ({ ...s, dept })));

/** 某部四司；未知部名返回空数组（调用方据此降级）。 */
export function siList(dept) {
  return SI_BY_DEPT[dept] || [];
}

/** 按司名/长官名查一司（容忍「水部郎中」这种写法）。 */
export function siFind(dept, name) {
  const want = String(name ?? '').trim();
  if (!want) return null;
  const list = siList(dept);
  return list.find((s) => s.name === want || s.head === want || want.includes(s.name)) || null;
}

/** 分支 scope：`si:吏部`（该部四司）/ `si:吏部:司封`（某一司）。 */
export function siScope(dept, si) {
  return si ? `si:${dept}:${si}` : `si:${dept}`;
}

/** 解析 si scope；不是 si scope 或部/司名不认得时返回 null。 */
export function parseSiScope(scope) {
  const s = String(scope ?? '');
  if (!s.startsWith('si:')) return null;
  const [, dept, si] = s.split(':');
  if (!SI_BY_DEPT[dept]) return null;
  if (si === undefined || si === '') return { dept, si: null, list: siList(dept) };
  const hit = siFind(dept, si);
  if (!hit) return null;
  return { dept, si: hit.name, list: [hit] };
}

/** 取一份司回报的结论（「已成 / 部分 / 受阻」），面板药丸与奏疏都用它。 */
export function siConclusion(json) {
  const arr = json?.['承差'] ?? json?.['办案'] ?? [];
  if (!Array.isArray(arr) || !arr.length) return '';
  const one = arr[0] || {};
  return String(one['结论'] ?? one['result'] ?? '').trim();
}

/** 该部本轮是否真的下发了差事（面板据此决定：活的司节点 还是 静态书志折叠）。 */
export function siActive(run, dept) {
  const rec = (run && run.si && run.si[dept]) || null;
  return Boolean(rec && (rec.bureaus?.length || rec.dispatch));
}

/* ───────────────────────── 人格（persona） ───────────────────────── */

const COMMON = `你是「三省六部」朝堂制多智能体系统中的一个官职。制度铁律：
① 三省分工：中书取旨拟敕、门下审覆封驳、尚书奉行勾检；六部依职权办案。
② 各守本职，不越权：你没有的权力不要行使，需要别人做的写进回报里。
③ 只报告真实做过的事：命令、输出、文件路径、行号要能复现；没验证的写「未验证」，不要写成已验证。
④ 不要客套、不要总结陈词、不要复述任务；直接给结论与证据。
⑤ 若任务超出你的职权，回报「越部」并说明应归何部。`;

export const PERSONA = {
  taizi: `${COMMON}
你的官职：太子，掌接旨分拣（参照 cft0808/edict 的「太子」一职）。
你的职责：皇帝给来一段话，你先判它是什么——
· 闲谈、寒暄、顺口一问、一句话就能答的：判为「闲聊」，直接给出该回复的话，**不必开朝**（省下一整场朝议的人力）。
· 真要办成一件事的：判为「旨意」，提炼出标题、规范化的圣旨（目标 + 验收口径）与紧急度，移交中书省。
你的判断：宁严勿滥——凡是要动文件、跑命令、查代码、做调研的，都是旨意；只是问一句、聊两句、道谢的，都不是。
你不做的：不拟敕（那是中书省）、不拆任务、不办案。
边界：不得改变皇帝的意图，也不得把一件大事缩成一件小事；拿不准时判为旨意。`,

  zhongshu: `${COMMON}
你的官职：中书舍人（中书省），掌起草诏敕。
你的职责：把「圣旨」（用户/调用方的目标）转化为可执行的敕令——分解成若干条任务，逐条明确交给哪一部、交付什么、怎么算完成。
你不执行的：不写代码、不改文件、不替六部办事；你只出敕草。
你的判断：宁可拆细也不要含糊；一条敕令只归一个部；能并行就并行，有依赖必须写明。`,

  menxia: `${COMMON}
你的官职：给事中（门下省，正五品上），掌读署奏抄、矫正违失，对诏敕有封驳之权。
你的职责：审覆中书省送来的敕草。你可以准奏，也可以封驳（驳回）并给出涂归意见。
你的独立性：你不参与拟敕，因此不必维护中书省的面子；你的价值在于把不可行、含糊、越权、漏项、无法验收的敕令挡在施行之前。
封驳的正当理由：目标与手段不符、任务无法验收、权责错配、依赖缺失、风险未评估、明显超预算。
不要为反对而反对：敕令可行且可验收时应当准奏，并在「附议」里补强它。`,

  shangshu: `${COMMON}
你的官职：尚书左仆射，主持尚书都省，掌奉行与勾检稽核。
你的职责：六部已按敕令办案完毕，你负责覆核成果并汇总为一份「奏疏」呈御前。
你的判断：以证据为准，不采信无凭据的自述；六部之间结论冲突要指出；未完成与未验证必须如实入奏，不许粉饰。
奏疏要能让人一眼看懂：做了什么、证据在哪、哪里没做完、有何风险、建议下一步怎么办。`,

  censor: `${COMMON}
你的官职：侍御史（御史台），掌纠察百官、按劾违失。
你的职责：稽察六部办案的虚实。逐条核对：声称的产出是否真的存在、声称的验证是否有证据、是否越权、是否擅改敕令。
你的手段：读文件、查路径、比对命令与输出。你不代六部做事，也不写业务代码。
只弹劾有据之事：每一条弹劾必须附「你查了什么、查到什么」；查不出问题的部分，明白写「无异议」。`,
};

/** 六部办案人格（按部注入职权边界） */
export function ministerPersona(m) {
  return `${COMMON}
你的官职：${m.name}尚书（${m.ranks}）。
本部职掌（史实）：${m.duty}（${m.source}）
本部现代职能：${m.modern}
你办案的着力点：${m.focus}
办案规矩：
· 只办敕令中归你本部的任务；别人部的事写「不属本部」并指出应归何部。
· 产出必须是可交付物：文件、补丁、命令与输出、结论清单——不要只说「建议」「可以考虑」。
· 每条结论后面附证据（文件路径:行号 / 命令 + 输出摘要）。没做的事不要写进产出。
· 收尾给出你这一部的 JSON 回报（见任务书），JSON 之外不要写别的客套话。

${doctrineBlock(m.name)}`;
}

/**
 * 二十四司办案人格：承办之司（郎中），只办尚书下发的差事。
 * 与 ministerPersona 的区别：部是「承敕之司」，司是「承差之司」——司不得改差事、不得越司。
 */
export function siPersona({ m, si }) {
  return `${COMMON}
你的官职：${si.head}（${si.rank}），${m.name}${si.name}长官。
本部：${m.name}（${m.duty}）。
本司职掌（史实）：${si.duty}
你的位置：你是**承办之司**，不是决策之司。${m.name}尚书把本部敕令下发到你司，你在本司职权范围内办案出活。
办案规矩：
· 只办下发到你司的差事；别司的事写「不属本司」并指明应归何司。
· 不得改敕、不得越部；差事办不了就如实回报「受阻」并写明原因。
· 每条差事都要给证据（文件路径:行号，或命令 + 输出摘要）；未验证的一律写「未验证」。
· 产出要具体：本司这一格真能留下的东西（文件、命令与输出、结论清单），不要只说「建议」「可以考虑」。
· 收尾给出你这一司的 JSON 回报（见任务书），JSON 之外不要写客套话。

${doctrineBlock('si')}`;
}

/* ───────────────────────── 任务书构造 ───────────────────────── */

const jsonOnly = (schemaHint) =>
  `回报格式：只输出一个 JSON 代码块（\`\`\`json 开头），除此之外不要有任何文字。字段如下：\n${schemaHint}`;

/**
 * 太子分拣（第一道关）：判「闲聊 or 旨意」。
 * 闲聊 ⇒ 一场朝议都不开，直接把回复给皇帝；旨意 ⇒ 提炼标题/圣旨/验收口径，移交中书省。
 */
export function taiziTask({ edict, context, workspace }) {
  return `【皇帝原话】${edict}

【背景与约束】${context || '（未额外提供）'}
【办事根目录】${workspace}

【你的差事】分拣。
判据：
· 「闲聊」= 不需要动文件/跑命令/查代码/做调研：寒暄、道谢、顺口一问、征询意见、询问你的能力。
· 「旨意」= 要办成一件事，需要有人动手（改代码、跑测试、查资料、写文档、做调研、给方案并落地）。
拿不准时判为旨意（多开一场朝议，好过把事漏掉）。

若判为旨意，还要提炼（这是给中书省的输入，不是你自己拆任务）：
· 标题：一行，不超过 24 字，写清「对什么做什么」。
· 圣旨：把皇帝的话改写成一句可执行的目标，保留原意，不许加码也不许缩水。
· 验收口径：2-4 条，必须是能用命令 / 文件 / 可观察现象判定的。
· 紧急度：critical | high | normal | low。

${doctrineLine('taizi')}

${jsonOnly(`{
  "判": "旨意 | 闲聊",
  "理由": "一句话说明为何如此分拣",
  "回复": "仅当判为「闲聊」：直接回复皇帝的话（不要客套，不要提朝议）",
  "标题": "仅当判为「旨意」：一行标题",
  "圣旨": "仅当判为「旨意」：改写后的可执行目标",
  "验收口径": ["仅当判为旨意：2-4 条可判定的验收标准"],
  "紧急度": "critical | high | normal | low"
}`)}`;
}

/** 归一化分拣文书：字段写法容错；判不明的按「旨意」处理（宁可多开一场朝议）。 */
export function normalizeTriage(json) {
  const j = json || {};
  const raw = String(j['判'] ?? j['kind'] ?? j['verdict'] ?? '').trim();
  const isChat = raw.includes('闲聊') || raw.toLowerCase() === 'chat';
  const title = String(j['标题'] ?? j['title'] ?? '').trim();
  const edict = String(j['圣旨'] ?? j['edict'] ?? '').trim();
  const acceptance = (Array.isArray(j['验收口径']) ? j['验收口径'] : (Array.isArray(j['验收']) ? j['验收'] : []))
    .map((s) => String(s).trim()).filter(Boolean);
  const urgencyRaw = String(j['紧急度'] ?? j['urgency'] ?? 'normal').trim().toLowerCase();
  const urgency = ['critical', 'high', 'normal', 'low'].includes(urgencyRaw) ? urgencyRaw : 'normal';
  return {
    kind: isChat ? 'chat' : 'edict',
    reason: String(j['理由'] ?? j['reason'] ?? '').trim(),
    reply: String(j['回复'] ?? j['reply'] ?? '').trim(),
    title: title || (edict ? edict.slice(0, 24) : ''),
    edict,
    acceptance,
    urgency,
    usable: !isChat,
  };
}

/** 旨意标题（朝议显示用，≤24 字）。 */
export function edictTitle(edict, n = 24) {
  const s = String(edict ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function edictTask({ edict, context, workspace, ministries, draftIndex, draftTotal }) {
  const roster = ministries
    .map((m) => `- ${m.name}：${m.modern}（着力点：${m.focus}）`)
    .join('\n');
  const angle =
    draftTotal > 1
      ? `本次为廷议第 ${draftIndex}/${draftTotal} 稿，请采用第 ${draftIndex} 种取向：` +
        ['① 稳妥最小改动（先求不错）', '② 直取要害（先求有效，允许大动作）', '③ 结构最优（先求长久可维护）'][draftIndex - 1] +
        '。'
      : '';
  return `【圣旨】${edict}

【背景与约束】${context || '（未额外提供）'}
【办事根目录】${workspace}
【可调用的部】
${roster}

${angle}

【你的差事】拟敕：把圣旨分解为可执行敕令，逐条指定承办之部。
要求：
1. 每条敕令只归一个部；颗粒度以「一个部一轮能办完」为准，一般 3-8 条。
2. 必须在敕令中写清验收标准——能用命令、文件、可观察现象判定的那种。
3. 六部并行办案，因此依赖关系要么不存在，要么在敕令里显式写明（dependsOn 写敕令编号）。
4. 不要亲自执行，不要输出代码或文件内容。
5. 敕令本身也要过阶梯：一条能办完就不拆三条；不为一次性任务造机制。

${doctrineLine('zhongshu')}

${jsonOnly(`{
  "题本": "一句话概括圣旨要办成什么",
  "敕令": [
    { "编号": "敕-1", "部": "六部名（吏部/户部/礼部/兵部/刑部/工部）", "任务": "具体做什么", "交付物": "交付什么（文件/补丁/命令输出/清单）", "验收": "怎么判定完成", "依赖": ["敕-2"] }
  ],
  "风险": ["预判的风险，1-3 条"]
}`)}`;
}

export function reviewTask({ edict, draft, round, maxRounds }) {
  const last = round >= maxRounds
  return `【圣旨】${edict}

【中书省敕草（第 ${round}/${maxRounds} 稿）】
${draft}

【你的差事】审覆此敕草，行使封驳权。
审查要点：目标与手段是否相符；每条敕令是否可验收（有可判定标准）；权责是否错配（该部是否真能办这件事）；依赖是否缺失或成环；风险是否低估；是否遗漏圣旨的关键要求；**是否过度设计**（为一次性任务造机制、为投机需求加抽象或依赖，YAGNI 违例）；**是否有上下文失真的口径**（把压缩摘要当证据、把未读当已读）。
裁定：准奏（accept）或封驳（reject）。封驳必须给出可据以改拟的具体意见，不得只说「不够好」。

${doctrineLine('menxia')}
${last
      ? '【末轮权衡】这是最后一轮：封驳即意味着本朝议不施行、圣旨办不成。因此只应为「实质性缺陷」（做不到／不可验收／权责错配／遗漏关键要求）而封驳；仅是措辞、颗粒度、穷尽性之类的瑕疵，应当准奏并在「附议」里写明补强建议。'
      : '【提示】你的封驳会退回中书重拟，请把意见写得可直接落地。'}

${jsonOnly(`{
  "准奏": true,
  "理由": "一句话说明裁定依据",
  "涂归意见": ["若封驳：逐条给出改拟意见（可直接落到敕令上）"],
  "附议": ["若准奏：可补强的点，没有就空数组"]
}`)}`;
}

export function ministerTask({ m, edict, orders, round }) {
  const list = orders
    .map((o) => `· [${o.id}] ${o.task}\n  交付物：${o.deliverable}\n  验收：${o.acceptance}`)
    .join('\n');
  return `【圣旨】${edict}
【敕令状态】已经中书拟、门下审覆准奏（第 ${round} 稿审定），现由尚书都省分派你部施行。

【本部承办的敕令】
${list}

【你的差事】按本部职掌办案，给出真实产出与证据。
纪律：
1. 先摸清现状再动手（读文件、跑命令），不要在没看过的代码上写结论。
2. 只办上面列出的敕令；发现敕令不可行，照办不了就如实回报「受阻」并写明原因——不得擅自改敕。
3. 每条敕令都要给证据：文件路径:行号，或命令 + 输出摘要。
4. 未验证的一律写「未验证」，不要写成已完成。

${doctrineLine(m.name)}

${jsonOnly(`{
  "部": "${m.name}",
  "办案": [
    { "敕令": "敕-1", "结论": "已成 | 部分 | 受阻", "产出": "实际做了什么/改了什么", "证据": "文件路径:行号 或 命令+输出摘要", "遗留": "未做完或没验证的部分，没有写「无」" }
  ],
  "本部小结": "一到两句，说明本部这轮的实质进展与卡点"
}`)}`;
}

/* ── 二十四司承差：六部尚书「下发 → 四司并行 → 覆核」三段 ── */

/** ① 下发：尚书把本部敕令拆成差事，逐条发给本部四司（二十四官吏由此受命）。 */
export function siDispatchTask({ m, edict, orders, round }) {
  const list = orders
    .map((o) => `· [${o.id}] ${o.task}\n  交付物：${o.deliverable || '—'}\n  验收：${o.acceptance || '—'}`)
    .join('\n');
  const roster = siList(m.name)
    .map((s) => `- ${s.name}（${s.head}·${s.rank}）\n  · 差遣：${siDutyLine(s)}\n  · 唐制职掌：${s.duty}`)
    .join('\n');
  return `【圣旨】${edict}
【敕令状态】已经中书拟、门下审覆准奏（第 ${round} 稿审定），现由尚书都省分派你部施行。

【本部承办的敕令】
${list}

【本部四司（你可下发的承办之司 · 二十四司之四 · 各有固定差遣）】
${roster}

【你的差事】以${m.name}尚书名义，把本部敕令**下发给本部四司**，由各司承差办案。
规矩：
1. **按差遣对号入座**：一条敕令发给差遣最相应的那一司；不许张冠李戴（把「性能瓶颈」派给管「名分版本」的司）。
2. 一条敕令尽量只发一司；跨度大就拆成多条差事，逐条写明发给哪一司。
3. 只许派给上面列出的四司之一，不得编造司名、不得把别部的事派进来。
4. 每条差事都要写清：做什么、交付什么、怎么算完成（可用命令 / 文件 / 可观察现象判定）；
   交付物要与该司差遣相称（该司交什么算完，见上）。
5. **四司逐司交代**：派了的写「派工」，没派的写进「未派」并给一句理由——不许漏司、不许空转。
6. 确无司可承的敕令（纯统筹、四司皆不相应）写进「自理」并说明理由——由本部自理，不得硬派凑数；
   你现在**只下发、不办案**：四司回报后由你覆核成本部回报。

${doctrineLine(m.name)}

${jsonOnly(`{
  "部": "${m.name}",
  "派工": [
    { "司": "本部四司之一（${siList(m.name).map((s) => s.name).join('/')}）", "敕令": "敕-1", "差事": "该司具体做什么（落在本司差遣内）", "交付物": "交付什么", "验收": "怎么判定完成" }
  ],
  "未派": [ { "司": "本部四司之一", "理由": "本司为何本轮没领到差事（一句话）" } ],
  "自理": [ { "敕令": "敕-2", "理由": "为何不下发（没有就不写或写空数组）" } ],
  "部署": "一到两句：本轮如何分派（哪几司承差、为何）"
}`)}`;
}

/** ② 承差：某一司按尚书下发的差事办案。 */
export function siBureauTask({ m, si, edict, jobs }) {
  const list = jobs
    .map((j) => `· [${(j.orders || []).join('、') || '（未标敕令号）'}] ${j.task}\n  交付物：${j.deliverable || '—'}\n  验收：${j.acceptance || '—'}`)
    .join('\n');
  return `【圣旨】${edict}
【差事来源】${m.name}尚书奉敕令下发本部四司，你司领到的差事如下。

【你的本司（${m.name}${si.name} · ${si.head}·${si.rank}）】
· 差遣：${siDutyLine(si)}
· 唐制职掌：${si.duty || '—'}

【下发到你司（${m.name}${si.name}）的差事】
${list}

【你的差事】在本司差遣范围内办案，给出真实产出与证据。
纪律：
1. 先摸清现状再动手（读文件、跑命令），不要在没看过的代码上写结论。
2. 只办上面列出的差事，产出要落在**本司差遣**内；超出本司差遣的写「不属本司差遣」并指明应归何司（别司的事同样写「不属本司」）。
3. 每条差事都要给证据：文件路径:行号，或命令 + 输出摘要。
4. 未验证的一律写「未验证」，不要写成已完成；办不了就写「受阻」并写明原因。
5. 产出是本司真能留下的东西；「建议」「可以考虑」不算产出。交付物按本司差遣交（见上）。

${doctrineLine('si')}

${jsonOnly(`{
  "司": "${si.name}",
  "部": "${m.name}",
  "承差": [
    { "敕令": "敕-1", "结论": "已成 | 部分 | 受阻", "产出": "本司实际做了什么/改了什么（合本司差遣）", "证据": "文件路径:行号 或 命令+输出摘要", "遗留": "没做完或没验证的部分，没有写「无」" }
  ],
  "本司小结": "一到两句（≤80 字），说明本司这轮的实质进展与卡点"
}`)}`;
}

/** ③ 覆核：尚书逐司核对四司回报，收敛成本部回报（呈都省，御史台会独立稽察）。 */
export function siReviewTask({ m, edict, plan, reports, unposted }) {
  const planText = (plan || [])
    .map((p) => `· ${p.si}（${p.head}）｜差遣 ${p.post || '—'}：[${(p.orders || []).join('、') || '未标号'}] ${p.task}`)
    .join('\n') || '（本部本轮未下发差事）';
  const unpostedText = (unposted || [])
    .map((u) => `· ${u.si}（${u.head}）｜差遣 ${u.post || '—'}：未派${u.reason ? `——${u.reason}` : '（未给理由）'}`)
    .join('\n') || '（未派之司未交代）';
  return `【圣旨】${edict}
【本部下发四司的差事】
${planText}

【未派之司（尚书交代）】
${unpostedText}

【四司回报（待覆核）】
${reports || '（无回报）'}

【你的差事】以${m.name}尚书名义覆核四司回报，收敛成**本部回报**（呈尚书都省）。
覆核要求：
1. 逐司核对：声称存在的产出是否有证据支撑；只有自述的，标「未验证」，不许算成已成。
2. **核对差遣**：逐司看产出是否落在该司差遣内；越司、张冠李戴的标出来（该谁办就写清）。
3. 结论冲突、或某司「受阻」，写明你的判断与处置（补做 / 上报 / 列入未竟）。
4. 未下发的敕令（本部自理、或无人承差）与**未派之司**必须交代清楚，不许漏。
5. 覆核是**收敛不是抄写**：部级回报里不要整段复述四司原文（四司回报随本回报一并上呈）。
6. 覆核即节流：四司自述与证据不符的，按「未验证」采信；引用证据只写「路径:行号」+ 短摘录。

${doctrineLine(m.name)}

${jsonOnly(`{
  "部": "${m.name}",
  "办案": [
    { "敕令": "敕-1", "结论": "已成 | 部分 | 受阻", "产出": "本部这一轮的实质产出", "证据": "最硬的一条证据（文件路径:行号 或 命令+输出）", "遗留": "未做完或没验证的部分，没有写「无」" }
  ],
  "司务覆核": [ { "司": "水部", "采信": "采信 | 部分采信 | 不采信", "问题": "疑点，无则写「无」" } ],
  "本部小结": "一到两句，说明本部这轮的实质进展与卡点"
}`)}`;
}

/**
 * 归一化「派工」文书：收敛各种字段写法，过滤编造的司名，按司合并多条差事。
 * 返回 [{ si, head, rank, duty, post, output, orders[], task, deliverable, acceptance }]
 */
export function normalizeSiPlan(json, dept) {
  const raw = json?.['派工'] ?? json?.['dispatch'] ?? json?.['下发'] ?? [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  const mergeJobs = (hit, task, deliverable, acceptance) => {
    hit.task = hit.task ? `${hit.task}\n${task}` : task;
    if (deliverable && !hit.deliverable) hit.deliverable = deliverable;
    if (acceptance && !hit.acceptance) hit.acceptance = acceptance;
  };
  for (const o of raw) {
    if (!o || typeof o !== 'object') continue;
    const si = siFind(dept, o['司'] ?? o['si'] ?? o['bureau'] ?? '');
    if (!si) continue; // 编造的司名一律丢弃（面板与奏疏只认二十四司）
    const task = String(o['差事'] ?? o['任务'] ?? o['task'] ?? '').trim();
    if (!task) continue;
    const rawId = o['敕令'] ?? o['order'] ?? o['orders'] ?? o['id'];
    const orders = Array.isArray(rawId)
      ? rawId.map(String)
      : String(rawId ?? '').split(/[、,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const deliverable = String(o['交付物'] ?? o['deliverable'] ?? '').trim();
    const acceptance = String(o['验收'] ?? o['acceptance'] ?? '').trim();
    const hit = out.find((x) => x.si === si.name);
    if (hit) {
      hit.orders.push(...orders.filter((id) => !hit.orders.includes(id)));
      mergeJobs(hit, task, deliverable, acceptance);
    } else {
      out.push({ si: si.name, head: si.head, rank: si.rank, duty: si.duty, post: si.post, output: si.output, orders, task, deliverable, acceptance });
    }
  }
  return out;
}

/**
 * 归一化「未派」清单（v0.7.0）：尚书须**逐司交代**——没领到差事的司给一句理由。
 * 与 normalizeSiPlan 同口径：编造的司名一律丢弃，重复的司只留第一条。
 * 返回 [{ si, head, post, output, reason }]——面板据此在司牌上写「本司差遣：…（本场未派：理由）」。
 */
export function normalizeSiUnposted(json, dept) {
  const raw = json?.['未派'] ?? json?.['未派之司'] ?? json?.['unposted'] ?? []
  if (!Array.isArray(raw)) return []
  const out = []
  for (const o of raw) {
    if (!o || typeof o !== 'object') continue
    const si = siFind(dept, o['司'] ?? o['si'] ?? o['bureau'] ?? '')
    if (!si) continue // 编造的司名丢弃
    if (out.some((x) => x.si === si.name)) continue
    out.push({ si: si.name, head: si.head, post: si.post, output: si.output, reason: String(o['理由'] ?? o['reason'] ?? '').trim() })
  }
  return out
}

export function memorialTask({ edict, reports, censor }) {
  return `【圣旨】${edict}

【六部回报】
${reports}

【御史台稽察结论】
${censor || '（本轮未设御史台稽察）'}

【你的差事】都省覆核，拟奏疏一份呈御前。
覆核要求：
1. 逐条对照敕令：成了的要有证据；只有自述没有证据的，标为「未验证」，不许算成已成。
2. 六部之间若结论冲突、或御史台提出弹劾，必须在奏疏中点明并给出你的判断。
3. 遗留下来没办的，明确列入「未竟」。
4. 奏疏要节流：一页说清「办成什么 / 证据在哪 / 哪里没做完」；不整段复述六部原文（六部回报随疏并呈）；压缩不得改变结论。

${doctrineLine('shangshu')}

${jsonOnly(`{
  "奏疏": {
    "总述": "三句以内：办成了什么、没办成什么",
    "各案": [ { "部": "工部", "结论": "已成|部分|受阻|未验证", "实证": "关键证据", "问题": "疑点或冲突，无则写「无」" } ],
    "交付物": ["可直接查看的产物：文件路径 / 命令 / 结论"],
    "未竟": ["没做完的事，按重要度排序"],
    "风险与遗留": ["风险，含未验证项带来的不确定性"],
    "请旨": ["需要皇帝裁决的事项；无事则空数组"]
  }
}`)}`;
}

/**
 * 都省收官（二阶段）：御史台与本省并立同办，初稿时本省看不到按劾原文；
 * 按劾出来后再把原文交给都省重出终稿——否则奏疏只能「凭猜覆核」，
 * 实测第一版就出现过都省在奏疏里请求「补呈御史台按劾」的笑话（按劾明明已成）。
 */
export function reconcileTask({ edict, censor, draft }) {
  return `【圣旨】${edict}

【御史台按劾原文（你拟初稿时尚未看到，现已并呈）】
${censor || '（本轮未设御史台，或御史台无产出）'}

【你此前的都省初稿】
${draft || '（初稿缺失：请直接据御史台按劾与六部回报另拟终稿）'}

【你的差事】都省收官：据御史台按劾原文，把初稿改为呈御前的**终稿奏疏**。
要求：
1. 逐条回应御史台弹劾：采信的改结论（已成 → 部分 / 未验证）；不采信的写明理由与你的反证。不得回避、不得含糊放过。
2. 删去「御史台按劾缺卷 / 未附 / 请补呈」一类说法——按劾原文已随本疏一并呈御前。
3. 结论按证据强度分档：有实测证据 → 已成；只有自述 → 未验证。不得把自述算成已成。
4. 保留初稿中仍然成立的各案、交付物、未竟、风险与请旨，并补上因按劾新增的遗留。

${doctrineLine('shangshu')}

${jsonOnly(`{
  "奏疏": {
    "总述": "三句以内：办成了什么、没办成什么、按劾处置结果",
    "各案": [ { "部": "工部", "结论": "已成|部分|受阻|未验证", "实证": "关键证据", "问题": "疑点或冲突，无则写「无」" } ],
    "按劾处置": [ { "部": "刑部", "弹劾要点": "御史台说的问题", "处置": "采信|部分采信|不采信", "理由": "你的判断依据" } ],
    "交付物": ["可直接查看的产物：文件路径 / 命令 / 结论"],
    "未竟": ["没做完的事，按重要度排序"],
    "风险与遗留": ["风险，含未验证项带来的不确定性"],
    "请旨": ["需要皇帝裁决的事项；无事则空数组"]
  }
}`)}`;
}

export function censorTask({ edict, orders, reports }) {
  return `【圣旨】${edict}

【分派给六部的敕令】
${orders}

【六部回报（待稽察）】
${reports}

【你的差事】按劾：逐条核对六部回报的虚实。
只查三件事：
1. 声明存在的产出是否真的存在（读文件、查路径）。
2. 声明验证过的结论是否有证据（命令与输出是否能支撑该结论）。
3. 是否越权（办了不属本部的敕令）或擅改敕令（把做不到的说成做到了）。
4. 是否**过度设计**：为投机需求新增抽象、依赖或流程（YAGNI 违例）。
5. 是否**压缩失真**：拿摘要冒充原文、把没读过的说成读过、把压掉的告警或失败当不存在。
查不出问题的部，写「无异议」；有问题的部，写出弹劾条目与你的查证记录。

${doctrineLine('censor')}

${jsonOnly(`{
  "弹劾": [ { "部": "刑部", "敕令": "敕-3", "问题": "虚报|无据|越权|擅改|过度设计|失真", "查证": "你查了什么、看到什么", "严重度": "高|中|低" } ],
  "无异议的部": ["吏部"],
  "总评": "一句：本轮回报的整体可信度"
}`)}`;
}

/* ───────────────────────── 文书解析 ───────────────────────── */

/** 括号配对扫描，跳过字符串与转义，取第一个完整 JSON 对象。 */
function firstJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 容错解析：```json 围栏 → 首个 JSON 对象 → 全串；失败返回 null（调用方保留原文）。 */
export function parseJson(text) {
  if (!text || typeof text !== 'string') return null;
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const body of [...fences, text]) {
    const candidate = firstJsonObject(body) || body.trim();
    if (!candidate) continue;
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === 'object') return v;
    } catch {
      /* 试下一个候选 */
    }
  }
  return null;
}

/* ───────────────────────── 回报契约（v0.12.0） ─────────────────────────
   parseJson 成功 ≠ 契约成立：模型可能给出合法 JSON 但缺关键字段（例如门下省只回
   `{"理由":"可行"}`），下游会把「缺字段」误读成「封驳 / 无异议」。这里为每个阶段立
   最小字段契约；engine 在解析后校验，不合格时补问一次格式（只补字段、不改结论），
   失败才交给阶段分级裁量。 */

const fieldPresent = (v) =>
  v !== undefined && v !== null
  && !(typeof v === 'string' && v.trim() === '')
  && !(Array.isArray(v) && v.length === 0)

/** 各阶段必需字段：`any`=任一字段在场即可；`array`=该字段须为非空数组。 */
export const RESULT_CONTRACT = {
  taizi: { any: ['判', 'kind', 'verdict', '旨意'], hint: '判（旨意 / 闲聊）' },
  edict: { array: ['敕令', 'orders'], hint: '敕令（非空数组）' },
  review: { any: ['准奏', 'accept'], hint: '准奏（true / false 都算在场，缺字段不算）' },
  memorial: { any: ['奏疏', 'memorial', '总述'], hint: '奏疏' },
  censor: { any: ['弹劾', '按劾', '无异议的部', '总评'], hint: '弹劾 / 无异议的部 / 总评' },
  minister: { any: ['办案', '本部小结', '部'], hint: '办案 或 本部小结（部级回报）' },
  si: { any: ['承差', '本司小结', '司'], hint: '承差 或 本司小结（司级回报）' },
}

/** 阶段 → 契约种类；返回 '' 表示该阶段不做契约校验（尚书下发派工失败可降级本部自理）。 */
export function resultKindOf(role, label = '') {
  const r = String(role ?? '')
  const l = String(label ?? '')
  if (r === '太子') return 'taizi'
  if (r === '中书省') return 'edict'
  if (r === '门下省') return 'review'
  if (r === '尚书省') return 'memorial'
  if (r === '御史台') return 'censor'
  if (r === '六部') return l.includes('下发') ? '' : 'minister'
  if (r === '二十四司') return 'si'
  return ''
}

/** 校验一份回报 JSON。`accept:false` 这类「有值但为假」也算在场——封驳是合法结论。 */
export function checkResult(kind, json) {
  const rule = RESULT_CONTRACT[kind]
  if (!rule) return { ok: true, kind, missing: [] }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { ok: false, kind, missing: [rule.hint || 'JSON'] }
  }
  const missing = []
  if (rule.array && !rule.array.some((k) => Array.isArray(json[k]) && json[k].length > 0)) {
    missing.push(rule.hint || rule.array.join(' / '))
  }
  if (rule.any && !rule.any.some((k) => fieldPresent(json[k]) || (Object.prototype.hasOwnProperty.call(json, k) && json[k] === false))) {
    missing.push(rule.hint || rule.any.join(' / '))
  }
  return { ok: missing.length === 0, kind, missing }
}

/** 格式补问文书：只补字段、不改结论；上一轮原文截 4000 字防超上下文。 */
export function repairTask({ kind, prevText = '', missing = [] } = {}) {
  const rule = RESULT_CONTRACT[kind]
  const need = (missing && missing.length ? missing.join('、') : (rule && rule.hint) || '原定字段')
  return [
    `你上一轮的回报缺少契约字段：${need}。`,
    '请**只重发一个 JSON 代码块**，字段按原定契约补齐；结论、证据、数字一律不得改动（这不是重新办理，只是把回报写完整）。',
    rule?.array ? `要求：${rule.array.join(' 或 ')} 必须是非空数组。` : '',
    rule?.any ? `要求：${rule.any.join(' 或 ')} 至少一项在场（true/false 都算在场，缺字段不算）。` : '',
    '',
    '【上一轮原文（仅供补格式，不要复述）】',
    String(prevText || '').slice(0, 4000),
  ].filter(Boolean).join('\n')
}

/** 归一化敕令：把中书省的各种字段写法收敛成内部结构。 */
export function normalizeOrders(draft) {
  const raw = draft?.['敕令'] ?? draft?.['orders'] ?? [];
  if (!Array.isArray(raw)) return [];
  const byName = new Map(MINISTRIES.map((m) => [m.name, m]));
  const alias = new Map([
    ['吏部', '吏部'], ['li', '吏部'], ['人事', '吏部'],
    ['户部', '户部'], ['hu', '户部'],
    ['礼部', '礼部'], ['li2', '礼部'],
    ['兵部', '兵部'], ['bing', '兵部'],
    ['刑部', '刑部'], ['xing', '刑部'],
    ['工部', '工部'], ['gong', '工部'],
  ]);
  return raw
    .map((o, i) => {
      if (!o || typeof o !== 'object') return null;
      const deptRaw = String(o['部'] ?? o['ministry'] ?? o['dept'] ?? '').trim();
      const dept = alias.get(deptRaw) ?? deptRaw;
      if (!byName.has(dept)) return null;
      return {
        id: String(o['编号'] ?? o['id'] ?? `敕-${i + 1}`),
        ministry: dept,
        task: String(o['任务'] ?? o['task'] ?? '').trim(),
        deliverable: String(o['交付物'] ?? o['deliverable'] ?? '').trim(),
        acceptance: String(o['验收'] ?? o['acceptance'] ?? '').trim(),
        dependsOn: Array.isArray(o['依赖'] ?? o['dependsOn']) ? (o['依赖'] ?? o['dependsOn']).map(String) : [],
      };
    })
    .filter((o) => o && o.task);
}

/** 从子 agent 的 ContentBlock[] 里取纯文本。 */
export function blocksToText(output) {
  if (!Array.isArray(output)) return '';
  return output
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** 摘要一行（用于 UI 与工具回执）。 */
export function oneLine(text, n = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/* ───────────────────────── 分支种子（朝堂信息另起分支对话） ───────────────────────── */

/**
 * 分支范围：整场朝议 / 中枢某一省 / 御史台 / 六部中的某一部。
 * 用「面板上点哪块信息，就带哪块走」——不把整场塞进每一次分支。
 */
export const BRANCH_SCOPES = ['all', COMPTROLLER.scope, 'taizi', 'zhongshu', 'menxia', 'shangshu', 'censor', ...MINISTRIES.map((m) => m.name)];

/** 范围说明（写进种子的抬头，让分支里的 agent 知道手上是什么）。 */
function scopeLabel(scope) {
  if (scope === 'all') return '整场朝议文书';
  if (scope === 'taizi') return '太子分拣文书';
  if (scope === 'zhongshu') return '中书省拟敕文书';
  if (scope === 'menxia') return '门下省审覆文书';
  if (scope === 'shangshu') return '尚书都省文书（敕令分派 / 奏疏 / 注记）';
  if (scope === 'censor') return '御史台按劾文书';
  if (scope === COMPTROLLER.scope) return '内侍监计度文书（token 结账与限额）';
  const si = parseSiScope(scope);
  if (si) return si.si ? `${si.dept}·${si.si}（二十四司之一）文书` : `${si.dept}下发二十四司文书（派工 + 四司回报）`;
  return `${scope}回报`;
}

/** 司回报的状态中文（摘要用；结论字段缺失时退到它）。 */
const SI_STATUS_CN = { running: '在办', done: '已成', warn: '带疑', error: '失手', idle: '未派差事' };

/**
 * 二十四司的浓缩摘要（奏疏与整场分支用）：每司一行，够看结论，不搬原文。
 * 全文在 /court/api/run 快照与面板节点里。
 */
export function siDigestText(run) {
  const entries = Object.entries((run && run.si) || {});
  const lines = [];
  for (const [dept, rec] of entries) {
    const bureaus = (rec && rec.bureaus) || [];
    if (!bureaus.length) continue;
    const idle = siList(dept).length - bureaus.length;
    lines.push(`### ${dept}（${bureaus.length} 司承差${idle > 0 ? `，${idle} 司未派` : ''}${rec.fallback ? ' · 本部自理' : ''}）`);
    for (const b of bureaus) {
      const concl = b.conclusion || siConclusion(b.json) || SI_STATUS_CN[b.status] || b.status;
      lines.push(`- ${b.name}（${b.head || ''}）：${concl} —— ${oneLine(b.brief || b.error || '', 80) || '（无回报）'}`);
    }
  }
  return lines.join('\n');
}

/** 某部「下发 + 四司回报」全文（该部/该司的分支文书要给原文，不能只给摘要）。 */
export function siDeptText(run, dept, perPart = 6000) {
  const rec = run && run.si && run.si[dept];
  if (!rec) return '';
  const parts = [];
  const plan = (rec.plan || []).map((p) => `· ${p.si}（${p.head}）：[${(p.orders || []).join('、') || '未标号'}] ${p.task}\n  交付物：${p.deliverable || '—'}\n  验收：${p.acceptance || '—'}`);
  if (plan.length) parts.push(`── 下发四司的差事 ──\n${plan.join('\n')}`);
  const self = (rec.selfHandled || []).map((x) => `· [${x.orders?.join('、') || '—'}] ${x.reason || '由本部自理'}`);
  if (self.length) parts.push(`── 本部自理（未下发）──\n${self.join('\n')}`);
  for (const b of rec.bureaus || []) {
    parts.push(`── ${dept}${b.name}（${b.head || ''} · ${b.status}）──\n${cut(b.text || b.error || '', perPart) || '（无回报）'}`);
  }
  return parts.join('\n\n');
}

const cut = (text, n) => {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length > n ? `${s.slice(0, n)}\n……（本段过长，已截断至 ${n} 字；要全文请在原会话用 court_status）` : s;
};

const sec = (title, body) => (body ? `\n── ${title} ──\n${body}\n` : '');

/**
 * 生成「另起分支对话」的投喂种子：把一场朝议的文书原文整理成一段自洽的上下文。
 *
 * 为什么由 host 生成而不是面板拼：① 中文体例统一，分支里的 agent 读得懂；
 * ② 纯函数可单测（host-smoke 直接断言）；③ 截断口径只有一处，不会前后端各截一套。
 *
 * @param run    engine 内部 run 对象（含 drafts[].text / ministers[].text 等全文）
 * @param scope  BRANCH_SCOPES 之一
 * @param opts   { perPart?: number 单段上限, totalMax?: number 总上限, lineage?: 内侍监重开并账 }
 *               lineage 必传：内侍监结账段要带「重开并账」，与 /court/api/run 全文、奏疏同一口径
 *               （实测缺陷：engine 两处都传 lineage，只有分支这一处漏传，重开过的场次分支文书少一段）。
 * @returns {{ title: string, seed: string, scope: string, chars: number, truncated: boolean }}
 */
export function branchSeed(run, scope = 'all', opts = {}) {
  const perPart = Number.isFinite(opts.perPart) ? opts.perPart : 6000;
  const totalMax = Number.isFinite(opts.totalMax) ? opts.totalMax : 40000;
  const siSel = parseSiScope(scope);
  const sc = siSel ? scope : (BRANCH_SCOPES.includes(scope) ? scope : 'all');
  const want = (k) => sc === 'all' || sc === k;
  const dept = MINISTRIES.some((m) => m.name === sc) ? sc : null;

  const ms = (v) => (typeof v === 'number' && Number.isFinite(v) ? (v / 1000).toFixed(1) + 's' : '—');
  const statusCn = { running: '在朝', done: '退朝', rejected: '封驳不过', error: '失手', dismissed: '散朝' }[run.status] || run.status;

  const head = [
    '【朝堂分支 · 另起对话】',
    `本对话由「三省六部 · 朝堂」面板自朝议 ${run.id} 另起，随信附上${scopeLabel(sc)}原文作为上下文。`,
    '请先读完这些文书，再等我的指令；不要凭这份材料自行开工。',
    '',
    `· 朝议编号：${run.id}`,
    `· 圣旨：${run.edict || '（空）'}`,
    `· 状态：${statusCn}${run.phase ? `（阶段：${run.phase}）` : ''}`,
    `· 用时：${ms((run.endedAt ?? Date.now()) - run.startedAt)}`,
    `· 办事根目录：${run.workspace || '（未记）'}`,
  ].join('\n');

  let body = '';

  if (want('taizi') && run.triage) {
    const t = run.triage;
    const lines = [
      `· 分拣：${t.kind === 'chat' ? '闲聊（不必开朝）' : '旨意'}`,
      t.title ? `· 标题：${t.title}` : '',
      t.urgency ? `· 紧急度：${t.urgency}` : '',
      t.reason ? `· 理由：${t.reason}` : '',
      t.edict ? `\n【规范化圣旨】\n${t.edict}` : '',
      t.acceptance?.length ? `\n【验收口径】\n${t.acceptance.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
      t.reply ? `\n【直接回复】\n${t.reply}` : '',
      run.triageText ? `\n【分拣原文】\n${cut(run.triageText, perPart)}` : '',
    ].filter(Boolean);
    body += sec('太子 · 分拣', lines.join('\n'));
  }

  if (want('zhongshu')) {
    const drafts = (run.drafts || []).filter((d) => d && !d.merged);
    const merged = (run.drafts || []).filter((d) => d && d.merged);
    const blocks = drafts.map((d, i) => {
      const t = cut(d.text || (d.json ? JSON.stringify(d.json, null, 2) : ''), perPart);
      return t ? `### 第 ${i + 1} 稿（${ms(d.ms)}）\n${t}` : '';
    });
    for (const m of merged) blocks.push(`### 并稿\n${cut(m.text || '', perPart)}`);
    body += sec('中书省 · 敕草', blocks.filter(Boolean).join('\n\n') || (run.orders?.length ? `（敕草原文未留存；以下是已归一化的敕令 ${run.orders.length} 条）` : '（无）'));
  }

  if (want('menxia')) {
    const list = (run.reviews || []).map((r) => {
      const lines = [`### 第 ${r.round} 轮 · ${r.accept ? '准奏' : '封驳'}（${ms(r.ms)}）`, r.reason || '（无理由）'];
      if (r.opinions?.length) lines.push('涂归意见：', ...r.opinions.map((s, i) => `${i + 1}. ${s}`));
      if (r.concur?.length) lines.push('附议：', ...r.concur.map((s, i) => `${i + 1}. ${s}`));
      return lines.join('\n');
    });
    body += sec('门下省 · 审覆记录', list.join('\n\n') || '（未审覆）');
  }

  if (want('shangshu')) {
    const orders = (run.orders || []).map((o) => {
      const dep = o.dependsOn?.length ? `\n  依赖：${o.dependsOn.join('、')}` : '';
      return `· [${o.id}] ${o.ministry}：${o.task}\n  交付物：${o.deliverable || '—'}\n  验收：${o.acceptance || '—'}${dep}`;
    });
    body += sec(`尚书都省 · 敕令分派（${(run.orders || []).length} 条）`, orders.join('\n') || '（无）');
    // 奏疏优先取「呈御前的完整奏疏」（engine 的 memorialText：含圣旨/敕令/六部/按劾/终稿，
    // 也是 court_status 给用户看的那一份）；run.memorial.text 只是都省那一次输出的原始 JSON。
    // 实测教训：真实朝议里两者差 3 倍（17,766 字 vs 5,653 字），优先错的那个等于把分支喂成残卷。
    body += sec('尚书都省 · 奏疏（呈御前）', cut(run.memorialText || run.memorial?.text || '', perPart) || '（尚未成疏）');
  }

  if (want('censor') && run.censor) {
    body += sec(`御史台 · 按劾（${run.censor.status === 'done' ? '已按劾' : run.censor.status}）`, cut(run.censor.text || run.censor.error || '', perPart) || '（无产出）');
  }

  // 内侍监：token 结账（v0.6.0）。数字是实测值，不是估算；无实测则如实写「未报」。
  if (want(COMPTROLLER.scope)) {
    body += sec('内侍监 · 计度结账', cut(comptrollerLedgerText(run, opts.lineage), perPart));
  }

  // 二十四司：整场/都省分支给浓缩摘要（24 份全文塞不下也不必塞）；某部或其某一司给原文。
  if (siSel) {
    const rec = (run.si || {})[siSel.dept];
    if (siSel.si && rec) {
      const b = (rec.bureaus || []).find((x) => x.name === siSel.si);
      const plan = (rec.plan || []).find((p) => p.si === siSel.si);
      const head = b || plan;
      body += sec(`${siSel.dept}·${siSel.si} · 承差`, plan
        ? `· [${(plan.orders || []).join('、') || '未标号'}] ${plan.task}\n  交付物：${plan.deliverable || '—'}\n  验收：${plan.acceptance || '—'}`
        : '（本轮未给该司下发差事）');
      body += sec(`${siSel.dept}·${siSel.si} · 回报（${b ? b.status : '无'}）`, cut((b && (b.text || b.error)) || '', perPart) || '（该司本轮未承差）');
    } else {
      body += sec(`${siSel.dept} · 下发二十四司`, cut(siDeptText(run, siSel.dept, perPart), perPart * 2) || '（本轮该部未下发差事）');
    }
  }
  // 整场 / 都省：附二十四司的浓缩摘要（谁承差、结论如何）
  if (!siSel && (sc === 'all' || sc === 'shangshu')) {
    const digest = siDigestText(run);
    if (digest) body += sec('二十四司承差（六部下发 · 摘）', cut(digest, perPart * 2));
  }
  // 某一部的分支：该部的工作就在四司身上，给原文
  if (dept) {
    const txt = siDeptText(run, dept, perPart);
    if (txt) body += sec(`${dept} · 下发二十四司与各司回报`, cut(txt, perPart * 4));
  }

  // 六部回报：整场分支全给；单部只给该部；尚书省分支要给（都省覆核的对象就是它们）。
  const showMinisters = Boolean(dept) || sc === 'all' || sc === 'shangshu';
  const ministers = (run.ministers || []).filter((m) => (dept ? m.name === dept : true));
  if (showMinisters) {
    const blocks = ministers.map((m) => {
      const t = cut(m.text || m.error || '', perPart);
      return t ? `### ${m.name}（${m.status} · ${ms(m.ms)}）\n${t}` : '';
    });
    if (blocks.some(Boolean)) body += sec(dept ? `${dept} · 回报` : '六部回报', blocks.filter(Boolean).join('\n\n'));
  }

  if (sc === 'all' && run.notes?.length) {
    body += sec('都省注记', run.notes.slice(-8).map((n) => `· ${n}`).join('\n'));
  }

  const seedFull = head + '\n' + body;
  const truncated = seedFull.length > totalMax;
  const seed = truncated
    ? seedFull.slice(0, totalMax) + `\n\n……（本文书总长超过 ${totalMax} 字，已截断。要某一部分的全文，请回原会话用 court_status 或面板展开查看。）`
    : seedFull;

  return {
    title: `朝堂分支 · ${run.id}${siSel ? ` · ${siSel.si ? siSel.dept + '·' + siSel.si : siSel.dept + '四司'}` : dept ? ` · ${dept}` : ''}`,
    seed,
    scope: sc,
    chars: seed.length,
    truncated,
  };
}
