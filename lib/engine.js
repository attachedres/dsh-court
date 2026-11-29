/**
 * dsh-court · engine.js —— 朝议引擎
 *
 * 流程（制度依据见 protocol.js 头注）：
 *   圣旨 → 中书省拟敕 → 门下省审覆（封驳可退回重拟，≤reviewRounds）
 *        → 尚书都省派工 → 六部并行办案（Promise.allSettled）
 *          · 每部若开了二十四司：尚书**下发差事**给本部四司 → 四司并行承差 → 尚书覆核四司回报
 *        → 台省并立：御史台按劾 ∥ 尚书都省覆核 → 御前奏对（回执 / 真人朱批）
 *
 * 零外部依赖：只用 ctx.subagents / ctx.userQuestions / 相对模块。
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { adaptSubagents } from './dsh-api-shim.js'
import {
  CENTRAL_TOOLS,
  CENSORATE,
  MINISTRIES,
  PERSONA,
  STATE_FLOW,
  blocksToText,
  canTransition,
  censorTask,
  checkResult,
  edictTask,
  edictTitle,
  comptrollerLedgerText,
  comptrollerDeptRows,
  deptOfKey,
  fmtTokens,
  redlineAlertText,
  memorialTask,
  ministerPersona,
  ministerTask,
  normalizeOrders,
  normalizeSiPlan,
  normalizeSiUnposted,
  normalizeTriage,
  parseJson,
  repairTask,
  resultKindOf,
  reconcileTask,
  reviewTask,
  siBureauTask,
  siConclusion,
  siDigestText,
  siDispatchTask,
  siList,
  siPersona,
  siReviewTask,
  stateCn,
  taiziTask,
} from './protocol.js'

const now = () => Date.now()
const errText = (e) => (e && (e.message || e.reason || e.code)) ? String(e.message || e.reason || e.code) : String(e)
/** 长线 agent 的轮次等待是轮询会话日志（DSH 没有「等这一次投喂的结果」的 promise，只有日志可作判据）。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 内侍监预算巡检周期（v0.7.0）：到限额就硬停，采样间隔决定最多超支多少（5s ≈ 一次子 agent 的一小段）。 */
const BUDGET_TICK_MS = 5000

/** 二十四司快照：部 → { plan（派工）/ bureaus（四司）/ fallback }。full 才带各司回报原文。 */
function mapSi(si, full) {
  if (!si) return null
  const out = {}
  for (const [dept, rec] of Object.entries(si)) {
    if (!rec) continue
    out[dept] = {
      plan: (rec.plan || []).map((p) => ({
        si: p.si, head: p.head, rank: p.rank, orders: p.orders || [],
        post: p.post || '', output: p.output || '',
        task: p.task, deliverable: p.deliverable || '', acceptance: p.acceptance || '',
      })),
      // 未派之司（v0.7.0）：尚书须逐司交代——面板据此在司牌上写「本司差遣：…（本场未派：理由）」
      unposted: (rec.unposted || []).map((u) => ({ si: u.si, head: u.head, post: u.post || '', output: u.output || '', reason: u.reason || '' })),
      selfHandled: (rec.selfHandled || []).map((x) => ({ orders: x.orders || [], reason: x.reason || '' })),
      fallback: Boolean(rec.fallback),
      dispatch: rec.dispatch
        ? { status: rec.dispatch.status, ms: rec.dispatch.ms, brief: rec.dispatch.brief, sessionId: rec.dispatch.sessionId, error: rec.dispatch.error, ...(full ? { text: rec.dispatch.text || '' } : null) }
        : null,
      bureaus: (rec.bureaus || []).map((b) => ({
        name: b.name, head: b.head, rank: b.rank, duty: b.duty,
        post: b.post || '', output: b.output || '',
        status: b.status, ms: b.ms, sessionId: b.sessionId, brief: b.brief,
        error: b.error, conclusion: b.conclusion || siConclusion(b.json) || '',
        notes: b.notes || undefined,
        ...(full ? { text: b.text || '' } : null),
      })),
    }
  }
  return out
}

let seq = 0
let stallSeq = 0
const nextRunId = () => `court-${Date.now().toString(36)}-${(++seq).toString(36)}`

export function createEngine({ ctx, config = {}, log = () => {} }) {
  const runs = new Map()
  const order = []          // 本进程开的朝议（按开场顺序）
  const archiveOrder = []   // 奏折阁读回的存档（按存档顺序）
  const childIds = new Set()
  /** subagents 原始服务 → 已适配的 shim（含 activation 台账）。
   *  必须按 raw 身份缓存：shim 的台账是「本层立过谁」，点卯与退班要看到同一份。 */
  const shimCache = new WeakMap()
  const subscribers = new Set()

  // undefined 不得覆盖默认值（否则 Math.max(1, undefined)=NaN 之类会静默出错）
  const overrides = {}
  for (const [k, v] of Object.entries(config)) if (v !== undefined) overrides[k] = v
  const cfg = {
    // ── 总开关（v0.11.0）────────────────────────────────────────────────
    // **默认关闭**：朝堂是重器——一场朝议能把十几名常任子 agent 拉起来，而宿主的子 agent
    // 名额按**调用方 root 共享**、上限只有 8（本机实测）。没人要它的时候不该占着名额，
    // 所以默认不动：6 个工具照旧在册（查阅用），但 hold/resume/reopen/talk 一律拒绝。
    // 拨开的两条路：面板「朝堂」页顶部的总开关，或 court_control { action: 'power', on: true }。
    enabled: false,
    // 开关落盘（面板拨过就活过重启）：默认 ~/.dsh/court/settings.json
    settingsPath: '',
    // false = 开关只在内存里（测试口径：别去读/写用户家目录）
    settings: true,
    stageTimeoutMs: 600000,
    totalTimeoutMs: 1800000,
    // 都省收官（据御史台按劾改出终稿）的单阶段超时：短于普通阶段，避免拖着不退朝
    reconcileTimeoutMs: 300000,
    reviewRounds: 2,
    draftCount: 1,
    maxParallel: 6,
    censor: true,
    historyLimit: 30,
    provider: 'spawn',
    model: '',
    // 二十四司承差（v0.2.0）：六部尚书把本部敕令下发给本部四司，四司并行办案，尚书覆核。
    // 关掉即退回「一部一个 agent」的旧口径（省 agent、省时间，但看不到司这一层）。
    si: true,
    siMaxPerDept: 4,
    // 二十四司的并发上限（全局）：6 部 × 4 司 = 24 个承办之司，不限并发会一口气全拉起来。
    // v0.10.0：默认 8 → 2。原值 8 与宿主的名额上限撞在一起——一开波就把名额吃光，
    // 后面的司全被拒（实测 court-muwhffyb-1：只有兵部四司全成，其余多司 warn）。
    siMaxParallel: 2,
    // ── 长线子 agent 名额（v0.10.0「自动限流」）────────────────────────────
    // 宿主 DSH 对「在朝常任子 agent」有硬上限：@deepseek-ai/dsh-subagent 的 ActivationPool
    // 按**调用方 root**共享一个名额池，reserve(capacity) 满了就抛
    // `subagent limit reached (active child limit: N)`（本机实测 N=8）。
    // 口径来自读源码（别照直觉改）：名额在**点卯时**取、**退班时才还**——一轮办完**不还**！
    // 所以限流必须按「在朝总数」算，按「同时在跑的轮数」算是错的（并发闸门拦不住它）。
    crewLimit: 8,
    // 留给本场之外的余量：面板问对、别的插件、Agent Teams 都在同一个池子里取名额
    crewReserve: 2,
    // 名额不足时最多等多久（期间别的场次退朝 / 用毕即退班会腾名额）；到点仍没有 ⇒ 该节点改一次性 agent
    crewWaitMs: 20000,
    crewTickMs: 250,
    // 用毕即退班：太子分拣毕、某司承差毕、某部覆核毕 ⇒ 当场退班还名额
    //（否则名额只进不出，二十四司必然撞上限）
    crewDrainIdle: true,
    // 单司承差的阶段超时（司是承办格，活比部级小，默认与普通阶段同）
    siTimeoutMs: 600000,
    // 太子分拣（v0.3.0，参照 cft0808/edict）：下旨先判「闲聊 or 旨意」。
    // 闲聊 ⇒ 一场朝议都不开；关掉即每旨必开朝。
    taizi: true,
    // ── 状态机与停滞处理（参照 edict 的 scheduler：重试 → 升级 → 回滚） ──
    // 单阶段多久没动静算「停滞」（秒；可为小数，便于测试）
    stallThresholdSec: 180,
    // 停滞扫描周期（毫秒）
    scanIntervalMs: 20000,
    // 停滞时先自动重试几次（每次重启该阶段）
    maxStallRetry: 1,
    // 重试无效后升级几级（1=门下省协调，2=尚书都省协调），再无效则中止该阶段并回滚
    escalationMax: 2,
    // 奏折阁：朝议落盘存档（重启/热重载后仍能在面板里翻到）
    archive: true,
    archiveLimit: 50,
    archiveDir: '',
    // ── 子 agent 深度上限 ──
    // 故取 1 = 六部可办案、但不允许再开府（其子女将是 depth 2 > 1，被拒）。
    // 传 0 会被 provider 拒绝（subagent depth 1 exceeds maxDepth 0）。
    ministerMaxDepth: 1,
    // ── 内侍监（v0.6.0）：token 计度与限额 ──
    // 本场累计 token 上限（0 = 只计度、不禁支）。实测口径 = 各子 agent 会话投影的四个桶之和，
    // 与 DSH 子代理面板的「tokens.total」同源。到限额即不再派新差事、**并在跑的差事一并叫停**（v0.7.0）。
    tokenBudget: 0,
    // 用度到达限额的这个比例时，内侍监先呈报一次（余量不足）
    tokenWarnRatio: 0.8,
    // 预算巡检周期（毫秒，v0.7.0）：勘合只在「派新差事」时做，在跑的差事要靠这个周期巡检才掐得住
    // （实测：限额 3.00M 的场次，4 部 × 7 司并行期间没人管账，一路烧到 26.2M）。
    // 调小=更贴近限额、抽样更勤；调大=更省事，但超支幅度更大。
    budgetTickMs: 5000,
    // ── 内侍监 · 可调额度与各部红线（v0.9.0，用户口径）──
    // 御前余量红线：限额 − 累计 ≤ 此值即上奏（0=不设）。下旨时也可用 redlines 覆盖/另立。
    runRedline: 0,
    // 各部默认红线：下旨未逐一给 redlines 时，六部各按此值立红线（0=不设）
    deptRedline: 0,
    // ── 长线子智能体（v0.8.0）：朝议的每个节点各养一个**长驻** agent ──
    // 旧口径每阶段 spawn 一个一次性子 agent，交差即 dispose —— 尚书「下发四司」与「覆核四司」
    // 是两个互不相识的 agent，面板点节点也只能 fork 一个陌生分支（要重述文书才问得动）。
    // 现在：一节点一 agent（DSH 原语 subagents.startContinuable），阶段之间**不 dispose**，
    // 同节点的下一轮差事用 subagents.sendMessage 递给**同一个**它（上下文都在），
    // 面板「问对」直连本人，退朝（散场）时统一退班（drainContinuableChildren）。
    // 传 longLine:false 即退回一次性口径（省内存、但节点之间不认识彼此）。
    longLine: true,
    // 长线 agent 一轮（含朝堂问对）的等待上限：到点 interrupt 这一轮，按停滞重开处理
    talkTimeoutMs: 300000,
    // ── 回报契约（v0.12.0）────────────────────────────────────────────
    // parseJson 成功 ≠ 契约成立：模型可能给出合法 JSON 但缺关键字段（如门下只回「理由」）。
    // true = 不合格时补问一次格式（只补字段、不改结论），仍不合格才交阶段分级裁量。
    schemaRepair: true,
    // 格式补问的单阶段超时：只补 JSON，不该重新办案，故默认短于普通阶段
    schemaRepairTimeoutMs: 120000,
    // 无过滤降级的第三档 spawn（不给 toolFilter）默认禁止：toolFilter 是工具面唯一护栏，
    // 宿主两次都不接受时宁可让这一阶段失败交人裁决，也不放一个能改文件、能调 court_* 的 agent。
    unsandboxedFallback: false,
    // ── 无限制模式（v0.13 · GB-10）──────────────────────────────────────
    // 现代宿主没有 toolFilter 等价能力、也没有精确 drainChildren，GB-01/02 因此 fail-closed，
    // 代价是当代宿主上开不了朝。显式开启本开关＝接受「子 agent 拿全部工具 + 退班清整棵树」，
    // 换取可用性。只认字面 true；默认 false 时 GB-01/02 的拒绝行为逐字不变。
    unrestrictedSpawn: false,
    ...overrides,
  }

  /**
   * subagents 延迟解析：不硬注入，取不到时给出可读错误。
   * v0.8.0 起认「两种原语里的任一种」：一次性 start 或长线 startContinuable。
   * （实测踩到：只认 start 时，一个只给得出 startContinuable 的宿主会被误判成「subagents 不可用」。）
   */
  function resolveSubagents() {
    const usable = (s) => Boolean(s && (typeof s.start === 'function' || typeof s.startContinuable === 'function'))
    const pick = () => {
      try {
        if (typeof ctx.get === 'function') {
          const s = ctx.get('subagents')
          if (s) return s
        }
      } catch { /* 未注册 */ }
      try { return ctx.subagents } catch { /* 未注入 */ }
      return undefined
    }
    const raw = pick()
    if (!raw) return undefined

    // **同一个原始服务只适配一次**：shim 里持有「本层立过的 activation 台账」，
    // 若每次调用都新建一个 shim，点卯时记在 A 的台账上、退班时去 B 里找，
    // 必然报「不是本层所立」——名额与句柄一起丢（真机实测踩到：
    // 退班未净：5 个子 agent 不是本层所立）。故按 raw 身份缓存。
    const cacheKey = `${cfg.unrestrictedSpawn === true ? 1 : 0}:${typeof ctx.on === 'function' ? 1 : 0}`
    const hit = shimCache.get(raw)
    if (hit && hit.key === cacheKey) return usable(hit.svc) ? hit.svc : undefined

    // 宿主 subagents 接口在 DSH 版本间改过名（start/startContinuable → startActivation）。
    // dsh-api-shim.js 把新接口套成旧名字；宿主本来就是旧接口时原样返回。
    // enforcesToolFilter: 本引擎会在 agent/created 里用子 agent 作用域的
    //   tools.restrict + tools.guard 落实 ministries[].tools 白名单（见 applyToolAllow）。
    //   但这条承诺只在宿主**真有事件总线**时成立——没有 ctx.on 就没有 agent/created，
    //   白名单无处落实，此时必须照旧 fail-closed（不许拿「以后会落实」当借口放行）。
    // unrestrictedSpawn 只认字面 true：显式开启才放宽「能力缺失时的降级」。
    const svc = adaptSubagents(raw, {
      unrestrictedSpawn: cfg.unrestrictedSpawn === true,
      enforcesToolFilter: typeof ctx.on === 'function',
    })
    // 宿主本来就是旧接口时 adaptSubagents 原样返回，没有台账也不必缓存
    if (svc !== raw) shimCache.set(raw, { key: cacheKey, svc })
    return usable(svc) ? svc : undefined
  }

  /* ───────────────── 状态机 · 进度回报 · 停滞处理 · 奏折阁 ─────────────────
     参照 cft0808/edict：状态受校验地流转、每次进展落一条 progress、
     停滞则「重试 → 升级 → 回滚」、办完归档为奏折。 */
  /** 进度回报（面板的「奏折时间线」与活动流都吃它）。 */
  function pushProgress(run, p) {
    if (!run) return
    run.progress.push({ at: p.at || now(), state: run.state, ...p })
    if (run.progress.length > 300) run.progress.splice(0, run.progress.length - 300)
    run.lastProgressAt = now()
  }

  /**
   * 受校验的状态流转。非法流转**拒绝并留痕**（不静默跳状态）——
   * 这是参照 edict 的「状态单向递进 + 非法跳转被拒」。
   */
  function setState(run, to, why) {
    const from = run.state || 'Pending'
    if (from === to) { if (why) run.stateWhy = why; return true }
    if (!canTransition(from, to, run.blockedFrom)) {
      note(run, `状态机拒绝非法流转：${from}（${stateCn(from)}）→ ${to}（${stateCn(to)}）${why ? `｜${why}` : ''}`)
      return false
    }
    if (to === 'Blocked') run.blockedFrom = from
    run.state = to
    run.stateWhy = why || ''
    if (!run.stateAt) run.stateAt = {}
    run.stateAt[to] = now()
    run.phase = `${stateCn(to)}${why ? '·' + why : ''}`
    pushProgress(run, { kind: 'flow', text: `${stateCn(from)} → ${stateCn(to)}${why ? '：' + why : ''}` })
    archiveSoon(run)
    emit(run)
    return true
  }

  /** 时间线：每次状态流转的到达时刻，供面板算各阶段耗时（edict 的五阶段时间线口径）。 */
  function timeline(run) {
    const out = []
    for (const p of run.progress || []) {
      if (p.kind !== 'flow') continue
      out.push({ at: p.at, text: p.text, state: p.state })
    }
    return out.slice(-24)
  }

  /* ── 奏折阁：落盘存档 ── */
  // 目录在创建引擎时就定死（不要在每次写入时才读 env：热重载/多引擎并跑时，
  // 后设的 env 会把别的引擎的存档一起改道——实测踩到）。
  const archiveDirResolved = cfg.archiveDir
    || process.env.DSH_COURT_ARCHIVE_DIR
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'court', 'memorials')
  const archiveDir = () => archiveDirResolved

  /* ── 总开关：状态与落盘（v0.11.0） ──
     状态来源三层：cfg.enabled（插件配置给的默认，默认 false）→ settings.json（面板拨过的，覆盖之）。
     读不到/读坏了都退回默认关闭——「关」永远是安全侧，绝不因为读档失败而把朝堂打开。
     与 archiveDir 同一口径：路径在创建引擎时定死，不在每次读写时才看 env。 */
  const settingsPathResolved = cfg.settingsPath
    || process.env.DSH_COURT_SETTINGS
    || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'court', 'settings.json')
  let enabled = cfg.enabled === true
  let enabledSource = cfg.enabled === true ? 'config' : 'default'
  if (cfg.settings !== false) {
    try {
      const raw = settingsFileRead()
      if (raw && typeof raw.enabled === 'boolean') { enabled = raw.enabled; enabledSource = 'settings.json' }
    } catch { /* 没有这份档 / 读不动：用默认（关闭） */ }
  }
  function settingsFileRead() {
    const d = JSON.parse(readFileSync(settingsPathResolved, 'utf8'))
    return d && typeof d === 'object' ? d : null
  }

  /** 落盘用的投影：去掉 Set/函数/长引用，只留能复现奏折与面板的字段。 */
  function archiveProjection(run) {
    return {
      v: 3,
      savedAt: new Date().toISOString(),
      id: run.id, edict: run.edict, title: run.title, context: run.context, workspace: run.workspace,
      state: run.state, phase: run.phase, status: run.status,
      startedAt: run.startedAt, endedAt: run.endedAt, ms: run.ms,
      parentSessionId: run.parentSessionId,
      /* 退朝即散场 + 内侍监（v0.6.0）此前没落这几个键 —— 实测缺陷（刑部司 C19）：
         重启读回后面板把存档显示成 scene='live'、disbandWhy=''、comptroller 空，
         与 README「存档仍在（含散场与计度）」冲突。v0.7.0 补落，hydrate 另补默认值。 */
      scene: run.scene || 'live',
      disbandedAt: run.disbandedAt || null,
      disbandWhy: run.disbandWhy || '',
      reopenOf: run.reopenOf || null,
      siOn: run.siOn !== false,
      // 长线子智能体（v0.8.0）：存档记下「本场开过哪几号长线 agent、各办了几轮」——
      // 重启后读回仍能如实显示「长线 12 名（已退班）」，而不是装作没这回事。
      longLine: run.longLine !== false,
      crews: mapCrews(run),
      tokens: run.tokens ? {
        total: run.tokens.total || 0, fresh: run.tokens.fresh || 0,
        input: run.tokens.input || 0, output: run.tokens.output || 0,
        cacheRead: run.tokens.cacheRead || 0, cacheWrite: run.tokens.cacheWrite || 0,
        budget: run.tokens.budget || 0, over: Boolean(run.tokens.over), warned: Boolean(run.tokens.warned),
        missing: run.tokens.missing || 0,
        // 可调额度 · 各部红线（v0.9.0，v:3）：账要能读回，否则重启后面板的内侍监弹窗是空的
        quotas: mapToObj(run.tokens.quotas),
        redlines: mapToObj(run.tokens.redlines),
        adjusts: (run.tokens.adjusts || []).slice(-20),
        samples: (run.tokens.samples || []).slice(-40),
      } : null,
      // 内侍监奏（v0.9.0）：奏本随档落盘，重启后仍翻得到「何时因何上奏」
      alerts: (run.alerts || []).slice(-30),
      triage: run.triage, triageText: run.triageText || '',
      drafts: (run.drafts || []).map((d) => ({ index: d.index, ms: d.ms, brief: d.brief, merged: !!d.merged, text: d.text || '' })),
      reviews: run.reviews || [],
      orders: run.orders || [],
      ministers: (run.ministers || []).map((m) => ({ name: m.name, status: m.status, ms: m.ms, brief: m.brief, text: m.text || '', error: m.error || '', sessionId: m.sessionId, orders: m.orders || [] })),
      si: mapSi(run.si, true) || {},
      censor: run.censor ? { status: run.censor.status, ms: run.censor.ms, brief: run.censor.brief, text: run.censor.text || '', error: run.censor.error || '' } : null,
      memorial: run.memorial ? { status: run.memorial.status, ms: run.memorial.ms, brief: run.memorial.brief, text: run.memorial.text || '', error: run.memorial.error || '' } : null,
      reconcile: run.reconcile ? { status: run.reconcile.status, ms: run.reconcile.ms, text: run.reconcile.text || '' } : null,
      memorialText: run.memorialText || '',
      rescript: run.rescript,
      notes: (run.notes || []).slice(-40),
      progress: (run.progress || []).slice(-120),
      escalationLevel: run.escalationLevel || 0,
      retryCount: run.retryCount || 0,
      /* 最少审计字段（GB-08）：续办次数与代际——读回存档时能看出「这一场被续过几次、开过几代」，
         此前这两个数只活在内存台账里，落盘即丢。 */
      resumeCount: run.resumeCount || 0,
      generation: run.generation || 0,
      blockedFrom: run.blockedFrom || null,
      stateAt: run.stateAt || {},
    }
  }

  const archiveTimers = new Map()
  /** 最近一次 hydrate 的结果（GB-08）：读回几份、哪几份是坏档（面板/运维据此定位）。 */
  let lastHydrate = { loaded: 0, bad: [], dir: '' }
  /** 存档要节流：状态流转很密，不能让磁盘 IO 拖住朝议。 */
  function archiveSoon(run) {
    if (!cfg.archive || run.archived) return
    if (archiveTimers.has(run.id)) return
    const t = setTimeout(() => {
      archiveTimers.delete(run.id)
      try { archiveNow(run) } catch (e) { log(`[${run.id}] 存档失败：${errText(e)}`) }
    }, 1200)
    try { t.unref?.() } catch { /* ignore */ }
    archiveTimers.set(run.id, t)
  }

  /**
   * 落盘一场朝议（GB-08 原子归档）。
   * 原缺陷：直接 `writeFileSync` 目标档——写到一半断掉（ENOSPC / 进程被杀 / 热重载）就留下**半份 JSON**，
   * 旧档被截断、新档也读不回，奏折阁里那场朝议就此消失；清理超量时又用**空串覆盖**旧档
   * （空串既不是档、也不是干净的删除，读回时还得靠 `if (!raw.trim()) continue` 兜）。
   * 现在：同目录临时档写全 → 原子 rename 覆盖目标；目标已有内容就先把旧档抄一份 `.bak`
   * （`.bak` 不在 `court-*.json` 的 hydrate 口径内，不会被当成一场朝议读回）；超量清理用真删。
   * 写失败一律抛出（由调用方记日志），**旧完整档原样保留**，不拿空串或半份内容顶替。
   */
  function archiveNow(run) {
    if (!cfg.archive || run.archived) return
    const dir = archiveDir()
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${run.id}.json`)
    const tmp = join(dir, `.${run.id}.json.tmp-${process.pid}-${now().toString(36)}`)
    const body = JSON.stringify(archiveProjection(run))
    try {
      writeFileSync(tmp, body, 'utf8')
      // 上一好档留存：只在旧档确实有内容时才抄（空档/坏档不当「好档」留存）
      try {
        const prev = readFileSync(file, 'utf8')
        if (prev.trim()) writeFileSync(`${file}.bak`, prev, 'utf8')
      } catch { /* 首次落档：没有旧档 */ }
      renameSync(tmp, file)   // 原子覆盖：要么是旧档，要么是完整新档，不会是半份
    } catch (e) {
      try { unlinkSync(tmp) } catch { /* 临时档可能都没建起来 */ }
      throw e
    }
    try {
      // 超量就删最早的（按文件名排序≈按时间排序：id 里带 base36 时间戳）
      const files = readdirSync(dir).filter((f) => f.startsWith('court-') && f.endsWith('.json')).sort()
      for (const f of files.slice(0, Math.max(0, files.length - cfg.archiveLimit))) {
        try { unlinkSync(join(dir, f)) } catch { /* ignore */ }
        try { unlinkSync(join(dir, `${f}.bak`)) } catch { /* ignore */ }
      }
    } catch { /* 清理由尽力而为 */ }
  }

  /**
   * 启动时把奏折读回内存：面板/ court_status 重启后仍看得见历史朝议。
   * GB-08：坏档不再静默跳过——记进 `lastHydrate.bad`（文件名 + 解析错误原文），
   * 由 `hydrateReport()` 交给面板/运维定位；坏档本身**不改写**（留着才好查）。
   */
  function hydrate() {
    lastHydrate = { loaded: 0, bad: [], dir: archiveDir() }
    if (!cfg.archive) return 0
    let files = []
    try { files = readdirSync(archiveDir()).filter((f) => f.startsWith('court-') && f.endsWith('.json')).sort() } catch { return 0 }
    let n = 0
    for (const f of files.slice(-cfg.archiveLimit)) {
      try {
        const raw = readFileSync(join(archiveDir(), f), 'utf8')
        if (!raw.trim()) continue
        const d = JSON.parse(raw)
        if (!d || !d.id || runs.has(d.id)) continue
        /* 半场存档（v0.7.0 修，实测缺陷）：进程中断（热重载/重启）时 archiveSoon 可能刚写过一份
           「status='running'」的档；读回后它既没有计时器也没有 parent，永远停在「在办」——
           面板给它叫停/散朝按钮却点不动，重开还会被「正在办，无需重开」挡回去。
           这里按「已中止的半场」收口：status=failed、scene=disbanded（官员退班）、可重开。 */
        const interrupted = d.status === 'running'
        const rec = {
          ...d,
          archived: true,
          status: interrupted ? 'failed' : d.status,
          error: interrupted
            ? '进程中断（热重载/重启）时的半场存档：已产出的文书一律保留，可用 court_control { action: "reopen" } 照原旨另起一场'
            : d.error,
          parent: null,
          signal: null,
          aborts: new Set(),
          agents: [],
          // 存档补默认（v0.7.0）：老档（v:1）没有这几位键，读回后不能变成 undefined
          //（实测缺陷 C19：重启后面板把存档显示成 scene='live'、内侍监空白）
          scene: interrupted ? 'disbanded' : (d.scene || 'live'),
          disbandedAt: d.disbandedAt || (interrupted && d.savedAt ? Date.parse(d.savedAt) || null : null),
          disbandWhy: interrupted ? '进程中断（热重载/重启）' : (d.disbandWhy || ''),
          reopenOf: d.reopenOf || null,
          siOn: d.siOn !== false,
          // 长线台账（v0.8.0）：存档里读回的一律标「已退班」——存档场次的 agent 早随进程散了。
          // v0.8 之前的旧档没有 crews 键：那是**真的**跑在一次性口径上，不许冒充长线（面板会据此写口径徽）
          longLine: Array.isArray(d.crews) ? d.longLine !== false : false,
          crews: new Map((d.crews || []).map((c) => [c.key, { ...c, alive: false, status: c.status === 'running' ? 'released' : (c.status || 'released') }])),
          // 内侍监账（v0.9.0）：老档（v≤2）没有 quotas/redlines/adjusts，读回要补空表——
          // 缺 Map 会让「各部红线」整段静默失效（面板显示空表而不报错）
          tokens: d.tokens ? {
            ...d.tokens,
            quotas: new Map(Object.entries(d.tokens.quotas || {})),
            redlines: new Map(Object.entries(d.tokens.redlines || {})),
            adjusts: Array.isArray(d.tokens.adjusts) ? d.tokens.adjusts : [],
            alerted: new Set(),
            // GB-06：读回的存档不再有「在跑的会话」，缺投影名单按空表补（免得老档缺这个键）
            missingSids: new Set(),
            // 老档只有 samples（含 label/key）：据它重建台账，各部红线与结账段才不至于读回就空
            byKey: new Map((d.tokens.samples || [])
              .filter((s) => s && s.usage)
              .map((s) => [String(s.sessionId || s.label || 'x'), { label: s.label || '', sessionId: s.sessionId || null, usage: s.usage, key: s.key || '' }])),
          } : null,
          // 内侍监奏（v0.9.0）：存档也带奏本；老档没有就是空表
          alerts: Array.isArray(d.alerts) ? d.alerts : [],
          notes: d.notes || [],
          progress: d.progress || [],
          drafts: d.drafts || [],
          reviews: d.reviews || [],
          orders: d.orders || [],
          ministers: d.ministers || [],
          si: d.si || {},
          endReason: '（奏折阁存档：本场朝议已结束，不能续办）',
        }
        runs.set(rec.id, rec)
        archiveOrder.push(rec.id)
        n += 1
      } catch (e) {
        // 单份坏档不影响其它：但要**记下来**（文件名 + 坏在哪），别让运维对着目录猜
        lastHydrate.bad.push({ file: f, error: errText(e) })
        log(`奏折阁：坏档 ${f} 跳过（${errText(e)}）`)
      }
    }
    lastHydrate.loaded = n
    if (n) log(`奏折阁：读回 ${n} 份存档（${archiveDir()}）`)
    if (lastHydrate.bad.length) log(`奏折阁：${lastHydrate.bad.length} 份坏档已跳过（hydrateReport() 可定位）`)
    return n
  }

  /* ── 停滞处理：重试 → 升级 → 回滚（edict scheduler 的三段口径） ──
     v0.3.0 修正（真实朝议的刑部/礼部覆核抓到 D6/D7）：
     早先用 run.stallRetry **单槽**登记「当前这一次尝试」，6 部并行时后注册的会覆盖先注册的——
     停滞重试可能去掐一个健康的 agent；且 retryCount 是整场级，第二阶段不再重试。
     现在按「每一次尝试」登记（run.stallReg），只中止真正卡住的那几次，重试预算也是每次尝试各自算。 */
  function handleStall(run, idleMs) {
    const secs = (idleMs / 1000).toFixed(idleMs < 10000 ? 1 : 0)
    const thresholdMs = cfg.stallThresholdSec * 1000
    const cutoff = now() - thresholdMs
    const stale = [...(run.stallReg || new Map()).entries()]
      .filter(([, r]) => r.at <= cutoff)
      .map(([id, r]) => ({ id, ...r }))
    run.lastProgressAt = now() // 每一级处理都算一次「有动静」，否则同一秒里连跳三级

    // ① 重试：掐掉「还能再试」的那些卡住尝试，由各自 stage 的重试循环重开（每阶段 ≤ maxStallRetry 次）
    const retriable = stale.filter((r) => r.canRetry)
    if (retriable.length) {
      for (const r of retriable) {
        run.retryCount = (run.retryCount || 0) + 1
        pushProgress(run, { kind: 'stall', text: `停滞 ${secs}s：${r.label} 无回应，重开该阶段（第 ${r.attempt || 1} 次尝试）` })
        note(run, `停滞 ${secs}s：${r.label} 无回应，重开该阶段（第 ${r.attempt || 1} 次尝试）`)
        try { r.onAbort?.() } catch { /* ignore */ }
        try { r.abort() } catch { /* 已结束 */ }
      }
      emit(run)
      return
    }

    // ② 升级：对整场朝议留痕 + 面板徽记（**不做真派发**——没有常驻协调 agent，如实标注）
    if ((run.escalationLevel || 0) < cfg.escalationMax) {
      run.escalationLevel = (run.escalationLevel || 0) + 1
      const who = run.escalationLevel === 1 ? '门下省' : '尚书都省'
      run.stalled = true
      pushProgress(run, { kind: 'stall', text: `停滞 ${secs}s：升级至${who}（第 ${run.escalationLevel} 级，留痕与徽记；本插件无常驻协调 agent）` })
      note(run, `停滞 ${secs}s：升级至${who}（第 ${run.escalationLevel} 级，仅留痕——本插件没有常驻协调 agent 可派发）`)
      emit(run)
      return
    }

    // ③ 回滚：中止卡住的那几次尝试（不碰并行的其它阶段），该阶段记 error，朝议带着已产出的部分继续
    if (stale.length) {
      pushProgress(run, { kind: 'stall', text: `停滞 ${secs}s：升级无效，中止卡住的 ${stale.length} 个阶段并回滚（已产出的部分照常入奏）` })
      note(run, `停滞 ${secs}s：连续升级无效，中止卡住的 ${stale.length} 个阶段并回滚`)
      run.rolledBack = true
      emit(run)
      for (const r of stale) {
        try { r.abort() } catch { /* 已结束 */ }
      }
    }
  }

  function scanStalls() {
    if (cfg.stallThresholdSec <= 0) return
    for (const run of runs.values()) {
      if (run.archived || run.status !== 'running') continue
      const idle = now() - (run.lastProgressAt || run.startedAt || now())
      if (idle >= cfg.stallThresholdSec * 1000) handleStall(run, idle)
    }
  }

  let scanTimer = null
  if (cfg.scanIntervalMs > 0 && cfg.stallThresholdSec > 0) {
    scanTimer = setInterval(scanStalls, cfg.scanIntervalMs)
    try { scanTimer.unref?.() } catch { /* ignore */ }
  }

  function emit(run) {
    const snap = snapshot(run)
    for (const fn of subscribers) {
      try { fn(snap) } catch { /* 订阅方异常不影响朝议 */ }
    }
    try { ctx.emit?.('court/update', snap) } catch { /* 无 emitter 时忽略 */ }
  }

  /**
   * 完整性账（v0.12.0）：一场朝议「有没有缺件」的机读口径——快照、奏疏、面板与下游
   * agent 都读它，不再靠人从散落的状态里猜。critical 阶段失手会让 status 变 failed/rejected
   * （见 phaseTriage / phaseDecree）；这里如实记录 best-effort 阶段的缺件。
   */
  function integrityOf(run) {
    const ministers = run.ministers || []
    const statuses = ministers.map((m) => String(m.status || ''))
    const reported = statuses.filter((s) => s === 'done' || s === 'warn').length
    const failed = statuses.filter((s) => s === 'error').length
    const decree = (run.orders && run.orders.length)
      ? 'ok'
      : (run.status === 'rejected' ? 'rejected' : run.status === 'failed' ? 'failed' : 'missing')
    const censor = !run.censor ? (cfg.censor === false ? 'skipped' : 'missing') : (run.censor.text ? 'ok' : 'failed')
    const reconcile = !run.reconcile ? 'skipped' : (run.reconcile.text ? 'ok' : 'failed')
    const schema = run.schema
      ? { ...run.schema }
      : { checked: 0, failed: 0, repaired: 0, repairedFailed: 0 }
    return {
      decree,
      ministers: { reported, failed, total: ministers.length },
      censor,
      reconcile,
      schema,
      partial: failed > 0 || censor === 'failed' || reconcile === 'failed',
    }
  }

  /**
   * 快照。默认**不带长文**（面板列表接口要小）；`engine.snapshot(run, { full: true })`
   * 才带上各部回报 / 按劾 / 奏疏原文——面板点开某场朝议时走 /court/api/run 取全文。
   */
  function snapshot(run, opts) {
    if (!run) return null
    const full = opts === true || opts?.full === true
    const withText = (o) => (full ? { text: o.text } : null)
    return {
      id: run.id,
      edict: run.edict,
      title: run.title || edictTitle(run.edict),
      phase: run.phase,
      // 状态机（面板的奏折时间线与「停滞」徽记都吃它）
      state: run.state || 'Pending',
      stateCn: stateCn(run.state),
      stateWhy: run.stateWhy || '',
      status: run.status,
      archived: Boolean(run.archived),
      stalled: Boolean(run.stalled),
      escalationLevel: run.escalationLevel || 0,
      retryCount: run.retryCount || 0,
      rolledBack: Boolean(run.rolledBack),
      // 退朝即散场（v0.6.0）：终态自动收场，面板据此把这一场收成「已散场」条
      scene: run.scene || 'live',
      disbandedAt: run.disbandedAt || null,
      disbandWhy: run.disbandWhy || '',
      // 重开（v0.6.0）：本场从哪一场重开而来（面板据此在散场条上给「重开自 …」）
      reopenOf: run.reopenOf || null,
      /* 内侍监（v0.6.0）：token 计度。轻量快照给数字与判定，全文快照另给结账原文与逐项明细。 */
      comptroller: run.tokens ? {
        total: run.tokens.total || 0,
        fresh: run.tokens.fresh || 0,
        input: run.tokens.input || 0,
        output: run.tokens.output || 0,
        cacheRead: run.tokens.cacheRead || 0,
        cacheWrite: run.tokens.cacheWrite || 0,
        budget: run.tokens.budget || 0,
        over: Boolean(run.tokens.over),
        warned: Boolean(run.tokens.warned),
        missing: run.tokens.missing || 0,
        // GB-06：采样时刻 / 采不到的会话数 / 「一次都没采到」的 unknown 标记。
        // 三个数是**口径**：0 只在真采到 0 时才是 0；采不到要说 unknown，不能拿 0 冒充实测。
        sampledAt: run.tokens.sampledAt || null,
        unsampled: run.tokens.missingSids instanceof Set ? run.tokens.missingSids.size : 0,
        unknown: !(run.tokens.samples || []).length,
        count: (run.tokens.samples || []).length,
        // 可调额度 · 各部红线（v0.9.0）：面板的内侍监弹窗与一览条吃这几个键
        quotas: mapToObj(run.tokens.quotas),
        redlines: mapToObj(run.tokens.redlines),
        adjusts: (run.tokens.adjusts || []).slice(-6),
        remain: run.tokens.budget > 0 ? run.tokens.budget - (run.tokens.total || 0) : null,
        redline: Number((run.tokens.redlines instanceof Map ? run.tokens.redlines.get('_run') : (run.tokens.redlines || {})._run)) || 0,
        depts: full
          ? comptrollerDeptRows(run)
          : comptrollerDeptRows(run).map((r) => ({ dept: r.dept, used: r.used, quota: r.quota, remain: r.remain, redline: r.redline, breach: r.breach, exhausted: r.exhausted })),
        alerts: (run.alerts || []).length,
        // 全量奏本条数（v0.9.0 修）：与上面同值，名字写全——面板「共 N 条」读它，列表才不至被误当总数
        alertsTotal: (run.alerts || []).length,
        // 重开血缘（v0.6.0）：同一道旨意若重开过，内侍监把历次用度并账（限额仍按场计）
        lineage: (() => { const l = tokenLineage(run); return l.count ? l : null })(),
        rows: full ? (run.tokens.samples || []).slice(0, 40).map((s) => ({ label: s.label, usage: s.usage })) : [],
        brief: (run.tokens.samples || []).length
          ? `入 ${fmtTokens(run.tokens.input)} · 出 ${fmtTokens(run.tokens.output)} · 缓存读 ${fmtTokens(run.tokens.cacheRead)}｜共 ${fmtTokens(run.tokens.total)}${run.tokens.budget > 0 ? `／限 ${fmtTokens(run.tokens.budget)}` : '（未设限）'}`
          : '本轮未采到 token 实测值',
        ...(full ? { text: comptrollerLedgerText(run, tokenLineage(run)) } : null),
      } : null,
      triage: run.triage ? { ...run.triage } : null,
      reply: run.reply || '',
      // 内侍监奏（v0.9.0）：可用额度跌破红线上的奏——面板拉朱批红条，工具回执也读它。
      // `alertsTotal` 是**全量条数**（v0.9.0 修，审计抓到的口径差）：列表按末 6/末 20 截断，
      // 而「共 N 条」必须报全量，否则同一块面板上「奏 7」与「共 6 条」并列，自相矛盾。
      alertsTotal: (run.alerts || []).length,
      alerts: (run.alerts || []).slice(full ? -20 : -6).map((a) => ({ ...a })),
      // 长线子智能体（v0.8.0）：面板据此在每枚方牌上写「在朝 · n 轮」/「已退班」，
      // 并决定「问对」是直连当事人还是退回 fork 白纸分支
      longLine: run.longLine !== false,
      crews: mapCrews(run),
      timeline: timeline(run),
      progress: (run.progress || []).slice(-40).map((p) => ({ at: p.at, kind: p.kind, text: p.text, agent: p.agent || '', label: p.label || '' })),
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      parentSessionId: run.parentSessionId,
      // 中书省的敕草与门下的涂归意见：列表接口只给摘要，/run 全文接口才带原文
      //（面板要把「中书省」「门下省」也各做成一张可展开的边框卡，没有原文就只能显示状态）。
      drafts: run.drafts.map((d) => ({ index: d.index, ms: d.ms, brief: d.brief, merged: !!d.merged, ...(full ? { text: d.text || '' } : null) })),
      reviews: run.reviews.map((r) => ({ round: r.round, accept: r.accept, reason: r.reason, ms: r.ms, ...(full ? { opinions: r.opinions || [], concur: r.concur || [] } : null) })),
      orders: run.orders,
      // 二十四司：六部下发 → 四司承差 → 尚书覆核。轻量快照只给「谁承差 / 什么状态 / 一句摘要」，
      // 全文（各司回报原文）只在 full 快照给——司有 24 个，轻量列表塞不下也不该塞。
      siOn: run.siOn !== false,
      si: mapSi(run.si, full),
      ministers: run.ministers.map((m) => ({
        name: m.name, status: m.status, ms: m.ms, sessionId: m.sessionId,
        error: m.error, brief: m.brief, ...withText(m),
      })),
      integrity: integrityOf(run),
      censor: run.censor ? { status: run.censor.status, ms: run.censor.ms, brief: run.censor.brief, ...withText(run.censor) } : null,
      memorial: run.memorial ? { status: run.memorial.status, ms: run.memorial.ms, brief: run.memorial.brief, ...withText(run.memorial) } : null,
      reconcile: run.reconcile ? { status: run.reconcile.status, ms: run.reconcile.ms, brief: run.reconcile.brief, ...withText(run.reconcile) } : null,
      rescript: run.rescript,
      error: run.error,
      notes: run.notes.slice(-8),
    }
  }

  function setPhase(run, phase) {
    run.phase = phase
    emit(run)
  }

  function note(run, text) {
    run.notes.push(text)
    log(`[${run.id}] ${text}`)
    emit(run)
  }

  /* ───────────────────── 内侍监：token 计度与限额（v0.6.0） ─────────────────────
     制度依据：《新唐书》卷四七《百官二》内侍省「内侍监二人，从三品」——职在御前侍奉、宣传制令，
     御前用度之数归其计度（职掌与品级见 protocol.COMPTROLLER）。
     另：「量入为出、岁计所出而支调之」本是度支（户部）之法，此处只借作限额之喻，不冒充内侍监本职。
     数字来源：DSH 的 tokenUsage 会话投影（ctx.sessionProjections），四个桶
     = 未命中缓存之输入 / 输出 / 缓存读 / 缓存写（与 DSH 子代理面板的 tokens.total 同口径）。
     在子 agent 收工、dispose **之前**采一次；取不到就记 null——内侍监据实写「未报」，不估算、不编数。 */

  /** 采一次某子会话的实测用量；取不到返回 null（宿主没挂投影 / 会话已散 / 提供方未报）。 */
  function sampleTokens(sessionId) {
    if (!sessionId) return null
    try {
      if (typeof ctx.get !== 'function') return null
      const sessions = ctx.get('sessions')
      const projections = ctx.get('sessionProjections')
      if (!sessions || !projections) return null
      if (typeof sessions.get !== 'function' || typeof projections.snapshot !== 'function') return null
      const session = sessions.get(String(sessionId))
      if (!session) return null
      const snap = projections.snapshot(session, ['tokenUsage'])
      const v = snap && snap.values && snap.values.tokenUsage
      if (!v) return null
      const input = Number(v.uncachedInputTokens) || 0
      const output = Number(v.outputTokens) || 0
      const cacheRead = Number(v.cacheReadTokens) || 0
      const cacheWrite = Number(v.cacheWriteTokens) || 0
      return {
        input, output, cacheRead, cacheWrite,
        total: input + output + cacheRead + cacheWrite,
        // 「新算」= 真花在模型上的：未命中缓存的输入 + 输出 + 缓存写（缓存读另计）
        fresh: input + output + cacheWrite,
      }
    } catch { return null }
  }

  /**
   * 按 sessionId 记账（同一次尝试重复采只覆盖，不累加——重试是新会话，算新的一笔）。
   * v0.9.0：另记 `key`（crewKey：六部名 / `si:部:司`）——「各部红线」要靠它把用量分到部上。
   */
  function accrueTokens(run, { label, sessionId, usage, key }) {
    const t = run && run.tokens
    if (!t) return
    if (!usage) { t.missing = (t.missing || 0) + 1; return }
    const k = String(sessionId || label || 'x')
    t.byKey.set(k, { label: label || k, sessionId: sessionId || null, usage, key: key || '' })
    recountTokens(run)
  }

  function recountTokens(run) {
    const t = run.tokens
    let total = 0, fresh = 0, input = 0, output = 0, cacheRead = 0, cacheWrite = 0
    const samples = []
    for (const rec of t.byKey.values()) {
      const u = rec.usage
      total += u.total; fresh += u.fresh
      input += u.input; output += u.output; cacheRead += u.cacheRead; cacheWrite += u.cacheWrite
      samples.push({ label: rec.label, sessionId: rec.sessionId, usage: u, key: rec.key || '' })
    }
    t.samples = samples
    t.total = total; t.fresh = fresh
    t.input = input; t.output = output; t.cacheRead = cacheRead; t.cacheWrite = cacheWrite
    // GB-06：sampledAt = **最近一次真采到实测值**的时刻。一次都没采到时保持 null——
    // 原先无条件写 now()，于是「采不到」也会显示一个采样时刻，快照据此把 0 当成实测 0。
    if (samples.length) t.sampledAt = now()
    // 内侍监红线勘合（v0.9.0）：记账是唯一必经之处，跌破红线即在此上奏（去重，不重复奏同一桩）
    try { comptrollerRedlines(run, '记账') } catch (e) { log(`[${run.id}] 红线勘合失败：${errText(e)}`) }
  }

  /**
   * 采不到记账（GB-06）：按**会话去重**记一次「缺」，并留下 unsampled 名单——
   * 面板/回执据此把「没采到」如实显示成 unknown，而不是把 0 当成「真的用了 0」。
   */
  function markUnsampled(run, sid) {
    const t = run && run.tokens
    if (!t || !sid) return
    if (!(t.missingSids instanceof Set)) t.missingSids = new Set()
    const k = String(sid)
    if (t.missingSids.has(k)) return
    t.missingSids.add(k)
    t.missing = (t.missing || 0) + 1
  }

  function markSampled(run, sid) {
    const t = run && run.tokens
    if (!t || !sid || !(t.missingSids instanceof Set)) return
    t.missingSids.delete(String(sid))
  }

  /**
   * 面板 / 回执要看当前数：对在本场出现过的每个子会话再采一次（收工时的终值会覆盖中间值）。
   * GB-06 首轮可见性：长线口径下点卯成功就把 sessionId 落到 `run.crews`，而阶段 entry 的
   * sessionId 要等这一轮回报才写回（stage 在 await 之后才赋）——只枚举 entry 就会漏掉
   * **首轮这一整段在跑的差事**，面板在首轮看到的用度恒为 0。故同时枚举 crews（按 sid 去重）。
   */
  function refreshTokens(run) {
    if (!run || !run.tokens) return
    const list = [...(run.agents || []), ...(run.ministers || []), run.censor, run.memorial, run.reconcile]
      .filter(Boolean)
      .map((e) => ({ sessionId: e.sessionId, label: e.label || e.name || e.role || '差事', crewKey: e.crewKey || '', live: e.status === 'running' }))
    if (run.crews instanceof Map) {
      for (const c of run.crews.values()) {
        if (c && c.sessionId) {
          list.push({
            sessionId: c.sessionId, label: c.label || c.key, crewKey: c.key,
            // 「在跑」才算缺：已退班/空闲的长线会话本就该离开 store（DSH 一轮办完即释放句柄），
            // 拿它们记缺会把「缺投影」这个真问题淹在噪声里
            live: c.alive !== false && c.releaseState !== 'released' && c.status === 'running',
          })
        }
      }
    }
    const seen = new Set()
    for (const e of list) {
      const sid = e.sessionId
      if (!sid || seen.has(sid)) continue
      seen.add(sid)
      const usage = sampleTokens(sid)
      if (usage) {
        accrueTokens(run, { label: e.label, sessionId: sid, usage, key: e.crewKey || '' })
        markSampled(run, sid)
      } else if (e.live) {
        markUnsampled(run, sid)
      }
    }
    recountTokens(run)
  }

  /**
   * 终局收尾：把仍在跑的阶段/部/司一律标为中止（v0.7.0）。
   * 实测缺陷（court-muvpce9z-1，2026-10-06）：叫停后 run.ministers 里那几部永远停在 status='running'、
   * 文本为空——面板会显示「四部都在承办中」，而这一场早就停了。凡进终态（退朝/叫停/散朝/中止）都收一次。
   */
  function finalizeRunning(run, why) {
    const stamp = now()
    const mark = (e) => {
      if (!e || e.status !== 'running') return
      e.status = 'error'
      e.error = e.error || `${why}：未及回报即中止`
      e.brief = e.brief || e.error.slice(0, 160)
      if (!e.endedAt) { e.endedAt = stamp; e.ms = Math.max(0, stamp - (e.startedAt || stamp)) }
    }
    for (const e of run.agents || []) mark(e)
    for (const m of run.ministers || []) mark(m)
    for (const e of [run.censor, run.memorial, run.reconcile]) mark(e)
    for (const d of run.drafts || []) mark(d)
    for (const r of run.reviews || []) mark(r)
    for (const rec of Object.values(run.si || {})) {
      mark(rec.dispatch)
      for (const b of rec.bureaus || []) mark(b)
    }
  }

  /**
   * 内侍监硬停（v0.7.0）：到限额不只停派新差事，**在跑的差事一并中止**。
   * 实测缺陷（court-muvpce9z-1）：限额 3.00M 的场次，勘合只在「派新差事」时做，
   * 在跑的 4 部 × 7 司并行期间没人勘合 → 一路烧到 26.2M（8.7 倍）才被人工叫停。
   * 现在：预算巡检（每 budgetTickMs）取一次实测账，一到限额就掐在跑的 agent，
   * 按「可续办的叫停」收场（已产出的部分一律保留，加限后 resume 接着办）。
   */
  function budgetStop(run, why) {
    if (!run || run.status !== 'running') return false
    const t = run.tokens || {}
    run.status = 'stopped'
    run.blockedFrom = run.state
    if (run.tokens) run.tokens.over = true
    note(run, `内侍监告匮而止（${why || '达限额'}）：累计 ${fmtTokens(t.total || 0)}${t.budget > 0 ? `／限 ${fmtTokens(t.budget)}（${Math.round(((t.total || 0) / t.budget) * 100)}%）` : ''} tokens——停派新差事，**在跑的差事一并叫停**（已产出的部分保留）；加限后续办（court_control { action: "resume", tokenBudget: N }）`)
    pushProgress(run, { kind: 'budget', text: `告匮而止：${fmtTokens(t.total || 0)}${t.budget > 0 ? `／限 ${fmtTokens(t.budget)}` : ''}（在跑差事已中止）` })
    const err = new Error(`内侍监告匮而止：${fmtTokens(t.total || 0)} tokens 已达限额${t.budget > 0 ? ` ${fmtTokens(t.budget)}` : ''}`)
    err.courtBudgetStop = true
    try { run.abortAll && run.abortAll(err) } catch { /* 已结束 */ }
    return true
  }

  /**
   * 内侍监勘合：余量够不够再派一差事。false = 已告匮（调用方不得再派新差事）。
   * 到警戒线（tokenWarnRatio）先呈报一次；到限额留痕一次并置 t.over。
   */
  function comptrollerAllow(run, label) {
    const t = run && run.tokens
    if (!t || !(t.budget > 0)) return true
    if (t.total >= t.budget) {
      if (!t.over) {
        t.over = true
        note(run, `内侍监告匮：累计 ${fmtTokens(t.total)} tokens 已达限额 ${fmtTokens(t.budget)}，不再派新差事（已产出的部分照常入奏）`)
        pushProgress(run, { kind: 'budget', text: `内侍监告匮：${fmtTokens(t.total)}／限 ${fmtTokens(t.budget)}，停派新差事` })
      }
      // v0.7.0：告匮不止「不派新的」——在跑的差事也一并叫停（否则并行场次会一路烧穿限额）
      budgetStop(run, `勘合时已超限（${label}未派）`)
      return false
    }
    if (!t.warned && t.total >= t.budget * (t.warnRatio || 0.8)) {
      t.warned = true
      note(run, `内侍监呈报：已用 ${fmtTokens(t.total)}／限 ${fmtTokens(t.budget)}（${Math.round((t.total / t.budget) * 100)}%），余量不足，后续按紧要次序办`)
      pushProgress(run, { kind: 'budget', text: `内侍监呈报：已用 ${Math.round((t.total / t.budget) * 100)}%` })
    }
    return true
  }

  /* ───────── 内侍监 · 可调额度与各部红线（v0.9.0，用户口径）─────────
     用户口径原话：「将内侍监 token 用量设为可调；各部设立 token 红线；待可用额度跌破红线
     便上奏皇帝与内侍监。」分三层落：
       ① 御前定额（tokens.budget）——**运行中可调**（加、减都行），每次调额记入 tokens.adjusts；
       ② 各部额度（tokens.quotas，可不设）与**红线**（tokens.redlines，即「可用额度」的下限）；
          未设分额之部，其「可用额度」退为御前余额（限额 − 全场已用），并在奏文里写明判据；
       ③ 勘合：可用额度跌破红线 ⇒ **上奏**（run.alerts + 面板朱批红条 + 工具回执 + 奏本落盘）。
     两道线不可混：
       · 红线 = 警告线：跌破只上奏、不停办；
       · 分额 = 硬限：某部可用 ≤ 0 ⇒ 该部受节制，**不再给它派新差事**（其余各部照办，不整场叫停）。
     「上奏皇帝」走的是看得见的路（面板 / 工具回执 / 奏本落盘），**不往皇帝的会话里插话**：
     朝议中途往调用方会话投一条 prompt 会打断那一轮工作，那是惊驾，不是上奏（见 README 第二十节）。 */

  /** 数值表归一（v0.9.0）：只收正数，0/null/非法即「不设」。 */
  function numMap(input) {
    const out = new Map()
    for (const [k, v] of Object.entries(input || {})) {
      const n = Number(v)
      if (k && Number.isFinite(n) && n > 0) out.set(String(k), Math.floor(n))
    }
    return out
  }

  /**
   * 键名把关（v0.9.0 修，只读审计抓到的静默失效）：红线只认 `_run`（御前）与六部名；
   * 分额只认六部名（分额是部级的）。写错键（例如文档里从没定义过的 `_all`）**一律报错**——
   * 「设了不生效、也不报错」是最难查的一种失效。
   */
  function assertKeys(kind, input) {
    const bad = []
    for (const k of Object.keys(input || {})) {
      if (kind === 'redlines' && k === '_run') continue
      if (!MINISTRIES.some((m) => m.name === String(k))) bad.push(String(k))
    }
    if (!bad.length) return
    const allow = kind === 'redlines'
      ? `_run（御前余量）+ 六部名（${MINISTRIES.map((m) => m.name).join('/')}）`
      : `六部名（${MINISTRIES.map((m) => m.name).join('/')}）`
    throw new Error(`${kind === 'redlines' ? '红线' : '分部额度'}的键只认 ${allow}，不认识：${bad.join('、')}（写错的键不会生效——与其静默，不如报错）`)
  }

  /** Map → 普通对象（快照/存档要能 JSON 化）。 */
  function mapToObj(m) {
    return Object.fromEntries((m instanceof Map ? m : new Map(Object.entries(m || {}))).entries())
  }

  /** 该部的实测用度（含其二十四司）：按台账 key/label 归集（deptOfKey）。 */
  function deptUsed(run, dept) {
    const t = (run && run.tokens) || {}
    const byKey = t.byKey instanceof Map ? t.byKey : new Map()
    let sum = 0
    for (const rec of byKey.values()) {
      if (deptOfKey(rec.key, rec.label) === dept) sum += (rec.usage && rec.usage.total) || 0
    }
    return sum
  }

  /** 一部此刻的账面（分额 / 可用 / 红线 / 是否越线 / 是否分额已尽）。 */
  function deptLedger(run, dept) {
    const t = (run && run.tokens) || {}
    const quotas = t.quotas instanceof Map ? t.quotas : new Map(Object.entries(t.quotas || {}))
    const redlines = t.redlines instanceof Map ? t.redlines : new Map(Object.entries(t.redlines || {}))
    const budget = Number(t.budget) || 0
    const used = deptUsed(run, dept)
    const quota = Number(quotas.get(dept)) || 0
    const redline = Number(redlines.get(dept)) || 0
    const remain = quota > 0 ? quota - used : (budget > 0 ? budget - (Number(t.total) || 0) : null)
    return {
      dept, used, quota, redline, remain,
      basis: quota > 0 ? '部额' : '御前余量',
      breach: redline > 0 && remain !== null && remain <= redline,
      exhausted: quota > 0 && remain <= 0,
    }
  }

  /** 上奏落盘：奏折阁旁另立「内侍监奏」一卷（重启后仍翻得到；存档清理只认 court-*.json，不受影响）。 */
  function writeAlertFile(run, a) {
    if (!cfg.archive) return
    const dir = join(archiveDir(), '..', 'alerts')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, `${run.id}.md`), `- [${new Date(a.at).toISOString()}] ${a.text}\n`)
  }

  /**
   * 上奏：一条奏本落到「皇帝」与「内侍监」两处都看得见的地方——
   * 面板朱批红条（皇帝）、工具回执与奏折（皇帝）、内侍监结账段与 tokens.adjusts 旁（内侍监）。
   */
  function fileAlert(run, rec) {
    if (!run) return null
    if (!Array.isArray(run.alerts)) run.alerts = []
    const a = {
      seq: run.alerts.length + 1,
      at: now(),
      kind: rec.kind,
      dept: rec.dept || '',
      used: rec.used || 0,
      quota: rec.quota || 0,
      remain: rec.remain === undefined ? null : rec.remain,
      redline: rec.redline || 0,
      basis: rec.basis || '',
      why: rec.why || '',
    }
    a.text = redlineAlertText(a)
    a.brief = `${a.dept}：可用 ${a.remain === null ? '未报' : fmtTokens(Math.max(0, a.remain))}${a.redline > 0 ? ` ＜红线 ${fmtTokens(a.redline)}` : ''}`
    run.alerts.push(a)
    if (run.alerts.length > 50) run.alerts.splice(0, run.alerts.length - 50)
    note(run, a.text)
    pushProgress(run, { kind: 'alert', text: a.text })
    try { writeAlertFile(run, a) } catch (e) { log(`[${run.id}] 内侍监奏本落盘失败：${errText(e)}`) }
    emit(run)
    return a
  }

  /**
   * 红线勘合（v0.9.0）：可用额度跌破红线即上奏。同一桩只奏一次；
   * 回到红线上方即重新武装（下次再跌破会再奏）——加额后重新跌破本就是新的事。
   */
  function comptrollerRedlines(run, why) {
    const t = run && run.tokens
    if (!t) return []
    if (!Array.isArray(run.alerts)) run.alerts = []
    if (!(t.alerted instanceof Set)) t.alerted = new Set()
    const out = []
    const budget = Number(t.budget) || 0
    const redlines = t.redlines instanceof Map ? t.redlines : new Map(Object.entries(t.redlines || {}))
    // ① 御前余量红线
    const runRed = Number(redlines.get('_run')) || 0
    if (budget > 0 && runRed > 0) {
      const remain = budget - (Number(t.total) || 0)
      if (remain > runRed) t.alerted.delete('_run')
      else if (!t.alerted.has('_run')) {
        t.alerted.add('_run')
        out.push(fileAlert(run, { kind: 'run', dept: '御前', used: Number(t.total) || 0, quota: budget, remain, redline: runRed, basis: '御前余量', why }))
      }
    }
    // ② 各部红线
    for (const [dept, red] of redlines) {
      if (dept === '_run' || dept === '_all') continue
      const r = Number(red) || 0
      if (!(r > 0)) continue
      const row = deptLedger(run, dept)
      if (row.remain === null) continue
      if (row.remain > r) { t.alerted.delete('dept:' + dept); continue }
      if (t.alerted.has('dept:' + dept)) continue
      t.alerted.add('dept:' + dept)
      out.push(fileAlert(run, { kind: 'dept', dept, used: row.used, quota: row.quota, remain: row.remain, redline: r, basis: row.basis, why }))
    }
    return out
  }

  /**
   * 部级节制（v0.9.0）：该部分额已尽（可用 ≤ 0）⇒ **不给它派新差事**（其余各部照办）。
   * 与全场告匮（budgetStop）不是一回事：那一个叫停整场，这一个只节制一部。
   * 派工时调用；返回该部账面（null = 不节制）。
   */
  function deptGate(run, dept) {
    if (!dept) return null
    const row = deptLedger(run, dept)
    if (!row.exhausted) return null
    const t = run.tokens
    if (!(t.alerted instanceof Set)) t.alerted = new Set()
    if (!t.alerted.has('quota:' + dept)) {
      t.alerted.add('quota:' + dept)
      fileAlert(run, { kind: 'quota', dept, used: row.used, quota: row.quota, remain: row.remain, redline: row.redline, basis: row.basis, why: '派工时勘合' })
    }
    return row
  }

  /**
   * 御前调额（v0.9.0）：限额 / 分部额度 / 各部红线**运行中皆可调**。
   * 减额到已用之下即按既有口径告匮（「可续办的叫停」，已产出的部分一律保留）；
   * 调额后清「已奏」标记重新勘合一次——额度变了，账要按新额度重判。
   */
  function adjust(id, opts = {}) {
    const run = runs.get(String(id || ''))
    if (!run) return { ok: false, error: `未找到朝议 ${id}` }
    if (run.archived) return { ok: false, error: '这是奏折阁存档：账已定，不可再调（要办请重新下旨或重开）' }
    const t = run.tokens
    if (!t) return { ok: false, error: '本场没有内侍监账（未开计度）' }
    // 键名把关（v0.9.0）：调额同样不接受来路不明的键
    try { assertKeys('redlines', opts.redlines); assertKeys('quotas', opts.quotas) } catch (e) { return { ok: false, error: errText(e) } }
    const toObj = (m) => Object.fromEntries((m instanceof Map ? m : new Map(Object.entries(m || {}))).entries())
    const before = { budget: t.budget || 0, quotas: toObj(t.quotas), redlines: toObj(t.redlines) }
    const changed = []
    let budgetTouched = false
    const touched = new Set()   // 这次真动过的线（'_run' 或 'dept:部名'）——用于精确重新武装
    const setNum = (kind, k, v) => {
      const n = Number(v)
      const map = kind === 'quotas' ? t.quotas : t.redlines
      if (!(map instanceof Map)) return
      touched.add(String(k) === '_run' ? '_run' : 'dept:' + k)
      if (!Number.isFinite(n) || n <= 0) { if (map.delete(String(k))) changed.push(`${k} ${kind === 'quotas' ? '分额' : '红线'}撤除`); return }
      const v0 = Number(map.get(String(k))) || 0
      map.set(String(k), Math.floor(n))
      if (v0 !== Math.floor(n)) changed.push(`${k} ${kind === 'quotas' ? '分额' : '红线'} ${v0 ? fmtTokens(v0) + ' → ' : ''}${fmtTokens(Math.floor(n))}`)
    }
    if (opts.tokenBudget !== undefined && opts.tokenBudget !== null && Number.isFinite(Number(opts.tokenBudget)) && Number(opts.tokenBudget) >= 0) {
      const b = Math.floor(Number(opts.tokenBudget))
      touched.add('_run')
      if (b !== (t.budget || 0)) { t.budget = b; changed.push(`限额 ${fmtTokens(before.budget)} → ${fmtTokens(b)}`) }
    }
    for (const [k, v] of Object.entries(opts.quotas || {})) setNum('quotas', k, v)
    for (const [k, v] of Object.entries(opts.redlines || {})) setNum('redlines', k, v)
    if (!changed.length) return { ok: false, error: '未给出要调的数目（tokenBudget / quotas / redlines 任给其一），或给的值与现状相同' }
    /* 调额即重判，但**只重新武装这次真动过的那些线**（v0.9.0 修，真机截图里现形）：
       原先一律 `t.alerted = new Set()`，于是「只调了刑部那条红线」也会把御前那条重奏一次
       （活体那场就出现了同一条御前奏两遍：15:13 一次、调额后 16:15 又一次）。 */
    if (!(t.alerted instanceof Set)) t.alerted = new Set()
    for (const k of touched) {
      t.alerted.delete(k)
      if (k.startsWith('dept:')) t.alerted.delete('quota:' + k.slice(5))
    }
    t.over = t.budget > 0 && (Number(t.total) || 0) >= t.budget
    t.warned = t.budget > 0 && (Number(t.total) || 0) >= t.budget * (t.warnRatio || 0.8)
    if (!Array.isArray(t.adjusts)) t.adjusts = []
    t.adjusts.push({ at: now(), by: opts.by || '皇帝', before: before.budget, after: t.budget || 0, text: changed.join('；'), quotas: toObj(t.quotas), redlines: toObj(t.redlines) })
    note(run, `内侍监奉旨调额：${changed.join('；')}（已用 ${fmtTokens(t.total)}）`)
    pushProgress(run, { kind: 'budget', text: `奉旨调额：${changed.join('；')}` })
    const fired = comptrollerRedlines(run, '调额后勘合')
    let stopped = false
    if (t.budget > 0 && (Number(t.total) || 0) >= t.budget && run.status === 'running') stopped = budgetStop(run, '调额后已超限')
    emit(run)
    archiveSoon(run)
    return {
      ok: true, id: run.id, before, budget: t.budget || 0,
      quotas: toObj(t.quotas), redlines: toObj(t.redlines),
      fired: fired.map((a) => a.text), stopped,
    }
  }

  /**
   * 退朝即散场（v0.6.0，参照 cft0808/edict 的「散朝」口径）：
   * 朝议一到终态就自动收场——① 中止尚在跑的子 agent（保险，正常路径此时已无）；
   * ② 清停滞登记与 abort 集合；③ 采最后一次 token 账；④ 记 scene='disbanded'。
   * 面板据此把这一场收成「已散场」条：官员退班（不再显示活动点）、连线转灰、对话收起；
   * 文书与奏折阁存档都还在，随时可翻。叫停（stopped，可续办）不算散场——人还在场。
   */
  function disband(run, why) {
    if (!run || run.scene === 'disbanded') return false
    run.scene = 'disbanded'
    run.disbandedAt = now()
    run.disbandWhy = why || '退朝'
    try { run.abortAll && run.abortAll(new Error('退朝散场')) } catch { /* 已结束 */ }
    try { run.aborts && run.aborts.clear() } catch { /* ignore */ }
    try { run.stallReg && run.stallReg.clear() } catch { /* ignore */ }
    try { refreshTokens(run) } catch { /* 计度失败不影响散场 */ }
    // 退班（v0.8.0）：长线 agent 一律释放——「官员退班」这回是真的退班（释放会话），
    // 不只是面板上灰一格。释放是异步的（drainContinuableChildren 要等 AgentHandle 交出），
    // 故把 promise 挂在场上：路由层 await 它就能给出「n 名已退班」的确定回执。
    try { run.releasePromise = releaseCrews(run, run.disbandWhy) } catch { run.releasePromise = null }
    pushProgress(run, { kind: 'disband', text: `散场：${run.disbandWhy}` })
    emit(run)
    return true
  }

  /**
   * 内侍监并账（v0.6.0·重开）：沿 reopenOf 血缘上溯，把同一道旨意历次重开的用度并给御前看。
   * 上溯最多 10 代（防环）；限额仍按场计——并账只作稽核口径，不改变「到限额即停派新差事」。
   */
  function tokenLineage(run) {
    const prev = []
    const seen = new Set(run ? [run.id] : [])
    let cur = run
    while (cur && cur.reopenOf && prev.length < 10) {
      const p = runs.get(String(cur.reopenOf))
      if (!p || seen.has(p.id)) break
      seen.add(p.id)
      prev.push({
        id: p.id,
        status: p.status,
        stateCn: stateCn(p.state),
        total: (p.tokens && p.tokens.total) || 0,
        budget: (p.tokens && p.tokens.budget) || 0,
        at: p.endedAt || p.startedAt || null,
      })
      cur = p
    }
    const own = (run && run.tokens && run.tokens.total) || 0
    return { count: prev.length, prev, own, total: own + prev.reduce((a, x) => a + x.total, 0) }
  }

  /* ═══════════════ 长线子智能体（v0.8.0）═══════════════
     制度依据：《唐六典》「职事官有常员」——一场朝议里的每个衙署是**一个常任的官**，
     不是每道差事临时抓一个人：中书舍人拟了敕，门下驳了，还是他重拟；尚书下发四司，
     四司回来还是他覆核。DSH 的原语正合此制：
       · subagents.startContinuable(spec) —— 立一个**常任**子 agent（点卯）
       · subagents.sendMessage(sender, childId, content) —— 再给**同一个人**递话（差事接着办）
       · subagents.interrupt(childId, authority) —— 中止他**当前这一轮**（人不散）
       · subagents.drainContinuableChildren(parent, ids) —— 散场时退班（释放会话）
     与旧口径的区别（实测痛点）：旧版每阶段 subagents.start + handle.dispose，
     尚书「下发四司」与「覆核四司」竟是两个互不相识的 agent；面板点节点只能 fork 一个
     白纸分支，得把文书整篇重述一遍才问得动。现在同节点复用同一个 agent，问对直连本人。
     本轮计度口径不变：token 仍取会话投影的四个桶，只是长线 agent 的累计值会随轮次长。 */

  /**
   * 长线口径可用性（v0.8.0）：宿主须同时给得出
   *   subagents.startContinuable / sendMessage（常任子 agent 的立与递话）与
   *   sessions（读会话日志——「这一轮办完没有」只有日志可作判据）。
   * 缺哪样就整场退回一次性口径并留痕：宁可用旧法子把差事办完，
   * 也不能因为宿主少一个原语就把整场朝议判成失败（实测：测试夹具没有该原语时曾整场 failed）。
   */
  function resolveLongLine(run) {
    if (run.longLineResolved) return run.longLine !== false
    run.longLineResolved = true
    if (run.longLine === false) return false
    const sub = resolveSubagents()
    const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : null
    const ok = Boolean(sub && typeof sub.startContinuable === 'function' && typeof sub.sendMessage === 'function'
      && sessions && typeof sessions.get === 'function')
    if (!ok) {
      run.longLine = false
      note(run, '宿主未提供长线子 agent 原语（subagents.startContinuable / sendMessage + sessions），本场退回一次性 agent 口径（每阶段一个子 agent，交差即 dispose）')
    }
    return run.longLine !== false
  }

  /** 取一个活的子会话（读它的日志是判断「这一轮办完没有」的判据之一）。 */
  function childSession(sessionId) {
    if (!sessionId) return null
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : null
      if (!sessions || typeof sessions.get !== 'function') return null
      return sessions.get(String(sessionId)) || null
    } catch { return null }
  }

  /* ── 子会话事件流（v0.8.0，长线口径的关键）─────────────────────────────
     实测（court-muwba4t4-1）：长线子 agent 的一轮办完**之后**，DSH 会把它的 AgentHandle
     释放掉，会话随即离开 sessions store —— 这时 sessions.get(childId) 拿到 undefined，
     若据此判定「会话已不在」就会把一场正常朝议在 7 秒内判死。DSH 给的判据另有其物：
       'session/event'（post-commit append feed）——每个会话事件提交后都往这里喂一份，
       与「会话是否还在 store 里」无关。
     故：本插件订阅这条 feed，把**自己场内**子会话的事件攒在内存里；
     判断「这一轮办完没有」＝ 在攒下的事件里找 turn/end（store 里还能读到时就合并进来，
     免得订阅之前那几条（首次投喂的 user/message）漏掉）。 */
  const sessionFeed = new Map()   // sessionId → { events: [], maxSeq: number }
  const orphanFeed = new Map()    // 还没认领的事件（点卯返回前就喂过来的那几条）
  const FEED_CAP = 600            // 每个子会话最多攒 600 条（够覆盖一轮，且不无界增长）

  function feedRecord(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    let rec = sessionFeed.get(sid)
    if (!rec) { rec = { events: [], maxSeq: 0 }; sessionFeed.set(sid, rec) }
    return rec
  }

  function onSessionEvent(a, b) {
    try {
      // 参数可能是 (session, event)，也防一手反序：挑出像 event 的那个（有 type/seq）
      const ev = (a && a.type && a.seq != null) ? a : b
      const sess = (a && a.id && !a.type) ? a : b
      if (!ev || ev.seq == null) return
      const sid = String((sess && sess.id) || (ev.sessionId != null ? ev.sessionId : ''))
      if (!sid) return
      // 只攒本场的子会话：别的会话的事件一律不碰（省内存，也不越界）。
      // 点卯返回之前那几条（会话 id 还没登记）先放「暂存区」，登记时再认领 ——
      // 否则首次投喂的 user/message 会漏掉（那种漏法不会报错，只会静默拿不到回报）。
      if (!childIds.has(sid) && !sessionFeed.has(sid)) {
        let o = orphanFeed.get(sid)
        if (!o) {
          o = []
          orphanFeed.set(sid, o)
          if (orphanFeed.size > 20) orphanFeed.delete(orphanFeed.keys().next().value)
        }
        o.push(ev)
        if (o.length > 80) o.shift()
        return
      }
      const rec = feedRecord(sid)
      rec.events.push(ev)
      rec.maxSeq = Math.max(rec.maxSeq, Number(ev.seq) || 0)
      if (rec.events.length > FEED_CAP) rec.events.splice(0, rec.events.length - FEED_CAP)
    } catch { /* feed 抖动不影响朝议 */ }
  }
  /** 认领暂存区里属于这个子会话的事件（点卯刚拿到 id 时调一次）。 */
  function adoptOrphans(sessionId) {
    const sid = String(sessionId || '')
    const o = orphanFeed.get(sid)
    if (!o || !o.length) return 0
    const rec = feedRecord(sid)
    rec.events.push(...o)
    for (const e of o) rec.maxSeq = Math.max(rec.maxSeq, Number(e.seq) || 0)
    orphanFeed.delete(sid)
    return o.length
  }
  try {
    if (typeof ctx.on === 'function') ctx.on('session/event', onSessionEvent)
  } catch { /* 宿主没有事件总线：退回只读 store 的老路（见 childEvents） */ }

  /* ───────────────── 工具面白名单（v0.13·宿主适配）─────────────────────
     旧的 subagents spec 有 toolFilter，现代宿主没有了。但宿主给了等价能力：
     子 agent 建好后触发 `agent/created`，监听者可以用**该 agent 作用域**的
     `ctx.tools.restrict({ allow })` 收窄全局工具面（scoped 注册不受影响），
     再用 `ctx.tools.guard(...)` 做单调兜底拒绝。

     这就是原来「刑部只读、工部可改」那套制度白名单的落点：
     白名单仍旧由 protocol.js 的 ministries[].tools / CENTRAL_TOOLS / CENSORATE.tools
     决定，一个都不放宽；只是从 spec 字段搬到了 agent 作用域。

     实现要点：
       · 点卯前把 `childId → { allow, label }` 记进 pendingAllow（键有序队列，
         同一 id 只留最新一条），`agent/created` 里按 id 认领。
       · restrict 是「keep only」语义；allow 里若含宿主不存在的名字会抛错，
         故先按宿主实际工具名过滤（未知名字跳过，不因拼写差异炸掉整场）。
       · guard 兜底：任何 case 下 court_* 一律对子会话关闭（与 index.js 的
         sessionId 护栏同一口径，双保险）。
       · 认领不到白名单的子 agent（例如宿主没发 agent/created）**不静默放行**：
         记一条 note，让面板与回执看得见「这个节点没落实白名单」。 */
  const pendingAllow = new Map()
  const TOOL_FILTER_MAX_PENDING = 64
  /** 未落实白名单的记录（面板/回执可读；上限防膨胀） */
  const toolFilterNotes = []
  /** **已落实**白名单的记录（排障/验收要能证明制度真的落地了，而不是只看配置） */
  const toolFilterApplied = []

  /** 登记「这个 childId 要收窄成 allow」；点卯前调用。 */
  function expectToolAllow(childId, allow, label) {
    const id = String(childId || '')
    if (!id || !Array.isArray(allow) || !allow.length) return
    if (pendingAllow.size >= TOOL_FILTER_MAX_PENDING) {
      pendingAllow.delete(pendingAllow.keys().next().value)
    }
    pendingAllow.set(id, { allow: allow.map(String), label: String(label || '') })
  }

  /** 取 agent 作用域的 tools 服务。
   *  注意：**必须**用属性访问 `agent.ctx.tools`（Cordis 的可追踪代理会带作用域），
   *  不能用 `agent.ctx.get('tools')` —— 那拿到的是服务实例本身，其 this.ctx 是插件根，
   *  宿主 `restrict()` 里的 scopeOf(this.ctx) 取不到 agent 作用域，会直接抛
   *  "tools.restrict() requires a scoped context (agent.ctx)"（真机实测踩到）。 */
  function scopedTools(agent) {
    const actx = agent && agent.ctx
    if (!actx) return undefined
    try { if (actx.tools) return actx.tools } catch { /* 未注入 */ }
    try { return typeof actx.get === 'function' ? actx.get('tools') : undefined } catch { return undefined }
  }

  /** 宿主里可被 restrict 的全局工具名（取不到就返回 null＝不过滤，交给 restrict 自己判）。 */
  function restrictableNames(agent, tools) {
    try {
      // view() 是宿主内部方法但真机可用；它给出的 restrictableNames 正是 restrict 校验用的集合。
      const v = typeof tools.view === 'function' ? tools.view(agent) : undefined
      const names = v && v.restrictableNames
      if (names && typeof names.has === 'function' && names.size) return names
    } catch { /* 没有 view 就走下面的兜底 */ }
    return null
  }

  /** 在子 agent 的 fiber 作用域里落实白名单；返回是否真的落实了。 */
  function applyToolAllow(agent, allow, label) {
    const tools = scopedTools(agent)
    if (!tools) return false
    const allowSet = new Set(allow.map(String))
    // restrict 对未知名字会抛错：先按宿主自己的「可 restrict 名」过滤，
    // 未知名字跳过（不因制度表里写了别名就炸掉整场）。
    const names = restrictableNames(agent, tools)
    const keep = names ? allow.filter((n) => names.has(n)) : [...allow]

    // ① restrict：把工具面直接收窄（模型看不到列表外的工具）
    let restricted = false
    let restrictError = ''
    if (typeof tools.restrict === 'function') {
      try {
        // 空 allow 是非法过滤（宿主会抛）；这时只走 ② guard 兜底
        if (keep.length) { tools.restrict({ allow: keep }); restricted = true }
      } catch (e) { restricted = false; restrictError = String((e && e.message) || e) }
    }

    // ② guard：单调拒绝，与 restrict 独立成立；即便宿主没有 restrict 也能守住白名单
    let guarded = false
    if (typeof tools.guard === 'function') {
      try {
        tools.guard((exec) => {
          const name = String((exec && exec.name) || '')
          if (!name) return undefined
          if (/^court_/.test(name)) return '驳回：朝议子会话不得调用 court_* 管理工具（制度护栏）。'
          return allowSet.has(name) ? undefined : `驳回：本节点只许用 ${[...allowSet].join(' / ')}（制度白名单）。`
        })
        guarded = true
      } catch { guarded = false }
    }
    if (restricted || guarded) {
      // 记账：面板/回执据此判断「制度白名单真的落地了」，而不是只看配置
      toolFilterApplied.push({
        at: now(), sessionId: String((agent && agent.id) || ''), label: String(label || ''),
        allow: [...allowSet], restricted, guarded, ...(restrictError ? { restrictError } : {}),
      })
      if (toolFilterApplied.length > 200) toolFilterApplied.splice(0, toolFilterApplied.length - 200)
    }
    return restricted || guarded
  }

  try {
    if (typeof ctx.on === 'function') {
      ctx.on('agent/created', ({ agent } = {}) => {
        try {
          const sid = String((agent && agent.id) || '')
          if (!sid) return
          const want = pendingAllow.get(sid)
          if (!want) return
          pendingAllow.delete(sid)
          const ok = applyToolAllow(agent, want.allow, want.label)
          if (!ok) {
            // 不静默：这条路没走通就留下痕迹，面板/回执能看见
            try { toolFilterNotes.push({ at: now(), sessionId: sid, label: want.label, allow: want.allow }) } catch { /* ignore */ }
            if (toolFilterNotes.length > 200) toolFilterNotes.splice(0, toolFilterNotes.length - 200)
            log(`[dsh-court] 工具白名单未落实：${want.label || sid}（宿主未提供 agent 作用域的 tools.restrict/guard）`)
          }
        } catch { /* 单点失败不影响别的子 agent */ }
      })
    }
  } catch { /* 宿主没有 agent/created：未落实的记录会如实标明 */ }

  /** 子会话已攒下的事件（feed 为主，store 里还在时按 seq 合并去重）。 */
  function childEvents(sessionId) {
    const sid = String(sessionId || '')
    const bySeq = new Map()
    const sess = childSession(sid)
    if (sess && typeof sess.snapshotEvents === 'function') {
      try { for (const e of sess.snapshotEvents()) bySeq.set(Number(e.seq) || 0, e) } catch { /* 读不到就算了 */ }
    }
    const rec = sessionFeed.get(sid)
    if (rec) for (const e of rec.events) bySeq.set(Number(e.seq) || 0, e)
    return [...bySeq.values()].sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0))
  }

  /** 已知的最大事件序号（会话可能已不在 store 里，故以 feed 记下的为准）。 */
  function maxSeqOf(sessionId) {
    const rec = sessionFeed.get(String(sessionId || ''))
    const fromFeed = rec ? rec.maxSeq : 0
    const sess = childSession(sessionId)
    let fromStore = 0
    try { fromStore = sess ? Number(sess.seq) || 0 : 0 } catch { fromStore = 0 }
    return Math.max(fromFeed, fromStore)
  }

  /** 会话当前的事件序号（投喂前记一次，用作「这一轮的新事件从哪算起」的基线）。 */
  function seqOf(sessionId) { return maxSeqOf(sessionId) }

  /**
   * 长线 agent 台账快照（面板据此在方牌上写「在朝 · n 轮」/「已退班」，
   * 并决定「问对」是直连本人还是退回 fork 分支）。
   */
  function mapCrews(run) {
    if (!run || !run.crews) return []
    // 退役位（停滞重开退班未净的旧卯）不展示：它已不是这个节点在朝的人，只在散场时再试一次
    return [...run.crews.values()].filter((c) => c && !c.retired).map((c) => ({
      key: c.key, label: c.label, sessionId: c.sessionId, turns: c.turns || 0,
      status: c.status || 'idle', alive: Boolean(c.alive), ms: c.ms || 0,
    }))
  }
  const crewOf = (run, scope) => (run && run.crews ? run.crews.get(String(scope || '')) || null : null)

  /**
   * 递话要一个「活的调用方 Agent」（DSH 按发送者的身份核对父子关系）。
   * 面板请求没有 agent，故按 parentSessionId 现取；取不到再退回建场时记下的那个。
   */
  function liveParent(run) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : null
      if (agents && typeof agents.get === 'function' && run && run.parentSessionId) {
        const a = agents.get(String(run.parentSessionId))
        if (a) return a
      }
    } catch { /* 未挂 agents 服务 */ }
    return (run && run.parent) || null
  }

  /**
   * 三级降级点卯（与一次性口径同策）：完整（白名单+深度）→ 去深度 → 无过滤。
   * 返回 { childId, messageId }。
   */
  async function startCrewWithFallback(run, { label, persona, task, allow, signal }) {
    const sub = resolveSubagents()
    const base = { prompt: [{ type: 'text', text: task }], parent: run.parent, persona }
    if (cfg.model || cfg.provider) {
      base.agentOptions = {}
      if (cfg.model) base.agentOptions.model = cfg.model
      if (cfg.provider && cfg.provider !== 'spawn') base.agentOptions.provider = cfg.provider
      if (!Object.keys(base.agentOptions).length) delete base.agentOptions
    }
    const attempts = [
      { ...base, toolFilter: { allow }, maxDepth: cfg.ministerMaxDepth },
      { ...base, toolFilter: { allow } },
      { ...base },
    ]
    const degradeNote = [
      null,
      `${label}：provider 不接受 maxDepth 限制，已去掉（保留工具白名单）`,
      `${label}：provider 不接受工具白名单，已降级为不限制（该子 agent 可越权调用 court_* 工具，由 sessionId 护栏拦截）`,
    ]
    let out = null
    let lastErr = null
    for (let i = 0; i < attempts.length; i++) {
      // 每次尝试一个新 childId：白名单按 id 在 agent/created 里认领，
      // 失败那次的登记必须撤掉，免得下一个子 agent 撞上旧白名单。
      const reservedId = (() => { try { return randomUUID() } catch { return undefined } })()
      if (reservedId && attempts[i].toolFilter) expectToolAllow(reservedId, allow, label)
      const request = reservedId ? { ...attempts[i], childId: reservedId } : attempts[i]
      try {
        out = await sub.startContinuable({ provider: cfg.provider, label, childId: reservedId, request, signal })
        if (i > 0) note(run, degradeNote[i])
        break
      } catch (e) {
        if (reservedId) pendingAllow.delete(reservedId)
        // 安全能力缺失不是参数兼容错误，禁止继续重试或无过滤降级。
        // 例外：用户显式开启无限制模式（unrestrictedSpawn）时，本错误不应再出现；
        // 万一出现，也按普通降级处理，免得开关形同虚设——降级本身已在 shim 层被显式授权。
        if (e?.code === 'COURT_TOOL_FILTER_UNSUPPORTED' && cfg.unrestrictedSpawn !== true) throw e
        lastErr = e
        if (i < attempts.length - 1) note(run, `${label}：点卯失败（${errText(e)}），降级重试`)
      }
    }
    if (!out) throw lastErr || new Error('长线子 agent 点卯失败')
    return out
  }

  /**
   * 等长线 agent 把这一轮办完。
   * startContinuable / sendMessage 都只保证「收件箱收下了」，不返回这一轮的结果
   * （DSH 只对一次性 run 给 result promise），故以会话日志为判据：
   *   ① 找到本次投喂的 user/message（按 messageId 认；认不出就取 seq > baseline 的最后一条）；
   *   ② 等该条之后的 turn/end；③ 取这一段里最后一条 assistant/message 的正文。
   */
  async function waitTurn(sessionId, messageId, baseline, opts = {}) {
    const t = opts.timeoutMs || cfg.stageTimeoutMs
    const hardDeadline = now() + t + 30000
    // 会话进 store 要等一小会儿（startContinuable 只保证「收件箱收下了」）；
    // 但**不能**把「store 里查不到」当成会话已死：长线子 agent 一轮办完后
    // DSH 会释放它的 AgentHandle，会话本就该离开 store（实测 court-muwba4t4-1）。
    // 判据是事件流：只要 session/event 喂过东西，就说明它还活得好好的。
    const sessionGraceMs = Math.max(5000, Number(opts.sessionGraceMs) || 30000)
    const sessionDeadline = now() + sessionGraceMs
    let interrupted = false
    for (;;) {
      const evs = childEvents(sessionId)
      if (!evs.length) {
        const sess = childSession(sessionId)
        if (sess && typeof sess.snapshotEvents !== 'function') {
          throw new Error('宿主未提供会话日志读取（session.snapshotEvents）且无事件流：长线口径不可用')
        }
        if (now() > sessionDeadline) {
          throw new Error(`长线 agent 的会话 ${sessionId} 在 ${Math.round(sessionGraceMs / 1000)}s 内既未出现、也无事件流（点卯已收下，但会话未物化）`)
        }
      }
      let userSeq = null
      for (const e of evs) {
        if (e.type !== 'user/message') continue
        const id = e.data && e.data.id != null ? String(e.data.id) : ''
        if (messageId && id && id === String(messageId)) { userSeq = Number(e.seq); break }
        if (Number(e.seq) > baseline) userSeq = Number(e.seq)
      }
      if (userSeq != null) {
        let endSeq = null
        let endEv = null
        for (const e of evs) if (e.type === 'turn/end' && Number(e.seq) > userSeq) { endSeq = Number(e.seq); endEv = e }
        if (endSeq != null) {
          let text = ''
          for (const e of evs) {
            if (e.type === 'assistant/message' && Number(e.seq) > userSeq && Number(e.seq) < endSeq) {
              try { text = blocksToText(e.data && e.data.message && e.data.message.content) } catch { text = '' }
            }
          }
          const kind = (endEv.data && endEv.data.reason && endEv.data.reason.kind) || 'completed'
          const stopReason = kind === 'completed' ? 'completed'
            : kind === 'max-tokens' ? 'max-tokens'
              : kind === 'aborted' ? 'aborted' : 'error'
          return { text, stopReason }
        }
      }
      // 叫停/停滞/超时：中止他**当前这一轮**（会话与人都不散，仍可续问）
      if (opts.signal && opts.signal.aborted && !interrupted) {
        interrupted = true
        try { opts.onInterrupt && opts.onInterrupt() } catch { /* 已结束 */ }
      }
      if (now() > hardDeadline) {
        try { opts.onInterrupt && opts.onInterrupt() } catch { /* 已结束 */ }
        if (opts.signal && opts.signal.aborted) return { text: '', stopReason: 'aborted' }
        throw new Error(`长线 agent 一轮未在 ${Math.round(t / 1000)}s 内回报（会话 ${sessionId}）`)
      }
      // 自适应轮询：开头 2s 每 50ms 一看（多数轮次很快收工），之后逐步放宽到 400ms
      const waited = now() - (hardDeadline - t - 30000)
      await sleep(waited < 2000 ? 50 : waited < 10000 ? 150 : 400)
    }
  }

  /* ── 名额账（v0.10.0「自动限流」）──────────────────────────────────────
     宿主的池子是**按调用方 root 共享**的：同一个 root 拉起来的所有常任子 agent 共用一个
     名额池（ActivationPool）；名额取于**点卯**、还于**退班**——一轮办完不还。
     所以这里数的是「本进程所有场次在朝的长线 agent」，不是「本场」也不是「同时在跑的轮」。
     取不到名额不是失败：该节点改一次性 agent（降级但照办），并在活动流里说清楚。 ── */
  function residentCrews() {
    let n = 0
    for (const r of runs.values()) {
      if (!r || !r.crews) continue
      for (const c of r.crews.values()) if (c && c.alive && c.sessionId) n += 1
    }
    return n
  }
  const crewLimitOf = () => Math.max(0, Math.floor(Number(cfg.crewLimit) || 0))
  const crewReserveOf = () => Math.max(0, Math.floor(Number(cfg.crewReserve) || 0))
  const crewRoomOf = () => {
    const limit = crewLimitOf()
    if (!limit) return Infinity          // 0 = 不设名额（默认口径是设的）
    return limit - crewReserveOf() - residentCrews()
  }
  const crewBudget = () => ({ limit: crewLimitOf(), reserve: crewReserveOf(), resident: residentCrews(), room: crewRoomOf(), siMaxParallel: Math.max(1, Math.floor(Number(cfg.siMaxParallel) || 1)) })

  /** 退掉指定节点的长线 agent（用毕即退班 / 腾名额）。
   *  三态（GB-03）：releasing → released（成功，清 alive、还名额）/ releaseFailed（失败，**保留** alive 与句柄，可重试）。
   *  失败一律报 0，不虚报成功；同一批并发/重复释放只调一次宿主边界。 */
  function releaseCrewKeys(run, keys, why) {
    const ids = []
    const recs = []
    const pending = []
    for (const k of keys || []) {
      const c = run && run.crews ? run.crews.get(k) : null
      if (!c || !c.sessionId) continue
      if (c.releaseState === 'released') continue
      // 并发重复释放：复用同一笔在途结果，不再调一次边界
      if (c.releaseState === 'releasing' && c.releasePromise) { pending.push(c.releasePromise); continue }
      ids.push(c.sessionId)
      recs.push(c)
    }
    if (!ids.length) {
      return pending.length ? Promise.all(pending).then((ns) => ns.reduce((a, b) => a + (b || 0), 0)) : Promise.resolve(0)
    }
    const sub = resolveSubagents()
    const parent = liveParent(run)
    if (!sub || typeof sub.drainContinuableChildren !== 'function' || !parent) {
      const whyNot = !parent ? '缺少调用方 Agent' : '宿主未提供 drainContinuableChildren'
      for (const c of recs) {
        c.releaseState = 'releaseFailed'
        c.releaseWhy = why || ''
        c.releaseError = whyNot
      }
      note(run, `退班未净：${ids.length} 名长线 agent 未能释放（${whyNot}）——句柄与名额保留，可重试`)
      return pending.length ? Promise.all(pending).then(() => 0) : Promise.resolve(0)
    }
    note(run, `用毕即退班：${ids.length} 名长线 agent 退班还名额（${why || '用毕'}）`)
    for (const c of recs) { c.releaseState = 'releasing'; c.releaseWhy = why || ''; c.releaseError = '' }
    // 用 Promise.resolve().then 包一层：宿主同步抛错也走下面的失败分支（不会卡在 releasing）
    const p = Promise.resolve()
      .then(() => sub.drainContinuableChildren(parent, ids))
      .then(() => {
        const at = now()
        for (const c of recs) {
          c.alive = false
          c.status = 'released'
          c.releasedAt = at
          c.releaseState = 'released'
          c.releaseError = ''
          c.releasePromise = null
        }
        return ids.length
      }, (e) => {
        for (const c of recs) {
          c.releaseState = 'releaseFailed'
          c.releaseError = errText(e)
          c.releasePromise = null
        }
        note(run, `退班未净（${errText(e)}）：${ids.length} 名长线 agent 的会话释放失败——句柄与名额保留，可重试`)
        return 0
      })
    for (const c of recs) c.releasePromise = p
    if (!pending.length) return p
    return Promise.all([p, ...pending]).then((ns) => ns.reduce((a, b) => a + (b || 0), 0))
  }

  /** 一个节点办完这一轮之后，还需不需要它再办下一轮？（决定「用毕即退班」） */
  function retireAfter(key, phase) {
    if (cfg.crewDrainIdle === false) return false
    const k = String(key || '')
    if (k === 'taizi') return true                       // 分拣只办一次
    if (k.startsWith('si:')) return true                 // 司只有「承差」这一轮
    // 部的第二轮（覆核四司）之后本部就到头了。
    // **只能认部名**：尚书省那条 crewKey 是 'shangshu'，它的「都省覆核」之后还有收官，
    // 拿 /覆核/ 一概而论会把尚书省提前退掉，收官就得另点一个新卯（实测踩到：8 次点卯 / 7 个键）。
    if (/覆核/.test(String(phase || '')) && MINISTRIES.some((m) => m.name === k)) return true
    return false                                         // 中书/门下/尚书省/御史台：还要复用
  }

  /** 宿主真报「名额已满」时的兜底判据（我们的账是近似，可能与宿主的池子有偏差）。 */
  const isActivationLimit = (e) => /active child limit|ACTIVATION_LIMIT_REACHED|subagent limit reached/i.test(String((e && e.message) || e || ''))

  /**
   * 领名额：够了就放行；不够先把「已收场还挂着」的场次收掉，再等一等（别的场次退朝会腾名额）。
   * @returns {Promise<boolean>} 拿到名额 / 名额不足（调用方据此降级为一次性 agent）
   */
  async function reserveCrew(run, label) {
    if (!crewLimitOf()) return true
    const deadline = now() + Math.max(0, Number(cfg.crewWaitMs) || 0)
    for (;;) {
      if (crewRoomOf() > 0) return true
      if (cfg.crewDrainIdle !== false) {
        // 已收场（散场/退朝/封驳/中止/闲谈）的场次：份额还挂着就是白占（散场时 drain 失败会走到这里）
        for (const r of runs.values()) {
          if (r === run || !r.crews || !r.crews.size) continue
          const over = r.scene === 'disbanded' || ['done', 'dismissed', 'failed', 'rejected', 'declined'].includes(r.status)
          if (over) await releaseCrewKeys(r, [...r.crews.keys()], '收场腾名额')
        }
        if (crewRoomOf() > 0) return true
      }
      if (now() >= deadline) return false
      await sleep(Math.max(50, Number(cfg.crewTickMs) || 250))
    }
  }

  /**
   * 停滞重开时退掉旧卯（v0.13，纳入 GB-03 三态）。
   * 旧口径：先 `alive=false / status='released'` 再调边界，且吞掉失败——失败就等于句柄与名额一起丢。
   * 现在复用 `releaseCrewKeys`（成功才清、失败记 releaseFailed 可重试）；失败时把这条台账**换个键**
   * 挪进「退役」位（`<key>#retired-<sid>`，`mapCrews` 不展示），这样 `releaseCrews` 散场时仍会
   * 按三态再试一次、`residentCrews` 也照旧把它算在朝（名额不虚报），本节点的新卯再用原键登记。
   */
  async function retireStaleCrew(run, key, label) {
    const old = crewOf(run, key)
    if (!old || !old.alive || !old.sessionId) return 0
    const n = await releaseCrewKeys(run, [key], '停滞重开退旧卯')
    if (n > 0) {
      note(run, `${label}：旧卯 ${old.sessionId} 已退班（停滞重开，另点新卯）`)
      return n
    }
    // 没有失败（例如已在途/已释放）就不必挪；真失败才保留句柄待重试
    if (old.releaseState !== 'releaseFailed') return 0
    if (run.crews.get(key) === old) {
      run.crews.delete(key)
      old.retired = true
      run.crews.set(`${key}#retired-${old.sessionId}`, old)
    }
    note(run, `${label}：旧卯 ${old.sessionId} 退班未净（${old.releaseError || '宿主未释放'}）——句柄留在退役台账，散场时按三态再试`)
    return 0
  }

  /**
   * 长线阶段的一轮：同一节点的 agent 留任，下一轮递话给**同一个它**。
   * fresh=true（停滞重开）时另点一个新卯——卡住过的那个上下文已不可信。
   */
  async function crewTurn(run, { key, label, persona, task, allow, timeoutMs, fresh, canRetry, attempt, onStall }) {
    const sub = resolveSubagents()
    if (!sub || typeof sub.startContinuable !== 'function' || typeof sub.sendMessage !== 'function') {
      throw new Error('宿主未提供长线子 agent 原语（subagents.startContinuable / sendMessage）：可传 longLine:false 退回一次性口径')
    }
    if (!run.parent) throw new Error('缺少调用方 Agent（exec.agent 为空）：无法拉起朝议')

    // 停滞重开：旧卯已不可信，先退班再点新卯（否则旧会话留在朝里没人管）
    if (fresh) await retireStaleCrew(run, key, label)
    let rec = fresh ? null : crewOf(run, key)
    const existing = rec && rec.alive && rec.sessionId ? rec.sessionId : null
    const ac = new AbortController()
    run.aborts.add(ac)
    // 停滞登记按「这一次尝试」入表：停滞调度器只掐真正卡住的那一次（并行场次互不误伤）
    const stallId = `${label}#${(stallSeq++).toString(36)}`
    if (!run.stallReg) run.stallReg = new Map()
    run.stallReg.set(stallId, {
      at: now(), label,
      canRetry: Boolean(canRetry),
      attempt: attempt || 1,
      onAbort: () => { try { onStall && onStall() } catch { /* ignore */ } },
      abort: () => { try { ac.abort(new Error('停滞重试')) } catch { /* 已结束 */ } },
    })
    const t = timeoutMs || cfg.stageTimeoutMs
    let sessionId = existing
    let timer = null
    try {
      let messageId = null
      let baseline = 0
      if (sessionId) {
        baseline = seqOf(sessionId)
        try {
          messageId = await sub.sendMessage(run.parent, sessionId, [{ type: 'text', text: task }], { signal: ac.signal })
        } catch (e) {
          throw new Error(`长线 agent（${label}）递话失败：${errText(e)}`)
        }
        rec.turns = (rec.turns || 0) + 1
        note(run, `${label}：差事递与在朝的长线 agent ${sessionId}（第 ${rec.turns} 轮，文书不重述）`)
      } else {
        // 名额制（v0.10.0）：要点新卯才领名额；领不到就抛 courtCrewFull，由 stage() 改一次性 agent
        if (!(await reserveCrew(run, label))) {
          const info = crewBudget()
          const err = new Error(`名额已满：本 root 在朝常任子 agent ${info.resident} 名（上限 ${info.limit}，为场外预留 ${info.reserve}），${label} 领不到名额`)
          err.courtCrewFull = true
          err.courtCrewInfo = info
          throw err
        }
        let started
        try {
          started = await startCrewWithFallback(run, { label, persona, task, allow, signal: ac.signal })
        } catch (e) {
          // 我们的账是近似（别的调用方也在同一个池子里取名额）：真撞上宿主的上限就等一等再点一次
          if (!isActivationLimit(e)) throw e
          note(run, `${label}：宿主报名额上限（${errText(e)}），等名额后重试点卯`)
          if (!(await reserveCrew(run, label))) throw e
          started = await startCrewWithFallback(run, { label, persona, task, allow, signal: ac.signal })
        }
        sessionId = String(started.childId)
        messageId = started.messageId
        rec = {
          key, label, sessionId, turns: 1, alive: true, status: 'running',
          startedAt: now(), lastAt: now(), ms: 0,
        }
        run.crews.set(key, rec)
        childIds.add(sessionId)
        const adopted = adoptOrphans(sessionId)
        note(run, `${label}：点卯——长线子 agent ${sessionId}（本场留任，后续差事仍归它承办${adopted ? `；认领了 ${adopted} 条先到的事件` : ''}）`)
      }
      rec.status = 'running'
      rec.lastAt = now()
      emit(run)
      const onInterrupt = () => { try { sub.interrupt(sessionId, { kind: 'ancestor', agent: run.parent }) } catch { /* 已结束 */ } }
      timer = setTimeout(onInterrupt, t)
      try { timer.unref?.() } catch { /* ignore */ }
      const t0 = now()
      const out = await waitTurn(sessionId, messageId, baseline, { signal: ac.signal, timeoutMs: t, onInterrupt })
      rec.status = 'idle'
      rec.lastAt = now()
      rec.ms = (rec.ms || 0) + Math.max(0, now() - t0)
      // 内侍监：这一轮刚办完，会话多半还在（长线子 agent 空闲后会被释放、从 store 里消失），
      // 于是**当场**采一次实测用量并记在台账上；采不到就留着上一轮的值，不编数。
      try {
        const usage = sampleTokens(sessionId)
        if (usage) {
          rec.usage = usage
          rec.usageAt = now()
          accrueTokens(run, { label, sessionId, usage, key })
        } else {
          rec.usageMiss = (rec.usageMiss || 0) + 1
        }
      } catch { /* 计度失败不影响朝议 */ }
      return { sessionId, text: out.text, stopReason: out.stopReason, turns: rec.turns, reused: Boolean(existing), ms: now() - t0 }
    } finally {
      if (timer) clearTimeout(timer)
      run.aborts.delete(ac)
      try { run.stallReg.delete(stallId) } catch { /* ignore */ }
    }
  }

  /**
   * 退班（散场）：长线 agent 一律释放。
   * 只把台账标成「已退班」是不够的——agent 还占着会话与上下文，所以真调
   * drainContinuableChildren 释放；宿主不提供该能力时如实留痕，不假装退干净了。
   * 三态（GB-03）：成功才清 alive/还名额；失败记 releaseFailed 并**保留句柄与名额**（可重试），报 0。
   */
  function releaseCrews(run, why) {
    // 注意：台账是 Map，`[...map]` 拿到的是 [key, value] 对——必须走 values()
    //（实测踩到：写成 [...run.crews] 时整个退班流程静默空转，agent 一个都没释放）
    const recs = run && run.crews ? [...run.crews.values()] : []
    // 已在途的释放（另一批 releaseCrewKeys 正在跑）：不重复调边界，但也不能把它顶替掉——
    // 否则散场会漏掉其它还没释放的人。故：在途的并入结果，其余照旧发起。
    const inFlight = recs.filter((c) => c.releaseState === 'releasing' && c.releasePromise)
    const sumOf = (ns) => ns.reduce((a, b) => a + (b || 0), 0)
    const targets = recs.filter((c) => c.sessionId && c.releaseState !== 'released' && !(c.releaseState === 'releasing' && c.releasePromise))
    const ids = targets.map((c) => c.sessionId)
    if (!ids.length) return inFlight.length ? Promise.all(inFlight.map((c) => c.releasePromise)).then(sumOf) : Promise.resolve(0)
    const sub = resolveSubagents()
    const parent = liveParent(run)
    if (!sub || typeof sub.drainContinuableChildren !== 'function' || !parent) {
      const whyNot = !parent ? '缺少调用方 Agent' : '宿主未提供 drainContinuableChildren'
      for (const c of targets) { c.releaseState = 'releaseFailed'; c.releaseError = whyNot }
      note(run, `退班：长线 agent ${ids.length} 名未能释放（${whyNot}，未做会话释放）——句柄与名额保留，可重试`)
      return Promise.resolve(0)
    }
    pushProgress(run, { kind: 'disband', text: `${why || '退朝'}：${ids.length} 名长线 agent 退班（释放会话）` })
    note(run, `退班：${ids.length} 名长线 agent 释放会话（${why || '退朝'}）`)
    for (const c of targets) { c.releaseState = 'releasing'; c.releaseError = '' }
    const p = Promise.resolve()
      .then(() => sub.drainContinuableChildren(parent, ids))
      .then(() => {
        const at = now()
        for (const c of targets) {
          c.alive = false
          c.status = 'released'
          c.releasedAt = at
          c.releaseState = 'released'
          c.releaseError = ''
          c.releasePromise = null
        }
        return ids.length
      })
      .catch((e) => {
        for (const c of targets) { c.releaseState = 'releaseFailed'; c.releaseError = errText(e); c.releasePromise = null }
        note(run, `退班未净（${errText(e)}）：${ids.length} 名长线 agent 的会话释放失败——句柄与名额保留，可重试`)
        return 0
      })
    for (const c of targets) c.releasePromise = p
    return inFlight.length ? Promise.all([p, ...inFlight.map((c) => c.releasePromise)]).then(sumOf) : p
  }

  /* ── 子 agent 调度：一次 spawn，失败降级重试 ── */
  async function startAgent(run, { label, persona, task, allow, timeoutMs, onAc, key }) {
    const sub = resolveSubagents()
    if (!sub || typeof sub.start !== 'function') throw new Error('subagents 服务不可用（或未提供一次性 start 原语）：无法拉起朝议（宿主需装 @deepseek-ai/dsh-subagent 及其 spawn provider）')
    if (!run.parent) throw new Error('缺少调用方 Agent（exec.agent 为空）：无法拉起朝议')

    const ac = new AbortController()
    run.aborts.add(ac)
    // 按「这一次尝试」登记到停滞表：停滞时只掐真正卡住的那次，并行的其它阶段不受影响（D6 修正）
    const stallId = `${label}#${(stallSeq++).toString(36)}`
    if (!run.stallReg) run.stallReg = new Map()
    run.stallReg.set(stallId, { at: now(), label, abort: () => { try { ac.abort(new Error('停滞重试')) } catch { /* 已结束 */ } } })
    // 停滞重试要能只中止「当前这一次尝试」，所以把 abort 句柄交给调用方（stage）
    try { onAc?.(ac, stallId) } catch { /* ignore */ }
    const t = timeoutMs || cfg.stageTimeoutMs
    const timer = setTimeout(() => ac.abort(new Error(`单阶段超时（${t}ms）`)), t)
    const signal = run.signal ? AbortSignal.any([run.signal, ac.signal]) : ac.signal

    const base = {
      label,
      prompt: [{ type: 'text', text: task }],
      parent: run.parent,
      signal,
      persona,
    }
    if (cfg.model || cfg.provider) {
      base.agentOptions = {}
      if (cfg.model) base.agentOptions.model = cfg.model
      if (cfg.provider && cfg.provider !== 'spawn') base.agentOptions.provider = cfg.provider
      if (!Object.keys(base.agentOptions).length) delete base.agentOptions
    }

    // 降级阶梯（v0.12.0）：完整（白名单+深度）→ 去深度（保留白名单）→ **默认止步**。
    // 无过滤的第三档只在 cfg.unsandboxedFallback=true 时保留：toolFilter 是工具面唯一护栏，
    // 放一个没有白名单的子 agent 出去等于把「制度」降级成「提示词」，故默认判失败交人裁决。
    // v0.13：现代宿主 spec 无 toolFilter，白名单改在 agent/created 里按 childId 落实
    //   （见 expectToolAllow / applyToolAllow）。故这里先定 childId 再点卯。
    const attempts = [
      { ...base, toolFilter: { allow }, maxDepth: cfg.ministerMaxDepth },
      { ...base, toolFilter: { allow } },
      ...(cfg.unsandboxedFallback === true ? [{ ...base }] : []),
    ]
    const degradeNote = [
      null,
      `${label}：provider 不接受 maxDepth 限制，已去掉（保留工具白名单）`,
      `${label}：provider 不接受工具白名单，已降级为不限制（该子 agent 可越权调用 court_* 工具，由 sessionId 护栏拦截）`,
    ]
    let handle = null
    let lastErr = null
    for (let i = 0; i < attempts.length; i++) {
      // 每次尝试一个新 id：白名单要按 id 认领，失败的那次不能把登记留给下一个人
      const reservedId = (() => { try { return randomUUID() } catch { return undefined } })()
      if (reservedId && attempts[i].toolFilter) expectToolAllow(reservedId, allow, label)
      const attempt = reservedId ? { ...attempts[i], childId: reservedId } : attempts[i]
      try {
        handle = await sub.start(cfg.provider, attempt)
        if (i > 0) note(run, degradeNote[i])
        break
      } catch (e) {
        if (reservedId) pendingAllow.delete(reservedId)
        lastErr = e
        // 经下方既有失败清理后原样抛出，不能进入下一档（含显式无过滤 opt-in）。
        // 例外同长线路径：显式无限制模式下该码不应再出现，出现则按普通降级处理。
        if (e?.code === 'COURT_TOOL_FILTER_UNSUPPORTED' && cfg.unrestrictedSpawn !== true) break
        if (i < attempts.length - 1) note(run, `${label}：拉起失败（${errText(e)}），降级重试`)
      }
    }
    if (!handle) {
      clearTimeout(timer)
      run.aborts.delete(ac)
      throw lastErr || new Error('子 agent 拉起失败')
    }

    const sid = String(handle.id)
    childIds.add(sid)
    return {
      sessionId: sid,
      async finish() {
        let out = null
        let failure = null
        try {
          const result = await handle.result
          out = { text: blocksToText(result.output), stopReason: result.stopReason, diagnostic: result.diagnostic }
        } catch (e) {
          failure = e
        } finally {
          // 内侍监：在 dispose 之前采这一次的实测用量（会话一散就取不到投影了）；
          // 失败/被掐的那一次也要记——它同样花了 token。key 一并记（各部红线按它归集）。
          try { accrueTokens(run, { label, sessionId: sid, usage: sampleTokens(sid), key }) } catch { /* 计度失败不影响朝议 */ }
          clearTimeout(timer)
          run.aborts.delete(ac)
          try { run.stallReg.delete(stallId) } catch { /* ignore */ }
          try { await handle.dispose() } catch { /* dispose 失败不致命 */ }
        }
        if (failure) throw failure
        return out
      },
    }
  }

  /**
   * 格式补问（v0.12.0）：同一个阶段的 persona/allow 照旧，只让一位一次性 agent 把
   * 上一轮回报的缺失字段补上。补问失败/超时/仍不合格都不抛出——如实记账交阶段分级裁量。
   */
  async function repairResult(run, { label, persona, allow, timeoutMs, kind, prevText, missing }) {
    const cap = Number(cfg.schemaRepairTimeoutMs) > 0 ? Number(cfg.schemaRepairTimeoutMs) : 120000
    const t = Math.max(1000, Math.min(Number(timeoutMs) || cap, cap))
    try {
      const agent = await startAgent(run, {
        label: `${label}·补格式`,
        persona,
        task: repairTask({ kind, prevText, missing }),
        allow,
        timeoutMs: t,
        key: '',
      })
      const res = await agent.finish()
      return { text: res.text, json: parseJson(res.text) }
    } catch (e) {
      note(run, `${label}：格式补问失败——${errText(e).slice(0, 160)}`)
      return null
    }
  }

  /* ── 代际（GB-04）：停止/续办的隔离线 ──────────────────────────────────
     一场朝议的每次 runCourt 算「一代」：run.generation 递增，run.gen 指向本代。
     叫停/散朝把本代置 cancelled（迟到回报一律不采纳）；续办只在旧代静止后另开一代。
     所有 await 之后一律先问 generationAlive 再写回——旧代的迟到回报不得改新代的
     台账（entry）、orders、endedAt 与终态。
     口径分界：**叫停/散朝**（人下的令）= 迟到回报不采纳；
     **告匮而止**（内侍监记账到限额）= 已产出的回报照旧保留（旧口径「已产出的部分一律保留」），
     故 budgetStop 不置 cancelled——它只挡住「再派新差事」（见 stage 入口的状态检查）。 */
  function generationAlive(run, gen) {
    return Boolean(run && gen && run.gen === gen && !gen.cancelled)
  }
  /** 取消本代：在途阶段在 await 之后立即停手（迟到回报不写回）。 */
  function cancelGeneration(run) {
    if (run && run.gen) run.gen.cancelled = true
  }

  /**
   * 单阶段：拉起 → 等结果 → 解析 JSON → 落记录（停滞可触发的重试在此循环里）。
   * 两种口径（v0.8.0）：
   *   · 长线（默认）：给了 crewKey ⇒ 递给这个节点**常任的**那个 agent（首次点卯/后续递话），
   *     阶段之间不 dispose —— 尚书下发四司与覆核四司是同一个人，面板问对也问的是当事人。
   *   · 一次性（longLine:false 或没给 crewKey）：每次 spawn 一个新 agent，交差即 dispose。
   */
  async function stage(run, { role, label, persona, task, allow, phase, timeoutMs, record, crewKey }) {
    const gen = run.gen
    const cancelledError = () => {
      const e = new Error(`${label}：朝议已叫停/已换代，迟到回报不予采纳`)
      e.courtCancelled = true
      return e
    }
    if (run.status === 'dismissed') throw new Error('朝议已散朝')
    if (run.status === 'stopped') throw new Error('朝议已叫停')
    if (run.scene === 'disbanded') throw new Error('朝议已散场')
    if (!comptrollerAllow(run, label)) {
      // 内侍监告匮：依「量入为出、超则止」停派新差事。**不是**中止朝议——按可续办的叫停收场，
      // 加限后 court_control resume 接着办（见 runCourt 的 catch）。
      const err = new Error(`内侍监告匮：累计 ${fmtTokens(run.tokens.total)} tokens 已达限额 ${fmtTokens(run.tokens.budget)}，${label} 未派（已产出的部分保留，加限后可续办）`)
      err.courtBudgetStop = true
      throw err
    }
    if (phase) setPhase(run, phase)
    const entry = record || {}
    entry.role = role
    entry.label = label
    // 各部红线（v0.9.0）：记账按 crewKey 归集到部上（一次性口径也要有这个键）
    entry.crewKey = crewKey || ''
    entry.status = 'running'
    entry.startedAt = now()
    entry.endedAt = null
    entry.text = ''
    entry.json = null
    entry.error = null
    entry.brief = ''
    if (!record) run.agents.push(entry)
    pushProgress(run, { kind: 'start', agent: role, label, text: `领差：${label}` })
    emit(run)

    const maxAttempts = 1 + Math.max(0, Math.floor(cfg.maxStallRetry || 0))
    const wantLong = Boolean(crewKey) && cfg.longLine !== false && resolveLongLine(run)
    let done = false
    for (let attempt = 1; attempt <= maxAttempts && !done; attempt++) {
      let stalled = false
      /* 名额制（v0.10.0 自动限流）：已有在朝的人 ⇒ 递话不占新名额，照旧走长线；
         要点新卯才先领名额，领不到就本阶段改一次性 agent —— 是降级，不是把这一阶段判失败。 */
      let longLine = wantLong
      if (longLine && attempt === 1) {
        const rec0 = crewOf(run, crewKey)
        const hasLive = Boolean(rec0 && rec0.alive && rec0.sessionId)
        if (!hasLive && !(await reserveCrew(run, label))) {
          const info = crewBudget()
          longLine = false
          entry.crewFallback = true
          note(run, `名额限流：${label} 改由一次性 agent 承办（在朝 ${info.resident} 名／上限 ${info.limit}，为场外预留 ${info.reserve}）`)
          pushProgress(run, { kind: 'alert', text: `名额限流：${label} 改用一次性 agent（在朝 ${info.resident}/${info.limit}）` })
        }
      }
      const tAttempt = now()
      try {
        let res
        if (longLine) {
          /* 长线：递给这个节点的常任 agent（第 2 次尝试起另点新卯——卡住过的上下文已不可信） */
          res = await crewTurn(run, {
            key: crewKey, label, persona, task, allow, timeoutMs,
            fresh: attempt > 1,
            canRetry: attempt < maxAttempts, attempt,
            onStall: () => { stalled = true },
          })
          if (stalled || res.stopReason === 'aborted') {
            const e = new Error(`长线 agent（${label}）这一轮被中止（停滞/超时）`)
            e.courtStalled = true
            throw e
          }
          entry.crewTurns = res.turns
          entry.crewReused = Boolean(res.reused)
        } else {
          const agent = await startAgent(run, {
            label, persona, task, allow, timeoutMs, key: crewKey,
            // 停滞时调度器只掐「这一次尝试」（按 stallId 定位），置本地 stalled 标记 → 本循环重开
            onAc: (ac, stallId) => {
              const rec = run.stallReg && run.stallReg.get(stallId)
              if (rec) {
                // canRetry 决定调度器该「重试」还是「升级 → 回滚」：预算用完的尝试不再重开
                rec.canRetry = attempt < maxAttempts
                rec.attempt = attempt
                rec.onAbort = () => { stalled = true }
              }
            },
          })
          entry.sessionId = agent.sessionId
          entry.attempts = attempt
          emit(run)
          res = await agent.finish()
        }
        // 代际核验（GB-04）：await 回来时若本场已叫停/已换代，迟到回报一律不写回台账
        if (!generationAlive(run, gen)) throw cancelledError()
        entry.sessionId = res.sessionId || entry.sessionId
        entry.attempts = attempt
        emit(run)
        if (stalled && attempt < maxAttempts && run.status === 'running') {
          note(run, `${label}：停滞无回应，重开该阶段（第 ${attempt + 1} 次尝试）`)
          pushProgress(run, { kind: 'retry', agent: role, label, text: `停滞重开（第 ${attempt + 1} 次尝试）` })
          continue
        }
        entry.text = res.text
        entry.stopReason = res.stopReason
        entry.json = parseJson(res.text)
        /* 回报契约（v0.12.0）：parseJson 成功 ≠ 契约成立。缺字段时补问一次格式（只补字段、不改结论）；
           仍不合格就保留原回报并记账，由阶段分级（critical / best-effort）裁量，不在这里抛。 */
        const contractKind = resultKindOf(role, label)
        if (contractKind && cfg.schemaRepair !== false) {
          if (!run.schema) run.schema = { checked: 0, failed: 0, repaired: 0, repairedFailed: 0 }
          run.schema.checked += 1
          const v1 = checkResult(contractKind, entry.json)
          if (!v1.ok) {
            run.schema.failed += 1
            note(run, `${label}：回报缺契约字段（${v1.missing.join('、')}），补问一次格式`)
            const fixed = await repairResult(run, {
              label, persona, allow, timeoutMs, kind: contractKind,
              prevText: entry.text, missing: v1.missing,
            })
            // 代际核验（GB-04，终审补漏）：补问也是一次 await——叫停/散朝落在补问在途时，
            // 迟到的补问结果不得再往下写（否则 entry.status 会被改回 done、正文被写入，
            // 与 finalizeRunning 留下的取消记录自相矛盾，并随 archiveProjection 落盘）。
            if (!generationAlive(run, gen)) throw cancelledError()
            const v2 = fixed ? checkResult(contractKind, fixed.json) : null
            if (fixed && v2 && v2.ok) {
              entry.text = fixed.text
              entry.json = fixed.json
              entry.schemaRepaired = true
              run.schema.repaired += 1
              note(run, `${label}：格式补问成功（结论未改，仅补齐字段）`)
            } else {
              run.schema.repairedFailed += 1
              note(run, `${label}：格式补问仍不合格，保留原回报（交阶段分级裁量）`)
            }
          }
        }
        entry.brief = entry.json
          ? String(entry.json['理由'] || entry.json['题本'] || entry.json['本部小结'] || entry.json['总评'] || entry.json['部'] || '').slice(0, 160)
          : entry.text.replace(/\s+/g, ' ').slice(0, 160)
        entry.status = res.stopReason === 'completed' ? 'done' : 'warn'
        if (res.stopReason !== 'completed') entry.error = `stopReason=${res.stopReason}`
        // 用毕即退班（v0.10.0）：这一轮之后不再需要它的节点当场还名额
        //（太子分拣毕、某司承差毕、某部覆核毕）——否则名额只进不出，二十四司必撞上限。
        if (longLine && retireAfter(crewKey, phase)) await releaseCrewKeys(run, [crewKey], `${label}办毕`)
        done = true
      } catch (e) {
        // 已叫停/已换代的迟到回报：不再写回台账（取消记录保留），直接把本阶段结束掉（GB-04）
        if (e && e.courtCancelled) throw e
        /* 代际核验（GB-04，终审补漏）：provider 按 abort 拒绝（真实 provider 会这样）时，
           异常不是 courtCancelled，但本代其实已被叫停/换代——此时若照旧写 entry.status='error'
           与 entry.error，就会把 finalizeRunning 留下的「叫停：未及回报即中止」覆盖掉。 */
        if (!generationAlive(run, gen)) throw cancelledError()
        if (stalled && attempt < maxAttempts && run.status === 'running') {
          note(run, `${label}：停滞无回应，重开该阶段（第 ${attempt + 1} 次尝试）`)
          pushProgress(run, { kind: 'retry', agent: role, label, text: `停滞重开（第 ${attempt + 1} 次尝试）` })
          continue
        }
        entry.status = 'error'
        entry.error = errText(e)
        entry.brief = entry.error.slice(0, 160)
        // 注记里也留一条：阶段失手的原因要能被查到（面板进度有，但都省注记是最先被看的地方）
        note(run, `${label}：失手——${entry.error.slice(0, 200)}`)
        done = true
      }
    }
    /* 代际核验（GB-04，终审补漏）：循环结束后的写回同样先问代际。
       只拦「没办成」的收尾（status 仍是 error）：那说明本代已死，endedAt/活动流/存档都不该再写，
       否则会盖掉取消时刻。已 done/warn 的条目是**真办完了**（叫停落在退班等待里也属此类），
       照旧收尾——在这里抛会把台账留成「done 但没有 endedAt」的半截记录。 */
    if (!generationAlive(run, gen) && entry.status !== 'done' && entry.status !== 'warn') throw cancelledError()
    entry.endedAt = now()
    entry.ms = entry.endedAt - entry.startedAt
    pushProgress(run, {
      kind: entry.status === 'done' ? 'done' : entry.status === 'error' ? 'error' : 'warn',
      agent: role, label, ms: entry.ms,
      text: `${label}：${entry.status === 'done' ? '回报' : entry.status === 'error' ? '失手' : '带疑'}——${entry.brief || entry.error || ''}`.slice(0, 200),
    })
    archiveSoon(run)
    emit(run)
    return entry
  }

  /* ── 并发闸门：二十四司最多可同时到 24 个承差 agent，必须限流 ── */
  function semaphore(n) {
    let active = 0
    const waiters = []
    const pump = () => {
      if (active >= n || !waiters.length) return
      active += 1
      const { fn, res, rej } = waiters.shift()
      Promise.resolve()
        .then(fn)
        .then((v) => { active -= 1; pump(); res(v) }, (e) => { active -= 1; pump(); rej(e) })
    }
    return (fn) => new Promise((res, rej) => { waiters.push({ fn, res, rej }); pump() })
  }

  /** 二十四司回报（供御史台／都省覆核用）：逐司原文，单司截断、总量设上限（prompt 不能无限涨）。 */
  function siReportsFor(run, dept, perPart = 1200, budget = { left: 24000 }) {
    const rec = run.si && run.si[dept]
    if (!rec || !rec.bureaus?.length) return ''
    const out = []
    for (const b of rec.bureaus) {
      if (budget.left <= 0) { out.push('……（二十四司回报总量已达上限，其余略）'); break }
      const raw = String(b.text || b.error || '（无回报）')
      const t = raw.length > perPart ? `${raw.slice(0, perPart)}……（截断至 ${perPart} 字）` : raw
      budget.left -= t.length
      out.push(`◇ ${dept}${b.name}（${b.head} · ${b.status} · ${(b.ms / 1000).toFixed(1)}s）\n${t}`)
    }
    return out.join('\n\n')
  }

  /**
   * 一部的完整办案（v0.2.0）：**尚书下发差事给本部四司 → 四司并行承差 → 尚书覆核四司回报**。
   * 下发文书解析不出可用派工时降级为「本部自理」（旧的部级单 agent 口径）——不空转、不假成功。
   * 最终仍写回同一个 entry：run.ministers 的形状不变（御史台/都省/奏疏都按部级回报走）。
   */
  async function deptWithSi(run, { m, entry, orders, round, phase, gate }) {
    const rec = { plan: [], unposted: [], bureaus: [], dispatch: null, selfHandled: [], fallback: false }
    run.si[m.name] = rec
    const t0 = now()
    const si4 = siList(m.name)

    const dispatch = await stage(run, {
      role: '六部',
      label: `${m.name}尚书·下发二十四司`,
      persona: ministerPersona(m),
      task: siDispatchTask({ m, edict: run.edict, orders, round }),
      allow: m.tools,
      phase: `${m.name}下发二十四司`,
      crewKey: m.name,   // 本部尚书：下发与覆核是同一个它
    })
    rec.dispatch = dispatch
    rec.plan = normalizeSiPlan(dispatch.json, m.name).slice(0, Math.max(0, cfg.siMaxPerDept))
    // 未派之司（v0.7.0）：尚书须逐司交代——派了的进 plan，没派的进 unposted（各给一句理由）
    rec.unposted = normalizeSiUnposted(dispatch.json, m.name)
      .filter((u) => !rec.plan.some((p) => p.si === u.si))
    const selfRaw = dispatch.json?.['自理']
    rec.selfHandled = Array.isArray(selfRaw)
      ? selfRaw.filter((x) => x && typeof x === 'object').map((x) => ({
        orders: Array.isArray(x['敕令']) ? x['敕令'].map(String) : [String(x['敕令'] ?? '')].filter(Boolean),
        reason: String(x['理由'] ?? '').trim(),
      }))
      : []

    if (!rec.plan.length) {
      // 降级：派工文书不可用 ⇒ 本部自理（老的部级单 agent），并留痕
      rec.fallback = true
      note(run, `${m.name}：下发二十四司未产出可用派工文书${dispatch.error ? `（${dispatch.error}）` : ''}，改由本部自理`)
      await stage(run, {
        role: '六部', label: `${m.name}尚书`, persona: ministerPersona(m),
        task: ministerTask({ m, edict: run.edict, orders, round }),
        allow: m.tools, phase, record: entry, crewKey: m.name,
      })
      entry.startedAt = t0
      entry.ms = now() - t0
      return
    }
    note(run, `${m.name}下发二十四司：${rec.plan.length} 司承差（${rec.plan.map((p) => `${p.si}·${p.post || '差遣未标'}`).join('、')}）`)
    if (rec.unposted.length) {
      note(run, `${m.name}未派之司（尚书交代）：${rec.unposted.map((u) => `${u.si}${u.reason ? `（${u.reason}）` : ''}`).join('、')}`)
    } else if (rec.plan.length < si4.length) {
      note(run, `${m.name}未派之司未逐司交代（本部四司中 ${si4.length - rec.plan.length} 司没领差事又没写理由）`)
    }
    emit(run)

    await Promise.all(rec.plan.map((p) => gate(async () => {
      const si = { name: p.si, head: p.head, rank: p.rank, duty: p.duty, post: p.post, output: p.output }
      const b = {
        name: p.si, head: p.head, rank: p.rank, duty: p.duty, dept: m.name,
        post: p.post || '', output: p.output || '',
        role: '二十四司', status: 'running', startedAt: now(), endedAt: null,
        text: '', json: null, error: null, brief: '', sessionId: null, ms: 0,
        orders: p.orders || [], task: p.task,
      }
      rec.bureaus.push(b)
      emit(run)
      const one = await stage(run, {
        role: '二十四司',
        label: `${m.name}·${p.si}${p.head ? '' : ''}`,
        persona: siPersona({ m, si }),
        task: siBureauTask({ m, si, edict: run.edict, jobs: [p] }),
        allow: m.tools,
        phase: `二十四司承差（${m.name}${p.si}）`,
        timeoutMs: cfg.siTimeoutMs,
        record: b,
        // 一司一吏常任：面板司牌上的「问」问的就是这位承办官本人
        crewKey: `si:${m.name}:${p.si}`,
      })
      b.conclusion = siConclusion(one.json)
    })))

    const siReports = rec.bureaus
      .map((b) => `◆ ${b.name}（${b.head} · ${b.status} · ${(b.ms / 1000).toFixed(1)}s）\n${b.text || b.error || '（无回报）'}`)
      .join('\n\n')
    await stage(run, {
      role: '六部', label: `${m.name}尚书·覆核四司`, persona: ministerPersona(m),
      task: siReviewTask({ m, edict: run.edict, plan: rec.plan, reports: siReports, unposted: rec.unposted }),
      allow: m.tools, phase: `${m.name}覆核四司`, record: entry, crewKey: m.name,
    })
    // 部级用时 = 下发 + 四司 + 覆核三段之和（stage 只记了自己那一段）
    entry.startedAt = t0
    entry.ms = now() - t0
  }

  /* ── 朝议主流程：分三段，续办（resume）时按已有产出跳过已完成的那几段 ── */

  /** 太子分拣。返回 true=确系旨意（可继续拟敕），false=闲谈（本场朝议就此止住）。 */
  async function phaseTriage(run) {
    if (run.taiziOn === false || run.triage) return true
    setState(run, 'Taizi', '接旨分拣')
    const t = await stage(run, {
      role: '太子', label: '太子·分拣', persona: PERSONA.taizi,
      task: taiziTask({ edict: run.edict, context: run.context, workspace: run.workspace }),
      allow: CENTRAL_TOOLS, phase: '太子分拣', crewKey: 'taizi',
    })
    // critical 阶段（v0.12.0）：分拣失手就没有后续可谈——当场判失败，不带着 null 分拣继续跑。
    if (!t.json && t.status === 'error') {
      throw new Error(`太子分拣失手（${t.error || '未交出可解析回报'}）——critical 阶段失败，朝议中止`)
    }
    run.triageText = t.text
    run.triage = normalizeTriage(t.json)
    run.triageMs = t.ms
    run.title = run.triage.title || edictTitle(run.edict)
    pushProgress(run, {
      kind: 'triage', agent: '太子', label: '太子·分拣',
      text: `分拣：${run.triage.kind === 'chat' ? '闲谈，不必开朝' : '旨意'}${run.title ? `·${run.title}` : ''}（${run.triage.reason || '无理由'}）`,
    })
    if (run.triage.kind === 'chat') {
      run.status = 'declined'
      run.reply = run.triage.reply || '（太子判为闲谈，却没给出该回的话——请直接答话，或改用 context 说明这是要办的差事）'
      run.memorialText = composeDecline(run)
      setState(run, 'Cancelled', '闲谈而已，不必开朝')
      note(run, '太子分拣：闲谈，未开朝（省下一整场朝议）')
      return false
    }
    note(run, `太子分拣：旨意「${run.title}」（紧急度 ${run.triage.urgency}${run.triage.acceptance.length ? `，验收口径 ${run.triage.acceptance.length} 条` : ''}）`)
    return true
  }

  /** ① 太子 → 中书拟敕 → 门下审覆（封驳可退回重拟）⇒ run.orders */
  async function phaseDecree(run) {
    const picked = run.picked
    const go = await phaseTriage(run)
    if (!go) return false
    if (run.status !== 'running') throw new Error('朝议已叫停')

    const edictFor = run.triage?.edict || run.edict
    const acc = run.triage?.acceptance || []
    const contextFor = [
      run.context,
      acc.length ? `【太子提炼的验收口径】\n${acc.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
      run.triage?.urgency && run.triage.urgency !== 'normal' ? `【紧急度】${run.triage.urgency}` : '',
    ].filter(Boolean).join('\n\n')

    /* 中书省拟敕（廷议时并行多稿） */
    setState(run, 'Zhongshu', '拟敕')
    const draftN = Math.max(1, Math.min(3, run.draftCount))
    const drafts = await Promise.all(
      Array.from({ length: draftN }, (_, i) =>
        stage(run, {
          role: '中书省',
          label: draftN > 1 ? `中书舍人·廷议第${i + 1}稿` : '中书舍人',
          persona: PERSONA.zhongshu,
          task: edictTask({
            edict: edictFor, context: contextFor, workspace: run.workspace,
            ministries: picked, draftIndex: i + 1, draftTotal: draftN,
          }),
          allow: CENTRAL_TOOLS,
          phase: '中书拟敕',
          // 廷议多稿各自一位舍人（第 2/3 稿挂 zhongshu#2/#3）；首稿就是面板「中书省」那一位，
          // 重拟时也回到它（见下）——问对问得着人，才不会退回白纸分支
          crewKey: i === 0 ? 'zhongshu' : `zhongshu#${i + 1}`,
        }).then((e) => ({ entry: e, index: i + 1 })),
      ),
    )
    run.drafts = drafts.map(({ entry, index }) => ({
      index, ms: entry.ms, brief: entry.brief, text: entry.text, json: entry.json,
    }))
    const usable = run.drafts.filter((d) => d.json && Array.isArray(d.json['敕令'] ?? d.json['orders']))
    if (!usable.length) throw new Error('中书省未能产出可用敕草（JSON 解析失败），朝议中止')
    // 廷议时以条数最多的一稿为底，其余稿的敕令并入（去重由门下省裁量）
    let draft = usable.reduce((a, b) => ((b.json['敕令']?.length ?? 0) > (a.json['敕令']?.length ?? 0) ? b : a))
    if (usable.length > 1) {
      const merged = [...(draft.json['敕令'] ?? [])]
      for (const other of usable) {
        if (other === draft) continue
        for (const o of other.json['敕令'] ?? []) {
          if (!merged.some((x) => String(x['任务'] ?? x['task']) === String(o['任务'] ?? o['task']))) merged.push(o)
        }
      }
      draft = { ...draft, json: { ...draft.json, 敕令: merged } }
    }
    run.drafts.push({ index: 0, ms: 0, brief: `并稿：${draft.json['敕令']?.length ?? 0} 条敕令`, text: JSON.stringify(draft.json, null, 2), json: draft.json, merged: true })

    /* 门下省审覆（封驳则退回重拟） */
    let accepted = false
    let round = 0
    const maxRounds = Math.max(1, run.reviewRounds)
    setState(run, 'Menxia', '提交审覆')
    while (!accepted && round < maxRounds) {
      round++
      const rev = await stage(run, {
        role: '门下省',
        label: `给事中·第${round}稿审覆`,
        persona: PERSONA.menxia,
        task: reviewTask({ edict: edictFor, draft: JSON.stringify(draft.json, null, 2), round, maxRounds }),
        allow: CENTRAL_TOOLS,
        phase: `门下审覆·第${round}稿`,
        // 门下省常任一位给事中：第 2 轮审的还是它自己上一轮驳过的那稿（记得自己驳在哪）
        crewKey: 'menxia',
      })
      const j = rev.json || {}
      const accept = j['准奏'] === true || j['accept'] === true
      run.reviews.push({
        round, accept, ms: rev.ms,
        // 机读「这一轮到底有没有裁定」：缺字段 ≠ 封驳（v0.12.0 阶段分级据此区分 failed 与 rejected）
        jsonOk: Boolean(rev.json && (Object.prototype.hasOwnProperty.call(rev.json, '准奏') || Object.prototype.hasOwnProperty.call(rev.json, 'accept'))),
        reason: String(j['理由'] ?? j['reason'] ?? rev.brief ?? '').slice(0, 300),
        opinions: (j['涂归意见'] ?? j['意见'] ?? []).map(String),
        concur: (j['附议'] ?? []).map(String),
      })
      if (accept) { accepted = true; break }
      if (round >= maxRounds) {
        note(run, `门下省第 ${maxRounds} 次封驳，按「封驳不过则止」处理：本朝议不施行`)
        run.status = 'rejected'
        break
      }
      // 退回中书省重拟（状态机允许 Menxia → Zhongshu）
      setState(run, 'Zhongshu', `第${round + 1}稿重拟`)
      const redo = await stage(run, {
        role: '中书省',
        label: `中书舍人·重拟第${round + 1}稿`,
        persona: PERSONA.zhongshu,
        task: `${edictTask({ edict: edictFor, context: contextFor, workspace: run.workspace, ministries: picked, draftIndex: 1, draftTotal: 1 })}

【门下省封驳意见（必须逐条落实或说明为何不采纳）】
${(run.reviews.at(-1).opinions || []).map((s, i) => `${i + 1}. ${s}`).join('\n') || '（门下省未给出具体意见）'}

【上一稿敕令】
${JSON.stringify(draft.json, null, 2)}`,
        allow: CENTRAL_TOOLS,
        phase: `中书重拟·第${round + 1}稿`,
        crewKey: 'zhongshu',   // 重拟回到首稿那位舍人：它自己写的稿、自己按涂归意见改
      })
      if (redo.json && Array.isArray(redo.json['敕令'] ?? redo.json['orders'])) {
        draft = { index: round + 1, ms: redo.ms, brief: redo.brief, text: redo.text, json: redo.json }
        run.drafts.push(draft)
      } else {
        note(run, '中书重拟未能产出可用敕令，沿用上一稿送审')
      }
      setState(run, 'Menxia', `第${round + 1}稿审覆`)
    }
    if (!accepted) {
      // 阶段分级（v0.12.0）：审覆全都给不出可解析裁定 = 审覆失手（failed）；
      // 只要有一轮真的回了「准奏:false」，才是制度意义上的「封驳不过则止」（rejected）。
      const anyJudged = run.reviews.some((r) => r.jsonOk)
      run.status = anyJudged ? 'rejected' : 'failed'
      run.error = anyJudged
        ? (run.error || '门下省封驳未过，敕令未施行')
        : (run.error || '门下省审覆未能给出可解析裁定（审覆失手），敕令未施行')
      return false
    }

    run.orders = normalizeOrders(draft.json)
    if (!run.orders.length) throw new Error('敕令归一化后为空（部名无法识别），朝议中止')
    run.orders = run.orders.filter((o) => picked.some((m) => m.name === o.ministry))
    run.acceptedRound = round
    note(run, `敕令准奏：${run.orders.length} 条，分派 ${new Set(run.orders.map((o) => o.ministry)).size} 部`)
    setState(run, 'Assigned', '准奏，敕令下行')
    return true
  }

  /** ② 尚书都省派工 → 六部并行（各部再下发二十四司） */
  async function phaseWork(run) {
    const round = run.acceptedRound || run.reviews.length || 1
    const byDept = new Map()
    for (const o of run.orders) {
      if (!byDept.has(o.ministry)) byDept.set(o.ministry, [])
      byDept.get(o.ministry).push(o)
    }
    // 续办：已经交出回报的部不再重办，只补没办完的
    const finished = (name) => {
      const e = run.ministers.find((m) => m.name === name)
      return Boolean(e && (e.status === 'done' || e.status === 'warn'))
    }
    const jobs = [...byDept.entries()]
      .map(([dept, orders]) => ({ dept, orders }))
      .filter((j) => !finished(j.dept))
    if (!jobs.length) {
      note(run, `六部皆已有回报（续办），跳过办案`)
      return
    }
    const limit = Math.max(1, Math.min(cfg.maxParallel, jobs.length || 1))
    const siOn = run.siOn !== false && cfg.si !== false
    const siPhase = siOn ? `六部并行（${jobs.length} 部）· 二十四司承差` : `六部并行（${jobs.length} 部）`
    const gate = semaphore(Math.max(1, cfg.siMaxParallel))
    setState(run, 'Doing', `${jobs.length} 部并行办案`)
    const running = []
    const queue = [...jobs]
    const workers = Array.from({ length: limit }, async () => {
      while (queue.length) {
        const job = queue.shift()
        // 内侍监勘合：超限即停派新差事（已经领了差的那几部照常办完，已产出的部分照常入奏）
        if (!comptrollerAllow(run, `${job.dept}尚书`)) { queue.length = 0; break }
        // 部级节制（v0.9.0）：该部分额已尽 ⇒ 只节这一部，其余各部照办（与全场告匮不是一回事）
        // 注意别把外层的 gate（semaphore）遮住——它还要传给 deptWithSi 管二十四司的并发。
        const holdRow = deptGate(run, job.dept)
        if (holdRow) {
          const entry = {
            name: job.dept, role: '六部', status: 'warn', startedAt: now(), endedAt: now(),
            text: '', json: null, brief: `内侍监节制：本部分额已尽（已用 ${fmtTokens(holdRow.used)}／分额 ${fmtTokens(holdRow.quota)}），未派新差事；其余各部照办`,
            error: null, orders: job.orders.map((o) => o.id), sessionId: null, ms: 0,
          }
          run.ministers.push(entry)
          note(run, `内侍监节制：${job.dept}分额已尽（已用 ${fmtTokens(holdRow.used)}／分额 ${fmtTokens(holdRow.quota)}），未派新差事（其余各部照办；加额后可续派）`)
          pushProgress(run, { kind: 'alert', text: `内侍监节制：${job.dept}未派（分额已尽）` })
          continue
        }
        const m = MINISTRIES.find((x) => x.name === job.dept)
        const entry = {
          name: job.dept, role: '六部', status: 'running', startedAt: now(), endedAt: null,
          text: '', json: null, error: null, brief: '', orders: job.orders.map((o) => o.id), sessionId: null, ms: 0,
        }
        run.ministers.push(entry)
        // v0.2.0：先「六部下发任务」到本部四司（二十四官吏），四司并行，尚书覆核收敛。
        if (siOn) {
          await deptWithSi(run, { m, entry, orders: job.orders, round, phase: siPhase, gate })
        } else {
          await stage(run, {
            role: '六部',
            label: `${job.dept}尚书`,
            persona: ministerPersona(m),
            task: ministerTask({ m, edict: run.triage?.edict || run.edict, orders: job.orders, round }),
            allow: m.tools,
            phase: siPhase,
            record: entry,
            crewKey: job.dept,
          })
        }
      }
    })
    running.push(...workers)
    await Promise.allSettled(running)
    const okCount = run.ministers.filter((m) => m.status === 'done' || m.status === 'warn').length
    const siCount = Object.values(run.si).reduce((a, r) => a + (r.bureaus?.length || 0), 0)
    note(run, `六部办案结束：${okCount}/${run.ministers.length} 部有回报${siCount ? `；二十四司承差 ${siCount} 司` : ''}`)
  }

  /** ③ 台省并立（御史按劾 ∥ 都省覆核）→ 都省收官 → 御前奏对 */
  async function phaseWrap(run) {
    const edictFor = run.triage?.edict || run.edict
    setState(run, 'Review', '台省并立')
    // 二十四司回报随部级回报一并上呈：御史台要能核到「司」这一层，否则「六部下发任务」
    // 在稽察线上是空的（司说做了什么、部怎么收敛，都要能被查）。
    const siBudget = { left: 24000 }
    const reports = run.ministers
      .map((m) => {
        const siTxt = siReportsFor(run, m.name, 1200, siBudget)
        return `◆ ${m.name}（${m.status}，${m.ms}ms）\n${m.text || m.error || '（无回报）'}${siTxt ? `\n\n【${m.name}·二十四司回报】\n${siTxt}` : ''}`
      })
      .join('\n\n')
    const orderText = run.orders
      .map((o) => `· [${o.id}] ${o.ministry}：${o.task}｜交付物：${o.deliverable}｜验收：${o.acceptance}`)
      .join('\n')

    const tasks = []
    if (cfg.censor && !run.censor) {
      run.censor = { role: '御史台', status: 'running', startedAt: now(), endedAt: null, text: '', json: null, error: null, brief: '', sessionId: null, ms: 0 }
      tasks.push(
        stage(run, {
          role: '御史台', label: '侍御史', persona: PERSONA.censor,
          task: censorTask({ edict: edictFor, orders: orderText, reports }),
          allow: CENSORATE.tools, phase: '台省并立：御史按劾 ∥ 都省覆核', record: run.censor, crewKey: 'censor',
        }),
      )
    }
    if (!run.memorial) {
      run.memorial = { role: '尚书省', status: 'running', startedAt: now(), endedAt: null, text: '', json: null, error: null, brief: '', sessionId: null, ms: 0 }
      tasks.push(
        stage(run, {
          role: '尚书省', label: '尚书左仆射·都省覆核', persona: PERSONA.shangshu,
          task: memorialTask({
            edict: edictFor, reports,
            // 并立同办 ⇒ 初稿时看不到按劾原文；收官阶段会把原文交回重出终稿，
            // 故明令初稿不得写「请补呈御史台按劾」这类请求（实测第一版就闹过）。
            censor: cfg.censor
              ? '（御史台与本省并立同办，此刻你尚未看到其按劾原文。先据【六部回报】拟初稿；御史台按劾出来后会交回你重出终稿。初稿内不要写「御史台缺卷／请补呈按劾」一类请求。）'
              : '',
          }),
          allow: CENTRAL_TOOLS, phase: '台省并立：御史按劾 ∥ 都省覆核', record: run.memorial, crewKey: 'shangshu',
        }),
      )
    }
    await Promise.allSettled(tasks)

    /* 都省收官：御史台按劾原文并呈后，都省重出终稿（据实覆核，不得凭猜论断） */
    const censorText = run.censor && run.censor.text ? String(run.censor.text) : ''
    if (cfg.censor && censorText && !run.reconcile) {
      run.reconcile = { role: '尚书省', status: 'running', startedAt: now(), endedAt: null, text: '', json: null, error: null, brief: '', sessionId: null, ms: 0 }
      try {
        await stage(run, {
          role: '尚书省', label: '尚书左仆射·都省收官', persona: PERSONA.shangshu,
          task: reconcileTask({ edict: edictFor, censor: censorText, draft: run.memorial?.text || '' }),
          allow: CENTRAL_TOOLS, phase: '都省收官：并呈御史按劾',
          timeoutMs: cfg.reconcileTimeoutMs, record: run.reconcile, crewKey: 'shangshu',
        })
        if (run.reconcile.text) {
          run.memorialDraft = run.memorial
          run.memorial = run.reconcile
          note(run, '都省收官：已据御史台按劾原文重出终稿奏疏')
        } else {
          note(run, `都省收官未产出（${run.reconcile.error || '无内容'}），奏疏沿用初稿；御史台按劾原文仍随疏并呈`)
        }
      } catch (e) {
        note(run, `都省收官失败（${errText(e)}），奏疏沿用初稿；御史台按劾原文仍随疏并呈`)
      }
    }

    /* 御前奏对 */
    run.memorialText = composeMemorial(run)
    if (run.rescriptMode === 'human' && !run.rescript) {
      run.rescript = await askEmperor(run)
    }
  }

  /* ── 朝议主流程 ── */
  async function runCourt(run, opts = {}) {
    const t0 = now()
    // 代际（GB-04）：每开一代 +1；旧代被叫停/被续办换下后，它的迟到收尾不得写回 run 的终态字段。
    const gen = { n: (run.generation = (run.generation || 0) + 1), cancelled: false }
    run.gen = gen
    run.genEnded = false   // 本代是否已收尾干净（resume 据此判断「旧代是否静止」）
    const totalTimer = setTimeout(() => run.abortAll?.(new Error(`朝议总超时（${cfg.totalTimeoutMs}ms）`)), cfg.totalTimeoutMs)
    // 内侍监预算巡检（v0.7.0；v0.9.0 兼红线巡检）：勘合过去只在「派新差事」时做，并行场次在跑的差事
    // 没人管账，实测一路烧到限额的 8.7 倍。这里每周期采一次实测账，到限额即硬停（在跑的差事一并中止）；
    // 未到限额也要勘红线——「可用额度跌破红线便上奏」不能只在派工时才算得出来。
    // 定时器一律挂上（即使开局没设限额）：额度是**运行中可调**的，等调额时再挂就漏了巡检。
    const budgetTimer = setInterval(() => {
      if (run.status !== 'running') return
      const t = run.tokens
      if (!t) return
      if (!(t.budget > 0) && !(t.redlines instanceof Map ? t.redlines.size : Object.keys(t.redlines || {}).length)) return
      try { refreshTokens(run) } catch { /* 计度失败不影响巡检 */ }
      if (t.budget > 0 && t.total >= t.budget) { budgetStop(run, '预算巡检'); return }
      try { comptrollerRedlines(run, '预算巡检') } catch { /* 红线勘合失败不挡朝议 */ }
    }, Math.max(20, Number(cfg.budgetTickMs) || BUDGET_TICK_MS))
    try { budgetTimer?.unref?.() } catch { /* ignore */ }
    run.abortAll = (reason) => {
      for (const ac of run.aborts) { try { ac.abort(reason) } catch { /* 已结束 */ } }
    }
    try {
      run.picked = run.picked || (run.ministryFilter.length
        ? MINISTRIES.filter((m) => run.ministryFilter.includes(m.name))
        : MINISTRIES)
      if (!run.picked.length) throw new Error('可用之部为空：ministries 参数未能匹配任何一部')
      if (opts.resume) pushProgress(run, { kind: 'resume', text: `续办：自「${stateCn(run.state)}」继续（第 ${run.resumeCount || 1} 次续办）` })

      if (!run.orders.length) {
        setState(run, run.state === 'Pending' ? 'Pending' : run.state)
        const go = await phaseDecree(run)
        if (!go) return
      } else {
        note(run, `续办：已有 ${run.orders.length} 条准奏敕令，跳过太子/中书/门下`)
      }
      if (run.status !== 'running') return
      await phaseWork(run)
      if (run.status !== 'running') return
      await phaseWrap(run)
      run.status = 'done'
    } catch (e) {
      // 已被新代接管（GB-04）：旧代的迟到异常不再写回状态——新代自己会收尾
      if (run.gen !== gen) { log(`[${run.id}] 第 ${gen.n} 代迟到异常（已换代，不写回）：${errText(e)}`); return }
      const keep = ['dismissed', 'stopped', 'cancelled', 'declined', 'rejected']
      if (e && e.courtBudgetStop && run.status === 'running') {
        // 内侍监告匮（v0.6.0）：到限额即停派新差事——按「可续办的叫停」收场，不是中止：
        // 已产出的文书一律保留，加限后 resume 从停下的地方接着办；叫停不算散场（人还在场）。
        run.status = 'stopped'
        run.blockedFrom = run.state
        note(run, `内侍监告匮而止：达限额 ${fmtTokens(run.tokens.budget)} tokens，停派新差事；加限后续办（court_control { action: "resume", tokenBudget: N }）`)
        pushProgress(run, { kind: 'budget', text: `告匮而止：${fmtTokens(run.tokens.total)}／限 ${fmtTokens(run.tokens.budget)}` })
      } else if (!keep.includes(run.status)) { run.status = 'failed'; run.error = errText(e) }
      note(run, `朝议中止：${errText(e)}`)
    } finally {
      clearTimeout(totalTimer)
      if (budgetTimer) clearInterval(budgetTimer)
      // 已被新代接管：旧代只清自己的计时器，不动 run 的 endedAt/状态/散场/存档（GB-04）
      if (run.gen !== gen) { emit(run); return }
      run.endedAt = now()
      run.ms = run.endedAt - run.startedAt
      if (run.status === 'done') setState(run, 'Done', '退朝')
      else if (run.status === 'stopped') setState(run, 'Blocked', '叫停（可续办）')
      else if (run.status === 'dismissed') setState(run, 'Cancelled', '散朝')
      else if (run.status === 'declined') { /* 分拣时已置 Cancelled */ }
      else if (run.status === 'rejected') setState(run, 'Cancelled', '封驳不过，敕令未施行')
      else if (run.status === 'failed') setState(run, 'Cancelled', '中止')
      // 终局收尾（v0.7.0）：仍在跑的阶段/部/司一律标中止——否则面板会显示「四部都在承办中」而这一场早停了
      finalizeRunning(run, { stopped: '叫停', dismissed: '散朝', failed: '中止' }[run.status] || '退朝')
      // 退朝即散场（v0.6.0）：一到终态就自动收场。叫停（stopped，可续办）不算散场——人还在场。
      const disbandWhy = { done: '退朝', dismissed: '散朝', rejected: '封驳不过', declined: '未开朝', failed: '中止' }[run.status]
      if (disbandWhy) disband(run, disbandWhy)
      try { archiveNow(run) } catch (e) { log(`[${run.id}] 存档失败：${errText(e)}`) }
      emit(run)
      if (order.length > cfg.historyLimit) {
        const drop = order.splice(0, order.length - cfg.historyLimit)
        for (const id of drop) runs.delete(id)
      }
      /* 散场时的退班是异步的（GB-03 三态）：run.done 要等到退班有结果——
         否则「退朝后长线 agent 一律退班」在 done 之后仍显示「在朝」。
         退班失败不会抛（已在台账记 releaseFailed），故这里不会把 done 卡成异常。 */
      if (run.releasePromise) { try { await run.releasePromise } catch { /* 已在台账留痕 */ } }
      // 本代到此才算收尾干净：resume 据此判断「旧代是否静止」
      if (run.gen === gen) run.genEnded = true
    }
    log(`[${run.id}] ${run.status} in ${now() - t0}ms`)
  }

  /* ── 御前奏对：回执文本 / 真人朱批 ── */
  function composeMemorial(run) {
    const L = []
    L.push(`# 奏疏 · ${run.id}`)
    L.push(`圣旨：${run.edict}`)
    if (run.triage) {
      L.push(`太子分拣：${run.triage.kind === 'chat' ? '闲谈' : '旨意'}${run.title ? `｜${run.title}` : ''}${run.triage.urgency && run.triage.urgency !== 'normal' ? `｜紧急度 ${run.triage.urgency}` : ''}${run.triage.reason ? `｜${run.triage.reason}` : ''}`)
      if (run.triage.edict && run.triage.edict !== run.edict) L.push(`规范化圣旨：${run.triage.edict}`)
      if (run.triage.acceptance?.length) L.push(`验收口径：${run.triage.acceptance.map((s, i) => `${i + 1}) ${s}`).join('；')}`)
    }
    const siCount = Object.values(run.si).reduce((a, r) => a + (r.bureaus?.length || 0), 0)
    L.push(`用时：${((run.ms ?? (now() - run.startedAt)) / 1000).toFixed(1)}s｜中书 ${run.drafts.filter((d) => !d.merged).length} 稿｜门下 ${run.reviews.length} 审｜六部 ${run.ministers.length} 部${siCount ? `｜二十四司 ${siCount} 司承差` : ''}｜御史台 ${run.censor ? (run.censor.status === 'done' ? '已按劾' : run.censor.status) : '未设'}｜都省收官 ${run.reconcile ? (run.reconcile.text ? '已并呈按劾' : '未成，沿用初稿') : '未设'}｜内侍监 token ${fmtTokens((run.tokens && run.tokens.total) || 0)}${run.tokens && run.tokens.budget > 0 ? `／限 ${fmtTokens(run.tokens.budget)}` : ''}`)
    // 完整性（v0.12.0）：人读一行 + 文末机读一行——「已覆核 / 收官未成 / 哪部失手 / 补问几次」
    // 不再埋在散落注记里，下游 agent 与面板都能机读。
    const integ = integrityOf(run)
    L.push(`完整性：敕令 ${integ.decree}｜六部 ${integ.ministers.reported}/${integ.ministers.total} 有回报${integ.ministers.failed ? `（${integ.ministers.failed} 部失手）` : ''}｜御史台 ${integ.censor}｜都省收官 ${integ.reconcile}｜回报契约 不合格 ${integ.schema.failed}／补问成功 ${integ.schema.repaired}`)
    const verdict = run.reviews.at(-1)
    L.push(`\n## 门下省裁定\n${verdict ? `${verdict.accept ? '准奏' : '封驳'}：${verdict.reason}` : '（无）'}`)
    if (run.orders.length) {
      L.push(`\n## 敕令（${run.orders.length} 条）`)
      for (const o of run.orders) L.push(`- [${o.id}] **${o.ministry}**：${o.task}${o.acceptance ? `（验收：${o.acceptance}）` : ''}`)
    }
    L.push(`\n## 六部办案`)
    for (const m of run.ministers) {
      const flag = m.status === 'done' ? '✓' : m.status === 'warn' ? '△' : '✗'
      L.push(`\n### ${flag} ${m.name}（${(m.ms / 1000).toFixed(1)}s${m.sessionId ? ` · ${m.sessionId.slice(0, 8)}` : ''}）`)
      L.push(m.text || `失败：${m.error}`)
    }
    if (run.censor) {
      L.push(`\n## 御史台按劾（独立监察线）`)
      L.push(run.censor.text || `失败：${run.censor.error}`)
    }
    // 内侍监结账（v0.6.0）：token 实测账——超限与否、各差事各花了多少（重开过的另并账）
    L.push(`\n## 内侍监结账（token · 实测）`)
    L.push(comptrollerLedgerText(run, tokenLineage(run)))
    const siDigest = siDigestText(run)
    if (siDigest) L.push(`\n## 二十四司承差（六部下发 · 摘）\n${siDigest}`)
    L.push(`\n## 尚书都省覆核 · 奏疏`)
    L.push(run.memorial?.text || `失败：${run.memorial?.error || '无'}`)
    if (run.notes.length) L.push(`\n## 都省注记\n${run.notes.map((n) => `- ${n}`).join('\n')}`)
    if (run.rescript) L.push(`\n## 朱批\n${run.rescript.by}：${run.rescript.decision}${run.rescript.note ? `（${run.rescript.note}）` : ''}`)
    else L.push(`\n## 待御批\n请皇帝裁示：准奏施行 / 驳回再议 / 增删敕令。`)
    L.push(`\nINTEGRITY ${JSON.stringify(integ)}`)
    return L.join('\n')
  }

  /** 太子判为闲谈时的回执：不开朝，直接把该回的话交回皇帝。 */
  function composeDecline(run) {
    return [
      `# 未开朝 · ${run.id}`,
      `皇帝原话：${run.edict}`,
      `太子分拣：闲谈（${run.triage?.reason || '无需开朝'}）`,
      ``,
      `## 回话`,
      run.reply || '（太子没给出回复内容）',
      ``,
      `## 说明`,
      `依制：闲谈、寒暄、一句话能答的，太子直接回，不必开朝——省下一整场朝议（中书+门下+六部+二十四司）的人力。`,
      `若这确实是要办的差事，请在圣旨里写明「要办成什么 + 怎么算完成」，或传 taizi:false 跳过太子分拣直接开朝。`,
    ].join('\n')
  }

  async function askEmperor(run) {
    const uq = ctx.get?.('userQuestions')
    if (!uq || typeof uq.ask !== 'function') {
      note(run, '朱批 requested=human，但 userQuestions 服务不可用，已转为回执')
      return null
    }
    const q = {
      header: '御批',
      id: `court-${run.id}`,
      question: `【${run.id}】尚书都省已覆核完毕。请朱批：\n\n${run.memorialText.slice(0, 6000)}`,
      options: [
        { label: '准奏施行', description: '认可奏疏结论，按现有产物收工' },
        { label: '驳回再议', description: '不满意，退回中书省重拟敕令' },
        { label: '先看六部原文', description: '需要看各部原始回报再定' },
      ],
    }
    try {
      const ans = await uq.ask({ questions: [q] })
      return { by: '皇帝', decision: '已朱批', note: JSON.stringify(ans).slice(0, 500) }
    } catch (e) {
      note(run, `真人朱批调用失败（${errText(e)}），已转为回执`)
      return null
    }
  }

  /* ── 总开关（v0.11.0）：开关本身与「关闭即收场」 ──
     口径（README §二十五）：关闭只掐**办学**（hold/resume/reopen/talk），不改查阅；
     拨到关闭时不留半场——在办的当场叫停（可续办，文书保留），在朝的长线 agent 一律退班
     还名额。「关」该是一件立刻生效的事，不是一块牌子。 */
  function isEnabled() { return enabled === true }
  function settingsFile() { return settingsPathResolved }
  function enabledFrom() { return enabledSource }
  function persistEnabled(on) {
    if (cfg.settings === false) return { ok: true, skipped: true }
    try {
      mkdirSync(dirname(settingsPathResolved), { recursive: true })
      writeFileSync(settingsPathResolved, JSON.stringify({ v: 1, enabled: !!on, at: new Date().toISOString() }, null, 1), 'utf8')
      return { ok: true, skipped: false }
    } catch (e) {
      return { ok: false, skipped: false, error: errText(e) }
    }
  }
  function closedWhy() {
    return '朝堂已关闭（总开关默认关，v0.11.0）：请到「朝堂」面板拨开总开关，'
      + '或用 court_control { action: "power", on: true } 开启；court_status / court_ministries / court_templates 的查阅不受影响。'
  }

  async function setEnabled(on, opts = {}) {
    const want = on === true
    const stopped = []
    let released = 0
    if (!want) {
      for (const r of list()) {
        if (!r || r.archived || r.scene === 'disbanded') continue
        if (r.status === 'running') stopped.push(...stop(r.id))
        if (r.crews && r.crews.size) {
          released += await releaseCrewKeys(r, [...r.crews.keys()], '总开关关闭·退班')
        }
      }
    }
    enabled = want
    enabledSource = 'panel'
    const p = persistEnabled(want)
    return {
      ok: true, enabled,
      stopped, released,
      persisted: p.skipped !== true,
      settingsFile: settingsPathResolved,
      persistError: p.ok ? null : p.error,
      by: opts.by || '御前',
    }
  }

  /* ── 对外 API ── */
  async function hold(opts = {}) {
    const edict = String(opts.edict ?? '').trim()
    if (!edict) throw new Error('圣旨为空：court_hold 需要 edict')
    if (!enabled) throw new Error(closedWhy())
    // 键名先把关（v0.9.0）：写错的红线/分额键当场报错，不静默失效
    assertKeys('redlines', opts.redlines)
    assertKeys('quotas', opts.quotas)
    const run = {
      id: nextRunId(),
      edict,
      context: opts.context ? String(opts.context) : '',
      workspace: opts.workspace ? String(opts.workspace) : (process.cwd?.() ?? '.'),
      parent: opts.parent,
      parentSessionId: opts.parent ? String(opts.parent.id) : null,
      // 刻意不接 exec.signal：DSH 在工具调用返回时会中止该信号，
      // 若把它传给子 agent，court_hold 一到 waitMs 返回就会把仍在办案的六部全部杀掉
      // （实测：六部齐刷刷 stopReason=aborted）。朝议的生命周期只由
      // court_dismiss / 阶段超时 / 总超时 控制。
      signal: null,
      status: 'running',
      // 退朝即散场（v0.6.0）：'live' 在朝 / 'disbanded' 已散场（终态自动收场，见 disband()）
      scene: 'live',
      disbandedAt: null,
      disbandWhy: '',
      // 重开（v0.6.0）：本场若由另一场照原旨重开而来，记其血缘（内侍监沿此把同一道旨意的用度并账）
      reopenOf: opts.reopenOf ? String(opts.reopenOf) : null,
      reopenFrom: null,
      // 状态机（protocol.STATE_FLOW）：Pending → Taizi → Zhongshu → Menxia → Assigned → Doing → Review → Done
      state: 'Pending',
      stateWhy: '',
      stateAt: { Pending: now() },
      blockedFrom: null,
      archived: false,
      stalled: false,
      rolledBack: false,
      escalationLevel: 0,
      retryCount: 0,
      resumeCount: 0,
      // 进度回报（面板的奏折时间线 / 活动流）与停滞扫描的时间基准
      progress: [],
      lastProgressAt: now(),
      triage: null,
      triageText: '',
      title: '',
      reply: '',
      picked: null,
      acceptedRound: 0,
      phase: '排班',
      startedAt: now(),
      endedAt: null,
      ms: 0,
      drafts: [],
      reviews: [],
      orders: [],
      ministers: [],
      // 二十四司：部 → { plan, dispatch, bureaus[], selfHandled, fallback }
      si: {},
      siOn: opts.si === undefined ? cfg.si !== false : opts.si !== false,
      taiziOn: opts.taizi === undefined ? cfg.taizi !== false : opts.taizi !== false,
      censor: null,
      memorial: null,
      reconcile: null,
      memorialDraft: null,
      memorialText: '',
      rescript: null,
      rescriptMode: opts.rescript === 'human' ? 'human' : 'auto',
      reviewRounds: Number.isFinite(opts.reviewRounds) ? opts.reviewRounds : cfg.reviewRounds,
      draftCount: Number.isFinite(opts.draftCount) ? opts.draftCount : cfg.draftCount,
      ministryFilter: Array.isArray(opts.ministries) ? opts.ministries : [],
      agents: [],
      // 长线子 agent 台账（v0.8.0）：键 = 面板节点 scope（'taizi'/'zhongshu'/'menxia'/'shangshu'/
      // 'censor'/部名/'si:部:司'），值 = { key, label, sessionId, turns, status, alive, ms }
      crews: new Map(),
      // 本场是否走长线口径（一节点一常任 agent）；关掉即退回「每阶段一个一次性子 agent」
      longLine: opts.longLine === undefined ? cfg.longLine !== false : opts.longLine !== false,
      releasePromise: null,
      aborts: new Set(),
      // 内侍监账（v0.6.0）：byKey 按子会话去重记账；samples 是给面板/奏疏看的明细
      // v0.9.0：另立分部额度（quotas）与各部红线（redlines）、调额历史（adjusts）、已奏标记（alerted）
      tokens: {
        budget: Number.isFinite(opts.tokenBudget) ? Math.max(0, Math.floor(opts.tokenBudget)) : Math.max(0, Math.floor(cfg.tokenBudget || 0)),
        warnRatio: Number.isFinite(cfg.tokenWarnRatio) ? Math.min(1, Math.max(0.1, cfg.tokenWarnRatio)) : 0.8,
        // 分部额度：该部可用多少（不设 = 与全场共用御前限额）
        quotas: numMap(opts.quotas),
        // 各部红线：可用额度的下限，跌破即上奏；未逐一给则按 cfg.deptRedline 给六部各立一条
        redlines: (() => {
          const explicit = numMap(opts.redlines)
          const out = new Map(explicit)
          // 御前余量红线：下旨没给 _run 时按 cfg.runRedline 兜底。
          // v0.9.0 修（只读审计抓到的死键）：这个键原先声明在 cfg、透传在 index.js，却**全库无读取点**，
          // 设了不生效——「可配置但配不动」比没有这个键更难查。
          if (!out.has('_run')) {
            const r = Number(cfg.runRedline) || 0
            if (r > 0) out.set('_run', Math.floor(r))
          }
          if (!explicit.size) {
            const d = Number(cfg.deptRedline) || 0
            if (d > 0) for (const m of MINISTRIES) if (!out.has(m.name)) out.set(m.name, Math.floor(d))
          }
          return out
        })(),
        adjusts: [],
        alerted: new Set(),
        byKey: new Map(), samples: [],
        total: 0, fresh: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        over: false, warned: false, missing: 0, sampledAt: null,
        // GB-06：当前采不到的子会话（按 sid 去重）——快照据此报 unsampled / unknown
        missingSids: new Set(),
      },
      // 内侍监奏（v0.9.0）：可用额度跌破红线即上奏皇帝与内侍监——
      // 奏本进面板朱批红条、工具回执、内侍监结账段，并落盘到奏折阁旁的 alerts/
      alerts: [],
      notes: [],
      // 回报契约账（v0.12.0）：校验次数 / 不合格 / 补问成功 / 补问仍不合格——快照与奏疏都读它
      schema: { checked: 0, failed: 0, repaired: 0, repairedFailed: 0 },
      error: null,
    }
    runs.set(run.id, run)
    order.push(run.id)
    emit(run)
    run.done = runCourt(run).then(() => run)
    return run
  }

  function get(id) { return runs.get(id) }
  /** 近期朝议 = 本进程开的（新→旧）+ 奏折阁读回的历史存档（新→旧）。 */
  function list() {
    const live = order.map((id) => runs.get(id)).filter(Boolean)
    const arc = archiveOrder.map((id) => runs.get(id)).filter(Boolean)
    return [...live, ...arc]
  }
  /**
   * 退朝（散朝/退朝即散场）。三种情形：
   *   · 在办（running）：中止 + 散朝（不可续办）+ 收场（长线 agent 退班）；
   *   · 已叫停（stopped）：**收场散班 + 落 dismissed**（GB-07：散朝不可续——旧口径只散班、
   *     状态仍留 stopped，resume 照样拉得起来，与工具说明冲突）；要接着办只能重开（reopen）；
   *   · 已退朝/已散场/存档：不动（散朝是「中止正在进行的朝议」，README 与工具描述同口径）。
   * 真实朝议的刑部覆核抓到过：早先给 id 时不校验 running，会把一场已退朝的场次改成 dismissed。
   */
  function dismiss(id) {
    const targets = (id
      ? [runs.get(id)].filter(Boolean)
      : list().filter((r) => r.status === 'running'))
      .filter((r) => !r.archived && (r.status === 'running' || r.status === 'stopped') && r.scene !== 'disbanded')
    for (const r of targets) {
      if (r.status === 'running') {
        r.status = 'dismissed'
        cancelGeneration(r)   // 在途阶段在 await 之后立即停手（GB-04）
        r.abortAll?.(new Error('散朝'))
        note(r, '皇帝退朝：中止朝议（散朝不可续办）')
        setState(r, 'Cancelled', '散朝')
        // 终局收尾（v0.7.0）：仍在跑的阶段/部/司标中止，别让面板显示「还在承办」
        finalizeRunning(r, '散朝')
        // 退朝即散场：散朝当场收场（不必等主流程的 finally 再走一遍）
        disband(r, '散朝（皇帝下旨）')
      } else {
        /* 叫停过的场次：朝议已经停了，这里收的是「人」——长线 agent 退班、图收成一栏。
           散朝不可续（GB-07）：旧口径只散班、状态仍留 stopped，于是 resume 照样拉得起来，
           与「dismiss 不再续办」的工具说明冲突。现在一并落 dismissed（状态机走 Cancelled）。 */
        note(r, '皇帝退朝（本场已叫停）：收场散班，长线 agent 一律退班；散朝不可续办，要办请重开（reopen）或重新下旨')
        r.status = 'dismissed'
        setState(r, 'Cancelled', '散朝')
        disband(r, '退朝（叫停的场次收场）')
      }
    }
    return targets.map((r) => r.id)
  }

  /**
   * 叫停（可续）：中止正在跑的阶段，保留已产出的部分，状态置 Blocked。
   * 与 dismiss 的区别：dismiss 是散朝（不再续办），stop 只是叫停（court_control resume 可续办）。
   */
  function stop(id) {
    const r = runs.get(id)
    if (!r || r.archived) return []
    if (r.status !== 'running') {
      // 续办还在等旧代静止（GB-04）：再叫停一次就撤回这笔排队，
      // 免得旧代一静止就自动开新代（用户明明又叫停了一次）。
      if (r.resuming) {
        r.resuming = false
        r.resumeCancelled = true
        note(r, '叫停：撤回排队中的续办（旧代静止后不再自动开新代）')
        emit(r)
        return [r.id]
      }
      return []
    }
    r.status = 'stopped'
    cancelGeneration(r)   // 在途阶段在 await 之后立即停手（迟到回报不写回，GB-04）
    r.stopping = r.done ? Promise.resolve(r.done).catch(() => {}) : Promise.resolve(0)
    r.abortAll?.(new Error('叫停'))
    note(r, '皇帝叫停：中止当前阶段，已产出的部分保留（可用 court_control resume 续办）')
    pushProgress(r, { kind: 'stop', text: '叫停：中止当前阶段' })
    // 终局收尾（v0.7.0）：仍在跑的部/司标中止（实测：叫停后四部永远停在 status='running'）
    finalizeRunning(r, '叫停')
    archiveSoon(r)
    emit(r)
    return [r.id]
  }

  /**
   * 续办：从停下的地方接着办——已有准奏敕令就不重走太子/中书/门下；
   * 已交出回报的部不重办，只补没办完的；然后照旧台省覆核 → 收官 → 奏对。
   */
  function resume(id, extra = {}) {
    if (!enabled) return { ok: false, error: closedWhy() }
    const r = runs.get(id)
    if (!r || r.archived) return { ok: false, error: '未找到朝议（或这是奏折阁里的存档，不可续办）' }
    /* 状态白名单（GB-07）：可续办的**只有**「叫停（stopped）」——唯一一个「停在中途、可接着办」的状态。
       其余一律显式拒绝并给专门文案（不混成一句「不可续办」，也不许 failed/rejected 被悄悄拉起来）。 */
    if (r.status !== 'stopped') {
      const why = {
        running: '该朝议正在办，无需续办',
        done: '该朝议已退朝',
        // 散朝是「不可续」的那一个（README 与 court_control 描述同口径）
        dismissed: '该朝议已散朝（散朝不可续办，要办请重开 court_control reopen 或重新下旨）',
        declined: '太子判为闲谈，未开朝——要办请重新下旨',
        rejected: '该朝议已被门下封驳（驳回不可续办，要办请重开 court_control reopen 或重新下旨）',
        failed: '该朝议已中止（失败收场，已产出的文书仍可翻；要接着办请重开 court_control reopen 另起一场）',
      }[r.status]
      return { ok: false, error: why || `该朝议状态为「${r.status}」，不可续办（可续办的只有叫停的场次）` }
    }
    if (!r.parent) return { ok: false, error: '缺少调用方 Agent：续办需要重新提供会话上下文（请重新下旨）' }
    /* 内侍监加限（GB-05 契约）：tokenBudget = 本场**新总限额**（不是累加）。
       · 传入值须为正的有限安全整数；0 一律拒绝（0 是「撤掉限额」，不当续办参数用）；
       · **先校验后提交**：拒绝时 budget / over / adjusts / status 一律不动，也不开新代；
       · 未传预算 ⇒ 沿用旧值；已用已超限 ⇒ 拒绝（须先把限额加到已用之上）。 */
    const hasBudget = extra != null && extra.tokenBudget !== undefined && extra.tokenBudget !== null
    let nextBudget = null
    if (hasBudget) {
      const raw = extra.tokenBudget
      if (!Number.isSafeInteger(raw) || raw <= 0) {
        return {
          ok: false,
          error: `续办的 tokenBudget 须为正的有限安全整数（收到 ${String(raw)}）：0／负数／小数／NaN 一律拒绝——`
            + '0 表示撤掉限额，不能当续办参数用（账与状态未改）',
        }
      }
      nextBudget = raw
      const used = (r.tokens && r.tokens.total) || 0
      if (used >= nextBudget) {
        return {
          ok: false,
          error: `内侍监告匮：本场已用 ${fmtTokens(used)} tokens，续办限额 ${fmtTokens(nextBudget)} 不足以覆盖——`
            + '请把限额加到已用之上（账与状态未改，未开新代）',
        }
      }
    } else {
      const used = (r.tokens && r.tokens.total) || 0
      const budget = (r.tokens && r.tokens.budget) || 0
      if (budget > 0 && used >= budget) {
        return { ok: false, error: `内侍监告匮：本场已用 ${fmtTokens(used)}／限 ${fmtTokens(budget)} tokens，续办须先加限（court_control { id: "${r.id}", action: "resume", tokenBudget: N }）` }
      }
    }
    if (r.resuming) return { ok: false, error: '该朝议的续办已在排队（等旧代静止），请稍候再试' }
    /* 代际（GB-04）：续办只在**旧代静止后**才提交（改账、置 running、开新代）。
       否则旧代与新代同时跑，旧代的迟到收尾会改掉新代的 endedAt / 状态 / 台账。
       故这里只排队；提交放进旧代 settle 之后。 */
    const commit = () => {
      if (r.resumeCancelled) { r.resumeCancelled = false; return Promise.resolve() }   // 期间又被叫停：撤回
      if (r.status === 'dismissed' || r.status === 'done' || r.status === 'declined') return Promise.resolve()
      if (nextBudget != null && r.tokens) {
        const b0 = r.tokens.budget || 0
        r.tokens.budget = nextBudget
        r.tokens.over = false
        r.tokens.warned = false
        // v0.9.0：加限是一次「调额」，要记进账（面板的调额历史），并把「已奏」标记清掉重新勘合
        r.tokens.alerted = new Set()
        if (!Array.isArray(r.tokens.adjusts)) r.tokens.adjusts = []
        r.tokens.adjusts.push({ at: now(), by: '皇帝', before: b0, after: r.tokens.budget, text: `续办加限 ${fmtTokens(b0)} → ${fmtTokens(r.tokens.budget)}`, quotas: mapToObj(r.tokens.quotas), redlines: mapToObj(r.tokens.redlines) })
        note(r, `内侍监加限：本场限额改为 ${fmtTokens(r.tokens.budget)} tokens（已用 ${fmtTokens(r.tokens.total)}）`)
        // 加限即重新勘合一次（v0.9.0 修）：额度变了就该按新额度重判，别等下一次记账/巡检
        try { comptrollerRedlines(r, '续办加限') } catch { /* 勘合失败不挡续办 */ }
      }
      r.status = 'running'
      r.stopping = null   // 开新代：上一代「等静止」的那笔作废（免得下次续办等到旧 promise 上）
      r.resumeCount = (r.resumeCount || 0) + 1
      r.stalled = false
      r.escalationLevel = 0
      r.retryCount = 0
      r.endedAt = null
      // 退朝散场过的场次若又要续办：人得重新上朝——散场标记撤掉，
      // 长线 agent 会在第一步「重新点卯」（旧的已退班，见 crewTurn 的 existing 判定）。
      if (r.scene === 'disbanded') {
        r.scene = 'live'
        r.disbandedAt = null
        r.disbandWhy = ''
        note(r, '续办：散场过的场次重新开衙——各衙重新点卯（长线 agent 另立新人）')
      }
      r.state = r.blockedFrom || r.state || 'Pending'
      r.blockedFrom = null
      note(r, `续办：自「${stateCn(r.state)}」继续（第 ${r.resumeCount} 次）`)
      return runCourt(r, { resume: true })
    }
    const prevDone = r.stopping || r.done
    r.resuming = true
    const finish = () => { r.resuming = false; return commit() }
    // 旧代已静止（收尾干净）⇒ 当场提交：加限的重新勘合、置 running、开新代都是同步可见的
    //（court_control 的回执与面板都读这一瞬间的账，不能推到下一个 microtask）。
    if (!r.gen || r.genEnded === true) {
      r.done = Promise.resolve(finish()).then(() => r)
    } else {
      r.done = Promise.resolve(prevDone).catch(() => {}).then(finish).then(() => r)
    }
    return { ok: true, id: r.id, done: r.done }
  }

  /**
   * 重开（v0.6.0·散场的善后）：散场/退朝/叫停过的那一场，照原旨另起一场新朝议。
   *
   * 与「续办」的区别：续办是同一场接着办（散场不可续，见 resume 的拒绝清单）；
   * 重开是另开一场——原场存档一律不动，新场记 reopenOf 血缘，
   * 内侍监据此把同一道旨意的历次用度并账（见 tokenLineage）。
   * 与原场沿用：圣旨/背景/根目录/是否启用二十四司与太子/审覆轮数/敕稿数/限部/限额。
   */
  async function reopen(id, extra = {}) {
    if (!enabled) return { ok: false, error: closedWhy() }
    const r = runs.get(String(id || ''))
    if (!r) return { ok: false, error: `未找到朝议 ${id}（可能已不在本场内存：重启后只剩奏折阁存档）` }
    if (r.status === 'running') return { ok: false, error: '该朝议正在办，无需重开' }
    const edict = String(extra.edict ?? r.edict ?? '').trim()
    if (!edict) return { ok: false, error: '原旨已空，无法重开' }
    // 面板没有调用方 Agent，故允许退回原场的 parent（同一进程内通常仍在）；
    // 两边都拿不到就如实拒绝，别造一场拉不起子 agent 的空朝议。
    const parent = extra.parent ?? r.parent
    if (!parent) return { ok: false, error: '缺少调用方 Agent：重开需要会话上下文，请在会话里用 court_hold 重下此旨' }
    const prev = {
      id: r.id,
      title: r.title || '',
      status: r.status,
      state: r.state,
      total: (r.tokens && r.tokens.total) || 0,
      budget: (r.tokens && r.tokens.budget) || 0,
      count: ((r.tokens && r.tokens.samples) || []).length,
    }
    const run = await hold({
      edict,
      context: extra.context ?? r.context,
      workspace: r.workspace,
      parent,
      si: r.siOn,
      taizi: r.taiziOn,
      reviewRounds: r.reviewRounds,
      draftCount: r.draftCount,
      ministries: r.ministryFilter,
      /* GB-07：口径与处置参数显式继承——旧口径没传 longLine/rescript，重开就回落 cfg 默认
         （默认长线口径 true、朱批 auto），于是「照原旨另起一场」实际换了办事口径。 */
      longLine: r.longLine !== false,
      rescript: r.rescriptMode === 'human' ? 'human' : 'auto',
      tokenBudget: Number.isFinite(extra.tokenBudget) ? extra.tokenBudget : (prev.budget || 0),
      // 内侍监红线与分部额度（v0.9.0）：重开沿用原场的口径，不偷偷改账
      quotas: mapToObj(r.tokens && r.tokens.quotas),
      redlines: mapToObj(r.tokens && r.tokens.redlines),
      reopenOf: r.id,
    })
    run.reopenFrom = { at: now(), ...prev }
    note(run, `重开：自 ${r.id}（${stateCn(r.state)}·${r.status}）照原旨另起一场${prev.total ? `；前场用度 ${fmtTokens(prev.total)} tokens` : ''}`)
    pushProgress(run, { kind: 'reopen', text: `重开自 ${r.id}` })
    return { ok: true, id: run.id, from: r.id, run, done: run.done }
  }

  /**
   * 朝堂问对（长线口径，v0.8.0）：面板点开某节点 → 直接问**这个节点的那个 agent 本人**。
   * 与 fork 白纸分支的区别：那是另找一个人，得把整篇文书重述一遍才问得动；
   * 这里是当事人——它自己领的差事、自己交的回报、被谁驳过都还在它的上下文里。
   * 问不动的情形如实回话（未开长线 / 该节点本场没派人 / 已散场退了班），由面板退回分支问对。
   */
  async function talk(opts = {}) {
    if (!enabled) return { ok: false, error: closedWhy() }
    const run = runs.get(String(opts.id || ''))
    if (!run) return { ok: false, error: '未找到该朝议（本进程内存里没有；奏折阁存档里的场次不可问对）' }
    const scope = String(opts.scope || 'all')
    const q = String(opts.question || '').trim()
    if (!q) return { ok: false, error: '先写下要问的话' }
    const rec = crewOf(run, scope)
    if (!rec) {
      return {
        ok: false,
        error: run.longLine === false
          ? '本场未开长线子智能体（longLine:false），请用「分支问对」'
          : `「${scope}」这一节点本场没有在朝的长线 agent（该节点本场没派人，或未开长线）`,
        crews: mapCrews(run),
      }
    }
    if (!rec.alive || run.scene === 'disbanded') {
      return {
        ok: false,
        error: `${rec.label} 已退班（散场后长线 agent 一律释放）：文书仍在、随时可翻；散朝不可续办，要接着办请「重开」（照原旨另起一场）`,
        crews: mapCrews(run),
      }
    }
    // 它正在办差（当前这一轮还没收工）：这时递话会被排到**下一轮**，
    // 而「等的那个 turn/end」会是手上这一轮的 —— 答非所问。故如实让它先办完再问。
    if (rec.status === 'running') {
      return { ok: false, error: `${rec.label} 正在办差（第 ${rec.turns || 1} 轮尚未收工），等它交了回报再问——否则容易把它手上那轮的答复当成对你这一问的回话`, crews: mapCrews(run) }
    }
    const sub = resolveSubagents()
    const parent = liveParent(run)
    if (!sub || typeof sub.sendMessage !== 'function' || !parent) {
      return { ok: false, error: '宿主未提供长线递话能力（subagents.sendMessage）：请用「分支问对」', crews: mapCrews(run) }
    }
    const timeoutMs = Math.max(1000, Number(cfg.talkTimeoutMs) || 300000)
    const ac = new AbortController()
    run.aborts.add(ac)
    const t0 = now()
    const baseline = seqOf(rec.sessionId)
    let messageId = null
    try {
      messageId = await sub.sendMessage(parent, rec.sessionId, [{ type: 'text', text: q }], { signal: ac.signal })
    } catch (e) {
      run.aborts.delete(ac)
      return { ok: false, error: `递话失败：${errText(e)}（该 agent 可能已不在朝；散场后请「重开」另起一场）`, crews: mapCrews(run) }
    }
    rec.turns = (rec.turns || 0) + 1
    rec.status = 'running'
    rec.lastAt = now()
    pushProgress(run, { kind: 'talk', text: `朝堂问对 · ${rec.label}（第 ${rec.turns} 轮）：${q.slice(0, 60)}` })
    emit(run)
    const onInterrupt = () => { try { sub.interrupt(rec.sessionId, { kind: 'ancestor', agent: parent }) } catch { /* 已结束 */ } }
    const timer = setTimeout(onInterrupt, timeoutMs)
    try { timer.unref?.() } catch { /* ignore */ }
    try {
      const out = await waitTurn(rec.sessionId, messageId, baseline, { signal: ac.signal, timeoutMs, onInterrupt })
      rec.status = 'idle'
      rec.lastAt = now()
      rec.ms = (rec.ms || 0) + Math.max(0, now() - t0)
      // 内侍监：问对同样花 token，采一次入账（长线 agent 按会话去重，累计值覆盖旧值）
      try { accrueTokens(run, { label: rec.label, sessionId: rec.sessionId, usage: sampleTokens(rec.sessionId), key: rec.key }) } catch { /* 计度失败不影响问对 */ }
      emit(run)
      return {
        ok: true, scope, label: rec.label, sessionId: rec.sessionId, turns: rec.turns,
        reply: out.text, stopReason: out.stopReason, ms: now() - t0, timeoutMs,
      }
    } catch (e) {
      rec.status = 'idle'
      return { ok: false, error: errText(e), sessionId: rec.sessionId, crews: mapCrews(run) }
    } finally {
      clearTimeout(timer)
      run.aborts.delete(ac)
    }
  }

  /** 官员总览（参照 edict 的「官员总览」）：按角色统计出场、用时、成败。 */
  function stats() {
    const byRole = new Map()
    const bump = (role, rec) => {
      if (!role) return
      if (!byRole.has(role)) byRole.set(role, { role, count: 0, ms: 0, done: 0, warn: 0, error: 0, running: 0 })
      const s = byRole.get(role)
      s.count += 1
      s.ms += typeof rec.ms === 'number' ? rec.ms : 0
      if (rec.status === 'done') s.done += 1
      else if (rec.status === 'warn') s.warn += 1
      else if (rec.status === 'error') s.error += 1
      else if (rec.status === 'running') s.running += 1
    }
    let runs = 0
    let agents = 0
    let siBureaus = 0
    let edicts = 0
    let chats = 0
    for (const r of list()) {
      runs += 1
      if (r.triage?.kind === 'chat') chats += 1
      else edicts += 1
      for (const d of r.drafts || []) bump('中书省', d)
      for (const rv of r.reviews || []) bump('门下省', rv)
      for (const m of r.ministers || []) { bump('六部', m); agents += 1 }
      for (const rec of Object.values(r.si || {})) {
        for (const b of rec.bureaus || []) { bump('二十四司', b); siBureaus += 1; agents += 1 }
      }
      if (r.censor) { bump('御史台', r.censor); agents += 1 }
      if (r.memorial) { bump('尚书省', r.memorial); agents += 1 }
      if (r.reconcile) { bump('尚书省', r.reconcile); agents += 1 }
      if (r.triage) { bump('太子', { status: 'done', ms: r.triageMs || 0 }); agents += 1 }
    }
    const officials = [...byRole.values()].map((s) => ({
      ...s,
      avgMs: s.count ? Math.round(s.ms / s.count) : 0,
    })).sort((a, b) => b.count - a.count)
    return { runs, edicts, chats, agents, siBureaus, officials }
  }

  function isCourtChild(sessionId) { return sessionId ? childIds.has(String(sessionId)) : false }
  function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn) }

  hydrate()

  return {
    hold, get, list, dismiss, stop, resume, reopen, stats, snapshot, timeline, subscribe, isCourtChild,
    disband, refreshTokens, lineage: (run) => tokenLineage(run),
    // 内侍监（v0.9.0）：可调额度（限额/分部额度/各部红线）与红线账面
    adjust, deptLedger: (run, dept) => deptLedger(run, dept), deptRows: (run) => comptrollerDeptRows(run),
    redlineCheck: (run, why) => comptrollerRedlines(run, why),
    // 长线子智能体（v0.8.0）
    talk, crews: (run) => mapCrews(run), crewOf: (run, scope) => crewOf(run, scope),
    // 名额账（v0.10.0）：limit/reserve/resident/room —— 面板、工具与验收脚本都读它
    crewBudget,
    // 总开关（v0.11.0）：默认关闭；面板顶部开关与 court_control { action: 'power' } 都走这三个
    isEnabled, setEnabled, settingsFile, enabledFrom,
    releaseOf: (id) => (runs.get(String(id))?.releasePromise || Promise.resolve(0)),
    archiveDir, hydrate, config: cfg,
    // 奏折阁体检（GB-08）：最近一次读回了几份、哪几份坏档（坏档不改写，只报位置与原因）
    hydrateReport: () => ({ loaded: lastHydrate.loaded, bad: lastHydrate.bad.slice(), dir: lastHydrate.dir }),
    // 工具面白名单（v0.13·宿主适配）：落实成功与未落实都记在这里，排障/验收时能看见
    toolFilterReport: () => ({
      pending: pendingAllow.size,
      applied: toolFilterApplied.slice(-50),
      unfiltered: toolFilterNotes.slice(-50),
    }),
  }
}
