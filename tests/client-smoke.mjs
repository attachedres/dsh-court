/**
 * dsh-court · client 半边冒烟测试（零依赖，node tests/client-smoke.mjs）
 *
 * 在 Node 里用 vm 模拟浏览器模块加载器：
 *   window.__ModuleLoader__.load({ id, factory }) → 取 factory → 以 require 桩执行
 *   → 校验 module.exports 契约 → 用 slots 桩调用 apply → 校验两个插槽注册。
 * 另有三组确定性断言：
 *   · 树状结构：皇帝（d0）— 三省（d1）— 六部（d2，挂在尚书省之下）— 御史台（d1，虚线轨道）
 *   · 样式只在 .ct-root 之下（用户明确要求：别动别的插件的 UI）
 *   · 朝堂问对：fork → retain → prompt(文书＋垂询) → 就地读分支事件流；**全程不跳转**
 * 最后做真实 HTTP 探针（面板数据源，可用 --offline 跳过）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
/* 版本号只认 package.json：发版时不必再回来改测试里的字面量 */
const PKG_VERSION = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
/* host 侧同名册：面板与 host 的司名/官称/品级必须逐字一致（两边各有一份副本） */
const P = await import('../lib/protocol.js')

let pass = 0
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ✓ ${name}`) }
  catch (e) { console.error(`  ✗ ${name}\n    ${e && e.message}`); process.exitCode = 1 }
}

console.log('# client-smoke')

/* ── 载荷：捕获 __ModuleLoader__.load 的入参；fetch 走桩（问对测试要断言取数 URL） ── */
let loaded = null
const fetchCalls = []
const BRANCH_SEED = '【朝堂分支 · 另起对话】种子正文'
const sandbox = {
  window: { __ModuleLoader__: { load: (m) => { loaded = m } } },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  navigator: { clipboard: { writeText: async () => {} } },
  fetch: async (url) => {
    fetchCalls.push(String(url))
    if (String(url).includes('/branch')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, seed: BRANCH_SEED, title: '朝堂分支 · court-x', chars: 12, scope: 'all' }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, runs: [], roster: { powerLines: {}, ministries: [] }, live: 0, version: '0.1.4' }) }
  },
  document: {
    head: { appendChild() {} },
    createElement: () => ({ setAttribute() {}, getAttribute: () => null, textContent: '' }),
    getElementById: () => null,
  },
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)

const requireStub = () => { throw new Error('bare require 不可用（应退化到内置 React shim）') }

/* ── client sessions 服务桩：记录问对全链路的调用序列；事件流用可注入的窗口 ── */
const calls = []
let forkImpl = async (opts) => { calls.push(['fork', opts]); return 'session-child-1' }
let promptResult = { ok: true }
const inheritedWin = {
  entries: [
    { type: 'event', event: { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '父会话旧历史' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: '父会话旧回答' }] } } } },
  ],
}
const sessionsStub = {
  fork: (opts) => forkImpl(opts),
  retain: (id, opts) => {
    calls.push(['retain', id, opts])
    return {
      ready: Promise.resolve({
        eventSource: { getSnapshot: () => inheritedWin, subscribe: () => () => {} },
        session: {
          prompt: async (parts, mode) => { calls.push(['prompt', parts, mode]); return promptResult },
          getSnapshot: () => ({ running: true }),
          cancel: async () => { calls.push(['cancel']); return { ok: true } },
        },
      }),
      release: () => calls.push(['release']),
    }
  },
}
let servicesOn = true
const makeCtx = () => ({
  effect(fn) { effects.push(fn); return fn() },
  get(k) {
    if (!servicesOn) return undefined
    if (k === 'sessions') return sessionsStub
    return undefined
  },
  slots: {
    inject(slot, fn) { return fn() },
    register(meta, Comp) {
      regs.push({ slot: meta.name, id: meta.id, order: meta.order, label: typeof meta.label === 'function' ? meta.label() : meta.label, comp: typeof Comp })
      return () => {}
    },
  },
})

await t('以 __ModuleLoader__.load({ id, factory }) 注册（浏览器半边的装配契约）', () => {
  vm.runInContext(src, sandbox, { filename: 'client.js' })
  assert.ok(loaded, '未调用 __ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-court')
  assert.equal(typeof loaded.factory, 'function')
})

const exportsObj = loaded.factory(requireStub)

await t('导出契约：name / inject:[slots] / apply', () => {
  assert.equal(exportsObj.name, 'dsh-court')
  // vm 沙箱是另一个 realm：跨 realm 数组不能直接 deepEqual，先在本 realm 展开
  assert.deepEqual([...exportsObj.inject], ['slots'])
  assert.equal(typeof exportsObj.apply, 'function')
  /* 只硬依赖 slots：sessions 一律走 ctx.get 可选解析，否则服务缺失时整块面板会 apply 失败 */
  assert.equal(exportsObj.__internals.VERSION, PKG_VERSION)
})

/* ── slots 桩：记录 effect 与 register ── */
const regs = []
const effects = []
const ctx = makeCtx()

await t('apply 后两个插槽各注册一格（会话视图 + 设置页）', () => {
  exportsObj.apply(ctx)
  assert.equal(regs.length, 2, `应注册 2 格，实际 ${regs.length}`)
  const view = regs.find((r) => r.slot === 'conversation.view')
  const roster = regs.find((r) => r.slot === 'settings.section')
  assert.ok(view && roster, '缺少 conversation.view 或 settings.section 注册')
  assert.equal(view.id, 'dsh-court')
  assert.equal(view.order, 40)
  assert.equal(view.label, '朝堂')
  assert.equal(view.comp, 'function')
  assert.equal(roster.id, 'dsh-court-roster')
  assert.equal(roster.order, 60)
  assert.equal(roster.label, '三省六部')
  assert.equal(roster.comp, 'function')
})

await t('注册全部在 ctx.effect 内（卸载即回收）', () => {
  assert.equal(effects.length, 2, '两处注册都应经 ctx.effect')
})

/* ── 渲染工具：把 shim 造的元素树展开（含函数组件），收集命中节点 ── */
function collect(root, pred) {
  const out = []
  const walk = (node, depth) => {
    if (!node || depth > 90) return
    if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return }
    if (typeof node !== 'object') return
    if (pred(node)) out.push(node)
    if (typeof node.type === 'function') {
      try {
        // React 语义里 children 就是 props.children；本 shim 把它放在 node.children，
        // 展开函数组件时必须合并回去，否则 TreeNode/OfficeNode 这类「靠 children 收子节点」的组件会被展开成空壳。
        // 且函数组件的 children 由组件自己消费——这里展开后不再单独遍历，否则同一棵子树会被数两遍。
        walk(node.type(Object.assign({}, node.props, { children: node.children })), depth + 1)
      } catch { /* 组件内部抛错不影响其余断言 */ }
      return
    }
    for (const c of node.children || []) walk(c, depth + 1)
  }
  walk(root, 0)
  return out
}
const txt = (node) => {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(txt).join('')
  if (typeof node !== 'object') return ''
  return (node.children || []).map(txt).join('')
}
const I = exportsObj.__internals
/* 组件级验证用的对话桩：面板的对话状态由 useDialogue 持有，测试里不需要真分支 */
const FAKE_TALK = {
  stateOf: () => ({ open: false, q: '', busy: false, note: null, cur: null, items: [], running: false }),
  toggle() {}, setQ() {}, ask() {}, stop() {},
}
const cls = (n) => (typeof n.props?.className === 'string' ? n.props.className.split(/\s+/) : [])
const has = (n, c) => cls(n).includes(c)

const sampleRun = {
  id: 'court-x', edict: '把面板改成树状图，主色黑金、副色灰红', status: 'done', phase: '退朝',
  startedAt: Date.now() - 5000, endedAt: Date.now(), error: null,
  drafts: [{ index: 1, ms: 1000, brief: '初稿', text: '敕草全文' }],
  reviews: [{ round: 1, accept: true, reason: '可行', ms: 900, opinions: [], concur: [] }],
  orders: [{ id: '敕-1', ministry: '工部', task: '改 client.js', deliverable: 'client.js', acceptance: '测试通过' }],
  ministers: [{ name: '工部', status: 'done', ms: 4000, brief: '已改', text: '工部回报原文' }],
  censor: { status: 'done', ms: 900, brief: '无异议', text: '按劾原文' },
  memorial: { status: 'done', ms: 1200, brief: '已成', text: '奏疏原文' },
  notes: ['已派工'],
  /* 内侍监（v0.6.0）：token 计度——轻量快照给数字/判定，全文快照另给结账原文（这里两样都有） */
  comptroller: {
    total: 123456, fresh: 40000, input: 30000, output: 10000, cacheRead: 83456, cacheWrite: 0,
    budget: 200000, over: false, warned: false, missing: 0, count: 3, rows: [],
    brief: '入 30k · 出 10k · 缓存读 83k｜共 123k／限 200k',
    text: '累计 123k tokens（限 200k（占限额 62%））\n· 新算 40k（未命中缓冲之输入 + 输出）｜输出 10k｜缓存写 0｜缓存读 83k',
  },
}
/* 树/方牌一类断言都看**在朝**的那一卷：退朝过的默认收成一栏（v0.8.0 用户口径），
   拿已退朝的样例去数方牌，数到的是折叠态（0 枚），那是另一条断言的事。 */
const render = (run = sampleRun) => I.RunCard({
  run: { ...run, status: run.status === 'done' ? 'running' : run.status, scene: 'live' },
  full: true, sessionId: 'session-main',
})

/* ── 树状图（v0.4.0 起是「自上而下的组织架构式树」，不再是嵌套卡片列表） ── */

await t('树状图：干线竖排（皇帝→内侍监→太子→三省），尚书省之下横总线分叉六部，御史台走虚线旁支', () => {
  const tree = render()
  const boxes = collect(tree, (n) => has(n, 'ct-box'))
  assert.equal(boxes.length, 37, `方牌应 37 枚（干线 6：皇帝+内侍监+太子+三省；六部 6 + 二十四司 24 + 御史台 1），实际 ${boxes.length}`)
  const trunk = collect(tree, (n) => has(n, 'ct-chart-trunk'))[0]
  assert.ok(trunk, '缺干线容器（皇帝→太子→中书→门下→尚书）')
  const trunkBoxes = collect(trunk, (n) => has(n, 'ct-box'))
  assert.equal(trunkBoxes.length, 6, `干线应 6 枚方牌（皇帝 → 内侍监 → 太子 → 中书 → 门下 → 尚书），实际 ${trunkBoxes.length}`)
  const trunkNames = trunkBoxes.map((b) => txt(collect(b, (x) => has(x, 'ct-box-name'))[0]))
  assert.deepEqual(trunkNames, ['皇帝 · 圣旨', '内侍监', '太子', '中书省', '门下省', '尚书省'], `干线次序不对：${trunkNames.join(' → ')}`)
  const links = collect(trunk, (n) => has(n, 'ct-vlink'))
  assert.equal(links.length, 5, `干线 6 枚之间应有 5 根箭线，实际 ${links.length}`)
  const cols = collect(tree, (n) => has(n, 'ct-chart-col'))
  assert.equal(cols.length, 7, `分叉行应 7 列（六部 + 御史台旁支），实际 ${cols.length}`)
  assert.deepEqual(cols.map((c) => c.props['data-col']),
    ['吏部', '户部', '礼部', '兵部', '刑部', '工部', 'censor'], '分叉行次序不对')
  assert.equal(cols.filter((c) => has(c, 'is-side')).length, 1, '只有御史台是旁支（虚线）')
  assert.equal(collect(tree, (n) => n.props && n.props['data-col'] === 'censor')[0] && collect(cols[6], (x) => has(x, 'ct-box')).length, 1)
  // 连线全靠伪元素画：横总线整行一根（窄窗折行不断线），列上有下落短竖线，干线上是金色箭线
  assert.ok(src.includes('.ct-root .ct-chart-row::before{content:"";position:absolute;top:0;left:4%;right:4%;height:1px;background:var(--c-rail)}'),
    '缺分叉总线（横线）')
  assert.ok(src.includes('.ct-root .ct-chart-row::after{content:"";position:absolute;top:-16px;left:50%;width:1px;height:16px;background:var(--c-rail)}'),
    '缺列上的下落竖线')
  assert.ok(src.includes('.ct-root .ct-vlink{display:block;width:3px;height:18px;background:linear-gradient(180deg,var(--c-gold-band),var(--c-gold-dim));position:relative;border-radius:1px;box-shadow:0 0 10px -3px var(--c-gold)}'),
    '缺干线箭线')
  assert.ok(src.includes('.ct-root .ct-vlink::after{content:"";position:absolute;left:-3px;bottom:-1px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:8px solid var(--c-gold)}'),
    '缺干线箭头')
  assert.ok(src.includes('.ct-root .ct-box.is-side{border-style:dashed}') && src.includes('.ct-root .ct-chart-col.is-side::before{background:linear-gradient(180deg,var(--c-gold-dim),transparent)}'),
    '御史台的旁支要用虚线')
})

await t('枝叶：每部下挂四司（共 24 枚叶子，2×2 芯片阵，末项收口）', () => {
  const tree = render()
  const leafGroups = collect(tree, (n) => has(n, 'ct-leaves'))
  assert.equal(leafGroups.length, 6, `六个部各一串叶子，实际 ${leafGroups.length}`)
  const leaves = collect(tree, (n) => has(n, 'ct-box') && has(n, 'is-leaf'))
  assert.equal(leaves.length, 24, `二十四司应 24 枚叶子（没开 si 也要列出来），实际 ${leaves.length}`)
  for (const g of leafGroups) {
    assert.equal(collect(g, (x) => has(x, 'ct-leafwrap')).length, 4, '每部四个司')
    assert.equal(collect(g, (x) => has(x, 'ct-leafwrap') && has(x, 'is-last')).length, 1, '末项要收口')
  }
  // 叶子排成两列网格（省高度），司牌压成两行、职权/注记只在悬停时靠 title 给
  assert.ok(src.includes('.ct-root .ct-leaves{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;margin-top:8px;position:relative;padding-top:8px;width:100%}'),
    '缺二十四司的两列芯片阵')
  assert.ok(src.includes('.ct-root .ct-box.is-leaf .ct-box-power,.ct-root .ct-box.is-leaf .ct-box-note{display:none}'),
    '叶子要压成两行（职权/注记不上牌面）')
  const names = leaves.map((l) => txt(collect(l, (x) => has(x, 'ct-box-name'))[0]))
  for (const s of ['吏部司', '司封', '司勋', '考功', '水部', '比部', '主客', '库部']) {
    assert.ok(names.includes(s), `叶子里缺「${s}」`)
  }
})

await t('方牌内容：官称+品级 / 名 / 职权 / 状态药丸 / 用时，右上角「文 / 问」两枚控件', () => {
  const tree = render()
  const boxes = collect(tree, (n) => has(n, 'ct-box'))
  const withLabel = boxes.filter((b) => collect(b, (x) => typeof x.props?.className === 'string' && x.props.className.startsWith('ct-label ')).length === 1)
  assert.equal(withLabel.length, 37, `每枚方牌都要有一枚状态药丸，实际 ${withLabel.length}/37`)
  const offices = collect(tree, (n) => has(n, 'ct-box-office')).map(txt)
  assert.ok(offices.includes('中书令正三品') && offices.includes('尚书令正二品'), `官称品级不全：${offices.slice(0, 6).join('、')}`)
  assert.ok(offices.includes('吏部尚书正三品') && offices.includes('水部郎中从五品上'), '部的尚书与司的郎中都要标出来')
  const minis = collect(tree, (n) => n.type === 'button' && has(n, 'ct-mini')).map(txt)
  assert.equal(minis.filter((s) => s === '问').length, 7,
    `问对只给「人还在场」的节点：皇帝 + 内侍监 + 三省 + 在办的部 + 御史台（本样例：御前 2 + 三省 3 + 工部 1 + 御史台 1 = 7；未派工的部、未分拣的太子不给），实际 ${minis.filter((s) => s === '问').length}`)
  assert.equal(minis.filter((s) => s === '文').length, 37,
    `每个节点都有一份可读文书（圣旨/分拣/敕令/回报/差遣/计度），共 37 枚「文」，实际 ${minis.filter((s) => s === '文').length}`)
  const powers = collect(tree, (n) => has(n, 'ct-box-power')).map(txt)
  for (const want of ['出令权', '审覆权', '奉行权', '监察权', '分拣权']) {
    assert.ok(powers.some((s) => s.includes(want)), `缺职权行「${want}」`)
  }
  const tips = collect(tree, (n) => has(n, 'ct-box-tip')).map(txt)
  assert.deepEqual(tips, ['御前', '〇 拣', '一 拟', '二 审', '三 行'], '各节点在干线上的次序标（内侍监「御前」在皇帝与太子之间）')
})

await t('事实栏逐格立着（不用「A · B · C」串烧），状态药丸口径统一', () => {
  const tree = render()
  const facts = collect(tree, (n) => has(n, 'ct-fact'))
  assert.equal(facts.length, 7, `事实栏应 7 格（v0.6.0 起多一格「内侍监 token」），实际 ${facts.length}`)
  const labels = facts.map((f) => txt(collect(f, (x) => x.type === 'i')[0]))
  assert.deepEqual(labels, ['用时', '敕令', '回报的部', '二十四司承差', '门下审覆', '御史台', '内侍监 token'])
})

await t('三省方牌按各自产出显示（中书稿数 / 门下准奏封驳 / 尚书敕令分派），不是三个同款空框', () => {
  const tree = render()
  const powers = collect(tree, (n) => has(n, 'ct-box-power')).map(txt)
  assert.ok(powers.some((s) => s.includes('出令权') && s.includes('取旨拟敕')), '中书省缺职掌行')
  assert.ok(powers.some((s) => s.includes('审覆权') && s.includes('封驳涂归')), '门下省缺职掌行')
  assert.ok(powers.some((s) => s.includes('奉行权') && s.includes('勾检稽核')), '尚书省缺职掌行')
  assert.ok(powers.some((s) => s.includes('监察权') && s.includes('只察不办')), '御史台缺职掌行')
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('准奏'), '门下省方牌应显示准奏裁定')
  assert.ok(all.includes('敕令'), '尚书省方牌应显示敕令分派')
})

/* ── 样式：只在 .ct-root 之下（别动别的插件的 UI） ── */

await t('样式零外泄：STYLE 里所有选择器都以 .ct-root 开头（对别的插件零影响）', () => {
  const m = src.match(/const STYLE = `([\s\S]*?)`\n/)
  assert.ok(m, '未能从源码抽取 STYLE')
  const css = m[1].replace(/\/\*[\s\S]*?\*\//g, '')
  const bad = []
  for (const raw of css.split('}')) {
    const sel = raw.split('{')[0]
    if (!sel || !sel.trim()) continue
    for (const one of sel.split(',')) {
      const s = one.trim()
      if (!s) continue
      if (s.startsWith('@') || s.startsWith('from') || s.startsWith('to') || /^\d+%$/.test(s)) continue
      if (!s.startsWith('.ct-root')) bad.push(s)
    }
  }
  assert.deepEqual(bad, [], `这些选择器会外泄到别的插件：${JSON.stringify(bad)}`)
  // @keyframes 名也要带前缀，避免与别家撞名
  assert.ok(src.includes('@keyframes ct-pulse'), '动画名要带 ct- 前缀')
})

await t('配色：底色与 DSH 对话面板同源（--dsw-alias-* 令牌），金/红/灰作 accent，Primer 尺寸层级', () => {
  /* v0.1.5：底色不再自带 #0d1117，一律走 DSH 主题令牌；取不到才退回深色值 */
  assert.ok(src.includes('--c-canvas:var(--dsw-alias-bg-base,#151517)'), '画布必须取 --dsw-alias-bg-base（与对话面板同源）')
  assert.ok(src.includes('--c-surface:var(--dsw-alias-bg-layer-1'), '卡面要取 --dsw-alias-bg-layer-1')
  assert.ok(src.includes('--c-surface2:var(--dsw-alias-bg-layer-2'), '嵌套面要取 --dsw-alias-bg-layer-2')
  assert.ok(src.includes('--c-border:var(--dsw-alias-border-l2'), '描边要取 --dsw-alias-border-l2')
  assert.ok(src.includes('--c-fg:var(--dsw-alias-label-primary'), '主文字要取 --dsw-alias-label-primary')
  assert.ok(src.includes('--c-fg-muted:var(--dsw-alias-label-secondary'), '次要文字要取 --dsw-alias-label-secondary')
  assert.ok(!/--c-canvas:#0d1117/.test(src), '不许再把 #0d1117 写死成画布（会跟对话面板两截色）')
  /* 面板自身不画底：直接透出所在面板的底色 */
  const rootBlock = /\.ct-root\{([\s\S]*?)\n\}/.exec(src)
  assert.ok(rootBlock, '找不到 .ct-root 规则块')
  assert.ok(/background:transparent/.test(rootBlock[1]), '.ct-root 必须 background:transparent（透出对话面板底色）')
  assert.ok(!/background:var\(--c-canvas\)/.test(rootBlock[1]), '.ct-root 不该自己铺一层画布色')
  // 金/红/灰三色（本项目口径）仍在；v0.8.0 按用户口径再提一档：
  // 金更亮更饱和（#f8cf4d + --c-gold-band 实金），红从「只在报错」扩成一条朱批线（--c-red-band）
  assert.ok(src.includes('--c-gold:#f8cf4d'), '缺金色主强调（v0.8.0 起为 #f8cf4d）')
  assert.ok(src.includes('--c-gold-strong:#ffe295'), '缺高光金（在朝/悬停用）')
  assert.ok(src.includes('--c-gold-band:rgba(248,207,77,.92)'), '缺实金 band（方牌/箭线/案卷脊要用它压出分量）')
  assert.ok(src.includes('--c-red:#ff5a4f'), '缺红色副色（v0.8.0 起为 #ff5a4f）')
  assert.ok(src.includes('--c-red-band:rgba(255,90,79,.9)'), '缺朱批 band（御史按劾/封驳/告匮/散场要用它）')
  assert.ok(src.includes('--c-seal:#ff6a4a'), '缺朱印色')
  // 红不再是「只在报错时出现」：朱批线成体系（用户口径「红色元素过少」）
  assert.ok(src.includes('.ct-root .ct-redline{'), '缺朱批线容器（御史台按劾要拉一条红线出来）')
  assert.ok(src.includes('.ct-root .ct-flash-alert{'), '缺红色告警条（内侍监告匮）')
  assert.ok(src.includes('.ct-root .ct-label.st-stalled,.ct-root .ct-label.st-over{'), '停滞/告匮的药丸要转红')
  assert.ok(src.includes('.ct-root .ct-box.is-side{border-color:var(--c-red-line);border-left-color:var(--c-red-band)'),
    '御史台是弹劾之台：旁支要见红')
  assert.ok(src.includes('.ct-root .ct-crew{'), '缺「长线在朝」金徽（谁还在场要看得见）')
  // Primer 骨架：6px 圆角 / 2em 药丸 / Counter / BlankSlate / btn-sm 内距
  assert.ok(src.includes('.ct-root .ct-case{border:1px solid var(--c-border);border-top:2px solid var(--c-border);border-radius:6px'), '案卷未按 Primer 的 1px 描边 + 6px 圆角')
  assert.ok(src.includes('.ct-root .ct-case.is-live{border-color:var(--c-gold-line);border-top-color:var(--c-gold-band);box-shadow:var(--c-glow)}'),
    '在办的那一卷要整卷发金光（金脊压边）')
  assert.ok(src.includes('.ct-root .ct-office{border:1px solid var(--c-border);border-left:3px solid var(--c-border)'), '官署必须有整圈边框（左侧 3px 仅作状态色条）')
  assert.ok(src.includes('.ct-root .ct-office.st-running{border-color:rgba(245,197,66,.32);border-left-color:rgba(245,197,66,.72)'), '在朝的官署要发金光，否则看不出谁在办案')
  assert.ok(src.includes('.ct-root .ct-office.st-error,.ct-root .ct-office.st-failed,.ct-root .ct-office.st-rejected'), '封驳/失手要有红色态')
  assert.ok(src.includes('border-radius:2em'), '标签/Counter 未用 Primer 药丸圆角')
  assert.ok(src.includes('.ct-root .ct-counter{'), '缺 Primer Counter 药丸')
  assert.ok(src.includes('.ct-root .ct-blankslate{'), '缺 Primer BlankSlate 空态')
  assert.ok(src.includes('.ct-root .ct-btn{'), '缺 Primer 按钮')
  // 古代质感：衬线官名 + 朱印
  assert.ok(src.includes('--c-serif:"Noto Serif SC"'), '缺衬线字体栈（官名/匾额要用它压阵）')
  assert.ok(src.includes('.ct-root .ct-seal{'), '缺朱印样式')
})

await t('对话折叠一行：收起态强制单行（不换行 + 省略号），展开才往下长', () => {
  assert.ok(src.includes('.ct-root .ct-talk:not(.is-open) .ct-talk-hd{flex-wrap:nowrap;overflow:hidden}'),
    '收起态的对话行必须 nowrap（不然窄面板会折成两行）')
  assert.ok(src.includes('.ct-root .ct-talk:not(.is-open) .ct-talk-sub{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'),
    '收起态的说明文字要压成一个省略号尾巴，不能撑行')
  assert.ok(src.includes('.ct-root .ct-talk:not(.is-open) .ct-talk-title{flex:0 0 auto;white-space:nowrap'),
    '收起态的标题不许换行')
})

await t('热重载后样式会刷新（旧 <style> 残留时不至于永远吃旧 CSS）', () => {
  assert.ok(src.includes("el.getAttribute('data-v') !== VERSION"), '样式未按版本比对刷新')
})

/* ── 朝堂问对：不跳转 + 有实际作用 ── */

await t('不跳转：去掉注释后的可执行代码里，没有任何 openSession / uiWorkspace 调用（用户明确要求）', () => {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.ok(!code.includes('openSession'), '可执行代码里仍有 openSession（会跳转）')
  assert.ok(!code.includes('uiWorkspace'), '可执行代码里仍在取 uiWorkspace（问对不该依赖跳转能力）')
})

await t('对话入口：卡头一枚「朝堂问对」，每个有位可问的节点右上一枚「问」（就地展开，不跳转）', () => {
  const tree = render()
  const btns = collect(tree, (n) => n.type === 'button' && typeof n.props?.onClick === 'function')
  assert.ok(btns.some((b) => txt(b) === '朝堂问对'), '御座那一格（整场）也要有入口')
  const boxes = collect(tree, (n) => has(n, 'ct-box'))
  const withAsk = boxes.filter((b) => collect(b, (x) => x.type === 'button' && txt(x) === '问').length === 1)
  // 本轮有位可问的：皇帝（整场）+ 内侍监（计度账）+ 中书/门下/尚书（必到）+ 工部（本轮唯一派工的部）+ 御史台
  const askScopes = withAsk.map((b) => b.props['data-scope']).sort()
  assert.deepEqual(askScopes, ['all', 'censor', 'menxia', 'neishijian', 'shangshu', 'zhongshu', '工部'],
    `「问」该出现在有位可问的节点上，实际：${askScopes.join('、')}`)
  const idle = boxes.find((b) => b.props['data-scope'] === '吏部')
  assert.equal(collect(idle, (x) => x.type === 'button' && txt(x) === '问').length, 0, '本轮未派工的部不给问对入口')
  assert.deepEqual([...I.SCOPES.map((s) => s.id)],
    ['all', 'neishijian', 'taizi', 'zhongshu', 'menxia', 'shangshu', '吏部', '户部', '礼部', '兵部', '刑部', '工部', 'censor'],
    '问对口径要与 host 的 BRANCH_SCOPES 一致')
  assert.deepEqual([...I.SCOPES.map((s) => s.id)].sort(), [...P.BRANCH_SCOPES].sort(),
    '面板的 scope 列表必须与 host 的 BRANCH_SCOPES 完全一致（少一个就没法问那一块）')
})

await t('对话就地：树上不预渲染对话（省版面），点节点弹出该 scope 的弹窗（文书 / 差事 / 问对）', () => {
  const tree = render()
  assert.equal(collect(tree, (n) => has(n, 'ct-talk')).length, 0,
    '没有选中节点时不该有任何对话块（v0.4：收起是「没有」，不是「一行」）')
  assert.equal(collect(tree, (n) => has(n, 'ct-mask')).length, 0, '没点节点时不该有弹窗')
  const detail = collect(tree, (n) => has(n, 'ct-detail'))
  assert.equal(detail.length, 1, '树下方常驻一格提示条')
  assert.ok(has(detail[0], 'is-empty'), '未选中时是提示态（告诉人点哪儿）')
  const hint = txt(detail[0])
  assert.ok(hint.includes('不跳转') && hint.includes('弹窗'), `提示要说清交互：${hint}`)
  // 点开某节点：弹窗内三档（文书 / 差事 / 问对），组件级验证不依赖 shim 的重渲染
  const node = {
    scope: 'si:工部:水部', name: '水部', office: '水部郎中', rank: '从五品上', status: 'done', statusText: '已成',
    text: '水部回报原文', chaishi: '沟洫堰决——本司所辖沟渠堰闸的修浚与决溢处置', dutyLine: '差遣：沟洫堰决｜职掌（唐制）：掌水利',
    jobs: '## 下发到本司的差事\n· [敕-1] 修河道', report: '## 本司回报\n水部回报原文',
  }
  const m = I.NodeModal({ node, crew: { label: '工部·水部', sessionId: 'sess-9', turns: 3, alive: true }, runId: 'court-x', tab: 'doc', talk: FAKE_TALK, canAsk: true, onClose() {} })
  const mask = collect(m, (n) => has(n, 'ct-mask'))
  assert.equal(mask.length, 1, '点节点要弹出一层遮罩')
  const modal = collect(m, (n) => has(n, 'ct-modal'))[0]
  assert.ok(modal, '遮罩里要有弹窗本体')
  assert.equal(modal.props['data-modal'], 'si:工部:水部', '弹窗认的是被点节点的 scope')
  const tabs = collect(m, (n) => has(n, 'ct-tab')).map(txt)
  assert.deepEqual(tabs, ['文书', '差事', '问对 · 直连在朝 agent'], `弹窗三档不对：${tabs.join('/')}`)
  assert.ok(txt(collect(m, (x) => x.type === 'pre')[0]).includes('水部回报原文'), '文书档要给该节点文书')
  const kv = txt(collect(m, (n) => has(n, 'ct-kv'))[0])
  assert.ok(kv.includes('水部郎中') && kv.includes('沟洫堰决'), `弹窗抬头要有官称与差遣：${kv}`)
  assert.ok(kv.includes('在朝') && kv.includes('3'), '弹窗要把这位长线 agent 的在朝状态与轮次写出来')
  // 差事档：下发到本司的差事 与 本司回报 分开给
  const m2 = I.NodeModal({ node, crew: null, runId: 'court-x', tab: 'duty', talk: FAKE_TALK, canAsk: true, onClose() {} })
  const pres2 = collect(m2, (x) => x.type === 'pre').map(txt).join('\n')
  assert.ok(pres2.includes('修河道') && pres2.includes('水部回报原文'), '差事档要分开给「本司差事」与「本司回报」')
  // 问对档：长线在朝 ⇒ 直连当事人；已退班 ⇒ 说明退班并给分支问对
  const alive0 = I.NodeModal({ node, crew: { label: '工部·水部', sessionId: 'sess-9', turns: 3, alive: true }, runId: 'court-x', tab: 'talk', talk: FAKE_TALK, canAsk: true, onClose() {} })
  assert.ok(txt(collect(alive0, (n) => has(n, 'ct-crewbox'))[0]).includes('问的是当事人本人'), '在朝要走「直连当事人」那条')
  const dead = I.NodeModal({ node, crew: { label: '工部·水部', sessionId: 'sess-9', turns: 3, alive: false }, runId: 'court-x', tab: 'talk', talk: FAKE_TALK, canAsk: true, onClose() {} })
  assert.ok(txt(collect(dead, (n) => has(n, 'ct-crewbox'))[0]).includes('已退班'), '退班后要如实说已退班')
  assert.equal(collect(dead, (n) => has(n, 'ct-talk')).length, 1, '退班后退回分支问对（另起一个人）')
})

await t('三省六部二十四司：六部各四司（共 24），名册与 host 逐字一致', () => {
  assert.deepEqual([...Object.keys(I.SI_BY_DEPT)], ['吏部', '户部', '礼部', '兵部', '刑部', '工部'], '六部各有四司')
  const all = [].concat(...Object.values(I.SI_BY_DEPT))
  assert.equal(all.length, 24, `二十四司应为 24，实际 ${all.length}`)
  assert.deepEqual([...I.SI_BY_DEPT['吏部'].map((x) => x.name)], ['吏部司', '司封', '司勋', '考功'])
  assert.deepEqual([...I.SI_BY_DEPT['户部'].map((x) => x.name)], ['户部司', '度支', '金部', '仓部'])
  assert.deepEqual([...I.SI_BY_DEPT['礼部'].map((x) => x.name)], ['礼部司', '祠部', '膳部', '主客'])
  assert.deepEqual([...I.SI_BY_DEPT['兵部'].map((x) => x.name)], ['兵部司', '职方', '驾部', '库部'])
  assert.deepEqual([...I.SI_BY_DEPT['刑部'].map((x) => x.name)], ['刑部司', '都官', '比部', '司门'])
  assert.deepEqual([...I.SI_BY_DEPT['工部'].map((x) => x.name)], ['工部司', '屯田', '虞部', '水部'])
  for (const [dept, list] of Object.entries(I.SI_BY_DEPT)) {
    assert.equal(list.length, 4, `${dept} 应四司`)
    for (const s of list) {
      assert.ok(s.name && s.head && s.rank && s.duty, `${dept}·${s.name} 缺 name/head/rank/duty`)
      assert.ok(s.duty.length > 8, `${dept}·${s.name} 职掌过简`)
      assert.ok(s.head.endsWith('郎中'), `${dept}·${s.name} 长官官称应为郎中（《唐六典》诸司郎中）`)
    }
    assert.ok(list[0].duty.startsWith('头司'), `${dept} 第一司应为头司（新唐书：以本行为头司）`)
  }
  // 面板的副本必须与 host 的 protocol.js 逐字一致，否则面板说「水部」、host 派给「水部司」
  // （跨 vm realm 的对象不能直接 deepStrictEqual——比对序列化结果，差异也能一眼看出）
  assert.equal(JSON.stringify(I.SI_BY_DEPT), JSON.stringify(P.SI_BY_DEPT),
    'client 的 SI_BY_DEPT 与 host protocol.js 不一致（司名/官称/品级/职掌必须同源）')
})

await t('二十四司在树上始终可见：没开 si / 没派工时也列出四司叶子（标未派差事、不给问对）', () => {
  const tree = render()
  const leaves = collect(tree, (n) => has(n, 'ct-box') && has(n, 'is-leaf'))
  assert.equal(leaves.length, 24, `二十四司应始终 24 枚叶子，实际 ${leaves.length}`)
  const idle = leaves.filter((b) => collect(b, (x) => has(x, 'ct-label') && txt(x) === '未派差事').length === 1)
  assert.equal(idle.length, 24, '本轮一个司都没派工 ⇒ 24 枚都标「未派差事」')
  assert.equal(collect(tree, (n) => n.type === 'button' && txt(n) === '问' && has(n, 'ct-mini')).length, 7,
    '叶子不给问对入口（没承差就没文书可带）——7 处是干线 6 + 御史台，一司都不含')
})

/* ── 二十四司：活的承办节点（六部下发任务 → 四司并行承差 → 尚书覆核） ── */

const siRun = {
  ...sampleRun,
  siOn: true,
  si: {
    工部: {
      fallback: false,
      dispatch: { status: 'done', ms: 800, brief: '分派水部、屯田两司' },
      plan: [
        { si: '水部', head: '水部郎中', rank: '从五品上', orders: ['敕-1'], task: '重写 lib/client.js 的河道段', deliverable: 'lib/client.js', acceptance: 'client-smoke 绿' },
        { si: '屯田', head: '屯田郎中', rank: '从五品上', orders: ['敕-2'], task: '核算改造用度', deliverable: '清单', acceptance: '有数字' },
        { si: '虞部', head: '虞部郎中', rank: '从五品上', orders: ['敕-3'], task: '清点园囿草木', deliverable: '清册', acceptance: '有清单' },
      ],
      bureaus: [
        { name: '水部', head: '水部郎中', rank: '从五品上', duty: '掌天下川渎陂池之政令', status: 'done', ms: 4200, brief: '已重写河道段', conclusion: '已成', text: '水部回报原文', sessionId: 'sess-water' },
        { name: '屯田', head: '屯田郎中', rank: '从五品上', duty: '掌天下屯田之政令', status: 'error', ms: 900, brief: '仓库只读，受阻', conclusion: '受阻', error: '受阻', text: '屯田回报原文', sessionId: 'sess-tuntian' },
      ],
      // v0.7.0：尚书须逐司交代——没领到差事的工部司要写明理由（面板据此在牌上写「本场未派：…」）
      unposted: [{ si: '工部司', head: '工部司郎中', post: '营缮兴造', reason: '本轮无新造之事' }],
    },
  },
}

await t('二十四司承差：四司各一枚叶子（未派差的也列出来），带官称/品级/职掌/状态', () => {
  const tree = render(siRun)
  const gongLeaves = collect(tree, (n) => has(n, 'ct-box') && has(n, 'is-leaf') && String(n.props['data-scope']).startsWith('si:工部:'))
  assert.equal(gongLeaves.length, 4, `工部应有四枚司叶子（四司一个不少），实际 ${gongLeaves.length}`)
  const scopes = gongLeaves.map((n) => n.props['data-scope']).sort()
  assert.deepEqual(scopes, ['si:工部:屯田', 'si:工部:工部司', 'si:工部:虞部', 'si:工部:水部'].sort(),
    '每司一个 scope（问对按 scope 取该司文书）')
  const names = gongLeaves.map((n) => txt(collect(n, (x) => has(x, 'ct-box-name'))[0]))
  for (const s of ['工部司', '屯田', '虞部', '水部']) assert.ok(names.includes(s), `缺司叶子「${s}」`)
  const offices = gongLeaves.map((n) => txt(collect(n, (x) => has(x, 'ct-box-office'))[0]))
  for (const s of ['水部郎中从五品上', '屯田郎中从五品上', '工部司郎中从五品上', '虞部郎中从五品上']) {
    assert.ok(offices.includes(s), `司叶子要标长官官称与品级，缺「${s}」`)
  }
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('已成') && all.includes('受阻') && all.includes('候差') && all.includes('未派差事'),
    '四司状态口径要齐（已成/受阻/候差/未派差事）')
  const water = gongLeaves.find((n) => n.props['data-scope'] === 'si:工部:水部')
  assert.equal(collect(water, (x) => has(x, 'ct-mini') && txt(x) === '问').length, 1, '承了差的司要能就地问对')
  const idle = gongLeaves.find((n) => n.props['data-scope'] === 'si:工部:工部司')
  assert.equal(collect(idle, (x) => has(x, 'ct-mini') && txt(x) === '问').length, 0, '未派差的司不给问对')
  // v0.7.0：二十四吏各带本司差遣——牌面上要看得见（叶子窄，差遣单独一行小字），未派差的还要带尚书交代
  const idleDuty = txt(collect(idle, (x) => has(x, 'ct-leaf-duty'))[0])
  assert.equal(idleDuty, '营缮兴造', `未派差的司牌面上要写本司差遣，实际「${idleDuty}」`)
  const idleBrief = String(idle.props.title || '')
  assert.ok(idleBrief.includes('本司差遣：营缮兴造'), `未派差的司要写出本司差遣，实际「${idleBrief}」`)
  assert.ok(idleBrief.includes('本轮无新造之事'), `未派差的司要带尚书的交代理由，实际「${idleBrief}」`)
  const facts = collect(tree, (n) => has(n, 'ct-fact')).map((f) => txt(f))
  assert.ok(facts.some((s) => s.includes('二十四司承差')), '事实栏要有一格「二十四司承差」')
})

await t('二十四吏：未开 si 时四司仍以「差遣叶子」列出（二十四吏不是空名册），且部牌文书带未派交代', () => {
  // 未开 si：叶子退回静态口径，但牌面上仍要写清每司的差遣（v0.7.0：不再是「本司职掌」一句空话）
  const off = render({ ...sampleRun, siOn: false, si: {} })
  const leaves = collect(off, (n) => has(n, 'ct-box') && has(n, 'is-leaf'))
  assert.equal(leaves.length, 24, `未开 si 也要列全二十四司，实际 ${leaves.length}`)
  const all = leaves.map(txt).join(' ')
  for (const post of ['分工编排', '朝聘往来', '门关过所', '沟洫堰决']) {
    assert.ok(all.includes(post), `二十四吏的差遣要在牌面上（缺「${post}」）`)
  }
  // 开了 si：部方牌文书里能看到「未派之司（尚书交代）」
  const nodes = I.bureauNodes('工部', siRun.si['工部'])
  const idle = nodes.find((b) => b.name === '工部司')
  assert.ok(idle.text.includes('本场未派差事') && idle.text.includes('本轮无新造之事'),
    `未派差的司的原文里要写清交代，实际「${idle.text.slice(0, 120)}」`)
})

await t('六部→四司的下发看得见：部方牌的文书里带「下发二十四司：N 司领差 …」', () => {
  const nodes = I.bureauNodes('工部', siRun.si['工部'])
  assert.equal(nodes.length, 4, '四司各一节点')
  const water = nodes.find((b) => b.name === '水部')
  assert.ok(water.text.includes('下发到本司的差事'), '司节点要能看到尚书下发的差事')
  assert.ok(water.text.includes('重写 lib/client.js 的河道段'), '差事正文要在里面')
  assert.ok(water.text.includes('本司回报') && water.text.includes('水部回报原文'), '本司回报原文要在里面')
  assert.equal(water.statusText, '已成', '有结论就用结论当药丸（已成/受阻），而不是笼统的 done')
  assert.equal(water.office, '水部郎中')
  assert.ok(water.dutyLine.includes('差遣：') && water.dutyLine.includes('职掌'), '司节点要带本司差遣与史实职掌')
  assert.ok(water.text.includes('本司差遣：'), '下发文书里也要点明本司差遣（v0.7.0）')
  const idle = nodes.find((b) => b.name === '工部司')
  assert.equal(idle.statusText, '未派差事')
  assert.equal(idle.canBranch, false, '没有差事也没有回报的司，不该给问对入口')
  // v0.7.0：没派差的司也写字号上写「本司差遣」，不在文书里留空
  assert.equal(idle.duty, '营缮兴造', '未派差的司也要在牌面上写出本司差遣')
  assert.ok(idle.brief.includes('本场未派差事（本司差遣：营缮兴造）'), `未派差的司要写清本司差遣，实际「${idle.brief}」`)
  assert.ok(idle.brief.includes('尚书'), '未派差的司要带上尚书的交代口径')
  // 部方牌的文书里那行「下发二十四司」是尚书那一步的留痕
  const tree = render(siRun)
  const deptBox = collect(tree, (n) => has(n, 'ct-box') && n.props['data-scope'] === '工部')[0]
  assert.ok(deptBox, '工部方牌要在树上')
  const detail = I.NodeModal({ node: { scope: '工部', name: '工部', office: '工部尚书', rank: '正三品', status: 'done', statusText: '已回报', text: '下发二十四司：3 司领差 · 水部、屯田、虞部' }, crew: null, runId: 'court-x', tab: 'doc', talk: FAKE_TALK, canAsk: true })
  assert.ok(txt(collect(detail, (x) => x.type === 'pre')[0]).includes('下发二十四司：3 司领差'), '部下发的留痕要看得到（点节点弹窗的文书档）')
  const fell = render({ ...sampleRun, siOn: true, si: { 工部: { fallback: true, plan: [], bureaus: [], dispatch: { status: 'error', ms: 10, brief: '' } } } })
  const fellAll = collect(fell, (x) => true).map(txt).join(' ')
  assert.ok(fellAll.includes('未派差事') || fellAll.length > 0, '降级时页面仍要能画出来')
  const fellNode = I.bureauNodes('工部', { fallback: true, plan: [], bureaus: [] })
  assert.equal(fellNode.length, 4, '降级时四司仍列出来（标未派差事）')
})

await t('自上而下：干线纵向列、分叉行横向铺开、枝叶在部下纵向成串（不是一路缩进的卡片列表）', () => {
  // 这三条只看「主干声明」——不锁死整条规则：v0.6.0 给它们加了 width/min-width（随窗口伸缩），
  // 用整串 includes 会因多一个分号就假红（实测踩到）。
  assert.match(src, /\.ct-root \.ct-chart\{[^}]*display:flex[^}]*flex-direction:column[^}]*align-items:center/,
    '树容器必须是纵向列（自上而下）')
  assert.match(src, /\.ct-root \.ct-chart-trunk\{[^}]*display:flex[^}]*flex-direction:column[^}]*align-items:center/,
    '干线必须纵向排（皇帝在最上）')
  assert.match(src, /\.ct-root \.ct-chart-row\{[^}]*display:flex[^}]*flex-wrap:wrap[^}]*justify-content:center/,
    '分叉行必须横向铺开（六部并列下垂，且允许折行随窗口适配）')
  assert.match(src, /\.ct-root \.ct-leaves\{[^}]*display:grid[^}]*repeat\(2,minmax\(0,1fr\)\)/,
    '每部的四司在部下成 2×2 芯片阵（v0.6.0 起为省纵向空间改的；窄窗另折成一列）')
  assert.match(src, /\.ct-root \.ct-leaves\{grid-template-columns:1fr\}/, '窄窗下四司折成一列')
  const tree = render()
  const trunk = collect(tree, (n) => has(n, 'ct-chart-trunk'))[0]
  const names = collect(trunk, (n) => has(n, 'ct-box-name')).map(txt)
  assert.equal(names[0], '皇帝 · 圣旨', '最上面是皇帝（根）')
  assert.equal(names[names.length - 1], '尚书省', '干线最下面是尚书省（它才分叉出六部）')
})

await t('问对链路：fork(当前会话) → retain → prompt(文书＋垂询)，并记住分支的 fork 基线', async () => {
  calls.length = 0
  fetchCalls.length = 0
  const entry = await I.dialogueOpen({ sessionId: 'session-main', runId: 'court-x', scope: '工部', question: '工部为什么没验？' })
  assert.equal(entry.childId, 'session-child-1')
  assert.equal(entry.title, '朝堂分支 · court-x')
  assert.equal(entry.chars, 12)
  assert.equal(entry.baseline, 4, '基线应取分支事件窗口里的最大 seq（fork 之前的历史不算新事件）')
  assert.deepEqual(calls.map((c) => c[0]), ['fork', 'retain', 'prompt'], '调用序列：先 fork、再 retain、后投喂')
  assert.equal(calls[0][1].sessionId, 'session-main')
  assert.equal(calls[0][1].increaseTitle, true, 'fork 参数须与 DSH 自带分支一致')
  assert.equal(calls[1][1], 'session-child-1')
  assert.ok(['controllerOperation', 'gateway'].includes(calls[1][2].source), 'retain 的 source 须是白名单值')
  assert.equal(calls[2][2], 'queue', '投喂模式用 queue（新分支不该被 steer 打断）')
  const sent = calls[2][1][0].text
  assert.ok(sent.startsWith(BRANCH_SEED), 'prompt 必须带 host 出的文书原文')
  assert.ok(sent.includes('【朕的垂询】'), '文书之后要接垂询标记（面板据此折叠显示）')
  assert.ok(sent.includes('工部为什么没验？'), '垂询内容要在里面')
  assert.ok(fetchCalls.some((u) => u.includes('/court/api/branch?id=court-x&scope=' + encodeURIComponent('工部'))), '须向 host 取对应 scope 的文书')
  // 不跳转：没有任何 openSession 调用
  assert.ok(!calls.some((c) => c[0] === 'openSession'), '问对不该把用户甩到别的页面')
})

await t('后续垂询只发问题本身（文书已在分支上下文里），并可止住当前一轮', async () => {
  calls.length = 0
  const entry = await I.dialogueOpen({ sessionId: 's', runId: 'court-x', scope: 'all', question: '第一问' })
  calls.length = 0
  await I.dialogueSay(entry, '第二问：门下为何封驳？')
  assert.deepEqual(calls.map((c) => c[0]), ['prompt'])
  assert.equal(calls[0][1][0].text, '第二问：门下为何封驳？', '后续只发问题，不再重发整份文书')
  assert.equal(entry.asked, 2)
  await I.dialogueStop(entry)
  assert.ok(calls.some((c) => c[0] === 'cancel'), '止：要能停掉分支当前这一轮')
})

await t('问对失败路径：无会话 id / 无 sessions 服务 / 空对话 fork 被拒 / 投喂失败，各自给可读原因', async () => {
  await assert.rejects(() => I.dialogueOpen({ runId: 'court-x' }), /拿不到当前会话 id/)
  await assert.rejects(() => I.dialogueOpen({ sessionId: 's' }), /缺少朝议 id/)

  servicesOn = false
  await assert.rejects(() => I.dialogueOpen({ sessionId: 's', runId: 'court-x' }), /未提供 sessions 服务/)
  servicesOn = true

  forkImpl = async () => { const e = new Error('fork rejected'); e.name = 'SessionForkError'; e.rpcError = { code: 'session/fork-unavailable' }; throw e }
  await assert.rejects(() => I.dialogueOpen({ sessionId: 's', runId: 'court-x' }), /需要有已完成的一轮/)
  forkImpl = async (opts) => { calls.push(['fork', opts]); return 'session-child-1' }

  promptResult = { ok: false, error: { code: 'session/busy', message: 'busy' } }
  await assert.rejects(() => I.dialogueOpen({ sessionId: 's', runId: 'court-x' }), /文书投喂失败/)
  promptResult = { ok: true }

  await assert.rejects(() => I.dialogueSay({}, '  '), /先写下要问的话/)
})

await t('问对可用性只在缺 sessions 服务时判否（面板据此禁用按钮并说明原因）', () => {
  servicesOn = true
  assert.equal(I.branchAvailability().ok, true)
  assert.equal(typeof I.branchAvailability().sess.fork, 'function')
  servicesOn = false
  const no = I.branchAvailability()
  assert.equal(no.ok, false)
  assert.ok(no.why.includes('sessions'), '要说明缺的是什么服务')
  servicesOn = true
})

await t('就地回话：只收 fork 之后的事件，并翻成 朕/对/办 三种对话行（旧history不混进来）', () => {
  const entries = [
    { type: 'event', event: { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '父会话旧历史' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: '父会话旧回答' }] } } } },
    { type: 'event', event: { type: 'user/message', seq: 6, data: { content: [{ type: 'text', text: '文书…【朕的垂询】工部为什么没验？' }] } } },
    { type: 'event', event: { type: 'tool/call', seq: 7, data: { name: 'read' } } },
    { type: 'transient', event: { type: 'assistant/live-chunk', seq: 8, data: { chunk: { type: 'text-delta', text: '正在' } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: '因为验收标准是空话。' }] } } } },
  ]
  const items = I.pickNew(entries, 4)
  assert.deepEqual([...items].map((x) => x.kind), ['ask', 'tool', 'reply', 'live'], `事件分类不对：${JSON.stringify(items)}`)
  assert.ok(!items.some((x) => String(x.text).includes('父会话')), 'fork 带过来的旧history不得出现在问对里')
  assert.equal(items[2].text, '因为验收标准是空话。')
  assert.equal(I.pickNew(entries, 9).length, 0, '基线之后没有事件时不该凭空造行')
  // 显示时把上万字的文书折叠掉，只留垂询
  const shown = I.askText('【朝堂分支 · 另起对话】……两万字文书……【朕的垂询】门下为何封驳？')
  assert.equal(shown.text, '门下为何封驳？')
  assert.equal(shown.seeded, true)
  assert.equal(I.askText('普通追问').seeded, false)
})

/* ── v0.3.0：太子分拣 / 奏折时间线 / 叫停续办 / 官员总览 / 旨库（参照 cft0808/edict） ── */

const NOW0 = Date.now() - 60000
const v3Run = {
  ...sampleRun,
  state: 'Done',
  stateCn: '退朝',
  triage: { kind: 'edict', reason: '要动代码', title: '给面板加奏折时间线', urgency: 'high', edict: '为朝堂面板补齐状态机时间线', acceptance: ['面板显示时间线', 'client-smoke 有断言'], reply: '' },
  triageText: '```json\n{"判":"旨意","标题":"给面板加奏折时间线"}\n```',
  triageMs: 3200,
  timeline: [
    { at: NOW0, state: 'Pending', text: '待处理 → 太子分拣：接旨分拣' },
    { at: NOW0 + 3000, state: 'Taizi', text: '太子分拣 → 中书拟敕：拟敕' },
    { at: NOW0 + 9000, state: 'Zhongshu', text: '中书拟敕 → 门下审覆：提交审覆' },
    { at: NOW0 + 14000, state: 'Menxia', text: '门下审覆 → 尚书派工：准奏，敕令下行' },
    { at: NOW0 + 20000, state: 'Assigned', text: '尚书派工 → 六部办案' },
    { at: NOW0 + 30000, state: 'Doing', text: '六部办案 → 台省覆核' },
  ],
  progress: [
    { at: NOW0 + 3000, kind: 'flow', text: '太子分拣 → 中书拟敕：拟敕' },
    { at: NOW0 + 4000, kind: 'start', text: '领差：中书舍人', agent: '中书省' },
    { at: NOW0 + 9000, kind: 'done', text: '中书舍人：回报——3 条敕令', agent: '中书省' },
    { at: NOW0 + 25000, kind: 'stall', text: '停滞 180s：自动重试第 1 次' },
  ],
}
const STATES = { Pending: { cn: '待处理' }, Taizi: { cn: '太子分拣' }, Zhongshu: { cn: '中书拟敕' }, Menxia: { cn: '门下审覆' }, Assigned: { cn: '尚书派工' }, Doing: { cn: '六部办案' }, Review: { cn: '台省覆核' }, Done: { cn: '退朝' }, Blocked: { cn: '阻滞' }, Cancelled: { cn: '中止' } }

await t('太子节点：分拣结果、旨意标题与验收口径都在树上（干线第三枚，在内侍监与三个省之间）', () => {
  const tree = I.RunCard({ run: v3Run, full: true, sessionId: 'session-main', states: STATES, folded: false })
  const trunk = collect(tree, (n) => has(n, 'ct-chart-trunk'))[0]
  const trunkNames = collect(trunk, (n) => has(n, 'ct-box-name')).map(txt)
  assert.deepEqual(trunkNames, ['皇帝 · 圣旨', '内侍监', '太子', '中书省', '门下省', '尚书省'], '太子要排在内侍监之后、三个省之前')
  const taiziBox = collect(tree, (n) => has(n, 'ct-box') && n.props['data-scope'] === 'taizi')[0]
  assert.ok(taiziBox, '太子方牌要在树上')
  assert.equal(collect(taiziBox, (x) => has(x, 'ct-mini') && txt(x) === '问').length, 1, '太子那一格也要能就地回话')
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('旨意'), '要显示分拣判定')
  assert.ok(all.includes('给面板加奏折时间线'), '要显示太子提炼的标题')
  assert.ok(txt(taiziBox).includes('分拣权'), '太子方牌要有职权行（分拣权）')
  // 次序标（v0.6.0 起内侍监插在皇帝与太子之间，故「〇 拣」不是第一个 tip）
  assert.equal(collect(taiziBox, (n) => has(n, 'ct-box-tip')).map(txt)[0], '〇 拣', '太子的次序标「〇 拣」')
  const cpBox = collect(tree, (n) => has(n, 'ct-box') && n.props['data-scope'] === 'neishijian')[0]
  assert.ok(cpBox, '内侍监方牌要在干线上（皇帝与太子之间）')
  assert.equal(collect(cpBox, (n) => has(n, 'ct-box-tip')).map(txt)[0], '御前', '内侍监的次序标「御前」（御前计度线）')
})

await t('奏折时间线：把状态流转与各段耗时画成一串（edict 的五阶段时间线口径）', () => {
  const tree = I.RunCard({ run: v3Run, full: true, sessionId: 's', states: STATES, folded: false })
  const tl = collect(tree, (n) => has(n, 'ct-timeline'))[0]
  assert.ok(tl, '要有奏折时间线')
  const chips = collect(tl, (n) => has(n, 'ct-tl'))
  assert.equal(chips.length, 6, `时间线应 6 跳，实际 ${chips.length}`)
  const labels = chips.map((c) => txt(collect(c, (x) => x.type === 'i')[0]))
  assert.deepEqual(labels, ['待处理', '太子分拣', '中书拟敕', '门下审覆', '尚书派工', '六部办案'],
    '时间线要按状态机的中文名逐个排开')
  const dur = chips.map((c) => txt(collect(c, (x) => x.type === 'b')[0]))
  assert.ok(dur[1] !== dur[2] || dur[0] !== dur[1], '每跳要带该段耗时（不是同一个数）')
  assert.equal(I.RunCard({ run: sampleRun, full: true, sessionId: 's', states: STATES }).props?.className !== 'x', true)
  // 没有时间线的老朝议不该硬画一块空壳
  const old = collect(I.RunCard({ run: sampleRun, full: true, sessionId: 's', states: STATES, folded: false }), (n) => has(n, 'ct-timeline'))
  assert.equal(old.length, 0, '无时间线数据时不画（避免空壳）')
})

await t('停滞徽记与活动流：停滞看得见，活动流可展开', () => {
  const stalled = { ...v3Run, stalled: true, escalationLevel: 1, retryCount: 1, rolledBack: false }
  const tree = I.RunCard({ run: stalled, full: true, sessionId: 's', states: STATES, folded: false })
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('停滞·升级1级'), '要有停滞徽记（edict 的 Stall 监控口径）')
  const folds = collect(tree, (n) => n.type === 'details' && has(n, 'ct-fold'))
  const summary = folds.map((f) => txt(collect(f, (x) => x.type === 'summary')[0])).join(' | ')
  assert.ok(summary.includes('奏折活动流'), '要有活动流折叠（4 条）')
  const pre = collect(tree, (n) => has(n, 'ct-pre')).map(txt).join('\n')
  assert.ok(pre.includes('停滞 180s：自动重试第 1 次'), '活动流里要能看到停滞那一条')
})

await t('叫停 / 续办 / 退朝：在办的给叫停与退朝，被叫停的给续办与退朝（都走 host 的 control / dismiss 路由）', async () => {
  const liveTree = I.RunCard({ run: { ...v3Run, status: 'running' }, full: true, sessionId: 's', states: STATES })
  const liveBtns = collect(liveTree, (n) => n.type === 'button').map(txt)
  assert.ok(liveBtns.includes('叫停'), '在办的朝议要给「叫停」')
  assert.ok(liveBtns.includes('退朝'), '在办的要给「退朝」（v0.8.0：退朝即散场）')
  assert.equal(liveBtns.includes('散朝'), false, '「散朝」已并入「退朝」一个按钮（用户口径：点击退朝即散场）')
  assert.equal(liveBtns.includes('续办'), false, '在办的不该有续办')

  const stopTree = I.RunCard({ run: { ...v3Run, status: 'stopped', state: 'Blocked' }, full: true, sessionId: 's', states: STATES })
  const stopBtns = collect(stopTree, (n) => n.type === 'button').map(txt)
  assert.ok(stopBtns.includes('续办'), '被叫停的要给「续办」')
  assert.ok(stopBtns.includes('退朝'), '被叫停的也要能「退朝」散场（收的是人：长线 agent 退班）')
  assert.equal(stopBtns.includes('叫停'), false)
  const txtAll = collect(stopTree, (x) => true).map(txt).join(' ')
  assert.ok(txtAll.includes('已叫停'), '要说明已叫停（可续办）')
  assert.equal(I.STATUS_CN.stopped, '已叫停')

  // 已散场/已退朝的不再给退朝（无从可散）
  const doneTree = I.RunCard({ run: { ...v3Run, status: 'done', scene: 'disbanded' }, full: true, sessionId: 's', states: STATES })
  assert.equal(collect(doneTree, (n) => n.type === 'button').map(txt).includes('退朝'), false, '已散场的不该再有「退朝」')

  fetchCalls.length = 0
  await I.control('court-x', 'stop')
  assert.ok(fetchCalls.some((u) => u.includes('/court/api/control') && u.includes('id=court-x') && u.includes('action=stop')),
    `叫停要走 host 的 control 路由，实际：${fetchCalls.join(',')}`)
})

await t('退朝即散场：按钮走 dismiss 路由，回执里的退班人数如实写进面板', async () => {
  // dismiss 走 host 的 /court/api/dismiss（POST）——「点击退朝即散场」的那一条路
  fetchCalls.length = 0
  const r = await I.dismiss('court-x')
  assert.ok(fetchCalls.some((u) => u.includes('/court/api/dismiss') && u.includes('id=court-x')),
    `退朝要走 host 的 dismiss 路由，实际：${fetchCalls.join(',')}`)
  assert.ok(r && typeof r === 'object', 'dismiss 要把 host 回执带回来（面板据此说清几人退班）')
})

await t('退朝的朝议整体折叠：退朝/散场/存档默认收成一栏，在办与叫停待续仍展开', () => {
  // 默认口径（纯函数，逐状态可断言）
  assert.equal(I.foldDefaultOf({ status: 'running', scene: 'live' }), false, '在办的不折（正等着看）')
  assert.equal(I.foldDefaultOf({ status: 'stopped', scene: 'live' }), false, '叫停待续的不折（人还在场，要能续办）')
  assert.equal(I.foldDefaultOf({ status: 'done', scene: 'disbanded' }), true, '退朝散场的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'dismissed', scene: 'disbanded' }), true, '散朝的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'rejected', scene: 'disbanded' }), true, '封驳不过的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'failed', scene: 'disbanded' }), true, '中止的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'done', archived: true, scene: 'disbanded' }), true, '奏折阁存档也收成一栏')

  // v0.9.3 置顶那一卷（用户口径「新对话的树固定在最上方」）：只要在列表第一位，退休态也不折、图默认展开
  assert.equal(I.foldDefaultOf({ status: 'done', scene: 'disbanded' }, true), false, '置顶那一卷即使退休态也不折（不折才看得见树）')
  assert.equal(I.chartDefaultOf({ status: 'done', scene: 'disbanded' }, true), true, '置顶那一卷的朝堂图默认展开')
  assert.equal(I.chartDefaultOf({ status: 'done', scene: 'disbanded' }, false), false, '非置顶的退休态仍默认收起（散场条上留「展开朝堂图」）')
  assert.equal(I.chartDefaultOf({ status: 'running', scene: 'live' }, false), true, '在办的默认展开')
  assert.equal(I.chartDefaultOf({ status: 'stopped', scene: 'live' }, false), true, '叫停待续的默认展开')

  // 置顶卷的真渲染：树被提到整卷最前（卷头之下第一块就是 .ct-chart），且没有折叠态
  const pinRun = { ...v3Run, id: 'court-pin-1', status: 'done', scene: 'disbanded', disbandWhy: '退朝' }
  const pinnedCard = I.RunCard({ run: pinRun, full: true, sessionId: 's', states: STATES, pinned: true })
  const pinCase = collect(pinnedCard, (n) => has(n, 'ct-case'))[0]
  assert.ok(has(pinCase, 'is-pinned'), '置顶那一卷要带 is-pinned（卷脊压金 + 卷头吸顶）')
  assert.equal(has(pinCase, 'is-folded'), false, '置顶那一卷不折')
  assert.equal(collect(pinnedCard, (n) => has(n, 'ct-chart')).length, 1, '置顶那一卷的树要直接渲染（不必点「展开朝堂图」）')
  assert.ok(txt(pinnedCard).includes('朝堂图固定在最上方'), '置顶卷要写明「树固定在最上方」')
  assert.ok(collect(pinnedCard, (n) => n.type === 'button').map(txt).includes('收起朝堂图'), '置顶卷仍可手动收起（用户自己说了算）')
  const pinBody = collect(pinnedCard, (n) => has(n, 'ct-case-bd'))[0]
  const pinKids = ((pinBody && pinBody.children) || []).filter(Boolean)
  assert.ok(has(pinKids[0], 'ct-pin-note'), '正文第一块是「当朝 · 本卷置顶」那行')
  assert.ok(has(pinKids[1], 'ct-chart'), '正文第二块就是朝堂图（树固定在最上方）')
  const chartIdx = pinKids.findIndex((k) => has(k, 'ct-chart'))
  const factsIdx = pinKids.findIndex((k) => has(k, 'ct-facts'))
  assert.ok(chartIdx >= 0 && factsIdx > chartIdx, '树要排在事实栏/时间线之前（不是埋在卷末）')

  // 次序（v0.9.3）：在办 → 可续办 → 未开朝 → 其余；同一档新的在前
  const ordered = I.orderRuns([
    { id: 'a-done', status: 'done', scene: 'disbanded', startedAt: 5 },
    { id: 'b-stopped', status: 'stopped', scene: 'live', startedAt: 2 },
    { id: 'c-running', status: 'running', scene: 'live', startedAt: 1 },
    { id: 'd-archived', status: 'done', archived: true, scene: 'disbanded', startedAt: 9 },
    { id: 'e-declined', status: 'declined', scene: 'live', startedAt: 3 },
  ]).map((r) => r.id)
  assert.deepEqual(ordered, ['c-running', 'b-stopped', 'e-declined', 'd-archived', 'a-done'],
    `次序应为「在办 → 可续办 → 未开朝 → 其余（同档新的在前）」，实际 ${ordered.join(' → ')}`)
  assert.equal(I.orderRuns([{ id: 'x', status: 'running', scene: 'disbanded', startedAt: 1 }]).length, 1, 'orderRuns 不改条数')
  assert.equal(I.runRank({ status: 'running', scene: 'disbanded' }), 3, '散场过的即使 status 还是 running，也不算在办（掉到最后一档）')
  assert.ok(src.includes('.ct-root .ct-case.is-pinned .ct-case-hd{position:sticky;top:0'), '置顶卷的卷头要吸顶（滚长正文时仍认得出是当朝哪一场）')

  // 退朝过的那一卷：整卷只剩案卷头一行（+散场条那一行），正文不渲染
  const gone = I.RunCard({ run: { ...v3Run, status: 'done', scene: 'disbanded', disbandWhy: '退朝' }, full: true, sessionId: 's', states: STATES })
  const caseNode = collect(gone, (n) => has(n, 'ct-case'))[0]
  assert.ok(caseNode, '要有案卷容器')
  assert.ok(has(caseNode, 'is-folded'), '退朝的朝议要给 is-folded（整体折叠）')
  assert.equal(collect(gone, (n) => has(n, 'ct-case-bd') && !has(n, 'ct-case-bd-folded')).length, 0, '折叠时正文不该渲染（不是 CSS 藏，而是真不渲）')
  assert.equal(collect(gone, (n) => has(n, 'ct-overview')).length, 0, '折叠时一览条不在')
  assert.equal(collect(gone, (n) => has(n, 'ct-facts')).length, 0, '折叠时事实栏不在')
  assert.equal(collect(gone, (n) => has(n, 'ct-chart')).length, 0, '折叠时朝堂图不在')
  assert.ok(collect(gone, (n) => has(n, 'ct-disband')).length >= 1, '散场条要留着（重开与展开朝堂图就在那一行上）')
  const sumNode = collect(gone, (n) => has(n, 'ct-case-sum'))[0]
  const sum = sumNode ? txt(sumNode) : ''
  assert.ok(sum.includes('敕令') && sum.includes('用时') && sum.includes('已散场'), `折叠行要写要点：${sum}`)
  assert.ok(collect(gone, (n) => n.type === 'button').map(txt).includes('▸ 展开'), '折叠态要给「展开」')

  // 展开态（用户在面板上点开过，或测试显式传 folded:false）：整卷照旧
  const opened = I.RunCard({ run: { ...v3Run, status: 'done', scene: 'disbanded', disbandWhy: '退朝' }, full: true, sessionId: 's', states: STATES, folded: false })
  assert.equal(has(collect(opened, (n) => has(n, 'ct-case'))[0], 'is-folded'), false, '展开态不该带 is-folded')
  assert.equal(collect(opened, (n) => has(n, 'ct-case-bd') && !has(n, 'ct-case-bd-folded')).length, 1, '展开后正文回来')
  assert.equal(collect(opened, (n) => has(n, 'ct-overview')).length, 1, '展开后一览条回来')
  const openBtns = collect(opened, (n) => n.type === 'button').map(txt)
  assert.ok(openBtns.includes('▾ 收起'), '展开态要给「收起」')
  assert.ok(openBtns.some((t) => t.includes('展开朝堂图')), '散场场次的朝堂图仍要按「展开朝堂图」手动开（v0.6 口径不变）')

  // 在办的那一卷：不折，正文照旧
  const onDuty = I.RunCard({ run: { ...v3Run, status: 'running', scene: 'live' }, full: true, sessionId: 's', states: STATES })
  const onCase = collect(onDuty, (n) => has(n, 'ct-case'))[0]
  assert.equal(has(onCase, 'is-folded'), false, '在办的不折')
  assert.equal(collect(onDuty, (n) => has(n, 'ct-case-bd')).length, 1, '在办的正文照旧渲染')
  assert.ok(collect(onDuty, (n) => n.type === 'button').map(txt).includes('▾ 收起'), '展开态要给「收起」')

  // 样式：折叠靠 .is-folded 关掉正文（且仍 scope 在 .ct-root 下）
  assert.ok(src.includes('.ct-root .ct-case.is-folded .ct-case-bd{display:none}'), '折叠要用 .is-folded 关掉正文')
  assert.ok(src.includes('.ct-root .ct-case-sum{'), '折叠行要有摘要样式（一行、省略号收尾）')
})

await t('退朝的朝议整体折叠：退朝/散场/存档默认收成一栏，在办与叫停待续仍展开', () => {
  // 默认口径（纯函数，逐状态可断言）
  assert.equal(I.foldDefaultOf({ status: 'running', scene: 'live' }), false, '在办的不折（正等着看）')
  assert.equal(I.foldDefaultOf({ status: 'stopped', scene: 'live' }), false, '叫停待续的不折（人还在场，要能续办）')
  assert.equal(I.foldDefaultOf({ status: 'done', scene: 'disbanded' }), true, '退朝散场的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'dismissed', scene: 'disbanded' }), true, '散朝的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'rejected', scene: 'disbanded' }), true, '封驳不过的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'failed', scene: 'disbanded' }), true, '中止的默认收成一栏')
  assert.equal(I.foldDefaultOf({ status: 'done', archived: true, scene: 'disbanded' }), true, '奏折阁存档也收成一栏')

  // 退朝过的那一卷：整卷只剩案卷头一行（正文不渲染），头上有要点摘要与「展开」
  const gone = I.RunCard({ run: { ...v3Run, status: 'done', scene: 'disbanded', disbandWhy: '退朝' }, full: true, sessionId: 's', states: STATES })
  const caseNode = collect(gone, (n) => has(n, 'ct-case'))[0]
  assert.ok(caseNode, '要有案卷容器')
  assert.ok(has(caseNode, 'is-folded'), '退朝的朝议要给 is-folded（整体折叠）')
  // 折叠态只渲染案卷头 + 一行散场条（ct-case-bd-folded），正文 ct-case-bd 不渲染
  assert.equal(collect(gone, (n) => has(n, 'ct-case-bd') && !has(n, 'ct-case-bd-folded')).length, 0, '折叠时正文不该渲染（不是 CSS 藏，而是真不渲）')
  assert.equal(collect(gone, (n) => has(n, 'ct-overview')).length, 0, '折叠时一览条不在')
  assert.equal(collect(gone, (n) => has(n, 'ct-chart')).length, 0, '折叠时朝堂图不在')
  const sum = txt(collect(gone, (n) => has(n, 'ct-case-sum'))[0] || { props: {} })
  assert.ok(sum.includes('敕令') && sum.includes('用时') && sum.includes('已散场'), `折叠行要写要点：${sum}`)
  assert.ok(collect(gone, (n) => n.type === 'button').map(txt).includes('▸ 展开'), '折叠态要给「展开」')

  // 在办的那一卷：不折，正文照旧
  const onDuty = I.RunCard({ run: { ...v3Run, status: 'running', scene: 'live' }, full: true, sessionId: 's', states: STATES })
  const onCase = collect(onDuty, (n) => has(n, 'ct-case'))[0]
  assert.equal(has(onCase, 'is-folded'), false, '在办的不折')
  assert.equal(collect(onDuty, (n) => has(n, 'ct-case-bd')).length, 1, '在办的正文照旧渲染')
  assert.ok(collect(onDuty, (n) => n.type === 'button').map(txt).includes('▾ 收起'), '展开态要给「收起」')

  // 样式：折叠靠 .is-folded 关掉正文（且仍 scope 在 .ct-root 下）
  assert.ok(src.includes('.ct-root .ct-case.is-folded .ct-case-bd{display:none}'), '折叠要用 .is-folded 关掉正文')
  assert.ok(src.includes('.ct-root .ct-case-sum{'), '折叠行要有摘要样式（一行、省略号收尾）')
})

/* ── v0.6.0：一览条（一眼看全貌）/ 退朝即散场 / 重开 / 内侍监并账 ── */

await t('一览条：阶段轴 + 六部点阵 + 内侍监计度表，且随窗口折行（不留横向滚动条）', () => {
  const running = {
    ...sampleRun, status: 'running', state: 'Doing', phase: '六部办案',
    ministers: [{ name: '工部', status: 'running', ms: null, brief: '办案中（水部承差）', text: '工部回报（在办）' }],
  }
  const tree = I.RunCard({ run: running, full: true, sessionId: 's', states: STATES })
  const bar = collect(tree, (n) => has(n, 'ct-overview'))[0]
  assert.ok(bar, '朝堂图之上要有「一览条」')
  assert.equal(bar.props['data-overview'], 'court-x')
  const chips = collect(bar, (n) => has(n, 'ct-flow-i')).map(txt)
  assert.ok(chips.length >= 8, `阶段轴要列全主干八态，实际 ${chips.length}`)
  assert.ok(chips.includes('六部办案'), '当前阶段要在轴里')
  assert.equal(collect(bar, (n) => has(n, 'ct-flow-i') && has(n, 'is-cur')).length, 1, '当前阶段只高亮一格')
  const dots = collect(bar, (n) => has(n, 'ct-dot'))
  assert.equal(dots.length, 7, `六部 + 御史台各一格点阵，实际 ${dots.length}`)
  assert.ok(dots.some((d) => has(d, 'st-running')), '在办的部点阵要亮金（点阵类名与 stCls 同口径）')
  const meter = collect(bar, (n) => has(n, 'ct-meter'))[0]
  assert.ok(meter && txt(meter).includes('内侍监'), '一览条要带内侍监计度表')
  assert.ok(txt(meter).includes('123k'), '要显示本场用度')
  const fill = collect(meter, (n) => n.type === 'i')[0]
  assert.equal(fill.props.style.width, '62%', '进度条按「已用／限额」走（123k/200k = 62%）')
  // 窗口适配：一览条折行 + 图按剩余宽度均分 + 窄窗断点
  assert.match(src, /\.ct-root \.ct-overview\{[^}]*flex-wrap:wrap/, '一览条要能折行')
  assert.match(src, /\.ct-root \.ct-chart-trunk\{[^}]*width:100%[^}]*min-width:0/, '干线要随窗口伸缩（不留横向滚动条）')
  assert.match(src, /@media \(max-width:1100px\)/, '要有 1100px 断点（窄窗收列宽与字号）')
  assert.match(src, /@media \(max-width:820px\)/, '要有 820px 断点（列折成两行、四司收成一列）')
})

await t('退朝即散场：终态收成一栏散场条（图默认收起）、叫停不给重开、散场可重开', async () => {
  const gone = { ...sampleRun, scene: 'disbanded', disbandWhy: '退朝', disbandedAt: Date.now() }
  const tree = I.RunCard({ run: gone, full: true, sessionId: 's', states: STATES })
  const bar = collect(tree, (n) => has(n, 'ct-disband'))[0]
  assert.ok(bar, '散场后要有散场条')
  const all = txt(bar)
  assert.ok(all.includes('已散场') && all.includes('退朝'), `散场条要说明因何收场：${all}`)
  assert.ok(all.includes('123k'), '散场条要报本场用度')
  assert.equal(collect(tree, (n) => has(n, 'ct-chart')).length, 0, '散场后朝堂图默认收起（官员退班）')
  const btns = collect(tree, (n) => n.type === 'button').map(txt)
  assert.ok(btns.some((b) => b.startsWith('展开朝堂图')), '散场条要给「展开朝堂图」（文书与图都还在）')

  fetchCalls.length = 0
  await I.control(gone.id, 'reopen')
  assert.ok(fetchCalls.some((u) => u.includes('/court/api/control') && u.includes('action=reopen')),
    `重开要走 host 的 control 路由，实际：${fetchCalls.join(',')}`)

  // 叫停（stopped）不给重开：那一路的正解是「续办」，别让两条路打架
  const stopTree = I.RunCard({ run: { ...sampleRun, status: 'stopped', state: 'Blocked', scene: 'live' }, full: true, sessionId: 's', states: STATES })
  const stopBtns = collect(stopTree, (n) => n.type === 'button').map(txt)
  assert.ok(stopBtns.includes('续办'), '叫停的给续办')
  assert.equal(stopBtns.includes('重开'), false, '叫停的不该同时给重开')
  // 散场过的场次（非叫停）才给重开
  assert.ok(btns.includes('重开'), '散场过的场次要给「重开」')
})

await t('重开：新场标「重开自 …」，内侍监把同一道旨意的历次用度并账；续办时自动加限', async () => {
  const lin = { count: 1, own: 123456, total: 223456, prev: [{ id: 'court-old-1', status: 'done', stateCn: '退朝', total: 100000, budget: 200000, at: Date.now() }] }
  const reopened = {
    ...sampleRun, id: 'court-new-2', reopenOf: 'court-old-1', scene: 'disbanded', disbandWhy: '退朝',
    comptroller: { ...sampleRun.comptroller, lineage: lin },
  }
  const tree = I.RunCard({ run: reopened, full: true, sessionId: 's', states: STATES, folded: false })
  const bar = collect(tree, (n) => has(n, 'ct-disband'))[0]
  assert.ok(txt(bar).includes('重开自 court-old-1'), '散场条要标出重开自哪一场')
  assert.ok(txt(bar).includes('同旨累计 223k'), `散场条要报并账累计：${txt(bar)}`)
  const meter = collect(tree, (n) => has(n, 'ct-meter'))[0]
  assert.ok(txt(meter).includes('同旨 223k'), '一览条的内侍监表要带并账徽')
  const cpBox = collect(I.RunCard({ run: { ...reopened, scene: 'live', disbandWhy: '' }, full: true, sessionId: 's', states: STATES, folded: false }),
    (n) => has(n, 'ct-box') && n.props['data-scope'] === 'neishijian')[0]
  // 方牌上 brief 走 title 属性（悬停可见），note 才是牌面文字——并账口径要写在这里
  assert.ok(cpBox, '内侍监方牌要在干线上')
  assert.ok(String(cpBox.props.title).includes('重开并账'), '内侍监方牌要写清并账口径（限额仍按场计）')
  assert.ok(String(cpBox.props.title).includes('第 2 场'), '并账要说明这是同一道旨意的第几场')

  // 告匮而止的场次：点「续办」自动带加限（按已用翻倍），否则 host 会驳回
  const over = { ...sampleRun, status: 'stopped', state: 'Blocked', scene: 'live', comptroller: { ...sampleRun.comptroller, over: true, total: 200000, budget: 200000 } }
  const overTree = I.RunCard({ run: over, full: true, sessionId: 's', states: STATES })
  const flash = collect(overTree, (n) => has(n, 'ct-flash')).map(txt).join(' ')
  assert.ok(flash.includes('内侍监告匮'), `告匮而止要给出可读说明：${flash}`)
  fetchCalls.length = 0
  await I.control(over.id, 'resume', 400000)
  assert.ok(fetchCalls.some((u) => u.includes('action=resume') && u.includes('budget=400000')),
    `续办加限要把 budget 带上，实际：${fetchCalls.join(',')}`)
})

await t('闲谈判定：未开朝的朝议给出「闲谈，未开朝」与太子该回的话', () => {
  const chat = {
    ...v3Run, status: 'declined', state: 'Cancelled', orders: [], ministers: [], si: {},
    triage: { kind: 'chat', reason: '只是寒暄', reply: '朕安。今日无事，陛下可安心。', title: '', acceptance: [] },
  }
  const tree = I.RunCard({ run: chat, full: true, sessionId: 's', states: STATES })
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('未开朝'), '要说明未开朝')
  assert.ok(all.includes('朕安'), '要把该回的话显示出来')
  assert.equal(I.STATUS_CN.declined, '未开朝')
  assert.equal(I.stCls('declined'), 'st-declined')
  assert.equal(I.stCls('stopped'), 'st-stopped')
})

await t('官员总览：按角色出场/平均用时/成败（edict 的官员总览口径）', () => {
  const stats = {
    runs: 3, edicts: 2, chats: 1, agents: 41, siBureaus: 12,
    officials: [
      { role: '二十四司', count: 12, avgMs: 41000, done: 9, warn: 2, error: 1 },
      { role: '六部', count: 6, avgMs: 120000, done: 5, warn: 1, error: 0 },
      { role: '太子', count: 3, avgMs: 3100, done: 3, warn: 0, error: 0 },
    ],
  }
  const tree = I.Officials({ stats })
  const head = txt(collect(tree, (x) => x.type === 'summary')[0])
  assert.ok(head.includes('官员总览') && head.includes('二十四司承差 12 司'), `统计抬头要写全：${head}`)
  const rows = collect(tree, (x) => x.type === 'tr')
  assert.equal(rows.length, 4, '表头 1 + 角色 3')
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('二十四司') && all.includes('41.0s'), '要有角色名与平均用时')
  assert.equal(I.Officials({ stats: {} }), null, '没有数据就不渲染（不留空壳）')
})

await t('旨库：九条模板可一键复制圣旨（面板不假装能替用户下旨）', () => {
  const tpls = [
    { id: 'health-check', name: '全面体检', edict: '给 {目录} 做一次全面体检', context: '只修真实缺陷' },
    { id: 'research', name: '并行调研', edict: '并行调研 {N 个方向}', context: '给出信息来源' },
  ]
  const tree = I.Templates({ templates: tpls })
  const head = txt(collect(tree, (x) => x.type === 'summary')[0])
  assert.ok(head.includes('旨库') && head.includes('2 条'), `抬头要写条数：${head}`)
  const btns = collect(tree, (n) => n.type === 'button').map(txt)
  assert.deepEqual(btns, ['复制圣旨', '复制圣旨'], '每条模板一个复制按钮（下旨仍由用户在对话里发起）')
  const all = collect(tree, (x) => true).map(txt).join(' ')
  assert.ok(all.includes('给 {目录} 做一次全面体检') && all.includes('背景：只修真实缺陷'), '模板正文与背景都要给')
  assert.equal(I.Templates({ templates: [] }), null)
})


const base = process.env.COURT_BASE || 'http://127.0.0.1:19387'
if (process.argv.includes('--offline')) {
  console.log('  · 跳过 HTTP 探针（--offline）')
} else {
  await t(`面板数据源可达：GET ${base}/court/api/state`, async () => {
    const r = await fetch(`${base}/court/api/state`)
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.ok, true)
    assert.ok(Array.isArray(j.runs), 'runs 必须是数组')
    assert.equal(j.roster.ministries.length, 6, '六部名录应为 6 条')
    assert.ok(Object.keys(j.roster.powerLines).length >= 6, '权力线应含三省+台省+六部+皇帝')
    const pkgVersion = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version
    assert.equal(j.version, pkgVersion, `线上版本应为 package.json 的 ${pkgVersion}（未重载则说明还在跑旧 fiber）`)
    console.log(`      version=${j.version} runs=${j.runs.length} live=${j.live}`)
  })

  await t(`未知 action 返回 404 而非 500：GET ${base}/court/api/nope`, async () => {
    const r = await fetch(`${base}/court/api/nope`)
    assert.equal(r.status, 404)
  })

  await t(`散朝路由须显式授权：POST ${base}/court/api/dismiss（不带 id/all）→ 400 拒绝`, async () => {
    const r = await fetch(`${base}/court/api/dismiss`, { method: 'POST' })
    assert.equal(r.status, 400, '与本机 court_dismiss 工具同一授权口径：不带 id 或 all=1 必须拒绝')
    const j = await r.json()
    assert.equal(j.ok, false)
    assert.ok(String(j.error).includes('all=1'), '错误文案须说明如何显式散掉全部')
  })

  await t(`未知 id 的详情请求返回 404：GET ${base}/court/api/run?id=__nope__`, async () => {
    const r = await fetch(`${base}/court/api/run?id=__nope__`)
    assert.equal(r.status, 404)
  })

  await t(`未知 id 的分支文书返回 404：GET ${base}/court/api/branch?id=__nope__`, async () => {
    const r = await fetch(`${base}/court/api/branch?id=__nope__`)
    assert.equal(r.status, 404)
    const j = await r.json()
    assert.equal(j.ok, false)
  })

  await t('接口分层：/state 不带长文、/run 带长文（含中书敕草与门下涂归），/branch 出问对文书', async () => {
    const st = await (await fetch(`${base}/court/api/state`)).json()
    // 列表首条可能是「告匮而止 / 半场」的场次——那种场次可能一部都没回报（没有长文），
    // 拿它验「/run 带全文」会假红。这里挑一场有回报的（done 优先），才是这条断言要验的分层口径。
    const top = st.runs.find((r) => r.status === 'done') || st.runs[0]
    if (!top) { console.log('      （当前无朝议，跳过——分支文书的真实内容由证据目录里的 e2e 记录覆盖）'); return }
    const hasText = (s) => Boolean(s && (s.ministers || []).some((m) => 'text' in m) || (s && s.memorial && 'text' in s.memorial))
    assert.equal(hasText(top), false, '/state 必须是轻量快照（无 text 字段）')
    assert.equal(top.drafts.some((d) => 'text' in d), false, '/state 的中书敕草也不得带全文')
    const dr = await fetch(`${base}/court/api/run?id=${encodeURIComponent(top.id)}`)
    assert.equal(dr.status, 200)
    const dj = await dr.json()
    assert.equal(dj.ok, true)
    assert.equal(dj.snapshot.id, top.id)
    assert.equal(hasText(dj.snapshot), true, '/run 必须给全文快照（面板据此渲染回报原文）')
    assert.ok(typeof dj.memorial === 'string', '/run 须带奏疏全文')
    assert.ok(dj.snapshot.drafts.every((d) => 'text' in d), '/run 须带中书敕草全文（三省卡要展开）')
    assert.ok(dj.snapshot.reviews.every((r) => 'opinions' in r), '/run 须带门下涂归意见')

    const br = await fetch(`${base}/court/api/branch?id=${encodeURIComponent(top.id)}&scope=all`)
    assert.equal(br.status, 200)
    const bj = await br.json()
    assert.equal(bj.ok, true)
    assert.ok(bj.seed.includes('朝堂分支'), '问对文书须自带抬头（新分支的 agent 要知道这是什么）')
    assert.ok(bj.seed.includes(String(top.edict).slice(0, 12)), '问对文书须含圣旨')
    assert.ok(bj.seed.includes(top.id), '问对文书须含朝议编号')
    assert.equal(bj.scope, 'all')
    assert.ok(bj.chars === bj.seed.length)
    const one = await (await fetch(`${base}/court/api/branch?id=${encodeURIComponent(top.id)}&scope=${encodeURIComponent('工部')}`)).json()
    assert.ok(one.seed.length <= bj.seed.length, '单部文书不该比整场更长')
    console.log(`      整场问对文书 ${bj.chars} 字；单部 ${one.chars} 字；truncated=${bj.truncated}`)
  })

  await t(`总开关（v0.11.0）线上口径：/state 带 enabled，GET ${base}/court/api/power 回现状（只读，不拨）`, async () => {
    const st = await (await fetch(`${base}/court/api/state`)).json()
    assert.equal(typeof st.enabled, 'boolean', '/state 须带 enabled（面板顶部开关读它，缺了开关就永远显示「未知」）')
    const p = await (await fetch(`${base}/court/api/power`)).json()
    assert.equal(p.ok, true)
    assert.equal(typeof p.enabled, 'boolean')
    assert.equal(p.enabled, st.enabled, '两条路由的开关状态必须一致（否则面板与工具会各看一个朝堂）')
    console.log(`      enabled=${p.enabled} settingsFile=${p.settingsFile || '(未给)'}`)
  })
}

/* ── 作业条规（v0.5.0）：host 的条规摘要 → 面板把它摊开（跨端契约测试：不再各写一份 fixture） ── */
const D = await import('../lib/doctrine.js')

await t('作业条规：面板渲染技能表与各落点着力条规（用 host 的真摘要，不另造 fixture）', () => {
  const doc = D.doctrineDigest()
  assert.ok(doc && doc.skills && doc.skills.length === 2, '按钮数据源应为 host 摘要')
  const tree = I.Roster({ roster: { powerLines: P.POWER_LINES, ministries: P.MINISTRIES }, doc })
  /* txt 只走 children，展不开子函数组件；这里先 collect 展开（含 DoctrineBlock），再逐块取文本 */
  const text = collect(tree, () => true).map(txt).join('')
  for (const mark of ['作业条规', 'ponytail', 'headroom', 'MIT', 'Apache-2.0', 'SKILL.md', '过度设计']) {
    assert.ok(text.includes(mark), `条规块缺「${mark}」`)
  }
  assert.ok(text.includes('v' + doc.skills[0].version), '技能表缺版本号')
  for (const role of ['工部', 'censor', 'si']) {
    assert.ok(text.includes(doc.roles[role].slice(0, 12)), `条规块缺 ${role} 的着力条规`)
  }
  const rows = collect(tree, (n) => n.type === 'tr')
  assert.ok(rows.length >= doc.skills.length + Object.keys(doc.roles).length, `技能表 + 落点表行数不足（${rows.length}）`)
})

await t('作业条规：DoctrineBlock 三态（开 / 关 / 旧版 host 未上报），且确实挂在 Roster 上', () => {
  const doc = D.doctrineDigest()
  const on = txt(I.DoctrineBlock({ doc }))
  assert.ok(on.includes('已编入承办提示词'), '开态文案不对')
  for (const s of doc.skills) {
    assert.ok(on.includes(s.name) && on.includes(s.version) && on.includes(s.path), `缺 ${s.name} 的元信息（名/版本/全文路径）`)
  }
  assert.ok(on.includes('DSH_COURT_DOCTRINE=0'), '应写明关闭开关')
  const off = txt(I.DoctrineBlock({ doc: Object.assign({}, doc, { on: false }) }))
  assert.ok(off.includes('已关闭'), '关态文案不对')
  const none = txt(I.DoctrineBlock({}))
  assert.ok(none.includes('未上报'), '旧版 host 的兜底文案不对')
  // 确实挂在树上：Roster 里必须出现 DoctrineBlock 的节点
  const tree = I.Roster({ roster: { powerLines: P.POWER_LINES, ministries: P.MINISTRIES }, doc })
  assert.ok(collect(tree, (n) => n.type === I.DoctrineBlock).length === 1, 'Roster 没有挂 DoctrineBlock（面板上看不到条规）')
  // 会话视图抬头的条规徽记（走 /state 的 doctrine，不额外请求）
  assert.ok(src.includes('state.doctrine'), 'CourtPage 抬头应吃 /state 的 doctrine（条规徽记）')
})

/* ══════════ v0.9.0：内侍监计度（额度可调 · 各部红线 · 跌破即上奏）══════════ */

/** 带红线与奏本的场次：一处 fixture 供「计度面板 / 弹窗 / 案卷红条」三处断言共用。 */
const cpV9 = {
  total: 350000, budget: 400000, over: false, warned: true, count: 4, remain: 50000,
  redline: 100000, alerts: 1,
  adjusts: [{ at: 1, before: 0, after: 400000, text: '限额 0 → 400k' }],
  quotas: { 工部: 200000 }, redlines: { 工部: 150000 },
  depts: [
    { dept: '工部', used: 180000, quota: 200000, remain: 20000, redline: 150000, breach: true, exhausted: false },
    { dept: '兵部', used: 0, quota: 0, remain: 50000, redline: 0, breach: false, exhausted: false },
  ],
  brief: '入 300k · 出 50k｜共 350k／限 400k',
  text: '累计 350k tokens（限 400k）\n· 各部用度与红线（v0.9.0）：\n  - 工部：已用 180k／分额 200k，可用 20k，红线 150k（**已跌破红线**）',
}
const alertsV9 = [{ seq: 1, at: Date.now(), kind: 'dept', dept: '工部', used: 180000, quota: 200000, remain: 20000, redline: 150000, basis: '部额', text: '内侍监奏：工部可用额度跌破红线——已用 180k／分额 200k，可用 20k，红线 150k（判据：部额）；已上奏御前。' }]
const runV9 = Object.assign({}, sampleRun, { status: 'running', scene: 'live', comptroller: cpV9, alerts: alertsV9 })

await t('内侍监计度面板：调额（定/+10万/×1.5/×2/撤限额）+ 逐部改分额与红线 + 奏本', () => {
  assert.equal(typeof I.LedgerPanel, 'function', 'LedgerPanel 未导出（测试钩子）')
  assert.equal(typeof I.adjustBudget, 'function', 'adjustBudget 未导出（测试钩子）')
  const tree = I.LedgerPanel({ run: runV9, cp: cpV9, depts: ['工部', '兵部', '刑部'], onRefresh() {} })
  const btns = collect(tree, (n) => n.type === 'button').map(txt)
  for (const b of ['定', '+10万', '×1.5', '×2', '撤限额']) assert.ok(btns.includes(b), `调额控件缺「${b}」：${btns.join('/')}`)
  assert.equal(btns.filter((b) => b === '存').length, 4, '每部一行「存」+ 御前行一枚（v0.9.0 修：御前红线原先是只读的）')
  // 输入格：1 个限额 + 六部名里给的 3 部 ×（分额 + 红线）+ 御前红线 1
  const nums = collect(tree, (n) => has(n, 'ct-input-num'))
  assert.equal(nums.length, 8, `数字输入格应 8 个（限额 1 + 分额 3 + 红线 3 + 御前红线 1），实际 ${nums.length}`)
  const rows = collect(tree, (n) => has(n, 'ct-ledger-row') && !has(n, 'is-head'))
  assert.equal(rows.length, 4, '三部各一行 + 御前行')
  const runRow = rows.filter((r) => r.props['data-dept'] === '_run')
  assert.equal(runRow.length, 1, '御前行（_run）要在表里——面板与两条入口逐字段对齐')
  assert.ok(txt(collect(runRow[0], () => true)[0] || runRow[0]).includes('御前'), '御前行要标明是御前')
  const breach = rows.filter((r) => has(r, 'is-breach'))
  assert.deepEqual(breach.map((r) => r.props['data-dept']), ['工部', '_run'],
    '标红的应是「工部」（可用 20k ≤ 红线 150k）与「御前」（可用 50k ≤ 红线 100k）')
  assert.equal(breach[0].props['data-dept'], '工部', '标红的第一行是工部')
  const all = collect(tree, () => true).map(txt).join(' ')
  assert.ok(all.includes('各部 token 红线'), '缺红线表抬头')
  assert.ok(all.includes('跌破红线即上奏'), '抬头要说清「跌破即上奏」')
  assert.ok(all.includes('分额用尽则该部不再派新差事'), '要说清红线只奏不停、分额用尽才止')
  assert.ok(all.includes('重新勘合'), '要说清调额后会按新额度重新勘合')
  const lines = collect(tree, (n) => has(n, 'ct-alert-line'))
  assert.equal(lines.length, 1, '有一条奏就该渲染一行奏本')
  assert.ok(txt(lines[0]).includes('内侍监奏'), '奏本行要自称内侍监奏')
  assert.ok(txt(lines[0]).includes('跌破红线'), '奏本行要把因何上奏写出来')
  // 告匮态：额度用完的那一场要有红字
  const over = I.LedgerPanel({ run: runV9, cp: Object.assign({}, cpV9, { over: true, remain: 0 }), depts: ['工部'], onRefresh() {} })
  assert.ok(collect(over, () => true).map(txt).join(' ').includes('已告匮'), '告匮要在计度面板上写出来')
})

await t('调额请求：/court/api/budget 带 id + tokenBudget（quotas/redlines 只在给了时带上）', async () => {
  const n0 = fetchCalls.length
  await I.adjustBudget('court-9', { tokenBudget: 123456 })
  const one = fetchCalls[fetchCalls.length - 1]
  assert.ok(one.includes('/court/api/budget?id=court-9'), `URL 不对：${one}`)
  assert.ok(one.includes('tokenBudget=123456'), `要带新限额：${one}`)
  assert.equal(one.includes('redlines='), false, '没给红线就不该带上（避免把空表当成「撤除」）')
  await I.adjustBudget('court-9', { quotas: { 工部: 200000 }, redlines: { 工部: 150000 } })
  const two = fetchCalls[fetchCalls.length - 1]
  assert.ok(two.includes('quotas=') && two.includes('redlines='), `分额与红线都要带上：${two}`)
  assert.ok(two.includes(encodeURIComponent(JSON.stringify({ 工部: 200000 }))), `分额要原样传（JSON 串，不逐字段拼装）：${two}`)
  assert.ok(two.includes(encodeURIComponent(JSON.stringify({ 工部: 150000 }))), `红线要原样传：${two}`)
  assert.ok(!two.includes('tokenBudget='), '没给限额就不该带上（免得把「没改」传成「撤掉」）')
  assert.ok(fetchCalls.length > n0, '没有发出请求')
})

await t('内侍监弹窗多一档「计度 · 可调」：点开就是调额与红线，其它节点不给这一档', () => {
  const node = {
    scope: 'neishijian', name: '内侍监', office: '内侍监', rank: '从三品', seal: '览',
    status: 'running', statusText: '88% 用度·奏1', text: '内侍监结账原文',
  }
  const modal = I.NodeModal({ node, run: runV9, cp: cpV9, deptNames: ['工部', '兵部'], tab: 'budget', talk: FAKE_TALK, onClose() {} })
  const tabs = collect(modal, (n) => has(n, 'ct-tab')).map(txt)
  assert.ok(tabs.includes('计度 · 可调'), `内侍监弹窗缺「计度 · 可调」档：${tabs.join('/')}`)
  assert.ok(tabs.includes('文书') && tabs.includes('问对'), '原有的文书 / 问对两档要还在')
  const ledger = collect(modal, (n) => has(n, 'ct-ledger'))
  assert.equal(ledger.length, 1, '「计度 · 可调」档要渲染计度面板')
  assert.ok(collect(modal, () => true).map(txt).join(' ').includes('各部 token 红线'), '计度面板内容没渲染出来')
  // 别的节点不给这一档（调额是内侍监的职掌，不是任何节点都能改账）
  const other = I.NodeModal({
    node: { scope: '工部', name: '工部', office: '工部尚书', status: 'done', statusText: '已成', text: '回报' },
    run: runV9, cp: cpV9, deptNames: ['工部'], talk: FAKE_TALK, onClose() {},
  })
  const otherTabs = collect(other, (n) => has(n, 'ct-tab')).map(txt)
  assert.equal(otherTabs.includes('计度 · 可调'), false, '工部弹窗不该有「计度」档')
})

await t('案卷红条：有奏就在案卷里拉一条「内侍监奏」朱批线，并可一键调出内侍监弹窗', () => {
  const tree = render(runV9)
  const reds = collect(tree, (n) => has(n, 'ct-redline'))
  const mine = reds.filter((r) => txt(r).includes('内侍监奏'))
  assert.equal(mine.length, 1, `案卷里应有且只有一条「内侍监奏」朱批线（实际 ${mine.length}）`)
  assert.ok(txt(mine[0]).includes('跌破红线'), '红条要写清因何上奏')
  const btn = collect(mine[0], (n) => n.type === 'button').map(txt)
  assert.ok(btn.includes('调额 / 看奏'), `红条上要给「调额 / 看奏」入口：${btn.join('/')}`)
  // 那一按必须落在「计度 · 可调」档（v0.9.0 修，真机截图现形：早先 openModal 把非 talk 的一律当 doc）
  assert.ok(/const openModal = \(scope, tab\) => setModal\(\{[\s\S]{0,260}?'budget'/.test(src),
    'openModal 必须把 budget 档透传，否则红条上「调额 / 看奏」会落在「文书」档')
  // 计度档的部名只给六部（v0.9.0 修）：cols 里还含御史台那一列，而 host 的红线只认六部名与 _run
  assert.ok(/deptNames: DEPT_ROSTER/.test(src), '计度档的部名必须只给六部（御史台那行的「存」必被 host 驳回）')
  // 一览条的计度表要带「奏 n」徽
  const badge = collect(tree, (n) => has(n, 'ct-meter-alert'))
  assert.equal(badge.length, 1, '一览条缺「奏 n」徽（不经弹窗也要看得见有人上奏）')
  assert.ok(txt(badge[0]).includes('奏 1'), `徽上要写条数：${txt(badge[0])}`)
  // 内侍监方牌的状态药丸也要带「奏 n」（药丸由 Label 组件渲染，得展开子树才读得到）
  const boxes = collect(tree, (n) => has(n, 'ct-box') && n.props['data-scope'] === 'neishijian')
  assert.equal(boxes.length, 1, '缺内侍监方牌')
  const boxText = collect(boxes[0], () => true).map(txt).join(' ')
  assert.ok(boxText.includes('奏1'), `内侍监牌面要写「奏 n」：${boxText}`)
})

/* ── 开合落盘（v0.9.1，用户口径：刷新别把展开/收起吃掉）──────────────────
   过去这些开合都是组件态：刷新一下全回默认（退休的一栏折起、朝堂图收起），
   每次都得重新点一遍。现在收在 localStorage 一个键里，按「卷 id」分槽。 ── */
await t('开合落盘：用户点过的展开/收起记在 localStorage，重新渲染（=刷新页面）照旧', () => {
  const store = new Map()
  sandbox.window.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
  }
  I.uiReset()

  // ① 退休态（默认该折）但用户点了展开 → 记下来；重新渲染必须还是展开的
  const done = { ...sampleRun, id: 'court-fold-1' }        // status: done ⇒ foldDefaultOf = true
  assert.equal(I.foldDefaultOf(done), true, '前提：退休态默认折叠')
  I.uiSet('fold', 'court-fold-1', false, 'court-fold-1')
  assert.equal(I.uiGet('fold', 'court-fold-1'), false, 'uiGet 要读回用户那次的选择（false 也得认，不能当没记过）')
  const stillFolded = collect(I.RunCard({ run: done, full: true }), (n) => has(n, 'ct-case') && has(n, 'is-folded'))
  assert.equal(stillFolded.length, 0, '落盘里记着「展开」的卷，刷新后不该又收成一栏')

  // ② 没记过的卷仍走默认口径——「默认折叠」这种规则会随时间变，不能被老快照钉死
  assert.equal(I.uiGet('fold', 'court-never-touched'), null, '没记过必须返回 null（= 用默认）')
  const untouched = collect(I.RunCard({ run: { ...sampleRun, id: 'court-never-touched' }, full: true }), (n) => has(n, 'ct-case') && has(n, 'is-folded'))
  assert.equal(untouched.length, 1, '没记过的退休态卷仍按默认折叠')
  // 反向也一样：在办的卷用户点了收起 → 刷新后仍收着
  I.uiSet('fold', 'court-live-1', true, 'court-live-1')
  const liveFolded = collect(I.RunCard({ run: { ...sampleRun, id: 'court-live-1', status: 'running', scene: 'live' }, full: true }), (n) => has(n, 'ct-case') && has(n, 'is-folded'))
  assert.equal(liveFolded.length, 1, '在办的卷用户点了收起，刷新后该还收着')

  // ③ 朝堂图开着也记：散场过的卷展开后默认不画图，记过「展开」就该画
  //   （注意：整卷折叠时正文根本不渲染，所以这一条要先把卷展开——这正是「两个开关各自独立」的意思）
  const rid = 'court-chart-1'
  const disb = { ...sampleRun, id: rid, status: 'done', scene: 'disbanded', disbandWhy: '退朝' }
  I.uiSet('fold', rid, false, rid)
  assert.equal(collect(I.RunCard({ run: disb, full: true }), (n) => has(n, 'ct-chart')).length, 0, '前提：散场过的卷默认不画朝堂图')
  I.uiSet('chart', rid, true, rid)
  assert.equal(collect(I.RunCard({ run: disb, full: true }), (n) => has(n, 'ct-chart')).length, 1, '记着「朝堂图展开」的卷，刷新后该把图还回来')

  // ④ 带冒号的 scope 也要对上槽：键是 runId:scope:kind，而二十四司的 scope 本身就是 si:部:司
  const rid2 = 'court-talk-1'
  I.uiSet('open', rid2 + ':si:工部:水部:talk', true, rid2)
  const on = collect(I.RunCard({ run: { ...sampleRun, id: rid2, status: 'running', scene: 'live' }, full: true }), (n) => has(n, 'ct-mini') && has(n, 'is-on'))
  assert.equal(on.length, 1, `那一格开着就该在牌面上留 ●（实际 ${on.length} 枚）`)

  // ⑤ 只留最近 40 卷：老卷的开关被淘汰，别把配额吃满
  assert.ok(store.get(I.UI_KEY), `开合要真的落盘到 ${I.UI_KEY}`)
  for (let i = 0; i < 45; i++) I.uiSet('fold', 'bulk-' + i, true, 'bulk-' + i)
  assert.equal(I.uiGet('fold', 'court-fold-1'), null, '超过 40 卷后最老的开关该被淘汰')
  assert.ok(store.get(I.UI_KEY).length < 20000, '落盘不能无限长（老卷的键要真删掉）')

  // ⑥ 拿不到 localStorage（隐私模式 / 非浏览器宿主 / preview 渲染）也不能炸：静默退化成「不记」
  sandbox.window.localStorage = undefined
  I.uiReset()
  assert.equal(I.uiGet('fold', 'x'), null, '拿不到存储时一律按「没记过」处理')
  I.uiSet('fold', 'x', true, 'x')            // 不该抛
  assert.ok(src.includes('uiMem.ok = false'), '读不到 localStorage 时要留痕退化成「不记」')
})

await t('开合落盘的四处接线（口径写在注释里，免得下一个人顺手改坏）', () => {
  assert.equal(I.UI_KEY, 'dsh-court:ui:v1', '键名要稳定（改键名等于让所有人丢一次开合）')
  assert.ok(/const chartTo = \(v\) => \{ setShowChart\(v\); uiSet\('chart'/.test(src), '朝堂图开合要落盘')
  assert.ok(/const selTo = \(scope\) => \{ setSel\(scope\); uiSet\('sel'/.test(src), '选中的方牌要落盘')
  assert.ok(/uiSet\('open', keyOf\(scope\) \+ ':talk'/.test(src), '问对格开合要落盘')
  assert.ok(/if \(props\.folded === undefined\) uiSet\('fold'/.test(src), '显式给 folded（测试/预览）时不落盘：别把夹具的态写成用户的态')
  assert.ok(src.includes('弹窗（NodeModal）**不落盘**'), '「弹窗不落盘」这条口径要写在注释里（临时动作，刷新后自己弹回来是惊扰）')
  assert.ok(src.includes('uiSet(\'fold\', run.id, v, run.id)') || /foldTo\(true\)/.test(src), '退朝那一刻自动收起也要记住')
})

/* ── 总开关（v0.11.0）：朝堂默认关闭，面板顶部那枚开关是唯一的「开启」入口 ──
   用户口径「朝堂默认关闭 加个开关，总开关设立于朝堂面板上」。三条：
   ① 关闭态文案与「开启朝堂」按钮；② 开启态与关闭态两种外观各就各位；③ 点击真的打到 /court/api/power。 */
await t('总开关（v0.11.0）：关闭态＝面板上一枚「开启朝堂」的开关（默认口径要写在脸上）', () => {
  const off = I.PowerBar({ enabled: false, settingsFile: 'C:/u/.dsh/court/settings.json' })
  assert.ok(has(off, 'ct-power'), '开关要有自己的容器类（样式才能挂住）')
  assert.equal(off.props['data-power'], 'off')
  assert.equal(has(off, 'is-on'), false, '关闭态不该带 is-on')
  const text = txt(off)
  assert.ok(text.includes('朝堂总开关'), '要写「总开关」三个字（用户就是这么叫的）')
  assert.ok(text.includes('已关闭'), '关闭态要明说已关闭')
  assert.ok(text.includes('默认'), '要说明「默认关闭」——否则会被当成故障')
  const btns = collect(off, (n) => n.type === 'button')
  assert.deepEqual(btns.map(txt), ['开启朝堂'], '关闭态只给「开启朝堂」这一枚按钮')
  assert.equal(btns[0].props.disabled, false, '开关要能点')
  assert.ok(btns[0].props.className.includes('ct-btn-primary'), '「开启」是主行动，用金底主按钮')
  assert.ok(text.includes('court_hold'), '关闭态要说清「关了什么」（court_hold 会被拒）')
  assert.ok(text.includes('settings.json'), '要写清开关落盘在哪（拨了才找得到）')
})

await t('总开关：开启态＝「关闭朝堂」，并警示「关闭即收场」；状态未知时按钮不可点', () => {
  const on = I.PowerBar({ enabled: true })
  assert.equal(on.props['data-power'], 'on')
  assert.equal(has(on, 'is-on'), true)
  const text = txt(on)
  assert.ok(text.includes('已开启'))
  assert.ok(text.includes('退班'), '开启态要预告「关闭会当场收场（在朝 agent 退班）」')
  assert.deepEqual(collect(on, (n) => n.type === 'button').map(txt), ['关闭朝堂'])
  // 还没拿到 /state（enabled 未知）：别让用户点一个会误判方向的开关
  const unknown = I.PowerBar({ enabled: null })
  const b = collect(unknown, (n) => n.type === 'button')[0]
  assert.equal(b.props.disabled, true, '状态未知时开关置灰（点了会朝反方向拨）')
  assert.ok(txt(unknown).includes('未知'))
})

await t('总开关：点一下真的打到 POST /court/api/power?on=1（面板与 host 只有这一条契约）', async () => {
  const n0 = fetchCalls.length
  const off = I.PowerBar({ enabled: false })
  const btn = collect(off, (n) => n.type === 'button')[0]
  await btn.props.onClick()
  const url = fetchCalls.slice(n0).find((u) => u.includes('/power'))
  assert.ok(url, `点击要打 /court/api/power（实际 ${fetchCalls.slice(n0).join(' | ')}）`)
  assert.ok(url.includes('on=1'), '开启＝on=1')
  // 关闭方向同理
  const n1 = fetchCalls.length
  const on = I.PowerBar({ enabled: true })
  await collect(on, (n) => n.type === 'button')[0].props.onClick()
  const url2 = fetchCalls.slice(n1).find((u) => u.includes('/power'))
  assert.ok(url2 && url2.includes('on=0'), '关闭＝on=0')
})

console.log(`\nclient-smoke: ${pass} 项通过${process.exitCode ? '（有失败）' : ''}`)
