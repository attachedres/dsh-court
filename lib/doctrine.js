/**
 * dsh-court · doctrine.js —— 作业条规：把技能池里的两把尺子编进各部
 *
 * v0.5.0：朝堂不再只给「职掌」，还给「作业条规」。条规取自两份开源技能（技能池内已落全文）：
 *  · ponytail（MIT，https://github.com/DietrichGebert/ponytail）
 *      懒惰资深工程师：YAGNI 阶梯、最短可行解、不加未被要求的抽象。
 *  · headroom（Apache-2.0，https://github.com/headroomlabs-ai/headroom）
 *      上下文节流：压工具输出/日志/大文件/RAG 片段，不压用户原话与证据。
 *
 * 设计口径（v0.5.0 用户指定）：
 *  · **规则层**：每部承办提示词里带本部条规（本文件给出；protocol.js 负责拼接）。
 *  · **全文可按需加载**：条规里给出技能全文的落地路径，承办官需要细则时自己 read 全文。
 *  · 零外部依赖：只用 node 内置模块；技能没装也不报错，路径照给（承办官读到不存在再回报即可）。
 *  · 关闭开关：环境变量 DSH_COURT_DOCTRINE=0（调试或对比实验用），默认开。
 *
 * 本文件是 host 侧模块（client.js 不 import 它：面板走 /court/api/state 的 doctrine 摘要）。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DOCTRINE_VERSION = '1'

/** 两份技能的名录：面板与提示词都吃它（license/upstream 是引用出处，不许省）。 */
export const SKILLS = [
  {
    name: 'ponytail',
    version: '4.13.0',
    license: 'MIT',
    upstream: 'https://github.com/DietrichGebert/ponytail',
    about: '懒惰资深工程师：YAGNI 阶梯、最短可行解、不加未被要求的抽象',
  },
  {
    name: 'headroom',
    version: '0.39.1',
    license: 'Apache-2.0',
    upstream: 'https://github.com/headroomlabs-ai/headroom',
    about: '上下文节流：压工具输出/日志/大文件，不压用户原话与证据',
  },
]

/** 技能池根目录：DSH_COURT_SKILLS_DIR（可用 ; 分隔多个）＞ 本机两个已知根。 */
export function skillsRoots() {
  const env = String(process.env.DSH_COURT_SKILLS_DIR || '').trim()
  if (env) return env.split(/[;]/).map((s) => s.trim()).filter(Boolean)
  return [join(homedir(), '.agents', 'skills'), join(homedir(), '.dsh', 'skills')]
}

/** 某技能 SKILL.md 的实际路径（找不到就回落到第一候选路径，路径照给、由承办官自行判断）。 */
export function skillFile(name) {
  const roots = skillsRoots()
  for (const r of roots) {
    const p = join(r, name, 'SKILL.md')
    if (existsSync(p)) return p
  }
  return join(roots[0], name, 'SKILL.md')
}

export const DOCTRINE_ON = String(process.env.DSH_COURT_DOCTRINE ?? '1') !== '0'

/* ───────────────────────── 条规正文 ───────────────────────── */

const LADDER = `【阶梯】（ponytail：从上往下，取第一条站得住的）
① 这事需要存在吗？投机性需求 → 不做，一行说明（YAGNI）。
② 现有产物里已经有了？复用，别重写（先找再写）。
③ 标准库/内置能力能做？用它。
④ 平台原生特性覆盖？用它（原生 ＞ 自造）。
⑤ 已装的依赖能解？用它；不要为几行代码新增依赖。
⑥ 能一行解决？就一行。
⑦ 才轮到「最小可行实现」。
阶梯跑在**读懂问题之后**：先读要动的文件、走通真实流程，再挑台阶。
修 bug 追根因：动手前 grep 所有调用方，一处共享函数加守卫 ＞ 每个调用方各加一个。
不加未被要求的抽象（单实现的接口、单产品的工厂、永不变的配置）；删胜过增；无聊胜过聪明。
非平凡逻辑（分支/循环/解析/钱与安全路径）留**一条**能跑的检查——这是最低验收线，不是可选项。
不为省事砍掉：信任边界的校验、防数据丢失的错误处理、安全与权限、用户明确要求的东西。`

const THROTTLE = `【节流】（headroom：上下文是预算）
能压：工具输出、日志、大文件、重复结构、同构 JSON、检索片段。
不能压：用户原话与需求、结论、证据、错误关键帧、失败断言、安全告警。
① 先量后压：先知道多大（行数/字节/条目）再决定压什么，不凭感觉删。
② 分页与窗口：大文件先看结构（目录树 / grep / 头尾若干行），要细节再定点读，别整文件倒进上下文。
③ 折叠重复：重复行、同构数组、日志模板（时间戳与 ID 归一后聚类）只留一条 + 计数。
④ 保结构标记：文件名、行号、路径、错误类型、断言原文、堆栈关键帧——这些是证据，删了等于没查。
⑤ 引用代替复制：回报贴「路径:行号 + 短摘录」，不整段复制文件。
⑥ 压后自检：压前压后必须能回答同一个问题；答不上来就是压错了，宁可贴原文。
⑦ 可逆：写清「原文在哪、怎么看」；凡压缩过的段落标注「（压缩，原文见 X）」。
红线：不许把没读过的说成读过；不许拿摘要冒充原文引用；失败与告警一律原样保留。`

/* 各部/各官的着力条规：与其职掌对应，写在条规最前面（一句） */
const CRAFT = {
  吏部: '编排水位也该偷懒：不为一次性任务新设角色/协议/流程，先看现有分工能不能承接；分工用表说话，不复述敕令。',
  户部: '算账先量后压：token、耗时、磁盘、依赖都先量再算；能复用已装依赖就不新增；省下的与多花的都要写清。',
  礼部: '对外文字最忌废话：删掉自夸与复述，一篇能说清就不写两篇；体例统一胜过辞藻。',
  兵部: '攻坚走最短能跑通的路：最小的补丁 + 能复现的命令；改了非平凡逻辑就留一条能跑的检查；不留半成品。',
  刑部: '审查就是找过度设计与失真：没有反例的「已验证」不算证据；拿摘要冒充原文的回报按失实论；证据链缺环要指名。',
  工部: '实现按阶梯：标准库 ＞ 平台原生 ＞ 已装依赖 ＞ 自己写；短补丁胜过重构；改动最小且到位。',
  si: '你是承办一格：只出本司真能留下的东西；先量后读、先读后写；回报要短，证据要硬。',
  censor: '按劾多两条：① 「过度设计」——为投机需求新增抽象/依赖/流程，按 YAGNI 弹劾；② 「压缩失真」——用摘要冒充原文、把未读当已读、把压掉的告警当不存在。两条都必须附证据。',
  zhongshu: '拟敕也按阶梯：一条敕令能解决就别拆三条；不为一次性任务造机制；能复用既有产物就不新增交付物。',
  menxia: '审覆时把两条列为可封驳理由：明显过度设计（YAGNI 违例）、与验收口径相悖的上下文失真。',
  shangshu: '奏疏/覆核是**压缩产物**：一页说清「做了什么 / 证据在哪 / 哪里没做完」；压缩不得改变结论，证据一律「路径:行号」。',
  taizi: '分拣即省算：一句闲聊不该换来一场朝议。',
}

/** 某角色的一句着力条规（名录/面板用）。 */
export function craftOf(role) {
  return DOCTRINE_ON ? (CRAFT[role] || '') : ''
}

/** 某角色的条规正文（多行，供人格用）。 */
export function doctrineBlock(role) {
  if (!DOCTRINE_ON) return ''
  const craft = CRAFT[role] || ''
  return `作业条规（v${DOCTRINE_VERSION} · 取自技能池 ponytail + headroom，朝堂办案口径）：
${craft ? `· 本部着力：${craft}\n` : ''}${LADDER}
${THROTTLE}
技能全文（需要细则时用 read 自己读；记不准的条文不要引用）：
 · ponytail：${skillFile('ponytail')}
 · headroom：${skillFile('headroom')}`
}

/** 某角色的条规提醒（一行，供任务书用——长上下文里人格那条可能被冲淡）。 */
export function doctrineLine(role) {
  if (!DOCTRINE_ON) return ''
  const craft = CRAFT[role] || ''
  return `【作业条规（技能池 ponytail + headroom）】${craft ? craft + ' ' : ''}阶梯（YAGNI→复用→标准库→原生→已装依赖→一行→最小实现）＋节流（先量后压、保证据、压后自检）；技能全文在技能池，需细则时 read。`
}

/** 面板用的条规摘要（/court/api/state 里带出去）。 */
export function doctrineDigest() {
  const roles = {}
  for (const k of Object.keys(CRAFT)) roles[k] = CRAFT[k]
  return {
    on: DOCTRINE_ON,
    version: DOCTRINE_VERSION,
    skills: SKILLS.map((s) => ({ ...s, path: skillFile(s.name) })),
    roles,
  }
}
