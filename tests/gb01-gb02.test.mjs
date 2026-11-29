// 离线边界测试：导入真实 shim；VM 原样提取当前 engine 两个函数，非全引擎测试。
// 仅替代宿主 API、计时器及日志/计度边界，不创建会话、不写业务盘、不触网。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { adaptSubagents, toModernRequest } from '../lib/dsh-api-shim.js'

const FILTER_ERROR = 'COURT_TOOL_FILTER_UNSUPPORTED'
const DRAIN_ERROR = 'COURT_EXACT_DRAIN_UNSUPPORTED'
const parent = { id: 'root' }
const prompt = [{ type: 'text', text: '离线任务' }]
function modernBoundary(extra = {}) {
  const calls = []
  const raw = {
    async startActivation(spec) {
      calls.push(spec)
      return { childId: 'child', messageId: 'message', result: Promise.resolve({ output: [], stopReason: 'completed' }), async dispose() {} }
    },
    ...extra,
  }
  return { raw, calls, shim: adaptSubagents(raw) }
}

// 若重新引入静默删除 toolFilter（即使给了 preset），这些测试必须失败。
for (const entry of ['start', 'startContinuable']) {
  for (const preset of [undefined, 'arbitrary-preset']) {
    test(`GB01 ${entry} 携 toolFilter/preset=${preset} 在启动前拒绝`, async () => {
      const { shim, calls } = modernBoundary()
      const request = { parent, prompt, toolFilter: { allow: ['read'] }, ...(preset ? { agentPreset: preset } : {}) }
      const invoke = () => entry === 'start' ? shim.start('spawn', request) : shim.startContinuable({ provider: 'spawn', request })
      await assert.rejects(invoke, { code: FILTER_ERROR })
      assert.equal(calls.length, 0, '受限请求不得到达宿主')
    })
  }
}
test('GB01 转换器也拒绝显式空 toolFilter，不能伪装成无限制请求', () => {
  for (const toolFilter of [null, undefined, {}]) {
    assert.throws(() => toModernRequest({ parent, prompt, toolFilter }), { code: FILTER_ERROR })
  }
})
test('GB01 无限制请求保留扁平 spec、信号、preset 与普通参数', async () => {
  const { shim, calls } = modernBoundary()
  const signal = new AbortController().signal
  const options = { model: 'offline-model' }
  const schema = { type: 'object' }
  const request = { parent, prompt, signal, label: '一次性', persona: '文本人格', cwd: 'C:/offline', agentPreset: 'ordinary', agentOptions: options, outputSchema: schema, maxDepth: 2 }
  const handle = await shim.start('spawn', request)
  const spec = calls[0]
  assert.equal(spec.parent, parent)
  assert.equal(spec.signal, signal)
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.label, '一次性')
  assert.equal(spec.request, undefined)
  assert.equal(spec.cwd, 'C:/offline')
  assert.equal(spec.agentPreset, 'ordinary')
  assert.equal(spec.agentOptions, options)
  assert.equal(spec.outputSchema, schema)
  assert.equal(spec.maxDepth, 2)
  assert.equal(spec.prompt[0].text, '文本人格\n\n---\n\n离线任务')
  assert.equal(prompt[0].text, '离线任务', '不改调用方 prompt')
  assert.equal(handle.id, 'child')
  await shim.startContinuable({ provider: 'spawn', label: '长线', childId: 'reserved', request: { parent, prompt }, signal })
  assert.equal(calls[1].childId, 'reserved')
  assert.equal(calls[1].parent, parent)
  assert.equal(calls[1].signal, signal)
})

const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')
function loadEngineFunction(name, sub, unsandboxedFallback) {
  // 由固定函数声明到同缩进闭括号，原样执行，绝不复制/改写 fallback 逻辑。
  const match = engineSource.match(new RegExp(`^  async function ${name}\\([^]*?^  }$`, 'm'))
  assert.ok(match, `必须找到真实 ${name}`)
  const timers = new Set()
  const notes = []
  const context = {
    resolveSubagents: () => sub,
    cfg: { provider: 'spawn', ministerMaxDepth: 1, stageTimeoutMs: 1000, unsandboxedFallback },
    note: (_run, text) => notes.push(text), errText: (e) => String(e.message),
    AbortController, AbortSignal, stallSeq: 0, now: () => 0,
    setTimeout: () => { const timer = {}; timers.add(timer); return timer },
    clearTimeout: (timer) => timers.delete(timer), childIds: new Set(),
    blocksToText: () => '', accrueTokens: () => {}, sampleTokens: () => ({}),
  }
  const fn = vm.runInNewContext(`(${match[0]})`, context, { filename: `engine.js:${name}` })
  return { fn, notes, timers }
}
const stage = { label: '离线', persona: '文本', task: '任务', allow: ['read'] }
function runFixture() { return { parent, aborts: new Set() } }

// 若 catch 把安全能力错误当成普通失败继续重试，或最终无过滤启动，这些测试必须失败。
for (const name of ['startCrewWithFallback', 'startAgent']) {
  for (const optIn of [false, true]) {
    for (const at of [1, 2]) {
      test(`GB01 真实 ${name} 安全错误发生第${at}档，opt-in=${optIn} 立即中断`, async () => {
        const calls = []
        const securityError = Object.assign(new Error('权限能力缺失'), { code: FILTER_ERROR })
        const reject = async (...args) => {
          calls.push(args)
          throw calls.length === at ? securityError : new Error('普通深度不兼容')
        }
        const { fn, timers } = loadEngineFunction(name, { start: reject, startContinuable: reject }, optIn)
        await assert.rejects(() => fn(runFixture(), stage), (e) => e === securityError)
        assert.equal(calls.length, at, '不允许继续到下一档')
        assert.equal(timers.size, 0, '一次性失败需清理计时器')
      })
    }
  }
  test(`GB01 真实 ${name} 普通深度错误仍保留第二档工具限制`, async () => {
    const requests = []
    const start = async (...args) => {
      const request = name === 'startAgent' ? args[1] : args[0].request
      requests.push(request)
      if (requests.length === 1) throw new Error('普通深度不兼容')
      return { id: 'child', childId: 'child', result: Promise.resolve({ output: [] }), async dispose() {} }
    }
    const { fn } = loadEngineFunction(name, { start, startContinuable: start }, false)
    const out = await fn(runFixture(), stage)
    if (out.finish) await out.finish()
    assert.equal(requests.length, 2)
    assert.equal(requests[0].maxDepth, 1)
    assert.equal(requests[1].maxDepth, undefined)
    assert.deepEqual(Array.from(requests[1].toolFilter.allow), ['read'])
  })
}
test('GB01 legacy 一次性普通错误仅显式 opt-in 才进入第三档', async () => {
  for (const optIn of [false, true]) {
    const requests = []
    const start = async (_provider, request) => { requests.push(request); throw new Error('普通旧宿主拒绝') }
    const { fn, timers } = loadEngineFunction('startAgent', { start }, optIn)
    await assert.rejects(() => fn(runFixture(), stage), /普通旧宿主拒绝/)
    assert.equal(requests.length, optIn ? 3 : 2)
    if (optIn) assert.equal(requests[2].toolFilter, undefined)
    assert.equal(timers.size, 0)
  }
})

// 若退回整树清退、把缺能力报告为成功，或用 dispose 冒充释放，这些测试必须失败。
for (const caller of [{ id: 'root' }, { id: 'member' }]) {
  test(`GB02 ${caller.id} 无精确释放时拒绝，不能整树退班`, async () => {
    let treeCalls = 0
    let disposeCalls = 0
    const { shim } = modernBoundary({
      async drainDescendants() { treeCalls++ },
      async dispose() { disposeCalls++ },
    })
    await assert.rejects(() => shim.drainContinuableChildren(caller, ['court-a', 'court-b']), { code: DRAIN_ERROR })
    assert.equal(treeCalls, 0)
    assert.equal(disposeCalls, 0)
  })
}
test('GB02 连整树 API 都没有仍拒绝，不假报成功', async () => {
  const { shim } = modernBoundary()
  await assert.rejects(() => shim.drainContinuableChildren(parent, ['court-a']), { code: DRAIN_ERROR })
})
// 回归（v0.13·宿主适配）：默认口径下**永远不得**动用 drainDescendants。
// 宿主实现里 drainDescendants(parents) 会把这些 root 记进 closingRoots，且只在
// agent/disposed 时才删——一次整树清退会把整个会话的子 agent 准入永久毒死
//（本机实测：此后连 subagent 工具都报 "subagent tree ... is draining"，
//  开朝当场失败，只能靠新会话或重启恢复）。
test('GB02 默认口径下即使没有精确路径也不得整树清退（会毒死该 root 的准入）', async () => {
  let tree = 0
  const { shim } = modernBoundary({ async drainDescendants() { tree++ } })
  await assert.rejects(() => shim.drainContinuableChildren(parent, ['court-a']), { code: DRAIN_ERROR })
  assert.equal(tree, 0, 'drainDescendants 一旦被调用，这个会话就再也拉不起子 agent')
})
test('GB02 精确释放原样传 parent 与完整 ids，返回宿主结果', async () => {
  const ids = Object.freeze(['court-a', 'court-b'])
  const calls = []
  const receipt = { settled: true }
  const { shim } = modernBoundary({ async drainChildren(...args) { calls.push(args); return receipt } })
  assert.equal(await shim.drainContinuableChildren(parent, ids), receipt)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], parent)
  assert.equal(calls[0][1], ids)
  assert.deepEqual(calls[0][1], ['court-a', 'court-b'])
})
test('GB02 精确宿主释放失败原样传播', async () => {
  const error = new Error('释放失败')
  const { shim } = modernBoundary({ async drainChildren() { throw error } })
  await assert.rejects(() => shim.drainContinuableChildren(parent, ['court-a']), (e) => e === error)
})
test('GB02 空 ids 不调用任何宿主释放 API', async () => {
  let calls = 0
  for (const extra of [{ async drainChildren() { calls++ } }, { async drainDescendants() { calls++ } }, {}]) {
    await modernBoundary(extra).shim.drainContinuableChildren(parent, [])
  }
  assert.equal(calls, 0)
})
test('GB01/GB02 legacy 服务不包装，限制与定向释放参数不变', async () => {
  const calls = []
  const legacy = {
    async start(...args) { calls.push(args) },
    async startContinuable(...args) { calls.push(args) },
    async drainContinuableChildren(...args) { calls.push(args) },
  }
  const shim = adaptSubagents(legacy)
  assert.equal(shim, legacy)
  const request = { parent, prompt, toolFilter: { allow: ['read'] } }
  await shim.start('spawn', request)
  assert.equal(calls[0][1], request)
  const spec = { provider: 'spawn', request }
  await shim.startContinuable(spec)
  assert.equal(calls[1][0], spec)
  const ids = ['court-a']
  await shim.drainContinuableChildren(parent, ids)
  assert.equal(calls[2][0], parent)
  assert.equal(calls[2][1], ids)
})

// 评审追加：公开现代入口不能绕过限制；普通 spec 不得被转换、丢字段或丢 this。
for (const toolFilter of [undefined, null, {}, { allow: ['read'] }]) {
  test(`GB01 公开 startActivation 拒绝 toolFilter=${JSON.stringify(toolFilter)}`, async () => {
    const { shim, calls } = modernBoundary()
    const spec = { provider: 'spawn', parent, prompt, toolFilter, agentPreset: 'arbitrary' }
    await assert.rejects(async () => shim.startActivation(spec), { code: FILTER_ERROR })
    assert.equal(calls.length, 0)
  })
}
test('GB01 公开 startActivation 普通 spec/this/返回对象身份原样保留', () => {
  const spec = Object.freeze({ provider: 'spawn', parent, prompt, label: '现代', delivery: 'parent', name: 'exact' })
  const result = Promise.resolve({ childId: 'exact' })
  let hostCalls = 0
  const raw = {
    startActivation(actual) {
      hostCalls++
      assert.equal(this, raw)
      assert.equal(actual, spec)
      return result
    },
  }
  assert.equal(adaptSubagents(raw).startActivation(spec), result)
  assert.equal(hostCalls, 1)
})

const badTargets = [
  ['undefined', undefined], ['null', null], ['字符串', 'court-a'], ['集合', new Set(['court-a'])],
  ['类数组', { 0: 'court-a', length: 1 }], ['稀疏数组', new Array(1)],
  ['部分稀疏数组', ['court-a', , 'court-b']],
  ['原型补值稀疏数组', Object.setPrototypeOf(new Array(1), Object.assign(Object.create(Array.prototype), { 0: 'court-a' }))],
  ['空串', ['']], ['空白串', [' \t\n']],
  ['null成员', ['court-a', null]], ['undefined成员', [undefined]], ['数字成员', [1]],
  ['对象成员', [{}]], ['数组成员', [['court-a']]],
]
for (const [label, ids] of badTargets) {
  test(`GB02 非法 ids ${label} 在任何宿主调用前拒绝`, async () => {
    let calls = 0
    const { shim } = modernBoundary({ async drainChildren() { calls++ }, async drainDescendants() { calls++ } })
    await assert.rejects(() => shim.drainContinuableChildren(parent, ids), { code: 'COURT_INVALID_DRAIN_TARGETS' })
    assert.equal(calls, 0)
  })
}
for (const badParent of [undefined, null, {}, { id: '' }, { id: ' \t' }, { id: 1 }, 'root']) {
  for (const ids of [[], ['court-a']]) {
    test(`GB02 非法 parent ${JSON.stringify(badParent)} ids长度=${ids.length} 在宿主调用前拒绝`, async () => {
      let calls = 0
      const { shim } = modernBoundary({ async drainChildren() { calls++ }, async drainDescendants() { calls++ } })
      await assert.rejects(() => shim.drainContinuableChildren(badParent, ids), { code: 'COURT_INVALID_DRAIN_PARENT' })
      assert.equal(calls, 0)
    })
  }
}
test('GB02 有效 parent/ids 仅验证非空，不trim改值且保留身份', async () => {
  const exactParent = Object.freeze({ id: ' root ', extra: 'identity' })
  const ids = Object.freeze([' court-a ', 'court-b'])
  let calls = 0
  const { shim } = modernBoundary({ async drainChildren(actualParent, actualIds) {
    calls++
    assert.equal(actualParent, exactParent)
    assert.equal(actualIds, ids)
    assert.equal(actualParent.id, ' root ')
    assert.deepEqual(actualIds, [' court-a ', 'court-b'])
  } })
  await shim.drainContinuableChildren(exactParent, ids)
  assert.equal(calls, 1)
})
