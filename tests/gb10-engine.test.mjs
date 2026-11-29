// GB-10（engine 层）：宿主没有 toolFilter spec 字段时，白名单改由
// `agent/created` + agent 作用域的 tools.restrict/guard 落实。
//
// 变更记录（v0.13·宿主适配）：旧断言「默认必须拒绝启动」建立在
// 「宿主无 toolFilter ⇒ 白名单无处落实」这一前提上。现代宿主给了等价落点
//（agent.ctx.tools.restrict / guard），引擎已在 agent/created 里接管，
// 故此处的契约改为：**默认就启动，但启动后必然被收窄成 ministries[].tools**；
// 真正的「拒绝」只保留给「宿主连 agent/created 都没有」的情况（见第 4 例）。
//
// 注意：engine.hold 本身不抛错——阶段失败落在 run 的终态里。故断言看 run.done 的结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../lib/engine.js';

/**
 * 现代形状假宿主：只有 startActivation（spec 里没有 toolFilter），
 * 但支持 `agent/created` 事件与 agent 作用域的 tools.restrict / tools.guard。
 */
function modernHost({ withCreated = true, withTools = true } = {}) {
  const specs = [];
  const restrictions = []   // { sessionId, allow }
  const guards = []         // { sessionId, fn }
  const handlers = new Map()
  const subagents = {
    async startActivation(spec) {
      specs.push(spec)
      // 真实宿主会用 spec.childId（预留 id）作为子会话 id；照做，
      // 否则「白名单按 id 认领」根本认不上——这正是要测的契约。
      const childId = String(spec.childId || `child-${specs.length}`)
      // 模拟宿主：材质化完成后派发 agent/created（引擎要在这里落实白名单）
      if (withCreated) {
        const agent = { id: childId, ctx: withTools ? {
          get: (n) => (n === 'tools' ? {
            definitions: () => [{ name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'pwsh' }, { name: 'write' }, { name: 'edit' }, { name: 'court_hold' }],
            restrict: (f) => { restrictions.push({ sessionId: childId, allow: f.allow }); return () => {} },
            guard: (fn) => { guards.push({ sessionId: childId, fn }); return () => {} },
          } : undefined) ,
        } : undefined }
        for (const fn of handlers.get('agent/created') || []) fn({ agent })
      }
      return {
        childId,
        messageId: `msg-${specs.length}`,
        result: Promise.resolve({ output: [{ type: 'text', text: '{}' }], stopReason: 'completed' }),
        async dispose() {},
      }
    },
    async sendMessage() { return 'mid' },
    interrupt() {},
  }
  const ctx = {
    get: (n) => (n === 'subagents' ? subagents : undefined),
    // 没有事件总线的宿主：on 整个不存在（引擎据此判定白名单无处落实，fail-closed）
    ...(withCreated ? {
      on(evt, fn) {
        if (!handlers.has(evt)) handlers.set(evt, [])
        handlers.get(evt).push(fn)
      },
    } : {}),
  }
  return { ctx, specs, restrictions, guards }
}

const baseCfg = (extra = {}) => ({
  enabled: true, settings: false, archive: false, scanIntervalMs: 0,
  stallThresholdSec: 0, stageTimeoutMs: 2000, totalTimeoutMs: 30000,
  budgetTickMs: 60000, maxStallRetry: 0, schemaRepair: false,
  crewLimit: 0, si: false, taizi: false, longLine: false,
  ...extra,
})

/** 跑到终态，返回 { run, ok, text } —— text 汇总 run 的错误与备注。 */
async function settle(engine, edict = '离线测试') {
  const run = await engine.hold({ edict, parent: { id: 'root' }, background: true, waitMs: 0 })
  assert.ok(run && run.id, 'hold 应返回朝议 id')
  const done = await Promise.race([run.done, new Promise((r) => setTimeout(() => r('timeout'), 8000))])
  const snap = typeof run.snapshot === 'function' ? run.snapshot() : run
  const text = JSON.stringify(snap).slice(0, 4000)
  return { run, done, snap, text }
}

test('GB-10 engine 默认（无开关）：现代宿主上照常启动，且 spec 不含 toolFilter', async () => {
  const { ctx, specs } = modernHost()
  const engine = createEngine({ ctx, config: baseCfg() })
  await settle(engine)
  assert.ok(specs.length >= 1, '宿主有 agent/created 落点时，默认就该能开朝')
  for (const spec of specs) {
    assert.equal(spec.toolFilter, undefined, 'toolFilter 不得传给宿主（宿主 spec 无此字段）')
    assert.ok(spec.childId, '必须预留 childId —— 白名单要靠它认领')
  }
})

test('GB-10 engine 默认：白名单经 agent/created 落到每个子 agent（不放宽）', async () => {
  const { ctx, specs, restrictions } = modernHost()
  const engine = createEngine({ ctx, config: baseCfg() })
  await settle(engine)
  assert.ok(specs.length >= 1)
  assert.equal(restrictions.length, specs.length, '每个点卯的子 agent 都应被 restrict 一次')
  for (const r of restrictions) {
    assert.ok(Array.isArray(r.allow) && r.allow.length > 0, `restrict 必须带非空白名单：${JSON.stringify(r)}`)
    // 白名单只能来自制度定义（CENTRAL_TOOLS / 部/司的 tools），绝不能是「全部工具」
    assert.ok(!r.allow.includes('court_hold'), 'court_* 永远不在白名单里')
    assert.ok(r.allow.length <= 6, `白名单不应放宽成全量工具：${r.allow.join(',')}`)
  }
  // 可验收：落实成功必须记账（排障/回执据此判断制度真的落地，而不是只看配置）
  const report = engine.toolFilterReport()
  assert.equal(report.applied.length, specs.length, '每个子 agent 都应有 applied 记录')
  assert.equal(report.unfiltered.length, 0, '这条路径下不该有「未落实」记录')
  for (const a of report.applied) {
    assert.ok(a.sessionId, 'applied 记录要带 sessionId')
    assert.ok(a.restricted || a.guarded, '至少一种手段真的生效了')
  }
})

test('GB-10 engine 显式开启：spec 同样不含 toolFilter（开关不改变这一点）', async () => {
  const { ctx, specs } = modernHost()
  const engine = createEngine({ ctx, config: baseCfg({ unrestrictedSpawn: true }) })
  await settle(engine)
  assert.ok(specs.length >= 1, '开启后应真的启动了子 agent')
  for (const spec of specs) assert.equal(spec.toolFilter, undefined, 'toolFilter 不得传给宿主')
})

/**
 * 真机形状：`agent.ctx.tools` 是**属性**（Cordis 追踪代理，带作用域），
 * 而 `agent.ctx.get('tools')` 拿到的是服务实例本身、作用域是插件根 ——
 * 宿主 `restrict()` 里的 scopeOf(this.ctx) 会因此取不到 agent 作用域而抛
 * "tools.restrict() requires a scoped context (agent.ctx)"（本机实测踩到，
 * 表现为 restricted:false、只有 guard 生效）。这里照真机形状复现：
 * 只有走属性访问那一条路，restrict 才成功。
 */
function hostShapedAgent(sessionId, log) {
  const names = new Set(['read', 'glob', 'grep', 'pwsh', 'write', 'edit', 'court_hold', 'web_search', 'web_fetch'])
  const scopedTools = {
    view: () => ({ restrictableNames: names }),
    restrict: (f) => { log.push({ kind: 'restrict', sessionId, allow: f.allow }); return () => {} },
    guard: (fn) => { log.push({ kind: 'guard', sessionId, fn }); return () => {} },
  }
  // 非作用域的替身：模拟 get('tools') 拿到的那份（restrict 必抛）
  const rootTools = {
    view: () => ({ restrictableNames: names }),
    restrict: () => { throw new Error('tools.restrict() requires a scoped context (agent.ctx)') },
    guard: () => { throw new Error('tools.guard() requires a scoped context (agent.ctx)') },
  }
  return {
    id: sessionId,
    ctx: {
      tools: scopedTools,                       // ← 属性：带作用域（正确路径）
      get: (n) => (n === 'tools' ? rootTools : undefined),  // ← 方法：作用域是插件根（错误路径）
    },
  }
}

test('GB-10 engine 真机形状：走 agent.ctx.tools 属性访问，restrict 才是真的成功', async () => {
  const log = []
  const specs = []
  const handlers = new Map()
  const subagents = {
    async startActivation(spec) {
      specs.push(spec)
      const childId = String(spec.childId)
      const agent = hostShapedAgent(childId, log)
      for (const fn of handlers.get('agent/created') || []) fn({ agent })
      return { childId, messageId: 'm', result: Promise.resolve({ output: [{ type: 'text', text: '{}' }], stopReason: 'completed' }), async dispose() {} }
    },
    async sendMessage() { return 'm' },
    interrupt() {},
  }
  const ctx = {
    get: (n) => (n === 'subagents' ? subagents : undefined),
    on(evt, fn) { if (!handlers.has(evt)) handlers.set(evt, []); handlers.get(evt).push(fn) },
  }
  const engine = createEngine({ ctx, config: baseCfg() })
  await settle(engine)
  assert.ok(specs.length >= 1)

  const report = engine.toolFilterReport()
  assert.equal(report.unfiltered.length, 0, '不该有未落实记录')
  assert.equal(report.applied.length, specs.length)
  for (const a of report.applied) {
    assert.equal(a.restricted, true, `restrict 必须真的成功（不得退回「只有 guard」）：${JSON.stringify(a)}`)
    assert.equal(a.guarded, true, 'guard 也要挂上（双保险）')
    assert.equal(a.restrictError, undefined, 'restrict 不该报错')
  }
  assert.equal(log.filter((x) => x.kind === 'restrict').length, specs.length, '每个子 agent 都该有一次 restrict')
})

test('GB-10 engine 宿主连 agent/created 都没有：如实拒绝启动，不静默放行', async () => {
  const { ctx, specs } = modernHost({ withCreated: false })
  const engine = createEngine({ ctx, config: baseCfg() })
  const { text } = await settle(engine)
  assert.equal(specs.length, 0, '宿主无落点时必须在调用宿主前拒绝')
  assert.match(text, /toolFilter|COURT_TOOL_FILTER_UNSUPPORTED/, '终态应留拒绝原因')
})

/**
 * 回归（v0.13·真机踩到）：shim 里持有「本层立过的 activation 台账」。
 * 引擎若每次 resolveSubagents() 都新建一个 shim，点卯记在 A、退班去 B 找，
 * 就必然报「不是本层所立」，名额与句柄一起丢。
 * 这里断言：同一引擎里点卯与退班用的是**同一个** shim 实例（台账可见）。
 */
test('GB-10 engine 点卯与退班必须共用同一个 shim（激活台账不能每次新建）', async () => {
  const disposed = []
  const specs = []
  const handlers = new Map()
  let seq = 0
  const subagents = {
    async startActivation(spec) {
      specs.push(spec)
      seq += 1
      const childId = String(spec.childId || `c-${seq}`)
      const agent = hostShapedAgent(childId, [])
      for (const fn of handlers.get('agent/created') || []) fn({ agent })
      const act = {
        childId,
        messageId: 'm',
        result: new Promise(() => {}),   // 永不结算：让子 agent 留在台账里
        async dispose() { disposed.push(childId) },
      }
      return act
    },
    async sendMessage() { return 'm' },
    interrupt() {},
  }
  const ctx = {
    get: (n) => (n === 'subagents' ? subagents : undefined),
    on(evt, fn) { if (!handlers.has(evt)) handlers.set(evt, []); handlers.get(evt).push(fn) },
  }
  const engine = createEngine({ ctx, config: baseCfg({ longLine: true, crewLimit: 8, stageTimeoutMs: 300 }) })

  const run = await engine.hold({ edict: '台账回归', parent: { id: 'root' }, background: true, waitMs: 0 })
  assert.ok(run && run.id)
  // 等到至少点卯出一个长线 agent
  const deadline = Date.now() + 4000
  while (!specs.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  assert.ok(specs.length >= 1, '应至少点卯出一个子 agent')

  // 叫停 → 散场：退班必须真的 dispose 掉本场立过的那些（而不是报「不是本层所立」）
  try { engine.stop(run.id) } catch { /* 同步 API */ }
  try { await engine.disband(run.id, '测试退朝') } catch { /* ignore */ }
  if (typeof engine.releaseOf === 'function') { try { await engine.releaseOf(run.id) } catch { /* ignore */ } }
  const settleDeadline = Date.now() + 4000
  while (!disposed.length && Date.now() < settleDeadline) await new Promise((r) => setTimeout(r, 20))

  const snap = typeof run.snapshot === 'function' ? run.snapshot() : run
  const text = JSON.stringify(snap)
  // 核心断言：退班不得再出现「不是本层所立」——那是台账分裂（每次新建 shim）的症状。
  // 真机上这一条出现时，5 个长线 agent 的名额与句柄会一起丢失。
  assert.ok(!/不是本层所立/.test(text), `退班不该报「不是本层所立」：${text.slice(0, 600)}`)
  // 次级断言：本场确实登记了长线 agent（台账里有东西可退）
  const crews = typeof engine.crews === 'function' ? engine.crews(run) : []
  assert.ok(crews.length >= 1, `本场应有长线 agent 台账，实际 ${crews.length}`)
  assert.ok(crews.every((c) => c.sessionId), '每条台账都要有 sessionId（退班靠它认领）')
})
