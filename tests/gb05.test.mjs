// GB-05 预算契约与拒绝原子性（离线）
//
// 真实 createEngine + 假宿主边界（tests/court-offline-harness.mjs）。不建真实会话、不写存档、不触网。
//
// 契约（PLAN.md GB-05）：
//   · tokenBudget = 本场**新总限额**（不是累加）；
//   · 传入的预算须为正的有限安全整数；`resume` 的 0 一律拒绝（0 会解除上限，不当「撤限」）；
//   · 先校验后提交：拒绝时 budget / over / adjusts / status 一律不动，且**零启动**（不得开新代）；
//   · 未传预算 ⇒ 沿用旧值；已用已超限 ⇒ 拒绝（账与状态不动）；
//   · 未传预算且未超限 ⇒ 可续办。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createEngine } from '../lib/engine.js'
import { makeHost, sleep, testConfig, waitFor } from './court-offline-harness.mjs'

/** 造一场「已叫停且旧代已静止」的朝议，并按夹具注入内侍监账面（total = 已用）。 */
async function stoppedRun({ budget = 400000, total = 0 } = {}) {
  const host = makeHost()
  const engine = createEngine({ ctx: host.ctx, config: testConfig(), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：核屯田',
    parent: { id: 'root' },
    longLine: false,
    taizi: false,
    si: false,
    tokenBudget: budget,
  })
  engine.stop(run.id)
  host.complete(host.calls[0], '{}')          // 旧代静止（迟到回报不采纳）
  await run.done
  assert.equal(run.status, 'stopped')
  run.tokens.total = total                     // 夹具：模拟内侍监记账后的「已用」
  return { host, engine, run }
}

function ledger(run) {
  return {
    budget: run.tokens.budget,
    over: run.tokens.over,
    warned: run.tokens.warned,
    adjusts: run.tokens.adjusts.length,
    total: run.tokens.total,
    status: run.status,
    state: run.state,
    resumeCount: run.resumeCount,
  }
}

async function cleanup(host, engine, run) {
  engine.stop(run.id)
  for (let i = 0; i < 100 && host.pending.some((p) => !p.done); i++) {
    host.completeAll()
    await sleep(5)
  }
  await Promise.resolve(run.done).catch(() => {})
}

// 若「先改账再校验」——同额续办先清 over/记调额再开跑，本测必失败。
test('GB05 已用 500k／限 400k 同额续办：拒绝且 budget/over/adjusts/status 全不变、零启动', async (t) => {
  const { host, engine, run } = await stoppedRun({ budget: 400000, total: 500000 })
  t.after(() => cleanup(host, engine, run))
  const before = ledger(run)
  const starts = host.calls.length

  const r = engine.resume(run.id, { tokenBudget: 400000 })

  assert.equal(r.ok, false, '同额续办（限额仍低于已用）必须拒绝')
  assert.match(String(r.error), /超限|告匮|不足以覆盖/)
  assert.deepEqual(ledger(run), before, '拒绝时账面与状态一律不得改动')
  assert.equal(host.calls.length, starts, '拒绝时零启动（不得开新代）')
  await sleep(30)
  assert.equal(host.calls.length, starts, '拒绝之后也不得迟到启动')
  assert.equal(run.generation, 1, '没有开新代')
})

// 若非法预算被静默接受（或先按 floor 改账再跑），本测必失败。
for (const [label, value] of [
  ['NaN', NaN],
  ['负数', -400000],
  ['非整数', 400000.5],
  ['0（会解除上限）', 0],
  ['字符串', '400000'],
]) {
  test(`GB05 非法预算 ${label} 拒绝：零启动、账不变`, async (t) => {
    const { host, engine, run } = await stoppedRun({ budget: 400000, total: 100000 })
    t.after(() => cleanup(host, engine, run))
    const before = ledger(run)
    const starts = host.calls.length

    const r = engine.resume(run.id, { tokenBudget: value })

    assert.equal(r.ok, false, `非法预算 ${label} 必须拒绝`)
    assert.match(String(r.error), /正整数|安全整数|tokenBudget/)
    assert.deepEqual(ledger(run), before, '拒绝时账面与状态一律不得改动')
    assert.equal(host.calls.length, starts, '拒绝时零启动')
    await sleep(20)
    assert.equal(host.calls.length, starts, '拒绝之后也不得迟到启动')
  })
}

test('GB05 未传预算且未超限：可以续办并真的开新代', async (t) => {
  const { host, engine, run } = await stoppedRun({ budget: 1000000, total: 100 })
  t.after(() => cleanup(host, engine, run))
  const before = ledger(run)
  const starts = host.calls.length

  const r = engine.resume(run.id, {})

  assert.equal(r.ok, true, `未超限的续办应被接受：${r.error || ''}`)
  await waitFor(() => run.status === 'running' && host.calls.length > starts)
  assert.ok(host.calls.length > starts, '续办要真的开新代')
  assert.equal(run.tokens.budget, before.budget, '未传预算沿用旧限额')
  assert.equal(run.tokens.adjusts.length, before.adjusts, '未传预算不记调额')
})

test('GB05 未传预算但已超限：拒绝且账不变（回归）', async (t) => {
  const { host, engine, run } = await stoppedRun({ budget: 400000, total: 500000 })
  t.after(() => cleanup(host, engine, run))
  const before = ledger(run)
  const starts = host.calls.length

  const r = engine.resume(run.id, {})

  assert.equal(r.ok, false, '已超限且未加限，必须拒绝')
  assert.match(String(r.error), /告匮|超限/)
  assert.deepEqual(ledger(run), before, '拒绝时账面与状态一律不得改动')
  assert.equal(host.calls.length, starts, '拒绝时零启动')
})

test('GB05 加限到已用之上：接受并把限额记为新总限额（含调额历史）', async (t) => {
  const { host, engine, run } = await stoppedRun({ budget: 400000, total: 500000 })
  t.after(() => cleanup(host, engine, run))
  const before = ledger(run)
  const starts = host.calls.length

  const r = engine.resume(run.id, { tokenBudget: 600000 })

  assert.equal(r.ok, true, `加限后续办应被接受：${r.error || ''}`)
  await waitFor(() => run.status === 'running' && host.calls.length > starts)
  assert.equal(run.tokens.budget, 600000, 'tokenBudget = 新总限额（不是累加）')
  assert.equal(run.tokens.adjusts.length, before.adjusts + 1, '加限要记一笔调额历史')
  assert.equal(run.tokens.adjusts.at(-1).before, 400000)
  assert.equal(run.tokens.adjusts.at(-1).after, 600000)
  assert.equal(run.tokens.over, false, '加限后重新勘合：不再标超限')
})
