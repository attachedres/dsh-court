/**
 * dsh-court × DSH subagents API 兼容层
 * ---------------------------------------------------------------------------
 * 背景：dsh-court v0.12.0 是按**旧版** DSH 的 subagents 接口写的，用到
 *   subagents.start(provider, request)             —— 一次性子 agent
 *   subagents.startContinuable({provider,...})     —— 常任（长线）子 agent
 *   subagents.drainContinuableChildren(parent,ids) —— 退班释放
 * 当前 DSH（2026-11 版）使用：
 *   subagents.startActivation(spec)                —— 立子 agent（本地/外部统一）
 *   subagents.sendMessage / interrupt              —— 签名未变（本来就兼容）
 *   subagents.drainDescendants(parents)            —— 整树 teardown，不能替代定向释放
 *
 * 本文件提供旧名字的兼容外壳；**权限与释放两条底线不放宽**：
 *   · toolFilter —— 宿主 spec 里没有这个字段，但宿主另外给了真正的等价能力：
 *     `agent/created` 事件拿到子 agent 后，用该 agent 作用域的
 *     `ctx.tools.restrict({ allow })` 收窄全局工具面（scoped 工具不受影响），
 *     并用 `ctx.tools.guard(...)` 做单调兜底拒绝。所以默认仍 fail-closed：
 *     调用方必须显式声明它会在 `agent/created` 里落实白名单（enforcesToolFilter），
 *     否则依旧拒绝启动——绝不因为宿主没有 spec 字段就把白名单丢掉。
 *   · 退班 —— 优先按 childId 精确 dispose 本层立过的 activation（宿主
 *     `activation.dispose()` 会 cancel + releaseSlot + 从 resident 摘除）；
 *     只有拿不到的 id 才退回宿主的 drainChildren / 整树清理 / 拒绝。
 *
 * 已核对的类型（来自当前宿主 Inspect subagents 契约）：
 *   SubagentActivation      { childId, name, messageId?, result: Promise<SubagentResult>, dispose() }
 *   SubagentActivationSpec  extends Omit<SubagentStartRequest, 'label' | 'signal'>
 *                           { provider, label, name?, childId?, signal, delivery }
 *   SubagentStartRequest    { cwd?, agentPreset?, label?, prompt, parent, signal,
 *                             agentOptions?, outputSchema?, maxDepth? }
 *   SubagentResult          { output: ContentBlock[], structured?, diagnostic?, stopReason }
 *   AgentOptions            { provider?, model?, reasoningEffort?, maxTokens? }
 */

/** 旧接口原样可用时直接用，不做任何包装 */
export function hasLegacyApi(s) {
  return Boolean(s && typeof s.start === 'function' && typeof s.startContinuable === 'function')
}

/** 新接口是否存在 */
export function hasModernApi(s) {
  return Boolean(s && typeof s.startActivation === 'function')
}

/**
 * 「无限制模式」开关（v0.13 · GB-10）。
 *
 * 与「工具白名单交给引擎落实」（enforcesToolFilter，默认路线）不同，本开关是**下放权限**的
 * 最后手段：子 agent 拿全部工具、退班退回整树清理。
 *   - 只接受字面 true；'true' / 1 / {} 等一律按关闭处理（避免配置写错就静默降级）。
 *   - 关闭时 GB-01/02 的拒绝行为逐字不变（回归由 tests/gb10.test.mjs 守护）。
 */
function unrestrictedOf(options) {
  return Boolean(options && options.unrestrictedSpawn === true)
}

/**
 * 「白名单由引擎落实」声明（v0.13·主机适配）。
 *
 * 现代宿主的 spec 里没有 toolFilter，但它给了真正的等价路径：子 agent 建立时触发
 * `agent/created`，监听者可用 agent 作用域的 `ctx.tools.restrict({ allow })` 收窄工具面。
 * 引擎这样做了，就显式传 true —— 本层便只负责把 toolFilter 从 spec 里剔除，
 * 由引擎在 `agent/created` 里对**同一个 childId** 落实白名单。
 *
 * 不传/传 false 时行为与 v0.12.0 完全一致（携 toolFilter 一律拒绝）。
 */
function enforcesToolFilterOf(options) {
  return Boolean(options && options.enforcesToolFilter === true)
}

/**
 * 把旧形状的 request 转成新接口认的形状。
 * 旧 API 独有、新 API 不认的字段：
 *   persona    —— 旧版由宿主拼进系统提示；新版没有该参数，
 *                 这里折进 prompt 文本（保住「各部拟人」的效果）
 *   toolFilter —— 新版 spec 没有该字段。默认拒绝启动；
 *                 仅在调用方声明会在 `agent/created` 落实白名单（enforcesToolFilter）
 *                 或显式开启「无限制模式」时才剔除该字段继续。
 */
function assertToolFilterSupported(src, options) {
  if (unrestrictedOf(options) || enforcesToolFilterOf(options)) return
  if (src && (typeof src === 'object' || typeof src === 'function') && 'toolFilter' in src) {
    throw Object.assign(new Error('当前宿主 spec 无 toolFilter 字段，且调用方未声明在 agent/created 落实白名单，拒绝启动子 agent（agentPreset 不构成等价证明）。若确实无法在 agent/created 收窄工具面，请显式开启无限制模式（unrestrictedSpawn: true）'), {
      code: 'COURT_TOOL_FILTER_UNSUPPORTED',
    })
  }
}

export function toModernRequest(request, options) {
  const src = request || {}
  assertToolFilterSupported(src, options)
  const out = {}
  for (const [k, v] of Object.entries(src)) {
    if (k === 'label' || k === 'signal' || k === 'persona' || k === 'toolFilter') continue
    out[k] = v
  }
  const persona = typeof src.persona === 'string' ? src.persona.trim() : ''
  if (!persona) return out
  if (Array.isArray(out.prompt) && out.prompt.length > 0) {
    const first = out.prompt[0]
    if (first && first.type === 'text' && typeof first.text === 'string') {
      // 人格只作为任务文本前置，不等价于旧版系统权限或工具限制。
      out.prompt = [{ ...first, text: `${persona}\n\n---\n\n${first.text}` }, ...out.prompt.slice(1)]
    } else {
      out.prompt = [{ type: 'text', text: persona }, ...out.prompt]
    }
  } else {
    out.prompt = [{ type: 'text', text: persona }, ...(Array.isArray(out.prompt) ? out.prompt : [])]
  }
  return out
}

/** 校验「精确释放目标」：非空字符串组成的完整数组（不变） */
function assertDrainIds(ids) {
  if (!Array.isArray(ids) || Array.from({ length: ids.length }, (_, i) => i).some((i) =>
    !Object.prototype.hasOwnProperty.call(ids, i) || typeof ids[i] !== 'string' || ids[i].trim().length === 0)) {
    throw Object.assign(new Error('精确释放目标必须是非空字符串组成的完整数组'), {
      code: 'COURT_INVALID_DRAIN_TARGETS',
    })
  }
}

/** 校验「调用方 Agent」：必须有非空字符串 id（不变） */
function assertDrainParent(parent) {
  if (!parent || typeof parent.id !== 'string' || parent.id.trim().length === 0) {
    throw Object.assign(new Error('精确释放需要具有非空字符串 id 的调用方 Agent'), {
      code: 'COURT_INVALID_DRAIN_PARENT',
    })
  }
}

/**
 * 给宿主 subagents 服务套一层旧接口外壳。
 * @param {object} raw 宿主原服务
 * @param {object} [options]
 * @param {boolean} [options.unrestrictedSpawn] 显式下放权限（子 agent 拿全部工具；退班仍只走精确路径）
 * @param {boolean} [options.enforcesToolFilter] 调用方声明在 agent/created 落实白名单
 * @returns {object} 具备 start / startContinuable / drainContinuableChildren 的服务
 */
export function adaptSubagents(raw, options) {
  if (!raw) return undefined
  if (hasLegacyApi(raw)) return raw // 宿主本来就是旧 API，不折腾
  if (!hasModernApi(raw)) return raw // 不认识的形态：原样返回，交给上层原有判断去报错
  const unrestricted = unrestrictedOf(options)
  const enforced = enforcesToolFilterOf(options)
  // 注：整树清退（drainDescendants）会把 root 永久记进宿主的 closingRoots，
  // 因此**任何模式**下都不用它顶替定向释放；unrestricted 只影响 toolFilter 的宽松度。

  // 旧版没有 delivery 概念，新版有：
  //   'parent' = 子 agent 办完会把「结算通知」注入父会话
  //   'caller' = 结果只回给调用方的 result promise，不打扰父会话
  // 朝堂自己读子会话的事件流取结果，绝不能让结算通知灌进主会话，
  // 否则一场朝议会把几十条子 agent 回报塞进用户对话。故一律 'caller'。
  const DELIVERY = 'caller'

  // 本层立过的长线 activation：childId → { activation, parentId }
  // 只为「按 id 精确退班」服务；拿不到就如实拒绝，不假装退干净。
  const continuable = new Map()

  const buildSpec = ({ provider, label, childId, request, signal }) => ({
    // 宿主的 SubagentActivationSpec 是**扁平**结构：
    //   interface SubagentActivationSpec extends Omit<SubagentStartRequest, 'label' | 'signal'> {
    //     provider, label, name?, childId?, signal, delivery
    //   }
    // 即 prompt / parent / cwd / agentPreset / agentOptions / outputSchema / maxDepth
    // 必须直接挂在 spec 上。早前把整个旧 request 塞进 `request:` 字段，宿主拿不到
    // parent，内部读 parent.id 就抛 "Cannot read properties of undefined (reading 'id')"，
    // 表现为太子/中书「点卯失败」。故此处展开到顶层。
    ...toModernRequest(request, options),
    provider,
    label: label || 'court',
    ...(childId !== undefined ? { childId } : {}),
    signal,
    delivery: DELIVERY,
  })

  /** 记住本层立过的长线 activation（同 id 覆盖前先 dispose，防泄漏） */
  function remember(childId, activation, parentId) {
    const prev = continuable.get(childId)
    if (prev && prev.activation !== activation) {
      try { Promise.resolve(prev.activation.dispose()).catch(() => {}) } catch { /* 已结束 */ }
    }
    continuable.set(childId, { activation, parentId })
  }

  /** 精确 dispose 一批本层的 activation；返回真正退掉的人数 */
  async function disposeOwned(ids) {
    let n = 0
    for (const id of ids) {
      const rec = continuable.get(id)
      if (!rec) continue
      continuable.delete(id)
      try {
        await rec.activation.dispose()
        n += 1
      } catch {
        // dispose 失败：放回台账，交给下一次重试，绝不虚报成功
        continuable.set(id, rec)
      }
    }
    return n
  }

  return {
    /** 旧：一次性子 agent。返回 { id, result, dispose }，id 即 sessionId */
    async start(provider, request) {
      const req = request || {}
      const activation = await raw.startActivation(
        buildSpec({
          provider,
          label: req.label,
          // 调用方预留 childId（宿主本地 backend 支持）：白名单要在 agent/created 里
          // 按 id 认领，所以 id 必须在启动**之前**就定下来。
          childId: req.childId,
          request: req,
          signal: req.signal || new AbortController().signal,
        }),
      )
      return {
        id: String(activation.childId),
        result: activation.result,
        dispose: () => activation.dispose(),
      }
    },

    /** 旧：常任（长线）子 agent。返回 { childId, messageId, result, dispose } */
    async startContinuable(spec) {
      const src = spec || {}
      const activation = await raw.startActivation(
        buildSpec({
          provider: src.provider,
          label: src.label,
          childId: src.childId,
          request: src.request,
          signal: src.signal || new AbortController().signal,
        }),
      )
      const childId = String(activation.childId)
      const parentId = src.request && src.request.parent ? String(src.request.parent.id ?? '') : ''
      remember(childId, activation, parentId)
      return {
        childId,
        messageId: activation.messageId,
        result: activation.result,
        dispose: () => { continuable.delete(childId); return activation.dispose() },
      }
    },

    /**
     * 旧：散场时退班。
     * 顺序：① 本层立过、id 对得上的 activation → 逐个精确 dispose（真正还名额）；
     *       ② 剩下的 id：宿主若真有 drainChildren 就交给它；
     *       ③ 显式无限制模式：退回整树清理并留痕；
     *       ④ 都没有：拒绝（整树 teardown 不等价于指定子集退班）。
     */
    async drainContinuableChildren(parent, ids) {
      assertDrainIds(ids)
      assertDrainParent(parent)
      if (ids.length === 0) return 0

      const parentId = String(parent.id)
      const owned = ids.filter((id) => {
        const rec = continuable.get(id)
        // 只退「本层为这个父 agent 立的」：id 撞上但父不同，说明不是我们该 release 的
        return rec && (!rec.parentId || rec.parentId === parentId)
      })

      // 没有一个是本层立的 —— 完全是宿主的活：原样透传（含数组身份与宿主返回值），
      // 这样「宿主结果原样返回」的旧契约一字不改。
      if (!owned.length) {
        if (typeof raw.drainChildren === 'function') return raw.drainChildren(parent, ids)
        // 绝不用 drainDescendants 顶替：宿主实现会把这个 root 记进 closingRoots，
        // 而那条记录只在 agent/disposed 时清除 —— 一次整树清退就会把**整个会话**
        // 的子 agent 准入永久毒死（实测：此后连 subagent 工具都报
        // "subagent tree ... is draining"，只能换会话或重启恢复）。
        throw Object.assign(new Error(`当前宿主缺少精确释放路径：${ids.length} 个子 agent 不是本层所立（无 activation 句柄）。拒绝以 drainDescendants 整树 teardown 顶替——那会让本会话此后再也拉不起子 agent`), {
          code: 'COURT_EXACT_DRAIN_UNSUPPORTED',
          released: 0,
          remaining: [...ids],
        })
      }

      // 本层的先精确 dispose（真正还名额），剩下的才交给宿主
      let n = await disposeOwned(owned)
      const rest = ids.filter((id) => !owned.includes(id))
      if (!rest.length) return n

      if (typeof raw.drainChildren === 'function') {
        const got = await raw.drainChildren(parent, rest)
        return n + (typeof got === 'number' ? got : 0)
      }
      // 手里能退的已经退了；剩下这些没有精确释放路径 —— 如实拒绝并说明
      throw Object.assign(new Error(`当前宿主缺少精确释放路径：${rest.length} 个子 agent 不是本层所立（无 activation 句柄）。拒绝以 drainDescendants 整树 teardown 顶替——那会让本会话此后再也拉不起子 agent`), {
        code: 'COURT_EXACT_DRAIN_UNSUPPORTED',
        released: n,
        remaining: rest,
      })
    },

    /* 以下两个签名新旧一致，直接透传 */
    sendMessage: (...args) => raw.sendMessage(...args),
    interrupt: (...args) => raw.interrupt(...args),

    /* 公开现代启动入口也执行相同权限检查；普通 spec、this 与返回值保持原样。 */
    startActivation(spec) {
      assertToolFilterSupported(spec, options)
      return raw.startActivation(spec)
    },
    ...(typeof raw.drainChildren === 'function'
      ? { drainChildren: (...args) => raw.drainChildren(...args) }
      : {}),

    /** 供排障：标记这是适配层、以及有损的降级点 */
    __courtApiShim: {
      adapted: true,
      unrestrictedSpawn: unrestricted,
      enforcesToolFilter: enforced,
      /** 本层当前持有句柄、能精确退班的 childId（排障用） */
      continuableIds: () => [...continuable.keys()],
      lossy: unrestricted
        ? ['persona 仅映射为任务文本，不等价于系统权限', 'toolFilter 已被丢弃：子 agent 拿全部工具（无限制模式）']
        : (enforced
          ? ['persona 仅映射为任务文本，不等价于系统权限', 'toolFilter 已从 spec 剔除，由调用方在 agent/created 用 ctx.tools.restrict 落实']
          : ['persona 仅映射为任务文本，不等价于系统权限']),
      rejected: unrestricted || enforced
        ? []
        : ['toolFilter：spec 无该字段，且调用方未声明在 agent/created 落实白名单'],
    },
  }
}
