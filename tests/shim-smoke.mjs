// 适配层自测：用假的新版 subagents 服务验证形状映射（不需要 DSH 在跑）
import assert from 'node:assert/strict'
import { adaptSubagents, toModernRequest, hasLegacyApi, hasModernApi } from '../lib/dsh-api-shim.js'

const calls = []
const fakeResult = { output: [{ type: 'text', text: 'ha' }], stopReason: 'completed' }
const fakeDispose = async () => { calls.push(['dispose']) }

const modern = {
  async startActivation(spec) {
    calls.push(['startActivation', spec])
    return {
      childId: 'sess-123',
      messageId: 'msg-9',
      result: Promise.resolve(fakeResult),
      dispose: fakeDispose,
    }
  },
  async sendMessage(sender, targetId, content, options) {
    calls.push(['sendMessage', sender, targetId, content, options])
    return 'mid'
  },
  interrupt(id, authority) { calls.push(['interrupt', id, authority]) },
  async drainChildren(parent, ids) { calls.push(['drainChildren', parent, ids]) },
}

// ── 1. 新服务应被识别为「需要适配」
assert.equal(hasModernApi(modern), true)
assert.equal(hasLegacyApi(modern), false)
const shim = adaptSubagents(modern)
assert.equal(shim.__courtApiShim.adapted, true)

// ── 2. 受限请求必须拒绝，不能以丢弃 toolFilter 换取启动成功
const ac = new AbortController()
const parent = { id: 'parent-1' }
await assert.rejects(() => shim.start('spawn', {
  parent, prompt: [{ type: 'text', text: '拟敕' }], toolFilter: { allow: ['read'] }, agentPreset: '任意名称',
}), { code: 'COURT_TOOL_FILTER_UNSUPPORTED' })
await assert.rejects(() => shim.startContinuable({
  provider: 'spawn', request: { parent, prompt: [], toolFilter: { allow: ['read'] } },
}), { code: 'COURT_TOOL_FILTER_UNSUPPORTED' })
assert.equal(calls.length, 0, '受限请求不得到达宿主')
// 无限制普通请求正向对照：仍正确映射扁平 spec
const handle = await shim.start('spawn', {
  label: '中书省',
  prompt: [{ type: 'text', text: '拟敕' }],
  parent,
  signal: ac.signal,
  persona: '你是中书令。',
  maxDepth: 1,
})
const s1 = calls.at(-1)[1]
assert.equal(s1.provider, 'spawn')
assert.equal(s1.label, '中书省')
assert.equal(s1.delivery, 'caller', 'delivery 必须是 caller（不许把结算通知灌进主会话）')
assert.equal(s1.signal, ac.signal)
assert.equal(s1.parent, parent, 'parent 必须直接挂在 spec 顶层（宿主 spec 是扁平结构）')
assert.equal(s1.maxDepth, 1)
assert.equal(s1.toolFilter, undefined, '无限制正向对照本来就不携带 toolFilter')
assert.equal(s1.request, undefined, '不得再嵌套 request 字段')
// persona 应折进 prompt
assert.match(s1.prompt[0].text, /你是中书令。/, 'persona 应前置进 prompt')
assert.match(s1.prompt[0].text, /拟敕/)
assert.equal(handle.id, 'sess-123')
assert.deepEqual(await handle.result, fakeResult)
await handle.dispose()

// ── 3. 旧 startContinuable(spec) → startActivation，返回 childId/messageId
const cont = await shim.startContinuable({
  provider: 'spawn',
  label: '兵部',
  request: { prompt: [{ type: 'text', text: '攻坚' }], parent },
  signal: ac.signal,
})
const s2 = calls.filter((c) => c[0] === 'startActivation').at(-1)[1]
assert.equal(s2.label, '兵部')
assert.equal(s2.delivery, 'caller')
assert.equal(s2.parent, parent, '扁平 spec 必须带 parent')
assert.equal(s2.request, undefined, '不得再嵌套 request 字段')
assert.equal(cont.childId, 'sess-123')
assert.equal(cont.messageId, 'msg-9')

// ── 4. 旧 drainContinuableChildren：本层立过的 id 走精确 dispose（不整树、不误伤）
const beforeDispose = calls.filter((c) => c[0] === 'dispose').length
const released = await shim.drainContinuableChildren(parent, ['sess-123'])
assert.equal(released, 1, '本层立过的 childId 必须真的被 dispose 掉并计数')
assert.equal(calls.filter((c) => c[0] === 'dispose').length, beforeDispose + 1, '应调用该 activation 的 dispose')
assert.equal(
  calls.filter((c) => c[0] === 'drainChildren').length, 0,
  '本层能精确释放时不得动用宿主 drainChildren（那是别处的子 agent，会误伤）',
)
assert.deepEqual(shim.__courtApiShim.continuableIds(), [], '退班后台账应清空')

// ── 4b. 不是本层立过的 id：原样透传宿主 drainChildren（含其返回值，旧契约不变）
const foreign = await shim.drainContinuableChildren(parent, ['sess-foreign'])
assert.equal(foreign, undefined, '非本层的 id 走宿主 drainChildren：返回值原样透传')
const d = calls.filter((c) => c[0] === 'drainChildren').at(-1)
assert.deepEqual(d[2], ['sess-foreign'], '非本层的 id 才交给宿主 drainChildren')
assert.equal(d[1], parent, 'parent 原样透传')

// ── 5. sendMessage / interrupt 透传
await shim.sendMessage(parent, 'sess-123', [{ type: 'text', text: 'x' }], { signal: ac.signal })
assert.equal(calls.at(-1)[0], 'sendMessage')
shim.interrupt('sess-123', { kind: 'ancestor', agent: parent })
assert.equal(calls.at(-1)[0], 'interrupt')

// ── 6. 旧接口宿主应原样返回（不做包装）
const legacy = {
  async start() { return {} },
  async startContinuable() { return {} },
}
assert.equal(adaptSubagents(legacy), legacy, '旧接口宿主必须原样返回')

// ── 6b. enforcesToolFilter：调用方声明会在 agent/created 落实白名单时才放行，
//        且 toolFilter 只被剔除、其余字段照旧；预留 childId 必须透传到 spec
const enforcer = adaptSubagents(modern, { enforcesToolFilter: true })
const ec = await enforcer.startContinuable({
  provider: 'spawn',
  label: '刑部',
  childId: 'child-fixed-1',
  request: { parent, prompt: [{ type: 'text', text: '按劾' }], toolFilter: { allow: ['read', 'grep'] } },
  signal: ac.signal,
})
const eSpec = calls.filter((c) => c[0] === 'startActivation').at(-1)[1]
assert.equal(eSpec.toolFilter, undefined, 'toolFilter 应从 spec 剔除（由引擎在 agent/created 落实）')
assert.equal(eSpec.childId, 'child-fixed-1', '预留 childId 必须透传到 spec（白名单要靠它认领）')
assert.equal(eSpec.label, '刑部')
assert.equal(eSpec.parent, parent)
assert.equal(ec.childId, 'sess-123')
assert.equal(enforcer.__courtApiShim.enforcesToolFilter, true, '标记应可查')

// ── 6c. 未声明 enforcesToolFilter 时，携 toolFilter 仍然拒绝（默认 fail-closed 不变）
await assert.rejects(() => adaptSubagents(modern).startContinuable({
  provider: 'spawn', request: { parent, prompt: [], toolFilter: { allow: ['read'] } },
}), { code: 'COURT_TOOL_FILTER_UNSUPPORTED' })

// ── 7. 空/未知服务不应炸
assert.equal(adaptSubagents(undefined), undefined)
const weird = { foo: 1 }
assert.equal(adaptSubagents(weird), weird)

// ── 8. 无 persona 时 prompt 不被改动
const r = toModernRequest({ prompt: [{ type: 'text', text: 't' }], parent })
assert.equal(r.prompt.length, 1)
assert.equal(r.prompt[0].text, 't')

console.log('✅ 适配层自测全部通过（11 组断言）')
