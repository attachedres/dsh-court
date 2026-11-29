// GB-04 停止/续办代际隔离（离线）
//
// 用真实 createEngine + 假宿主边界（见 tests/court-offline-harness.mjs）：不建真实会话、不写存档、不触网。
// 复现现场：provider 无视 abort（stage 的 await 一直挂着），叫停后**立刻**续办，旧代的迟到回报才到达。
//
// 语义要求（PLAN.md GB-04）：
//   · 每场 run 有 generation；stop 置「已叫停」并等旧代静止；resume 只允许旧代静止后另开一代；
//   · 所有 await 之后要核验代际与取消状态再写回；
//   · 旧代不得改新代的台账（entry）/ endedAt / orders；
//   · 已叫停的场次，stage 的迟到回报不得覆盖取消记录（status / error / 正文）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createEngine } from '../lib/engine.js'
import { DRAFT_JSON, makeHost, sleep, testConfig, waitFor } from './court-offline-harness.mjs'

async function startCourt() {
  const host = makeHost()
  const engine = createEngine({ ctx: host.ctx, config: testConfig(), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：修河道、核屯田',
    parent: { id: 'root' },
    longLine: false,
    taizi: false,
    si: false,
    tokenBudget: 1000000,
  })
  return { host, engine, run }
}

/** 测试收尾：放行所有还挂着的承办，等这一场真正静止（避免测试进程被引擎计时器拖着）。 */
async function settle(host, run) {
  for (let i = 0; i < 200 && host.pending.some((p) => !p.done); i++) {
    host.completeAll()
    await sleep(5)
  }
  await Promise.resolve(run.done).catch(() => {})
}

// 若 stage 在 await 之后不核验取消状态，迟到回报会把「叫停：未及回报即中止」改写成「回报·done」，本测必失败。
test('GB04 叫停后 stage 迟到回报不覆盖取消记录', async (t) => {
  const { host, engine, run } = await startCourt()
  t.after(() => settle(host, run))

  assert.equal(host.calls.length, 1, '中书省拟敕阶段应已派工（provider 挂着不放行）')
  const draft = run.agents[0]
  assert.equal(draft.status, 'running')

  engine.stop(run.id)
  assert.equal(run.status, 'stopped', '叫停后状态应为 stopped（可续办）')
  assert.equal(draft.status, 'error', '叫停应把在办阶段标为中止')
  const cancelled = { status: draft.status, error: draft.error, text: draft.text, endedAt: draft.endedAt }
  assert.ok(cancelled.error, '取消记录要写明中止原因')

  // provider 无视 abort：迟到的回报照旧到达
  host.complete(host.calls[0], DRAFT_JSON)
  await waitFor(() => run.endedAt != null)

  assert.equal(draft.status, 'error', '取消记录不得被迟到回报覆盖（不得变 done/warn）')
  assert.equal(draft.text, '', '取消记录不得被写入迟到回报的正文')
  assert.equal(draft.error, cancelled.error, '取消原因不得被迟到回报覆盖')
  assert.equal(draft.endedAt, cancelled.endedAt, '取消时刻不得被迟到回报覆盖')
  assert.equal(run.status, 'stopped', '旧代收尾不得把已叫停的场次改成别的终态')
  assert.equal(run.orders.length, 0, '迟到回报的敕令不得写进本场（已叫停）')
})

// 若 resume 不等旧代静止就开新代，则旧代与新代同时只有一个阶段在跑会被打破，本测必失败。
test('GB04 叫停后立即续办：旧代静止前不开新代，旧代不写新 entry/endedAt', async (t) => {
  const { host, engine, run } = await startCourt()
  t.after(() => settle(host, run))

  const firstEntry = run.agents[0]
  assert.equal(host.calls.length, 1)
  engine.stop(run.id)

  const r = engine.resume(run.id, { tokenBudget: 2000000 })
  assert.equal(r.ok, true, `续办应被接受：${r.error || ''}`)

  // 旧代还挂在 provider 上：此时不得开新代（活跃 runCourt 只能有一个）
  await sleep(80)
  assert.equal(host.calls.length, 1, '旧代未静止前不得开新代（活跃 runCourt ≤ 1）')
  assert.equal(run.status, 'stopped', '旧代静止前不得先把状态置回 running')
  assert.equal(run.generation, 1, '此时仍属第 1 代')

  // 放行旧代的迟到回报：旧代收尾 → 新代才开
  host.complete(host.calls[0], DRAFT_JSON)
  await waitFor(() => host.calls.length === 2 && run.status === 'running')

  assert.equal(host.stats().maxActive, 1, '任何时刻活跃承办都不得超过 1（活跃 runCourt ≤ 1）')
  assert.equal(run.generation, 2, '续办要另开一代（generation 递增）')
  assert.equal(run.endedAt, null, '新代在办时 endedAt 必须为空（旧代不得写）')
  assert.equal(firstEntry.status, 'error', '旧代不得把取消记录改回完成')
  assert.equal(firstEntry.text, '', '旧代不得把迟到正文写进台账')
  assert.equal(run.orders.length, 0, '旧代不得把迟到敕令写进新代的 orders')
  assert.equal(run.resumeCount, 1, '续办次数记 1 次')
})

// 若排队中的续办不随「再叫停」撤回，旧代一静止就会自动开新代（用户明明又叫停了一次），本测必失败。
test('GB04 续办排队期间又叫停：旧代静止后不得自动开新代', async (t) => {
  const { host, engine, run } = await startCourt()
  t.after(() => settle(host, run))

  engine.stop(run.id)
  const r = engine.resume(run.id, { tokenBudget: 2000000 })
  assert.equal(r.ok, true)
  assert.equal(run.status, 'stopped', '续办排队中，状态仍是已叫停')

  const again = engine.stop(run.id)   // 旧代还挂着时又叫停一次
  assert.deepEqual(again, [run.id], '这次叫停撤回了排队中的续办')
  assert.equal(run.resumeCancelled, true)

  host.complete(host.calls[0], DRAFT_JSON)
  await sleep(150)
  assert.equal(host.calls.length, 1, '叫停已撤回续办：不得开新代')
  assert.equal(run.status, 'stopped', '本场仍应是已叫停（可续办）')
  assert.equal(run.generation, 1, '没有开新代，generation 不变')
})

/* 终审补漏（GB-04）：`stage` 里还有一处 await 没做代际核验——格式补问（v0.12.0）。
   首轮回报缺契约字段 ⇒ `await repairResult(...)` 在途；此时叫停 ⇒ finalizeRunning 已把这条
   entry 标成 error（取消记录）；补问结果迟到返回后，若不在 await 之后核验代际，
   就会继续往下写 entry.text / entry.status='done'，台账出现「status=done + error=叫停」的
   自相矛盾（并随 archiveProjection 落盘）。 */
const REPAIR_JSON = JSON.stringify({
  题本: '离线题本',
  敕令: [{ 编号: '敕-1', 部: '工部', 任务: '修河道', 交付物: 'x.js', 验收: '跑通' }],
})

test('GB04 格式补问在途时叫停：迟到补问结果不得把取消记录改回 done、不得写入正文', async (t) => {
  const host = makeHost()
  // schemaRepair 打开：首轮回报 '{}' 缺「敕令」⇒ 触发一次格式补问（真实 stage 逻辑）
  const engine = createEngine({ ctx: host.ctx, config: testConfig({ schemaRepair: true }), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：核屯田',
    parent: { id: 'root' },
    longLine: false,
    taizi: false,
    si: false,
    tokenBudget: 1000000,
  })
  t.after(() => settle(host, run))

  const entry = run.agents[0]
  assert.ok(entry, '中书省拟敕阶段应有台账 entry')
  assert.equal(host.calls.length, 1, '中书省拟敕应已派工（provider 挂着不放行）')

  host.complete(host.calls[0], '{}')             // 首轮回报：缺契约字段
  await waitFor(() => host.calls.length === 2)   // 补问 agent 已派出（这一笔在途）
  assert.equal(entry.status, 'running', '补问在途时这条 entry 仍在办')

  engine.stop(run.id)
  assert.equal(entry.status, 'error', '叫停应把在办阶段标为中止')
  // 取消记录 = 叫停那一刻台账上的样子（首轮原文 '{}' 已在叫停前落账，这不算「迟到写入」）
  const cancelled = { status: entry.status, error: entry.error, text: entry.text, json: entry.json, endedAt: entry.endedAt }
  assert.ok(cancelled.error, '取消记录要写明中止原因')

  // provider 无视 abort：迟到的补问结果（契约合格）照旧到达
  host.complete(host.calls[1], REPAIR_JSON)
  await waitFor(() => run.endedAt != null)

  assert.equal(entry.status, 'error', '迟到补问不得把取消记录改回 done/warn')
  assert.equal(entry.text, cancelled.text, '迟到补问的正文不得写入台账（取消记录保持叫停那一刻的样子）')
  assert.equal(entry.json, cancelled.json, '迟到补问的 JSON 不得写入台账')
  assert.ok(!JSON.stringify(entry.json || {}).includes('离线题本'), '迟到补问的正文不得混进台账')
  assert.equal(entry.error, cancelled.error, '取消原因不得被迟到补问覆盖')
  assert.equal(entry.endedAt, cancelled.endedAt, '取消时刻不得被迟到补问覆盖')
  assert.equal(entry.schemaRepaired, undefined, '取消之后不得再把「补问成功」记进台账')
  assert.equal(run.status, 'stopped', '旧代收尾不得把已叫停的场次改成别的终态')
})

/* 同类补漏（GB-04）：真实 provider 会**按 abort 拒绝**（AbortError），这条异常不是 courtCancelled。
   若失败路径照旧写 entry.status='error' / entry.error，就会把 finalizeRunning 留下的
   「叫停：未及回报即中止」覆盖成 abort 文案——取消记录同样被迟到方改写。 */
function makeAbortHost() {
  const calls = []
  const subagents = {
    async start(_provider, request) {
      const id = `abort-child-${calls.length + 1}`
      let reject
      const result = new Promise((_res, rej) => { reject = rej })
      const onAbort = () => {
        const e = new Error('This operation was aborted')
        e.name = 'AbortError'
        reject(e)
      }
      try {
        const sig = request && request.signal
        if (sig) {
          if (sig.aborted) onAbort()
          else sig.addEventListener('abort', onAbort, { once: true })
        }
      } catch { /* 信号不可订阅就按不拒绝处理 */ }
      calls.push({ id })
      return { id, result, async dispose() {} }
    },
  }
  return { ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, calls }
}

test('GB04 承办按 abort 拒绝时：失败路径不得覆盖取消记录', async () => {
  const host = makeAbortHost()
  const engine = createEngine({ ctx: host.ctx, config: testConfig(), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：核屯田',
    parent: { id: 'root' },
    longLine: false,
    taizi: false,
    si: false,
    tokenBudget: 1000000,
  })
  const entry = run.agents[0]
  assert.equal(host.calls.length, 1, '中书省拟敕应已派工')

  engine.stop(run.id)                            // abortAll ⇒ provider 以 AbortError 拒绝
  await waitFor(() => run.endedAt != null)
  await Promise.resolve(run.done).catch(() => {})

  assert.equal(entry.status, 'error')
  assert.match(String(entry.error), /叫停|中止/, `取消原因不得被 abort 错误覆盖：${entry.error}`)
  assert.equal(run.status, 'stopped', '旧代收尾不得把已叫停的场次改成别的终态')
})
