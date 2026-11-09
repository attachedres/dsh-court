/**
 * dsh-court · 面板静态预览生成器（零依赖，node tests/preview.mjs）
 *
 * 目的：朝堂面板跑在浏览器里，改完 UI 只能靠断言说「结构对」，看不见长相。
 * 本脚本用与 client-smoke 同一套 vm 沙箱加载 lib/client.js，取内部的 RunCard
 * 渲染出一棵元素树，再用极小的序列化器把它转成 HTML（内联面板自身注入的样式），
 * 产出 evidence/panel-preview.html —— 双击即可看到面板的实际配色与布局，
 * 也可以用无头浏览器截图（msedge --headless=new --screenshot=… file:///…）来肉眼复核。
 *
 * 注意：这是**静态设计预览**，数据是下面的样例，不是活的朝堂面板；
 * 活面板的数据来自 /court/api/*，交互（问对、散朝）在这里不可用，
 * 因此「朝堂问对」那一块用一份写死的 d 直接渲染，只为让人看清它长什么样。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const src = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
/* 名录与作业条规走真来源（协议表 + 条规模块），不在预览里另抄一份样例 */
const P = await import('../lib/protocol.js')
const D = await import('../lib/doctrine.js')

/* ── 与 client-smoke 同款沙箱 ── */
let loaded = null
const sandbox = {
  window: { __ModuleLoader__: { load: (m) => { loaded = m } } },
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  navigator: {},
  fetch: async () => { throw new Error('预览模式不发请求') },
  document: { head: { appendChild() {} }, createElement: () => ({ setAttribute() {}, getAttribute: () => null }), getElementById: () => null },
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(src, sandbox, { filename: 'client.js' })
const exported = loaded.factory(() => { throw new Error('bare require 不可用') })
const I = exported.__internals

/* 预览时给面板一个"服务齐全"的 ctx：否则问对按钮会按「未提供 sessions 服务」渲染成禁用态，
   预览图里十个按钮全是灰的，看的人会以为坏了。 */
exported.apply({
  effect(fn) { return fn() },
  slots: { inject(_slot, cb) { return cb() }, register() { return () => {} } },
  get: (k) => (k === 'sessions' ? { fork: async () => 'preview-child' } : undefined),
})

/* 样式：从源码里取出面板自己注入的那张表（保证预览与线上同源，不另写一份） */
const styleMatch = src.match(/const STYLE = `([\s\S]*?)`\n/)
if (!styleMatch) throw new Error('未能从 lib/client.js 抽取 STYLE（面板样式注入方式变了？）')
const STYLE = styleMatch[1]

/* ── 样例朝议（一场已退朝、六部有事可看、御史台已按劾） ── */
const NOW = Date.now()
const RUN = {
  id: 'court-preview-1',
  edict: '给 dsh-court 面板做一次 UI 重做：呈树状图，尊卑有序；参照 GitHub 的设计语言，主色黑金、副色灰红；朝堂对话要有实际作用且不跳转。',
  status: 'done', state: 'Done', stateCn: '退朝', phase: '退朝', startedAt: NOW - 412000, endedAt: NOW, error: null,
  // 太子分拣（v0.3.0）
  triage: {
    kind: 'edict', reason: '要动面板代码与测试', title: '面板重做：树状 + 就地问对 + 二十四司',
    urgency: 'high', edict: '重做 dsh-court 面板：自上而下的树状朝堂（皇帝—太子—三省—六部（含四司）—御史台），每个节点自带折叠对话，不跳转。',
    acceptance: ['client-smoke 断言 11 张官署与 d0/d1/d2/d3 层级', '证据目录里有真机截图'], reply: '',
  },
  triageText: '{\n  "判": "旨意",\n  "标题": "面板重做：树状 + 就地问对 + 二十四司",\n  "紧急度": "high"\n}',
  triageMs: 8600,
  // 奏折时间线（v0.3.0，状态机流转 + 各段耗时）
  timeline: [
    { at: NOW - 412000, state: 'Pending', text: '待处理 → 太子分拣：接旨分拣' },
    { at: NOW - 403000, state: 'Taizi', text: '太子分拣 → 中书拟敕：拟敕' },
    { at: NOW - 380000, state: 'Zhongshu', text: '中书拟敕 → 门下审覆：提交审覆' },
    { at: NOW - 320000, state: 'Menxia', text: '门下审覆 → 中书拟敕：第2稿重拟' },
    { at: NOW - 300000, state: 'Zhongshu', text: '中书拟敕 → 门下审覆：第2稿审覆' },
    { at: NOW - 281000, state: 'Menxia', text: '门下审覆 → 尚书派工：准奏，敕令下行' },
    { at: NOW - 280000, state: 'Assigned', text: '尚书派工 → 六部办案' },
    { at: NOW - 60000, state: 'Doing', text: '六部办案 → 台省覆核：台省并立' },
    { at: NOW - 20000, state: 'Review', text: '台省覆核 → 退朝' },
  ],
  // 奏折活动流（v0.3.0）
  progress: [
    { at: NOW - 403000, kind: 'flow', text: '待处理 → 太子分拣：接旨分拣' },
    { at: NOW - 395000, kind: 'triage', text: '分拣：旨意·面板重做：树状 + 就地问对 + 二十四司（要动面板代码与测试）' },
    { at: NOW - 380000, kind: 'done', text: '中书舍人：回报——3 条敕令' },
    { at: NOW - 320000, kind: 'warn', text: '给事中·第1稿审覆：带疑——敕令普遍无法验收' },
    { at: NOW - 281000, kind: 'done', text: '给事中·第2稿审覆：回报——准奏' },
    { at: NOW - 250000, kind: 'flow', text: '尚书派工 → 六部办案：3 部并行办案' },
    { at: NOW - 240000, kind: 'done', text: '工部尚书·下发二十四司：回报——两司并行' },
    { at: NOW - 200000, kind: 'done', text: '工部·水部：回报——lib/client.js 已重写' },
    { at: NOW - 60000, kind: 'done', text: '侍御史：回报——按劾 2 条' },
    { at: NOW - 20000, kind: 'flow', text: '台省覆核 → 退朝' },
  ],
  stalled: false, escalationLevel: 0, retryCount: 0, archived: false,
  drafts: [
    { index: 1, ms: 18300, brief: '初稿', text: '{\n  "题本": "面板改成树状朝堂 + 就地问对",\n  "敕令": [\n    { "编号": "敕-1", "部": "工部", "任务": "重写 lib/client.js 的层级与样式", "验收": "client-smoke 全绿" },\n    { "编号": "敕-2", "部": "礼部", "任务": "同步 README 界面一节", "验收": "README 有树状图与问对说明" },\n    { "编号": "敕-3", "部": "刑部", "任务": "审查问对的失败路径与不跳转口径", "验收": "四条失败路径各有断言" }\n  ]\n}' },
    { index: 2, ms: 26700, brief: '重拟：补上验收标准与依赖', text: '{\n  "题本": "面板改成树状朝堂 + 就地问对（据门下涂归修订）",\n  "敕令": [\n    { "编号": "敕-1", "部": "工部", "任务": "重写 lib/client.js：皇帝—三省—六部—御史台的树状层级 + 问对面板", "交付物": "lib/client.js", "验收": "client-smoke 断言 10 张官署与 d0/d1/d2 三层" },\n    { "编号": "敕-2", "部": "礼部", "任务": "同步 README 界面与配置两节", "交付物": "README.md", "验收": "README 含树状图与不跳转口径" },\n    { "编号": "敕-3", "部": "刑部", "任务": "审查问对链路的失败路径与样式外泄", "交付物": "审查结论", "验收": "四条失败路径各有断言" }\n  ]\n}' },
  ],
  reviews: [
    { round: 1, accept: false, ms: 46100, reason: '敕令普遍无法验收：没有一条写明可判定的完成标准，且敕-2 与敕-1 有文件依赖却未标 dependsOn。', opinions: ['逐条补「验收」字段，写明可观察的判定方式', '敕-2 依赖敕-1 的最终结构，请在 dependsOn 中显式声明'], concur: [] },
    { round: 2, accept: true, ms: 32800, reason: '已按涂归意见补齐验收标准与依赖，可行。', opinions: [], concur: ['建议在 context 中写明「样式一律 scope 在 .ct-root 下」为硬要求，避免碰到别的插件'] },
  ],
  orders: [
    { id: '敕-1', ministry: '工部', task: '重写 lib/client.js：皇帝—三省—六部—御史台的树状层级 + 问对面板', deliverable: 'lib/client.js', acceptance: 'client-smoke 断言 10 张官署与 d0/d1/d2 三层', dependsOn: [] },
    { id: '敕-2', ministry: '礼部', task: '同步 README 界面与配置两节', deliverable: 'README.md', acceptance: 'README 含树状图与不跳转口径', dependsOn: ['敕-1'] },
    { id: '敕-3', ministry: '刑部', task: '审查问对链路的失败路径与样式外泄', deliverable: '审查结论', acceptance: '四条失败路径各有断言', dependsOn: [] },
  ],
  ministers: [
    { name: '工部', status: 'done', ms: 195200, brief: 'client.js 重写完成：树状层级 + 10 张官署节点 + 就地问对，19 项断言通过', text: '【工部回报】\n办案：\n- [敕-1] 结论：已成\n  产出：重写 lib/client.js（树状层级 CSS + TreeNode/OfficeNode/DialoguePanel）。\n  证据：lib/client.js；node tests/client-smoke.mjs → 19 项通过\n  遗留：无' },
    { name: '礼部', status: 'done', ms: 84300, brief: 'README 第三节改写为树状图 + 四色说明；补第十一节变更记录', text: '【礼部回报】\n办案：\n- [敕-2] 结论：已成\n  产出：README 第三节重写（层级/配色/问对三步），新增第十一节。\n  证据：README.md\n  遗留：未加截图（面板需浏览器渲染，预览件在 evidence/）' },
    { name: '刑部', status: 'warn', ms: 600100, brief: '审查完成但击穿 600s 单阶段超时：四条失败路径均已覆盖，另指出保留策略缺单段断言', text: '【刑部回报】\n办案：\n- [敕-3] 结论：部分\n  产出：四条失败路径（无会话 id / 无服务 / 空对话 fork / 投喂失败）逐条对照实现；样式外泄用选择器扫描断言。\n  证据：lib/client.js；tests/client-smoke.mjs\n  遗留：审查过程中被单阶段超时截断' },
    { name: '吏部', status: 'done', ms: 42100, brief: '分工与验收标准已核定：10 张官署各一个 scope，互不重叠', text: '【吏部回报】\n办案：\n- 结论：已成\n  产出：核定问对 scope 分工（整场 / 三省 / 御史台 / 六部名），确认无重叠、无遗漏。\n  证据：lib/protocol.js 的 BRANCH_SCOPES 常量\n  遗留：无' },
    { name: '户部', status: 'done', ms: 31500, brief: '成本核算：问对文书单段 6000 / 总 40000 字上限，最大一次投喂约 12k tokens', text: '【户部回报】\n办案：\n- 结论：已成\n  产出：核算问对文书的 token 成本上限；确认截断口径可防 prompt 无限增长。\n  证据：host-smoke「分支种子：超长文书截断并明说」\n  遗留：无' },
    { name: '兵部', status: 'done', ms: 56800, brief: '构建与测试全绿：node --check 四个文件 0，两套冒烟退出码 0', text: '【兵部回报】\n办案：\n- 结论：已成\n  产出：跑通四个 lib 的语法检查与两套冒烟测试。\n  证据：node tests/host-smoke.mjs → 22 项通过；node tests/client-smoke.mjs → 19 项通过\n  遗留：无' },
  ],
  censor: { status: 'done', ms: 220900, brief: '按劾 2 条：礼部称「未加截图」但预览件已生成；工部无异议', text: '【御史台按劾】\n弹劾：\n- 礼部 · 敕-2 · 问题：无据 · 查证：查 evidence/panel-preview.html 确实存在（同批次生成），回报里「未加截图」属实但未提预览件 · 严重度：低\n无异议的部：工部\n总评：本轮回报整体可信，两处措辞与实物略有出入。' },
  memorial: { status: 'done', ms: 202400, brief: '奏疏已成：三项敕令两成一部分，按劾两条均已处置', text: '【尚书都省 · 奏疏】\n总述：面板树状层级与就地问对完成、README 已同步；刑部审查因单阶段超时记 warn，遗留一项断言未补。\n各案：\n- 工部：已成（client-smoke 19 项通过）\n- 礼部：已成（README 第三节与第十一节）\n- 刑部：部分（被 600s 超时截断）\n交付物：\n- lib/client.js（树状面板 + 就地问对）\n- evidence/panel-preview.html（静态设计预览）\n未竟：\n- 保留策略（client 引用释放时机）的独立断言\n请旨：\n- 是否把 stageTimeoutMs 调大到 900s 以容纳重审查' },
  notes: ['敕令准奏：3 条，分派 3 部', '六部并行（3 部）· 二十四司承差', '工部下发二十四司：2 司承差（水部、屯田）', '御史台按劾已成，都省据此重出终稿', '退朝'],
  // 二十四司（v0.2.0）：六部尚书下发本部敕令给四司，四司并行承差，尚书覆核
  siOn: true,
  si: {
    工部: {
      fallback: false,
      dispatch: { status: 'done', ms: 12800, brief: '分派水部、屯田两司' },
      plan: [
        { si: '水部', head: '水部郎中', rank: '从五品上', orders: ['敕-1'], task: '重写 lib/client.js 的层级与样式', deliverable: 'lib/client.js', acceptance: 'client-smoke 全绿' },
        { si: '屯田', head: '屯田郎中', rank: '从五品上', orders: ['敕-3'], task: '核算问对文书成本上限', deliverable: '成本清单', acceptance: '有数字' },
      ],
      bureaus: [
        { name: '水部', head: '水部郎中', rank: '从五品上', duty: '头司：掌经营兴造之众务，城池修浚、土木缮葺、工匠程式', status: 'done', ms: 168000, conclusion: '已成', brief: 'client.js 重写完成：树状层级 + 11 张官署节点 + 就地问对', text: '【水部回报】\n承差：\n- [敕-1] 结论：已成\n  产出：重写 lib/client.js（树状层级 CSS + TreeNode/OfficeNode/TalkBlock）。\n  证据：lib/client.js；node tests/client-smoke.mjs → 35 项通过\n  遗留：无' },
        { name: '屯田', head: '屯田郎中', rank: '从五品上', duty: '掌天下屯田之政令，诸军州管屯九百九十有二', status: 'warn', ms: 240000, conclusion: '部分', brief: '核算完成但被 600s 单阶段超时截断（结论已给出）', text: '【屯田回报】\n承差：\n- [敕-3] 结论：部分\n  产出：算出问对文书单段 6000 / 总 40000 字上限，最大一次投喂约 12k tokens。\n  证据：lib/protocol.js 的 branchSeed 截断口径\n  遗留：未做多分支并行的成本叠加测算' },
      ],
    },
  },
}

/* 状态机中文名（真面板由 /court/api/state 的 states 给，这里写死一份供预览） */
const STATES = {
  Pending: { cn: '待处理' }, Taizi: { cn: '太子分拣' }, Zhongshu: { cn: '中书拟敕' }, Menxia: { cn: '门下审覆' },
  Assigned: { cn: '尚书派工' }, Doing: { cn: '六部办案' }, Review: { cn: '台省覆核' }, Done: { cn: '退朝' },
  Blocked: { cn: '阻滞' }, Cancelled: { cn: '中止' },
}
const STATS = {
  runs: 4, edicts: 3, chats: 1, agents: 86, siBureaus: 21,
  officials: [
    { role: '二十四司', count: 21, avgMs: 96000, done: 17, warn: 3, error: 1 },
    { role: '六部', count: 11, avgMs: 214000, done: 10, warn: 1, error: 0 },
    { role: '中书省', count: 5, avgMs: 41000, done: 5, warn: 0, error: 0 },
    { role: '门下省', count: 5, avgMs: 33000, done: 4, warn: 1, error: 0 },
    { role: '尚书省', count: 8, avgMs: 88000, done: 8, warn: 0, error: 0 },
    { role: '御史台', count: 4, avgMs: 121000, done: 4, warn: 0, error: 0 },
    { role: '太子', count: 4, avgMs: 7600, done: 3, warn: 1, error: 0 },
  ],
}
const TEMPLATES = [
  { id: 'health-check', name: '全面体检', edict: '给 {目录} 做一次全面体检：找出真实缺陷并按优先级修复，跑通既有测试。', context: '只修真实缺陷，不做无关重构。' },
  { id: 'code-review', name: '代码审查', edict: '审查 {文件/目录} 的实现质量与边界条件，列出问题清单并逐条给出可验证的修法。', context: '按严重度排序；能用反例证伪的，给出反例。' },
  { id: 'research', name: '并行调研', edict: '并行调研 {N 个方向}，给出对比结论与推荐方案。', context: '每个方向给出信息来源与不确定性。' },
]

/* v0.6.0：内侍监账（token 计度与限额）——一览条那张计度表、内侍监方牌、事实栏都吃它。
   v0.9.0 再补：可调额度（adjusts）、分部额度（quotas）、各部红线（redlines）与各部账面（depts）——
   数字取真实朝议的量级（真机那场 2.15M／限 5.00M，刑部 4 司），便于看清长相。 */
RUN.comptroller = {
  total: 1284600, fresh: 386000, input: 322000, output: 64000, cacheRead: 898600, cacheWrite: 0,
  budget: 3000000, over: false, warned: false, missing: 0, count: 14, rows: [],
  /* v0.9.0：可调额度的账 */
  remain: 1715400, redline: 400000,
  quotas: { 刑部: 1200000, 工部: 900000 },
  redlines: { 刑部: 300000, 工部: 200000, _run: 400000 },
  adjusts: [
    { at: Date.now() - 900000, by: '皇帝', before: 0, after: 3000000, text: '限额 0 → 3.00M' },
    { at: Date.now() - 420000, by: '面板·御前', before: 3000000, after: 3000000, text: '刑部 分额 600k → 1.20M；刑部 红线 150k → 300k' },
  ],
  depts: [
    { dept: '刑部', used: 1040000, quota: 1200000, remain: 160000, redline: 300000, breach: true, exhausted: false },
    { dept: '工部', used: 210000, quota: 900000, remain: 690000, redline: 200000, breach: false, exhausted: false },
    { dept: '兵部', used: 35000, quota: 0, remain: 1715400, redline: 0, breach: false, exhausted: false },
  ],
  alerts: 1, alertsTotal: 1,
  brief: '入 322k · 出 64k · 缓存读 899k｜共 1.28M／限 3.00M（余 1.72M）',
  text: '累计 1.28M tokens（限 3.00M（占限额 43%））\n· 新算 386k（未命中缓冲之输入 + 输出）｜输出 64k｜缓存写 0｜缓存读 899k\n· 各部用度与红线（v0.9.0）：\n  - 御前余量红线：可用 1.72M，红线 400k\n  - 刑部：已用 1.04M／分额 1.20M，可用 160k，红线 300k（**已跌破红线**）\n  - 工部：已用 210k／分额 900k，可用 690k，红线 200k\n· 御前调额（运行中可调，共 2 次）：\n  - 0 → 3.00M（限额 0 → 3.00M）\n  - 3.00M → 3.00M（刑部 分额 600k → 1.20M；刑部 红线 150k → 300k）\n· 内侍监奏（共 1 条，已上奏皇帝；奏本落盘在奏折阁旁的 alerts/）：\n  - 内侍监奏：刑部可用额度跌破红线——已用 1.04M／分额 1.20M，可用 160k，红线 300k（判据：部额）；已上奏御前，后续按紧要次序办（跌破红线只奏不停，分额用尽才止）。（立案于 15:02）',
}
/* v0.9.0：奏本（跌破红线即上奏皇帝与内侍监）——案卷红条、一览条「奏 n」徽、内侍监方牌都吃它 */
RUN.alertsTotal = 1
RUN.alerts = [{
  seq: 1, at: Date.now() - 480000, kind: 'dept', dept: '刑部', used: 1040000, quota: 1200000, remain: 160000, redline: 300000, basis: '部额',
  text: '内侍监奏：刑部可用额度跌破红线——已用 1.04M／分额 1.20M，可用 160k，红线 300k（判据：部额）；已上奏御前，后续按紧要次序办（跌破红线只奏不停，分额用尽才止）。',
}]

/* v0.8.0：退朝的朝议整体折叠（用户口径）——
   第一张卡（GONE）是**默认**形态：退朝过的一卷只剩案卷头一行（+散场条一行），
   第二张是同一卷点「▸ 展开」之后的样子（文书 / 一览 / 朝堂图 / 散场条都在里面）。
   第三张是普通在朝的朝议（RUN 显式 folded:false —— 它是 done 样例，默认会折）。 */
const tree = I.RunCard({ run: RUN, full: true, sessionId: 'session-preview', states: STATES, folded: false })

/* v0.8.0：长线子智能体（一节点一常任 agent）——
   第三张卡是**在朝**的朝议：方牌上带「n 轮」金徽、卡头写「长线在朝 n/m」、右上给「退朝」（退朝即散场）。
   再下面两块是把节点弹窗直接摆出来（真面板里点节点/「文」「问」才弹）：一块「在朝 · 直连当事人」，
   一块「已退班」——两种形态都看得见。 */
const LIVE = {
  ...RUN,
  id: 'court-preview-3', status: 'running', state: 'Doing', stateCn: '六部办案', phase: '六部并行（3 部）· 二十四司承差',
  scene: 'live', endedAt: null, ms: 268000, disbandedAt: null, disbandWhy: '',
  ministers: RUN.ministers.map((m, i) => (i === 0 ? { ...m, status: 'running', brief: '办案中：水部承差（第 1 轮已交）' } : m)),
  longLine: true,
  crews: [
    { key: 'taizi', label: '太子·分拣', sessionId: 'long-taizi', turns: 1, status: 'idle', alive: true, ms: 8600 },
    { key: 'zhongshu', label: '中书舍人', sessionId: 'long-zs', turns: 2, status: 'idle', alive: true, ms: 45000 },
    { key: 'menxia', label: '给事中·第2稿审覆', sessionId: 'long-mx', turns: 2, status: 'idle', alive: true, ms: 32800 },
    { key: 'shangshu', label: '尚书左仆射·都省覆核', sessionId: 'long-ss', turns: 1, status: 'idle', alive: true, ms: 20200 },
    { key: '工部', label: '工部尚书·覆核四司', sessionId: 'long-gb', turns: 2, status: 'running', alive: true, ms: 128000 },
    { key: 'si:工部:水部', label: '工部·水部', sessionId: 'long-si-1', turns: 1, status: 'idle', alive: true, ms: 168000 },
    { key: 'si:工部:屯田', label: '工部·屯田', sessionId: 'long-si-2', turns: 1, status: 'running', alive: true, ms: 24000 },
    { key: 'censor', label: '侍御史', sessionId: 'long-cy', turns: 1, status: 'idle', alive: true, ms: 220900 },
  ],
}
const liveTree = I.RunCard({ run: LIVE, full: true, sessionId: 'session-preview', states: STATES })

const MODAL_NODE = {
  scope: 'si:工部:水部', name: '水部', office: '水部郎中', rank: '从五品上', seal: '览',
  status: 'done', statusText: '已成', ms: 168000,
  chaishi: '沟洫堰决——本司所辖沟渠堰闸的修浚与决溢处置',
  dutyLine: '差遣：沟洫堰决——本司所辖沟渠堰闸的修浚与决溢处置｜职掌（唐制）：头司：掌经营兴造之众务，城池修浚、土木缮葺、工匠程式',
  jobs: '## 下发到本司的差事（本司差遣：沟洫堰决——本司所辖沟渠堰闸的修浚与决溢处置）\n· [敕-1] 重写 lib/client.js 的层级与样式\n  交付物：lib/client.js\n  验收：client-smoke 全绿',
  report: '## 本司回报（已成 · 已成）\n【水部回报】\n承差：\n- [敕-1] 结论：已成\n  产出：重写 lib/client.js（树状层级 CSS + TreeNode/OfficeNode/TalkBlock）。\n  证据：lib/client.js；node tests/client-smoke.mjs → 46 项通过\n  遗留：无',
  text: '## 下发到本司的差事（本司差遣：沟洫堰决——本司所辖沟渠堰闸的修浚与决溢处置）\n· [敕-1] 重写 lib/client.js 的层级与样式\n  交付物：lib/client.js\n  验收：client-smoke 全绿\n\n## 本司回报（已成 · 已成）\n【水部回报】\n承差：\n- [敕-1] 结论：已成\n  产出：重写 lib/client.js（树状层级 CSS + TreeNode/OfficeNode/TalkBlock）。\n  证据：lib/client.js；node tests/client-smoke.mjs → 46 项通过\n  遗留：无',
}
/* 弹窗样例延后构造：它要用到下面的 FAKE_TALK（分支问对桩） */
/* v0.9.0：内侍监的「计度 · 可调」档——额度可调、各部红线、奏本；只在 scope='neishijian' 这一枚方牌上给 */
const LEDGER_NODE = {
  scope: 'neishijian', name: '内侍监', office: '内侍监', rank: '从三品', seal: '览',
  status: 'running', statusText: '43% 用度·奏1', ms: 268000,
  power: '传宣·计度', duty: '御前用度',
  text: RUN.comptroller.text + '\n\n【内侍监奏】\n· ' + RUN.alerts[0].text,
}
const modalBlocks = () => ({
  type: 'div', props: { className: 'ct-case' }, children: [{
    type: 'div', props: { className: 'ct-case-bd' }, children: [
      { type: I.NodeModal, props: { node: MODAL_NODE, crew: LIVE.crews[5], runId: 'court-preview-3', tab: 'doc', talk: FAKE_TALK, canAsk: true, onClose() {} }, children: [] },
      { type: I.NodeModal, props: { node: { ...MODAL_NODE, scope: '工部', name: '工部', office: '工部尚书', rank: '正三品', chaishi: '', status: 'done', statusText: '已回报', text: '## 承办敕令\n· [敕-1] 重写 lib/client.js 的层级与样式\n  验收：client-smoke 全绿' }, crew: { ...LIVE.crews[4], alive: false, status: 'released' }, runId: 'court-preview-2', tab: 'talk', talk: FAKE_TALK, canAsk: true, onClose() {} }, children: [] },
      { type: I.NodeModal, props: { node: LEDGER_NODE, crew: null, runId: 'court-preview-3', tab: 'budget', run: LIVE, cp: RUN.comptroller, deptNames: ['刑部', '工部', '兵部'], onRefresh() {}, talk: FAKE_TALK, canAsk: true, onClose() {} }, children: [] },
    ],
  }],
})

/* v0.6.0：退朝即散场 + 重开 —— 另起一张卡，给设计复核看「散场条 / 展开朝堂图 / 重开」的长相 */
const GONE = {
  ...RUN,
  id: 'court-preview-2', status: 'done', phase: '退朝', state: 'Done', scene: 'disbanded',
  disbandWhy: '退朝', disbandedAt: Date.now(), reopenOf: 'court-preview-1',
  comptroller: { ...RUN.comptroller, total: 642300, lineage: { count: 1, own: 642300, total: 1926900, prev: [{ id: 'court-preview-1', status: 'dismissed', stateCn: '中止', total: 1284600, budget: 3000000, at: Date.now() - 3600000 }] }, brief: '入 161k · 出 32k · 缓存读 449k｜共 642k／限 3.00M' },
}
const goneTree = I.RunCard({ run: GONE, full: true, sessionId: 'session-preview', states: STATES })
/* 同一卷点开「▸ 展开」之后的整卷（文书 / 一览 / 朝堂图 / 散场条都在里面） */
const goneOpen = I.RunCard({ run: { ...GONE, id: 'court-preview-2b' }, full: true, sessionId: 'session-preview', states: STATES, folded: false })

/* v0.9.3：**置顶那一卷**（用户口径「新对话的树固定在最上方」）——
   列表第一场即「当朝」：默认不折、朝堂图默认展开，且树被提到整卷最前面（卷头之下就是树）。
   预览里故意拿**退休态**（散场）的卷来置顶，好看出「置顶压过退休折叠口径」这件事。 */
const pinnedTree = I.RunCard({ run: { ...GONE, id: 'court-preview-pin' }, full: true, sessionId: 'session-preview', states: STATES, pinned: true })

/* ── 节点内对话的写死样例（静态预览里没有真会话，只为看清长相：
      一格是御座（整场），一格是工部。真面板里它们默认收起，点「问对」才在节点里展开） ── */
const OPEN_TALK = {
  all: {
    open: true, q: '', busy: false,
    note: { kind: 'ok', msg: '已另起分支 session-preview-child（文书 4,120 字随行）—— 就在这一格回话，不跳转' },
    cur: { childId: 'session-preview-child', chars: 4120, running: false, asked: 2 },
    items: [
      { kind: 'ask', text: '【朝堂分支 · 另起对话】…（四万字文书已折叠）…【朕的垂询】门下为何封驳？' },
      { kind: 'reply', text: '回陛下：第一稿敕令普遍不可验收——没有一条写明可判定的完成标准，且敕-2 与敕-1 有文件依赖却未标 dependsOn。' },
    ],
  },
  工部: {
    open: true, q: '工部那条验收标准，凭什么说它是空话？', busy: false, note: null,
    cur: { childId: 'session-preview-gongbu', chars: 1180, running: true, asked: 1 },
    items: [
      { kind: 'ask', text: '【朕的垂询】工部那条验收标准，凭什么说它是空话？' },
      { kind: 'tool', text: 'read' },
      { kind: 'reply', text: '回陛下：敕-1 只写「client-smoke 全绿」，没写跑到哪一项、哪条断言证明层级对。改后标准是「断言 10 张官署与 d0/d1/d2 三层」——可用一次 node tests/client-smoke.mjs 复现。' },
    ],
  },
}
const FAKE_TALK = {
  stateOf: (scope) => OPEN_TALK[scope] || { open: false, q: '', busy: false, note: null, cur: null, items: [], running: false },
  toggle() {}, setQ() {}, ask() {}, stop() {},
}
const talkBlock = {
  type: 'div', props: { className: 'ct-case' }, children: [{
    type: 'div', props: { className: 'ct-case-bd' }, children: [
      { type: I.TalkBlock, props: { talk: FAKE_TALK, scope: 'all', canAsk: true, title: '朝堂对话 · 整场（圣旨）', withToggle: true }, children: [] },
      { type: I.TalkBlock, props: { talk: FAKE_TALK, scope: '工部', canAsk: true, title: '朝堂对话 · 工部' }, children: [] },
    ],
  }],
}

/* ── 元素树 → HTML ── */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const kebab = (s) => s.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
function toHtml(node) {
  if (node == null || node === false || node === true) return ''
  if (Array.isArray(node)) return node.map(toHtml).join('')
  if (typeof node === 'string' || typeof node === 'number') return esc(node)
  if (typeof node !== 'object') return ''
  const type = node.type
  const props = node.props || {}
  /* React 语义：children 就是 props.children；本 shim 把它放在 node.children，展开时要合并回去 */
  if (typeof type === 'function') return toHtml(type(Object.assign({}, props, { children: node.children })))
  const attrs = []
  for (const [k, v] of Object.entries(props)) {
    if (k === 'children' || k === 'key' || k === 'ref' || k.startsWith('on')) continue
    if (k === 'style' && v && typeof v === 'object') {
      const css = Object.entries(v).filter(([, x]) => x != null && x !== '').map(([a, b]) => `${kebab(a)}:${b}`).join(';')
      if (css) attrs.push(`style="${esc(css)}"`)
      continue
    }
    if (k === 'className') { attrs.push(`class="${esc(v)}"`); continue }
    if (v === true) { attrs.push(k); continue }
    if (v === false || v == null) continue
    attrs.push(`${k}="${esc(v)}"`)
  }
  const inner = (node.children || []).map(toHtml).join('')
  return `<${type}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</${type}>`
}

const body = toHtml(pinnedTree) + toHtml(goneTree) + toHtml(goneOpen) + toHtml(tree) + toHtml(liveTree) + toHtml(modalBlocks()) + toHtml(talkBlock)
  /* v0.11.0：总开关（朝堂默认关闭）——两种状态并排看长相：关闭＝灰虚线 + 金底「开启朝堂」，
     开启＝金实线 + 「关闭朝堂」。真面板里它在页头之下、列表之上（唯一一处开关）。 */
  + toHtml({ type: 'div', props: { className: 'ct-case' }, children: [{ type: 'div', props: { className: 'ct-case-bd' }, children: [
    { type: I.PowerBar, props: { enabled: false, settingsFile: 'C:/Users/you/.dsh/court/settings.json' }, children: [] },
    { type: I.PowerBar, props: { enabled: true, settingsFile: 'C:/Users/you/.dsh/court/settings.json' }, children: [] },
  ] }] })
  + toHtml({ type: 'div', props: { className: 'ct-case' }, children: [{ type: 'div', props: { className: 'ct-case-bd' }, children: [
    { type: I.Officials, props: { stats: STATS }, children: [] },
    { type: I.Templates, props: { templates: TEMPLATES }, children: [] },
  ] }] })
  /* v0.5.0：作业条规。面板里这块在「三省六部职权名录」折叠里，预览里直接展开给人看 */
  + toHtml({ type: 'div', props: { className: 'ct-case' }, children: [{ type: 'div', props: { className: 'ct-case-bd' }, children: [
    { type: I.Roster, props: { open: true, roster: { powerLines: P.POWER_LINES, ministries: P.MINISTRIES }, doc: D.doctrineDigest() }, children: [] },
  ] }] })
/* 关键一：面板样式全部 scope 在 .ct-root 之下（这是「不碰别的插件 UI」的实现方式），
   所以预览也必须把内容放进 .ct-root 里，否则整页只有按钮有样式、其余全黑 —— 一眼看像坏了。
   关键二（v0.1.5）：面板底色是 transparent + DSH 主题令牌，预览壳必须给出**与 DSH 深色对话面板
   同一个底色**（dark 下 --dsw-alias-bg-base = #151517），否则预览里看不到「同源」这件事。 */
const wrapped = `<div class="ct-root">${body}</div>`
const page = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>dsh-court 朝堂面板 · 静态设计预览</title>
<style>
:root{color-scheme:dark}
/* 预览壳 = 模拟 DSH 深色对话面板：body 铺的就是面板底色（--dsw-alias-bg-base / #151517），
   面板自身 background:transparent，于是"透出"的就是这个色 —— 与真机一致。 */
html,body{margin:0;background:#151517}
${STYLE}
/* 预览壳：把面板放在一个固定宽度的"视口"里，模拟会话视图的可用宽度 */
.ct-preview-note{padding:10px 18px;font:12px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:#a2a4a6;background:#232324;border-bottom:1px solid #ffffff1f}
.ct-preview-note b{color:#f5c542}
</style></head>
<body>
<div class="ct-preview-note">静态设计预览（数据为样例）· <b>自上而下的树状朝堂（v0.9.0）</b>：皇帝（圣旨）为根 → <b>内侍监（御前计度线：token 计度、可调额度、各部红线）</b> → <b>太子（分拣）</b> → 三省 → 六部退一格挂在尚书省之下 → 御史台走虚线独立轨道（<b>弹劾之台，见红</b>）；六部各带 <b>二十四司</b>（活的司节点：水部/屯田各一格，带官称品级、<b>本司差遣</b>与<b>长线轮次徽</b>）·
  第〇张是 <b>置顶那一卷（v0.9.3，用户口径「新对话的树固定在最上方」）</b>：列表第一场＝当朝——默认不折、朝堂图默认展开，树被提到整卷最前（卷头之下就是树）、卷头吸顶；列表次序＝在办 → 可续办 → 未开朝 → 其余（同档新的在前）——
  第一张卡是 <b>「退朝 · 整体折叠」</b>（v0.8.0 用户口径）：退朝过的朝议默认只剩案卷头一行 + 散场条一行（要点写在那一行里，重开也点得到），第二张是同一卷点 <b>「▸ 展开」</b> 之后的整卷；第三张是普通在朝的朝议；第四张是 <b>长线子智能体</b>——一节点一常任 agent，卡头写 <b>「长线在朝 n/m」</b>、方牌上带 <b>「n 轮」金徽</b>、右上给 <b>「退朝」（退朝即散场）</b>；
  <b>v0.9.0 新增</b>：案卷里多一条 <b>「内侍监奏」朱批线</b>（某部/御前的<b>可用额度跌破红线即上奏</b>，右侧「调额 / 看奏」直通计度档）、一览条计度表末尾的 <b>「奏 n」朱批徽</b>、内侍监方牌状态药丸 <b>「N% 用度·奏n」</b>；
  <b>v0.11.0 新增</b>：页头之下的 <b>总开关</b>（<b>朝堂默认关闭</b>——灰虚线 + 金底「开启朝堂」；拨到开启＝金实线 + 「关闭朝堂」并预告「关闭即收场：在办的叫停、在朝 agent 退班」），下面两张就是它的关闭态与开启态；
  再下面三块是 <b>节点弹窗</b>（真面板里点节点 / 右上「文」「问」才弹）：文书 / 差事 / 问对三档，问对<b>直连当事人本人</b>（它自己领的差事还在上下文里，不必重述文书），已退班则如实说退班并退回分支问对；第三块是内侍监专属的 <b>「计度 · 可调」</b>档——本场限额（定 / +10万 / ×1.5 / ×2 / 撤限额）、<b>六部逐行 + 御前一行的「已用 / 分额 / 可用 / 红线 / 状态」表</b>（跌破与用尽的行标朱批底）、奏本列表 ·
  一览条（主干八态进度轴 + 六部与御史台状态点阵 + <b>内侍监计度表</b>）· <b>御史台按劾</b>拉一条<b>朱批线</b> · <b>奏折时间线</b> ·
  底色 <b>与对话面板同源</b>（--dsw-alias-bg-base，dark=#151517；面板自身 transparent）＋ 金 <b>#f8cf4d</b> / 灰 <b>#a2a4a6</b> / 朱 <b>#ff5a4f</b>（v0.8.0 再提一档：金更亮更饱和，红从「只在报错」扩成一条朱批线）·
  面板样式全部 scope 在 <b>.ct-root</b> 之下（不碰别的插件）· 底部另有 <b>官员总览</b> 与 <b>旨库</b></div>
<div class="ct-preview-viewport">
${wrapped}
</div>
<style>.ct-preview-viewport{max-width:1180px;margin:0 auto}</style>
</body></html>
`

const outDir = join(root, 'evidence')
mkdirSync(outDir, { recursive: true })
const out = join(outDir, 'panel-preview.html')
writeFileSync(out, page, 'utf8')

const countOf = (re) => (body.match(re) || []).length
const boxes = countOf(/class="ct-box /g)
const leaves = countOf(/class="ct-box [^"]*is-leaf"/g)
const cols = countOf(/class="ct-chart-col/g)
const labels = countOf(/ct-label st-/g)
const docRoles = Object.keys(D.doctrineDigest().roles).length
console.log(`已生成 ${out}`)
console.log(`  HTML ${(page.length / 1024).toFixed(1)} KB ｜ 树方牌 ${boxes} 枚（干线箭线 ${countOf(/class="ct-vlink"/g)} 根 · 分叉列 ${cols} 列 · 司叶子 ${leaves} 枚）｜ 状态药丸 ${labels} 枚`)
console.log(`  长线子智能体（v0.8.0）：卡 ${countOf(/ct-case is-live/g)} 张在朝 · 长线徽 ${countOf(/class="ct-crew/g)} 枚 · 弹窗 ${countOf(/class="ct-modal"/g)} 个 · 三档 tab ${countOf(/class="ct-tab/g)} 枚｜ 朱批线 ${countOf(/ct-redline/g)} 条`)
console.log(`  内侍监计度（v0.9.0）：奏本红条 ${countOf(/内侍监奏<\/span>/g)} 处 · 一览条「奏 n」徽 ${countOf(/ct-meter-alert/g)} 枚 · 计度行 ${countOf(/class="ct-ledger-row/g)} 行 · 数字输入格 ${countOf(/ct-input-num/g)} 个 · 调额按钮 ${countOf(/>(定|＋?\+?10万|×1\.5|×2|撤限额)</g)} 枚 · 计度档 tab ${countOf(/计度 · 可调/g)} 枚`)
console.log(`  各部红线（v0.9.0）：红线表 ${countOf(/各部 token 红线/g)} 处 · 跌破/用尽标红行 ${countOf(/ct-ledger-row is-breach/g)} 行 · 御前行 ${countOf(/data-dept="_run"/g)} 行`)
const caseCount = countOf(/class="ct-case[ "]/g)
const foldedCount = countOf(/is-folded/g)
console.log(`  退朝折叠（v0.8.0）：案卷 ${caseCount} 卷 · 折叠成一栏 ${foldedCount} 卷 · 展开 ${caseCount - foldedCount} 卷 · 折叠摘要行 ${countOf(/class="ct-case-sum"/g)} 条`)
console.log(`  置顶那一卷（v0.9.3）：置顶卷 ${countOf(/ct-case is-pinned|is-pinned/g)} 卷 · 「当朝 · 本卷置顶」提示 ${countOf(/ct-pin-note/g)} 处 · 吸顶卷头 ${countOf(/is-pinned[^"]*"\s*>|<div class="ct-case-hd">/g)} 处`)
console.log(`  作业条规（v0.5.0）：技能 ${D.doctrineDigest().skills.length} 份 · 落点角色 ${docRoles} 个 · 条规块 ${countOf(/作业条规（/g)} 处 · 技能全文路径 ${countOf(/SKILL\.md/g)} 处`)
console.log(`  总开关（v0.11.0）：开关 ${countOf(/data-power="/g)} 枚（关闭态 ${countOf(/data-power="off"/g)} / 开启态 ${countOf(/data-power="on"/g)}）· 「开启朝堂」按钮 ${countOf(/>开启朝堂</g)} 枚 · 落盘提示 ${countOf(/开关落盘/g)} 处`)
