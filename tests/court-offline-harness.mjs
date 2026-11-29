// 离线测试夹具（GB-04 / GB-05 共用）
//
// 只替代**外部边界**：宿主的 subagents 服务、时钟节奏与磁盘存档；engine 的业务逻辑一行不复制、
// 不改写。假宿主的 start 返回一个「无视 abort 的延迟结果」——何时放行由测试决定，
// 这正是要复现的现场（provider 忽略 abort ⇒ 旧代的阶段会迟到回报）。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function waitFor(fn, ms = 4000) {
  const deadline = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${String(fn)}`)
    await sleep(5)
  }
}

/** 引擎配置：总开关开、不读写用户家目录、不落存档、关掉停滞扫描、一次性口径。 */
export function testConfig(extra = {}) {
  return {
    enabled: true,
    settings: false,
    archive: false,
    archiveDir: join(mkdtempSync(join(tmpdir(), 'court-gb-offline-')), 'memorials'),
    scanIntervalMs: 0,
    stallThresholdSec: 0,
    stageTimeoutMs: 2000,
    totalTimeoutMs: 30000,
    budgetTickMs: 60000,
    maxStallRetry: 0,
    schemaRepair: false,
    crewLimit: 0,
    si: false,
    taizi: false,
    // 本组只测「阶段 / runCourt 的代际与预算」，长线点卯与退班由 GB-03 覆盖
    longLine: false,
    ...extra,
  }
}

/**
 * 假宿主：subagents.start 只登记一次承办并返回待放行的 result。
 * stats().maxActive = 任何时刻「同时未收工的承办」峰值——活跃 runCourt 多于一个时必然 > 1。
 */
export function makeHost() {
  const calls = []
  const pending = []
  let active = 0
  let maxActive = 0
  const subagents = {
    async start(_provider, request) {
      const id = `child-${calls.length + 1}`
      let resolve
      const result = new Promise((res) => { resolve = res })
      const turn = { id, request, done: false, resolve }
      calls.push(turn)
      pending.push(turn)
      active += 1
      maxActive = Math.max(maxActive, active)
      return { id, result, async dispose() {} }
    },
  }
  const ctx = {
    get(name) { return name === 'subagents' ? subagents : undefined },
    on() { /* 无事件总线：本组不走长线口径 */ },
  }
  const complete = (turn, text, stopReason = 'completed') => {
    if (!turn || turn.done) return
    turn.done = true
    active -= 1
    turn.resolve({ output: [{ type: 'text', text }], stopReason })
  }
  const completeAll = () => { for (const t of pending) complete(t, '{}') }
  return { ctx, calls, pending, complete, completeAll, stats: () => ({ active, maxActive }) }
}

export const DRAFT_JSON = '{"敕令":[{"部":"工部","任务":"离线修河道"}]}'
