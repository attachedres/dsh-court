/**
 * dsh-court · index.js —— 三省六部 · 朝堂（host 半边）
 *
 * 组合：ctx.subagents（多智能体原语）+ ctx.tools（court_* 工具）
 *      + ctx.webServer（/court/api，供朝堂面板消费）+ 可选 userQuestions（真人朱批）
 *
 * 零外部依赖：不 import 任何包，避免注入包在解析裸模块名时踩坑。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { BRANCH_SCOPES, EDICT_TEMPLATES, branchSeed, CENSORATE, MINISTRIES, POWER_LINES, SI_BY_DEPT, STATE_FLOW, COMPTROLLER, fmtTokens } from './protocol.js'
import { craftOf, doctrineDigest } from './doctrine.js'
import { createEngine } from './engine.js'

export const name = 'dsh-court'
// 只硬依赖 tools；subagents / webServer / userQuestions 一律走 ctx.get() 延迟解析：
// 声明了却拿不到的服务会让 fiber 永远停在 pending（表现为「已注入但 host ✗、工具不出现」）。
export const inject = ['tools']

const VERSION = '0.12.0'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 落盘诊断：apply 期任何异常都写文件，绝不再出现「静默无 fiber」。 */
function reportError(stage, e) {
  const line = `[${new Date().toISOString()}] ${stage}: ${(e && (e.stack || e.message)) || String(e)}\n`
  const targets = []
  try { targets.push(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'super-injector', 'dsh-court-apply.log')) } catch { /* ignore */ }
  try { targets.push(join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'dsh-court-apply.log')) } catch { /* ignore */ }
  for (const t of targets) {
    try {
      mkdirSync(dirname(t), { recursive: true })
      appendFileSync(t, line)
    } catch { /* 写不进去就算了 */ }
  }
  try { console.error('[dsh-court] ' + line.trim()) } catch { /* ignore */ }
}

/**
 * 诊断落盘（只写「异常路径」的事实，不写正常流水，免得日志变成噪声）。
 * 本机 profile 里 logger 服务并不存在（ctx.get('logger') === undefined），
 * 所以 log() 实际是空操作——凡是必须留下痕迹的结论一律走这里。
 * DSH_COURT_DIAG_DIR 可改目录（测试用，避免污染插件包）。
 */
function note(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`
  const custom = process.env.DSH_COURT_DIAG_DIR
  const targets = []
  if (custom) targets.push(join(custom, 'dsh-court-apply.log'))
  else {
    try { targets.push(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'super-injector', 'dsh-court-apply.log')) } catch { /* ignore */ }
    try {
      const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
      targets.push(join(here, '..', 'dsh-court-apply.log'))
    } catch { /* ignore */ }
  }
  for (const t of targets) {
    try {
      mkdirSync(dirname(t), { recursive: true })
      appendFileSync(t, line)
    } catch { /* 写不进去就算了 */ }
  }
  try { console.log('[dsh-court] ' + msg) } catch { /* ignore */ }
}

function effect(ctx, fn, label) {
  try {
    if (typeof ctx.effect === 'function') return ctx.effect(fn, label)
  } catch (e) { reportError('effect:' + label, e) }
  try { return fn() } catch (e) { reportError('fallback:' + label, e); return undefined }
}

/** 取服务：优先 ctx.get（可选访问，不抛错），退化到属性访问。 */
function svc(ctx, key) {
  try { if (typeof ctx.get === 'function') { const s = ctx.get(key); if (s) return s } } catch { /* 未注册 */ }
  try { return ctx[key] } catch { return undefined }
}

const textOut = () => ({
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
})

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const log = (msg) => { try { logger.info?.(`[dsh-court] ${msg}`) } catch { /* 日志失败静默 */ } }

  const engine = createEngine({
    ctx,
    config: {
      // 总开关（v0.11.0）：默认关闭；面板顶部那枚开关 / court_control { action: 'power' } 拨它
      enabled: config.enabled,
      settingsPath: config.settingsPath,
      settings: config.settings,
      reviewRounds: config.reviewRounds,
      draftCount: config.draftCount,
      censor: config.censor,
      maxParallel: config.maxParallel,
      stageTimeoutMs: config.stageTimeoutMs,
      // 都省收官阶段超时：漏了这一个键 = README 承诺「可配置」而实际配不动
      // （第 3 场朝议的复核报告实测抓到这个漏网，已补）
      reconcileTimeoutMs: config.reconcileTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      model: config.model,
      provider: config.provider,
      historyLimit: config.historyLimit,
      // 不设默认值：交给引擎的 ministerMaxDepth=1（传 0 会被 spawn provider 拒绝）
      ministerMaxDepth: config.ministerMaxDepth,
      // 二十四司承差（v0.2.0）：六部下发 → 四司并行 → 尚书覆核
      si: config.si,
      siMaxPerDept: config.siMaxPerDept,
      siMaxParallel: config.siMaxParallel,
      siTimeoutMs: config.siTimeoutMs,
      // 长线子 agent 名额（v0.10.0「自动限流」）：宿主在朝常任子 agent 的上限（本机实测 8）、
      // 为场外预留的余量、等名额的时限与「用毕即退班」
      crewLimit: config.crewLimit,
      crewReserve: config.crewReserve,
      crewWaitMs: config.crewWaitMs,
      crewTickMs: config.crewTickMs,
      crewDrainIdle: config.crewDrainIdle,
      // 太子分拣（v0.3.0）
      taizi: config.taizi,
      // 状态机 / 停滞处理 / 奏折阁（v0.3.0，参照 cft0808/edict 的 scheduler 与奏折归档）
      stallThresholdSec: config.stallThresholdSec,
      scanIntervalMs: config.scanIntervalMs,
      maxStallRetry: config.maxStallRetry,
      escalationMax: config.escalationMax,
      archive: config.archive,
      archiveLimit: config.archiveLimit,
      archiveDir: config.archiveDir,
      // 内侍监（v0.6.0）：token 计度与限额；预算巡检周期（v0.7.0，在跑的差事靠它掐）
      tokenBudget: config.tokenBudget,
      tokenWarnRatio: config.tokenWarnRatio,
      budgetTickMs: config.budgetTickMs,
      // 内侍监（v0.9.0）：可调额度与各部红线——御前余量红线 / 六部默认红线（0=不设）
      runRedline: config.runRedline,
      deptRedline: config.deptRedline,
      // 长线子智能体（v0.8.0）：一节点一常任 agent；问对（含弹窗直连）的单轮等待上限
      longLine: config.longLine,
      talkTimeoutMs: config.talkTimeoutMs,
      // 回报契约（v0.12.0）：格式补问开关/超时，以及无过滤降级开关（默认禁止）
      schemaRepair: config.schemaRepair,
      schemaRepairTimeoutMs: config.schemaRepairTimeoutMs,
      unsandboxedFallback: config.unsandboxedFallback,
      // 无限制模式（v0.13 · GB-10）：必须在这里转发，否则配置写了也不生效。
      // 只认字面 true（engine 侧已做校验），默认 false 时 GB-01/02 的拒绝行为不变。
      unrestrictedSpawn: config.unrestrictedSpawn,
    },
    log,
  })
  const waitMs = Number.isFinite(config.waitMs) ? config.waitMs : 120000

  /**
   * 朝议子会话的 court_* 统一护栏（v0.12.0）：不只 hold——子 agent 无权查看/散朝/调额。
   * 依据是 sessionId（engine.childIds），不依赖子 agent 自述的角色；宿主不支持 toolFilter
   * 时它是工具面最后一道闸，故六个工具全部挂上。
   */
  const childGuard = (exec) => {
    const id = exec && exec.agent && exec.agent.id
    if (id && engine.isCourtChild(id)) {
      return '驳回：你是朝议中的子会话（办案之部/司或中枢），依制不得调用 court_* 管理工具；需要转达的事项写进回报，由皇帝裁决。'
    }
    return ''
  }

  /** 总开关关闭时的统一回执（v0.11.0）：说清「关了什么、怎么开、什么还能用」。 */
  const closedText = () => '朝堂已关闭（总开关默认关，v0.11.0）：朝堂是重器（一场朝议可拉起十几名常任子 agent，'
    + '而宿主的子 agent 名额按调用方 root 共享、上限 8），没人要它时不占着。\n'
    + '· 开启：面板「朝堂」页顶部的总开关，或 court_control { action: "power", on: true }\n'
    + `· 关闭期间：court_hold / 续办 / 重开 / 问对一律拒绝；查阅不受影响（court_status、court_ministries、court_templates）\n`
    + `· 当前状态：${engine.isEnabled() ? '已开启' : '已关闭'}${engine.settingsFile ? `（开关落盘 ${engine.settingsFile()}）` : ''}`

  /* ───────── 工具 ───────── */

  const holdTool = {
    name: 'court_hold',
    description: `开设朝议（三省六部并行多智能体）。**总开关（v0.11.0）：朝堂默认关闭**——先拨开才开朝（面板「朝堂」页顶部开关，或 court_control { action: "power", on: true }），否则本工具直接回绝。把一件足够大的任务作为「圣旨」交下来，朝堂自动走完：中书省拟敕（分解为分派六部的敕令）→ 门下省审覆（不可行则封驳退回重拟）→ 尚书都省派工 → 六部（吏部人事编排/户部资源成本/礼部文档对外/兵部攻坚执行/刑部审查校验/工部工程实现）**并行办案** → 御史台按劾 ∥ 尚书都省覆核 → 呈奏疏待朱批。
二十四司：默认六部尚书还会把本部敕令**下发本部四司**（二十四官吏：吏部司/司封/司勋/考功 … 工部司/屯田/虞部/水部），四司并行承差后再由尚书覆核成本部回报——部下四司各出一份回报，面板上每司一格可单独问对。**二十四吏各带一件固定差遣**（v0.7.0：分工编排/名分版本/门关过所/沟洫堰决…，各带交付物口径），尚书**按差遣对号入座**派工，并**逐司交代**（派了的写派工，没派的写「未派」理由）；面板每枚司叶子上有差遣小字。传 si:false 可退回「一部一个 agent」的省算口径。
适用：一件事需要多角度专业分工、且各分片互相独立可并行时（如「给 X 项目做一次全面体检并修复」「并行调研 N 个方向并汇总」「大规模改造 + 验证」）。不适用：单文件小改、一问一答、以及必须串行依赖的细碎任务——那些直接自己做更快。
作业条规（v0.5.0）：默认把技能池的两把尺子编进三省、六部与二十四司的承办提示词——ponytail（YAGNI 阶梯 / 最短可行解）与 headroom（上下文节流），技能全文留在技能池供承办官按需 read；御史台另按「过度设计 / 压缩失真」两条口径弹劾。DSH_COURT_DOCTRINE=0 可关。
回执：默认最多等 waitMs（默认 120s），到点未退朝则返回朝议 id，之后用 court_status 查进度。`,
    parameters: {
      type: 'object',
      properties: {
        edict: { type: 'string', description: '圣旨：要办成什么。写清目标与验收口径，越具体越好。' },
        context: { type: 'string', description: '背景与约束（可选）：现状、已知信息、限制、不要做什么。' },
        workspace: { type: 'string', description: '办事根目录（可选）：默认进程 cwd。' },
        ministries: {
          type: 'array', items: { type: 'string' },
          description: '限定只用某几部（可选）：吏部/户部/礼部/兵部/刑部/工部。留空=六部全开。',
        },
        draftCount: { type: 'integer', description: '廷议稿数 1-3（可选，默认 1）：>1 时中书省并行拟多稿取向后并稿。' },
        reviewRounds: { type: 'integer', description: '门下省最多审几轮（可选，默认 2）：每轮封驳则退回中书重拟。' },
        rescript: {
          type: 'string', enum: ['auto', 'human'],
          description: "auto（默认）=朝议结束后把奏疏交回调用方处置；human=结束前直接向真人弹出朱批选项。",
        },
        si: {
          type: 'boolean',
          description: '是否令六部把本部敕令下发本部四司（二十四官吏）并行承差（默认 true）。false=退回一部一个 agent 的省算口径。',
        },
        taizi: {
          type: 'boolean',
          description: '是否先由太子分拣（默认 true）：闲谈、寒暄、一句话能答的直接回，不必开朝；确系旨意才提炼标题与验收口径移交中书省。false=每旨必开朝。',
        },
        longLine: {
          type: 'boolean',
          description: '是否走长线子智能体口径（默认 true，v0.8.0）：一节点一常任 agent，阶段之间复用同一个人（面板问对直连当事人；退朝时统一退班释放）。false=每阶段 spawn 一个一次性 agent（省内存，但节点之间互不相识）。',
        },
        background: { type: 'boolean', description: 'true=立刻返回朝议 id，不等待（配合 court_status）。' },
        tokenBudget: {
          type: 'integer',
          description: '本场 token 限额（可选，0/不传=只计度不禁支）：内侍监按实测 token 计度，用到 80% 先呈报，到限额即停派新差事**并在跑的差事一并叫停**（v0.7.0：勘合只在派新差事时做，在跑的差事靠预算巡检 budgetTickMs 掐）；已产出的部分一律保留，按「可续办的叫停」收场（加限后 court_control { action: "resume", tokenBudget: N } 接着办）。数字口径与 DSH 子代理面板的 tokens 同源。**v0.9.0 起运行中可调**：court_control { action: "budget", tokenBudget: N }。',
        },
        quotas: {
          type: 'object',
          description: '各部 token 分额（可选，v0.9.0）：{"兵部": 400000}——该部可用多少（含其二十四司）。分额用尽 ⇒ 该部受节制：不再给它派新差事（其余各部照办，不整场叫停），并上奏。不设则与全场共用御前限额。',
        },
        redlines: {
          type: 'object',
          description: '各部 token 红线（可选，v0.9.0）：{"兵部": 120000}——该部**可用额度跌破红线即上奏**皇帝与内侍监（红线只奏不停；分额用尽才止）。键可写六部名；也可写 "_run" 给御前余额立一条红线。运行中可改：court_control { action: "budget", redlines: {...} }。',
        },
      },
      required: ['edict'],
    },
    output: textOut(),
    async execute(args, exec) {
      const a = args ?? {}
      if (!engine.isEnabled()) return closedText()
      const agent = exec?.agent
      if (!agent) return '朝议失败：court_hold 必须由 agent 调用（缺少 exec.agent）。'
      if (engine.isCourtChild(agent.id)) {
        return '驳回：你是朝议中的办案之部（或中枢），依制不得自开朝议。请把需求写进你的回报，由皇帝/尚书都省裁量。'
      }
      let run
      try {
        run = await engine.hold({
          edict: a.edict,
          context: a.context,
          workspace: a.workspace,
          ministries: a.ministries,
          draftCount: a.draftCount,
          reviewRounds: a.reviewRounds,
          rescript: a.rescript,
          si: a.si,
          taizi: a.taizi,
          longLine: a.longLine,
          tokenBudget: a.tokenBudget,
          quotas: a.quotas,
          redlines: a.redlines,
          parent: agent,
          signal: exec.signal,
        })
      } catch (e) {
        return `朝议未能开设：${e?.message ?? String(e)}`
      }
      log(`朝议 ${run.id} 已开设：${String(a.edict).slice(0, 60)}`)

      if (a.background === true) {
        return `朝议已开设（后台）：${run.id}\n圣旨：${run.edict}\n用 court_status { "id": "${run.id}" } 查进度与奏疏。`
      }
      await Promise.race([run.done, sleep(waitMs)])
      if (run.status === 'running') {
        return `朝议进行中：${run.id}（已等 ${(waitMs / 1000).toFixed(0)}s，当前阶段：${run.phase}）\n用 court_status { "id": "${run.id}" } 继续查；用 court_dismiss { "id": "${run.id}" } 散朝。`
      }
      return renderRun(run)
    },
  }

  const statusTool = {
    name: 'court_status',
    description: '查看朝堂现况：不带 id 列出近期各场朝议（阶段/六部进度/用时）；带 id 给出该场朝议的完整奏疏（敕令、六部回报、御史台按劾、都省覆核、待御批事项）。detail:"brief" 只取摘要（末稿 + 奏疏前 1200 字），适合先扫一眼再要全文。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '朝议 id（court_hold 返回）；留空=列出近期朝议。' },
        detail: { type: 'string', enum: ['brief', 'full'], description: 'brief=摘要（奏疏截前 1200 字）；full 或省略=完整奏疏（默认就是完整，故省略即全文）。' },
      },
    },
    output: textOut(),
    async execute(args, exec) {
      const denied = childGuard(exec)
      if (denied) return denied
      const a = args ?? {}
      const offBanner = engine.isEnabled() ? '' : '⚠ 朝堂已关闭（总开关默认关，v0.11.0）：只能查阅，不能开朝——面板「朝堂」页顶部开关，或 court_control { action: "power", on: true }。\n'
      if (!a.id) {
        const all = engine.list()
        if (!all.length) return offBanner + '朝堂清净：近期没有朝议记录。'
        return [
          offBanner + `# 朝堂近况（${all.length} 场）`,
          ...all.slice().reverse().map((r) => {
            const s = engine.snapshot(r)
            const depts = s.ministers.map((m) => `${m.name}${m.status === 'done' ? '✓' : m.status === 'warn' ? '△' : m.status === 'running' ? '…' : '✗'}`).join(' ')
            const siN = s.si ? Object.values(s.si).reduce((a, x) => a + ((x.bureaus || []).length), 0) : 0
            const mark = s.archived ? '〔奏折阁〕' : ''
            return `- ${mark}${s.id}｜${s.status}（${s.stateCn || s.state}）｜${s.phase}｜${((s.endedAt ?? Date.now()) - s.startedAt) / 1000 | 0}s｜${depts || '未派工'}${siN ? `｜二十四司 ${siN} 司承差` : ''}\n  圣旨：${String(s.edict).slice(0, 100)}`
          }),
        ].join('\n')
      }
      const run = engine.get(a.id)
      if (!run) return offBanner + `未找到朝议 ${a.id}。`
      // detail 是真参数：'brief' 给摘要；其余（含省略）给完整奏疏。
      // 旧实现里 detail 是空转的（full/brief/省略三种都给同一串），已修。
      if (a.detail === 'brief') return offBanner + renderRun(run, false)
      if (run.status !== 'done') return offBanner + renderRun(run, true)
      return offBanner + (run.memorialText || renderRun(run, true))
    },
  }

  const rosterTool = {
    name: 'court_ministries',
    description: '六部职权名录：列出各部的史实职掌、现代职能、着力点、工具权限与作业条规（ponytail + headroom 的朝堂口径），以及三省与御史台的权力线（谁决定什么、谁不能做什么）。写圣旨或判断「该派哪一部」时先看它。',
    parameters: { type: 'object', properties: {} },
    output: textOut(),
    async execute(args, exec) {
      const denied = childGuard(exec)
      if (denied) return denied
      const L = ['# 三省六部 · 职权名录', '', '## 权力线']
      for (const [k, v] of Object.entries(POWER_LINES)) {
        L.push(`- **${v.office}**（${k}）：${v.power}\n  · 职：${v.duty}\n  · 限：${v.limit}`)
      }
      L.push('', '## 六部（可并行办案；每部可下发本部四司）')
      for (const m of MINISTRIES) {
        L.push(`- **${m.name}**：${m.modern}\n  · 史实职掌：${m.duty}（${m.source}）\n  · 着力点：${m.focus}\n  · 工具：${m.tools.join(', ')}`)
        const si = SI_BY_DEPT[m.name] || []
        L.push(`  · 作业条规：${craftOf(m.name)}`)
        if (si.length) L.push(`  · 二十四司之四（各有差遣）：${si.map((s) => `${s.name}（${s.head}·${s.rank}｜${s.post}：${s.output}）`).join('；')}`)
      }
      L.push(`- **${CENSORATE.name}**（独立监察线，不属六部）：${CENSORATE.modern}\n  · 史实职掌：${CENSORATE.duty}（${CENSORATE.source}）`)
      L.push(`  · 作业条规：${craftOf('censor')}`)
      L.push('', `## 朝议状态机（参照 cft0808/edict 的九态流转；本插件另加阻滞态，共 ${Object.keys(STATE_FLOW).length} 键）`)
      for (const [k, v] of Object.entries(STATE_FLOW)) {
        L.push(`- ${v.cn}（${k}）：主责 ${v.who}${v.next ? ` → 下一态 ${v.next}` : '（终态）'}`)
      }
      L.push('', '## 旨库（court_templates 看全文）')
      for (const t of EDICT_TEMPLATES) L.push(`- ${t.name}：${t.edict}`)
      return L.join('\n')
    },
  }

  const dismissTool = {
    name: 'court_dismiss',
    description: '退朝（散朝）：中止正在进行的朝议，并**当场散场**——长线子 agent（本场各衙的长驻 agent）一律退班释放，面板上官员退班、连线转灰、树收成一栏散场条。叫停过（stopped）的场次也点得动：收场散班并落 dismissed（**散朝不可续办**，要接着办请用 court_control { action: "reopen" } 另起一场）。安全性设计——必须给出 id，或显式 all:true，才会散朝；两者都不给则驳回（本工具全局可见，防其它会话误触把朝堂一锅端）。已产出的部分回报仍保留在 court_status 与奏折阁里。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要中止的朝议 id。' },
        all: { type: 'boolean', description: 'true=中止全部进行中的朝议（与 id 二选一，显式才生效）。' },
      },
    },
    output: textOut(),
    async execute(args, exec) {
      const denied = childGuard(exec)
      if (denied) return denied
      const a = args ?? {}
      const running = engine.list().filter((r) => r.status === 'running').map((r) => r.id)
      if (!a.id && a.all !== true) {
        return running.length
          ? `驳回：court_dismiss 需指明 id，或显式 all:true 才散掉全部朝议。当前在朝：${running.join(', ')}`
          : '驳回：当前没有正在进行的朝议（未指定 id）。'
      }
      const ids = engine.dismiss(a.id)
      if (!ids.length) return '没有正在进行的朝议。'
      const released = await Promise.all(ids.map((x) => Promise.resolve(engine.releaseOf(x)).catch(() => 0)))
      const n = released.reduce((s, x) => s + (x || 0), 0)
      return `已退朝（退朝即散场）：${ids.join(', ')}${n ? `——${n} 名长线子 agent 已退班（会话释放）` : ''}。文书、按劾与奏折阁存档一律保留。`
    },
  }

  const controlTool = {
    name: 'court_control',
    description: `朝议控制（参照三省六部 Edict 的看板操作）：总开关 / 叫停 / 续办 / 重开 / 散朝 / 调额。
· power（v0.11.0）：**朝堂总开关**——本插件默认关闭（不主动占子 agent 名额），拨开才开朝；on:true 开启、on:false 关闭。**关闭即收场**：在办的当场叫停（可续办，文书保留）、在朝的长线子 agent 一律退班还名额；开关落盘（~/.dsh/court/settings.json），重启后仍是拨过的状态。这是**关闭态唯一还能用的动作**（否则关了就没路再打开）。
· stop：叫停正在跑的朝议——中止当前阶段，已产出的部分保留（敕令、各部回报、二十四司回报都在），状态转「阻滞」。
· resume：续办——已有准奏敕令就不重走太子/中书/门下；已交出回报的部不重办，只补没办完的；然后照旧台省覆核 → 都省收官 → 奏疏。若本场是「内侍监告匮而止」的，续办必须同传 tokenBudget 加限（否则一续就再停）。
· reopen：重开（v0.6.0）——散场/退朝过的那一场，照原旨另起一场新朝议（沿用背景、根目录、限额与派工口径）；原场存档一律不动，新场记重开血缘，内侍监把同一道旨意的历次用度并账。
· budget（v0.9.0）：**内侍监调额**——本场 token 限额、各部 token 分额（quotas）、各部 token 红线（redlines）运行中皆可加可减。减到已用之下即按「可续办的叫停」收场；调额后按新额度重新勘合一次（跌破红线即上奏）。
· dismiss：散朝（不再续办），与 court_dismiss 同一口径。
叫停与散朝的差别：stop 可续，dismiss 不可续（要办只能 reopen 另起一场）。
上奏（v0.9.0）：某部/御前的**可用额度跌破红线**即上奏皇帝与内侍监——奏本落 run.alerts（court_status 与面板都能看到），并写入奏折阁旁的 alerts/；红线只奏不停，某部**分额用尽**才停它（不再给该部派新差事，其余各部照办）。`,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '朝议 id（除 power 外必填）。' },
        action: { type: 'string', enum: ['power', 'stop', 'resume', 'reopen', 'dismiss', 'budget'], description: 'power=总开关（on:true 开启 / on:false 关闭朝堂；关闭态唯一可用的动作）/ stop=叫停（可续）/ resume=续办 / reopen=重开（另起一场）/ dismiss=散朝（不可续）/ budget=内侍监调额（改限额、分部额度、各部红线）。' },
        on: { type: 'boolean', description: 'power 时必填：true=开启朝堂（可开朝议），false=关闭（当场收场：在办的叫停、在朝 agent 退班）。' },
        tokenBudget: { type: 'integer', description: 'resume 时=把本场限额加上去（内侍监告匮而止的场次必填）；reopen 时=新一场的 token 限额（不传则沿用原场）；budget 时=本场新限额（0=撤掉限额，只计度不禁支）。' },
        quotas: { type: 'object', description: 'budget 时=改各部 token 分额：{"兵部": 400000}（传 0 即撤掉该部分额）。分额用尽 ⇒ 该部不再派新差事。' },
        redlines: { type: 'object', description: 'budget 时=改各部/御前 token 红线：{"兵部": 120000, "_run": 50000}（传 0 即撤掉该条红线）。可用额度跌破红线即上奏。' },
        background: { type: 'boolean', description: 'reopen 时可选：true=立刻返回新朝议 id，不等首段。' },
      },
      required: ['action'],
    },
    output: textOut(),
    async execute(args, exec) {
      const denied = childGuard(exec)
      if (denied) return denied
      const a = args ?? {}
      // 总开关（v0.11.0）：power 是「关闭态也能用」的那一个动作——否则关了就没路再打开。
      if (a.action === 'power') {
        if (typeof a.on !== 'boolean') {
          return `驳回：power 需要 on（true=开启朝堂，false=关闭）。当前：${engine.isEnabled() ? '已开启' : '已关闭'}`
            + `（开关落盘 ${engine.settingsFile()}）。`
        }
        const r = await engine.setEnabled(a.on, { by: '皇帝' })
        const L = [`朝堂总开关：${r.enabled ? '已开启' : '已关闭'}`
          + `${r.persisted ? `（已落盘 ${r.settingsFile}）` : '（仅内存：本进程未接开关落盘）'}`]
        if (r.persistError) L.push(`· 落盘失败：${r.persistError}——开关在本次进程内有效，重启后会回到默认（关闭）`)
        if (r.stopped.length) L.push(`· 关闭即收场：${r.stopped.join('、')} 已按「可续办的叫停」止住（敕令与各部回报都保留，开启后 court_control { action: "resume" } 可续办）`)
        if (r.released) L.push(`· 在朝长线子 agent：${r.released} 名已退班（名额已还）`)
        L.push(r.enabled
          ? '· 开启后：court_hold 可开朝；关闭会当场收场（在办的叫停、在朝 agent 退班）。'
          : '· 关闭期间：court_hold / 续办 / 重开 / 问对一律拒绝；查阅（court_status 等）不受影响。')
        return L.join('\n')
      }
      if (!a.id) return '驳回：court_control 需要 id。'
      if (a.action === 'budget') {
        const r = engine.adjust(a.id, { tokenBudget: a.tokenBudget, quotas: a.quotas, redlines: a.redlines, by: '皇帝' })
        if (!r.ok) return `未能调额：${r.error}`
        const run = engine.get(a.id)
        const cp = run && run.snapshot ? run.snapshot().comptroller : null
        const L = [
          `内侍监奉旨调额：${a.id}`,
          `· 本场限额：${fmtTokens(r.before.budget)} → ${fmtTokens(r.budget)}${r.budget > 0 ? `（已用 ${fmtTokens((cp && cp.total) || 0)}，余 ${fmtTokens(Math.max(0, r.budget - ((cp && cp.total) || 0)))}）` : '（已撤限额，只计度不禁支）'}`,
        ]
        const qk = Object.keys(r.quotas)
        const rk = Object.keys(r.redlines)
        if (qk.length) L.push(`· 分部额度：${qk.map((k) => `${k} ${fmtTokens(r.quotas[k])}`).join('｜')}`)
        if (rk.length) L.push(`· 红线：${rk.map((k) => `${k === '_run' ? '御前' : k} ${fmtTokens(r.redlines[k])}`).join('｜')}`)
        if (r.fired.length) L.push('', '## 内侍监奏（调额后勘合）', ...r.fired.map((t) => `- ${t}`))
        if (r.stopped) L.push('', `调额后已用超过新限额：依制停派新差事、在跑的差事一并叫停（可续办的叫停，文书都保留）——再加限后续办。`)
        if (cp && cp.depts && cp.depts.length) {
          L.push('', '## 各部账面（已用 / 分额 / 可用 / 红线）')
          for (const d of cp.depts) L.push(`- ${d.dept}：已用 ${fmtTokens(d.used)}${d.quota > 0 ? `／分额 ${fmtTokens(d.quota)}` : ''}${d.remain === null ? '' : `，可用 ${fmtTokens(Math.max(0, d.remain))}`}${d.redline > 0 ? `，红线 ${fmtTokens(d.redline)}` : ''}${d.breach ? '（已跌破红线）' : ''}${d.exhausted ? '（分额已尽，不再派新差事）' : ''}`)
        }
        return L.join('\n')
      }
      if (a.action === 'stop') {
        const ids = engine.stop(a.id)
        if (!ids.length) return `未叫停：${a.id} 不在办（可能已退朝/已叫停/是奏折阁存档）。`
        return `已叫停：${a.id}（已产出的部分保留；用 court_control { id: "${a.id}", action: "resume" } 续办）`
      }
      if (a.action === 'resume') {
        const r = engine.resume(a.id, { tokenBudget: a.tokenBudget })
        if (!r.ok) return `未能续办：${r.error}`
        await Promise.race([r.done, sleep(waitMs)])
        const run = engine.get(a.id)
        if (run && run.status === 'running') return `续办中：${a.id}（当前 ${run.state || run.phase}）\n用 court_status { "id": "${a.id}" } 查进度。`
        if (run && run.status === 'stopped' && run.tokens && run.tokens.over) {
          return `又被内侍监止住：${a.id} 已用 ${fmtTokens(run.tokens.total)}／限 ${fmtTokens(run.tokens.budget)} tokens——再加限后续办。`
        }
        return renderRun(run || {}, true)
      }
      if (a.action === 'reopen') {
        const r = await engine.reopen(a.id, { parent: exec?.agent, tokenBudget: a.tokenBudget })
        if (!r.ok) return `未能重开：${r.error}`
        const run = engine.get(r.id)
        const from = engine.get(r.from)
        const prev = (from && from.tokens && from.tokens.total) || 0
        if (a.background === true || (run && run.status === 'running')) {
          return `已重开：${r.id}（自 ${r.from} 照原旨另起一场）${prev ? `\n前场用度：${fmtTokens(prev)} tokens（内侍监并账，限额仍按本场计）` : ''}\n用 court_status { "id": "${r.id}" } 查进度；用 court_dismiss { "id": "${r.id}" } 散朝。`
        }
        return renderRun(run || {}, true)
      }
      if (a.action === 'dismiss') {
        const ids = engine.dismiss(a.id)
        if (!ids.length) return `未退朝：${a.id} 不在办（可能已退朝/已散场/是奏折阁存档）。`
        const released = await Promise.all(ids.map((x) => Promise.resolve(engine.releaseOf(x)).catch(() => 0)))
        const n = released.reduce((s, x) => s + (x || 0), 0)
        return `已退朝（退朝即散场）：${ids.join(', ')}${n ? `——${n} 名长线子 agent 已退班` : ''}`
      }
      return `未知 action：${a.action}（可选 power / stop / resume / reopen / dismiss / budget）`
    },
  }

  const templatesTool = {
    name: 'court_templates',
    description: '旨库（圣旨模板）：九条常用下旨口径（全面体检/代码审查/功能落地/疑难排障/结构改造/性能优化/文档补齐/并行调研/发布准备）。把 {占位} 填上即可用 court_hold 下旨。',
    parameters: { type: 'object', properties: {} },
    output: textOut(),
    async execute(args, exec) {
      const denied = childGuard(exec)
      if (denied) return denied
      const L = ['# 旨库 · 圣旨模板（参照 cft0808/edict 的「旨库」）', '']
      for (const [i, t] of EDICT_TEMPLATES.entries()) {
        L.push(`${i + 1}. **${t.name}**（${t.id}）`)
        L.push(`   · 圣旨：${t.edict}`)
        L.push(`   · 背景：${t.context}`)
      }
      L.push('', '用法：填好占位后 court_hold { edict, context }。面板「朝堂」页底部的「旨库」也可以一键复制。')
      return L.join('\n')
    },
  }

  /* 注册是否真的落到**本代**手里（v0.9.2）：热重载交叠时旧 fiber 尚未 dispose，
     下面这些 register 会**全部失败**（'tool "x" is already registered'）——
     那意味着本代的 engine 与工具/服务不是同一个世界，见「单实例守护」。 */
  const ownFailures = []
  for (const tool of [holdTool, statusTool, rosterTool, dismissTool, controlTool, templatesTool]) {
    effect(ctx, () => {
      try { ctx.tools.register(tool) } catch (e) {
        const tag = 'tool:' + tool.name
        if (!ownFailures.includes(tag)) ownFailures.push(tag)   // effect 会走「真 effect + 兜底」两条路，同一件事别记两遍
        throw e
      }
    }, `dsh-court: ${tool.name}`)
  }

  /* ───────── 服务（供面板/其它插件程序化调用） ───────── */
  const api = {
    version: VERSION,
    hold: (opts) => engine.hold(opts),
    status: (id) => (id ? engine.snapshot(engine.get(id)) : engine.list().map((r) => engine.snapshot(r))),
    dismiss: (id) => engine.dismiss(id),
    stop: (id) => engine.stop(id),
    resume: (id) => engine.resume(id),
    reopen: (id, extra) => engine.reopen(id, extra),
    // 内侍监（v0.9.0）：可调额度（限额/分部额度/各部红线）与红线账面、奏本
    adjust: (id, opts) => engine.adjust(id, opts),
    alerts: (id) => { const run = engine.get(id); return run ? { id: run.id, alerts: run.alerts || [], depts: engine.deptRows(run) } : null },
    deptLedger: (id, dept) => { const run = engine.get(id); return run ? engine.deptLedger(run, dept) : null },
    stats: () => engine.stats(),
    // 名额账（v0.10.0）：面板与验收脚本据此看「在朝几名／上限几名／还剩几名」
    crewBudget: () => engine.crewBudget(),
    // 总开关（v0.11.0）：默认关闭；面板顶部开关、其它插件与验收脚本都走它
    enabled: () => engine.isEnabled(),
    power: (on, opts) => engine.setEnabled(on, opts),
    settingsFile: () => engine.settingsFile(),
    templates: () => EDICT_TEMPLATES,
    states: () => STATE_FLOW,
    roster: () => ({ powerLines: POWER_LINES, ministries: MINISTRIES, censorate: CENSORATE, siByDept: SI_BY_DEPT }),
    // 作业条规摘要（v0.5.0）：面板与其它插件都可程序化读到「编了哪两份技能、落在哪些角色上」
    doctrine: () => doctrineDigest(),
    // 朝堂文书 → 分支种子（面板「另起分支对话」与其它插件共用同一份文本口径）
    // lineage 一并传：内侍监结账段的重开并账与 /run 全文、奏疏同口径（v0.7.0 修）
    branch: (id, scope) => { const run = engine.get(id); return run ? branchSeed(run, scope, { lineage: engine.lineage(run) }) : null },
    // 长线子智能体（v0.8.0）：名册与「直连当事人」的问对
    crews: (id) => { const run = engine.get(id); return run ? engine.crews(run) : [] },
    crewOf: (id, scope) => { const run = engine.get(id); return run ? engine.crewOf(run, scope) : null },
    talk: (opts) => engine.talk(opts),
    subscribe: (fn) => engine.subscribe(fn),
  }
  try {
    // 注意：ctx.set 只能覆写「本 fiber 已 provide」的服务，首次注册必须走 ctx.provide
    //（否则报 'cannot set property "court" without provide'——实测踩到并已修）。
    // provide 自带 fiber effect，卸载时自动注销。
    if (typeof ctx.provide === 'function') ctx.provide('court', api)
    else if (typeof ctx.set === 'function') ctx.set('court', api)
    log('服务 ctx.court 已注册（provide）')
  } catch (e) { ownFailures.push('service:court'); reportError('service:court', e); log(`服务注册失败（不影响工具）：${e?.message ?? e}`) }

  /* ── 单实例守护（v0.9.2；真机实测的「脑裂」）─────────────────────────────
     2026-10-06 16:30:43 本机实测：改 lib/*.js 触发自动重载，而旧 fiber 尚未 dispose，
     本代 6 个工具与 court 服务**全部注册失败**（"already registered"），
     但 apply 照旧往下走、把 /court/api 挂到了本代自己的 engine 上 —— 结果：
       工具 → 旧代 engine（朝议起在这里）；面板 / HTTP → 本代 engine（面板上「尚无朝议」）。
     两边都不报错，只有把工具回执与面板对照才看得出来（本轮真机就是这么抓到的）。
     对策：面板路由是**全局资源**（一个前缀只挂一条），只有「确实把工具与服务拿到手」
     的那一代才有资格挂它。拿不到就 fail-closed：本代不挂路由、不挂重试定时器、
     不注入提示词，只留一条响亮的诊断——宁可面板还跑旧代码，也不要面板与工具分家。
     恢复办法：一次干净重载（dev_reload_package dsh-court）或重启 DSH。 ── */
  if (ownFailures.length) {
    globalThis.__dshCourtSplit = { at: new Date().toISOString(), pid: process.pid, version: VERSION, failures: ownFailures }
    note(`单实例守护：本代（v${VERSION}）未能拿到 ${ownFailures.join('、')} —— 说明上一代仍在朝（热重载交叠）。`
      + `本代**不挂面板路由**（否则面板与工具会各看一场朝堂，且都不报错）；面板仍由上一代服务。`
      + `要换到新代码：干净重载（dev_reload_package dsh-court）或重启 DSH。`)
    return
  }

  /* 反面：本代把工具与服务都拿到了 ⇒ 脑裂已经解开，上一代留下的标记必须在这里清掉。
     那条标记是**实时诊断**（「本代 fail-closed、面板仍跑旧代码」），不是历史账：
     留着会让下一个来查的人把「曾经脑裂过」读成「现在还在脑裂」。
     2026-10-06 真机实测：v0.9.3 干净重载后工具通道与 HTTP 通道早已一致
     （runs 数相同、version 相同、6 个工具全在），而 globalThis.__dshCourtSplit 上
     仍挂着 09:50:41Z 那次失败的旧记录（pid/version 都是上一代的）。
     这也是本版（v0.9.4）唯一的改动：不修行为，只让这条诊断说「现在时」。
     实测补充（2026-10-06 18:0x，本机）：若上一代迟迟不 dispose，后续每一次重载尝试
     都会再失败一次、把标记重新盖上——所以「标记还在」只说明**最近一次装载尝试**失败了，
     不等于当前服务不健康：判健康要看工具通道与 HTTP 通道是否一致（runs 数 + version）。 */
  if (globalThis.__dshCourtSplit) globalThis.__dshCourtSplit = null

  /* ───────── 面板 API ───────── */
  // 面板路由有两个「静默失效」窗口，实测都踩过，所以这里不写成一次性注册：
  //   ① 启动加载顺序：apply 期 webServer 还没起来 → 那次注册根本没人接，
  //      而四个工具照旧全好（工具只依赖 tools），从外面看是「插件正常、面板永远 404」；
  //   ② 热重载交叠：新 fiber 先挂上路由、旧 fiber 的 dispose 随后按同路径摘掉 → 路由凭空消失。
  // 对策：拿不到服务就定时重试；挂上后记住「表里那条是不是我挂的」，卸载时只摘自己那条。
  const PANEL_PATH = '/court/api'

  const panelHandler = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const send = (code, body) => {
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          const action = url.pathname.replace(/^\/court\/api\/?/, '') || 'state'
          if (action === 'state') {
            // 内侍监：列表刷新时对在朝的场次补采一次 token（收工时的终值仍在 worker 里覆盖）
            for (const r of engine.list()) {
              if (r.status === 'running' && typeof engine.refreshTokens === 'function') { try { engine.refreshTokens(r) } catch { /* 计度失败不挡面板 */ } }
            }
            const runs = engine.list().map((r) => engine.snapshot(r)).reverse()
            return send(200, {
              ok: true, version: VERSION, runs,
              // 总开关（v0.11.0）：面板顶部那枚开关读它；enabledSource 说明这个状态是哪来的
              // （default/config/settings.json），免得「关了没开过」与「拨过关了」分不清
              enabled: engine.isEnabled(),
              enabledSource: engine.enabledFrom ? engine.enabledFrom() : undefined,
              settingsFile: engine.settingsFile ? engine.settingsFile() : undefined,
              roster: { powerLines: POWER_LINES, ministries: MINISTRIES.map((m) => ({ name: m.name, modern: m.modern, duty: m.duty, focus: m.focus, si: SI_BY_DEPT[m.name] || [] })), censorate: CENSORATE, comptroller: COMPTROLLER },
              // 官员总览（edict 的「官员总览」口径）与旨库：面板底部两块折叠吃它们
              stats: engine.stats(),
              templates: EDICT_TEMPLATES,
              states: STATE_FLOW,
              doctrine: doctrineDigest(),
              // 工具面白名单（v0.13·宿主适配）：applied=白名单真落实了；unfiltered=没落实。
              // 面板与验收脚本据此判断「制度真的落地」，而不是只看配置写了什么。
              toolFilter: typeof engine.toolFilterReport === 'function' ? engine.toolFilterReport() : undefined,
              live: runs.filter((r) => r.status === 'running').length,
            })
          }
          if (action === 'power') {
            // 总开关（v0.11.0）：面板「朝堂」页顶部那枚开关走这条。不带 on = 只读回现状（GET 也安全）。
            // 这是关闭态下**唯一**能改状态的路由——否则关了就没路再打开。
            const raw = url.searchParams.get('on')
            if (raw === null || raw === '') {
              return send(200, { ok: true, enabled: engine.isEnabled(), settingsFile: engine.settingsFile() })
            }
            const want = raw === '1' || raw === 'true' || raw === 'on'
            const r = await engine.setEnabled(want, { by: '面板·御前' })
            return send(200, { ok: true, ...r })
          }
          if (action === 'memorials') {
            // 奏折阁：已归档的朝议（含本进程外的历史）
            const all = engine.list().filter((r) => r.archived)
            return send(200, { ok: true, dir: engine.archiveDir(), count: all.length, memorials: all.map((r) => engine.snapshot(r)).reverse() })
          }
          if (action === 'run') {
            const id = url.searchParams.get('id')
            const run = engine.get(id)
            if (!run) return send(404, { ok: false, error: 'not found' })
            if (typeof engine.refreshTokens === 'function') { try { engine.refreshTokens(run) } catch { /* 计度失败不挡面板 */ } }
            // 全文（各部回报 / 按劾 / 奏疏原文）只在这条路由给；/state 保持轻量
            return send(200, { ok: true, snapshot: engine.snapshot(run, { full: true }), memorial: run.memorialText })
          }
          if (action === 'branch') {
            // 「朝堂信息另起分支对话」的种子文本：面板点某块信息 → 取这份 → fork 当前会话 → 投喂 → 跳转。
            // 由 host 出文本（体例统一、截断口径唯一、纯函数可单测），面板不做拼装。
            const id = url.searchParams.get('id')
            const run = engine.get(id)
            if (!run) return send(404, { ok: false, error: 'not found' })
            const scope = url.searchParams.get('scope') || 'all'
            return send(200, { ok: true, ...branchSeed(run, scope, { lineage: engine.lineage(run) }), scopes: BRANCH_SCOPES })
          }
          if (action === 'dismiss') {
            // 退朝即散场（v0.8.0）：中止 + 收场 + 长线子 agent 退班（释放会话）。
            // 与 court_dismiss 同一授权口径：不带 id 必须显式 all=1，
            // 否则一个 GET/POST 就能把全局在跑的朝议一锅端（本路由无鉴权，故必须自守）。
            const id = url.searchParams.get('id')
            const all = url.searchParams.get('all')
            if (!id && all !== '1' && all !== 'true') {
              return send(400, { ok: false, error: 'dismiss 需指明 id，或显式 all=1；未指定即拒绝（防误散全朝）' })
            }
            const ids = engine.dismiss(id || undefined)
            // 等退班真的落地再回执：面板要显示「n 名长线 agent 已退班」，不能只喊口号
            const released = await Promise.all(ids.map((x) => Promise.resolve(engine.releaseOf(x)).catch(() => 0)))
            return send(200, {
              ok: true, dismissed: ids,
              released: released.reduce((s, x) => s + (x || 0), 0),
            })
          }
          if (action === 'talk') {
            // 朝堂问对（长线口径，v0.8.0）：面板点开某节点 → 直接问**这个节点的那位 agent 本人**。
            // 与 /branch 的分工：/branch 取文书种子去 fork 一个白纸分支（要重述文书）；
            // 这里问的是当事人（它自己领的差事、交的回报都还在上下文里）。
            const id = url.searchParams.get('id')
            if (!id) return send(400, { ok: false, error: 'talk 需指明 id' })
            const scope = url.searchParams.get('scope') || 'all'
            const q = url.searchParams.get('q') || url.searchParams.get('question') || ''
            const r = await engine.talk({ id, scope, question: q })
            return send(r.ok ? 200 : 400, r)
          }
          if (action === 'crews') {
            // 长线子 agent 名册（面板/其它插件都可读）：本场各节点的在朝 agent 与轮次
            const run = engine.get(url.searchParams.get('id'))
            if (!run) return send(404, { ok: false, error: 'not found' })
            return send(200, { ok: true, id: run.id, longLine: run.longLine !== false, crews: engine.crews(run) })
          }
          if (action === 'budget') {
            // 内侍监调额（v0.9.0）：面板上的「+10万 / ×1.5 / ×2 / 设定值 + 红线编辑」都走这条。
            // 与 court_control { action: "budget" } 同一口径（quota/redlines 用 JSON 串传，避免自定义参数解析）。
            const id = url.searchParams.get('id')
            if (!id) return send(400, { ok: false, error: 'budget 需指明 id' })
            const num = (v) => (v === null || v === '' ? undefined : Number(v))
            const parseObj = (raw) => {
              if (!raw) return undefined
              try {
                const o = JSON.parse(raw)
                return o && typeof o === 'object' ? o : undefined
              } catch { return undefined }
            }
            const tb = num(url.searchParams.get('tokenBudget'))
            const quotas = parseObj(url.searchParams.get('quotas'))
            const redlines = parseObj(url.searchParams.get('redlines'))
            if (tb === undefined && !quotas && !redlines) {
              return send(400, { ok: false, error: 'budget 需给出 tokenBudget / quotas / redlines 中至少一项' })
            }
            if (tb !== undefined && (!Number.isFinite(tb) || tb < 0)) return send(400, { ok: false, error: 'tokenBudget 须为 ≥0 的数（0=撤掉限额）' })
            const r = engine.adjust(id, { tokenBudget: tb, quotas, redlines, by: '面板·御前' })
            return send(r.ok ? 200 : 400, r)
          }
          if (action === 'alerts') {
            // 内侍监奏（v0.9.0）：本场因何上奏、上奏了几次——面板红条与其它插件都读这条
            const run = engine.get(url.searchParams.get('id'))
            if (!run) return send(404, { ok: false, error: 'not found' })
            return send(200, { ok: true, id: run.id, count: (run.alerts || []).length, alerts: run.alerts || [], depts: engine.deptRows(run) })
          }
          if (action === 'control') {
            // 面板的「叫停 / 续办 / 重开」按钮（与 court_control 工具同口径）
            const id = url.searchParams.get('id')
            const act = url.searchParams.get('action') || ''
            if (!id) return send(400, { ok: false, error: 'control 需指明 id' })
            if (act === 'stop') return send(200, { ok: true, stopped: engine.stop(id) })
            if (act === 'resume') {
              const budget = Number(url.searchParams.get('budget'))
              const r = engine.resume(id, { tokenBudget: Number.isFinite(budget) && budget > 0 ? budget : undefined })
              return send(r.ok ? 200 : 400, r.ok ? { ok: true, id } : { ok: false, error: r.error })
            }
            if (act === 'reopen') {
              // 面板没有调用方 Agent：engine.reopen 会退回原场的 parent（同进程内通常仍在）
              const r = await engine.reopen(id)
              return send(r.ok ? 200 : 400, r.ok ? { ok: true, id: r.id, from: r.from } : { ok: false, error: r.error })
            }
            return send(400, { ok: false, error: `未知 action：${act}（可选 stop / resume / reopen）` })
          }
          return send(404, { ok: false, error: `unknown action: ${action}` })
        } catch (e) {
          return send(500, { ok: false, error: e?.message ?? String(e) })
        }
  }

  /** 路由表里「跟 court 有关」的实际键名（键的归一化方式不保证，故按包含匹配）。 */
  const courtKey = (ws) => {
    try {
      for (const k of ws.prefixes.keys()) if (String(k).includes('court')) return k
    } catch { /* ignore */ }
    return undefined
  }

  /** 挂载面板 API，返回是否真的挂上了（以路由表为判据，不听 register 的自述）。 */
  const mountPanel = () => {
    const ws = svc(ctx, 'webServer')
    if (!ws || typeof ws.register !== 'function') return false
    // 幂等 + 自愈：同路径若已有条目（多半是上一次 fiber 的残留，指向已经死掉的引擎），
    // 先摘掉再挂，避免出现「路由在、数据永远空」这种更难查的形态。
    try { const stale = courtKey(ws); if (stale) ws.prefixes.delete(stale) } catch { /* ignore */ }
    let key
    let mine
    effect(ctx, () => {
      const dispose = ws.register({ kind: 'prefix', path: PANEL_PATH, handler: panelHandler })
      key = courtKey(ws)
      mine = key ? ws.prefixes.get(key) : undefined
      return () => {
        // 只有「表里那条还是我挂的」才允许摘——旧 fiber 的 dispose 把新 fiber 的路由摘掉，
        // 正是实测到的路由凭空消失；所以不是我的那条连 dispose 都不能调（它按路径删）。
        let ours = false
        try { ours = !!key && ws.prefixes.get(key) === mine } catch { ours = false }
        if (!ours) return
        try { ws.prefixes.delete(key) } catch { /* ignore */ }
        try { dispose?.() } catch { /* ignore */ }
      }
    }, 'dsh-court: panel api')
    return !!courtKey(ws)
  }

  if (mountPanel()) {
    log(`面板 API 已挂载：${PANEL_PATH}/state`)
  } else {
    // webServer 晚到（启动顺序）→ 定时重试；退朝前一直没来就落盘记一笔，别再静默。
    const retryMs = Number.isFinite(config.panelRetryMs) ? Math.max(50, config.panelRetryMs) : 500
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (mountPanel()) {
        clearInterval(timer)
        note(`面板 API 晚到挂载成功（第 ${tries} 次重试；apply 期 webServer 不可用）：${PANEL_PATH}/state`)
      } else if (tries >= 120) {
        clearInterval(timer)
        note(`面板 API 挂载失败：重试 ${tries} 次仍未拿到 webServer（host 工具不受影响，面板会显示「/court/api 不可达」）`)
      }
    }, retryMs)
    try { timer.unref?.() } catch { /* ignore */ }
    effect(ctx, () => () => clearInterval(timer), 'dsh-court: panel retry timer')
  }

  /* ───────── 可选：向系统提示注入一行（默认关闭，避免 token 污染） ───────── */
  if (config.promptSection === true) {
    const sp = svc(ctx, 'systemPrompt')
    if (sp && typeof sp.section === 'function') {
      effect(ctx, () => sp.section({
        name: 'dsh-court',
        order: 60,
        text: '朝堂可用：遇到需要多角度并行专业分工的大任务时，可用 court_hold 下旨（中书拟敕→门下封驳→六部并行→都省覆核→奏疏待批）；先看 court_ministries 了解六部职权。',
      }), 'dsh-court: prompt section')
    }
  }

  log(`三省六部朝堂已装载（v${VERSION}，六部并行，御史台独立监察，waitMs=${waitMs}；总开关：${engine.isEnabled() ? '已开启' : '已关闭（默认——court_hold 会回绝，拨开见面板顶部开关）'}）`)
}

/* ───────── 回执渲染 ───────── */
/**
 * 长线子 agent 的进度行（工具回执用，v0.8.0）：本场各节点「在朝的是谁、办了几轮」。
 * 面板看树上的「在朝 · n 轮」徽，命令行看这一行——长线与否在两条路上都要看得见。
 */
function crewLines(crews) {
  // 两种入参口径都要吃：引擎内部的 Map（renderRun 拿到的是原始 run）与快照里的数组
  const list = crews instanceof Map
    ? [...crews.values()].map((c) => ({ ...c }))
    : (Array.isArray(crews) ? crews : [])
  if (!list.length) return []
  const alive = list.filter((c) => c.alive)
  const total = list.reduce((a, c) => a + (c.turns || 0), 0)
  const top = list.slice(0, 12).map((c) => `${c.label}×${c.turns}${c.alive ? '' : '（已退班）'}`)
  return [
    `长线子 agent：${list.length} 名节点 agent，共办 ${total} 轮，${
      alive.length ? `在朝 ${alive.length} 名：${alive.slice(0, 8).map((c) => c.label).join('、')}${alive.length > 8 ? '…' : ''}` : '已全部退班（散场）'}`,
    `· 逐节点轮次：${top.join('｜')}${list.length > 12 ? '…' : ''}`,
  ]
}

/**
 * 内侍监奏（v0.9.0）：可用额度跌破红线上的奏——回执里要给皇帝看得见的一节。
 * 面板拉朱批红条、`/court/api/alerts` 给全文，这里给纯文本（工具回执用）。
 * 条数取 `alertsTotal`（**全量**）而不是列表长度（v0.9.0 修，只读审计抓到的死分支）：
 * 快照列表按末 6 条截断，若拿它当总数，「另有 N-6 条未列」永远不会触发，且「共 N 条」会少报。
 */
function alertLines(run) {
  const r = run && typeof run.snapshot === 'function' ? run.snapshot() : run
  const list = (r && r.alerts) || []
  const total = Number.isFinite(r && r.alertsTotal) ? r.alertsTotal : list.length
  if (!total) return []
  const out = [`## 内侍监奏（可用额度跌破红线，共 ${total} 条）`]
  // 标「立案于几时」：奏文是立案时刻的快照，结账段是当前账——不标时刻容易被读成自相矛盾
  const clock = (at) => {
    const d = new Date(Number(at) || Date.now())
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}`
  }
  for (const a of list.slice(-6)) out.push(`- ${a.text}${a.at ? `（立案于 ${clock(a.at)}）` : ''}`)
  if (total > list.length) out.push(`- （另有 ${total - list.length} 条未列；面板「计度 · 可调」档与 /court/api/alerts 可看全部）`)
  return out
}

function renderRun(run, full = true) {
  const s = typeof run.snapshot === 'function' ? run.snapshot() : null
  const r = s ?? run
  const head = `朝议 ${r.id}｜状态 ${r.status}${r.state ? `（${r.stateCn || r.state}）` : ''}｜阶段 ${r.phase}｜用时 ${(((r.endedAt ?? Date.now()) - r.startedAt) / 1000).toFixed(1)}s`
    + (r.scene === 'disbanded' ? '｜已散场' : '')
    + (r.comptroller && r.comptroller.count
      ? `｜内侍监 token ${fmtTokens(r.comptroller.total)}${r.comptroller.budget > 0 ? `／限 ${fmtTokens(r.comptroller.budget)}${r.comptroller.over ? '（已告匮）' : ''}` : ''}${r.comptroller.remain !== null && r.comptroller.remain !== undefined && r.comptroller.budget > 0 ? `（余 ${fmtTokens(Math.max(0, r.comptroller.remain))}）` : ''}`
      : '')
    + ((r.alerts || []).length ? `｜内侍监奏 ${r.alerts.length} 条` : '')
  if (r.status === 'declined' && run.memorialText) return run.memorialText
  if (r.status === 'stopped') {
    return [head, '已叫停：当前阶段中止，已产出的部分保留。', `续办：court_control { "id": "${r.id}", "action": "resume" }`, ...siProgressLines(r.si), ...crewLines(r.crews), ...alertLines(run)].join('\n')
  }
  if (r.status === 'running') {
    const depts = (r.ministers ?? []).map((m) => `${m.name}:${m.status}`).join(' ')
    const siLines = siProgressLines(r.si)
    const stall = r.stalled ? `｜停滞：已升级 ${r.escalationLevel} 级${r.retryCount ? `，重试 ${r.retryCount} 次` : ''}` : ''
    return [
      head + stall,
      `敕令 ${(r.orders ?? []).length} 条${depts ? `｜六部 ${depts}` : ''}`,
      ...siLines,
      ...crewLines(r.crews),
      ...(r.notes ?? []).slice(-3).map((n) => `· ${n}`),
      ...alertLines(run),
    ].join('\n')
  }
  if (r.archived === true && !run.memorialText) {
    // 奏折阁里的历史朝议：没有原文就只给状态与注记
    return [head, '（奏折阁存档：全文见面板或重新下旨）', ...alertLines(run)].join('\n')
  }
  if (run.memorialText) {
    const al = alertLines(run)
    if (full) return [run.memorialText, ...(al.length ? ['', ...al] : [])].join('\n')
    if (run.memorialText.length <= 1200) return `${head}\n\n${run.memorialText}${al.length ? '\n\n' + al.join('\n') : ''}`
    return `${head}\n\n${run.memorialText.slice(0, 1200)}\n\n……（摘要，已截断；要全文请用 detail:"full" 或省略 detail）${al.length ? '\n\n' + al.join('\n') : ''}`
  }

  // 未产生奏疏的两种收场：封驳不过 / 中止。都要让调用方拿到可据以重下的东西。
  const out = [head]
  if (r.status === 'rejected') {
    out.push('', '## 门下省封驳记录（依制：封驳不过则敕令不施行）')
    for (const rev of run.reviews ?? []) {
      out.push(`### 第 ${rev.round} 轮 · ${rev.accept ? '准奏' : '封驳'}`)
      if (rev.reason) out.push(rev.reason)
      for (const o of rev.opinions ?? []) out.push(`- ${o}`)
    }
    const lastDraft = (run.drafts ?? []).filter((d) => !d.merged).slice(-1)[0]
    if (lastDraft) {
      out.push('', '## 最后一稿敕草（未经准奏，仅备重拟参考）')
      out.push(lastDraft.text || JSON.stringify(lastDraft.json ?? {}, null, 2))
    }
    out.push('', '## 下一步可选', '- 收窄圣旨范围后重开朝议（court_hold）', '- 提高 reviewRounds 让中书有更多改拟轮次', '- 若认为门下过严，可在圣旨 context 中写明判据与优先级')
  } else if (r.error) {
    out.push(`中止原因：${r.error}`)
  }
  const siLines = siProgressLines(r.si)
  if (siLines.length) out.push('', '## 二十四司承差（六部下发）', ...siLines)
  const cl = crewLines(r.crews)
  if (cl.length) out.push('', '## 长线子智能体（一节点一常任 agent）', ...cl)
  const al = alertLines(run)
  if (al.length) out.push('', ...al)
  const notes = (r.notes ?? []).slice(-8)
  if (notes.length) out.push('', '## 都省注记', ...notes.map((n) => `- ${n}`))
  return out.join('\n')
}

/**
 * 二十四司的进度行（工具回执用）：每部一行，列出承差之司与各自状态。
 * 面板看树，命令行看这行——「六部下发任务」在两条路上都要看得见。
 */
function siProgressLines(si) {
  if (!si || typeof si !== 'object') return []
  const out = []
  for (const [dept, rec] of Object.entries(si)) {
    const bureaus = rec?.bureaus || []
    const plan = rec?.plan || []
    if (!bureaus.length && !plan.length) continue
    const detail = bureaus
      .map((b) => `${b.name}:${b.status}${b.conclusion ? `(${b.conclusion})` : ''}`)
      .join(' ')
    out.push(`· ${dept}下发 ${plan.length || bureaus.length} 司${rec?.fallback ? '（降级：本部自理）' : ''}${detail ? `｜${detail}` : ''}`)
  }
  return out
}
