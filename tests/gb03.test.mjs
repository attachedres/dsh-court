// GB-03 释放失败记账（离线）
//
// 只做两件事：
//   ① 从 lib/engine.js **原样提取** releaseCrewKeys / releaseCrews / residentCrews 三个真实函数（VM 里执行，
//      不复制、不改写被测逻辑；行号若因 GB-01/02 补丁偏移，以函数声明文本为准，不写死行号）；
//   ② 把宿主边界（subagents.drainContinuableChildren）、时钟、注记换成假对象。
// 不建会话、不写业务盘、不触网、不调用真实宿主。
//
// 语义要求（PLAN.md GB-03）：releasing / releaseFailed / released 三态；
//   · 释放失败不虚报成功（返回 0），句柄与名额保留（alive 仍 true、resident 不减），记 releaseFailed + 错误；
//   · 失败后可显式重试，重试要**真的再调一次宿主边界**；
//   · 并发/重复释放幂等（同一批只调一次边界）；成功后才清 alive/还名额。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'

const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')

function sourceOf(name) {
  const m = engineSource.match(new RegExp(`^  (?:async )?function ${name}\\([^]*?^  }$`, 'm'))
  assert.ok(m, `必须找到真实的 ${name}（engine.js 可能已因 GB-01/02 补丁偏移行号）`)
  return m[0]
}

/** 单行 `const name = …` 声明（如 crewOf）：整行取出后在 VM 里执行并取回该值。 */
function constLineOf(name) {
  const m = engineSource.match(new RegExp(`^  const ${name} = .*$`, 'm'))
  assert.ok(m, `必须找到真实的 ${name} 声明行`)
  return m[0]
}

/** 把三个真实函数装进同一个 VM 上下文（共用 runs / 假宿主边界），返回可调用句柄。 */
function loadRelease({ parent = { id: 'root' }, drain = true } = {}) {
  const runs = new Map()
  const notes = []
  const progress = []
  const drainCalls = []
  const host = { nextError: null }   // 下一次释放的宿主答案：null = 成功
  const sub = drain
    ? {
        drainContinuableChildren(actualParent, ids) {
          drainCalls.push({ parent: actualParent, ids: [...ids] })
          const err = host.nextError
          host.nextError = null
          return err ? Promise.reject(err) : Promise.resolve({ settled: true })
        },
      }
    : {}   // 宿主没给精确释放能力
  const context = vm.createContext({
    runs,
    now: () => 1000,
    errText: (e) => String((e && (e.message || e.reason || e.code)) || e),
    resolveSubagents: () => sub,
    liveParent: () => parent,
    note: (_run, text) => notes.push(text),
    pushProgress: (_run, p) => progress.push(p),
  })
  const load = (name) => vm.runInContext(`(${sourceOf(name)})`, context, { filename: `engine.js:${name}` })
  const releaseCrewKeys = load('releaseCrewKeys')
  const crewOf = vm.runInContext(`${constLineOf('crewOf')}\n;crewOf`, context, { filename: 'engine.js:crewOf' })
  // retireStaleCrew 会调用这两个真实函数：挂到同一 VM 上下文当全局，供它按名字解析
  context.releaseCrewKeys = releaseCrewKeys
  context.crewOf = crewOf
  return {
    releaseCrewKeys,
    releaseCrews: load('releaseCrews'),
    residentCrews: load('residentCrews'),
    retireStaleCrew: load('retireStaleCrew'),
    mapCrews: load('mapCrews'),
    crewOf,
    runs, notes, progress, drainCalls, host, parent,
  }
}

function crew(key, sessionId) {
  return { key, label: key, sessionId, alive: true, status: 'idle', turns: 1, ms: 0 }
}

function makeRun(h, crewList) {
  const run = { id: 'court-gb03', scene: 'live', status: 'running', crews: new Map(crewList.map((c) => [c.key, c])) }
  h.runs.set(run.id, run)
  return run
}

const releaseError = () => Object.assign(new Error('离线释放失败（宿主 drain 报错）'), { code: 'OFFLINE_DRAIN_FAIL' })

// 若首次释放失败后立刻把 alive 置 false（名额已还、句柄已丢），本组测试必须失败。
test('GB03 releaseCrewKeys 首次失败不虚报成功：resident 不减、记 releaseFailed 与错误', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a')])
  h.host.nextError = releaseError()

  const first = await h.releaseCrewKeys(run, ['工部'], '办毕')

  assert.equal(first, 0, '释放失败必须报 0，不得虚报已释放')
  assert.equal(h.residentCrews(), 1, '释放失败时名额不得减少（resident 仍算它在朝）')
  const c = run.crews.get('工部')
  assert.equal(c.alive, true, '释放失败不得清 alive（句柄保留，可重试）')
  assert.equal(c.releaseState, 'releaseFailed', '失败要落三态里的 releaseFailed')
  assert.match(String(c.releaseError || ''), /离线释放失败/, '失败原因要记在台账上')
  assert.notEqual(c.status, 'released', '失败不得把台账标成 released')
  assert.equal(h.drainCalls.length, 1, '失败也要真的调过一次宿主边界')
  assert.ok(h.notes.some((t) => /退班未净/.test(t)), '失败要留痕（退班未净）')
})

// 若失败后第二次释放不再调用宿主边界（因为 alive 已被置 false 过滤掉），本组测试必须失败。
test('GB03 释放失败后可显式重试：第二次真正再调边界并成功', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a')])
  h.host.nextError = releaseError()
  assert.equal(await h.releaseCrewKeys(run, ['工部'], '办毕'), 0)

  const second = await h.releaseCrewKeys(run, ['工部'], '重试')

  assert.equal(second, 1, '重试成功要如实报 1 名已释放')
  assert.equal(h.drainCalls.length, 2, '重试必须真的再调一次宿主边界（不得靠本地记账冒充成功）')
  assert.deepEqual(h.drainCalls[1].ids, ['child-a'], '重试要带上保留的会话句柄')
  const c = run.crews.get('工部')
  assert.equal(c.releaseState, 'released')
  assert.equal(c.alive, false, '成功后才清 alive')
  assert.equal(c.status, 'released')
  assert.equal(h.residentCrews(), 0, '成功后才还名额')
})

// 若并发重复释放各调一次边界（或第二次报 0/失败），本组测试必须失败。
test('GB03 并发重复释放幂等：同一批只调一次边界，两边拿到同一结果', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a')])

  const [r1, r2] = await Promise.all([
    h.releaseCrewKeys(run, ['工部'], '并发甲'),
    h.releaseCrewKeys(run, ['工部'], '并发乙'),
  ])

  assert.equal(h.drainCalls.length, 1, '并发重复释放只允许调一次宿主边界')
  assert.equal(r1, 1, '先到者如实报 1')
  assert.equal(r2, 1, '后到者复用同一笔结果，不得报 0')
  assert.equal(h.residentCrews(), 0)

  // 已释放后再释放：幂等空转，不再调边界
  assert.equal(await h.releaseCrewKeys(run, ['工部'], '已释放'), 0)
  assert.equal(h.drainCalls.length, 1, '已 released 的不得再调边界')
})

test('GB03 releaseCrews 散场释放失败：不清 alive、不还名额、可重试成功', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('中书省', 'child-b'), crew('门下省', 'child-c')])
  h.host.nextError = releaseError()

  const first = await h.releaseCrews(run, '退朝')
  assert.equal(first, 0, '整场释放失败不得虚报成功')
  assert.equal(h.residentCrews(), 2, '失败时两名都还在朝（名额未还）')
  for (const c of run.crews.values()) {
    assert.equal(c.alive, true)
    assert.equal(c.releaseState, 'releaseFailed')
    assert.match(String(c.releaseError || ''), /离线释放失败/)
  }
  assert.ok(h.notes.some((t) => /退班未净/.test(t)))

  const second = await h.releaseCrews(run, '重试退朝')
  assert.equal(second, 2, '重试成功要报 2 名')
  assert.equal(h.drainCalls.length, 2, '重试要真的再调边界')
  assert.deepEqual(h.drainCalls[1].ids.sort(), ['child-b', 'child-c'])
  assert.equal(h.residentCrews(), 0)
  for (const c of run.crews.values()) {
    assert.equal(c.alive, false)
    assert.equal(c.status, 'released')
    assert.equal(c.releaseState, 'released')
  }
})

// 若散场时把「在途的那一笔」当成整场的结果返回（不再管其余还没释放的人），本测必失败。
test('GB03 散场时并入在途的用毕退班：不重复调边界，也不漏掉其余的人', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a'), crew('中书省', 'child-b')])

  const p1 = h.releaseCrewKeys(run, ['工部'], '办毕')   // 在途：这一笔还没回来
  const p2 = h.releaseCrews(run, '退朝')
  const [r1, r2] = await Promise.all([p1, p2])

  assert.equal(h.drainCalls.length, 2, '工部一笔 + 中书省一笔，共两次边界调用（不重复调在途那笔）')
  assert.deepEqual(h.drainCalls[0].ids, ['child-a'])
  assert.deepEqual(h.drainCalls[1].ids, ['child-b'], '散场不得漏掉还没释放的中书省')
  assert.equal(r1, 1)
  assert.equal(r2, 2, '散场结果要把在途那一笔一并算上（1 + 1）')
  assert.equal(h.residentCrews(), 0, '两名都真退了，名额全还')
})

// 若宿主没有精确释放能力时仍把台账标成 released（假报退干净），本组测试必须失败。
for (const [why, opts] of [
  ['宿主无 drainContinuableChildren', { drain: false }],
  ['拿不到调用方 Agent', { parent: null }],
]) {
  test(`GB03 ${why}：不假报成功，保留句柄待重试`, async () => {
    const h = loadRelease(opts)
    const run = makeRun(h, [crew('工部', 'child-a')])

    const out = await h.releaseCrewKeys(run, ['工部'], '办毕')

    assert.equal(out, 0, '没有能力就不许报「已释放」')
    assert.equal(h.drainCalls.length, 0, '没能力就不该调边界')
    const c = run.crews.get('工部')
    assert.equal(c.alive, true, '没释放成，alive 不得清')
    assert.equal(c.releaseState, 'releaseFailed')
    assert.ok(h.notes.some((t) => /未能释放/.test(t)), '要如实留痕')
    assert.equal(h.residentCrews(), 1, '没释放成，名额仍算它在朝')
  })
}

/* 停滞重开退旧卯（v0.13，纳入 GB-03 三态）：旧口径先 alive=false 再调边界、且吞掉失败——
   失败就等于句柄与名额一起丢。下面两条锁住「成功才清 / 失败保留并可重试」。 */
test('GB03 停滞重开退旧卯成功：旧卯真退班、名额还掉', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a')])

  const out = await h.retireStaleCrew(run, '工部', '工部尚书')

  assert.equal(out, 1, '退班成功要如实报 1 名')
  assert.equal(h.drainCalls.length, 1, '要真的调宿主边界')
  assert.deepEqual(h.drainCalls[0].ids, ['child-a'])
  const c = run.crews.get('工部')
  assert.equal(c.alive, false, '成功后才清 alive')
  assert.equal(c.releaseState, 'released')
  assert.equal(h.residentCrews(), 0, '成功后才还名额')
  assert.equal(h.mapCrews(run).length, 1, '成功退班的旧卯仍作为「已退班」留在原键上（面板看得到）')
  assert.ok(h.notes.some((t) => /已退班（停滞重开/.test(t)))
})

// 若失败后把旧卯的句柄直接丢掉（旧口径 alive=false + 吞错），本测必失败：名额会虚减、散场也无从重试。
test('GB03 停滞重开退旧卯失败：句柄留在退役台账、名额不虚减，散场时按三态再试成功', async () => {
  const h = loadRelease()
  const run = makeRun(h, [crew('工部', 'child-a')])
  h.host.nextError = releaseError()

  const first = await h.retireStaleCrew(run, '工部', '工部尚书')

  assert.equal(first, 0, '退班失败不得虚报')
  assert.equal(h.drainCalls.length, 1, '失败也真的调过一次边界')
  const retired = run.crews.get('工部#retired-child-a')
  assert.ok(retired, '失败时旧卯要挪进退役位（换个键），句柄不许丢')
  assert.equal(retired.alive, true, '没退成，alive 不得清')
  assert.equal(retired.releaseState, 'releaseFailed')
  assert.equal(retired.retired, true)
  assert.equal(run.crews.get('工部'), undefined, '原键腾出来给新卯')
  assert.equal(h.residentCrews(), 1, '名额仍算它在朝（不虚减）')
  assert.equal(h.mapCrews(run).length, 0, '退役位不在面板的「在朝」名单里')
  assert.ok(h.notes.some((t) => /退班未净/.test(t)), '失败要如实留痕')

  // 散场：releaseCrews 遍历整张台账，退役位也要按三态再试一次
  const second = await h.releaseCrews(run, '退朝')
  assert.equal(second, 1, '散场重试要成功')
  assert.equal(h.drainCalls.length, 2, '重试要真的再调边界')
  assert.equal(retired.releaseState, 'released')
  assert.equal(retired.alive, false)
  assert.equal(h.residentCrews(), 0, '真退了才还名额')
})
