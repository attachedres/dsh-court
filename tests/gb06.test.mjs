// GB-06 首轮计量可见性（离线）
//
// 现场（PLAN.md GB-06）：长线口径下 `crewTurn` 点卯成功就把 sessionId 落到 `run.crews` 台账，
// 而阶段 entry（`run.drafts` / `run.ministers` …）的 sessionId 要等这一轮回报才写回
// （stage 在 `await` 之后才赋）。`refreshTokens` 只枚举 entry ⇒ **首轮这一整段在跑的差事采不到**，
// 面板与回执在首轮看到的用度恒为 0。
//
// 做法：
//   ① `sampleTokens` 用 VM **原样提取**真实函数，只把宿主投影边界换成假对象（口径单测）；
//   ② 首轮现场用真实 `createEngine` 驱动：假宿主只做外部边界（startContinuable / sendMessage /
//      sessions 日志 / sessionProjections 投影），并把这一轮「挂着不放行」——正是首轮窗口；
//   ③ 不建真实会话、不写存档、不触网、不调真实宿主。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { createEngine } from '../lib/engine.js'
import { sleep, testConfig, waitFor } from './court-offline-harness.mjs'

const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')

function sourceOf(name) {
  const m = engineSource.match(new RegExp(`^  function ${name}\\([^]*?^  }$`, 'm'))
  assert.ok(m, `必须找到真实的 ${name}（engine.js 行号可能已偏移，以函数声明文本为准）`)
  return m[0]
}

/** 只把 `ctx`（宿主投影）换成假对象，函数本体原样执行。 */
function loadSampleTokens(ctx) {
  const context = vm.createContext({ ctx })
  return vm.runInContext(`(${sourceOf('sampleTokens')})`, context, { filename: 'engine.js:sampleTokens' })
}

const USAGE = { uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 10 }
const TOTAL = 100 + 40 + 900 + 10     // 1050：含 cacheRead
const FRESH = 100 + 40 + 10           // 150：不含 cacheRead

function tokenCtx(usageBySid) {
  const sessions = {
    get(id) {
      const key = String(id)
      if (!Object.prototype.hasOwnProperty.call(usageBySid, key) && !String(key).startsWith('s-')) return undefined
      return { id: key, seq: 0, snapshotEvents: () => [] }
    },
  }
  const projections = {
    snapshot(session) {
      const u = usageBySid[String(session && session.id)]
      return u ? { values: { tokenUsage: u } } : { values: {} }
    },
  }
  return { get: (k) => (k === 'sessions' ? sessions : k === 'sessionProjections' ? projections : undefined) }
}

/**
 * 长线假宿主（只做外部边界）：
 *   · startContinuable 点卯后**立即返回**（忠实于 DSH：只保证收件箱收下了，不等这一轮办完）；
 *   · 这一轮何时收工由测试调 finish() 决定 —— 于是「首轮在跑」的窗口是真实存在的；
 *   · sessions 给一份真的会话日志，sessionProjections 给可开关的 tokenUsage 投影。
 */
function makeTokenHost() {
  const logs = new Map()          // sid → events[]
  const listeners = []
  const calls = []
  const state = { usageBySid: {}, projections: true }
  let n = 0
  let msg = 0
  const push = (sid, ev) => {
    const evs = logs.get(sid)
    const e = { ...ev, seq: evs.length + 1, time: Date.now() }
    evs.push(e)
    for (const fn of listeners) { try { fn({ id: sid }, e) } catch { /* ignore */ } }
    return e
  }
  const sessions = {
    get(id) {
      const evs = logs.get(String(id))
      if (!evs) return undefined
      return { id: String(id), get seq() { return evs.length }, snapshotEvents: () => evs.slice() }
    },
  }
  const projections = {
    snapshot(session) {
      if (!state.projections) return { values: {} }
      const u = state.usageBySid[String(session && session.id)]
      return u ? { values: { tokenUsage: u } } : { values: {} }
    },
  }
  const subagents = {
    async startContinuable(spec) {
      const sid = `long-${++n}`
      logs.set(sid, [])
      calls.push({ kind: 'start', sid, label: String(spec.label || '') })
      const mid = `m-${++msg}`
      push(sid, { type: 'user/message', data: { id: mid } })
      return { childId: sid, messageId: mid }
    },
    async sendMessage(_sender, targetId) {
      const sid = String(targetId)
      if (!logs.has(sid)) throw new Error('子 agent 不在朝：' + sid)
      const mid = `m-${++msg}`
      push(sid, { type: 'user/message', data: { id: mid } })
      return mid
    },
    interrupt() { /* 本组不测中止 */ },
    async drainContinuableChildren(_parent, ids) { for (const id of ids || []) logs.delete(String(id)) },
  }
  const ctx = {
    get: (k) => (k === 'subagents' ? subagents : k === 'sessions' ? sessions : k === 'sessionProjections' ? projections : undefined),
    on: (name, fn) => { if (name === 'session/event') listeners.push(fn); return () => { /* 单场测试不注销 */ } },
  }
  const finish = (sid, text = '{"敕令":[{"部":"工部","任务":"离线修河道"}]}') => {
    const evs = logs.get(String(sid))
    if (!evs || evs.some((e) => e.type === 'turn/end')) return
    push(String(sid), { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } })
    push(String(sid), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  }
  const finishAll = () => { for (const sid of [...logs.keys()]) finish(sid) }
  return { ctx, calls, logs, state, finish, finishAll }
}

/** 起一场长线朝议，等「首轮在跑」的窗口（crew 已有点卯 sid、阶段 entry 还没 sid）。 */
async function inFirstRound() {
  const host = makeTokenHost()
  host.state.usageBySid['long-1'] = USAGE
  const engine = createEngine({ ctx: host.ctx, config: testConfig({ longLine: true }), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：修河道',
    parent: { id: 'root' },
    longLine: true,
    taizi: false,
    si: false,
    tokenBudget: 1000000,
  })
  const crew = await waitFor(() => engine.crews(run).find((c) => c.sessionId))
  const entries = [
    ...(run.agents || []), ...(run.ministers || []), ...(run.drafts || []),
    run.censor, run.memorial, run.reconcile,
  ].filter(Boolean)
  return { host, engine, run, crew, entries }
}

/** 收尾：先叫停再放行这一轮，等这一场真正静止（别把引擎计时器留给测试进程）。 */
async function settle(host, engine, run) {
  engine.stop(run.id)
  host.finishAll()
  for (let i = 0; i < 200 && host.logs.size; i++) {
    host.finishAll()
    await sleep(5)
    if (run.endedAt != null) break
  }
  await Promise.resolve(run.done).catch(() => {})
}

// ── 口径单测：total 含 cacheRead、fresh 不含；缺 sid / 缺投影返回 null（不编 0） ──
// 这三条是**对照**：现有 sampleTokens 的四个桶口径本来就对，本组守住它不被 GB-06 的改动带偏。
test('GB06 sampleTokens 口径：total 含 cacheRead、fresh 不含，缺 sid / 缺投影返回 null', () => {
  const sample = loadSampleTokens(tokenCtx({ 's-1': USAGE }))

  const u = sample('s-1')
  assert.equal(u.total, TOTAL, `total 要含 cacheRead（实际 ${u.total}）`)
  assert.equal(u.fresh, FRESH, `fresh 不含 cacheRead（实际 ${u.fresh}）`)
  assert.equal(u.cacheRead, 900, 'cacheRead 要单列')
  assert.equal(u.input, 100)
  assert.equal(u.output, 40)
  assert.equal(u.cacheWrite, 10)

  assert.equal(sample(''), null, '缺 sid 返回 null（不编 0）')
  assert.equal(sample(null), null)
  assert.equal(sample('s-不存在'), null, '会话不在 store 里返回 null')
  assert.equal(loadSampleTokens({ get: () => undefined })('s-1'), null, '宿主没挂投影返回 null')
})

// 若 refreshTokens 只枚举阶段 entry（首轮 entry 还没有 sessionId），本测必失败：采不到任何数。
test('GB06 首轮可见：crew 已有 sid 而阶段台账还没有 sid 时，refreshTokens 也采得到', async (t) => {
  const { host, engine, run, crew, entries } = await inFirstRound()
  t.after(() => settle(host, engine, run))

  // 先坐实这就是「首轮」现场：crew 有 sid，阶段台账里一条都还没有
  assert.equal(entries.some((e) => e.sessionId === crew.sessionId), false,
    '首轮期间阶段台账里还没有这个 sid（这正是采不到的现场）')
  assert.equal(run.tokens.total, 0, '此刻还没人记过账')

  engine.refreshTokens(run)

  assert.equal(run.tokens.total, TOTAL, `首轮就该采到实测用量（实际 ${run.tokens.total}）`)
  assert.equal(run.tokens.fresh, FRESH, 'fresh 口径同步（不含 cacheRead）')
  assert.ok(run.tokens.samples.some((s) => s.sessionId === crew.sessionId), '账要记在这个 crew 的会话上')
  const snap = engine.snapshot(run)
  assert.equal(snap.comptroller.total, TOTAL, '快照要给面板同一个数')
  assert.equal(snap.comptroller.cacheRead, 900, '缓存读要在快照里单列')
})

// 若缺投影时既不记 missing 也不标 unknown（静默记 0），本测必失败。
test('GB06 缺投影：记 missing/unknown（不静默 0），补上投影后 same 场次能如实转正', async (t) => {
  const { host, engine, run, crew } = await inFirstRound()
  t.after(() => settle(host, engine, run))
  host.state.projections = false          // 宿主没挂 tokenUsage 投影

  engine.refreshTokens(run)
  engine.refreshTokens(run)               // 再采一次：同一个会话不得重复记缺

  assert.equal(run.tokens.total, 0, '采不到就不许编数')
  assert.equal(run.tokens.missing, 1, `缺投影要记 missing（同一会话去重，实际 ${run.tokens.missing}）`)
  const missSnap = engine.snapshot(run)
  assert.equal(missSnap.comptroller.sampledAt, null, '一次都没采到 ⇒ sampledAt 为 null（不是 undefined）')
  assert.equal(missSnap.comptroller.unknown, true, '没采到要标 unknown，不能把 0 当成「真的用了 0」')
  assert.equal(missSnap.comptroller.unsampled, 1, '要报「有 1 个会话采不到」')

  host.state.projections = true           // 投影回来了
  engine.refreshTokens(run)

  assert.equal(run.tokens.total, TOTAL, '投影回来就采得到')
  const okSnap = engine.snapshot(run)
  assert.equal(typeof okSnap.comptroller.sampledAt, 'number', '采到要记采样时刻')
  assert.equal(okSnap.comptroller.unknown, false, '采到之后不再是 unknown')
  assert.equal(okSnap.comptroller.unsampled, 0, '这个会话已采到，不再算 unsampled')
  assert.ok(run.tokens.missing >= 1, 'missing 是「采不到的累计」，转正后不清零（审计要看得见曾经采不到）')
  assert.ok(run.tokens.samples.some((s) => s.sessionId === crew.sessionId))
})
