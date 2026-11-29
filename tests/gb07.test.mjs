// GB-07 生命周期语义一致（离线）
//
// v0.13 语义变更（本组按此口径断言）：dismiss = **永久终止**，旧口径「stopped 退朝后仍可续」已废。
// 这不是「修 bug 后把测试对齐」：court_control 描述与 README 一直承诺「散朝不可续」，
// 旧行为违背自身承诺，故按 v0.13 口径改语义；要接着办只能重开（reopen）。
//
// 三条口径（PLAN.md GB-07）：
//   ① 散朝不可续：叫停过（stopped）的场次点「退朝」= 收场散班 + 落 dismissed，
//      此后再 resume 必须拒绝（旧口径只散班、状态仍留 stopped，resume 照样拉得起来，
//      与「dismiss 不再续办」的工具说明冲突）；
//   ② 重开显式继承：longLine / rescript / 限额等参数照原场传下去，不回落默认；
//   ③ 原场对象不变：重开只另起一场，不得改写原场的状态、账面与注记。
//   ④ resume 状态白名单：可续办的只有「叫停」；failed / rejected 一律显式拒绝并给专门文案。
//
// 真实 createEngine + 假宿主边界（tests/court-offline-harness.mjs）：不建真实会话、不写存档、不触网。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createEngine } from '../lib/engine.js'
import { makeHost, sleep, testConfig } from './court-offline-harness.mjs'

/** 造一场「已叫停且旧代已静止」的朝议（默认 rescript=human，供重开继承用）。 */
async function stoppedCourt({ rescript = 'human' } = {}) {
  const host = makeHost()
  const engine = createEngine({ ctx: host.ctx, config: testConfig(), log: () => {} })
  const run = await engine.hold({
    edict: '离线圣旨：修河道',
    parent: { id: 'root' },
    longLine: false,
    rescript,
    taizi: false,
    si: false,
    ministries: ['工部'],
    tokenBudget: 800000,
  })
  engine.stop(run.id)
  host.complete(host.calls[0], '{}')          // 旧代静止（迟到回报不采纳）
  await run.done
  assert.equal(run.status, 'stopped')
  return { host, engine, run }
}

/** 收尾：叫停并放行所有挂着的承办，等这一场真正静止。 */
async function settle(host, engine, run) {
  try { engine.stop(run.id) } catch { /* 已结束 */ }
  for (let i = 0; i < 200 && host.pending.some((p) => !p.done); i++) {
    host.completeAll()
    await sleep(5)
  }
  await Promise.resolve(run.done).catch(() => {})
}

// 若 dismiss(stopped) 只散班不改状态（旧口径），本测必失败：resume 会把散朝过的场次又拉起来。
test('GB07 叫停后散朝：状态落 dismissed，resume 必须拒绝（散朝不可续）', async (t) => {
  const { host, engine, run } = await stoppedCourt()
  t.after(() => settle(host, engine, run))

  assert.deepEqual(engine.dismiss(run.id), [run.id], '叫停过的场次点得动「退朝」')
  await engine.releaseOf(run.id)

  assert.equal(run.scene, 'disbanded', '退朝即散场：收成一栏散场条')
  assert.equal(run.status, 'dismissed', '散朝要落 dismissed（留 stopped 就等于「仍可续办」）')
  assert.equal(run.state, 'Cancelled', '散朝要走状态机（Cancelled）')
  assert.ok(run.notes.some((n) => /散朝不可续办|不可续办/.test(n)), '要留痕说清散朝不可续')

  const r = engine.resume(run.id)
  assert.equal(r.ok, false, '散朝过的场次不得再续办')
  assert.ok(String(r.error).includes('散朝'), `拒绝理由要说清是散朝：${r.error}`)
  assert.equal(run.status, 'dismissed', '拒绝不得改状态')

  // 不是死路：要办就重开（另起一场，原场存档不动）
  const re = await engine.reopen(run.id)
  assert.equal(re.ok, true, `重开该能起来：${re.error}`)
  await settle(host, engine, engine.get(re.id))
})

// 若 reopen 不显式传 longLine/rescript，本测必失败：新场回落 cfg 默认（longLine=true、rescript=auto）。
test('GB07 重开显式继承 longLine / rescript / 限额等参数，且原场对象不变', async (t) => {
  const { host, engine, run } = await stoppedCourt({ rescript: 'human' })
  t.after(() => settle(host, engine, run))

  const before = {
    status: run.status, state: run.state, scene: run.scene,
    budget: run.tokens.budget, total: run.tokens.total, notes: run.notes.length,
    longLine: run.longLine, rescriptMode: run.rescriptMode,
    siOn: run.siOn, taiziOn: run.taiziOn,
    reviewRounds: run.reviewRounds, draftCount: run.draftCount,
    ministries: [...run.ministryFilter], edict: run.edict,
  }

  const re = await engine.reopen(run.id)
  assert.equal(re.ok, true, `重开被拒：${re.error}`)
  const next = engine.get(re.id)
  t.after(() => settle(host, engine, next))

  assert.notEqual(next.id, run.id, '重开必须另起一场')
  assert.equal(next.longLine, false, 'longLine 要显式继承（不得回落默认 true）')
  assert.equal(next.rescriptMode, 'human', 'rescript 要显式继承（不得回落 auto）')
  assert.equal(next.tokens.budget, before.budget, '限额要继承（重开默认沿用原场限额）')
  assert.equal(next.siOn, before.siOn, '二十四司开关要继承')
  assert.equal(next.taiziOn, before.taiziOn, '太子分拣开关要继承')
  assert.equal(next.reviewRounds, before.reviewRounds, '审覆轮数要继承')
  assert.equal(next.draftCount, before.draftCount, '敕稿数要继承')
  assert.deepEqual(next.ministryFilter, before.ministries, '限部要继承')
  assert.equal(next.edict, before.edict, '照原旨重开')
  assert.equal(next.reopenOf, run.id, '新场要记血缘')

  // 原场对象不变（重开只读原场）
  assert.equal(run.status, before.status, '原场状态不得被重开改写')
  assert.equal(run.state, before.state, '原场状态机不得被重开改写')
  assert.equal(run.scene, before.scene, '原场散场标记不得被重开改写')
  assert.equal(run.tokens.budget, before.budget, '原场限额不得被重开改写')
  assert.equal(run.tokens.total, before.total, '原场用度不得被重开改写')
  assert.equal(run.notes.length, before.notes, '原场注记不得被重开追加')
  assert.equal(run.longLine, before.longLine)
  assert.equal(run.rescriptMode, before.rescriptMode)
})

// 若 resume 没有明确的状态白名单（failed / rejected 也能被拉起来），本组测试必须失败。
for (const [status, why] of [['rejected', /封驳/], ['failed', /中止/]]) {
  test(`GB07 resume 状态白名单：${status} 显式拒绝且不改账、不开新代`, async (t) => {
    const { host, engine, run } = await stoppedCourt()
    t.after(() => settle(host, engine, run))
    run.status = status                       // 夹具：把这一场摆成对应终态（本组只验白名单口径）

    const r = engine.resume(run.id)
    assert.equal(r.ok, false, `${status} 不得续办`)
    assert.match(String(r.error), why, `拒绝文案要说清原因：${r.error}`)
    assert.equal(run.status, status, '拒绝不得改状态')
    assert.equal(run.generation, 1, '拒绝不得开新代')
    assert.equal(run.tokens.budget, 800000, '拒绝不得改账')
  })
}

// 对照：叫停（stopped）仍是唯一可续办的状态——白名单不许过度拒绝。
test('GB07 resume 白名单对照：stopped 仍可续办（并真的开新代）', async (t) => {
  const { host, engine, run } = await stoppedCourt()
  t.after(() => settle(host, engine, run))

  const r = engine.resume(run.id, { tokenBudget: 2000000 })
  assert.equal(r.ok, true, `叫停的场次该能续办：${r.error}`)
  assert.equal(run.status, 'running', '续办要置 running')
  assert.equal(run.generation, 2, '续办要另开一代')
})
