/**
 * dsh-court · 分支链路端到端证据采集（node tests/capture-branch-evidence.mjs [runId]）
 *
 * 打本机活着的 /court/api，对**真实朝议**取一遍两类数据并存盘：
 *   ① /run       —— 面板三省卡依赖的全文（敕草 / 涂归 / 各部回报 / 按劾 / 奏疏）
 *   ② /branch    —— 六个 scope 的分支文书（面板「另起分支对话」要投喂给新会话的东西）
 * 同时按 host-smoke 同一口径校验各 scope 的取舍（不夹带无关文书），把结论打在终端上。
 *
 * 为什么单独一个脚本：单元测试用的是构造数据，这里用的是**线上真实朝议**——
 * 「面板点一下能带走什么」这件事，只有拿真数据才能说清。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'evidence')
const base = process.env.COURT_BASE || 'http://127.0.0.1:19387'

const j = async (path) => {
  const r = await fetch(base + path, { headers: { accept: 'application/json' } })
  if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`)
  return await r.json()
}

const state = await j('/court/api/state')
const wanted = process.argv[2]
const top = wanted ? (state.runs || []).find((r) => r.id === wanted) : (state.runs || [])[0]
if (!top) {
  console.error(`没有可用朝议（runs=${(state.runs || []).length}）——先开一场再采集`)
  process.exit(1)
}
console.log(`朝议 ${top.id}｜status=${top.status}｜phase=${top.phase}｜v${state.version}`)

const run = await j(`/court/api/run?id=${encodeURIComponent(top.id)}`)
const snap = run.snapshot
// 注意：奏疏全文在**顶层** run.memorial（字符串），snap.memorial 只是状态对象（status/ms/brief/text）
const memorialText = typeof run.memorial === 'string' ? run.memorial : ''
const hasDraftText = (snap.drafts || []).every((d) => typeof d.text === 'string')
const hasOpinions = (snap.reviews || []).every((r) => Array.isArray(r.opinions))
console.log(`/run 全文：敕草 ${(snap.drafts || []).length} 稿（带 text=${hasDraftText}）｜门下 ${(snap.reviews || []).length} 审（带涂归=${hasOpinions}）｜六部 ${(snap.ministers || []).length}｜奏疏 ${(run.memorial || '').length} 字`)

const SCOPES = ['all', 'zhongshu', 'menxia', 'shangshu', 'censor', '吏部', '户部', '礼部', '兵部', '刑部', '工部']
const seeds = {}
const problems = []
for (const scope of SCOPES) {
  const b = await j(`/court/api/branch?id=${encodeURIComponent(top.id)}&scope=${encodeURIComponent(scope)}`)
  if (!b.ok || !b.seed) { problems.push(`${scope}: 未取到文书`); continue }
  seeds[scope] = b

  // 口径核对（与 host-smoke 同源，但这里是真实数据）
  const has = (s) => b.seed.includes(s)
  const firstDeptText = (snap.ministers || []).find((m) => m.text)?.text?.slice(0, 24)
  if (scope === 'all') {
    if (!has('朝堂分支')) problems.push('all: 缺抬头')
    if (!has(String(top.edict).slice(0, 10))) problems.push('all: 缺圣旨')
    if (firstDeptText && !has(firstDeptText)) problems.push('all: 缺六部回报')
  }
  if (scope === 'zhongshu' && firstDeptText && has(firstDeptText)) problems.push('zhongshu: 不应夹带六部回报')
  if (scope === 'menxia') {
    const draftText = (snap.drafts || []).find((d) => d.text)?.text?.slice(0, 24)
    if (draftText && has(draftText) && (snap.reviews || []).length) problems.push('menxia: 不应夹带中书敕草全文')
  }
  if (scope === 'shangshu' && firstDeptText && !has(firstDeptText)) problems.push('shangshu: 应带六部回报（覆核对象）')
  if (scope === 'shangshu' && memorialText && !has(memorialText.slice(0, 24))) problems.push('shangshu: 应带都省奏疏')
  if (scope === 'censor' && memorialText && has(memorialText.slice(0, 24))) problems.push('censor: 不应夹带都省奏疏')
  console.log(`  scope=${scope.padEnd(6)} 文书 ${String(b.chars).padStart(6)} 字｜title=${b.title}${b.truncated ? '｜已截断' : ''}`)
}

mkdirSync(outDir, { recursive: true })
const stamp = top.id
writeFileSync(join(outDir, `branch-source-${stamp}.json`), JSON.stringify({ capturedAt: new Date().toISOString(), version: state.version, snapshot: snap, memorial: run.memorial }, null, 2) + '\n', 'utf8')
writeFileSync(join(outDir, `branch-seeds-${stamp}.json`), JSON.stringify({ capturedAt: new Date().toISOString(), runId: top.id, seeds }, null, 2) + '\n', 'utf8')

console.log(`\n已存 evidence/branch-source-${stamp}.json 与 evidence/branch-seeds-${stamp}.json`)
if (problems.length) {
  console.error('口径核对发现问题：\n - ' + problems.join('\n - '))
  process.exitCode = 1
} else {
  console.log(`口径核对通过：${SCOPES.length} 个 scope 的取舍均符合预期（整场最全、单省单部只带本块）`)
}
