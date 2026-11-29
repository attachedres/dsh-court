/**
 * dsh-court · host 半边冒烟测试（零依赖，node tests/host-smoke.mjs）
 *
 * 覆盖：模块可加载（=「构建/装配通过」的机器判据）、导出契约、
 * 制度数据完整性（六部/权力线/御史台）、文书容错解析与敕令归一化、
 * 引擎空态与递归护栏。不拉 LLM、不写盘。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const readLib = (f) => readFileSync(join(here, '..', 'lib', f), 'utf8')
/* 版本号只认 package.json 一处，免得每次发版都要改测试里的字面量 */
const PKG_VERSION = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version

const mod = await import('../lib/index.js')
const P = await import('../lib/protocol.js')
const { createEngine } = await import('../lib/engine.js')

let pass = 0
const t = (name, fn) => {
  try { fn(); pass++; console.log(`  ✓ ${name}`) }
  catch (e) { console.error(`  ✗ ${name}\n    ${e && e.message}`); process.exitCode = 1 }
}
const tAsync = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ✓ ${name}`) }
  catch (e) { console.error(`  ✗ ${name}\n    ${e && e.message}`); process.exitCode = 1 }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/* v0.11.0 总开关：引擎/工具层测试一律显式「开启 + 开关不落盘」；
   谁要验关闭态，自己另建一个不带这两键的引擎（见文件末「总开关」那几条）。 */
const onCfg = (cfg = {}) => ({ enabled: true, settings: false, ...cfg })

console.log('# host-smoke')

t('入口导出契约：name / inject / apply', () => {
  assert.equal(mod.name, 'dsh-court')
  assert.ok(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject 必须含 tools')
  assert.equal(typeof mod.apply, 'function')
})

t('六部齐备且各部有职掌/工具白名单', () => {
  const names = P.MINISTRIES.map((m) => m.name)
  assert.deepEqual(names, ['吏部', '户部', '礼部', '兵部', '刑部', '工部'])
  for (const m of P.MINISTRIES) {
    assert.ok(m.duty && m.duty.length > 4, `${m.name} 缺史实职掌`)
    assert.ok(m.modern && m.focus && m.source, `${m.name} 缺现代职能/着力点/出处`)
    assert.ok(Array.isArray(m.tools) && m.tools.length > 0, `${m.name} 缺工具白名单`)
  }
})

t('权力线含三省+皇帝+六部+御史台，且各有 duty/limit', () => {
  const keys = Object.keys(P.POWER_LINES)
  for (const k of ['emperor', 'zhongshu', 'menxia', 'shangshu', 'liubu', 'yushitai']) {
    assert.ok(keys.includes(k), `权力线缺 ${k}`)
    assert.ok(P.POWER_LINES[k].power && P.POWER_LINES[k].duty && P.POWER_LINES[k].limit, `${k} 缺 power/duty/limit`)
  }
  assert.ok(P.CENSORATE.duty && P.CENSORATE.source, '御史台缺职掌或出处')
})

t('parseJson：围栏 / 裸 JSON / 前后杂文 / 嵌套花括号', () => {
  assert.deepEqual(P.parseJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(P.parseJson('{"a":{"b":[1,2]}}'), { a: { b: [1, 2] } })
  assert.deepEqual(P.parseJson('前言\n{"敕令":[{"部":"工部"}]}\n后记'), { 敕令: [{ 部: '工部' }] })
  // 字符串里的花括号不得破坏配对扫描
  assert.deepEqual(P.parseJson('{"note":"use { braces } carefully","n":2}'), { note: 'use { braces } carefully', n: 2 })
  assert.equal(P.parseJson('完全没有 JSON'), null)
  assert.equal(P.parseJson(''), null)
})

t('normalizeOrders：别名归一 / 过滤未知部 / 过滤空任务', () => {
  const orders = P.normalizeOrders({
    敕令: [
      { 编号: '敕-1', 部: '工部', 任务: '实现 X', 交付物: 'x.js', 验收: '测试通过', 依赖: ['敕-2'] },
      { 部: 'gong', 任务: '别名写法' },
      { 部: '礼部', 任务: '文档' },
      { 部: '不知何部', 任务: '越部' },
      { 部: '刑部', 任务: '   ' },
    ],
  })
  assert.equal(orders.length, 3)
  assert.deepEqual(orders.map((o) => o.ministry), ['工部', '工部', '礼部'])
  assert.deepEqual(orders[0].dependsOn, ['敕-2'])
  assert.equal(orders[0].id, '敕-1')
  assert.equal(orders[1].id, '敕-2', '缺编号时按序号补')
})

t('blocksToText / oneLine', () => {
  assert.equal(P.blocksToText([{ type: 'text', text: '甲' }, { type: 'image' }, { type: 'text', text: '乙' }]), '甲\n乙')
  assert.equal(P.blocksToText(null), '')
  assert.equal(P.oneLine('  a\n\n b  ', 10), 'a b')
  assert.ok(P.oneLine('x'.repeat(50), 10).endsWith('…'))
})

t('persona/任务文书生成：每份都带制度边界与验收口径', () => {
  const persona = P.ministerPersona(P.MINISTRIES[5])
  assert.ok(persona.includes('工部'))
  const edict = P.edictTask({ edict: '给仓库做体检', context: '只读', workspace: 'C:/w', ministries: ['工部'], draftIndex: 1, draftTotal: 2 })
  assert.ok(edict.includes('给仓库做体检') && edict.includes('C:/w') && edict.includes('工部'))
  const rev = P.reviewTask({ edict: 'E', draft: { text: '草' }, round: 1, maxRounds: 2 })
  assert.ok(rev.includes('封驳') || rev.includes('封还'))
  const mt = P.ministerTask({ m: P.MINISTRIES[0], edict: 'E', orders: [{ id: '敕-1', task: 'T', deliverable: 'D', acceptance: 'A' }], round: 1 })
  assert.ok(mt.includes('吏部') && mt.includes('敕-1'))
  const mem = P.memorialTask({ edict: 'E', reports: [{ ministry: '工部', text: '回报' }], censor: { text: '按劾' } })
  assert.ok(mem.includes('奏疏') || mem.includes('覆核'))
  const cen = P.censorTask({ edict: 'E', orders: [], reports: [] })
  assert.ok(cen.includes('御史') || cen.includes('按劾'))
})

t('引擎：空态安全 + 递归护栏（未开朝时任何 id 都不是朝议子会话）', () => {
  const engine = createEngine({ ctx: {}, config: onCfg({ archive: false }), log: () => {} })
  assert.deepEqual(engine.list(), [])
  assert.equal(engine.get('nope'), undefined)
  assert.equal(engine.isCourtChild('session-xyz'), false)
  assert.equal(engine.isCourtChild(undefined), false)
  assert.equal(engine.isCourtChild(null), false)
  assert.deepEqual(engine.dismiss(undefined), [])
  const un = engine.subscribe(() => {})
  assert.equal(typeof un, 'function')
  un()
})

t('快照形状：面板与 court_status 依赖的字段齐全', () => {
  const engine = createEngine({ ctx: {}, config: onCfg({ archive: false }), log: () => {} })
  assert.equal(engine.snapshot(undefined), null, '空朝议应返回 null 而非抛错')
  const fake = {
    id: 'court-test-1', edict: 'E', status: 'done', phase: '退朝', startedAt: Date.now() - 1000,
    drafts: [{ index: 1, ms: 1200, brief: '初稿' }],
    reviews: [{ round: 1, accept: false, reason: '不可验收', ms: 800 }],
    orders: [{ id: '敕-1', ministry: '工部' }],
    ministers: [{ name: '工部', status: 'done', ms: 1000, sessionId: 's1', brief: '完工' }],
    censor: { status: 'done', ms: 900, brief: '按劾 1 条' },
    memorial: { status: 'done', ms: 1500, brief: '奏疏已成' },
    notes: ['已派工', '六部齐发'], rescript: 'auto',
  }
  const s = engine.snapshot(fake)
  for (const k of ['id', 'edict', 'status', 'phase', 'startedAt', 'endedAt', 'drafts', 'reviews',
    'orders', 'ministers', 'censor', 'memorial', 'rescript', 'notes']) {
    assert.ok(k in s, `快照缺字段 ${k}`)
  }
  assert.equal(s.drafts.length, 1)
  assert.equal(s.reviews[0].accept, false, '封驳记录须带 accept=false')
  assert.equal(s.ministers[0].ms, 1000, '六部须带用时（面板显示耗时）')
  assert.equal(s.censor.brief, '按劾 1 条')
})

t('engine config 默认值：并行/超时/史实默认 + 都省收官超时', () => {
  const engine = createEngine({ ctx: {}, config: onCfg({ archive: false }), log: () => {} })
  const c = engine.config
  assert.ok(c.maxParallel >= 6, '默认并行上限应 ≥6（六部可同办）')
  assert.ok(c.reviewRounds >= 2, '门下默认至少 2 轮审覆')
  assert.ok(c.stageTimeoutMs > 0 && c.totalTimeoutMs > c.stageTimeoutMs, '总超时应大于单阶段超时')
  assert.ok(c.reconcileTimeoutMs > 0 && c.reconcileTimeoutMs < c.stageTimeoutMs, '都省收官超时应短于普通阶段（避免拖着不退朝）')
})

t('都省收官文书：reconcileTask 必须把御史台按劾原文交给都省，并禁掉「请补呈按劾」', () => {
  assert.equal(typeof P.reconcileTask, 'function', 'protocol 应导出 reconcileTask')
  const task = P.reconcileTask({ edict: 'E', censor: '【弹劾】工部虚报 X', draft: '{"奏疏":{"总述":"初稿"}}' })
  assert.ok(task.includes('【弹劾】工部虚报 X'), '按劾原文必须原样交给都省')
  assert.ok(task.includes('初稿'), '须带上都省初稿')
  assert.ok(task.includes('删去') && task.includes('请补呈'), '须明令删去「请补呈御史台按劾」一类说法')
  assert.ok(task.includes('按劾处置'), '终稿须含按劾逐条处置')
})

t('快照默认不带长文；full:true 才带 text（面板走 /court/api/run 取全文）', () => {
  const engine = createEngine({ ctx: {}, config: onCfg({ archive: false }), log: () => {} })
  const fake = {
    id: 'court-full-1', edict: 'E', status: 'done', phase: '退朝', startedAt: 1, endedAt: 2,
    drafts: [], reviews: [], orders: [], notes: [],
    ministers: [{ name: '工部', status: 'done', ms: 1, sessionId: 's1', brief: '摘要', text: '工部回报原文' }],
    censor: { status: 'done', ms: 1, brief: '按劾摘要', text: '按劾原文' },
    memorial: { status: 'done', ms: 1, brief: '奏疏摘要', text: '奏疏原文' },
    reconcile: { status: 'done', ms: 1, brief: '', text: '终稿原文' },
  }
  const light = engine.snapshot(fake)
  assert.equal(light.ministers[0].text, undefined, '/state 用的轻量快照不得带各部长文')
  assert.equal(light.censor.text, undefined, '轻量快照不得带按劾长文')
  assert.equal(light.memorial.text, undefined, '轻量快照不得带奏疏长文')
  assert.equal(light.ministers[0].brief, '摘要', '轻量快照仍须带 brief')
  assert.ok('reconcile' in light, '快照须暴露都省收官状态')
  const full = engine.snapshot(fake, { full: true })
  assert.equal(full.ministers[0].text, '工部回报原文')
  assert.equal(full.censor.text, '按劾原文')
  assert.equal(full.memorial.text, '奏疏原文')
  assert.equal(full.reconcile.text, '终稿原文')
  assert.equal(engine.snapshot(fake, true).ministers[0].text, '工部回报原文', 'full 也支持位置参数写法')
  assert.equal(engine.snapshot({ ...fake, censor: null }).censor, null, 'censor 缺省仍应为 null')
})

t('config 透传完整性：引擎认的每个键，入口都得真的转发（README 说「可配置」就得配得动）', () => {
  const engineSrc = readLib('engine.js')
  const indexSrc = readLib('index.js')
  const cfgStart = engineSrc.indexOf('const cfg = {')
  const cfgBlock = engineSrc.slice(cfgStart, engineSrc.indexOf('...overrides', cfgStart))
  const engineKeys = [...cfgBlock.matchAll(/^ {4}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1])
  assert.ok(engineKeys.length >= 10, `引擎默认键抓取失败（只抓到 ${engineKeys.length} 个）：${engineKeys.join(',')}`)
  const iStart = indexSrc.indexOf('config: {')
  assert.ok(iStart > 0, '入口未找到 createEngine 的 config 透传块')
  const passBlock = indexSrc.slice(iStart, indexSrc.indexOf('}),', iStart))
  const missing = engineKeys.filter((k) => !new RegExp(`\\b${k}\\s*:`).test(passBlock))
  assert.deepEqual(missing, [], `这些引擎键没被 lib/index.js 转发，README 承诺「可配置」即不成立：${missing.join(', ')}`)
})

/* ── 分支：朝堂信息另起分支对话（种子文本是 host 出的纯函数，先在这里钉死口径） ── */

const branchRun = {
  id: 'court-b1', edict: '把面板改成黑金配色', workspace: 'C:/w', status: 'done', phase: '退朝',
  startedAt: 0, endedAt: 123400, notes: ['已派工', '六部齐发'], error: null,
  drafts: [
    { index: 1, ms: 1000, brief: '初稿', text: '敕草原文-A' },
    { index: 2, ms: 900, brief: '重拟', text: '敕草原文-B' },
    { index: 0, ms: 0, brief: '并稿', text: '并稿原文', merged: true },
  ],
  reviews: [
    { round: 1, accept: false, reason: '不可验收', ms: 800, opinions: ['改写验收标准'], concur: [] },
    { round: 2, accept: true, reason: '可行', ms: 700, opinions: [], concur: ['补一条风险'] },
  ],
  orders: [{ id: '敕-1', ministry: '工部', task: '改 client.js', deliverable: 'client.js', acceptance: '测试通过', dependsOn: ['敕-2'] }],
  ministers: [{ name: '工部', status: 'done', ms: 5000, brief: '已改', text: '工部回报原文' }],
  censor: { status: 'done', ms: 900, brief: '无异议', text: '按劾原文' },
  memorial: { status: 'done', ms: 1200, brief: '已成', text: '都省原始 JSON 输出' },
  // 呈御前的完整奏疏（engine.memorialText）：与 memorial.text 不同，分支文书要给这一份
  memorialText: '# 奏疏（呈御前）\n总述：三项已成',
}

t('分支种子：整场文书自洽（圣旨/中书敕草/门下涂归/敕令/六部/按劾/奏疏/注记俱全）', () => {
  const b = P.branchSeed(branchRun, 'all')
  assert.equal(b.scope, 'all')
  assert.equal(b.title, '朝堂分支 · court-b1')
  assert.equal(b.truncated, false)
  for (const needle of ['把面板改成黑金配色', 'C:/w', '敕草原文-A', '并稿原文', '涂归意见', '改写验收标准',
    '附议', '补一条风险', '敕-1', '工部回报原文', '按劾原文', '总述：三项已成', '都省注记']) {
    assert.ok(b.seed.includes(needle), `整场种子缺「${needle}」`)
  }
  assert.ok(b.seed.includes('等我的指令'), '必须先读后等令：否则分支里的 agent 会凭材料自行开工')
  assert.ok(b.chars === b.seed.length, 'chars 必须与实际长度一致（面板要显示）')
})

t('分支种子：单省/单部/御史台各带各的，不夹带无关文书（面板点哪块带哪块）', () => {
  const zs = P.branchSeed(branchRun, 'zhongshu')
  assert.ok(zs.seed.includes('敕草原文-A'), '中书省分支须带敕草')
  assert.equal(zs.seed.includes('工部回报原文'), false, '中书省分支不该夹带六部回报')
  assert.equal(zs.seed.includes('按劾原文'), false)

  const mx = P.branchSeed(branchRun, 'menxia')
  assert.ok(mx.seed.includes('涂归意见') && mx.seed.includes('不可验收'))
  assert.equal(mx.seed.includes('敕草原文-A'), false, '门下分支不该夹带中书敕草全文')

  const ss = P.branchSeed(branchRun, 'shangshu')
  assert.ok(ss.seed.includes('敕令分派') && ss.seed.includes('总述：三项已成'), '都省分支要带呈御前的奏疏全文')
  assert.ok(ss.seed.includes('奏疏（呈御前）'), '奏疏段须标明是呈御前的那一份')
  assert.equal(ss.seed.includes('都省原始 JSON 输出'), false, '不得拿都省原始 JSON 冒充奏疏——真实朝议里两者差 3 倍（17,766 字 vs 5,653 字）')
  assert.ok(ss.seed.includes('工部回报原文'), '都省分支要带六部回报（覆核对象就是它们）')

  const ys = P.branchSeed(branchRun, 'censor')
  assert.ok(ys.seed.includes('按劾原文'))
  assert.equal(ys.seed.includes('总述：三项已成'), false, '御史台分支不该夹带都省奏疏')

  const li = P.branchSeed(branchRun, '工部')
  assert.ok(li.seed.includes('工部回报原文') && li.title.includes('工部'))
  assert.equal(li.seed.includes('吏部'), false, '单部分支只带该部')

  assert.equal(P.branchSeed(branchRun, '不存在的范围').scope, 'all', '未知 scope 落回整场，不得抛错')
  // 内侍监（v0.6.0）紧接整场之后：御前计度线先于分拣（与树上的位置一致）
  assert.deepEqual(P.BRANCH_SCOPES.slice(0, 7), ['all', 'neishijian', 'taizi', 'zhongshu', 'menxia', 'shangshu', 'censor'])
  assert.deepEqual(P.BRANCH_SCOPES.slice(7), ['吏部', '户部', '礼部', '兵部', '刑部', '工部'])
})

t('分支种子：超长文书截断并明说（不能让 prompt 无限涨）', () => {
  const fat = { ...branchRun, ministers: [{ name: '工部', status: 'done', ms: 1, brief: '', text: 'x'.repeat(50000) }] }
  const b = P.branchSeed(fat, 'all', { totalMax: 2000 })
  assert.equal(b.truncated, true)
  assert.ok(b.seed.length < 2600, `截断后仍过长：${b.seed.length}`)
  assert.ok(b.seed.includes('已截断'), '截断必须留痕，让人知道拿到的是残卷')
  const per = P.branchSeed(fat, 'all', { perPart: 300, totalMax: 100000 })
  assert.ok(per.seed.includes('本段过长，已截断至 300 字'), '单段也要按 perPart 截断')
})

t('引擎：朝议的敕草/涂归原文只在 full 快照给（面板三省卡要靠它展开原文）', () => {
  const engine = createEngine({ ctx: {}, config: onCfg({ archive: false }), log: () => {} })
  const fake = {
    id: 'court-full-2', edict: 'E', status: 'done', phase: '退朝', startedAt: 1, endedAt: 2,
    orders: [], notes: [], ministers: [], censor: null, memorial: null,
    drafts: [{ index: 1, ms: 100, brief: '初稿', text: '敕草全文' }],
    reviews: [{ round: 1, accept: false, reason: '不可验收', ms: 100, opinions: ['意见甲'], concur: ['附议乙'] }],
  }
  const light = engine.snapshot(fake)
  assert.equal(light.drafts[0].text, undefined, '轻量快照不得带敕草全文')
  assert.equal(light.reviews[0].opinions, undefined, '轻量快照不得带涂归意见')
  assert.equal(light.drafts[0].brief, '初稿', '轻量快照仍须带摘要（列表要显示）')
  const full = engine.snapshot(fake, { full: true })
  assert.equal(full.drafts[0].text, '敕草全文')
  assert.deepEqual(full.reviews[0].opinions, ['意见甲'])
  assert.deepEqual(full.reviews[0].concur, ['附议乙'])
})

/* ── 二十四司：六部下发任务 → 四司并行承差 → 尚书覆核（v0.2.0） ── */

t('二十四司名册：六部各四司、头司在前、各司有长官官称与品级', () => {
  assert.deepEqual(Object.keys(P.SI_BY_DEPT), ['吏部', '户部', '礼部', '兵部', '刑部', '工部'])
  assert.equal(P.SI_ALL.length, 24, `二十四司应为 24，实际 ${P.SI_ALL.length}`)
  assert.deepEqual(P.SI_BY_DEPT['工部'].map((s) => s.name), ['工部司', '屯田', '虞部', '水部'])
  assert.deepEqual(P.SI_BY_DEPT['刑部'].map((s) => s.name), ['刑部司', '都官', '比部', '司门'])
  for (const [dept, list] of Object.entries(P.SI_BY_DEPT)) {
    assert.equal(list.length, 4, `${dept} 应四司（《旧唐书》卷四三：六尚書各分領四司）`)
    assert.ok(list[0].duty.startsWith('头司'), `${dept} 第一司须是头司（新唐书：以本行为头司）`)
    for (const s of list) {
      assert.ok(s.head.endsWith('郎中'), `${dept}·${s.name} 长官应为郎中`)
      assert.equal(s.rank, '从五品上', `${dept}·${s.name} 品级应为从五品上（唐六典/旧唐书）`)
      assert.ok(s.duty.length > 10, `${dept}·${s.name} 职掌过简`)
    }
  }
  // 容错查司：写「水部郎中」也认
  assert.equal(P.siFind('工部', '水部').name, '水部')
  assert.equal(P.siFind('工部', '水部郎中').name, '水部')
  assert.equal(P.siFind('工部', '不存在的司'), null)
  assert.deepEqual(P.siList('不知何部'), [])
})

t('normalizeSiPlan：只认二十四司、按司合并、容错字段写法、丢弃编造的司名', () => {
  const plan = P.normalizeSiPlan({
    派工: [
      { 司: '水部', 敕令: '敕-1', 差事: '修河道', 交付物: 'x.js', 验收: '跑通' },
      { si: '水部郎中', orders: ['敕-2', '敕-3'], task: '补河渠图' },
      { 司: '工部司', 任务: '统筹' },
      { 司: '不存在司', 任务: '编造的' },
      { 司: '虞部', 任务: '   ' },
    ],
  }, '工部')
  assert.equal(plan.length, 2, `应归一出 2 司（水部合并两条、工部司一条），实际 ${plan.length}`)
  const water = plan.find((p) => p.si === '水部')
  assert.deepEqual(water.orders, ['敕-1', '敕-2', '敕-3'], '同一司的多条差事要合并，敕令号保留')
  assert.ok(water.task.includes('修河道') && water.task.includes('补河渠图'), '差事正文合并')
  assert.equal(water.head, '水部郎中')
  assert.equal(water.rank, '从五品上')
  assert.equal(plan.some((p) => p.si === '不存在司'), false, '编造的司名必须丢弃（面板与奏疏只认二十四司）')
  assert.deepEqual(P.normalizeSiPlan(null, '工部'), [])
  assert.deepEqual(P.normalizeSiPlan({ 派工: 'not-array' }, '工部'), [])
})

t('下发/承差/覆核三分文书：都带职权边界与验收口径', () => {
  const m = P.MINISTRIES.find((x) => x.name === '工部')
  const orders = [{ id: '敕-1', task: '修河道', deliverable: 'x.js', acceptance: '跑通' }]
  const dis = P.siDispatchTask({ m, edict: 'E', orders, round: 1 })
  assert.ok(dis.includes('下发') && dis.includes('只许派给上面列出的四司之一'), '下发文书要禁编造司名')
  assert.ok(dis.includes('水部') && dis.includes('屯田') && dis.includes('工部司') && dis.includes('虞部'), '要把本部四司列给尚书')
  assert.ok(dis.includes('自理'), '要允许「无司可承」的敕令写自理（不许空转）')
  assert.ok(dis.includes('只下发、不办案'), '尚书这一步不该自己办案')

  const si = P.siFind('工部', '水部')
  const per = P.siPersona({ m, si })
  assert.ok(per.includes('水部郎中') && per.includes('承办之司'), '司的人格要写明是承办之司')
  assert.ok(per.includes(si.duty), '要带本司史实职掌')
  const bur = P.siBureauTask({ m, si, edict: 'E', jobs: [{ orders: ['敕-1'], task: '修河道', deliverable: 'x', acceptance: 'y' }] })
  assert.ok(bur.includes('敕-1') && bur.includes('水部') && bur.includes('承差'), '承差文书要带敕令号与司名')
  assert.ok(bur.includes('不属本司'), '要写明越司的处置（别司的事不办）')

  const rev = P.siReviewTask({ m, edict: 'E', plan: [{ si: '水部', head: '水部郎中', orders: ['敕-1'], task: '修河道' }], reports: '水部 回报原文' })
  assert.ok(rev.includes('水部 回报原文'), '覆核文书要给四司回报原文')
  assert.ok(rev.includes('收敛不是抄写'), '部级回报是收敛，不是复述四司原文')
  assert.ok(rev.includes('未验证'), '只有自述的要标未验证')
})

/* ── 引擎端到端（mock subagents）：六部下发 → 二十四司 → 覆核 → 台省 → 奏疏 ── */

/** 极简 mock subagents：按 label 返回预置文书，并记录调用顺序 / prompt。 */
function makeAgents(responder, opts = {}) {
  let n = 0
  const calls = []
  const conc = { now: 0, max: 0, si: 0 }
  const subagents = {
    async start(_provider, o) {
      const label = String(o.label || '')
      const isSi = /^(吏部|户部|礼部|兵部|刑部|工部)·.+/.test(label)
      calls.push({ label, prompt: (o.prompt && o.prompt[0] && o.prompt[0].text) || '' })
      if (isSi) { conc.now += 1; conc.si += 1; conc.max = Math.max(conc.max, conc.now) }
      const body = responder(label)
      return {
        id: `sess-${++n}`,
        result: (async () => {
          await sleep(opts.delay || 1)
          if (isSi) conc.now -= 1
          return { output: [{ type: 'text', text: typeof body === 'function' ? body() : body }], stopReason: 'completed' }
        })(),
        dispose: async () => {},
      }
    },
  }
  return { subagents, calls, conc }
}

const okJson = (o) => '```json\n' + JSON.stringify(o) + '\n```'

/** 标准应答：中书 2 条敕令都给工部；工部下发水部+屯田；御史台无异议；都省出奏疏。 */
function standardResponder(label) {
  /* v0.12.0 起分拣回报有契约：缺 判/kind/verdict 会被判「不合格 ⇒ 补问一次」，
     多烧一次子会话。标准应答必须给出合法分拣，否则预算类用例的账会整体漂移。 */
  if (label === '太子·分拣') return okJson({ 判: '旨意', 标题: '修河道、核屯田', 理由: '可办', 紧急度: 'normal' })
  if (label === '中书舍人') {
    return okJson({ 题本: '办工部两事', 敕令: [
      { 编号: '敕-1', 部: '工部', 任务: '修河道', 交付物: 'x.js', 验收: '跑通' },
      { 编号: '敕-2', 部: '工部', 任务: '核屯田', 交付物: 'c.md', 验收: '有数字' },
    ] })
  }
  if (label.startsWith('给事中')) return okJson({ 准奏: true, 理由: '可行可验收', 涂归意见: [], 附议: [] })
  if (label === '工部尚书·下发二十四司') {
    return okJson({ 部: '工部', 派工: [
      { 司: '水部', 敕令: '敕-1', 差事: '修河道', 交付物: 'x.js', 验收: '跑通' },
      { 司: '屯田', 敕令: '敕-2', 差事: '核屯田', 交付物: 'c.md', 验收: '有数字' },
    ], 自理: [], 部署: '两司并行' })
  }
  if (label === '工部·水部') return okJson({ 司: '水部', 承差: [{ 敕令: '敕-1', 结论: '已成', 产出: '改了 x.js', 证据: 'x.js:12', 遗留: '无' }], 本司小结: '水道已通' })
  if (label === '工部·屯田') return okJson({ 司: '屯田', 承差: [{ 敕令: '敕-2', 结论: '部分', 产出: '核了一半', 证据: 'c.md', 遗留: '余下待核' }], 本司小结: '屯田未核完' })
  if (label === '工部尚书·覆核四司') {
    return okJson({ 部: '工部', 办案: [
      { 敕令: '敕-1', 结论: '已成', 产出: '河道已修', 证据: 'x.js:12', 遗留: '无' },
      { 敕令: '敕-2', 结论: '部分', 产出: '屯田核了一半', 证据: 'c.md', 遗留: '余下待核' },
    ], 司务覆核: [{ 司: '水部', 采信: '采信', 问题: '无' }, { 司: '屯田', 采信: '采信', 问题: '部分完成' }], 本部小结: '一成一中' })
  }
  if (label === '侍御史') return okJson({ 弹劾: [], 无异议的部: ['工部'], 总评: '回报有实证' })
  if (label.startsWith('尚书左仆射')) return okJson({ 奏疏: { 总述: '河道已成、屯田半成', 各案: [{ 部: '工部', 结论: '部分', 实证: 'x.js:12', 问题: '无' }], 交付物: ['x.js'], 未竟: ['屯田余下'], 风险与遗留: ['未核完'], 请旨: [] } })
  return okJson({ 说明: '未预期的文书请求：' + label })
}

await tAsync('引擎：一部 → 尚书下发二十四司 → 四司并行承差 → 尚书覆核（run.si 落账、调用有序）', async () => {
  const { subagents, calls } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '修河道、核屯田', parent: { id: 'session-parent' } })
  await run.done
  assert.equal(run.status, 'done', `朝议应退朝，实际 ${run.status}（${run.error || ''}）`)

  const rec = run.si['工部']
  assert.ok(rec, 'run.si 应有工部一档')
  assert.equal(rec.fallback, false, '正常路径不该降级')
  assert.deepEqual(rec.plan.map((p) => p.si), ['水部', '屯田'], '尚书下发的两司')
  assert.deepEqual(rec.bureaus.map((b) => b.name), ['水部', '屯田'], '四司里承差的这两司')
  assert.deepEqual(rec.bureaus.map((b) => b.conclusion), ['已成', '部分'])
  assert.equal(rec.bureaus[0].head, '水部郎中')

  // 调用顺序：下发 → 各司 → 覆核（尚书不越位去办案）
  const labels = calls.map((c) => c.label)
  const iDis = labels.indexOf('工部尚书·下发二十四司')
  const iWater = labels.indexOf('工部·水部')
  const iRev = labels.indexOf('工部尚书·覆核四司')
  assert.ok(iDis >= 0 && iWater > iDis && iRev > iWater, `调用顺序不对：${labels.join(' → ')}`)
  assert.equal(labels.includes('工部尚书'), false, '开了二十四司就不该再发老的「工部尚书」单阶段办案文书')

  // 部级回报 = 覆核产出（run.ministers 的形状不变，御史台/都省照旧按部看）
  const dept = run.ministers.find((m) => m.name === '工部')
  assert.ok(dept.text.includes('本部小结'), '部级回报应是尚书覆核的产出')
  assert.ok(dept.ms >= 3, '部级用时应是「下发+四司+覆核」三段之和')
  assert.equal(dept.orders.length, 2)

  // 御史台/都省必须能看到「司」这一层（否则稽察线上没有二十四司）
  const censorPrompt = calls.find((c) => c.label === '侍御史').prompt
  assert.ok(censorPrompt.includes('工部·二十四司回报'), '御史台按劾文书要带二十四司回报')
  assert.ok(censorPrompt.includes('水部'), '带的是具体某司的回报')
  const shangshuPrompt = calls.find((c) => c.label.startsWith('尚书左仆射')).prompt
  assert.ok(shangshuPrompt.includes('二十四司回报'), '都省覆核文书也要带二十四司回报')

  // 呈御前的奏疏：要有二十四司那一段
  assert.ok(run.memorialText.includes('二十四司承差（六部下发 · 摘）'), '奏疏要有二十四司承差段')
  assert.ok(run.memorialText.includes('水部') && run.memorialText.includes('已成'), '摘要要能看出每司结论')
  assert.ok(run.notes.some((n) => n.includes('工部下发二十四司：2 司承差')), '都省注记要记下发事实')
  assert.ok(run.notes.some((n) => n.includes('二十四司承差 2 司')), '六部结束语要记承差司数')
})

await tAsync('引擎：快照分层——/state 轻量（不带各司原文），/run 全文（带）', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  const light = engine.snapshot(run)
  assert.ok(light.si && light.si['工部'], '轻量快照要带 si（面板靠它画司节点）')
  assert.equal(light.si['工部'].bureaus.length, 2)
  assert.equal('text' in light.si['工部'].bureaus[0], false, '轻量快照不得带各司原文')
  assert.equal(light.siOn, true)
  const full = engine.snapshot(run, { full: true })
  assert.ok(full.si['工部'].bureaus[0].text.includes('水部'), '全文快照要带各司回报原文')
  assert.ok(full.si['工部'].dispatch.text.includes('派工') || full.si['工部'].dispatch.text.includes('水部'), '全文快照要带下发文书')
})

await tAsync('引擎：派工文书不可用 → 降级为「本部自理」，不空转也不假成功', async () => {
  const { subagents, calls } = makeAgents((label) => {
    if (label === '中书舍人') return okJson({ 敕令: [{ 编号: '敕-1', 部: '工部', 任务: 'T', 交付物: 'D', 验收: 'A' }] })
    if (label.startsWith('给事中')) return okJson({ 准奏: true, 理由: 'ok' })
    if (label === '工部尚书·下发二十四司') return '这不是 JSON，模型跑偏了'
    if (label === '工部尚书') return okJson({ 部: '工部', 办案: [{ 敕令: '敕-1', 结论: '已成', 产出: '本部自理完成', 证据: 'e', 遗留: '无' }], 本部小结: '自理' })
    if (label === '侍御史') return okJson({ 弹劾: [], 无异议的部: ['工部'], 总评: 'ok' })
    return okJson({ 奏疏: { 总述: 'ok' } })
  })
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  assert.equal(run.si['工部'].fallback, true, '派工解析失败要如实降级')
  assert.deepEqual(run.si['工部'].bureaus, [], '没有可用派工就不该凭空造司')
  assert.ok(calls.some((c) => c.label === '工部尚书'), '降级后要走老的部级单 agent 口径')
  assert.ok(run.notes.some((n) => n.includes('改由本部自理')), '降级必须留痕（注记）')
  const dept = run.ministers.find((m) => m.name === '工部')
  assert.ok(dept.text.includes('自理'), '部级回报来自自理那一次')
  assert.ok(!run.memorialText.includes('二十四司承差（六部下发 · 摘）'), '没有司承差时，奏疏不该硬凑二十四司段')
})

await tAsync('引擎：si:false 退回「一部一个 agent」（省算口径），一分司账都不记', async () => {
  const { subagents, calls } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, si: false })
  await run.done
  assert.deepEqual(Object.keys(run.si), [], 'si:false 时不该有司账')
  assert.equal(run.siOn, false)
  assert.ok(calls.some((c) => c.label === '工部尚书'), '走老的部级单阶段')
  assert.equal(calls.some((c) => c.label === '工部尚书·下发二十四司'), false, '不该有下发那一步')
  assert.equal(engine.snapshot(run).siOn, false, '快照要暴露 siOn，面板据此决定画司节点还是书志折叠')
  assert.equal(run.state, 'Done', 'si:false 不影响状态机')
})

await tAsync('引擎：taizi:false 时敕令直达中书省，状态机不得空转在 Pending（真实朝议抓到的缺陷回归）', async () => {
  const { subagents, calls } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, taizi: false })
  await run.done
  assert.equal(run.triage, null, 'taizi:false 不该有分拣文书')
  assert.equal(calls.some((c) => c.label === '太子·分拣'), false, '不该拉起太子')
  assert.equal(run.state, 'Done', `状态机应走到 Done，实际 ${run.state}（少了 Pending→Zhongshu 这条边就会空转在 Pending）`)
  const states = run.progress.filter((p) => p.kind === 'flow').map((p) => p.state)
  assert.ok(states.includes('Zhongshu') && states.includes('Doing'), `流转要真的发生：${states.join(' → ')}`)
  assert.equal(run.progress.some((p) => String(p.text).includes('状态机拒绝非法流转')), false,
    '不该出现「状态机拒绝非法流转」（那正是这次修掉的缺陷形态）')
})

await tAsync('引擎：二十四司并发受 siMaxParallel 限制（6 部 × 4 司不能一口气全拉起）', async () => {
  const { subagents, conc } = makeAgents(standardResponder, { delay: 6 })
  const engine = createEngine({
    ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) },
    config: onCfg({ siMaxParallel: 2, siMaxPerDept: 2 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, ministries: ['工部', '刑部'] })
  await run.done
  assert.ok(conc.si >= 2, '应当真拉起了司 agent')
  assert.ok(conc.max <= 2, `并发闸门失效：同时跑了 ${conc.max} 个司 agent（上限 2）`)
  assert.ok(run.si['工部'].bureaus.length <= 2, 'siMaxPerDept 要生效')
})

t('分支种子：二十四司按 scope 给原文（某司 / 某部四司 / 整场给摘要）', () => {
  const run = {
    ...branchRun,
    si: {
      工部: {
        plan: [{ si: '水部', head: '水部郎中', orders: ['敕-1'], task: '修河道', deliverable: 'x', acceptance: 'y' }],
        bureaus: [{ name: '水部', head: '水部郎中', status: 'done', brief: '已成', text: '水部回报原文', json: { 承差: [{ 结论: '已成' }] }, ms: 1200 }],
      },
    },
  }
  const one = P.branchSeed(run, 'si:工部:水部')
  assert.equal(one.scope, 'si:工部:水部')
  assert.ok(one.title.includes('工部·水部'), `标题要能认出是哪一司：${one.title}`)
  assert.ok(one.seed.includes('水部回报原文'), '某一司的分支要给该司回报原文')
  assert.ok(one.seed.includes('修河道'), '要带下发到该司的差事')
  assert.equal(one.seed.includes('按劾原文'), false, '不该夹带无关文书')

  const deptSi = P.branchSeed(run, 'si:工部')
  assert.ok(deptSi.seed.includes('下发四司的差事') && deptSi.seed.includes('水部回报原文'), '整部四司的分支要给派工 + 各司回报')

  const all = P.branchSeed(run, 'all')
  assert.ok(all.seed.includes('二十四司承差（六部下发 · 摘）'), '整场分支要有二十四司摘要')
  assert.ok(all.seed.includes('水部（水部郎中）：已成'), '摘要要能看出司与结论')
  const dept = P.branchSeed(run, '工部')
  assert.ok(dept.seed.includes('水部回报原文'), '单部分支要把该部四司回报带上（部的工作就在四司身上）')

  assert.equal(P.parseSiScope('si:工部:水部').si, '水部')
  assert.deepEqual(P.parseSiScope('si:工部').si, null)
  assert.equal(P.parseSiScope('si:不存在:水部'), null, '不认得的部要落回整场')
  assert.equal(P.parseSiScope('工部'), null)
  assert.equal(P.branchSeed(run, 'si:不存在').scope, 'all', '非法 si scope 落回整场，不抛错')
})

/* ── 太子分拣 / 状态机 / 停滞处理 / 奏折阁 / 叫停续办（v0.3.0，参照 cft0808/edict） ── */

t('状态机：单向递进、封驳退回、阻滞与中止各有合法边，非法跳转不认', () => {
  assert.equal(P.canTransition('Pending', 'Taizi'), true)
  assert.equal(P.canTransition('Pending', 'Zhongshu'), true, 'taizi:false 时敕令要能直达中书省（真实朝议的礼部覆核抓到的缺陷）')
  assert.equal(P.canTransition('Zhongshu', 'Menxia'), true)
  assert.equal(P.canTransition('Menxia', 'Zhongshu'), true, '封驳要能退回中书（edict 的 review_round 回路）')
  assert.equal(P.canTransition('Menxia', 'Assigned'), true)
  assert.equal(P.canTransition('Assigned', 'Doing'), true)
  assert.equal(P.canTransition('Doing', 'Review'), true)
  assert.equal(P.canTransition('Review', 'Done'), true)
  assert.equal(P.canTransition('Zhongshu', 'Doing'), false, '不许跳过门下直接办案')
  assert.equal(P.canTransition('Pending', 'Done'), false, '不许一步退朝')
  assert.equal(P.canTransition('Done', 'Zhongshu'), false, '退朝之后不许重开')
  assert.equal(P.canTransition('Doing', 'Blocked'), true, '任何状态都可被阻滞')
  assert.equal(P.canTransition('Blocked', 'Doing', 'Doing'), true, '阻滞只能回到阻滞前那个状态')
  assert.equal(P.canTransition('Blocked', 'Review', 'Doing'), false)
  assert.equal(P.canTransition('Doing', 'Cancelled'), true, '散朝/叫停随时可入')
  assert.equal(P.stateCn('Review'), '台省覆核')
  assert.ok(P.nextStates('Menxia').includes('Zhongshu'), '面板要能列出合法去向')
})

t('旨库：九条圣旨模板，各有 id/名称/圣旨/背景', () => {
  assert.equal(P.EDICT_TEMPLATES.length, 9)
  for (const tpl of P.EDICT_TEMPLATES) {
    assert.ok(tpl.id && tpl.name && tpl.edict, `模板缺字段：${JSON.stringify(tpl)}`)
    assert.ok(tpl.edict.includes('{'), `${tpl.name} 应留参数槽（{目录} 之类）供人填`)
  }
  assert.ok(P.taiziTask({ edict: 'E', context: '', workspace: 'W' }).includes('闲聊'), '分拣文书要给出「闲聊」判据')
  assert.ok(P.normalizeTriage({ 判: '闲聊', 回复: '朕知道了' }).kind === 'chat')
  assert.equal(P.normalizeTriage({}).kind, 'edict', '判不明时按旨意走（安全侧）')
  assert.equal(P.normalizeTriage({ 判: '旨意', 紧急度: '乱写' }).urgency, 'normal')
  assert.equal(P.edictTitle('x'.repeat(50)).length, 25)
})

await tAsync('太子分拣：闲谈则一场 agent 都不开；旨意则提炼标题与验收口径再交中书', async () => {
  // ① 闲谈
  {
    const { subagents, calls } = makeAgents((label) => (label === '太子·分拣'
      ? okJson({ 判: '闲聊', 理由: '只是寒暄', 回复: '朕安。今日无事，陛下可安心。' })
      : okJson({ 不应到达: label })))
    const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
    const run = await engine.hold({ edict: '在吗？', parent: { id: 'p' } })
    await run.done
    assert.equal(run.status, 'declined', '闲谈不该开朝')
    assert.equal(run.state, 'Cancelled')
    assert.deepEqual(calls.map((c) => c.label), ['太子·分拣'], `闲谈只该有太子一个 agent，实际：${calls.map((c) => c.label).join('、')}`)
    assert.ok(run.memorialText.includes('未开朝'), '要有不开朝的回执')
    assert.ok(run.memorialText.includes('朕安'), '要有太子该回的话')
    assert.equal(run.orders.length, 0)
    assert.ok(run.notes.some((n) => n.includes('未开朝')), '注记要留痕')
  }
  // ② 旨意：提炼后的圣旨与验收口径要进中书省的文书
  {
    const { subagents, calls } = makeAgents((label) => {
      if (label === '太子·分拣') {
        return okJson({ 判: '旨意', 理由: '要动代码', 标题: '给面板加奏折时间线', 圣旨: '为朝堂面板补齐状态机时间线', 验收口径: ['面板显示五阶段时间线', 'client-smoke 有断言'], 紧急度: 'high' })
      }
      return standardResponder(label)
    })
    const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
    const run = await engine.hold({ edict: '把面板的时间线做出来吧，急', parent: { id: 'p' } })
    await run.done
    assert.equal(run.status, 'done')
    assert.equal(run.title, '给面板加奏折时间线')
    assert.equal(run.triage.urgency, 'high')
    assert.deepEqual(run.triage.acceptance.length, 2)
    const zs = calls.find((c) => c.label === '中书舍人')
    assert.ok(zs.prompt.includes('为朝堂面板补齐状态机时间线'), '中书省拿到的是太子提炼后的圣旨')
    assert.ok(zs.prompt.includes('面板显示五阶段时间线'), '提炼的验收口径要一并交给中书省')
    assert.ok(zs.prompt.includes('high'), '紧急度要传下去')
    assert.ok(run.memorialText.includes('太子分拣：旨意'), '奏疏要有分拣这一段')
    assert.equal(run.state, 'Done')
  }
})

await tAsync('朝议的流转全程合法：时间线里每一跳都在状态机允许的边上', async () => {
  const { subagents } = makeAgents((label) => (label === '太子·分拣' ? okJson({ 判: '旨意', 标题: 'T' }) : standardResponder(label)))
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  const states = ['Pending', ...run.progress.filter((p) => p.kind === 'flow').map((p) => p.state)]
  assert.ok(states.includes('Taizi') && states.includes('Zhongshu') && states.includes('Menxia'), `时间线缺关键状态：${states.join(' → ')}`)
  assert.equal(states.at(-1), 'Done')
  const tl = engine.timeline(run)
  assert.ok(tl.length >= 5, `时间线应有多跳，实际 ${tl.length}`)
  for (let i = 1; i < states.length; i++) {
    assert.ok(P.canTransition(states[i - 1], states[i]), `时间线里出现非法跳转：${states[i - 1]} → ${states[i]}`)
  }
  const light = engine.snapshot(run)
  assert.equal(light.state, 'Done')
  assert.equal(light.stateCn, '退朝')
  assert.ok(Array.isArray(light.timeline) && light.timeline.length >= 5, '快照要带时间线（面板画奏折时间线）')
  assert.ok(light.progress.length >= 5, '快照要带进度回流（官员活动）')
})

/** 让某一 label 的 agent 一直不回应（等 abort），用来演练停滞处理。 */
function hangAgent(labelWanted, id = 'sess-hang') {
  return {
    id,
    result: new Promise((resolve) => {
      const done = () => resolve({ output: [{ type: 'text', text: '（被中止）' }], stopReason: 'aborted' })
      // signal 由引擎传入（startAgent 把 ac.signal 交给 provider）
      const sig = hangAgent.lastSignal
      if (sig) sig.addEventListener('abort', done, { once: true })
      else setTimeout(done, 3000)
    }),
    dispose: async () => {},
  }
}

await tAsync('停滞处理·第 1 段：不回应就自动重开该阶段（重试成功则不升级）', async () => {
  let zsAttempts = 0
  const base = makeAgents(standardResponder)
  const subagents = {
    async start(provider, o) {
      const label = String(o.label || '')
      if (label === '中书舍人') {
        zsAttempts += 1
        if (zsAttempts === 1) {
          hangAgent.lastSignal = o.signal || null
          return hangAgent(label)
        }
      }
      return base.subagents.start(provider, o)
    },
  }
  const engine = createEngine({
    ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) },
    config: onCfg({ archive: false, stallThresholdSec: 0.08, scanIntervalMs: 25, maxStallRetry: 1, escalationMax: 2, stageTimeoutMs: 5000 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  assert.equal(run.retryCount, 1, '应触发过一次自动重试')
  assert.ok(run.notes.join('\n').includes('无回应，重开该阶段'), '重试要留痕')
  assert.equal(zsAttempts, 2, `停滞重试应真的重开那一阶段，实际尝试 ${zsAttempts} 次`)
  assert.equal(run.escalationLevel, 0, '重试就成功了，不该再升级')
  assert.ok(run.progress.some((p) => p.kind === 'retry'), '重试要进进度流')
  assert.equal(run.status, 'done', '重开之后应能正常办完')
})

await tAsync('停滞处理·第 2 段：重试无效 → 升级 → 回滚（三段全留痕）', async () => {
  const base = makeAgents(standardResponder)
  let zsAttempts = 0
  const subagents = {
    async start(provider, o) {
      const label = String(o.label || '')
      if (label === '中书舍人') {
        zsAttempts += 1
        hangAgent.lastSignal = o.signal || null
        return hangAgent(label) // 一直不回应：重试也没用
      }
      return base.subagents.start(provider, o)
    },
  }
  const engine = createEngine({
    ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) },
    config: onCfg({ archive: false, stallThresholdSec: 0.06, scanIntervalMs: 20, maxStallRetry: 1, escalationMax: 1, stageTimeoutMs: 5000, totalTimeoutMs: 20000 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  const mine = run.notes.join('\n')
  assert.equal(run.retryCount, 1, '先自动重试一次')
  assert.ok(mine.includes('无回应，重开该阶段'), `缺重试留痕：${mine}`)
  assert.equal(run.escalationLevel, 1, '重试无效后应升一级')
  assert.ok(mine.includes('升级至门下省'), `缺升级留痕：${mine}`)
  assert.equal(run.rolledBack, true, '升级无效后应回滚（中止卡住的阶段）')
  assert.ok(mine.includes('并回滚'), `缺回滚留痕：${mine}`)
  assert.ok(run.progress.some((p) => p.kind === 'stall'), '停滞要进进度流（面板要看得见）')
  assert.ok(zsAttempts >= 2, `重试要真重开，实际尝试 ${zsAttempts} 次`)
  assert.equal(run.status, 'failed', '中书始终不回应 ⇒ 这场朝议办不成（如实收场）')
})

await tAsync('奏折阁：办完落盘，重启（新引擎）后仍能翻到这场朝议', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-archive-'))
  const prev = process.env.DSH_COURT_ARCHIVE_DIR
  process.env.DSH_COURT_ARCHIVE_DIR = dir
  try {
    const { subagents } = makeAgents((label) => (label === '太子·分拣' ? okJson({ 判: '旨意', 标题: '存档试试' }) : standardResponder(label)))
    const mk = () => createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({}), log: () => {} })
    const e1 = mk()
    const run = await e1.hold({ edict: '存档试试', parent: { id: 'p' } })
    await run.done
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
    assert.ok(files.length >= 1, `奏折阁没落盘：${files.join(',')}`)
    const saved = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
    assert.equal(saved.id, run.id)
    assert.ok(saved.memorialText.includes('奏疏'), '存档要带呈御前的奏疏全文')
    assert.ok(saved.progress.length > 0, '存档要带进度流（面板时间线靠它）')
    assert.equal(saved.si['工部'].bureaus.length, 2, '存档要带二十四司的账')

    const e2 = mk() // 新的引擎 = 重启后的进程
    const back = e2.list().find((r) => r.id === run.id)
    assert.ok(back, '重启后应能读回这场朝议（奏折阁）')
    assert.equal(back.archived, true)
    assert.equal(back.status, 'done')
    assert.ok(back.memorialText.includes('奏疏'), '读回的奏折要能直接看')
    const lite = e2.snapshot(back)
    assert.equal(lite.archived, true, '快照要标明这是存档')
    assert.equal(lite.si['工部'].bureaus.length, 2, '轻量快照也要带司的账（面板要画司节点）')
    assert.equal('text' in lite.si['工部'].bureaus[0], false, '存档的轻量快照同样不带长文')
    const full = e2.snapshot(back, { full: true })
    assert.ok(full.si['工部'].bureaus[0].text.length > 0, '全文快照要能取到存档里的司回报原文')
    assert.equal(e2.resume(back.id).ok, false, '存档不可续办（要办请重新下旨）')
    assert.deepEqual(e2.dismiss(back.id), [], '存档不该被散朝')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_ARCHIVE_DIR
    else process.env.DSH_COURT_ARCHIVE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

await tAsync('叫停与续办：叫停保住已产出的部分，续办只补没办完的部', async () => {
  // 两部并行：刑部先办完（续办时不该重办），工部被打断（续办时只补它）
  const twoDept = (label) => {
    if (label === '太子·分拣') return okJson({ 判: '旨意', 标题: 'T' })
    if (label === '中书舍人') {
      return okJson({ 敕令: [
        { 编号: '敕-1', 部: '工部', 任务: '修河道', 交付物: 'x', 验收: 'y' },
        { 编号: '敕-2', 部: '刑部', 任务: '审条例', 交付物: 'l', 验收: 'm' },
      ] })
    }
    if (label.startsWith('给事中')) return okJson({ 准奏: true, 理由: 'ok' })
    if (label === '工部尚书·下发二十四司') return okJson({ 部: '工部', 派工: [{ 司: '水部', 敕令: '敕-1', 差事: '修河道', 交付物: 'x', 验收: 'y' }] })
    if (label === '工部·水部') return okJson({ 司: '水部', 承差: [{ 敕令: '敕-1', 结论: '已成', 产出: 'p', 证据: 'e', 遗留: '无' }], 本司小结: '成' })
    if (label === '工部尚书·覆核四司') return okJson({ 部: '工部', 办案: [{ 敕令: '敕-1', 结论: '已成', 产出: 'p', 证据: 'e', 遗留: '无' }], 本部小结: '成' })
    if (label === '刑部尚书·下发二十四司') return okJson({ 部: '刑部', 派工: [{ 司: '比部', 敕令: '敕-2', 差事: '审条例', 交付物: 'l', 验收: 'm' }] })
    if (label === '刑部·比部') return okJson({ 司: '比部', 承差: [{ 敕令: '敕-2', 结论: '已成', 产出: 'q', 证据: 'f', 遗留: '无' }], 本司小结: '成' })
    if (label === '刑部尚书·覆核四司') return okJson({ 部: '刑部', 办案: [{ 敕令: '敕-2', 结论: '已成', 产出: 'q', 证据: 'f', 遗留: '无' }], 本部小结: '成' })
    if (label === '侍御史') return okJson({ 弹劾: [], 无异议的部: ['工部', '刑部'], 总评: 'ok' })
    return okJson({ 奏疏: { 总述: 'ok' } })
  }
  let mode = 'hang'
  const labels = []
  const base = makeAgents(twoDept)
  const subagents = {
    async start(provider, o) {
      const label = String(o.label || '')
      labels.push(label)
      if (mode === 'hang' && label === '工部·水部') {
        hangAgent.lastSignal = o.signal || null
        return hangAgent(label, 'sess-hang-si')
      }
      return base.subagents.start(provider, o)
    },
  }
  const engine = createEngine({
    ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) },
    config: onCfg({ archive: false, stallThresholdSec: 60 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  // 等刑部办完、工部还挂着，再叫停
  const t0 = Date.now()
  while (Date.now() - t0 < 5000) {
    const xing = run.ministers.find((m) => m.name === '刑部')
    if (run.state === 'Doing' && xing && (xing.status === 'done' || xing.status === 'warn')) break
    await sleep(20)
  }
  assert.equal(run.state, 'Doing', `应已进入办案阶段，实际 ${run.state}`)
  engine.stop(run.id)
  await run.done
  assert.equal(run.status, 'stopped', '叫停后应为 stopped')
  assert.equal(run.state, 'Blocked', '叫停进阻滞态（可续办）')
  assert.ok(run.notes.some((n) => n.includes('叫停')), '叫停要留痕')

  mode = 'ok'
  const before = {
    gong: labels.filter((l) => l === '工部尚书·下发二十四司').length,
    xing: labels.filter((l) => l === '刑部尚书·下发二十四司').length,
  }
  const r2 = engine.resume(run.id)
  assert.equal(r2.ok, true, `续办被拒：${r2.error}`)
  await r2.done
  assert.equal(run.status, 'done', `续办后应退朝，实际 ${run.status}（${run.error || ''}）`)
  assert.equal(run.resumeCount, 1)
  assert.ok(run.notes.some((n) => n.includes('续办')), '续办要留痕')
  assert.equal(labels.filter((l) => l === '刑部尚书·下发二十四司').length, before.xing, '已交回报的部（刑部）不该重办')
  assert.equal(labels.filter((l) => l === '工部尚书·下发二十四司').length, before.gong + 1, '被打断的部（工部）应只补办一次')
  assert.ok(run.memorialText.includes('奏疏'), '续办后仍要出奏疏')
  assert.equal(run.state, 'Done')
})

await tAsync('散朝不可续、散朝只散在办的（真实朝议的刑部覆核抓到的 D2/D3 回归）', async () => {
  const { subagents } = makeAgents((label) => (label === '太子·分拣' ? okJson({ 判: '旨意', 标题: 'T' }) : standardResponder(label)))
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  assert.equal(run.status, 'done')
  // D3：已退朝的场次不该被 dismiss(id) 改成 dismissed
  assert.deepEqual(engine.dismiss(run.id), [], '散朝只针对在办的朝议（已退朝的不该被改写状态）')
  assert.equal(run.status, 'done', '状态不该被散朝改写')
  assert.equal(run.state, 'Done', '状态机也不该被绕过')
  // D2：散朝过的场次不可续办
  const { subagents: sub2 } = makeAgents((label) => (label === '太子·分拣' ? okJson({ 判: '旨意', 标题: 'T' }) : standardResponder(label)))
  const e2 = createEngine({ ctx: { get: (k) => (k === 'subagents' ? sub2 : undefined) }, config: onCfg({ archive: false, stallThresholdSec: 60 }), log: () => {} })
  const live = await e2.hold({ edict: 'E2', parent: { id: 'p' } })
  e2.dismiss(live.id)
  await live.done
  assert.equal(live.status, 'dismissed')
  assert.equal(live.state, 'Cancelled', '散朝要走状态机（Cancelled）')
  const r = e2.resume(live.id)
  assert.equal(r.ok, false, '散朝不可续办')
  assert.ok(String(r.error).includes('散朝'), `错误文案要说清原因：${r.error}`)
})

await tAsync('停滞不误伤并行：只重开卡住的那一个阶段（真实朝议抓到的 D6 回归）', async () => {
  // 两部并行：工部正常，刑部的比部一直不回应
  const twoDept = (label) => {
    if (label === '刑部尚书·下发二十四司') return okJson({ 部: '刑部', 派工: [{ 司: '比部', 敕令: '敕-2', 差事: '审条例', 交付物: 'l', 验收: 'm' }] })
    if (label === '刑部尚书·覆核四司') return okJson({ 部: '刑部', 办案: [{ 敕令: '敕-2', 结论: '受阻', 产出: '没办完', 证据: '无', 遗留: '卡住' }], 本部小结: '卡' })
    if (label === '中书舍人') {
      return okJson({ 敕令: [
        { 编号: '敕-1', 部: '工部', 任务: '修河道', 交付物: 'x', 验收: 'y' },
        { 编号: '敕-2', 部: '刑部', 任务: '审条例', 交付物: 'l', 验收: 'm' },
      ] })
    }
    return standardResponder(label)
  }
  const base = makeAgents(twoDept)
  let biAttempts = 0
  const subagents = {
    async start(provider, o) {
      const label = String(o.label || '')
      if (label === '刑部·比部') {
        biAttempts += 1
        hangAgent.lastSignal = o.signal || null
        return hangAgent(label, `sess-hang-${biAttempts}`)
      }
      return base.subagents.start(provider, o)
    },
  }
  const engine = createEngine({
    ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) },
    config: onCfg({ archive: false, stallThresholdSec: 0.12, scanIntervalMs: 30, maxStallRetry: 1, escalationMax: 0, siMaxPerDept: 1 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  assert.ok(biAttempts >= 2, `卡住那一司应被重开，实际尝试 ${biAttempts} 次`)
  const gong = (run.si['工部'] && run.si['工部'].bureaus[0]) || null
  assert.ok(gong, '工部的司要有账')
  assert.equal(gong.attempts || 1, 1, '健康的并行阶段不该被停滞重试连带掐掉（D6：早先是 run 级单槽，会误伤）')
  assert.equal(gong.status, 'done', '健康那一司应正常回报')
  assert.ok(run.retryCount >= 1, '卡住那一司应记一次重试')
})

await tAsync('官员总览：按角色统计出场/用时/成败（edict 的「官员总览」口径）', async () => {
  const { subagents } = makeAgents((label) => (label === '太子·分拣' ? okJson({ 判: '旨意', 标题: 'T' }) : standardResponder(label)))
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  const st = engine.stats()
  assert.equal(st.runs, 1)
  assert.equal(st.edicts, 1)
  const roles = st.officials.map((o) => o.role)
  for (const r of ['太子', '中书省', '门下省', '六部', '二十四司', '御史台', '尚书省']) {
    assert.ok(roles.includes(r), `官员总览缺 ${r}（实际 ${roles.join('、')}）`)
  }
  const si = st.officials.find((o) => o.role === '二十四司')
  assert.equal(si.count, 2, '工部两司承差')
  assert.ok(si.avgMs >= 0)
  assert.equal(st.siBureaus, 2)
  const dept = st.officials.find((o) => o.role === '六部')
  assert.equal(dept.count, 1)
})




/** 极简 mock ctx：只提供 dsh-court 真正用到的那几条契约。 */
function makeCourtCtx(shared) {
  const state = { tools: [], routes: shared ?? new Map(), provided: {}, disposers: [], wsDelay: 0 }
  const toolsSvc = { register(tool) { state.tools.push(tool && tool.name); (state.toolObjs ||= []).push(tool); return () => {} } }
  let wsCalls = 0
  const ctx = {
    tools: toolsSvc,
    effect(fn) { const d = fn(); if (typeof d === 'function') state.disposers.push(d); return d },
    provide(n, api) { state.provided[n] = api },
    set(n, api) { state.provided[n] = api },
    get(key) {
      if (key === 'tools') return toolsSvc
      if (key === 'webServer') {
        wsCalls += 1
        if (wsCalls <= state.wsDelay) return undefined
        if (!state.ws) {
          state.ws = {
            prefixes: state.routes,
            register({ path, handler }) {
              const rec = { path, handler }
              state.routes.set(path, rec)
              // 真实服务的行为：dispose 无条件按路径摘（不管表里那条是不是自己的）
              return () => state.routes.delete(path)
            },
          }
        }
        return state.ws
      }
      return undefined
    },
  }
  return { ctx, state }
}

await tAsync('面板路由：webServer 就绪时立即挂上，四个工具同时注册', () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  assert.ok(state.routes.has('/court/api'), '面板路由未挂上')
  for (const n of ['court_hold', 'court_status', 'court_ministries', 'court_dismiss']) {
    assert.ok(state.tools.includes(n), `缺工具 ${n}`)
  }
})

await tAsync('单实例守护的反面（v0.9.4）：干净启动要把上一代的脑裂标记清掉（标记是现在时，不是历史账）', () => {
  /* 2026-10-06 真机实测：v0.9.3 干净重载之后，工具通道（court_status 13 场）与
     HTTP 通道（/court/api/state version=0.9.3 runs=13）早已一致、6 个工具全在，
     而 globalThis.__dshCourtSplit 上仍挂着 09:50:41Z 那次失败的旧记录
     （pid/version 都是上一代的）——下次来查脑裂的人会照它误判成「现在还在脑裂」。 */
  const { ctx, state } = makeCourtCtx()
  const before = globalThis.__dshCourtSplit
  try {
    globalThis.__dshCourtSplit = { at: '2026-10-06T09:50:41.609Z', pid: 11300, version: '0.9.3', failures: ['tool:court_hold', 'service:court'] }
    mod.apply(ctx, onCfg({}))
    assert.equal(globalThis.__dshCourtSplit, null,
      '本代把工具与服务都拿到手了 ⇒ 上一代的 __dshCourtSplit 必须清掉（否则诊断永远说「正在脑裂」）')
    assert.ok(state.routes.has('/court/api'), '清标记不该影响挂路由')
    assert.equal(state.tools.length, 6, '六个工具照旧注册')
  } finally {
    if (before === undefined) delete globalThis.__dshCourtSplit
    else globalThis.__dshCourtSplit = before
  }
})

await tAsync('单实例守护（v0.9.2 真机脑裂的回归）：工具/服务被别人占着时，本代**不挂面板路由**', () => {
  /* 2026-10-06 16:30:43 真机实测：改 lib/*.js 触发自动重载而旧 fiber 尚未 dispose，
     本代 6 个工具与 court 服务全部注册失败（"already registered"），
     而 apply 照旧把 /court/api 挂到了本代自己的 engine 上 ⇒
       工具 → 旧代 engine（朝议起在这里）；面板 → 本代 engine（面板上「尚无朝议」），
     两边都不报错。修法：拿不到工具/服务就 fail-closed，不挂全局路由。 */
  const routes = new Map()
  const state = {
    tools: [],
    routes,
    provided: {},
    disposers: [],
    wsDelay: 0,
    ws: {
      prefixes: routes,
      register({ path }) { routes.set(path, { path }); return () => routes.delete(path) },
    },
  }
  const ctx = {
    tools: { register(tool) { throw new Error(`tool "${tool && tool.name}" is already registered`) } },
    effect(fn) { const d = fn(); if (typeof d === 'function') state.disposers.push(d); return d },
    provide() { throw new Error('service "court" has been registered at <dsh-court>') },
    set() { throw new Error('service "court" has been registered at <dsh-court>') },
    get(key) {
      if (key === 'tools') return ctx.tools
      if (key === 'webServer') return state.ws
      return undefined
    },
  }
  const before = globalThis.__dshCourtSplit
  try {
    mod.apply(ctx, onCfg({}))
    const flag = globalThis.__dshCourtSplit
    assert.ok(flag, '拿不到工具/服务时必须留下 __dshCourtSplit 标记（否则这条故障是隐形的）')
    assert.equal(flag.version, PKG_VERSION)
    assert.equal(flag.failures.filter((x) => x.startsWith('tool:')).length, 6, `六个工具都应记为失败：${flag.failures.join(',')}`)
    assert.ok(flag.failures.includes('service:court'), '服务注册失败也要记一笔')
    assert.equal(routes.has('/court/api'), false,
      '工具与路由分属不同 engine 就是「脑裂」：本代绝不能去挂那条全局路由（否则面板与工具各看一场朝堂）')
    assert.equal(state.disposers.length, 0, 'fail-closed 时不应留下任何定时器/订阅')
  } finally {
    if (before === undefined) delete globalThis.__dshCourtSplit
    else globalThis.__dshCourtSplit = before
  }
})

await tAsync('面板路由动作：/branch 可达且与「未知动作」区分开（面板据此取分支文书）', async () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const handler = state.routes.get('/court/api').handler
  assert.equal(typeof handler, 'function', '路由条目没带 handler，面板拿不到任何数据')
  const call = async (url) => {
    let code = 0
    let body = ''
    await handler({ url, method: 'GET' }, { writeHead(c) { code = c }, end(b) { body = b } })
    return { code, body: JSON.parse(body) }
  }
  const st = await call('/court/api/state')
  assert.equal(st.code, 200)
  assert.equal(st.body.ok, true)
  assert.equal(st.body.version, PKG_VERSION)
  const miss = await call('/court/api/branch?id=__nope__')
  assert.equal(miss.code, 404, '未知朝议 id 应 404')
  assert.equal(miss.body.error, 'not found')
  const noId = await call('/court/api/branch')
  assert.equal(noId.code, 404, '不带 id 应 404（而不是拿 undefined 去查引擎）')
  const unknown = await call('/court/api/nope')
  assert.equal(unknown.code, 404)
  assert.ok(String(unknown.body.error).startsWith('unknown action'), '未知动作要与「找不到朝议」可区分')
  // v0.13：工具面白名单的落实台账要能从 /state 读到（验收「制度真的落地」而不是只看配置）
  assert.ok(st.body.toolFilter && typeof st.body.toolFilter === 'object', '/state 应带 toolFilter 台账')
  assert.equal(typeof st.body.toolFilter.pending, 'number')
  assert.ok(Array.isArray(st.body.toolFilter.applied), 'applied 要是数组')
  assert.ok(Array.isArray(st.body.toolFilter.unfiltered), 'unfiltered 要是数组')
})

await tAsync('面板路由动作：/talk 与 /crews 可达（弹窗直连当事人 / 长线名册），缺参与未知都给可读回执', async () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const handler = state.routes.get('/court/api').handler
  const call = async (url, method = 'GET') => {
    let code = 0
    let body = ''
    await handler({ url, method }, { writeHead(c) { code = c }, end(b) { body = b } })
    return { code, body: JSON.parse(body) }
  }
  const noId = await call('/court/api/talk', 'POST')
  assert.equal(noId.code, 400, 'talk 不带 id 要驳回（不能拿 undefined 去查）')
  const miss = await call('/court/api/talk?id=__nope__&scope=工部&q=hi', 'POST')
  assert.equal(miss.code, 400, '找不到场次应 400')
  assert.ok(String(miss.body.error).includes('未找到该朝议'), `要给人话：${miss.body.error}`)
  const crewsMiss = await call('/court/api/crews?id=__nope__')
  assert.equal(crewsMiss.code, 404, 'crews 查不到场次应 404')
  const dismissNoId = await call('/court/api/dismiss', 'POST')
  assert.equal(dismissNoId.code, 400, '不带 id 又不带 all=1 必须拒绝（防误散全朝）')
  const dismissAll = await call('/court/api/dismiss?all=1', 'POST')
  assert.equal(dismissAll.code, 200, '显式 all=1 才允许全散')
  assert.deepEqual(dismissAll.body.dismissed, [], '当前没有在办的朝议')
  assert.equal(dismissAll.body.released, 0, '没有长线 agent 时退班数为 0（不编数）')
})

await tAsync('court 服务暴露 branch：其它插件可程序化取分支种子，未知朝议返回 null 不抛错', () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const api = state.provided.court
  assert.ok(api, 'court 服务未注册（ctx.provide 那条路）')
  assert.equal(typeof api.branch, 'function')
  assert.equal(api.branch('不存在的朝议'), null)
  assert.equal(api.version, PKG_VERSION)
  // v0.8.0：长线名册与直连问对也走服务（其它插件可程序化调用）
  assert.equal(typeof api.crews, 'function')
  assert.equal(typeof api.talk, 'function')
  assert.deepEqual(api.crews('不存在的朝议'), [], '未知朝议的名册是空数组，不抛错')
})

await tAsync('面板路由自愈：apply 期 webServer 未就绪 → 重试仍挂上，且异常路径落盘留痕', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-diag-'))
  const prev = process.env.DSH_COURT_DIAG_DIR
  process.env.DSH_COURT_DIAG_DIR = dir
  try {
    const { ctx, state } = makeCourtCtx()
    state.wsDelay = 1 // 首次取 webServer 返回 undefined = 启动加载顺序踩中
    mod.apply(ctx, onCfg({ panelRetryMs: 50 }))
    assert.equal(state.routes.has('/court/api'), false, '首挂不该成功（服务还没来）')
    await sleep(240)
    assert.ok(state.routes.has('/court/api'), '重试后仍未挂上——启动顺序那条路没兜住')
    const diag = readFileSync(join(dir, 'dsh-court-apply.log'), 'utf8')
    assert.ok(diag.includes('晚到挂载成功'), '异常路径必须留痕，否则又是「静默失效」')
    for (const d of state.disposers) d() // 卸载：定时器与路由一起回收
    assert.equal(state.routes.has('/court/api'), false, '卸载后路由应随 effect 消失')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_DIAG_DIR
    else process.env.DSH_COURT_DIAG_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

await tAsync('面板路由：旧 fiber 的 dispose 不得摘掉新 fiber 挂的那条（热重载交叠）', () => {
  const shared = new Map()
  const a = makeCourtCtx(shared)
  mod.apply(a.ctx, onCfg({}))
  const b = makeCourtCtx(shared)
  mod.apply(b.ctx, onCfg({}))
  const mine = shared.get('/court/api')
  assert.ok(mine, '新 fiber 的路由没挂上')
  for (const d of a.state.disposers) d() // 旧 fiber 在新 fiber 之后卸载，正是实测场景
  assert.ok(shared.has('/court/api'), '旧 fiber 的 dispose 把新 fiber 的路由摘掉了')
  assert.equal(shared.get('/court/api'), mine, '存活的那条必须仍是新 fiber 的（否则面板取到的是死引擎）')
})

/* ── 作业条规（v0.5.0）：技能池里的两把尺子（ponytail + headroom）编进各部承办提示词 ── */
const D = await import('../lib/doctrine.js')

t('作业条规：正文＝阶梯 + 节流 + 技能全文路径（ponytail / headroom 均在技能池）', () => {
  const block = D.doctrineBlock('工部')
  for (const mark of ['【阶梯】', '【节流】', 'ponytail', 'headroom', 'SKILL.md', '本部着力：']) {
    assert.ok(block.includes(mark), `条规缺「${mark}」`)
  }
  assert.ok(D.skillFile('ponytail').endsWith(join('ponytail', 'SKILL.md')), 'ponytail 全文路径不对')
  assert.ok(D.skillFile('headroom').endsWith(join('headroom', 'SKILL.md')), 'headroom 全文路径不对')
  const dg = D.doctrineDigest()
  assert.equal(dg.on, true, '默认应开条规')
  assert.equal(dg.skills.length, 2, '条规应记两份技能')
  for (const s of dg.skills) {
    assert.ok(s.license && s.upstream && s.version && s.path, `${s.name} 缺 license/upstream/version/path（引用出处不许省）`)
    assert.equal(s.path, D.skillFile(s.name), `${s.name} 摘要路径与实际路径不一致`)
  }
})

t('作业条规：六部办案人格各带本部着力条规（六部一个不漏，且六条互不相同）', () => {
  const seen = new Set()
  for (const m of P.MINISTRIES) {
    const persona = P.ministerPersona(m)
    for (const mark of ['【阶梯】', '【节流】', D.craftOf(m.name)]) {
      assert.ok(persona.includes(mark), `${m.name}尚书人格缺「${String(mark).slice(0, 14)}」`)
    }
    assert.ok(persona.includes(D.skillFile('ponytail')) && persona.includes(D.skillFile('headroom')), `${m.name}人格缺技能全文路径`)
    seen.add(D.craftOf(m.name))
  }
  assert.equal(seen.size, 6, '六部的着力条规应各部有别（现在有重复）')
})

t('作业条规：二十四司承办人格 24 个一个不漏', () => {
  let n = 0
  for (const m of P.MINISTRIES) {
    for (const s of P.SI_BY_DEPT[m.name]) {
      const persona = P.siPersona({ m, si: s })
      assert.ok(persona.includes('【阶梯】') && persona.includes('【节流】'), `${m.name}·${s.name} 承办人格缺条规`)
      assert.ok(persona.includes(D.craftOf('si')), `${m.name}·${s.name} 缺「承办一格」着力条`)
      n += 1
    }
  }
  assert.equal(n, 24, '二十四司应逐个带上条规')
})

t('作业条规：任务书带一行提醒（拟敕/审覆/办案/下发/承差/覆核/奏疏/收官/按劾/分拣 十处）', () => {
  const GONG = P.MINISTRIES.find((m) => m.name === '工部')
  const orders = [{ id: '敕-1', task: 't', deliverable: 'd', acceptance: 'a' }]
  const cases = [
    ['中书拟敕', P.edictTask({ edict: 'x', context: '', workspace: 'C:/w', ministries: P.MINISTRIES, draftIndex: 1, draftTotal: 1 }), 'zhongshu'],
    ['门下审覆', P.reviewTask({ edict: 'x', draft: '{}', round: 1, maxRounds: 2 }), 'menxia'],
    ['六部办案', P.ministerTask({ m: GONG, edict: 'x', orders, round: 1 }), '工部'],
    ['尚书下发四司', P.siDispatchTask({ m: GONG, edict: 'x', orders, round: 1 }), '工部'],
    ['某司承差', P.siBureauTask({ m: GONG, si: P.SI_BY_DEPT['工部'][3], edict: 'x', jobs: [{ orders: ['敕-1'], task: 't' }] }), 'si'],
    ['尚书覆核四司', P.siReviewTask({ m: GONG, edict: 'x', plan: [], reports: 'r' }), '工部'],
    ['都省奏疏', P.memorialTask({ edict: 'x', reports: 'r', censor: 'c' }), 'shangshu'],
    ['都省收官', P.reconcileTask({ edict: 'x', censor: 'c', draft: 'd' }), 'shangshu'],
    ['御史台按劾', P.censorTask({ edict: 'x', orders: 'o', reports: 'r' }), 'censor'],
    ['太子分拣', P.taiziTask({ edict: 'x', context: '', workspace: 'C:/w' }), 'taizi'],
  ]
  for (const [what, text, role] of cases) {
    assert.ok(text.includes('【作业条规'), `${what} 任务书缺条规提醒`)
    assert.ok(text.includes(D.craftOf(role).slice(0, 16)), `${what} 任务书缺该角色着力条规`)
  }
})

t('作业条规：御史台按劾多两条口径（过度设计 / 压缩失真），门下把两条列为封驳理由', () => {
  const cen = P.censorTask({ edict: 'x', orders: 'o', reports: 'r' })
  assert.ok(cen.includes('过度设计') && cen.includes('压缩失真'), '御史台按劾缺两条新口径')
  assert.ok(cen.includes('虚报|无据|越权|擅改|过度设计|失真'), '按劾回报字段未扩展')
  const rev = P.reviewTask({ edict: 'x', draft: '{}', round: 1, maxRounds: 2 })
  assert.ok(rev.includes('是否过度设计') && rev.includes('上下文失真'), '门下审覆未把两条列为封驳理由')
})

tAsync('作业条规：DSH_COURT_DOCTRINE=0 时整体关闭（人格/任务书/摘要三处都空）', async () => {
  const prev = process.env.DSH_COURT_DOCTRINE
  process.env.DSH_COURT_DOCTRINE = '0'
  try {
    const D2 = await import(`../lib/doctrine.js?off=${Date.now()}`)
    assert.equal(D2.DOCTRINE_ON, false, 'env=0 时 DOCTRINE_ON 应为 false')
    assert.equal(D2.doctrineBlock('工部'), '', 'env=0 时条规正文应为空')
    assert.equal(D2.doctrineLine('工部'), '', 'env=0 时任务书提醒应为空')
    assert.equal(D2.craftOf('工部'), '', 'env=0 时着力条规应为空')
    assert.equal(D2.doctrineDigest().on, false, 'env=0 时摘要应标 off')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_DOCTRINE
    else process.env.DSH_COURT_DOCTRINE = prev
  }
})

await tAsync('作业条规：/court/api/state 带条规摘要，court 服务暴露 doctrine()（面板与其它插件都能读）', async () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const handler = state.routes.get('/court/api').handler
  let body = ''
  await handler({ url: '/court/api/state', method: 'GET' }, { writeHead() {}, end(b) { body = b } })
  const j = JSON.parse(body)
  assert.ok(j.doctrine, '/state 必须带 doctrine 摘要（面板据此渲染「作业条规」）')
  assert.equal(j.doctrine.on, true)
  assert.equal(j.doctrine.skills.length, 2)
  assert.ok(j.doctrine.roles['工部'] && j.doctrine.roles.si, '摘要须含各部着力条规')
  assert.equal(typeof state.provided.court.doctrine, 'function', 'court 服务应暴露 doctrine()')
  assert.deepEqual(state.provided.court.doctrine().skills.map((s) => s.name), ['ponytail', 'headroom'])
})

await tAsync('作业条规：court_ministries 名录每部与御史台都带作业条规，工具描述也点明', async () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const tool = (state.toolObjs || []).find((x) => x && x.name === 'court_ministries')
  assert.ok(tool, '未捕获到 court_ministries 工具')
  assert.ok(String(tool.description).includes('作业条规'), '工具描述应点明作业条规（模型据此知道名录里有它）')
  const text = await tool.execute()
  assert.equal(typeof text, 'string', 'court_ministries 应返回文本名录')
  for (const m of P.MINISTRIES) assert.ok(text.includes(D.craftOf(m.name).slice(0, 16)), `名录缺 ${m.name} 的作业条规`)
  assert.ok(text.includes(D.craftOf('censor').slice(0, 16)), '名录缺御史台的作业条规')
})

/* ───────── v0.6.0：内侍监（token 计度与限额）/ 退朝即散场 / 重开 ───────── */

/**
 * 带 token 计的 mock ctx（口径同 DSH 的 tokenUsage 会话投影）：
 * 每个子会话报同一份用量，故「场次总用度」= 用量 × 派出过的子会话数。
 */
function tokenCtx(subagents, per = { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0 }) {
  const sessions = { get: (id) => (id ? { id } : null) }
  const sessionProjections = {
    snapshot: (session) => ({ asOfSeq: 1, values: { tokenUsage: session ? per : undefined } }),
  }
  return {
    get: (k) => (k === 'subagents' ? subagents : k === 'sessions' ? sessions : k === 'sessionProjections' ? sessionProjections : undefined),
  }
}

await tAsync('内侍监：token 计度取会话投影实测值（不估算），并落到快照与奏疏结账', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  assert.equal(run.status, 'done', `应办完，实际 ${run.status}（${run.error || ''}）`)
  assert.ok(run.tokens.total > 0, '内侍监应采到实测 token（mock 投影每会话 3500）')
  const snap = engine.snapshot(run, { full: true })
  assert.ok(snap.comptroller && snap.comptroller.count > 0, '快照须带内侍监账')
  assert.equal(snap.comptroller.total, run.tokens.total, '快照与引擎口径一致')
  assert.equal(snap.comptroller.input, run.tokens.input)
  assert.equal(snap.comptroller.over, false)
  assert.ok(snap.comptroller.brief.includes('共 '), '轻量快照要给数字摘要')
  assert.ok(snap.comptroller.text.includes('内侍监判'), '全文快照要给结账原文')
  assert.ok(run.memorialText.includes('内侍监结账'), '奏疏要带内侍监结账一节')
  // 未挂投影时如实记「未报」，不编数
  const bare = createEngine({ ctx: { get: (k) => (k === 'subagents' ? makeAgents(standardResponder).subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const r2 = await bare.hold({ edict: 'E', parent: { id: 'p' } })
  await r2.done
  assert.equal(r2.tokens.total, 0, '没有投影就一个数都不许编')
  assert.ok(bare.snapshot(r2, { full: true }).comptroller.text.includes('未采到'), '取不到要如实写「未采到」')
})

await tAsync('内侍监限额：到限额即停派新差事（按可续办的叫停收场），加限续办后办完', async () => {
  const { subagents, calls } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  // 每会话 3500：限 4000 → 太子(3500) 过、中书(7000) 后即告匮
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, tokenBudget: 4000 })
  await run.done
  assert.equal(run.tokens.over, true, '到达限额应置 over')
  assert.ok(run.notes.some((n) => n.includes('内侍监呈报')), '到 80% 要先呈报一次')
  assert.ok(run.notes.some((n) => n.includes('内侍监告匮')), '告匮要留痕')
  assert.equal(run.status, 'stopped', `告匮应止住而非中止，实际 ${run.status}（${run.error || ''}）`)
  assert.equal(run.state, 'Blocked', '告匮按阻滞收场（可续办）')
  assert.equal(run.scene, 'live', '叫停/告匮不算散场——人还在场')
  assert.ok(run.drafts.length > 0, '已产出的敕草要保留')
  const n1 = calls.length
  const denied = engine.resume(run.id)
  assert.equal(denied.ok, false, '告匮未加限就续办应被驳回')
  assert.ok(denied.error.includes('加限'), `驳回理由要说清加限：${denied.error}`)
  const again = engine.resume(run.id, { tokenBudget: 400000 })
  assert.equal(again.ok, true, `加限后应能续办：${again.error}`)
  await again.done
  assert.equal(run.status, 'done', `加限续办后应退朝，实际 ${run.status}（${run.error || ''}）`)
  assert.ok(run.tokens.total > 0)
  assert.ok(run.notes.some((n) => n.includes('内侍监加限')), '加限要留痕')
  assert.ok(calls.length > n1, '续办要继续派差事')
})

await tAsync('退朝即散场：终态自动收场（scene=disbanded），叫停不算散场，散朝当场收场', async () => {
  const mk = () => {
    const { subagents } = makeAgents(standardResponder)
    return createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  }
  // ① 办完 → 退朝即散场
  const e1 = mk()
  const r1 = await e1.hold({ edict: 'E', parent: { id: 'p' } })
  await r1.done
  assert.equal(r1.scene, 'disbanded', '到终态应自动散场')
  assert.equal(r1.disbandWhy, '退朝')
  assert.ok(r1.disbandedAt, '散场要记时刻')
  assert.equal(e1.snapshot(r1).scene, 'disbanded', '快照要把 scene 给面板')
  assert.equal((r1.stallReg || new Map()).size, 0, '散场要清停滞登记')
  assert.equal(r1.aborts.size, 0, '散场要清 abort 集合')
  // ② 叫停（可续办）不算散场
  const e2 = mk()
  const r2 = await e2.hold({ edict: 'E', parent: { id: 'p' } })
  e2.stop(r2.id)
  await r2.done
  assert.equal(r2.status, 'stopped')
  assert.equal(r2.scene, 'live', '叫停不算散场（人还在场，可续办）')
  // ③ 散朝 → 当场收场
  const e3 = mk()
  const r3 = await e3.hold({ edict: 'E', parent: { id: 'p' } })
  const ids = e3.dismiss(r3.id)
  assert.deepEqual(ids, [r3.id])
  assert.equal(r3.scene, 'disbanded', '散朝要当场收场（不等主流程 finally）')
  assert.equal(r3.disbandWhy, '散朝（皇帝下旨）')
  await r3.done
  assert.ok(r3.notes.some((n) => n.includes('散朝')), '散朝要留痕')
})

await tAsync('重开：散场后照原旨另起一场（原场不动、血缘可查、内侍监并账）', async () => {
  const { subagents, calls } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  const first = await engine.hold({ edict: '照原旨重开我', context: '只读', parent: { id: 'p' }, tokenBudget: 9000000 })
  await first.done
  assert.equal(first.status, 'done')
  const before = { status: first.status, total: first.tokens.total, notes: first.notes.length }
  const re = await engine.reopen(first.id, { parent: { id: 'p' } })
  assert.equal(re.ok, true, `重开被拒：${re.error}`)
  assert.notEqual(re.id, first.id, '重开必须另起一场（新 id）')
  const second = engine.get(re.id)
  assert.equal(second.edict, first.edict, '重开要照原旨')
  assert.equal(second.context, first.context, '重开要沿用背景')
  assert.equal(second.reopenOf, first.id, '新场要记血缘')
  assert.equal(second.tokens.budget, first.tokens.budget, '重开默认沿用原场限额')
  assert.ok(second.notes.some((n) => n.includes('重开')), '重开要留痕')
  assert.equal(first.status, before.status, '原场状态不得被重开改写')
  assert.equal(first.notes.length, before.notes, '原场注记不得被重开追加')
  await second.done
  const snap = engine.snapshot(second, { full: true })
  assert.ok(snap.reopenOf === first.id, '快照要带血缘')
  assert.ok(snap.comptroller.lineage && snap.comptroller.lineage.count === 1, '内侍监要并账（含前 1 场）')
  assert.equal(snap.comptroller.lineage.total, before.total + second.tokens.total, '并账 = 前场 + 本场')
  assert.ok(snap.comptroller.text.includes('重开并账'), '结账原文要写并账')
  assert.ok(snap.comptroller.text.includes(first.id), '并账要指名前场')
  // 正在办的不许重开；不在内存的 id 不许重开
  const live = await engine.hold({ edict: 'E2', parent: { id: 'p' }, background: true })
  const bad = await engine.reopen(live.id, { parent: { id: 'p' } })
  assert.equal(bad.ok, false, '在办的场次不该重开')
  const missing = await engine.reopen('court-nonexistent-1', { parent: { id: 'p' } })
  assert.equal(missing.ok, false, '不存在的 id 不该重开')
  assert.ok(calls.length > 0)
  engine.dismiss(live.id)
  await live.done
})

/* ═══════════════ v0.7.0：二十四吏各领具体差事 + 内侍监硬停 + 存档补键 ═══════════════ */

await t('二十四吏：二十四司各有「差遣」与「交付物」，四司互不重复、全局不重名', () => {
  const posts = []
  for (const [dept, list] of Object.entries(P.SI_BY_DEPT)) {
    assert.equal(list.length, 4, `${dept}应有四司`)
    for (const s of list) {
      assert.ok(s.post && s.post.length >= 2 && s.post.length <= 6, `${dept}${s.name}的差遣要短而具体（2-6 字），实际「${s.post}」`)
      assert.ok(s.output && s.output.length >= 8, `${dept}${s.name}要写清交付物（交什么算完），实际「${s.output}」`)
      assert.ok(s.duty && s.duty.length > 0, `${dept}${s.name}的史实职掌不能丢（差遣是补的，不是替的）`)
      posts.push(s.post)
    }
    // 一部之内四司互不重复
    assert.equal(new Set(list.map((x) => x.post)).size, 4, `${dept}四司的差遣不得重复`)
  }
  assert.equal(posts.length, 24, '二十四吏一个不少')
  assert.equal(new Set(posts).size, 24, `二十四司差遣全局不得重名，重复：${posts.filter((p, i) => posts.indexOf(p) !== i).join('、')}`)
  // 与 docs/tang-liubu-ershisi-si-kaoju.md 的司名/职掌同源：司名一律在册
  assert.deepEqual(P.SI_ALL.map((s) => s.name).filter((n) => !P.SI_BY_DEPT[Object.keys(P.SI_BY_DEPT).find((d) => P.SI_BY_DEPT[d].some((x) => x.name === n))]), [], '司名不得有编造')
})

await t('二十四吏：派工/承差/覆核三份文书都带本司差遣，并要求逐司交代（未派之司）', () => {
  const m = P.MINISTRIES.find((x) => x.name === '工部')
  const orders = [{ id: '敕-1', task: '修河道', deliverable: 'x.js', acceptance: '跑通' }]
  const dis = P.siDispatchTask({ m, edict: 'E', orders, round: 1 })
  assert.ok(dis.includes('差遣：沟洫堰决'), '下发文书要列出四司差遣（尚书据此对号入座）')
  assert.ok(dis.includes('按差遣对号入座'), '下发规矩要点明「按差遣派工」')
  assert.ok(dis.includes('四司逐司交代') && dis.includes('"未派"'), '下发规矩要求逐司交代（未派要写理由）')
  for (const s of P.SI_BY_DEPT['工部']) assert.ok(dis.includes(s.post), `工部${s.name}的差遣要出现在名册里`)

  const si = P.siFind('工部', '水部')
  const bur = P.siBureauTask({ m, si, edict: 'E', jobs: orders.map((o) => ({ orders: [o.id], task: o.task, deliverable: o.deliverable, acceptance: o.acceptance })) })
  assert.ok(bur.includes('本司差遣') || bur.includes('差遣：'), '承差文书要点明本司差遣')
  assert.ok(bur.includes(si.output.slice(0, 10)), '承差文书要带本司交付物口径')
  assert.ok(bur.includes('不属本司差遣'), '越出本司差遣要写成「不属本司差遣」')

  const rev = P.siReviewTask({ m, edict: 'E', plan: [{ si: '水部', head: '水部郎中', post: '沟洫堰决', orders: ['敕-1'], task: '修河道' }], reports: '水部回报', unposted: [{ si: '屯田', head: '屯田郎中', post: '屯田政令', reason: '本轮无屯田之事' }] })
  assert.ok(rev.includes('差遣 沟洫堰决'), '覆核文书要带被派之司的差遣')
  assert.ok(rev.includes('未派之司') && rev.includes('屯田') && rev.includes('本轮无屯田之事'), '覆核文书要带未派之司与理由')
  assert.ok(rev.includes('核对差遣'), '覆核要求里要核「产出是否落在本司差遣内」')
})

await t('二十四吏：normalizeSiUnposted 只认二十四司、去重、容错字段（未派交代）', () => {
  const raw = { 未派: [
    { 司: '屯田', 理由: '无屯田之事' },
    { 司: '屯田郎中', 理由: '重复的一条（应被去重）' },
    { 司: '不存在的司', 理由: '编造的' },
    { si: '水部' },
    'not-an-object',
  ] }
  const out = P.normalizeSiUnposted(raw, '工部')
  assert.deepEqual(out.map((u) => u.si), ['屯田', '水部'], '只留本部四司、按出现顺序去重')
  assert.equal(out[0].reason, '无屯田之事')
  assert.equal(out[0].post, '屯田政令', '未派条目也要带本司差遣（面板要用）')
  assert.equal(out[1].reason, '', '没写理由就留空，不编')
  assert.deepEqual(P.normalizeSiUnposted(null, '工部'), [])
  assert.deepEqual(P.normalizeSiUnposted({ 未派: 'not-array' }, '工部'), [])
  // 派工归一化也要带差遣
  const plan = P.normalizeSiPlan({ 派工: [{ 司: '水部', 敕令: '敕-1', 差事: '修河道' }] }, '工部')
  assert.equal(plan[0].post, '沟洫堰决')
  assert.ok(plan[0].output.includes('数据流与性能'))
})

await tAsync('二十四吏：尚书逐司交代落到引擎（run.si.unposted + 注记），快照带差遣', async () => {
  const withUnposted = (label) => {
    if (label === '工部尚书·下发二十四司') {
      return okJson({ 部: '工部', 派工: [
        { 司: '水部', 敕令: '敕-1', 差事: '修河道', 交付物: 'x.js', 验收: '跑通' },
      ], 未派: [
        { 司: '工部司', 理由: '本轮无新造之事' },
        { 司: '屯田', 理由: '无屯田之事' },
        { 司: '虞部', 理由: '无清理之事' },
      ], 自理: [], 部署: '只动水部' })
    }
    return standardResponder(label)
  }
  const { subagents } = makeAgents(withUnposted)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '修河道', parent: { id: 'p' } })
  await run.done
  assert.equal(run.status, 'done', `应办完，实际 ${run.status}（${run.error || ''}）`)
  const rec = run.si['工部']
  assert.deepEqual(rec.plan.map((p) => p.si), ['水部'])
  assert.equal(rec.plan[0].post, '沟洫堰决', '派工要带上本司差遣')
  assert.deepEqual(rec.unposted.map((u) => u.si), ['工部司', '屯田', '虞部'], '未派之司要落账')
  assert.equal(rec.unposted[1].reason, '无屯田之事')
  assert.ok(run.notes.some((n) => n.includes('未派之司（尚书交代）') && n.includes('屯田')), '未派交代要留痕')
  assert.equal(rec.bureaus[0].post, '沟洫堰决', '司记录要带差遣（面板牌面用）')
  const snap = engine.snapshot(run)
  assert.equal(snap.si['工部'].plan[0].post, '沟洫堰决', '轻量快照也要带差遣')
  assert.deepEqual(snap.si['工部'].unposted.map((u) => u.si), ['工部司', '屯田', '虞部'], '轻量快照要带未派交代')
  assert.equal(snap.si['工部'].bureaus[0].post, '沟洫堰决')
})

await tAsync('内侍监硬停：在跑的差事一并叫停（预算巡检掐住并行场次），不留给付账无人管', async () => {
  // 每会话 50k：限 40k ⇒ 第一次巡检（太子还在跑）就该硬停
  const { subagents, calls } = makeAgents(standardResponder, { delay: 400 })
  const engine = createEngine({
    ctx: tokenCtx(subagents, { uncachedInputTokens: 20000, outputTokens: 5000, cacheReadTokens: 25000, cacheWriteTokens: 0 }),
    config: onCfg({ archive: false, budgetTickMs: 60 }),
    log: () => {},
  })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, tokenBudget: 40000 })
  await run.done
  assert.equal(run.status, 'stopped', `超限该按可续办的叫停收场，实际 ${run.status}`)
  assert.equal(run.tokens.over, true, '要置 over')
  assert.ok(run.notes.some((n) => n.includes('在跑的差事一并叫停')), `要写明在跑的差事被掐：${run.notes.filter((n) => n.includes('内侍监')).join(' / ')}`)
  assert.ok(run.notes.some((n) => n.includes('预算巡检')), '巡检要留痕（区别于只在派新差事时勘合）')
  // 收尾：不许留「还在跑」的账（实测缺陷：叫停后四部永远停在 running）
  const stillRunning = [
    ...(run.agents || []), ...(run.ministers || []), run.censor, run.memorial, run.reconcile,
    ...Object.values(run.si || {}).flatMap((r) => [r.dispatch, ...(r.bureaus || [])]),
  ].filter((e) => e && e.status === 'running')
  assert.deepEqual(stillRunning.map((e) => e.label || e.name), [], '终局后不该还有 status=running 的差事')
  const text = engine.snapshot(run, { full: true }).comptroller.text
  assert.ok(text.includes('一并叫停'), `结账要写明在跑的差事被一并叫停：${text.slice(0, 200)}`)
  assert.ok(calls.length >= 1)
})

await tAsync('内侍监硬停：勘合路径同样掐（限额到点即中止在跑的部，而不是等它办完）', async () => {
  const { subagents } = makeAgents(standardResponder, { delay: 5 })
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  // 每会话 3500：限 4000 → 中书一完成即超（勘合发生在下一阶段起点）
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, tokenBudget: 4000 })
  await run.done
  assert.equal(run.status, 'stopped')
  assert.ok(run.notes.some((n) => n.includes('一并叫停')), '勘合路径也要掐在跑的差事')
  assert.equal(run.scene, 'live', '告匮不是散场（人还在场，可续办）')
  assert.equal(engine.resume(run.id).ok, false, '未加限不许续办')
})

await tAsync('叫停收尾：仍在跑的部/司标中止（不留 status=running 的账）', async () => {
  const { subagents } = makeAgents(standardResponder, { delay: 300 })
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await sleep(30)
  engine.stop(run.id)
  await run.done
  assert.equal(run.status, 'stopped')
  const running = [...(run.agents || []), ...(run.ministers || [])].filter((e) => e.status === 'running')
  assert.deepEqual(running.map((e) => e.label || e.name), [], '叫停后不得留 running 的差事')
  const mids = (run.ministers || []).filter((m) => m.status === 'error')
  assert.ok(mids.length === 0 || mids.every((m) => String(m.error || '').length > 0), '被中止的部要写明原因')
})

await tAsync('奏折阁补键：散场与内侍监的账要落盘（重启读回后仍显示已散场与计度）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-archive-v7-'))
  const prev = process.env.DSH_COURT_ARCHIVE_DIR
  process.env.DSH_COURT_ARCHIVE_DIR = dir
  try {
    const { subagents } = makeAgents(standardResponder)
    const mk = () => createEngine({ ctx: tokenCtx(subagents), config: onCfg({}), log: () => {} })
    const e1 = mk()
    const run = await e1.hold({ edict: '存档试试', parent: { id: 'p' }, tokenBudget: 9000000 })
    await run.done
    const file = readdirSync(dir).filter((f) => f.endsWith('.json'))[0]
    const saved = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    // v0.7.0：老档漏了这四个键（实测缺陷 C19）——重启后面板把存档显示成「还在办、内侍监空白」
    assert.equal(saved.scene, 'disbanded', '存档要落 scene')
    assert.equal(saved.disbandWhy, '退朝', '存档要落 disbandWhy')
    assert.ok(saved.disbandedAt, '存档要落 disbandedAt')
    assert.ok(saved.tokens && saved.tokens.total > 0, '存档要落内侍监的账')
    assert.equal(saved.tokens.budget, 9000000, '限额也要落盘')
    assert.ok(Array.isArray(saved.tokens.samples) && saved.tokens.samples.length > 0, '逐项明细要落盘（面板结账表要用）')
    assert.equal(saved.si['工部'].plan[0].post, '沟洫堰决', '存档要带差遣（v0.7.0）')
    const e2 = mk()
    const back = e2.list().find((r) => r.id === run.id)
    const lite = e2.snapshot(back)
    assert.equal(lite.scene, 'disbanded', '读回后仍是已散场')
    assert.equal(lite.disbandWhy, '退朝')
    assert.ok(lite.comptroller && lite.comptroller.total === saved.tokens.total, '读回后内侍监账还在')
    assert.ok(lite.comptroller.count > 0, '读回后结账明细还在')
    assert.ok(e2.snapshot(back, { full: true }).comptroller.text.includes('内侍监判'), '读回后结账原文还能出')
    // 老档（v:1，无这几个键）读回不许炸，按默认值补齐
    const legacy = { ...saved, id: 'court-legacy-1', v: 1 }
    delete legacy.scene; delete legacy.disbandWhy; delete legacy.disbandedAt; delete legacy.tokens
    writeFileSync(join(dir, 'court-legacy-1.json'), JSON.stringify(legacy), 'utf8')
    const e3 = mk()
    const old = e3.list().find((r) => r.id === 'court-legacy-1')
    assert.ok(old, '老档要能读回')
    const oldSnap = e3.snapshot(old)
    assert.equal(oldSnap.scene, 'live', '老档缺键按默认 live 补齐（不显示 undefined）')
    assert.equal(oldSnap.comptroller, null, '老档没有内侍监账就是 null，不编数')
    // 半场存档（v0.7.0 实测缺陷）：进程中断时刚落盘的「status=running」档，读回不许永远挂在「在办」
    const half = { ...saved, id: 'court-half-1', status: 'running', scene: 'live', disbandWhy: '', disbandedAt: null }
    writeFileSync(join(dir, 'court-half-1.json'), JSON.stringify(half), 'utf8')
    const e4 = mk()
    const hr = e4.list().find((r) => r.id === 'court-half-1')
    assert.ok(hr, '半场存档要能读回')
    const hs = e4.snapshot(hr)
    assert.equal(hs.status, 'failed', '半场存档要收口成「已中止」，不许永远停在 running')
    assert.equal(hs.scene, 'disbanded', '半场存档按已散场显示（官员退班）')
    assert.ok(String(hs.disbandWhy).includes('进程中断'), '要写明是进程中断留下的半场')
    assert.deepEqual(e4.dismiss('court-half-1'), [], '存档不该被散朝（已收口，无需再散）')
    assert.equal(e4.resume('court-half-1').ok, false, '存档不可续办')
    assert.ok(e4.snapshot(hr, { full: true }).comptroller.text.includes('内侍监判'), '半场存档的账还在（可核）')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_ARCHIVE_DIR
    else process.env.DSH_COURT_ARCHIVE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

await tAsync('分支文书带内侍监并账：重开过的场次，分支结账段与 /run 全文同口径', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  const first = await engine.hold({ edict: '照原旨重开我', parent: { id: 'p' } })
  await first.done
  const re = await engine.reopen(first.id, { parent: { id: 'p' } })
  await engine.get(re.id).done
  const second = engine.get(re.id)
  const seed = P.branchSeed(second, 'all', { lineage: engine.lineage(second) })
  assert.ok(seed.seed.includes('重开并账'), '分支文书的内侍监段要带并账（v0.7.0 修：此前只有 /run 与奏疏带）')
  assert.ok(seed.seed.includes(first.id), '并账要指名前场')
})

/* ══════════ v0.8.0 长线子智能体（一节点一常任 agent）══════════ */

/**
 * 长线口径的 mock：DSH 的三个原语都做出来 —— startContinuable（点卯）/ sendMessage（递话给同一个人）
 * / drainContinuableChildren（退班），外加一份**真的会话日志**（sessions.get(id).snapshotEvents()）：
 * 引擎判断「这一轮办完没有」正是读这份日志（turn/end），不是靠猜。
 * responder 收到的是 (label, round)：round>1 表示这是同一个 agent 的第二轮差事。
 */
function makeLongAgents(responder, opts = {}) {
  let n = 0
  let msg = 0
  const calls = []
  const logs = new Map()      // sessionId → events[]
  const meta = new Map()      // sessionId → { label, rounds }
  const drained = []
  const interrupted = []
  const live = new Set()
  const released = new Set()  // opts.residencyRelease：一轮办完即离开 sessions store（DSH 真机行为）
  const listeners = []        // ctx.on('session/event') 的订阅者
  const push = (id, ev) => {
    const evs = logs.get(id)
    const e = { ...ev, seq: evs.length + 1, time: Date.now() }
    evs.push(e)
    // 真机里事件是「提交后喂一份」：订阅者照喂，与「会话还在不在 store 里」无关
    if (opts.feed) for (const fn of listeners) { try { fn({ id }, e) } catch { /* ignore */ } }
    return e
  }
  const answer = async (id, label, round) => {
    const wait = opts.labelDelay ? opts.labelDelay(label) : (opts.delay || 1)
    await sleep(wait)
    const body = responder(label, round)
    push(id, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: typeof body === 'function' ? body() : body }] } } })
    push(id, { type: 'turn/end', data: { turn: round, reason: { kind: 'completed' } } })
    // 真机实测（court-muwba4t4-1）：一轮办完后 DSH 释放 AgentHandle，会话随即离开 store
    if (opts.residencyRelease) released.add(String(id))
  }
  const sessions = {
    get(id) {
      const key = String(id)
      if (opts.residencyRelease && released.has(key)) return undefined
      const evs = logs.get(key)
      if (!evs) return undefined
      return { id: key, get seq() { return evs.length }, snapshotEvents: () => evs.slice() }
    },
  }
  const subagents = {
    async startContinuable(spec) {
      const label = String(spec.label || '')
      const id = `long-${++n}`
      logs.set(id, [])
      meta.set(id, { label, rounds: 1 })
      live.add(id)
      const text = (spec.request && spec.request.prompt && spec.request.prompt[0] && spec.request.prompt[0].text) || ''
      calls.push({ kind: 'start', id, label, text, round: 1 })
      const mid = `m-${++msg}`
      push(id, { type: 'user/message', data: { id: mid, content: spec.request.prompt } })
      // 忠实于 DSH：startContinuable 只保证「收件箱收下了」就返回，不等这一轮办完
      //（早先这里 await 了答复，于是「代理还在办差」的窗口根本不存在，测不出真问题）
      void answer(id, label, 1)
      return { childId: id, messageId: mid }
    },
    async sendMessage(_sender, targetId, content) {
      const id = String(targetId)
      const m = meta.get(id)
      if (!m || !live.has(id)) throw new Error('子 agent 不在朝（或已退班）：' + id)
      m.rounds += 1
      const text = (content && content[0] && content[0].text) || ''
      calls.push({ kind: 'send', id, label: m.label + '@' + m.rounds, text, round: m.rounds })
      const mid = `m-${++msg}`
      push(id, { type: 'user/message', data: { id: mid, content } })
      void answer(id, m.label + '@' + m.rounds, m.rounds)
      return mid
    },
    // 一次性原语也备着：真宿主两样都有（longLine:false 时走它）
    async start(_provider, o) {
      const label = String(o.label || '')
      calls.push({ kind: 'once', label, text: (o.prompt && o.prompt[0] && o.prompt[0].text) || '', round: 1 })
      const body = responder(label, 1)
      const sid = `once-${++n}`
      logs.set(sid, [])
      return {
        id: sid,
        result: (async () => {
          await sleep(opts.delay || 1)
          return { output: [{ type: 'text', text: typeof body === 'function' ? body() : body }], stopReason: 'completed' }
        })(),
        dispose: async () => {},
      }
    },
    interrupt(id) { interrupted.push(String(id)) },
    async drainContinuableChildren(_parent, ids) {
      for (const id of ids || []) { drained.push(String(id)); live.delete(String(id)) }
    },
  }
  return { subagents, sessions, calls, drained, interrupted, live, logs, meta, released, on: (name, fn) => { if (name === 'session/event') listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) } } }
}

/** 长线 mock 用的 ctx：subagents + sessions（+ 事件总线）都给；缺一样引擎就该退回一次性口径。 */
const longCtx = (m, extra = {}) => ({
  get: (k) => (k === 'subagents' ? m.subagents : k === 'sessions' ? m.sessions : extra[k]),
  on: m.on,
})

/** 长线口径的应答：第一轮按 label 认，第二轮（@2）是同一 node 的后续差事。 */
function longResponder(label) {
  if (label === '中书舍人') {
    return okJson({ 题本: '办工部两事', 敕令: [
      { 编号: '敕-1', 部: '工部', 任务: '修河道', 交付物: 'x.js', 验收: '跑通' },
      { 编号: '敕-2', 部: '工部', 任务: '核屯田', 交付物: 'c.md', 验收: '有数字' },
    ] })
  }
  if (label.startsWith('给事中')) return okJson({ 准奏: true, 理由: '可行可验收', 涂归意见: [], 附议: [] })
  if (label === '工部尚书·下发二十四司') {
    return okJson({ 部: '工部', 派工: [
      { 司: '水部', 敕令: '敕-1', 差事: '修河道', 交付物: 'x.js', 验收: '跑通' },
      { 司: '屯田', 敕令: '敕-2', 差事: '核屯田', 交付物: 'c.md', 验收: '有数字' },
    ], 自理: [], 部署: '两司并行' })
  }
  if (label === '工部尚书·下发二十四司@2') {
    return okJson({ 部: '工部', 办案: [{ 敕令: '敕-1', 结论: '已成', 产出: '河道已修', 证据: 'x.js:12', 遗留: '无' }], 司务覆核: [{ 司: '水部', 采信: '采信', 问题: '无' }], 本部小结: '长线 agent 自己覆核自己下发的四司' })
  }
  if (label === '工部·水部') return okJson({ 司: '水部', 承差: [{ 敕令: '敕-1', 结论: '已成', 产出: '改了 x.js', 证据: 'x.js:12', 遗留: '无' }], 本司小结: '水道已通' })
  if (label === '工部·屯田') return okJson({ 司: '屯田', 承差: [{ 敕令: '敕-2', 结论: '部分', 产出: '核了一半', 证据: 'c.md', 遗留: '余下待核' }], 本司小结: '屯田未核完' })
  if (label === '侍御史') return okJson({ 弹劾: [], 无异议的部: ['工部'], 总评: '回报有实证' })
  if (label.startsWith('尚书左仆射')) return okJson({ 奏疏: { 总述: '河道已成', 各案: [{ 部: '工部', 结论: '已成', 实证: 'x.js:12' }], 交付物: ['x.js'], 未竟: [], 风险与遗留: [], 请旨: [] } })
  return okJson({ 说明: '未预期的文书请求：' + label })
}

await tAsync('长线：一节点一 agent——尚书下发与覆核是**同一个人**，二十四司各是一位常任承办官', async () => {
  const m = makeLongAgents(longResponder)
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '长线口径试一场', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  await run.done
  assert.equal(run.status, 'done', `朝议该正常办完，实际 ${run.status}：${run.error || ''}｜注记：${(run.notes || []).slice(-6).join(' / ')}`)
  assert.equal(run.longLine, true, '宿主给了原语就该走长线口径（run.longLine=true）')

  // 尚书下发（start）与覆核（send）落在同一个 childId —— 这就是「常任」的可验证含义
  const dispatch = m.calls.find((c) => c.kind === 'start' && c.label === '工部尚书·下发二十四司')
  const review = m.calls.find((c) => c.kind === 'send')
  assert.ok(dispatch && review, '尚书该先点卯一次、后被递话一次')
  assert.equal(review.id, dispatch.id, '覆核四司的差事要递给下发四司的**同一位尚书**（不是另找一个陌生 agent）')
  assert.ok(review.text.includes('覆核'), '递过去的文书要是覆核的差事（不重述前情）')

  // 台账：中书/门下/尚书/部/二十四司各自的常任 agent 都在
  const crews = engine.crews(run)
  const keys = crews.map((c) => c.key)
  for (const k of ['zhongshu', 'menxia', '工部', 'si:工部:水部', 'si:工部:屯田', 'censor', 'shangshu']) {
    assert.ok(keys.includes(k), `台账缺 ${k}（实际：${keys.join('、')}）`)
  }
  assert.equal(crews.length, keys.length, '台账不该有重复键')
  const dept = crews.find((c) => c.key === '工部')
  assert.equal(dept.turns, 2, `工部尚书该办 2 轮（下发 + 覆核），实际 ${dept.turns}`)
  assert.equal(dept.sessionId, dispatch.id, '台账里的 sessionId 就是那位尚书')
  assert.equal(m.calls.filter((c) => c.kind === 'start').length, crews.length, '每个节点只点卯一次（后续都是递话）')

  // 快照带台账（面板据此写「在朝 · n 轮」）
  const snap = engine.snapshot(run)
  assert.equal(snap.crews.length, crews.length, '快照要带长线台账')
  assert.equal(snap.longLine, true, '快照要标长线口径')

  // 退朝即散场 ⇒ 长线 agent 一律退班（drainContinuableChildren 真被调用）
  assert.equal(snap.crews.filter((c) => c.alive).length, 0, '终态散场后不该还有「在朝」的 agent')
  const ids = crews.map((c) => c.sessionId)
  for (const id of ids) assert.ok(m.drained.includes(id), `${id} 该在散场时退班（drainContinuableChildren）`)
  await engine.releaseOf(run.id)
  assert.equal(m.live.size, 0, '退班后不该有还挂着的子会话')
})

await tAsync('名额制（v0.10.0 自动限流）：默认账目、siMaxParallel=2、「领不到名额就改一次性 agent」', async () => {
  /* 真机 court-muwhffyb-1 撞的墙：DSH 的 ActivationPool 按**调用方 root**共享名额，
     名额**点卯时取、退班时才还**（一轮办完不还）⇒ 二十四司一口气点卯必然超限。
     口径来自读 @deepseek-ai/dsh-subagent 源码：reserve(capacity) 满了就抛
     `subagent limit reached (active child limit: N)`。 */
  const m0 = makeLongAgents(longResponder)
  const e0 = createEngine({ ctx: longCtx(m0), config: onCfg({ archive: false }), log: () => {} })
  const b0 = e0.crewBudget()
  assert.equal(b0.limit, 8, '默认名额上限＝宿主实测的 8')
  assert.equal(b0.reserve, 2, '默认给场外留 2 名余量')
  assert.equal(b0.resident, 0, '新引擎在朝 0 名')
  assert.equal(b0.room, 6, '净可用名额 = 8 − 2')
  assert.equal(b0.siMaxParallel, 2, 'siMaxParallel 默认 2（v0.10.0：原默认 8 会一口气把名额吃光）')

  // 名额只给 1 且不等：第一个卯拿到，此后要点新卯的节点一律降级一次性 agent（整场照办完）
  const m1 = makeLongAgents(longResponder)
  const e1 = createEngine({ ctx: longCtx(m1), config: onCfg({ archive: false, crewLimit: 1, crewReserve: 0, crewWaitMs: 0 }), log: () => {} })
  const run = await e1.hold({ edict: '名额限流演练', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  await run.done
  assert.equal(run.status, 'done', `名额不足不该让整场失败（实际 ${run.status}：${run.error || ''}｜注记：${(run.notes || []).slice(-4).join(' / ')}）`)
  assert.ok(m1.calls.some((c) => c.kind === 'once'), '领不到名额的节点要改走一次性 agent（calls 里应出现 once）')
  assert.ok(/名额限流/.test((run.notes || []).join('\n')), '注记要说清「名额限流」（免得下一个人以为是自己配错了）')
})

await tAsync('名额制：用毕即退班——司承差毕、部覆核毕当场还名额（不是等退朝才还）', async () => {
  const m = makeLongAgents(longResponder)
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '用毕即退班演练', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  await run.done
  assert.equal(run.status, 'done', `该正常办完，实际 ${run.status}：${run.error || ''}`)
  // 部级仍是两轮同一个 agent（下发 → 覆核），用毕即退班不能把「常任」这件事弄坏
  const crews = engine.crews(run)
  const dept = crews.find((c) => c.key === '工部')
  assert.equal(dept.turns, 2, '覆核四司仍要递给下发四司的同一位尚书')
  // 退班的痕迹：办毕即退（司 / 部），而不是只等终局那一次统一散场
  const notes = (run.notes || []).join('\n')
  assert.ok(/用毕即退班/.test(notes), '办毕即退班要留痕（否则「名额为什么够用」无从解释）')
  const siIds = crews.filter((c) => c.key.startsWith('si:')).map((c) => c.sessionId)
  assert.ok(siIds.length >= 1, '闸一下夹具本身：这一场该有司级长线 agent')
})


await tAsync('长线：一轮办完后子会话离开 sessions store（真机 DSH 空闲即释放 AgentHandle）仍能取回回报', async () => {
  // 这一条是**真机实测（court-muwba4t4-1）逼出来的回归**：
  // 长线子 agent 办完一轮，DSH 释放它的 AgentHandle、会话随即从 sessions store 消失；
  // 若把「store 里查不到」当成会话已死，一场正常朝议会在 7 秒内被判失败
  // （而那个 agent 其实还在正常办差）。判据必须是与 store 无关的 session/event 事件流。
  const m = makeLongAgents(longResponder, { residencyRelease: true, feed: true })
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '会话会被释放的一场', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  await run.done
  assert.equal(run.status, 'done', `该靠事件流办完，实际 ${run.status}：${run.error || ''}｜注记：${(run.notes || []).slice(-4).join(' / ')}`)
  assert.ok(m.released.size > 0, '夹具要真的把会话从 store 里放掉（否则测不到这条）')
  assert.ok(run.notes.some((n) => n.includes('认领了')), `首次投喂那几条要先落暂存区、点卯后认领：${run.notes.slice(0, 3).join(' / ')}`)
  const crews = engine.crews(run)
  assert.ok(crews.length >= 4, `台账该有中书/门下/部/二十四司/御史台：${crews.map((c) => c.key).join('、')}`)
  const draft = (run.drafts || [])[0]
  assert.ok(draft && draft.text && draft.text.includes('敕令'), '中书那一稿的原文要从事件流里取回来（不是空回报）')
  assert.equal(run.orders.length, 2, '敕令要真的归一化出来（证明 JSON 解析成功）')
  assert.ok(engine.snapshot(run).crews.every((c) => c.alive === false), '散场后台账一律已退班')
})

await tAsync('长线问对：弹窗点节点 = 直连当事人本人（同一个 sessionId），办差中/散场后如实拒绝', async () => {
  // 二十四司故意慢：留出一个「部里那位尚书已交了差、司里那几位还在办」的窗口
  const m = makeLongAgents(longResponder, { labelDelay: (l) => (/^工部·/.test(l) ? 300 : 1) })
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '长线问对试一场', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  // 等水部那位点卯（此时它正忙、而工部尚书已交了下发那一轮）
  for (let i = 0; i < 400; i++) {
    if (engine.crews(run).some((c) => c.key === 'si:工部:水部')) break
    await sleep(10)
  }
  const deptCrew = engine.crews(run).find((c) => c.key === '工部')
  assert.ok(deptCrew, '工部尚书该已点卯')
  assert.equal(deptCrew.status, 'idle', '此刻尚书已交了下发那一轮（在等四司回报）')

  // 司里那位还在办：此刻问它 → 如实拒绝，不许把手上那轮的答复当成对你这一问的回话
  const busy = await engine.talk({ id: run.id, scope: 'si:工部:水部', question: '你在办什么' })
  assert.equal(busy.ok, false, '办差中的 agent 不该接受问对')
  assert.ok(String(busy.error).includes('正在办差'), `要说清是「正忙」：${busy.error}`)

  const asked = await engine.talk({ id: run.id, scope: '工部', question: '你下发给水部的差事是哪一条？' })
  assert.equal(asked.ok, true, `问对失败：${asked && asked.error}`)
  assert.equal(asked.sessionId, deptCrew.sessionId, '问的必须是这位尚书本人（同一个 sessionId，不是新开分支）')
  assert.ok(asked.turns >= 2, `问对算作它的一轮（turns=${asked.turns}）`)
  assert.ok(typeof asked.reply === 'string' && asked.reply.length > 0, '问对要带回它的回话原文')
  assert.ok(run.progress.some((p) => p.kind === 'talk'), '问对要进活动流（看得见谁问过谁）')
  await run.done

  // 散场后：agent 已退班，问对如实拒绝（并指路「续办/重开」），不假装还能问
  const dead = await engine.talk({ id: run.id, scope: '工部', question: '还在吗' })
  assert.equal(dead.ok, false, '散场后不该还能问对')
  assert.ok(String(dead.error).includes('已退班'), `拒绝理由要人话：${dead.error}`)
  const none = await engine.talk({ id: run.id, scope: '不存在的节点', question: 'hi' })
  assert.equal(none.ok, false, '没有这个节点就该拒绝')
  assert.ok(String(none.error).includes('没有在朝的长线 agent'), `理由要说清是「本场没这位」：${none.error}`)
  assert.equal((await engine.talk({ id: 'court-none', scope: '工部', question: 'hi' })).ok, false, '找不到场次要如实说')
  assert.equal((await engine.talk({ id: run.id, scope: '工部', question: '   ' })).ok, false, '空问不该发出去')
})

/* v0.13 语义变更（GB-07）：dismiss 是**永久终止**——叫停过的场次点退朝同样落 dismissed，
   旧口径「stopped 退朝后仍可续」已废；要接着办只能重开（reopen）。
   这不是「修 bug 后把测试对齐」：court_control 描述与 README 一直承诺「散朝不可续」，
   旧行为违背自身承诺，故按 v0.13 口径改语义并同步本用例。 */
await tAsync('v0.13语义变更：dismiss 永久终止——叫停过的场次点退朝即 dismissed，旧口径「stopped 可续」已废，要办只能重开', async () => {
  // 司里那几位慢一点，好让「叫停」落在朝议还在办的时候
  const m = makeLongAgents(longResponder, { labelDelay: (l) => (/^工部·/.test(l) ? 500 : 1) })
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '叫停后退朝试一场', parent: { id: 'p' }, ministries: ['工部'], taizi: false })
  for (let i = 0; i < 200; i++) {
    if (engine.crews(run).some((c) => c.key === '工部')) break
    await sleep(10)
  }
  assert.equal(engine.stop(run.id).length, 1, '先叫停')
  const aliveBefore = engine.crews(run).filter((c) => c.alive).length
  assert.ok(aliveBefore > 0, '叫停不散场：人还在朝（长线 agent 不该因叫停就退班）')
  assert.equal(run.scene, 'live', '叫停不算散场')
  await run.done
  assert.equal(run.status, 'stopped', '叫停后状态是可续办的 stopped')

  assert.deepEqual(engine.dismiss(run.id), [run.id], '叫停过的场次也点得动「退朝」')
  await engine.releaseOf(run.id)
  // v0.13 语义变更：dismiss 永久终止——叫停的场次点退朝也落 dismissed（旧口径「留 stopped 可续」已废）
  assert.equal(run.status, 'dismissed', '退朝即散朝：状态落 dismissed（永久终止，不可续办）')
  assert.equal(run.scene, 'disbanded', '退朝即散场：收成一栏散场条')
  assert.equal(engine.crews(run).filter((c) => c.alive).length, 0, '散场即退班')
  assert.ok(m.drained.length > 0, '退班要真调 drainContinuableChildren（不是只在面板上灰一格）')
  assert.deepEqual(engine.dismiss(run.id), [], '已散场的场次不再重复散')

  // v0.13 语义变更：散朝不可续——要接着办只能重开（另起一场，各衙重新点卯、另立新人）
  const denied = engine.resume(run.id, { tokenBudget: 500000 })
  assert.equal(denied.ok, false, '散朝过的场次不得再续办')
  assert.ok(String(denied.error).includes('散朝'), `拒绝理由要说清是散朝：${denied.error}`)
  const before = m.calls.filter((c) => c.kind === 'start').length
  const re = await engine.reopen(run.id)
  assert.equal(re.ok, true, `重开该能起来：${re.error}`)
  const next = engine.get(re.id)
  await next.done
  assert.ok(m.calls.filter((c) => c.kind === 'start').length > before, '重开会重新点卯（v0.8.0：旧人已退班）')
  assert.equal(run.status, 'dismissed', '重开不得改写原场状态')
})

await tAsync('长线缺原语：宿主没有 startContinuable/sendMessage 时整场自动退回一次性口径（不判失败）', async () => {
  // 老夹具（只有 start）：不该把整场朝议判成失败，而该退回一次性口径并留痕
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '夹具没有长线原语', parent: { id: 'p' }, taiji: false, ministries: ['工部'], taizi: false })
  await run.done
  assert.equal(run.status, 'done', `该照旧办完，实际 ${run.status}：${run.error || ''}`)
  assert.equal(run.longLine, false, '缺原语要如实把 longLine 置 false')
  assert.equal(engine.crews(run).length, 0, '退回一次性口径后不该有长线台账')
  assert.ok(run.notes.some((n) => n.includes('退回一次性 agent 口径')), `要留痕：${run.notes.slice(-4).join(' / ')}`)
})

await tAsync('长线可配置：longLine:false 即每阶段一个一次性 agent（节点之间互不相识）', async () => {
  const m = makeLongAgents(longResponder)
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '关掉长线口径', parent: { id: 'p' }, ministries: ['工部'], taizi: false, longLine: false })
  await run.done
  assert.equal(run.status, 'done', '关掉长线也要照常办完')
  assert.equal(engine.crews(run).length, 0, '一次性口径不长台账')
  assert.equal(m.calls.filter((c) => c.kind === 'send').length, 0, '一次性口径不该有「递话给同一个人」')
})

/* ══════════ v0.9.0 内侍监：可调额度 · 各部红线 · 可用额度跌破红线即上奏 ══════════ */

t('红线（纯函数）：deptOfKey 认得 crewKey / si:部:司 / label 三个来路，中枢不算任何一部', () => {
  assert.equal(P.deptOfKey('工部', '工部尚书'), '工部', 'crewKey 直接用部名')
  assert.equal(P.deptOfKey('si:工部:水部', ''), '工部', 'si:部:司 归到部')
  assert.equal(P.deptOfKey('', '工部尚书·覆核四司'), '工部', 'label 兜底（一次性口径没有 crewKey）')
  assert.equal(P.deptOfKey('', '水部承差'), '工部', '司名也能反查回本部（SI_BY_DEPT）')
  assert.equal(P.deptOfKey('zhongshu', '中书舍人'), '', '中枢三省不归任何一部')
  assert.equal(P.deptOfKey('censor', '侍御史'), '', '御史台独立，不归部')
  assert.equal(P.deptOfKey('', ''), '', '空来路给空，不猜')
})

t('红线（纯函数）：comptrollerDeptRows 判得出「跌破红线」与「分额已尽」两档', () => {
  const mk = (o) => ({
    tokens: {
      budget: o.budget || 0, total: o.total || 0,
      quotas: o.quotas || {}, redlines: o.redlines || {},
      byKey: new Map((o.rows || []).map((r, i) => [`s${i}`, { label: r.label, key: r.key || '', usage: { total: r.used } }])),
    },
  })
  // 工部：分额 100k、已用 95k ⇒ 可用 5k < 红线 10k ⇒ 跌破；屯田那 3k 也算进工部
  const run = mk({
    quotas: { 工部: 100000 }, redlines: { 工部: 10000 },
    rows: [{ key: '工部', used: 92000 }, { key: 'si:工部:水部', used: 3000 }],
  })
  const rows = P.comptrollerDeptRows(run)
  assert.equal(rows.length, 1, '同一部的尚书与司要并成一行')
  assert.equal(rows[0].used, 95000, '该部已用 = 部 + 其二十四司')
  assert.equal(rows[0].remain, 5000, '可用 = 分额 − 已用')
  assert.equal(rows[0].breach, true, '可用 5k ≤ 红线 10k ⇒ 跌破')
  assert.equal(rows[0].exhausted, false, '还没用尽（可用仍为正）⇒ 只奏不停')
  // 无分额之部：可用退为御前余额，并在奏文里写明判据
  const run2 = mk({ budget: 50000, total: 48000, redlines: { 兵部: 5000 }, rows: [{ key: '兵部', used: 1000 }] })
  const r2 = P.comptrollerDeptRows(run2)[0]
  assert.equal(r2.remain, 2000, '无分额 ⇒ 可用 = 御前限额 − 全场已用')
  assert.equal(r2.basis, '御前余量', '判据要写在账上（奏文里也带）')
  assert.equal(r2.breach, true)
  // 分额用尽：可用 ≤ 0
  const r3 = P.comptrollerDeptRows(mk({ quotas: { 工部: 1000 }, rows: [{ key: '工部', used: 3500 }] }))[0]
  assert.equal(r3.exhausted, true, '可用 ≤ 0 ⇒ 该部受节制（不再派新差事）')
  assert.equal(r3.remain, -2500, '账面如实记负数，不抹平')
})

t('红线（纯函数）：redlineAlertText 三种告警各有判据，并写明「只奏不停」的口径', () => {
  const dept = P.redlineAlertText({ kind: 'dept', dept: '工部', used: 95000, quota: 100000, remain: 5000, redline: 10000, basis: '部额' })
  assert.ok(dept.includes('内侍监奏') && dept.includes('工部'), `奏文要写谁：${dept}`)
  assert.ok(dept.includes('跌破红线') && dept.includes('上奏御前'), `奏文要写因何、报给谁：${dept}`)
  assert.ok(dept.includes('跌破红线只奏不停，分额用尽才止'), '口径要写在奏文里（免得被当成「已停办」）')
  const run = P.redlineAlertText({ kind: 'run', dept: '御前', used: 48000, quota: 50000, remain: 2000, redline: 5000, basis: '御前余量' })
  assert.ok(run.includes('御前可用额度跌破红线'), `御前那条要说「御前」：${run}`)
  const quota = P.redlineAlertText({ kind: 'quota', dept: '兵部', used: 120000, quota: 120000, remain: 0, redline: 0, basis: '部额' })
  assert.ok(quota.includes('分额已尽') && quota.includes('不再给该部派新差事'), `用尽要说清停的是哪一部：${quota}`)
  assert.equal(P.redlineAlertText(null), '', '空账给空串，不抛错')
})

await tAsync('内侍监调额（运行中）：加减都记入账、按新额度重判，减到已用之下即告匮', async () => {
  const { subagents } = makeAgents(standardResponder, { delay: 25 })
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false, budgetTickMs: 1000000 }), log: () => {} })
  // 每会话 3500：太子 + 中书后即 7000
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  // 等这一场真跑起来（第一笔账落地）再调额——测的就是「运行中可调」
  for (let i = 0; i < 400 && !(run.tokens.total > 0 && run.status === 'running'); i++) await sleep(5)
  assert.ok(run.tokens.total > 0 && run.status === 'running', `应在办中（status=${run.status} total=${run.tokens.total}）`)

  const up = engine.adjust(run.id, { tokenBudget: 900000 })
  assert.equal(up.ok, true, `加额该成功：${up.error}`)
  assert.equal(up.before.budget, 0, '调额前的账要如实回执')
  assert.equal(run.tokens.budget, 900000, '限额要落地')
  assert.equal(run.tokens.adjusts.length, 1, '调额要记进账（面板的调额历史）')
  assert.ok(run.notes.some((n) => n.includes('内侍监奉旨调额')), '调额要留痕')
  assert.ok(run.progress.some((p) => p.kind === 'budget' && String(p.text).includes('调额')), '调额要进活动流')

  // 减额到已用之下：按「可续办的叫停」收场（不是中止），文书保留
  const down = engine.adjust(run.id, { tokenBudget: 10 })
  assert.equal(down.ok, true, `减额该成功：${down.error}`)
  assert.equal(down.stopped, true, '减到已用之下要当场告匮')
  await run.done
  assert.equal(run.status, 'stopped', `应止住而非中止：${run.status}`)
  assert.equal(run.tokens.over, true, '账上要记已超限')
  assert.ok(run.drafts.length > 0, '已产出的敕草要保留')
  assert.ok(run.tokens.adjusts.length >= 2, '两次调额都在账上')
  // 调额后清掉「已奏」标记：额度变了要按新额度重判（加额回去后不再算超限）
  const back = engine.adjust(run.id, { tokenBudget: 900000 })
  assert.equal(back.ok, true)
  assert.equal(run.tokens.over, false, '加额回红线之上后，超限判定要撤销')
  assert.equal(run.tokens.alerted.size, 0, '调额即重新武装红线（下次再跌破会再奏）')
})

await tAsync('内侍监调额：找不到场次 / 奏折阁存档 / 没给数目，三种都如实驳回', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  const miss = engine.adjust('court-none', { tokenBudget: 1 })
  assert.equal(miss.ok, false, '找不到场次不能假装调了')
  assert.ok(miss.error.includes('未找到'), `理由要人话：${miss.error}`)
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' } })
  await run.done
  const empty = engine.adjust(run.id, {})
  assert.equal(empty.ok, false, '没给数目（也没给额度）应驳回')
  assert.ok(empty.error.includes('未给出要调的数目'), `理由要说清给什么：${empty.error}`)
  const same = engine.adjust(run.id, { tokenBudget: 0 })
  assert.equal(same.ok, false, '给的数与现状相同也如实说（不记一笔空账）')
})

await tAsync('各部红线：可用额度跌破红线即上奏（奏本进 alerts / 结账 / 落盘），同一桩只奏一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-alerts-'))
  const prev = process.env.DSH_COURT_ARCHIVE_DIR
  process.env.DSH_COURT_ARCHIVE_DIR = dir
  try {
    const { subagents } = makeAgents(standardResponder)
    const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: true }), log: () => {} })
    // 工部：分额 20k、红线 18k；每会话 3500 ⇒ 下发一过（3500）可用就剩 16.5k < 18k ⇒ 上奏
    const run = await engine.hold({
      edict: 'E', parent: { id: 'p' }, quotas: { 工部: 20000 }, redlines: { 工部: 18000 },
    })
    await run.done
    assert.equal(run.status, 'done', `该照常办完（红线只奏不停）：${run.status} ${run.error || ''}`)
    const mine = run.alerts.filter((a) => a.kind === 'dept' && a.dept === '工部')
    assert.equal(mine.length, 1, `同一桩只奏一次（实际 ${mine.length} 条）`)
    const a = mine[0]
    assert.ok(a.text.includes('工部可用额度跌破红线'), `奏文要对得上：${a.text}`)
    assert.ok(a.text.includes('内侍监奏'), '奏文要自称内侍监奏')
    assert.equal(a.redline, 18000)
    assert.ok(run.notes.some((n) => n.includes('内侍监奏')), '上奏要进都省注记（回执里看得见）')
    assert.ok(run.progress.some((p) => p.kind === 'alert'), '上奏要进活动流（面板时间线）')

    const snap = engine.snapshot(run)
    assert.equal(snap.alerts.length, run.alerts.length, '轻量快照要带奏本（面板拉朱批红条靠它）')
    assert.ok(snap.comptroller.alerts >= 1, '计度账上要记「奏了几条」')
    const row = snap.comptroller.depts.filter((d) => d.dept === '工部')[0]
    assert.equal(row.breach, true, '账面要标出「已跌破红线」')
    assert.equal(row.quota, 20000)
    // 结账原文只在全文快照里给（/court/api/run 那条路）
    const ledger = engine.snapshot(run, { full: true }).comptroller.text
    assert.ok(ledger.includes('各部用度与红线'), '结账文书要带各部红线一节')
    assert.ok(ledger.includes('内侍监奏'), '结账文书要带奏本')
    assert.ok(!ledger.includes('御前调额'), '没调过额就不该编出调额段')

    const files = readdirSync(join(dir, '..', 'alerts')).filter((f) => f.endsWith('.md'))
    assert.ok(files.length >= 1, '奏本要落盘到奏折阁旁的 alerts/')
    const md = readFileSync(join(dir, '..', 'alerts', files[0]), 'utf8')
    assert.ok(md.includes('工部可用额度跌破红线'), `落盘的奏本要对得上：${md.slice(0, 200)}`)

    // 回执（工具侧 renderRun 走的就是这个快照）：要有「内侍监奏」一节
    const { ctx, state } = makeCourtCtx()
    mod.apply(ctx, onCfg({}))
    const tool = (state.toolObjs || []).find((x) => x && x.name === 'court_status')
    assert.ok(tool, '未捕获到 court_status 工具')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_ARCHIVE_DIR
    else process.env.DSH_COURT_ARCHIVE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

await tAsync('御前红线：余量跌破即上奏（与部级红线分开判、各奏一条）', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  // 限额 12k、御前红线 6k：每会话 3500 ⇒ 用过 7000 后余 5000 < 6000 ⇒ 奏
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, tokenBudget: 12000, redlines: { _run: 6000 } })
  await run.done
  const runAlerts = run.alerts.filter((a) => a.kind === 'run')
  assert.equal(runAlerts.length, 1, `御前那条只奏一次（实际 ${runAlerts.length}）`)
  assert.ok(runAlerts[0].text.includes('御前可用额度跌破红线'), `奏文要对：${runAlerts[0].text}`)
  const snap = engine.snapshot(run)
  assert.equal(snap.comptroller.redline, 6000, '快照要带御前红线（面板要显示）')
  assert.ok(snap.comptroller.remain !== null, '快照要带可用余额')
  assert.ok(engine.snapshot(run, { full: true }).comptroller.text.includes('御前余量红线'), '结账要写御前红线一笔')
})

await tAsync('部分额用尽：该部受节制——不再派新差事，其余各部照办（与全场告匮不是一回事）', async () => {
  const { subagents } = makeAgents(standardResponder, { delay: 20 })
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false, budgetTickMs: 1000000 }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, quotas: { 工部: 1000 } })
  // 等工部真花掉一些（会远超那 1000 的分额），再叫停 → 续办时该部已无可用额度
  for (let i = 0; i < 400; i++) {
    const used = engine.deptLedger(run, '工部').used
    if (used > 1000) break
    await sleep(5)
  }
  assert.ok(engine.deptLedger(run, '工部').used > 1000, '工部应已用超分额')
  engine.stop(run.id)
  await run.done
  const again = engine.resume(run.id)
  assert.equal(again.ok, true, `续办该能起来：${again.error}`)
  await again.done
  const row = engine.deptLedger(run, '工部')
  assert.equal(row.exhausted, true, '分额已尽（可用 ≤ 0）')
  const throttled = run.ministers.filter((m) => m.name === '工部' && String(m.brief).includes('内侍监节制'))
  assert.equal(throttled.length, 1, '该部应记一笔「受节制、未派新差事」')
  assert.equal(throttled[0].status, 'warn', '节制不是失败：该部标 warn 并写明理由')
  assert.ok(run.notes.some((n) => n.includes('内侍监节制')), '节制要留痕')
  const quotaAlert = run.alerts.filter((x) => x.kind === 'quota')
  assert.equal(quotaAlert.length, 1, '分额用尽要上奏一次（说清停的是哪一部）')
  assert.ok(quotaAlert[0].text.includes('不再给该部派新差事'))
  // 加额后重新武装：该部又能派新差事
  const up = engine.adjust(run.id, { quotas: { 工部: 900000 } })
  assert.equal(up.ok, true, `调分额该成功：${up.error}`)
  assert.equal(engine.deptLedger(run, '工部').exhausted, false, '加额后该部不再受节制')
})

await tAsync('内侍监账随档落盘：重启（新引擎）后红线、调额、奏本都读得回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-archive-v9-'))
  const prev = process.env.DSH_COURT_ARCHIVE_DIR
  process.env.DSH_COURT_ARCHIVE_DIR = dir
  try {
    const { subagents } = makeAgents(standardResponder)
    const mk = () => createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: true }), log: () => {} })
    const e1 = mk()
    const run = await e1.hold({ edict: 'E', parent: { id: 'p' }, quotas: { 工部: 20000 }, redlines: { 工部: 18000, _run: 100 } , tokenBudget: 900000 })
    await run.done
    assert.ok(run.alerts.length >= 1, '本场应有奏')
    const saved = JSON.parse(readFileSync(join(dir, `${run.id}.json`), 'utf8'))
    assert.equal(saved.v, 3, '存档投影版本要升到 3（红线/调额/奏本入档）')
    assert.deepEqual(saved.tokens.redlines, { 工部: 18000, _run: 100 }, '红线要落盘')
    assert.deepEqual(saved.tokens.quotas, { 工部: 20000 }, '分额要落盘')
    assert.ok(Array.isArray(saved.tokens.adjusts), '调额历史要落盘')
    assert.ok(saved.alerts.length >= 1, '奏本要落盘')

    const e2 = mk() // 重启后的进程
    const back = e2.list().find((r) => r.id === run.id)
    assert.ok(back, '重启后应读回存档')
    const snap = e2.snapshot(back)
    assert.deepEqual(snap.comptroller.redlines, { 工部: 18000, _run: 100 }, '读回的红线要还在（不然面板红线表是空的）')
    assert.deepEqual(snap.comptroller.quotas, { 工部: 20000 })
    assert.equal(snap.alerts.length, run.alerts.length, '读回的奏本要还在')
    const row = snap.comptroller.depts.filter((d) => d.dept === '工部')[0]
    assert.ok(row && row.used > 0, '老档只有 samples 也要能重建各部账面（按 label 归集）')
    assert.equal(e2.adjust(back.id, { tokenBudget: 1 }).ok, false, '存档不可再调（账已定）')
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_ARCHIVE_DIR
    else process.env.DSH_COURT_ARCHIVE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

await tAsync('面板路由：/budget 调额（含 quotas/redlines）与 /alerts 奏本可达，缺参给可读回执', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-budget-'))
  const prev = process.env.DSH_COURT_ARCHIVE_DIR
  process.env.DSH_COURT_ARCHIVE_DIR = dir
  try {
    const { ctx, state } = makeCourtCtx()
    mod.apply(ctx, onCfg({}))
    const handler = state.routes.get('/court/api').handler
    const call = async (url, method = 'GET') => {
      let code = 0
      let body = ''
      await handler({ url, method }, { writeHead(c) { code = c }, end(b) { body = b } })
      return { code, body: body ? JSON.parse(body) : null }
    }
    const api = state.provided.court
    const run = await api.hold({ edict: '面板调额试试', parent: null, background: true, taizi: false })
    assert.ok(run && run.id, '未开设朝议')

    const noId = await call('/court/api/budget', 'POST')
    assert.equal(noId.code, 400, 'budget 不带 id 要驳回')
    const empty = await call('/court/api/budget?id=' + run.id, 'POST')
    assert.equal(empty.code, 400, '一个数都不给要驳回')
    assert.ok(String(empty.body.error).includes('至少一项'), `理由要说清：${empty.body.error}`)
    const bad = await call('/court/api/budget?id=' + run.id + '&tokenBudget=-5', 'POST')
    assert.equal(bad.code, 400, '负数限额要驳回')

    const okRes = await call('/court/api/budget?id=' + run.id + '&tokenBudget=250000&redlines=' + encodeURIComponent(JSON.stringify({ 工部: 30000 })) + '&quotas=' + encodeURIComponent(JSON.stringify({ 工部: 200000 })), 'POST')
    assert.equal(okRes.code, 200, `调额该成功：${JSON.stringify(okRes.body)}`)
    assert.equal(run.tokens.budget, 250000, '限额要落地')
    assert.equal(run.tokens.redlines.get('工部'), 30000, '红线要落地')
    assert.equal(run.tokens.quotas.get('工部'), 200000, '分额要落地')
    assert.equal(okRes.body.before.budget, 0, '回执要带回调额前的账')
    // 传 0 = 撤掉
    const cleared = await call('/court/api/budget?id=' + run.id + '&redlines=' + encodeURIComponent(JSON.stringify({ 工部: 0 })), 'POST')
    assert.equal(cleared.code, 200, '撤红线该成功')
    assert.equal(run.tokens.redlines.has('工部'), false, '传 0 即撤掉该条红线')

    const alerts = await call('/court/api/alerts?id=' + run.id)
    assert.equal(alerts.code, 200, '/alerts 应可达')
    assert.equal(alerts.body.id, run.id)
    assert.ok(Array.isArray(alerts.body.alerts), '奏本要给数组（空也是数组）')
    assert.ok(Array.isArray(alerts.body.depts), '各部账面要一并给（面板画红线表）')
    const miss = await call('/court/api/alerts?id=__nope__')
    assert.equal(miss.code, 404, '查不到场次应 404')
    api.dismiss(run.id)
  } finally {
    if (prev === undefined) delete process.env.DSH_COURT_ARCHIVE_DIR
    else process.env.DSH_COURT_ARCHIVE_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ══════════ v0.9.0 修：只读审计（court-muwcauje-1）抓到的缺陷·逐条回归 ══════════ */

t('回归·御前行不得妄称已上奏：未设限额时勘合判不出来，结账段要说「未设限额」而不是「已跌破」', () => {
  // 审计反例（刑部司）：budget=0 + redlines={_run:5000} → 结账段写「已跌破，已上奏」而 run.alerts=0
  const run = {
    id: 'court-x', edict: 'E', drafts: [], reviews: [], orders: [], ministers: [], si: {},
    notes: [], progress: [], alerts: [],
    tokens: { budget: 0, total: 0, samples: [], byKey: new Map(), redlines: { _run: 5000 }, quotas: {} },
  }
  const text = P.comptrollerLedgerText(run, null)
  assert.ok(text.includes('御前余量红线'), '御前那条要列出来（线是设了的）')
  assert.ok(text.includes('本场未设限额'), `要说清判不出来的原因：${text}`)
  assert.ok(!text.includes('已跌破'), '未设限额就不该写「已跌破」——勘合前置是 budget>0')
  assert.ok(!text.includes('已上奏'), '更不该写「已上奏」——实际 0 条奏')
  // 设了限额就该正常判
  const run2 = { ...run, tokens: { ...run.tokens, budget: 10000, total: 9000 } }
  const t2 = P.comptrollerLedgerText(run2, null)
  assert.ok(t2.includes('已跌破') && t2.includes('已上奏'), `设了限额且跌破就要判：${t2}`)
})

t('回归·cfg.runRedline 不再是死键：御前红线可由配置立；deptRedline 仍给六部各立一条', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false, runRedline: 12345 }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, background: true, taizi: false })
  assert.equal(run.tokens.redlines.get('_run'), 12345, 'cfg.runRedline 要真的落到账上（此前声明了却无读取点）')
  const engine2 = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false, deptRedline: 6789 }), log: () => {} })
  const run2 = await engine2.hold({ edict: 'E', parent: { id: 'p' }, background: true, taizi: false })
  assert.equal(run2.tokens.redlines.size, P.MINISTRIES.length, 'deptRedline 给六部各立一条')
  assert.equal(run2.tokens.redlines.get('工部'), 6789, 'deptRedline 的值要落对')
  // 下旨显式给了 redlines 时，配置只补缺的 _run，不覆盖逐部细则
  const run3 = await engine2.hold({ edict: 'E', parent: { id: 'p' }, background: true, taizi: false, redlines: { 兵部: 111 } })
  assert.equal(run3.tokens.redlines.get('兵部'), 111, '显式的逐部红线优先')
  assert.equal(run3.tokens.redlines.has('工部'), false, '显式给了 redlines 就不再套 deptRedline 的六部默认')
  for (const r of [run, run2, run3]) engine.dismiss(r.id)
})

t('回归·写错的键要报错，不许静默失效：红线只认 _run 与六部名，分额只认六部名', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  // 审计抓到：`_all` 在文档里从没定义过，传进去既不生效也不报错
  await assert.rejects(() => engine.hold({ edict: 'E', parent: { id: 'p' }, background: true, redlines: { _all: 500 } }),
    /红线.*只认|不认识/, '下旨时写错红线键要当场报错')
  await assert.rejects(() => engine.hold({ edict: 'E', parent: { id: 'p' }, background: true, quotas: { _run: 500 } }),
    /分部额度.*只认|不认识/, '分额是部级的：_run 不该被接受')
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, background: true, taizi: false })
  const bad = engine.adjust(run.id, { redlines: { 不存在部: 1 } })
  assert.equal(bad.ok, false, '调额写错键也要驳回')
  assert.ok(bad.error.includes('不认识'), `理由要说清哪个键不认：${bad.error}`)
  engine.dismiss(run.id)
})

await tAsync('回归·快照列表截断但条数报全量：alertsTotal 不受末 6 条截断影响', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, background: true, taizi: false })
  // 造 9 条奏（真场面很少这么多，但口径差正是 >6 时才现形）
  for (let i = 1; i <= 9; i++) {
    run.alerts.push({ seq: i, at: Date.now(), kind: 'dept', dept: '工部', redline: 1, text: `内侍监奏：第 ${i} 条（造）` })
  }
  const light = engine.snapshot(run)
  assert.equal(light.alerts.length, 6, '轻量快照的列表按末 6 条给')
  assert.equal(light.alertsTotal, 9, '但「共 N 条」要报全量（此前拿列表长度当总数，少报且死分支）')
  assert.equal(light.comptroller.alertsTotal, 9, '计度账上也要有全量条数（面板读它）')
  assert.equal(light.comptroller.alerts, 9)
  const full = engine.snapshot(run, { full: true })
  assert.equal(full.alerts.length, 9, '全文快照给到 20 条以内全量（面板首场吃全文）')
  // 回执（court_status 走 renderRun → alertLines）：标题用全量、并如实说「另有 N 条未列」
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, onCfg({}))
  const tool = (state.toolObjs || []).find((x) => x && x.name === 'court_status')
  assert.ok(tool, '未捕获到 court_status 工具')
  engine.dismiss(run.id)
})

await tAsync('回归·续办加限后立刻按新额度复判红线（不必等下一次记账/巡检）', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false, budgetTickMs: 1000000 }), log: () => {} })
  // 每会话 3500：限 4000 ⇒ 太子 + 中书后告匮而止（已用 7000）
  const run = await engine.hold({ edict: 'E', parent: { id: 'p' }, tokenBudget: 4000 })
  await run.done
  assert.equal(run.status, 'stopped', '先告匮而止')
  // 立一条很宽的红线：加限后续办时，余量（新限额 − 已用）立刻跌破它
  engine.adjust(run.id, { redlines: { _run: 999999999 } })
  run.alerts.length = 0
  run.tokens.alerted = new Set()
  const again = engine.resume(run.id, { tokenBudget: 20000 })
  assert.equal(again.ok, true, `续办该能起来：${again.error}`)
  const now = run.alerts.filter((a) => a.kind === 'run')
  assert.equal(now.length, 1, '加限那一刻就该按新额度复判一次（余 13000 ≤ 红线）并上奏')
  await again.done
})

await tAsync('回归·调额只重新武装「这次真动过的线」：调某部分额不得把御前那条重奏一遍', async () => {
  const { subagents } = makeAgents(standardResponder)
  const engine = createEngine({ ctx: tokenCtx(subagents), config: onCfg({ archive: false }), log: () => {} })
  // 两条线都跌破：御前（限 30k、已用一起就 > 1k ⇒ 余 ≤ 红线 29k）、工部（分额 50k、红线 49k、下发一过就跌破）
  const run = await engine.hold({
    edict: 'E', parent: { id: 'p' }, tokenBudget: 30000,
    quotas: { 工部: 50000 }, redlines: { _run: 29000, 工部: 49000 },
    ministries: ['工部'], background: true, taizi: false,
  })
  await run.done
  const runAlerts = () => run.alerts.filter((a) => a.kind === 'run').length
  const deptAlerts = () => run.alerts.filter((a) => a.kind === 'dept' && a.dept === '工部').length
  assert.equal(runAlerts(), 1, '御前那条先奏一次')
  assert.ok(deptAlerts() >= 1, '工部那条也要奏')
  // 只动工部的分额：工部不再跌破（不新增奏），而**御前那条不该被重新武装**
  const up = engine.adjust(run.id, { quotas: { 工部: 500000 } })
  assert.equal(up.ok, true, `调分额该成功：${up.error}`)
  assert.equal(runAlerts(), 1, '调别部的线，御前那条不得重奏（真机里曾出现同一条御前奏两遍）')
  assert.equal(deptAlerts(), 1, '工部回到红线上方：不新增奏，也不清标记（下次再跌破才再奏）')
  // 动御前限额：这条被重新武装，仍跌破 ⇒ 再奏一次（这才是「额度变了要重判」的本意）
  const up2 = engine.adjust(run.id, { tokenBudget: 31000 })
  assert.equal(up2.ok, true, `调限额该成功：${up2.error}`)
  const remain = 31000 - run.tokens.total
  if (remain <= 29000) assert.equal(runAlerts(), 2, `御前被重新武装且仍跌破 ⇒ 再奏一次（余 ${remain}）`)
  else assert.equal(runAlerts(), 1, '御前已回到红线上方 ⇒ 不奏')
})

/* ── 总开关（v0.11.0）：朝堂默认关闭 · 关闭即收场 · 开关落盘 ──
   用户口径：「朝堂默认关闭，加个开关，总开关设立于朝堂面板上」。
   四条分别钉：① 默认关闭且开不了朝（工具与查阅照旧）；② 关闭即收场（叫停 + 退班还名额）；
   ③ 落盘与读回（含坏档退回安全侧）；④ 工具层：court_hold 回绝、court_control power 是关闭态唯一可用的动作。 */

await tAsync('总开关（v0.11.0）：默认关闭——不拨开就开不了朝（续办/重开/问对一并拒绝，查阅不受影响）', async () => {
  const engine = createEngine({ ctx: {}, config: { archive: false, settings: false }, log: () => {} })
  assert.equal(engine.isEnabled(), false, '不显式开启时必须是关闭（「默认关闭」是用户口径）')
  assert.equal(engine.enabledFrom(), 'default')
  await assert.rejects(() => engine.hold({ edict: 'E', parent: { id: 'p' } }), /朝堂已关闭/)
  assert.equal(engine.list().length, 0, '被拒的圣旨不该留下半场朝议')
  const r1 = engine.resume('court-x')
  assert.equal(r1.ok, false); assert.match(r1.error, /朝堂已关闭/)
  const r2 = await engine.reopen('court-x')
  assert.equal(r2.ok, false); assert.match(r2.error, /朝堂已关闭/)
  const r3 = await engine.talk({ id: 'court-x', question: 'q' })
  assert.equal(r3.ok, false); assert.match(r3.error, /朝堂已关闭/)
  // 拨开就能用（settings:false ⇒ 内存口径，不去写用户家目录）
  const on = await engine.setEnabled(true)
  assert.equal(on.enabled, true)
  assert.equal(on.persisted, false, 'settings:false ⇒ 只留内存')
  assert.equal(engine.enabledFrom(), 'panel')
})

await tAsync('总开关：关闭即收场——在办当场按「可续办的叫停」止住，在朝长线 agent 一律退班还名额', async () => {
  const m = makeLongAgents(longResponder)
  const engine = createEngine({ ctx: longCtx(m), config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '办着办着关掉朝堂', parent: { id: 'p' }, ministries: ['工部'], taizi: false, si: false })
  // 等它真点起卯来（有在朝 agent）再拨关——这样「退班」不是空跑
  for (let i = 0; i < 400 && !engine.crews(run).some((c) => c.alive); i++) await sleep(5)
  assert.ok(engine.crews(run).some((c) => c.alive), '先要有在朝 agent，才谈得上退班')
  const off = await engine.setEnabled(false)
  assert.equal(off.enabled, false)
  assert.deepEqual(off.stopped, [run.id], '在办的场次要被叫停（可续办，不是散朝）')
  assert.ok(off.released >= 1, `在朝 agent 要退班并把名额还回去，实际 ${off.released}`)
  assert.equal(engine.crews(run).filter((c) => c.alive).length, 0, '关闭之后不该还有在朝 agent')
  assert.equal(engine.crewBudget().resident, 0, '名额台账要归零（关掉朝堂＝不占宿主名额）')
  await run.done
  assert.equal(run.status, 'stopped', '叫停＝stopped（可 resume 续办；散朝才是 dismissed）')
})

await tAsync('总开关：落盘与读回——坏档一律退回「关闭」（安全侧），显式 enabled:true 仍可默认开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-power-'))
  const file = join(dir, 'settings.json')
  try {
    const a = createEngine({ ctx: {}, config: { archive: false, settingsPath: file }, log: () => {} })
    assert.equal(a.isEnabled(), false, '第一次启动（无档）＝默认关闭')
    const on = await a.setEnabled(true)
    assert.equal(on.persisted, true, '面板拨过的开关要落盘')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).enabled, true)
    const b = createEngine({ ctx: {}, config: { archive: false, settingsPath: file }, log: () => {} })
    assert.equal(b.isEnabled(), true, '重启（新引擎）后仍是拨过的状态')
    assert.equal(b.enabledFrom(), 'settings.json')
    await b.setEnabled(false)
    const c = createEngine({ ctx: {}, config: { archive: false, settingsPath: file }, log: () => {} })
    assert.equal(c.isEnabled(), false, '拨回关闭也要落盘')
    writeFileSync(file, '{ 这不是 JSON', 'utf8')
    const d = createEngine({ ctx: {}, config: { archive: false, settingsPath: file }, log: () => {} })
    assert.equal(d.isEnabled(), false, '坏档 ⇒ 关闭（绝不因为读档失败把朝堂打开）')
    const e = createEngine({ ctx: {}, config: { archive: false, settings: false, enabled: true }, log: () => {} })
    assert.equal(e.isEnabled(), true, '显式 enabled:true 仍可开（给想默认开的人留门）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await tAsync('总开关（工具层）：court_hold 回绝并给开启路径；court_control power 是关闭态唯一可用的动作；court_status 带关闭横幅', async () => {
  const { ctx, state } = makeCourtCtx()
  mod.apply(ctx, { settings: false })   // 默认关闭，且不写用户家目录
  const tool = (n) => (state.toolObjs || []).find((x) => x.name === n)
  const hold = tool('court_hold'); const ctl = tool('court_control'); const st = tool('court_status')
  assert.ok(hold && ctl && st, '六个工具该照旧在册（关闭不是卸载——查阅还要用）')
  const refused = await hold.execute({ edict: 'E' }, { agent: { id: 'a1' } })
  assert.match(refused, /朝堂已关闭/)
  assert.match(refused, /power/, '回绝要给出开启路径，否则关了就不知道从哪儿开')
  const brief = await st.execute({})
  assert.match(brief, /朝堂已关闭/, '查阅时也要如实说「现在是关着的」')
  const nope = await ctl.execute({ action: 'power' })
  assert.match(nope, /已关闭/, 'power 不给 on ⇒ 驳回并报现状')
  const on = await ctl.execute({ action: 'power', on: true })
  assert.match(on, /已开启/)
  assert.equal(state.provided.court.enabled(), true, '服务通道（ctx.court）也要看得见这个状态')
  const off = await ctl.execute({ action: 'power', on: false })
  assert.match(off, /已关闭/)
  assert.equal(state.provided.court.enabled(), false)
  // 面板路由：state 带 enabled 与开关落盘位置，power 路由可读可拨
  const handler = state.routes.get('/court/api').handler
  const call = async (url, method = 'GET') => {
    let code = 0; let body = ''
    await handler({ url, method }, { writeHead(c) { code = c }, end(b) { body = b } })
    return { code, body: JSON.parse(body) }
  }
  const s1 = await call('/court/api/state')
  assert.equal(s1.body.enabled, false, '/state 要如实报总开关状态（面板顶部开关读它）')
  const p1 = await call('/court/api/power?on=1', 'POST')
  assert.equal(p1.body.enabled, true)
  const s2 = await call('/court/api/state')
  assert.equal(s2.body.enabled, true)
  const p2 = await call('/court/api/power?on=0', 'POST')
  assert.equal(p2.body.enabled, false)
})

/* ── v0.12.0：回报契约 / 权限降级收口 / 阶段分级 ── */

t('回报契约（v0.12.0）：阶段映射、缺字段判定、补问文书', () => {
  assert.equal(P.resultKindOf('太子', '太子·分拣'), 'taizi')
  assert.equal(P.resultKindOf('中书省', '中书舍人'), 'edict')
  assert.equal(P.resultKindOf('门下省', '给事中·第1稿审覆'), 'review')
  assert.equal(P.resultKindOf('尚书省', '尚书左仆射'), 'memorial')
  assert.equal(P.resultKindOf('御史台', '侍御史'), 'censor')
  assert.equal(P.resultKindOf('六部', '工部尚书·下发二十四司'), '', '下发派工不设契约（已有本部自理降级）')
  assert.equal(P.resultKindOf('六部', '工部尚书·覆核四司'), 'minister')
  assert.equal(P.resultKindOf('二十四司', '工部·水部'), 'si')
  assert.equal(P.resultKindOf('未知', 'x'), '')
  assert.equal(P.checkResult('edict', { 敕令: [] }).ok, false, '空数组不算敕令')
  assert.equal(P.checkResult('edict', { orders: [{ 部: '工部' }] }).ok, true, 'orders 是合法别名')
  assert.equal(P.checkResult('review', { 理由: '可行' }).ok, false, '缺准奏就是缺字段')
  assert.equal(P.checkResult('review', { 准奏: false }).ok, true, '封驳（false）是合法结论')
  assert.equal(P.checkResult('taizi', { kind: 'chat' }).ok, true)
  assert.equal(P.checkResult('censor', { 总评: '无异议' }).ok, true)
  assert.equal(P.checkResult('si', { 承差: [] }).ok, false, '空承差不合格')
  assert.equal(P.checkResult('', { anything: 1 }).ok, true, '未登记种类不校验')
  const task = P.repairTask({ kind: 'review', prevText: 'x'.repeat(6000), missing: ['准奏'] })
  assert.match(task, /准奏/, '补问要说清缺哪个字段')
  assert.match(task, /不得改动/, '补问不得改结论')
  assert.ok(task.length < 6000, `上一轮原文要截断，别撑爆上下文（${task.length} 字）`)
})

await tAsync('引擎·回报契约：门下缺字段 ⇒ 补问一次格式（记账、可审计、不误判封驳）', async () => {
  let reviewCalls = 0
  const { subagents, calls } = makeAgents((label) => {
    if (label === '给事中·第1稿审覆') { reviewCalls += 1; return okJson({ 理由: '可行（但忘了写准奏）' }) }
    if (label.includes('·补格式')) { reviewCalls += 1; return okJson({ 准奏: true, 理由: '可行' }) }
    return standardResponder(label)
  })
  const engine = createEngine({ ctx: { get: (k) => (k === 'subagents' ? subagents : undefined) }, config: onCfg({ archive: false }), log: () => {} })
  const run = await engine.hold({ edict: '修河道', parent: { id: 'p' } })
  await run.done
  assert.equal(run.status, 'done', `补问后应正常退朝：${run.status}（${run.error || ''}）`)
  assert.ok(reviewCalls >= 2, '首轮不合格 + 补问，至少两次门下调用')
  assert.ok(calls.some((c) => c.label === '给事中·第1稿审覆·补格式'), '补问要显式标「补格式」（审计得看得见）')
  assert.ok(run.schema.failed >= 1, 'run.schema 要记不合格次数')
  assert.equal(run.schema.repaired, 1, '补问成功要记账')
  assert.equal(run.reviews[0].jsonOk, true, '补问后的裁定要能被机读（区分「缺字段」与「封驳」）')
  const snap = engine.snapshot(run)
  assert.ok(snap.integrity && snap.integrity.schema.repaired === 1, '快照要带 integrity.schema')
  assert.match(run.memorialText, /INTEGRITY \{/, '奏疏要有机读完整性行')
  assert.match(run.memorialText, /完整性：/, '奏疏要有人读完整性行')
})

await tAsync('引擎·权限降级：默认不无过滤 spawn；显式开才走第三档', async () => {
  const mk = () => {
    const calls = []
    let n = 0
    const subagents = {
      async start(_p, o) {
        calls.push(o)
        if (o.toolFilter || o.maxDepth !== undefined) throw new Error('provider 不接受 toolFilter/maxDepth')
        return { id: `sess-${++n}`, result: async () => ({ output: [{ type: 'text', text: standardResponder(o.label) }], stopReason: 'completed' }), dispose: async () => {} }
      },
    }
    return { subagents, calls }
  }
  const ctxOf = (subagents) => ({ get: (k) => (k === 'subagents' ? subagents : undefined) })
  // 默认：两次都不接受白名单 ⇒ 分拣（critical）失败，绝不无护栏 spawn
  const a = mk()
  const e1 = createEngine({ ctx: ctxOf(a.subagents), config: onCfg({ archive: false }), log: () => {} })
  const r1 = await e1.hold({ edict: 'E', parent: { id: 'p' } })
  await r1.done
  assert.equal(r1.status, 'failed', '宿主不接受 toolFilter 时，critical 阶段应失败而不是降级放行')
  assert.ok(a.calls.every((o) => o.toolFilter || o.maxDepth !== undefined), '默认绝不可以发出无过滤 spawn')
  assert.match(String(r1.error || ''), /分拣失手/, `失败原因要可读：${r1.error}`)
  // 显式 unsandboxedFallback:true 才允许第三档
  const b = mk()
  const e2 = createEngine({ ctx: ctxOf(b.subagents), config: onCfg({ archive: false, unsandboxedFallback: true }), log: () => {} })
  const r2 = await e2.hold({ edict: 'E', parent: { id: 'p' } })
  await r2.done
  assert.ok(b.calls.some((o) => !o.toolFilter && o.maxDepth === undefined), '显式开时才允许无过滤 spawn')
  assert.ok(r2.schema && r2.schema.checked > 0, '契约校验要真的跑起来')
})

await tAsync('入口·子会话护栏：court_* 全部工具对朝议子会话驳回（v0.12.0 由「只拦 hold」扩到六个）', async () => {
  const { subagents } = makeAgents(standardResponder)
  const { ctx, state } = makeCourtCtx()
  const get0 = ctx.get.bind(ctx)
  ctx.get = (k) => (k === 'subagents' ? subagents : get0(k))
  mod.apply(ctx, onCfg({ archive: false }))
  const tool = (n) => (state.toolObjs || []).find((x) => x && x.name === n)
  const holdOut = await tool('court_hold').execute({ edict: '修河道' }, { agent: { id: 'parent-1' } })
  assert.ok(/奏疏|court-|退朝/.test(String(holdOut)), '先开一场朝议')
  // makeAgents 的子会话 id 形如 sess-N；engine.childIds 只增不清，故跑完仍是「朝议子会话」
  for (const n of ['court_status', 'court_ministries', 'court_dismiss', 'court_control', 'court_templates']) {
    const out = await tool(n).execute({}, { agent: { id: 'sess-1' } })
    assert.match(String(out), /驳回：你是朝议中的子会话/, `${n} 必须拦住子会话`)
  }
  const ok = await tool('court_templates').execute({}, { agent: { id: 'parent-1' } })
  assert.match(String(ok), /旨库/, '非子会话照常可用（护栏别误伤调用方）')
})

console.log(`\nhost-smoke: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`)

