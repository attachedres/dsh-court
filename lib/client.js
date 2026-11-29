/* dsh-court · lib/client.js —— 朝堂面板（browser half）v0.2.0
 *
 * 封装契约（照 @weibaohui/context-razor 实测样例，非脚手架那份过时模板）：
 *   window.__ModuleLoader__.load({ id, factory: (require) => module.exports })
 *   module.exports = { name, inject: ['slots'], apply(ctx) }
 *   注册：ctx.slots.register({ name, id, order, label }, ComponentFn)
 *
 * ── v0.9.1：开合状态落盘（刷新不再回到默认） ────────────────────
 * 过去这些开合都只是组件态：刷新一下全回默认（退休的一栏折起、在办的展开、
 * 朝堂图收起、问对格收着），每次都得重新点一遍。现在收进 localStorage 一个键
 * （`dsh-court:ui:v1`，按卷 id 分槽，只留最近 40 卷）：
 *   fold.<卷>                    案卷整卷的折叠
 *   chart.<卷>                   这一卷的朝堂图展开
 *   sel.<卷>                     树上选中的那枚方牌（只恢复牌面选中金框；NodeDetail 恒空态）
 *   open.<卷>:<scope>:talk       某节点那一格「朝堂对话」的开合（**kind 目前只有 talk**；
 *                                doc 原文 / si 二十四司书志行 是 OfficeNode 的组件态，不落盘）
 * 三条规矩：① 只记用户点过的（没记过 = 用默认口径，默认规则会随时间变，不能被老快照钉死）；
 * ② 读写全 try/catch，拿不到存储（隐私模式/非浏览器宿主）就静默退化成「不记」；
 * ③ 弹窗不落盘（临时动作，刷新后自己弹回来是惊扰不是体贴）。
 *
 * ── v0.2.0：二十四司成为活的承办节点（六部下发任务） ──────────────
 * 六部尚书把本部敕令**下发给本部四司**（二十四官吏），四司并行承差，尚书覆核。
 * 面板上「二十四司」不再是静态书志折叠，而是挂在部之下的**四个司节点**（d3）：
 *   司名（如「水部」）+ 长官官称与品级（「水部郎中 · 从五品上」）+ 本司职掌 +
 *   下发到本司的差事 + 本司回报原文 + **本司自己的「朝堂对话」格**（就地展开，不跳转）。
 * 尚书没派到的那几司照样列出（「未派差事」）——二十四司看得见全貌。
 * 关掉 si 时退回 v0.1.x 的静态书志折叠，两种形态都在。
 *
 * ── v0.1.5：底色与对话面板同源 ──────────────────────────────────
 * 面板不再自带 #0d1117 的「另一块黑」：底色一律取 DSH 主题令牌
 * （--dsw-alias-bg-base 等，dark 下 = #151517，与对话面板同一个值），
 * 且 .ct-root 自身 background:transparent —— 直接透出所在面板的底色，
 * 换深浅主题/皮肤都不会两截色。金/红/灰三色仍按本项目口径留着。
 *
 * ── v0.1.4 三件事 ───────────────────────────────────────────────
 * ① **自上而下的树状图**：一场朝议画成一棵树 —— 皇帝（圣旨）为根，三省为第一层，
 *    六部挂在尚书省之下为第二层，御史台单独一条虚线轨道（独立监察线）。
 *    树是纵向的（flex column）：节点自御座往下依次排开；层级靠「轨道 + 折角」
 *    连出来，不靠序号装饰：谁是尊、谁是卑，看一眼缩进就明白。层级 = 信息。
 * ② **各部对话就在节点里折叠展开**：每个官署自带一块「朝堂对话」——默认收起
 *    （只占一行），点「问对」就在**该节点内往下展开**：分支回话、输入框、止，
 *    全在这一格；皇帝那一格管「整场」文书，三省 / 六部 / 御史台各管自己那块。
 *    读分支的 eventSource 实时渲染，绝不调用 uiWorkspace.openSession 把人甩走。
 * ③ **古代朝堂质感**：匾额式页头（金线 + 回纹牙子）、朱印（敕）、
 *    官称用衬线（宋体一系）压阵、事实栏做成简牍式方格、六部以下逐级退让。
 *
 * 设计语言：骨架照 GitHub Primer(Dark)（1px 描边、6px 圆角、药丸标签、
 * Counter、BlankSlate、btn/btn-sm、表格），调色板是本项目四色：
 *   主色 = 黑（画布 #0d1117 / 面板 #161b22）＋ 金（在朝、准奏、主按钮）
 *   副色 = 灰（次要文字、中性状态、描边）＋ 红（封驳、失手、朱印）
 * 状态口径：金=在进行 ｜ 灰白=已办完 ｜ 红=出问题（封驳/失手/中止）
 *
 * **样式全部 scope 在 .ct-root 之下**：选择器一律以 .ct-root 开头，
 * 不会碰到别的插件（含 DSH 自身的）UI。所有色值走 .ct-root 上的自定义属性。
 *
 * 数据：/court/api/state（列表）、/court/api/run（全文）、/court/api/branch（分支文书）、/court/api/dismiss
 * 对话：sessions.fork(当前会话) → retain(child) → prompt(文书＋垂询) → 读 child 的 eventSource 就地回话
 *       （每个 scope 一格，收在它自己的树节点里折叠展开：见 useDialogue / TalkBlock）
 */
window.__ModuleLoader__.load({
  id: 'dsh-court',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    let React = null
    try { React = require('react') } catch { /* 退化到最小 shim */ }
    if (!React || typeof React.createElement !== 'function') {
      React = {
        createElement(type, props) { return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) } },
        useState(init) { const v = [typeof init === 'function' ? init() : init]; return [v[0], (x) => { v[0] = typeof x === 'function' ? x(v[0]) : x }] },
        useEffect() {}, useRef(v = null) { return { current: v } }, useMemo(fn) { return fn() },
      }
    }
    const h = React.createElement

    const API = '/court/api'
    const VERSION = '0.12.0'
    const TITLE = '三省六部朝堂'

    /* 面板持有的 client ctx（apply 时记下），供「朝堂问对」取 sessions。
       刻意不写进 inject：服务缺失时不该让整个面板 apply 失败（拿不到就降级禁用问对）。 */
    let CTX = null

    /* ── 展开/收起状态落盘（v0.9.1）────────────────────────────────────────
       用户口径：面板上的开合得记住——刷新一下全回到默认（退休的一栏折起、在办的展开、
       朝堂图收起）等于每次都要重新点一遍。这里把三处开合收进 localStorage 一个键：
         fold.<runId>              —— 这一卷朝议整体折叠（案卷头一行）
         chart.<runId>             —— 这一卷的朝堂图展开
         sel.<runId>               —— 树上选中的那枚方牌（恢复的是牌面选中金框；树下方那块 NodeDetail 恒空态）
         open.<runId>:<scope>:talk —— 某节点那一格的开合。**kind 只有 talk 一种**：本轮真机审计（v0.9.1）
                                      抓到「注释与 README 都写了 doc/si 三档、实现只落 talk」的口径差，
                                      已按实现改正——doc（原文）/si（二十四司书志行）目前是 OfficeNode 的
                                      组件态，要落盘得先把它们接上（别只改这句注释）。
       三条规矩：
         ① **只记用户点过的**：没记过一律返回 null，用默认口径（退休态折、在办的不折）——
            否则「默认折叠」这种会随时间变的规则会被老快照钉死；
         ② 读写全部 try/catch：无 localStorage（非浏览器宿主、preview 渲染）、隐私模式、
            配额满 —— 一律静默退化成「不记」，绝不因为记不住而把面板弄炸；
         ③ 只留最近 40 卷的开关（老卷没人看，别把配额吃满）。
       弹窗（NodeModal）**不落盘**：那是临时动作，刷新后自己弹回来是惊扰不是体贴。 ── */
    const UI_KEY = 'dsh-court:ui:v1'
    const UI_MAX_RUNS = 40
    const uiMem = { data: null, ok: true }
    function uiStorage() {
      try {
        if (typeof window !== 'undefined' && window && window.localStorage) return window.localStorage
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage
      } catch { /* 拿不到就是拿不到（隐私模式/非浏览器） */ }
      return null
    }
    function uiLoad() {
      if (uiMem.data) return uiMem.data
      let d = null
      const ls = uiStorage()
      if (!ls) uiMem.ok = false
      else { try { const raw = ls.getItem(UI_KEY); if (raw) d = JSON.parse(raw) } catch { uiMem.ok = false } }
      if (!d || typeof d !== 'object') d = {}
      for (const slot of ['fold', 'chart', 'sel', 'open']) if (!d[slot] || typeof d[slot] !== 'object') d[slot] = {}
      if (!Array.isArray(d.order)) d.order = []
      uiMem.data = d
      return d
    }
    function uiSave() {
      if (!uiMem.ok || !uiMem.data) return
      const ls = uiStorage()
      if (!ls) { uiMem.ok = false; return }
      try { ls.setItem(UI_KEY, JSON.stringify(uiMem.data)) } catch { uiMem.ok = false }
    }
    /** 取一处开关：没记过 → null（调用方用默认口径）。 */
    function uiGet(slot, key) {
      if (!key) return null
      const box = uiLoad()[slot]
      return box && Object.prototype.hasOwnProperty.call(box, key) ? box[key] : null
    }
    /** 记一处开关（val=null 即抹掉这条记录）；runId 用于「最近 40 卷」的淘汰。 */
    function uiSet(slot, key, val, runId) {
      if (!key) return
      const d = uiLoad()
      if (!d[slot]) d[slot] = {}
      if (val === null || val === undefined) delete d[slot][key]
      else d[slot][key] = val
      const id = runId || (slot === 'open' ? String(key).split(':')[0] : key)
      if (id) {
        const i = d.order.indexOf(id)
        if (i >= 0) d.order.splice(i, 1)
        d.order.push(id)
        while (d.order.length > UI_MAX_RUNS) {
          const old = d.order.shift()
          delete d.fold[old]; delete d.chart[old]; delete d.sel[old]
          for (const k of Object.keys(d.open)) if (k.indexOf(old + ':') === 0) delete d.open[k]
        }
      }
      uiSave()
    }
    /** 列出某个前缀下记过的键值（恢复「展开过的那几格」用）。 */
    function uiEntries(slot, prefix) {
      const box = uiLoad()[slot] || {}
      const out = []
      for (const k of Object.keys(box)) if (!prefix || k.indexOf(prefix) === 0) out.push([k, box[k]])
      return out
    }
    /** 清掉进程内缓存，下一次 uiLoad 重新读存储（单测用：模拟「换了个浏览器 / 清了缓存 / 沙箱里刚装好假 localStorage」）。 */
    function uiReset() { uiMem.data = null; uiMem.ok = true }

    /* ── 样式：Primer(Dark) 骨架 + 黑金灰红四色 + 树状轨道 ─────────────
       全部规则以 .ct-root 开头（含状态类），对别的插件零影响。 ── */
    const STYLE = `
.ct-root{
  /* 底色**与所在对话面板同源**：一律先取 DSH 主题令牌（body[data-ds-dark-theme] 上的 --dsw-alias-*），
     取不到才退回深色值。面板自身不画底（见下面 background:transparent）——直接透出对话面板的底色，
     这样换深/浅色主题、换皮肤都不会跟对话面板「两截色」（dark 下面板底 = --dsw-alias-bg-base = #151517）。 */
  --c-canvas:var(--dsw-alias-bg-base,#151517);
  --c-inset:#0e0e10;
  --c-inset:color-mix(in srgb,var(--c-canvas) 55%,#000);
  --c-surface:var(--dsw-alias-bg-layer-1,#232324);
  --c-surface2:var(--dsw-alias-bg-layer-2,#2c2c2e);
  --c-surface3:#3a3a3c;
  --c-surface3:color-mix(in srgb,var(--c-surface2) 76%,#fff);
  --c-border:var(--dsw-alias-border-l2,#ffffff1f);--c-border-muted:var(--dsw-alias-border-l1,#ffffff0f);
  --c-rail:#5a5a5e;--c-rail:color-mix(in srgb,var(--c-fg-muted,#a2a4a6) 45%,transparent);
  /* 金 · 红是这块面板的「重音」。v0.8.0 按用户口径再提一档：
     ① 金更亮更饱和、描边更实——在朝的衙署、干线连线、匾额、方牌一眼先看见；
     ② 红不再只在「报错」时出现，而是拉成一条**朱批线**贯穿全场：
        御史台按劾、门下封驳、内侍监告匮、停滞升级、退朝散场、失手中止——统统见红。
     制度上也对得上：朱笔是御批与弹劾的颜色，不是「出错了」的颜色。 */
  --c-rail-gold:rgba(248,207,77,.74);
  --c-fg:var(--dsw-alias-label-primary,#f5f5f5);
  --c-fg-muted:var(--dsw-alias-label-secondary,#a2a4a6);
  --c-fg-subtle:#75757a;--c-fg-subtle:color-mix(in srgb,var(--c-fg-muted) 72%,transparent);
  --c-gold:#f8cf4d;--c-gold-strong:#ffe295;--c-gold-dim:#cfa42a;--c-gold-bg:rgba(248,207,77,.2);--c-gold-line:rgba(248,207,77,.62);
  --c-gold-band:rgba(248,207,77,.92);
  --c-red:#ff5a4f;--c-red:var(--dsw-alias-state-error-primary,#ff5a4f);
  --c-red-strong:#ff8b80;--c-red-bg:rgba(255,90,79,.2);--c-red-line:rgba(255,90,79,.62);--c-red-band:rgba(255,90,79,.9);
  --c-seal:#ff6a4a;--c-seal-bg:rgba(198,44,30,.36);--c-seal-line:rgba(255,110,74,.85);--c-gray-bg:rgba(139,148,158,.16);
  --c-glow:0 0 0 1px rgba(248,207,77,.38),0 0 22px -6px rgba(248,207,77,.8);
  --c-glow-red:0 0 0 1px rgba(255,90,79,.34),0 0 18px -6px rgba(255,90,79,.66);
  --c-serif:"Noto Serif SC","Source Han Serif SC","Songti SC",SimSun,"Times New Roman",serif;
  --c-mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
  --c-sans:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans","Microsoft YaHei",Helvetica,Arial,sans-serif;
  /* 不画自己的底：透出对话面板的底色，做到「同一块料」 */
  background:transparent;color:var(--c-fg);font:13px/1.5 var(--c-sans);
  padding:16px 18px 44px;overflow:auto;height:100%;box-sizing:border-box;
}
.ct-root *{box-sizing:border-box}
.ct-root .ct-mono{font-family:var(--c-mono)}
.ct-root .ct-muted{color:var(--c-fg-muted)}
.ct-root .ct-subtle{color:var(--c-fg-subtle)}
.ct-root .ct-spacer{margin-left:auto}

/* 朱印：全panel 唯一的"重音"，只给敕旨与门下裁定用 */
.ct-root .ct-seal{display:inline-flex;align-items:center;justify-content:center;width:21px;height:21px;flex:0 0 auto;
  font:600 12px/1 var(--c-serif);color:var(--c-seal);border:1px solid var(--c-seal-line);border-radius:2px;background:var(--c-seal-bg)}
.ct-root .ct-seal.is-lg{width:26px;height:26px;font-size:15px;transform:rotate(-3deg)}

/* 匾额式页头：金线加粗 + 金题字（这块面板的「招牌」，v0.8.0 起金压得更实） */
.ct-root .ct-hall{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px 9px 12px;margin-bottom:20px;
  border:1px solid var(--c-gold-line);border-top:2px solid var(--c-gold-band);border-radius:3px;
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 13%,var(--c-canvas)),var(--c-canvas))}
.ct-root .ct-hall::after{content:"";flex:1 0 100%;height:2px;margin-top:2px;
  background:repeating-linear-gradient(90deg,var(--c-gold-band) 0 7px,transparent 7px 13px)}
.ct-root .ct-hall-title{margin:0;font:600 16px/1.35 var(--c-serif);letter-spacing:.06em;color:var(--c-gold-strong)}
.ct-root .ct-counter{display:inline-block;min-width:20px;padding:0 6px;font-size:12px;font-weight:500;line-height:18px;text-align:center;border-radius:2em;background:rgba(110,118,129,.4);color:var(--c-fg)}
.ct-root .ct-counter.gold{background:var(--c-gold-bg);color:var(--c-gold);box-shadow:inset 0 0 0 1px rgba(245,197,66,.4)}

/* 按钮（Primer btn / btn-sm / btn-primary / btn-danger） */
.ct-root .ct-btn{position:relative;display:inline-flex;align-items:center;gap:5px;padding:3px 12px;font-size:12px;font-weight:500;line-height:20px;
  color:var(--c-fg);background:var(--c-surface2);border:1px solid var(--c-border);border-radius:6px;cursor:pointer;white-space:nowrap;
  transition:background .12s ease,border-color .12s ease,color .12s ease}
.ct-root .ct-btn:hover{background:var(--c-surface3);border-color:var(--c-fg-muted)}
.ct-root .ct-btn:disabled{opacity:.45;cursor:not-allowed}
.ct-root .ct-btn:focus-visible{outline:2px solid var(--c-gold-dim);outline-offset:1px}
.ct-root .ct-btn-primary{color:#151517;background:var(--c-gold);border-color:rgba(240,246,252,.12);font-weight:600}
.ct-root .ct-btn-primary:hover{background:var(--c-gold-strong);border-color:var(--c-gold-strong)}
.ct-root .ct-btn-danger{color:var(--c-red)}
.ct-root .ct-btn-danger:hover{background:var(--c-red);border-color:var(--c-red);color:#fff}
.ct-root .ct-btn-ghost{background:transparent;border-color:transparent;color:var(--c-fg-muted);padding:2px 6px}
.ct-root .ct-btn-ghost:hover{background:var(--c-surface2);color:var(--c-gold);border-color:var(--c-border)}

/* 总开关（v0.11.0）：朝堂默认关闭——面板上唯一的「开启」入口。
   关闭＝灰虚线（这不是报错，是「没开」），开启＝金实线；不借用朱批红，红留给按劾与封驳。 */
.ct-root .ct-power{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:-10px 0 18px;padding:8px 12px;
  border:1px dashed var(--c-border);border-radius:3px;background:color-mix(in srgb,var(--c-surface) 40%,transparent)}
.ct-root .ct-power.is-on{border-style:solid;border-color:var(--c-gold-line);
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 9%,transparent),transparent)}
.ct-root .ct-power-k{font:600 12px/1.4 var(--c-serif);letter-spacing:.08em;color:var(--c-fg-muted)}
.ct-root .ct-power.is-on .ct-power-k{color:var(--c-gold-strong)}
.ct-root .ct-power-v{padding:0 7px;font-size:12px;font-weight:600;line-height:18px;border-radius:2em;
  background:var(--c-gray-bg);color:var(--c-fg-muted)}
.ct-root .ct-power.is-on .ct-power-v{background:var(--c-gold-bg);color:var(--c-gold)}
.ct-root .ct-power-note{font-size:11px;font-weight:600;color:var(--c-gold)}

/* 药丸标签（Primer Label）+ 状态点；状态色只在本 panel 内生效。
   加一枚实心圆点是为了「一眼看到全貌」：满屏方牌时，颜色点比读字快。 */
.ct-root .ct-label{display:inline-flex;align-items:center;gap:5px;padding:0 7px;font-size:11px;font-weight:600;line-height:18px;border-radius:2em;white-space:nowrap;
  color:var(--lc,var(--c-fg-muted));background:var(--lb,var(--c-gray-bg));border:1px solid var(--lbd,rgba(139,148,158,.4))}
.ct-root .ct-label::before{content:"";width:6px;height:6px;flex:0 0 auto;border-radius:50%;background:var(--lc,var(--c-fg-muted));
  box-shadow:0 0 0 2px color-mix(in srgb,var(--lc,#8b949e) 26%,transparent)}
.ct-root .st-running{--lc:var(--c-gold);--lb:var(--c-gold-bg);--lbd:rgba(245,197,66,.55)}
.ct-root .st-done{--lc:var(--c-fg-muted);--lb:color-mix(in srgb,var(--c-fg-muted) 14%,transparent);--lbd:color-mix(in srgb,var(--c-fg-muted) 35%,transparent)}
.ct-root .st-warn{--lc:var(--c-gold);--lb:var(--c-gold-bg);--lbd:rgba(245,197,66,.55)}
.ct-root .st-error,.ct-root .st-rejected,.ct-root .st-failed{--lc:var(--c-red);--lb:var(--c-red-bg);--lbd:rgba(255,107,100,.55)}
.ct-root .st-idle,.ct-root .st-dismissed{--lc:var(--c-fg-subtle);--lb:rgba(110,118,129,.14);--lbd:rgba(110,118,129,.35)}

/* 一场朝议 = 一卷案牍（御案上的卷宗：金脊压边；在办的那一场整卷发光） */
.ct-root .ct-case{border:1px solid var(--c-border);border-top:2px solid var(--c-border);border-radius:6px;background:var(--c-canvas);margin-bottom:16px;overflow:hidden}
.ct-root .ct-case.is-live{border-color:var(--c-gold-line);border-top-color:var(--c-gold-band);box-shadow:var(--c-glow)}
/* 置顶那一卷（v0.9.3，用户口径「新对话的树固定在最上方」）：卷脊压成实金，案子头吸顶
   ——滚这一卷的长正文时，仍看得见这是当朝哪一场；树就摆在正文最前面。 */
.ct-root .ct-case.is-pinned{border-color:var(--c-gold-line);border-top-color:var(--c-gold-band)}
.ct-root .ct-case.is-pinned .ct-case-hd{position:sticky;top:0;z-index:6;background:var(--c-canvas)}
.ct-root .ct-pin-note{font:600 11px/18px var(--c-serif);color:var(--c-gold-strong);
  border-bottom:1px dashed var(--c-gold-line);padding:0 0 6px;margin-bottom:8px}
.ct-root .ct-case-hd{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:9px 13px;
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 12%,var(--c-surface)),var(--c-surface));
  border-bottom:1px solid var(--c-gold-line)}
.ct-root .ct-case-bd{padding:12px 13px 14px}
/* 退朝的朝议整体折叠（v0.8.0）：一卷只剩案卷头那一行，点「展开」才是整卷 */
.ct-root .ct-case.is-folded{border-top-color:var(--c-border-muted)}
.ct-root .ct-case.is-folded .ct-case-bd{display:none}
.ct-root .ct-case.is-folded .ct-case-hd{border-bottom:none;
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-fg-muted) 7%,var(--c-surface)),var(--c-surface))}
.ct-root .ct-case.is-folded .ct-case-id{color:var(--c-fg-muted)}
.ct-root .ct-case-sum{font-size:11.5px;color:var(--c-fg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  max-width:min(620px,58vw);padding:0 8px;border-left:1px solid var(--c-border-muted)}
.ct-root .ct-case-sum b{color:var(--c-gold)}
.ct-root .ct-fold-btn{color:var(--c-gold);border-color:var(--c-gold-line)}
.ct-root .ct-fold-btn:hover{background:var(--c-gold-bg);color:var(--c-gold-strong)}
.ct-root .ct-case-id{font:12px var(--c-mono);color:var(--c-gold)}
.ct-root .ct-case-phase{font-size:12px;color:var(--c-fg-muted)}

/* 简牍式事实栏（不用「A · B · C」那种串烧，逐格立着看） */
.ct-root .ct-facts{display:flex;flex-wrap:wrap;margin:0 0 13px;border:1px solid var(--c-border-muted);border-radius:4px;overflow:hidden;background:var(--c-surface)}
.ct-root .ct-fact{display:flex;flex-direction:column;gap:1px;padding:5px 12px;border-right:1px solid var(--c-border-muted);min-width:66px}
.ct-root .ct-fact:last-child{border-right:none}
.ct-root .ct-fact b{font-size:13px;font-weight:600;color:var(--c-fg)}
.ct-root .ct-fact i{font-style:normal;font-size:11px;color:var(--c-fg-subtle)}

/* ── 一览（v0.6.0）：不占纵向空间的「一眼看到全貌」条 —— 阶段流 + 六部状态点阵 + 内侍监计度 ── */
.ct-root .ct-overview{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:0 0 12px;padding:8px 11px;
  border:1px solid var(--c-gold-line);border-radius:4px;
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 9%,transparent),transparent 72%),var(--c-surface)}
.ct-root .ct-flow{display:flex;flex-wrap:wrap;align-items:center;gap:3px;min-width:0;flex:1 1 330px}
.ct-root .ct-flow-i{display:inline-flex;align-items:center;gap:4px;font:11px/18px var(--c-serif);letter-spacing:.04em;color:var(--c-fg-subtle);
  padding:0 7px;border:1px solid transparent;border-radius:2em;white-space:nowrap}
.ct-root .ct-flow-i::after{content:"›";color:var(--c-rail);margin-left:2px}
.ct-root .ct-flow-i:last-child::after{content:"";margin:0}
.ct-root .ct-flow-i.is-past{color:var(--c-fg-muted);border-color:var(--c-border-muted)}
.ct-root .ct-flow-i.is-cur{color:#151517;background:var(--c-gold);border-color:var(--c-gold);font-weight:700;box-shadow:var(--c-glow)}
.ct-root .ct-flow-i.is-blocked{color:var(--c-red);background:var(--c-red-bg);border-color:var(--c-red-line);font-weight:600}
.ct-root .ct-dots{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
.ct-root .ct-dot{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--c-fg-muted);
  border:1px solid var(--c-border-muted);border-radius:2px;padding:0 5px;line-height:17px;background:var(--c-inset)}
.ct-root .ct-dot::before{content:"";width:7px;height:7px;border-radius:2px;background:var(--dc,var(--c-fg-subtle))}
/* 点阵取的是 stCls() 产出的状态类（st-*）；is-* 作旧别名一并留着（v0.6.0 修：
   早先只写了 .is-running/.is-done，而代码发的是 .st-running ⇒ 点在办的部永远不亮金）。 */
.ct-root .ct-dot.st-running,.ct-root .ct-dot.is-running{--dc:var(--c-gold);border-color:var(--c-gold-line);color:var(--c-gold)}
.ct-root .ct-dot.st-done,.ct-root .ct-dot.is-done{--dc:#8b949e}
.ct-root .ct-dot.st-warn,.ct-root .ct-dot.is-warn{--dc:var(--c-gold);border-color:var(--c-gold-line);color:var(--c-gold)}
.ct-root .ct-dot.st-error,.ct-root .ct-dot.is-error,
.ct-root .ct-dot.st-failed,.ct-root .ct-dot.is-failed,
.ct-root .ct-dot.st-rejected,.ct-root .ct-dot.is-rejected,
.ct-root .ct-dot.st-stopped,.ct-root .ct-dot.st-dismissed{--dc:var(--c-red);border-color:var(--c-red-line);color:var(--c-red)}
.ct-root .ct-meter{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--c-fg-muted);min-width:0}
.ct-root .ct-meter-bar{position:relative;display:block;width:92px;height:6px;border-radius:3px;background:var(--c-inset);border:1px solid var(--c-border-muted);overflow:hidden}
.ct-root .ct-meter-bar i{position:absolute;top:0;bottom:0;left:0;background:linear-gradient(90deg,var(--c-gold-dim),var(--c-gold));border-radius:3px}
.ct-root .ct-meter.is-over .ct-meter-bar i{background:linear-gradient(90deg,#b33a34,var(--c-red))}
.ct-root .ct-meter.is-over{color:var(--c-red)}
.ct-root .ct-meter b{color:var(--c-gold);font-weight:600}
.ct-root .ct-meter.is-over b{color:var(--c-red)}
/* ── 朱批线（v0.8.0）：红不是「出错了」，是**朱笔** ──────────────────
   御史台按劾、门下封驳、内侍监告匮、停滞升级、退朝散场、失手中止 —— 统统见红。
   制度上也对得上：朱笔是御批与弹劾的颜色。用户口径「红色元素过少」，此处成线不成就点。 */
.ct-root .ct-redline{border:1px solid var(--c-red-line);border-left:3px solid var(--c-red-band);border-radius:4px;
  background:linear-gradient(90deg,var(--c-red-bg),transparent 68%),var(--c-surface);padding:8px 11px;margin:0 0 12px;font-size:12px;color:var(--c-fg)}
.ct-root .ct-redline b{color:var(--c-red-strong);font-family:var(--c-serif);letter-spacing:.04em}
.ct-root .ct-redline .ct-redline-tag{display:inline-flex;align-items:center;gap:5px;font:600 11px/18px var(--c-serif);color:var(--c-red-strong);
  border:1px solid var(--c-red-line);background:var(--c-red-bg);border-radius:2px;padding:0 6px;margin-right:7px;white-space:nowrap}
.ct-root .ct-flash-alert{border-color:var(--c-red-line);background:var(--c-red-bg);color:var(--c-red-strong)}
.ct-root .ct-label.st-stalled,.ct-root .ct-label.st-over{--lc:var(--c-red);--lb:var(--c-red-bg);--lbd:var(--c-red-line)}
.ct-root .ct-box.is-side{border-color:var(--c-red-line);border-left-color:var(--c-red-band);
  background:linear-gradient(180deg,rgba(255,90,79,.10),transparent 62%),var(--c-surface)}
.ct-root .ct-box.is-side .ct-box-office{color:var(--c-red-strong)}
.ct-root .ct-case.is-disbanded{border-top-color:var(--c-red-band)}
.ct-root .ct-verdict.is-reject{border-left:3px solid var(--c-red-band);background:linear-gradient(90deg,var(--c-red-bg),transparent 70%);padding:7px 11px;border-radius:3px}
.ct-root .ct-hall .ct-counter.red{background:var(--c-red-bg);color:var(--c-red-strong);box-shadow:inset 0 0 0 1px var(--c-red-line)}
/* 在朝的长线 agent：金徽；已退班：灰徽（谁还在场，一眼看得见） */
.ct-root .ct-crew{font:10px/16px var(--c-serif);color:var(--c-gold);border:1px solid var(--c-gold-line);background:var(--c-gold-bg);
  border-radius:2em;padding:0 6px;white-space:nowrap}
.ct-root .ct-crew.is-off{color:var(--c-fg-subtle);border-color:var(--c-border);background:transparent}
.ct-root .ct-crew.is-live::before{content:"";display:inline-block;width:5px;height:5px;border-radius:50%;background:var(--c-gold);margin-right:4px;vertical-align:middle}
.ct-root .ct-case.is-disbanded .ct-crew.is-live{color:var(--c-fg-subtle);border-color:var(--c-border);background:transparent}
.ct-root .ct-case.is-disbanded .ct-crew.is-live::before{background:var(--c-fg-subtle)}
/* ── 内侍监计度（v0.9.0）：额度可调 + 各部 token 红线 + 上奏 ──────────────
   用户口径：内侍监 token 用量可调、各部设 token 红线、可用额度跌破红线即上奏皇帝与内侍监。
   红线是**朱批线**的第三种用法：线在，事未停（分额用尽才停该部）。 */
.ct-root .ct-budget-ctl{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:9px 0 3px}
.ct-root .ct-input-num{width:92px;padding:3px 6px;font:12px/18px var(--c-mono);text-align:right;
  color:var(--c-fg);background:var(--c-inset);border:1px solid var(--c-border-muted);border-radius:3px}
.ct-root .ct-input-num:focus{outline:none;border-color:var(--c-gold-line)}
.ct-root .ct-ledger-hd{font:600 11px/18px var(--c-serif);color:var(--c-gold-dim);letter-spacing:.04em;margin:11px 0 5px}
.ct-root .ct-ledger-tb{border:1px solid var(--c-border-muted);border-radius:4px;overflow:hidden}
.ct-root .ct-ledger-row{display:grid;grid-template-columns:52px 1fr 1fr 1fr 1fr 78px 44px;align-items:center;gap:6px;
  padding:5px 8px;font-size:12px;border-top:1px solid var(--c-border-muted)}
.ct-root .ct-ledger-row:first-child{border-top:none}
.ct-root .ct-ledger-row.is-head{background:var(--c-gray-bg);color:var(--c-fg-muted);font:600 11px/18px var(--c-serif)}
.ct-root .ct-ledger-row.is-breach{background:linear-gradient(90deg,var(--c-red-bg),transparent 72%)}
.ct-root .ct-ledger-row.is-breach .ct-ledger-dept{color:var(--c-red-strong)}
.ct-root .ct-ledger-dept{font-family:var(--c-serif);color:var(--c-fg)}
.ct-root .ct-alert-line{display:flex;gap:7px;align-items:flex-start;font-size:12px;line-height:1.55;color:var(--c-red-strong);
  border-left:3px solid var(--c-red-band);background:linear-gradient(90deg,var(--c-red-bg),transparent 76%);
  padding:5px 9px;border-radius:3px;margin-top:5px}
.ct-root .ct-alert-tag{flex:none;font:600 11px/18px var(--c-serif);border:1px solid var(--c-red-line);background:var(--c-red-bg);
  border-radius:2px;padding:0 5px;color:var(--c-red-strong)}
.ct-root .ct-alert-line.is-quota{border-left-color:var(--c-gold-band);color:var(--c-gold-strong);
  background:linear-gradient(90deg,var(--c-gold-bg),transparent 76%)}
.ct-root .ct-meter.is-warn{color:var(--c-gold-strong)}
.ct-root .ct-meter .ct-meter-alert{font:600 11px/18px var(--c-serif);color:var(--c-red-strong);border:1px solid var(--c-red-line);
  background:var(--c-red-bg);border-radius:2em;padding:0 6px}

/* ── 节点弹窗（v0.8.0）：点树上任一节点 → 就地弹窗（文书 / 差事 / 问对三档） ──
   弹窗是「就地」的另一半：不跳转、不新开页，但把这一节点的材料一次给全。
   遮罩 + 定宽面板，窄窗自动满宽；ESC 或点遮罩关闭。 */
.ct-root .ct-mask{position:fixed;inset:0;z-index:60;display:flex;align-items:flex-start;justify-content:center;
  padding:40px 16px;background:rgba(0,0,0,.55);backdrop-filter:blur(2px)}
.ct-root .ct-modal{display:flex;flex-direction:column;width:min(920px,100%);max-height:calc(100vh - 88px);
  border:1px solid var(--c-gold-line);border-top:3px solid var(--c-gold-band);border-radius:5px;
  background:var(--c-canvas);box-shadow:0 18px 60px -20px rgba(0,0,0,.85),var(--c-glow)}
.ct-root .ct-modal-hd{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:10px 13px;
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 12%,var(--c-surface)),var(--c-surface));
  border-bottom:1px solid var(--c-gold-line)}
.ct-root .ct-modal-name{font:600 15px/1.4 var(--c-serif);letter-spacing:.05em}
.ct-root .ct-modal-tabs{display:flex;gap:4px;padding:7px 11px 0;border-bottom:1px solid var(--c-border-muted)}
.ct-root .ct-tab{font:500 12px/20px var(--c-sans);color:var(--c-fg-muted);background:transparent;border:1px solid transparent;
  border-bottom:2px solid transparent;border-radius:3px 3px 0 0;padding:2px 11px;cursor:pointer}
.ct-root .ct-tab:hover{color:var(--c-gold)}
.ct-root .ct-tab.is-on{color:var(--c-gold-strong);border-color:var(--c-border);border-bottom-color:var(--c-gold-band);background:var(--c-surface)}
.ct-root .ct-modal-bd{padding:11px 13px 13px;overflow:auto}
.ct-root .ct-modal-ft{display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:9px 13px;border-top:1px solid var(--c-border-muted);background:var(--c-surface)}
.ct-root .ct-modal .ct-pre{max-height:none}
.ct-root .ct-modal .ct-talk{margin-top:0}
.ct-root .ct-kv{display:flex;flex-wrap:wrap;gap:6px 14px;margin:0 0 10px;font-size:12px;color:var(--c-fg-muted)}
.ct-root .ct-kv b{color:var(--c-fg);font-weight:600}
.ct-root .ct-kv .ct-kv-gold b{color:var(--c-gold)}
.ct-root .ct-kv .ct-kv-red b{color:var(--c-red-strong)}
.ct-root .ct-crewbox{border:1px solid var(--c-gold-line);border-radius:4px;background:var(--c-surface);padding:8px 11px;margin-bottom:10px}
.ct-root .ct-crewbox.is-off{border-color:var(--c-red-line);border-left:3px solid var(--c-red-band)}
.ct-root .ct-crewbox-hd{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--c-fg-muted)}
.ct-root .ct-crewbox-hd b{color:var(--c-gold);font-family:var(--c-serif)}
@media (max-width:560px){.ct-root .ct-mask{padding:12px 6px}.ct-root .ct-modal{max-height:calc(100vh - 24px)}}

/* 重开并账（v0.6.0）：同一道旨意的累计（含前几场），金底细字，不抢本场数字 */
.ct-root .ct-meter-lin{color:var(--c-gold-dim);border:1px solid var(--c-gold-line);border-radius:2em;padding:0 6px;
  font-size:10px;line-height:16px;background:var(--c-gold-bg);white-space:nowrap}
/* 散场（退朝即散场）：这一场收成一栏——官已退班、连线转灰，文书与奏折仍在 */
.ct-root .ct-disband{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:8px 11px;border:1px solid var(--c-border);
  border-left:3px solid var(--c-gold-dim);border-radius:4px;background:var(--c-surface);font-size:12px;color:var(--c-fg-muted)}
.ct-root .ct-disband b{color:var(--c-fg);font-family:var(--c-serif);letter-spacing:.04em}
.ct-root .ct-case.is-disbanded .ct-box{filter:saturate(.72);opacity:.92}
.ct-root .ct-case.is-disbanded .ct-box.st-running{border-color:var(--c-border);border-left-color:var(--c-border);background:var(--c-surface);box-shadow:none}
.ct-root .ct-case.is-disbanded .ct-chart{opacity:.9}

/* ── 树：层级靠轨道与折角表达（尊卑一目了然） ── */
.ct-root .ct-tree{display:flex;flex-direction:column}
.ct-root .ct-node{position:relative}
.ct-root .ct-node.d0{margin-bottom:14px}
.ct-root .ct-node.d1{padding-left:14px}
.ct-root .ct-node.d2{padding-left:34px}
/* d3（二十四司）是**嵌在部节点之内**的，不是树容器的平级兄弟：
   故这里的缩进要减去父级 d2 已让出的 34px —— 绝对列位仍是 14/34/54、轨道仍在 0/20/40，
   视觉节奏与上面两层一致（司挂在部之下，再退一格）。 */
.ct-root .ct-node.d3{padding-left:20px}
.ct-root .ct-node.d1,.ct-root .ct-node.d2,.ct-root .ct-node.d3{margin-bottom:8px}
.ct-root .ct-rail{position:absolute;top:-14px;bottom:0;width:14px;border-left:1px solid var(--c-rail);pointer-events:none}
.ct-root .ct-node.d1>.ct-rail{left:0}
.ct-root .ct-node.d2>.ct-rail{left:20px}
.ct-root .ct-node.d3>.ct-rail{left:6px}
.ct-root .ct-rail::after{content:"";position:absolute;left:0;top:30px;width:14px;height:1px;background:var(--c-rail)}
.ct-root .ct-node.is-last>.ct-rail{height:30px;bottom:auto}
.ct-root .ct-node.is-gold>.ct-rail{border-left-color:var(--c-rail-gold)}
.ct-root .ct-node.is-gold>.ct-rail::after{background:var(--c-rail-gold)}
.ct-root .ct-node.is-dashed>.ct-rail{border-left-style:dashed;border-left-color:var(--c-gold-dim)}
.ct-root .ct-node.is-dashed>.ct-rail::after{background:var(--c-gold-dim)}
/* 序：三省的「一 拟 / 二 审 / 三 行」是真正的先后次序，所以标出来；其余地方不编号 */
.ct-root .ct-step{font:11px/1.65 var(--c-serif);color:var(--c-fg-subtle);letter-spacing:.12em;white-space:nowrap}

/* 御座（圣旨）：全panel 最重的一块，金线 + 左侧金band，其余官署都比它轻 */
.ct-root .ct-plaque{display:flex;align-items:flex-start;gap:11px;padding:11px 14px;border:1px solid var(--c-gold-line);border-left:3px solid var(--c-gold);border-radius:3px;
  background:linear-gradient(180deg,rgba(245,197,66,.09),rgba(245,197,66,0) 72%),var(--c-surface)}
.ct-root .ct-plaque-kicker{font:11px var(--c-serif);color:var(--c-gold);letter-spacing:.24em}
.ct-root .ct-plaque-text{margin-top:4px;font:14.5px/1.7 var(--c-serif);color:var(--c-fg);word-break:break-word}
.ct-root .ct-plaque-meta{margin-top:4px;font-size:11px;color:var(--c-fg-subtle)}

/* 官署（树节点本体）：整圈边框 + 左侧 3px 状态条 */
.ct-root .ct-office{border:1px solid var(--c-border);border-left:3px solid var(--c-border);border-radius:4px;background:var(--c-surface);
  padding:8px 11px;display:flex;flex-direction:column;gap:6px}
.ct-root .ct-office.st-running{border-color:rgba(245,197,66,.32);border-left-color:rgba(245,197,66,.72);
  background:linear-gradient(180deg,rgba(245,197,66,.05),rgba(245,197,66,0) 60%),var(--c-surface)}
.ct-root .ct-office.st-done{border-left-color:rgba(173,186,199,.5)}
.ct-root .ct-office.st-warn{border-left-color:rgba(245,197,66,.5)}
.ct-root .ct-office.st-error,.ct-root .ct-office.st-failed,.ct-root .ct-office.st-rejected{border-color:rgba(255,107,100,.28);border-left-color:rgba(255,107,100,.68)}
.ct-root .ct-office-hd{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ct-root .ct-rank{font:500 11px/1.65 var(--c-serif);color:var(--c-gold);border:1px solid var(--c-gold-line);border-radius:2px;padding:0 6px;white-space:nowrap}
.ct-root .ct-rank u{text-decoration:none;color:var(--c-fg-subtle);font-size:10px;margin-left:5px}
.ct-root .ct-office-name{font:600 14.5px/1.4 var(--c-serif);letter-spacing:.05em}
/* 尊卑的分量差：省一级坐实，部一级退让（字号与底色各让半格） */
.ct-root .ct-node.d2 .ct-office{background:var(--c-canvas)}
.ct-root .ct-node.d2 .ct-office-name{font-size:13px;font-weight:500;color:var(--c-fg)}
.ct-root .ct-office-power{font-size:11px;color:var(--c-fg-muted);border-left:1px solid var(--c-border);padding-left:8px;white-space:nowrap}
.ct-root .ct-office-power em{font-style:normal;color:var(--c-gold-dim);font-weight:600}
.ct-root .ct-office-brief{font-size:12px;color:var(--c-fg-muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.ct-root .ct-office-ft{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ct-root .ct-metric{font-size:11px;color:var(--c-fg-subtle)}
.ct-root .ct-loading{color:var(--c-gold);font-size:11px}
.ct-root .ct-pulse{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--c-gold);animation:ct-pulse 1.3s ease-in-out infinite;vertical-align:middle}
@keyframes ct-pulse{0%,100%{opacity:1}50%{opacity:.35}}

/* 门下裁定那条（朱印 + 一句话） */
.ct-root .ct-verdict{display:flex;gap:9px;align-items:flex-start;margin:0 0 12px;font-size:12px;color:var(--c-fg-muted)}
.ct-root .ct-verdict b{color:var(--c-fg);font-weight:600}

/* 原文块 */
.ct-root .ct-pre{white-space:pre-wrap;word-break:break-word;font:12px/1.6 var(--c-mono);background:var(--c-inset);color:var(--c-fg);
  border:1px solid var(--c-border);border-radius:4px;padding:9px 11px;margin:6px 0 0;max-height:360px;overflow:auto}
.ct-root .ct-pre.ct-pre-gold{border-left:3px solid var(--c-gold-dim)}

/* 节标题（列表页用） */
.ct-root .ct-sec{margin:14px 0 8px;font:600 12px/1.5 var(--c-serif);letter-spacing:.08em;color:var(--c-fg-muted);display:flex;align-items:center;gap:8px}
.ct-root .ct-sec::after{content:"";flex:1;height:1px;background:var(--c-border-muted)}

/* 折叠 */
.ct-root .ct-fold{margin-top:0;border:1px solid var(--c-border-muted);border-radius:4px;background:var(--c-surface);padding:7px 11px}
.ct-root .ct-fold>summary{cursor:pointer;font-size:12px;color:var(--c-fg-muted);outline:none;list-style:none}
.ct-root .ct-fold>summary::-webkit-details-marker{display:none}
.ct-root .ct-fold>summary::before{content:"▸ ";color:var(--c-gold)}
.ct-root .ct-fold[open]>summary::before{content:"▾ "}
.ct-root .ct-fold>summary:hover{color:var(--c-gold)}

/* 表格（Primer 表格） */
.ct-root .ct-table{width:100%;border-collapse:collapse;font-size:12px;margin:8px 0 2px;border:1px solid var(--c-border);border-radius:6px;overflow:hidden}
.ct-root .ct-table th,.ct-root .ct-table td{padding:5px 9px;text-align:left;vertical-align:top;border-bottom:1px solid var(--c-border-muted)}
.ct-root .ct-table th{background:var(--c-surface);font-weight:600;color:var(--c-fg-muted);white-space:nowrap}
.ct-root .ct-table tr:last-child td{border-bottom:none}

/* 空态（Primer BlankSlate） */
.ct-root .ct-blankslate{border:1px solid var(--c-border);border-radius:6px;background:var(--c-surface);padding:28px 20px;text-align:center;color:var(--c-fg-muted)}
.ct-root .ct-blankslate h3{margin:0 0 6px;font:600 15px/1.4 var(--c-serif);color:var(--c-fg)}
.ct-root .ct-blankslate code{font-family:var(--c-mono);background:var(--c-surface2);border:1px solid var(--c-border);border-radius:6px;padding:1px 6px;color:var(--c-gold);font-size:12px}

/* 提示条（Primer flash） */
.ct-root .ct-flash{border:1px solid var(--c-border);border-radius:6px;padding:8px 12px;font-size:12px;margin-bottom:12px}
.ct-root .ct-flash-error{border-color:rgba(255,107,100,.5);background:var(--c-red-bg);color:var(--c-red)}
.ct-root .ct-flash-warn{border-color:rgba(245,197,66,.5);background:var(--c-gold-bg);color:var(--c-gold)}
.ct-root .ct-flash-ok{border-color:rgba(245,197,66,.4);background:var(--c-gold-bg);color:var(--c-gold)}

/* ── 自上而下的树状图（v0.4.0 组织架构式） ──────────────────────────
   干线竖排（皇帝 → 太子 → 中书 → 门下 → 尚书），尚书之下横总线分叉六部，
   每部下挂四司（├─ 肘线，末项 └─ 收口），御史台作旁支（虚线，独立监察线）。
   连线全部由伪元素的 border 画：不引图库、不写 SVG，缩放不糊。 ── */
.ct-root .ct-chart{display:flex;flex-direction:column;align-items:center;width:100%;min-width:0;overflow:visible;padding:2px 0 0;margin:10px 0 4px}
.ct-root .ct-chart-trunk{display:flex;flex-direction:column;align-items:center;width:100%;min-width:0}
.ct-root .ct-vlink{display:block;width:3px;height:18px;background:linear-gradient(180deg,var(--c-gold-band),var(--c-gold-dim));position:relative;border-radius:1px;box-shadow:0 0 10px -3px var(--c-gold)}
.ct-root .ct-vlink::after{content:"";position:absolute;left:-3px;bottom:-1px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:8px solid var(--c-gold)}
/* 横总线：整行一根（不再由各列拼半截），因此窄窗折行也不会断线 */
.ct-root .ct-chart-row{position:relative;display:flex;flex-wrap:wrap;justify-content:center;align-items:flex-start;gap:2px 6px;width:100%;min-width:0;padding-top:18px}
.ct-root .ct-chart-row::before{content:"";position:absolute;top:0;left:4%;right:4%;height:1px;background:var(--c-rail)}
.ct-root .ct-chart-row::after{content:"";position:absolute;top:-16px;left:50%;width:1px;height:16px;background:var(--c-rail)}
/* 每一列按剩余宽度均分（flex:1 1 150px）：窗口宽就六列并排，窄就自动折成两三行 */
.ct-root .ct-chart-col{position:relative;display:flex;flex-direction:column;align-items:center;flex:1 1 150px;min-width:120px;max-width:320px;padding:14px 3px 0}
.ct-root .ct-chart-col::before{content:"";position:absolute;top:0;left:50%;width:1px;height:14px;background:var(--c-rail)}
.ct-root .ct-chart-col.is-side{flex:0 1 170px}
.ct-root .ct-chart-col.is-side::before{background:linear-gradient(180deg,var(--c-gold-dim),transparent)}
.ct-root .ct-col-tag{font:10px var(--c-serif);color:var(--c-fg-subtle);letter-spacing:.1em;margin-bottom:4px;white-space:nowrap}
/* 二十四司：部之下四司排成 2×2 芯片阵（窄窗自动退成一列，见文末 @media） */
.ct-root .ct-leaves{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;margin-top:8px;position:relative;padding-top:8px;width:100%}
.ct-root .ct-leaves::before{content:"";position:absolute;top:0;left:50%;width:1px;height:8px;background:var(--c-rail)}
.ct-root .ct-leafwrap{position:relative;min-width:0}
/* 节点方牌 */
.ct-root .ct-box{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;width:100%;max-width:200px;
  padding:7px 26px 7px 9px;border:1px solid var(--c-border);border-left:3px solid var(--c-border);
  border-radius:4px;background:var(--c-surface);cursor:pointer;text-align:left}
.ct-root .ct-box:hover{border-color:var(--c-gold);box-shadow:var(--c-glow)}
.ct-root .ct-box.is-sel{border-color:var(--c-gold-band);box-shadow:var(--c-glow)}
.ct-root .ct-box.st-running{border-color:var(--c-gold-band);border-left-color:var(--c-gold-band);
  background:linear-gradient(180deg,rgba(248,207,77,.18),transparent 62%),var(--c-surface);box-shadow:var(--c-glow)}
.ct-root .ct-box.st-done{border-left-color:rgba(173,186,199,.5)}
.ct-root .ct-box.st-warn{border-left-color:var(--c-gold)}
.ct-root .ct-box.st-error,.ct-root .ct-box.st-failed,.ct-root .ct-box.st-rejected{border-color:var(--c-red-line);border-left-color:var(--c-red);
  background:linear-gradient(180deg,rgba(255,107,100,.1),transparent 62%),var(--c-surface)}
.ct-root .ct-box.is-side{border-style:dashed}
/* 内侍监：御前计度线——金框实底，站在皇帝与太子之间（直接对接御前） */
.ct-root .ct-box.is-servant{border-color:var(--c-gold-line);border-left-color:var(--c-gold);
  background:linear-gradient(180deg,rgba(245,197,66,.16),transparent 72%),var(--c-surface);box-shadow:inset 0 0 0 1px rgba(245,197,66,.16)}
.ct-root .ct-box.is-servant .ct-box-office{color:var(--c-gold-strong)}
.ct-root .ct-box-tip{font:10px var(--c-serif);color:var(--c-fg-subtle);letter-spacing:.12em}
.ct-root .ct-box-office{font:500 11px var(--c-serif);color:var(--c-gold)}
.ct-root .ct-box-office u{text-decoration:none;color:var(--c-fg-subtle);font-size:9.5px;margin-left:4px}
.ct-root .ct-box-name{font:600 13.5px/1.3 var(--c-serif);letter-spacing:.04em;word-break:break-word}
.ct-root .ct-box-power{font-size:10.5px;color:var(--c-fg-muted)}
.ct-root .ct-box-note{font-size:10.5px;color:var(--c-fg-subtle);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;text-align:inherit}
.ct-root .ct-box-ft{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:1px}
.ct-root .ct-box-ms{font-size:10px;color:var(--c-fg-subtle)}
.ct-root .ct-box-ctl{position:absolute;top:4px;right:4px;display:flex;gap:3px}
.ct-root .ct-mini{border:1px solid var(--c-border);background:var(--c-surface2);color:var(--c-fg-muted);
  font-size:10px;line-height:14px;padding:0 4px;border-radius:3px;cursor:pointer;font-family:var(--c-serif)}
.ct-root .ct-mini:hover{color:var(--c-gold);border-color:var(--c-gold-dim)}
.ct-root .ct-mini.is-on{color:var(--c-gold);border-color:var(--c-gold-line);background:var(--c-gold-bg)}
/* 叶子（二十四司）：压成两行芯片，控件悬停才现（满屏 24 枚时最省地方） */
.ct-root .ct-box.is-leaf{min-width:0;width:100%;max-width:none;padding:3px 6px;background:var(--c-inset);gap:1px}
.ct-root .ct-box.is-leaf .ct-box-name{font-size:11px;line-height:1.3}
.ct-root .ct-box.is-leaf .ct-box-office{font-size:9.5px}
.ct-root .ct-box.is-leaf .ct-box-power,.ct-root .ct-box.is-leaf .ct-box-note{display:none}
/* 司叶子的差遣小字（v0.7.0）：二十四吏各带一件具体差事，牌面上看得见 */
.ct-root .ct-box.is-leaf .ct-leaf-duty{font-size:9.5px;line-height:1.25;color:var(--c-gold);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
.ct-root .ct-box.is-leaf .ct-box-ft{gap:4px}
.ct-root .ct-box.is-leaf .ct-label{font-size:10px;line-height:15px;padding:0 5px;gap:4px}
.ct-root .ct-box.is-leaf .ct-label::before{width:5px;height:5px}
.ct-root .ct-box.is-leaf .ct-box-ms{font-size:9.5px}
.ct-root .ct-box.is-leaf .ct-box-ctl{position:absolute;top:1px;right:1px;opacity:0;transition:opacity .12s ease}
.ct-root .ct-box.is-leaf:hover .ct-box-ctl,.ct-root .ct-box.is-leaf.is-sel .ct-box-ctl{opacity:1}
/* 干线上的节点宽一些、居中；宽度随窗口（min(340px,100%)），窄窗不撑破 */
.ct-root .ct-chart-trunk .ct-box{width:min(340px,100%);max-width:340px;align-items:center;text-align:center;padding:8px 30px 8px 12px}
.ct-root .ct-chart-trunk .ct-box .ct-box-ft{justify-content:center}
/* 树下方的「该节点」格：文书 + 朝堂对话，都就地展开 */
.ct-root .ct-detail{margin-top:12px;border:1px solid var(--c-gold-line);border-radius:4px;background:var(--c-surface);padding:9px 11px}
.ct-root .ct-detail.is-empty{border-style:dashed;border-color:var(--c-border);background:transparent;color:var(--c-fg-subtle);font-size:12px}
.ct-root .ct-detail-hd{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:7px}
.ct-root .ct-detail-name{font:600 14px var(--c-serif);letter-spacing:.05em}
.ct-root .ct-detail .ct-talk{margin-top:9px}

.ct-root .ct-line-meta{font-size:10px;color:var(--c-fg-subtle);margin-left:auto;white-space:nowrap}
.ct-root .ct-modal .ct-line-meta{color:var(--c-gold-dim)}

/* ── 朝堂问对：分支会话在面板内回话，不跳转 ── */
.ct-root .ct-talk{margin-top:14px;border:1px solid var(--c-border);border-radius:4px;background:var(--c-surface)}
.ct-root .ct-talk.is-open{border-color:rgba(245,197,66,.28)}
.ct-root .ct-talk-hd{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:7px 11px}
.ct-root .ct-talk.is-open .ct-talk-hd{border-bottom:1px solid var(--c-border)}
.ct-root .ct-talk-title{font:600 13px/1.5 var(--c-serif);letter-spacing:.05em}
.ct-root .ct-talk-sub{font-size:11px;color:var(--c-fg-subtle)}
.ct-root .ct-talk-bd{padding:10px 11px 11px}
.ct-root .ct-scopes{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:9px}
.ct-root .ct-chip{font-size:12px;color:var(--c-fg-muted);background:transparent;border:1px solid var(--c-border);border-radius:2px;padding:1px 8px;cursor:pointer}
.ct-root .ct-chip:hover{border-color:var(--c-gold-dim);color:var(--c-fg)}
.ct-root .ct-chip:focus-visible{outline:2px solid var(--c-gold-dim);outline-offset:1px}
.ct-root .ct-chip.is-on{color:var(--c-gold);border-color:var(--c-gold-line);background:var(--c-gold-bg)}
.ct-root .ct-talk-meta{font-size:11px;color:var(--c-fg-subtle);margin-bottom:7px;display:flex;gap:10px;flex-wrap:wrap}
.ct-root .ct-log{max-height:300px;overflow:auto;border:1px solid var(--c-border-muted);border-radius:3px;background:var(--c-inset);
  padding:9px 11px;display:flex;flex-direction:column;gap:9px;margin-bottom:9px}
.ct-root .ct-line{display:flex;flex-direction:column;gap:2px;font-size:12px}
.ct-root .ct-line-who{font:600 11px/1.5 var(--c-serif);color:var(--c-fg-subtle);letter-spacing:.06em}
.ct-root .ct-line-text{white-space:pre-wrap;word-break:break-word;color:var(--c-fg)}
.ct-root .ct-line-reply{border-left:2px solid var(--c-gold-line);padding-left:9px}
.ct-root .ct-line-reply .ct-line-who{color:var(--c-gold)}
.ct-root .ct-line-reply .ct-line-text{color:var(--c-fg)}
.ct-root .ct-line-ask .ct-line-text{color:var(--c-fg)}
.ct-root .ct-line-tool{font:11px/1.5 var(--c-mono);color:var(--c-fg-subtle)}
/* 节点内的「朝堂对话」：默认收起**只占一行**（窄了也压成一行，说明文字省略号），
   展开才在该节点里往下长（自上而下），不回弹到别处、不跳转。 */
.ct-root .ct-talk-node{margin-top:2px;background:var(--c-inset);border-color:var(--c-border-muted)}
.ct-root .ct-talk:not(.is-open) .ct-talk-hd{flex-wrap:nowrap;overflow:hidden}
.ct-root .ct-talk:not(.is-open) .ct-talk-caret{flex:0 0 auto}
.ct-root .ct-talk:not(.is-open) .ct-talk-title{flex:0 0 auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%}
.ct-root .ct-talk:not(.is-open) .ct-talk-sub{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ct-root .ct-talk:not(.is-open) .ct-talk-hd>.ct-btn{flex:0 0 auto}
.ct-root .ct-talk-node.is-open{border-color:var(--c-gold-line);background:var(--c-surface)}
.ct-root .ct-talk-node .ct-talk-hd{padding:5px 10px;gap:8px}
.ct-root .ct-talk-hd.is-clickable{cursor:pointer}
.ct-root .ct-talk-hd.is-clickable:hover{background:var(--c-surface2)}
.ct-root .ct-talk-hd.is-clickable:hover .ct-talk-title{color:var(--c-gold)}
.ct-root .ct-talk-node .ct-talk-title{font-size:12.5px}
.ct-root .ct-talk-node .ct-talk-sub{font-size:10.5px}
.ct-root .ct-talk-node .ct-talk-bd{padding:9px 10px 10px}
.ct-root .ct-talk-node .ct-log{max-height:240px}
.ct-root .ct-node.d2 .ct-talk-node .ct-log{max-height:200px}
.ct-root .ct-talk-caret{display:inline-block;width:10px;color:var(--c-gold);font-size:10px;line-height:1}
.ct-root .ct-talk-node .ct-talk-in .ct-input{font-size:12px;min-height:44px}
/* 二十四司：本部之下的四司。
   两种形态：① 活的司节点（尚书已下发差事：每司一格，见 .ct-node.d3 / .ct-bureau）；
            ② 静态书志折叠（未开 si 或本轮未派工时，只作制度层级展示）。 */
.ct-root .ct-si{display:flex;flex-direction:column;gap:6px;margin-top:2px}
.ct-root .ct-si-toggle{justify-content:flex-start;gap:4px}
.ct-root .ct-si-list{border-left:1px solid var(--c-rail);padding-left:9px;display:flex;flex-direction:column;gap:4px}
.ct-root .ct-si-list.is-last{border-left-color:var(--c-gold-dim)}
.ct-root .ct-si-row{display:flex;gap:8px;font-size:11.5px;line-height:1.55}
.ct-root .ct-si-name{flex:none;min-width:50px;color:var(--c-gold-dim);font-family:var(--c-serif);letter-spacing:.04em}
.ct-root .ct-si-duty{color:var(--c-fg-muted);word-break:break-word}
.ct-root .ct-si-total{font-size:11px;color:var(--c-fg-subtle)}
/* 部之下：一行说明「下发给了哪几司」（尚书→四司的那一步要看得见） */
.ct-root .ct-si-dispatch{font:11px/1.6 var(--c-serif);color:var(--c-gold-dim);letter-spacing:.03em;padding:3px 0 0 2px}
.ct-root .ct-si-dispatch.is-fallback{color:var(--c-gold)}
/* 司节点本体：比部轻半格（字号小、底色沉、左边条 2px），毕竟只是承办一格 */
.ct-root .ct-node.d3 .ct-office{padding:6px 9px;gap:4px;background:var(--c-inset);border-left-width:2px}
.ct-root .ct-node.d3 .ct-office-hd{gap:6px}
.ct-root .ct-node.d3 .ct-office-name{font-size:12.5px;font-weight:500}
.ct-root .ct-node.d3 .ct-rank{font-size:10px;padding:0 5px}
.ct-root .ct-node.d3 .ct-office-brief{font-size:11.5px;-webkit-line-clamp:2}
.ct-root .ct-node.d3 .ct-talk-node .ct-log{max-height:180px}
.ct-root .ct-bureau-duty{font-size:11px;color:var(--c-fg-subtle);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.ct-root .ct-line-live .ct-line-text{color:var(--c-gold)}
.ct-root .ct-talk-in{display:flex;gap:7px;align-items:flex-start}
.ct-root .ct-btns{display:flex;flex-direction:column;gap:5px}
/* ── 奏折时间线 / 官员总览 / 旨库（v0.4.0，参照 edict 的看板三块） ── */
.ct-root .ct-timeline{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:11px 0 12px;padding:7px 10px;
  border:1px solid var(--c-border-muted);border-radius:4px;background:var(--c-inset)}
.ct-root .ct-tl-kicker{font:11px var(--c-serif);color:var(--c-fg-subtle);letter-spacing:.1em;margin-right:2px}
.ct-root .ct-tl{display:inline-flex;align-items:baseline;gap:5px;padding:1px 8px;border:1px solid var(--c-border);
  border-radius:2em;background:var(--c-surface);font-size:11px}
.ct-root .ct-tl i{font-style:normal;color:var(--c-gold);font-family:var(--c-serif)}
.ct-root .ct-tl b{font-weight:500;color:var(--c-fg-subtle);font-size:10px}
.ct-root .ct-tpl{padding:7px 2px 9px;border-bottom:1px solid var(--c-border-muted)}
.ct-root .ct-tpl:last-child{border-bottom:none}
.ct-root .ct-tpl-hd{display:flex;align-items:center;gap:9px}
.ct-root .ct-tpl-hd b{font:600 13px var(--c-serif);color:var(--c-fg)}
.ct-root .ct-tpl-edict{margin-top:4px;font:12.5px/1.7 var(--c-serif);color:var(--c-fg)}
.ct-root .ct-tpl-ctx{margin-top:3px;font-size:11px;color:var(--c-fg-subtle)}
.ct-root .st-stopped{--lc:var(--c-gold);--lb:var(--c-gold-bg);--lbd:rgba(245,197,66,.45)}
.ct-root .st-declined{--lc:var(--c-fg-muted);--lb:var(--c-gray-bg);--lbd:rgba(139,148,158,.4)}
.ct-root .ct-input{flex:1;min-height:46px;resize:vertical;background:var(--c-inset);color:var(--c-fg);border:1px solid var(--c-border);
  border-radius:4px;padding:6px 8px;font:12px/1.55 var(--c-sans)}
.ct-root .ct-input:focus{outline:none;border-color:var(--c-gold-dim)}
.ct-root .ct-talk-hint{font-size:11px;color:var(--c-fg-subtle);margin-top:7px}
/* 退朝即散场 · 仪式（学 edict 的「上朝仪式」）：横幅报一次今日统计，3.5s 自散 */
.ct-root .ct-rite{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;
  margin:0 0 12px;padding:9px 13px;border:1px solid var(--c-gold);border-radius:4px;color:var(--c-fg);
  background:linear-gradient(180deg,color-mix(in srgb,var(--c-gold) 22%,var(--c-canvas)),var(--c-canvas));
  box-shadow:0 8px 24px -12px rgba(245,197,66,.75);animation:ct-rite-in .45s ease-out}
.ct-root .ct-rite b{font:600 14px var(--c-serif);letter-spacing:.08em;color:var(--c-gold)}
@keyframes ct-rite-in{from{opacity:0;transform:translateY(-8px)}to{opacity:1;transform:none}}
/* 窗口适配：窄窗收列宽与字号，靠 flex-wrap 折行，始终不留横向滚动条 */
@media (max-width:1100px){
  .ct-root{padding:12px 12px 36px}
  .ct-root .ct-chart-col{flex-basis:132px;min-width:112px}
  .ct-root .ct-chart-trunk .ct-box{max-width:100%}
}
@media (max-width:820px){
  .ct-root .ct-chart-col{flex-basis:46%;min-width:0;max-width:none}
  .ct-root .ct-chart-col.is-side{flex-basis:46%}
  .ct-root .ct-leaves{grid-template-columns:1fr}
  .ct-root .ct-hall-title{font-size:15px}
  .ct-root .ct-overview{gap:6px 10px;padding:7px 9px}
  .ct-root .ct-meter-bar{width:64px}
  .ct-root .ct-flow-i{padding:0 5px}
}
`

    function ensureStyles() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        const id = 'court-styles'
        let el = document.getElementById(id)
        if (!el) {
          el = document.createElement('style')
          el.id = id
          document.head.appendChild(el)
        }
        // 热重载后旧 <style> 还在：内容按版本比对刷新，否则新样式永远不生效
        if (el.getAttribute('data-v') !== VERSION) {
          el.textContent = STYLE
          el.setAttribute('data-v', VERSION)
        }
      } catch { /* 无 DOM 时忽略 */ }
    }

    /* ── 状态口径 ── */
    // declined=太子判为闲谈（未开朝）、stopped=皇帝叫停（可续办）、archived=奏折阁存档
    const STATUS_CN = { running: '在朝', done: '退朝', warn: '带疑', error: '失手', failed: '中止', rejected: '封驳不过', dismissed: '散朝', declined: '未开朝', stopped: '已叫停' }
    const DEPT_CN = { running: '办案中', done: '已回报', warn: '带疑', error: '未回报', idle: '未派工' }
    /** token 数的可读写法（与 host 侧 protocol.fmtTokens 同口径）。 */
    const fmtTokens = (n) => {
      const v = Math.max(0, Math.round(Number(n) || 0))
      if (v < 1000) return String(v)
      if (v < 1000000) return (v / 1000).toFixed(v < 10000 ? 1 : 0) + 'k'
      return (v / 1000000).toFixed(2) + 'M'
    }
    /** 主干八态的先后（一览条的进度轴；Blocked / Cancelled 另作旁注）。 */
    const TRUNK_STATES = ['Pending', 'Taizi', 'Zhongshu', 'Menxia', 'Assigned', 'Doing', 'Review', 'Done']
    const stCls = (s) => 'st-' + (['running', 'done', 'warn', 'error', 'failed', 'rejected', 'dismissed', 'idle', 'stopped', 'declined'].includes(s) ? s : 'idle')
    const stCn = (s, table) => (table || STATUS_CN)[s] || s || '—'
    const fmtMs = (ms) => (typeof ms === 'number' && isFinite(ms) ? (ms / 1000).toFixed(1) + 's' : '—')
    const elapsed = (run) => fmtMs((run.endedAt || Date.now()) - run.startedAt)
    const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t }

    /**
     * 退朝过的朝议默认「收成一栏」（用户口径 v0.8.0）：
     * 退朝（done）/ 散朝（dismissed）/ 封驳不过（rejected）/ 中止（failed）与奏折阁存档一律折起来
     * ——列表里每条只占一行案卷头（已散场的另带一行散场条，重开就在那行上），一眼扫完整场历史。
     * 不折的三种：在办（running，正等着看）、叫停待续（stopped，人还在场要能续办）、
     * 未开朝（declined，太子那句回话本身就是全部内容，折了就看不见了）。
     */
    const foldDefaultOf = (run, pinned) => {
      if (!run) return false
      // 置顶那一卷永远展开（v0.9.3）：它是「当朝」，树就摆在这一卷的最前面
      if (pinned) return false
      if (run.status === 'running' || run.status === 'stopped' || run.status === 'declined') return false
      return true
    }

    /**
     * 置顶那一卷的朝堂图默认展开（v0.9.3，用户口径「新对话的树固定在最上方」）。
     * 其余各卷照旧：散场的默认收起（散场条上留着「展开朝堂图」），在办/叫停的默认展开。
     */
    const chartDefaultOf = (run, pinned) => {
      if (!run) return false
      if (pinned) return true
      if (run.scene === 'disbanded') return false
      return run.status === 'running' || run.status === 'stopped'
    }

    /**
     * 列表次序（v0.9.3）：① 在办 ② 可续办 ③ 未开朝 ④ 其余（退朝/散场/封驳/中止/存档）；同一档新的在前。
     * 为何在展示层排：host 的 /court/api/state 返的是「奏折阁存档 + 本进程场次」两段并做过一次 reverse，
     * 直接照它的次序渲染会把**正在办的那一场排到最末**（实测 13/13，用户因此看不见朝堂图）——
     * 次序是展示口径，就在展示层定死，别去改数据面的语义。
     */
    const runRank = (r) => {
      if (!r) return 9
      if (r.status === 'running' && r.scene !== 'disbanded') return 0
      if (r.status === 'stopped') return 1
      if (r.status === 'declined') return 2
      return 3
    }
    const orderRuns = (runs) => (runs || []).slice().sort((a, b) => {
      const d = runRank(a) - runRank(b)
      if (d) return d
      return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0)
    })

    /** 折叠态那一行的摘要：一卷案牍的要点，够判断「要不要展开看」。 */
    function caseSummary(run) {
      const parts = []
      const orders = run.orders || []
      if (orders.length) parts.push(`敕令 ${orders.length} 条`)
      const mins = run.ministers || []
      if (mins.length) parts.push(`回报 ${mins.filter((m) => m.status === 'done' || m.status === 'warn').length}/${mins.length} 部`)
      const siN = Object.values(run.si || {}).reduce((a, r) => a + ((r && r.bureaus) || []).length, 0)
      if (siN) parts.push(`二十四司 ${siN} 司`)
      if ((run.reviews || []).length) parts.push(`门下 ${run.reviews.length} 审`)
      if (run.censor) parts.push(`御史台 ${run.censor.status === 'done' ? '已按劾' : stCn(run.censor.status)}`)
      parts.push(`用时 ${elapsed(run)}`)
      const cp = run.comptroller
      if (cp && cp.count) parts.push(`内侍监 ${fmtTokens(cp.total)}${cp.budget > 0 ? `／限 ${fmtTokens(cp.budget)}` : ''}`)
      if (run.scene === 'disbanded') parts.push(`已散场：${run.disbandWhy || '退朝'}`)
      else if (run.status === 'dismissed') parts.push('已散朝')
      else if (run.status === 'rejected') parts.push('封驳不过')
      else if (run.status === 'failed') parts.push('已中止')
      else if (run.archived) parts.push('奏折阁存档')
      return parts.join(' · ')
    }

    /* 六部固定职权（灰字），与 protocol.js 的 modern 口径一致 */
    const DEPT_POWER = {
      吏部: '人事编排', 户部: '资源成本', 礼部: '文档对外',
      兵部: '攻坚执行', 刑部: '审查校验', 工部: '工程实现',
    }
    const DEPT_DUTY = {
      吏部: '分工与验收', 户部: '预算与配额', 礼部: '接口与体例',
      兵部: '构建与调试', 刑部: '反例与证据', 工部: '落地与改造',
    }
    const DEPT_ROSTER = ['吏部', '户部', '礼部', '兵部', '刑部', '工部']

    /* 官称与品级（依 docs/history-sansheng-liubu.md：《唐六典》卷八/卷九，
       中书令·侍中正三品，尚书令正二品，六部尚书并正三品；御史台不著品级，只写职掌） */
    const OFFICE_INFO = {
      zhongshu: { office: '中书令', rank: '正三品' },
      menxia: { office: '侍中', rank: '正三品' },
      shangshu: { office: '尚书令', rank: '正二品' },
      censor: { office: '御史台', rank: '' },
    }
    const DEPT_OFFICE = { 吏部: '吏部尚书', 户部: '户部尚书', 礼部: '礼部尚书', 兵部: '兵部尚书', 刑部: '刑部尚书', 工部: '工部尚书' }

    /* 二十四司（六部各四司：头司 + 三子司）。依据 docs/tang-liubu-ershisi-si-kaoju.md
       （《唐六典》卷二—卷七 · 《旧唐书》卷四三「尚書省領二十四司。六尚書，各分領四司。」）。
       v0.2.0 起这是**派工层级**：六部尚书把本部敕令下发给这四司（二十四官吏）承差。
       这份名册必须与 host 侧 lib/protocol.js 的 SI_BY_DEPT 逐字一致——
       client-smoke 有一条断言直接比对两边（面板与 host 不许各说各的司名/品级）。 */
    const SI_BY_DEPT = {
      吏部: [
        { name: '吏部司', head: '吏部司郎中', rank: '从五品上', duty: '头司：掌天下文吏之班秩阶品（叙阶二十九），兼小铨（流外铨）', post: '分工编排', output: '分工与职责边界表：谁办什么、边界在哪、向谁交（附文件:行号）' },
        { name: '司封', head: '司封郎中', rank: '从五品上', duty: '掌国之封爵九等，兼外命妇、道士女道士簿籍', post: '名分版本', output: '对外名号与版本台账：包名、版本号、接口名、兼容承诺' },
        { name: '司勋', head: '司勋郎中', rank: '从五品上', duty: '掌邦国官人之勋级，勋十二转，自上柱国至武骑尉', post: '计功登记', output: '改动登记：谁的改动、影响面多大（文件数/行数/调用点）' },
        { name: '考功', head: '考功郎中', rank: '从五品上', duty: '掌内外文武官吏之考课，定九等考第（四善二十七最）', post: '考课验收', output: '逐条验收判定：按验收口径判成/败，附命令与输出' },
      ],
      户部: [
        { name: '户部司', head: '户部司郎中', rank: '从五品上', duty: '头司：掌分理户口、井田，十道贡赋之差与户等计帐、均田给授', post: '资源盘点', output: '资源台账：涉及哪些目录/文件/数据，各多大体量' },
        { name: '度支', head: '度支郎中', rank: '从五品上', duty: '掌判天下租赋多少之数，岁计所出而度其所用', post: '预算度量', output: '预算与实耗对照：token/耗时/步骤，预计 vs 实测' },
        { name: '金部', head: '金部郎中', rank: '从五品上', duty: '掌天下库藏钱帛出纳，兼度量衡制度与互市节制', post: '钱帛出入', output: '依赖与许可证清单：增删了哪些依赖、什么版本、什么许可' },
        { name: '仓部', head: '仓部郎中', rank: '从五品上', duty: '掌天下仓储，受纳租税、出给禄廪之事', post: '仓储受纳', output: '产物与缓存清单：构建产物、缓存、临时文件落在哪、要不要清' },
      ],
      礼部: [
        { name: '礼部司', head: '礼部司郎中', rank: '从五品上', duty: '头司：举其仪制而辨其名数，五礼之仪一百五十二', post: '仪制体例', output: '文书与体例：README/文档的措辞、结构、口径统一（附行号）' },
        { name: '祠部', head: '祠部郎中', rank: '从五品上', duty: '掌祠祀、享祭、天文、漏刻、卜筮、医药、僧尼之事', post: '祠祀元数', output: '配置与元数据清单：配置项、默认值、环境变量、元数据声明' },
        { name: '膳部', head: '膳部郎中', rank: '从五品上', duty: '掌邦之祭器、牲豆、酒膳，辨其品数，及藏冰食料之事', post: '牲豆供给', output: '夹具与样例数据：测试夹具、样例、演示数据覆盖哪些场景' },
        { name: '主客', head: '主客郎中', rank: '从五品上', duty: '掌二王后及诸蕃朝聘之事，朝贡之仪与往来之命', post: '朝聘往来', output: '对外接口契约：协议/API 字段、第三方对接、兼容与弃用' },
      ],
      兵部: [
        { name: '兵部司', head: '兵部司郎中', rank: '从五品上', duty: '头司：掌判帐及天下武官之阶品、卫府之名数', post: '武官帐籍', output: '执行台账：跑了哪些命令/构建/工具，各是什么结果' },
        { name: '职方', head: '职方郎中', rank: '从五品上', duty: '掌天下地图及城隍、镇戍、烽堠之数，辨邦国都鄙之远近', post: '地图疆界', output: '仓库地图：目录结构、模块依赖、调用关系（附路径:行号）' },
        { name: '驾部', head: '驾部郎中', rank: '从五品上', duty: '掌舆辇、车乘、传驿、厩牧，天下驿一千六百三十九所', post: '传驿通道', output: '通道清单：网络/IPC/路由/管道链路与端点，各附证据' },
        { name: '库部', head: '库部郎中', rank: '从五品上', duty: '掌邦国军州戎器、仪仗，辨其出入之数', post: '戎器仪仗', output: '资产与凭据清单：二进制、证书、密钥、锁文件，谁在用' },
      ],
      刑部: [
        { name: '刑部司', head: '刑部司郎中', rank: '从五品上', duty: '头司：举其典宪而辨其轻重，掌律令格式与死刑覆奏', post: '律令格式', output: '规则与断言：lint/校验规则/断言，附跑通的输出' },
        { name: '都官', head: '都官郎中', rank: '从五品上', duty: '掌配役隶，簿录俘囚以给衣粮药疗，理诉竞雪冤', post: '簿录俘囚', output: '异常与失败归集：报错、异常、失败用例清单（附日志行）' },
        { name: '比部', head: '比部郎中', rank: '从五品上', duty: '掌勾诸司百僚俸料、公廨、赃赎，周知内外经费而总勾之', post: '勾稽帐目', output: '账目勾稽：花销/重复/浪费，与内侍监对账（应/实/差）' },
        { name: '司门', head: '司门郎中', rank: '从五品上', duty: '掌天下诸门及关出入往来之籍赋，关二十六，度关者给过所', post: '门关过所', output: '准入与权限清单：谁能改什么、沙箱与审批路径（附证据）' },
      ],
      工部: [
        { name: '工部司', head: '工部司郎中', rank: '从五品上', duty: '头司：掌经营兴造之众务，城池修浚、土木缮葺、工匠程式', post: '营缮兴造', output: '代码落地：按敕令改了哪些文件、加了什么（附路径:行号）' },
        { name: '屯田', head: '屯田郎中', rank: '从五品上', duty: '掌天下屯田之政令，诸军州管屯九百九十有二', post: '屯田政令', output: '批量改造：codemod/迁移/批处理脚本与命中数' },
        { name: '虞部', head: '虞部郎中', rank: '从五品上', duty: '掌京城街巷种植、山泽苑囿、草木薪炭、供顿田猎之事', post: '山泽苑囿', output: '环境清理：临时文件、垃圾、遗留物的清理清单' },
        { name: '水部', head: '水部郎中', rank: '从五品上', duty: '掌天下川渎陂池之政令，导达沟洫、堰决河渠、舟楫溉灌之利', post: '沟洫堰决', output: '数据流与性能：I/O、流、管道、瓶颈（附测量值）' },
      ],
    }
    /* 六部尚书并正三品（《新唐书·百官志》，同 docs/history-sansheng-liubu.md 第 88 行）；御史台不著品级 */
    const rankOf = (scope) => (OFFICE_INFO[scope] || {}).rank || (DEPT_OFFICE[scope] ? '正三品' : '')

    /* 问对能带走的口径（与 host 侧 protocol.js 的 BRANCH_SCOPES 一致）。
       v0.4.0 起多了「太子」（分拣文书）与每司的 si: 动态 scope。 */
    const SCOPES = [
      { id: 'all', label: '整场' },
      // 内侍监（v0.6.0）：御前计度线，立于皇帝与太子之间——计度账也能单独问对
      { id: 'neishijian', label: '内侍监' },
      { id: 'taizi', label: '太子' },
      { id: 'zhongshu', label: '中书省' },
      { id: 'menxia', label: '门下省' },
      { id: 'shangshu', label: '尚书省' },
    ].concat(DEPT_ROSTER.map((n) => ({ id: n, label: n }))).concat([{ id: 'censor', label: '御史台' }])

    /* 全文优先；取不到退摘要；最后才是错误/占位 */
    function textOf(o) {
      if (!o) return '（无）'
      if (o.text) return o.text
      if (o.brief) return '（全文未取到，以下是摘要）\n' + o.brief
      return o.error || '（无）'
    }

    async function getState() {
      const r = await fetch(API + '/state', { headers: { accept: 'application/json' } })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      return await r.json()
    }
    /* /state 是轻量列表（无长文）；点开的那一场走 /run 取回各部回报/按劾/奏疏原文 */
    async function getRun(id) {
      try {
        const r = await fetch(API + '/run?id=' + encodeURIComponent(id), { headers: { accept: 'application/json' } })
        if (!r.ok) return null
        const j = await r.json()
        return j && j.ok ? j.snapshot : null
      } catch { return null }
    }
    /* 退朝（散朝）：返回 host 回执（含 released=本次退班的长线 agent 数），面板据此说清「几人退班」 */
    async function dismiss(id) {
      try {
        const r = await fetch(API + '/dismiss' + (id ? '?id=' + encodeURIComponent(id) : '?all=1'), { method: 'POST' })
        const j = await r.json().catch(() => null)
        if (j) return j
        return { ok: r.ok }
      } catch { return null }
    }
    /* 叫停 / 续办 / 重开（v0.4.0 起，v0.6.0 加限）：与 court_control 工具同口径。
       续办时若本场是「内侍监告匮而止」，必须带 budget 加限——否则 host 会如实驳回。 */
    async function control(id, action, budget) {
      // 不用 URLSearchParams：client 半边跑在受限上下文里（测试沙箱与旧宿主都可能没有它）
      let q = 'id=' + encodeURIComponent(String(id)) + '&action=' + encodeURIComponent(String(action))
      if (Number.isFinite(budget) && budget > 0) q += '&budget=' + encodeURIComponent(String(Math.floor(budget)))
      const r = await fetch(API + '/control?' + q, { method: 'POST' })
      try {
        const j = await r.json()
        if (!r.ok || (j && j.ok === false)) throw new Error((j && j.error) || ('HTTP ' + r.status))
        return j
      } catch (e) {
        if (e instanceof Error && /HTTP |control/.test(e.message)) throw e
        throw new Error(String((e && e.message) || e))
      }
    }

    /* 内侍监调额（v0.9.0）：限额 / 各部 token 分额 / 各部红线**运行中皆可调**。
       走 /court/api/budget（与 court_control { action: "budget" } 同一口径）；
       quotas / redlines 用 JSON 串传（client 半边跑在受限上下文里，不做复杂参数解析）。
       传 0 即撤掉那一项：限额 0 = 只计度不禁支，分额/红线 0 = 撤除。 */
    async function adjustBudget(id, opts) {
      const o = opts || {}
      let q = 'id=' + encodeURIComponent(String(id))
      if (o.tokenBudget !== undefined && Number.isFinite(Number(o.tokenBudget)) && Number(o.tokenBudget) >= 0) {
        q += '&tokenBudget=' + encodeURIComponent(String(Math.floor(Number(o.tokenBudget))))
      }
      if (o.quotas) q += '&quotas=' + encodeURIComponent(JSON.stringify(o.quotas))
      if (o.redlines) q += '&redlines=' + encodeURIComponent(JSON.stringify(o.redlines))
      const r = await fetch(API + '/budget?' + q, { method: 'POST' })
      const j = await r.json().catch(() => null)
      if (!r.ok || (j && j.ok === false)) throw new Error((j && j.error) || ('HTTP ' + r.status))
      return j
    }

    /* 总开关（v0.11.0）：面板顶部那枚开关走这条。on 省略 = 只查现状（GET 也安全）。
       这是**关闭态下唯一还能改状态**的入口——「关了就没路再打开」是设计上不许出现的形态。 */
    async function power(on) {
      const want = on === undefined ? null : (on === true || on === '1' || on === 'true')
      const q = want === null ? '' : '?on=' + (want ? '1' : '0')
      const r = await fetch(API + '/power' + q, { method: want === null ? 'GET' : 'POST' })
      const j = await r.json().catch(() => null)
      if (!r.ok || (j && j.ok === false)) throw new Error((j && j.error) || ('HTTP ' + r.status))
      return j
    }

    /* ── 朝堂问对：整场 / 某省 / 某部 的文书 → fork 一个分支会话 →
       把文书连同垂询投喂进去 → 读该分支的 eventSource **就地**回话。
       全程不调用 uiWorkspace.openSession：不跳转，用户视线不离开面板。 ── */

    const SEED_MARK = '【朕的垂询】'

    async function getBranchSeed(runId, scope) {
      const r = await fetch(`${API}/branch?id=${encodeURIComponent(runId)}&scope=${encodeURIComponent(scope || 'all')}`, { headers: { accept: 'application/json' } })
      if (!r.ok) throw new Error('取分支文书失败：HTTP ' + r.status)
      const j = await r.json()
      if (!j || !j.ok || !j.seed) throw new Error('取分支文书失败：' + ((j && j.error) || '空种子'))
      return j
    }

    /** retain 的 source 只接受白名单值，逐个试；都不行才抛。 */
    function retainAny(sessions, childId) {
      let last = null
      for (const source of ['controllerOperation', 'gateway']) {
        try { return sessions.retain(childId, { source }) } catch (e) { last = e }
      }
      throw last || new Error('无法 retain 分支会话')
    }

    /** 问对可用性（面板据此禁用按钮并显示原因，而不是点了才报错）。 */
    function branchAvailability() {
      const sess = CTX && typeof CTX.get === 'function' ? CTX.get('sessions') : null
      if (!sess || typeof sess.fork !== 'function') return { ok: false, why: '本页未提供 sessions 服务，无法另起分支' }
      return { ok: true, sess }
    }

    const maxSeq = (win) => {
      let m = -1
      for (const e of (win && win.entries) || []) {
        const s = e && e.event && typeof e.event.seq === 'number' ? e.event.seq : -1
        if (s > m) m = s
      }
      return m
    }
    const partText = (content) => {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    }
    const chunkText = (chunk) => (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string' ? chunk.text : '')

    /**
     * 把事件窗口里的**本分支新事件**（seq > baseline，即 fork 之后产生的）翻成对话行。
     * fork 会把父会话已完成的历史一并带过来，不过滤就会把整段旧history倒进面板。
     */
    function pickNew(entries, baseline) {
      const out = []
      let live = ''
      for (const e of entries || []) {
        const ev = e && e.event
        const seq = ev && typeof ev.seq === 'number' ? ev.seq : -1
        if (!(seq > baseline)) continue
        if (e.type === 'transient' || (ev && ev.type === 'assistant/live-chunk')) {
          live += chunkText(ev && ev.data && ev.data.chunk)
          continue
        }
        if (!ev) continue
        if (ev.type === 'user/message') out.push({ kind: 'ask', text: partText(ev.data && ev.data.content) })
        else if (ev.type === 'assistant/message') out.push({ kind: 'reply', text: partText(ev.data && ev.data.message && ev.data.message.content) })
        else if (ev.type === 'tool/call') out.push({ kind: 'tool', text: String((ev.data && ev.data.name) || '工具') })
      }
      if (live.trim()) out.push({ kind: 'live', text: live })
      return out.slice(-80)
    }

    /** 显示用：带文书的头一条（种子）只留垂询部分，不把上万字文书铺满面板。 */
    function askText(text) {
      const t = String(text || '')
      const i = t.indexOf(SEED_MARK)
      if (i >= 0) return { text: t.slice(i + SEED_MARK.length).trim(), seeded: true }
      return { text: clip(t, 600), seeded: false }
    }

    /**
     * 开一场问对：取文书 → fork → retain → 投喂「文书 + 垂询」。
     * @returns {Promise<object>} entry（含 childId / binding / baseline / chars）
     */
    async function dialogueOpen(opts) {
      const { sessionId, runId, scope, question } = opts || {}
      if (!sessionId) throw new Error('拿不到当前会话 id（面板未收到 slot props）')
      if (!runId) throw new Error('缺少朝议 id')
      const avail = branchAvailability()
      if (!avail.ok) throw new Error(avail.why)

      const seedInfo = await getBranchSeed(runId, scope || 'all')

      let childId
      try {
        childId = await avail.sess.fork({ sessionId, increaseTitle: true })
      } catch (e) {
        const code = e && e.rpcError && e.rpcError.code
        if (code === 'session/fork-unavailable' || (e && e.name === 'SessionForkError')) {
          throw new Error('当前对话还不能另起分支（需要有已完成的一轮；空对话无法 fork）')
        }
        throw new Error('另起分支失败：' + ((e && e.message) || e))
      }

      let ref = null
      try {
        ref = retainAny(avail.sess, childId)
        const binding = await (ref.ready || Promise.resolve(ref.binding))
        const text = String(question || '').trim()
          ? `${seedInfo.seed}\n\n——\n${SEED_MARK}\n${String(question).trim()}`
          : seedInfo.seed
        const res = await binding.session.prompt([{ type: 'text', text }], 'queue')
        if (res && res.ok === false) throw new Error((res.error && (res.error.message || res.error.code)) || '投喂失败')
        const win = binding.eventSource && typeof binding.eventSource.getSnapshot === 'function' ? binding.eventSource.getSnapshot() : null
        return {
          scope: scope || 'all', childId, ref, binding, chars: seedInfo.chars, title: seedInfo.title,
          baseline: maxSeq(win), items: [], running: true, unsub: null, asked: 1,
        }
      } catch (e) {
        try { ref && ref.release && ref.release() } catch { /* ignore */ }
        // 这一段整块都是「把文书投喂进新分支」：任何一步失败都如实报成投喂失败，不假装成功
        if (e && e.name === 'SessionForkError') throw e
        throw new Error('分支已建立（' + childId + '）但文书投喂失败：' + ((e && e.message) || e))
      }
    }

    /** 后续垂询：只发问题本身（文书已经在分支的上下文里）。 */
    async function dialogueSay(entry, question) {
      const text = String(question || '').trim()
      if (!text) throw new Error('先写下要问的话')
      if (!entry || !entry.binding || !entry.binding.session) throw new Error('分支尚未就绪')
      const res = await entry.binding.session.prompt([{ type: 'text', text }], 'queue')
      if (res && res.ok === false) throw new Error((res.error && (res.error.message || res.error.code)) || '传达失败')
      entry.asked = (entry.asked || 0) + 1
      return entry
    }

    /** 中止分支当前这一轮（人还在，会话不散）。 */
    async function dialogueStop(entry) {
      try { if (entry && entry.binding && entry.binding.session && entry.binding.session.cancel) await entry.binding.session.cancel() } catch { /* ignore */ }
    }

    /* ── 长线问对（v0.8.0）：直接问**这个节点的那位常任 agent 本人** ─────────
       与上面的 fork 分支分工不同：分支是另找一个人（得随行整篇文书才问得动），
       长线问对问的是当事人——它自己领的差事、交的回报、被谁驳过都还在它上下文里，
       所以只递问题本身。host 侧 sendMessage + 等这一轮办完，把答复原样带回。 */
    async function crewTalk(runId, scope, question) {
      const q = String(question || '').trim()
      if (!q) throw new Error('先写下要问的话')
      const r = await fetch(`${API}/talk?id=${encodeURIComponent(runId)}&scope=${encodeURIComponent(scope)}&q=${encodeURIComponent(q)}`, {
        method: 'POST', headers: { accept: 'application/json' },
      })
      const j = await r.json().catch(() => null)
      if (!r.ok || !j || j.ok === false) throw new Error((j && j.error) || ('HTTP ' + r.status))
      return j
    }

    /** 一格的问答记录（问的与答的都留在弹窗里；卸载即散，节点上的 agent 不受影响）。 */
    function useCrewTalk(runId, scope) {
      const [items, setItems] = React.useState([])
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const ask = async (question) => {
        const text = String(question || '').trim()
        if (!text) { setNote({ kind: 'err', msg: '先写下要问的话' }); return }
        setBusy(true)
        setNote(null)
        setItems((prev) => prev.concat([{ kind: 'ask', text }]))
        try {
          const j = await crewTalk(runId, scope, text)
          setItems((prev) => prev.concat([{
            kind: 'reply',
            text: j.reply || '（它没开口——这一轮可能被中止，或它交了个空回报）',
            meta: `第 ${j.turns} 轮 · ${((j.ms || 0) / 1000).toFixed(1)}s · ${j.sessionId || ''}`,
          }]))
        } catch (e) {
          setNote({ kind: 'err', msg: String((e && e.message) || e) })
        } finally { setBusy(false) }
      }
      return { items, busy, note, ask, reset: () => { setItems([]); setNote(null) } }
    }

    async function copyText(text) {
      try {
        if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch { /* 落回 false */ }
      return false
    }

    /* ── 基础元件 ── */
    const Label = (p) => h('span', { className: 'ct-label ' + (p.cls || stCls(p.status)), title: p.title || '' }, p.text)
    const Counter = (p) => h('span', { className: 'ct-counter' + (p.gold ? ' gold' : ''), title: p.title || '' }, p.text)
    const Seal = (p) => h('span', { className: 'ct-seal' + (p.big ? ' is-lg' : ''), title: p.title || '' }, p.text)
    const Fact = (p) => h('span', { className: 'ct-fact' }, h('b', null, p.value), h('i', null, p.label))

    /* 问对面板的取词小工具（放外面，免得组件里再套一层判断）。
       司的 scope 形如 `si:工部:水部`（该司）/ `si:工部`（该部四司），与 host 的 parseSiScope 同口径。 */
    const siScopeOf = (dept, name) => 'si:' + dept + ':' + name
    const isSiScope = (id) => String(id || '').startsWith('si:')
    const scopeLabel = (id) => {
      if (isSiScope(id)) {
        const [, dept, si] = String(id).split(':')
        return si ? dept + '·' + si + '（司）' : dept + '四司'
      }
      return ((SCOPES.find((s) => s.id === id) || {}).label) || '整场'
    }
    const whoOf = (kind) => (kind === 'ask' ? '朕' : kind === 'tool' ? '办' : kind === 'live' ? '回' : '对')
    const lineText = (l) => (l.kind === 'tool' ? '〔调用 ' + l.text + '〕' : (l.kind === 'ask' ? askText(l.text).text : l.text))

    /* ── 树节点：d1/d2/d3 = 辈分；is-last = 末枝（折角收尾）；is-dashed = 独立线 ── */
    function TreeNode(props) {
      const d = props.depth || 0
      const cls = ['ct-node', 'd' + d]
      if (d > 0) cls.push('is-child')
      if (props.last) cls.push('is-last')
      if (props.dashed) cls.push('is-dashed')
      if (props.gold) cls.push('is-gold')
      return h('div', { className: cls.join(' '), 'data-depth': String(d), 'data-node': props.node || '' },
        d > 0 ? h('span', { className: 'ct-rail', 'aria-hidden': 'true' }) : null,
        props.children)
    }

    /* ── 官署节点：三省 / 六部 / 御史台 / 二十四司 共用（整圈边框 + 左侧状态条）
       节点自带两块可折叠区，都往下长：二十四司（活的司节点 或 静态书志折叠）＋ 朝堂对话（就地回话）。
       司（isBureau）是同组件的递归用法：depth+1，挂在部节点之内。 ── */
    function OfficeNode(props) {
      const o = props
      const [open, setOpen] = React.useState(false)       // 原文
      const [siOpen, setSiOpen] = React.useState(false)   // 二十四司（静态书志折叠）
      const [copied, setCopied] = React.useState('')
      const status = o.status || 'idle'
      const avail = branchAvailability()
      const talk = o.talk
      const st = talk && typeof talk.stateOf === 'function' ? talk.stateOf(o.scope) : null
      const canTalk = avail.ok && o.canBranch !== false
      const si = o.si || []
      const bureaus = o.bureaus || []
      const talkTitle = (o.isBureau ? '朝堂对话 · ' : '朝堂对话 · ') + o.name
      const card = h('div', { className: 'ct-office ' + stCls(status) + (o.isBureau ? ' ct-bureau' : ''), 'data-scope': o.scope },
        h('div', { className: 'ct-office-hd' },
          o.tip ? h('span', { className: 'ct-step' }, o.tip) : null,
          o.office ? h('span', { className: 'ct-rank' }, o.office, o.rank ? h('u', null, o.rank) : null) : null,
          h('span', { className: 'ct-office-name' }, o.name),
          o.power ? h('span', { className: 'ct-office-power' }, h('em', null, o.power), ' ', o.duty || '') : null,
          h('span', { className: 'ct-spacer' }),
          status === 'running' ? h('span', { className: 'ct-pulse', title: '进行中' }) : null,
          h(Label, { text: o.statusText || stCn(status, o.statusTable), status })),
        o.brief ? h('div', { className: 'ct-office-brief', title: o.brief }, o.brief) : null,
        o.dutyLine ? h('div', { className: 'ct-bureau-duty', title: o.dutyLine }, o.dutyLine) : null,
        h('div', { className: 'ct-office-ft' },
          o.ms != null ? h('span', { className: 'ct-metric' }, '用时 ' + fmtMs(o.ms)) : null,
          o.text || o.brief
            ? h('button', { className: 'ct-btn ct-btn-ghost', onClick: () => setOpen(!open), title: '展开/收起原文（司节点里是「下发到本司的差事 + 本司回报」）' }, open ? '收起原文' : '看原文')
            : null,
          h('span', { className: 'ct-spacer' }),
          h('button', {
            className: 'ct-btn ct-btn-ghost',
            disabled: !canTalk,
            title: !avail.ok ? avail.why
              : (o.canBranch === false ? '本块暂无可带走的文书'
                : (st && st.open ? '收起这一格的朝堂对话' : '在这一格就地问对（另起分支，不跳转）')),
            onClick: () => talk && talk.toggle(o.scope),
          }, st && st.open ? '收起' : '问对')),
        open
          ? h('div', null,
            h('pre', { className: 'ct-pre ct-pre-gold' }, o.text || '（无原文）'),
            h('div', { className: 'ct-office-ft' },
              h('button', {
                className: 'ct-btn ct-btn-ghost',
                onClick: async () => { const ok = await copyText(o.text || ''); setCopied(ok ? '已复制' : '复制失败') },
              }, '复制全文'),
              copied ? h('span', { className: 'ct-metric' }, copied) : null))
          : null,
        // 静态书志折叠：只在「本轮没有活的司数据」时出现（有司节点就不重复列一遍）
        si.length && !bureaus.length
          ? h('div', { className: 'ct-si' },
            h('button', {
              className: 'ct-btn ct-btn-ghost ct-si-toggle',
              onClick: () => setSiOpen(!siOpen),
              title: '本部之下的四司（二十四司之一部）：本轮未下发到司，此处只作制度层级展示',
            },
              h('span', { className: 'ct-talk-caret', 'aria-hidden': 'true' }, siOpen ? '▾' : '▸'),
              '二十四司 · 本部下四司',
              h('span', { className: 'ct-si-total' }, si.map((x) => x.name).join('、'))),
            siOpen
              ? h('div', { className: 'ct-si-list' }, si.map((x) => h('div', { key: x.name, className: 'ct-si-row' },
                h('span', { className: 'ct-si-name' }, x.name),
                h('span', { className: 'ct-si-duty' }, x.duty))))
              : null)
          : null,
        talk && st
          ? h(TalkBlock, { talk, scope: o.scope, canAsk: canTalk, title: talkTitle })
          : null)

      const kids = [card]
      // 「尚书 → 四司」这一步要看得见：一行说明下发给了哪几司
      if (o.siLine) kids.push(h('div', { className: 'ct-si-dispatch' + (o.siFallback ? ' is-fallback' : '') }, o.siLine))
      // 四个司节点：挂在部节点之内（自上而下再退一格），各自带一格里层「朝堂对话」
      bureaus.forEach((b, j) => {
        kids.push(h(OfficeNode, Object.assign({}, b, {
          key: b.scope, depth: (o.depth || 0) + 1, last: j === bureaus.length - 1,
          talk, node: 'bureau', isBureau: true,
        })))
      })
      return h(TreeNode, { depth: o.depth, last: o.last, dashed: o.dashed, gold: o.gold, node: o.node || 'office' }, ...kids)
    }

    /* ── 朝堂问对：分支会话在面板内回话（不跳转） ── */
    function useDialogue(sessionId, runId) {
      const store = React.useRef({})                  // runId:scope → 分支条目（一格一个分支）
      /* 展开过的那几格从落盘里恢复（v0.9.1）：键是 `runId:scope:talk`，scope 自身可能含冒号
         （二十四司是 si:部:司），所以按**最后一个**冒号切 kind。 */
      const [open, setOpen] = React.useState(() => {
        const init = {}
        for (const [k, v] of uiEntries('open', runId + ':')) {
          if (!v) continue
          const rest = k.slice(String(runId).length + 1)
          const i = rest.lastIndexOf(':')
          if (i > 0 && rest.slice(i + 1) === 'talk') init[rest.slice(0, i)] = true
        }
        return init
      })                                               // scope → 是否展开
      const [draft, setDraft] = React.useState({})     // scope → 草稿
      const [busy, setBusy] = React.useState({})       // scope → 递话中
      const [note, setNote] = React.useState({})       // scope → 提示
      const [, setTick] = React.useState(0)
      const bump = () => setTick((t) => t + 1)
      const keyOf = (scope) => runId + ':' + scope
      const entryOf = (scope) => store.current[keyOf(scope)] || null

      const attach = (entry) => {
        const es = entry.binding && entry.binding.eventSource
        if (!es || typeof es.subscribe !== 'function' || entry.unsub) return
        const read = () => {
          try {
            entry.items = pickNew(es.getSnapshot().entries, entry.baseline)
            const snap = entry.binding.session && entry.binding.session.getSnapshot ? entry.binding.session.getSnapshot() : null
            entry.running = !!(snap && snap.running)
          } catch { /* 事件流抖动不该炸面板 */ }
          bump()
        }
        entry.unsub = es.subscribe(read)
        read()
      }

      /* 卸载：退订 + 释放 client 引用；分支会话本身留在会话列表里继续办，不打断 */
      React.useEffect(() => () => {
        for (const k of Object.keys(store.current)) {
          const e = store.current[k]
          try { e.unsub && e.unsub() } catch { /* ignore */ }
          try { e.ref && e.ref.release && e.ref.release() } catch { /* ignore */ }
        }
        store.current = {}
      }, [])

      /* 每格的开关 / 草稿 / 忙碌 / 提示各自独立，互不串台 */
      const patch = (setter) => (scope, v) => setter((prev) => Object.assign({}, prev, { [scope]: typeof v === 'function' ? v(prev[scope]) : v }))
      const setOpenIn = patch(setOpen)
      const setDraftIn = patch(setDraft)
      const setBusyIn = patch(setBusy)
      const setNoteIn = patch(setNote)
      const toggle = (scope) => setOpen((prev) => {
        const next = !prev[scope]
        uiSet('open', keyOf(scope) + ':talk', next, runId)   // 开合落盘（v0.9.1）：刷新后这一格还开着
        return Object.assign({}, prev, { [scope]: next })
      })

      /* 递话：这一格还没开分支就先 fork 一个（文书随行），之后只递问题本身 */
      const ask = async (scope) => {
        const k = keyOf(scope)
        const text = String(draft[scope] || '').trim()
        if (!text && store.current[k]) { setNoteIn(scope, { kind: 'err', msg: '先写下要问的话' }); return }
        setBusyIn(scope, true); setNoteIn(scope, null)
        try {
          let entry = store.current[k]
          if (!entry) {
            entry = await dialogueOpen({ sessionId, runId, scope, question: text })
            store.current[k] = entry
            attach(entry)
            setNoteIn(scope, { kind: 'ok', msg: `已另起分支 ${entry.childId}（文书 ${entry.chars} 字随行）—— 就在这一格回话，不跳转` })
          } else if (text) {
            await dialogueSay(entry, text)
            setNoteIn(scope, { kind: 'ok', msg: `已递入分支 ${entry.childId}` })
          }
          setDraftIn(scope, '')
        } catch (e) {
          setNoteIn(scope, { kind: 'err', msg: String((e && e.message) || e) })
        } finally { setBusyIn(scope, false) }
      }

      const stop = async (scope) => { await dialogueStop(entryOf(scope)); bump() }
      /* 节点只读自己那一格 */
      const stateOf = (scope) => {
        const cur = entryOf(scope)
        return {
          open: !!open[scope], q: draft[scope] || '', busy: !!busy[scope], note: note[scope] || null,
          cur, items: (cur && cur.items) || [], running: !!(cur && cur.running),
        }
      }
      return { stateOf, toggle, setQ: setDraftIn, ask, stop }
    }

    /* ── 节点内的「朝堂对话」：默认收起只占一行；展开就在该节点里往下长 ──
       一个 scope 一块：皇帝那格 scope='all'，三省 / 六部 / 御史台各是自己那块。 */
    function TalkBlock(props) {
      const talk = props.talk
      const scope = props.scope
      const avail = branchAvailability()
      const st = (talk && typeof talk.stateOf === 'function' ? talk.stateOf(scope) : null) || { open: false, items: [], q: '' }
      const cur = st.cur
      const lines = st.items || []
      const canAsk = avail.ok && props.canAsk !== false && !st.busy

      const head = h('div', {
        className: 'ct-talk-hd' + (props.withToggle ? '' : ' is-clickable'),
        onClick: props.withToggle ? undefined : () => talk.toggle(scope),
        title: st.open ? '收起这一格的朝堂对话' : '展开这一格的朝堂对话（就在这个节点里往下长）',
      },
        h('span', { className: 'ct-talk-caret', 'aria-hidden': 'true' }, st.open ? '▾' : '▸'),
        h(Seal, { text: '问' }),
        h('span', { className: 'ct-talk-title' }, props.title || '朝堂对话'),
        h('span', { className: 'ct-talk-sub' }, avail.ok ? '随行「' + scopeLabel(scope) + '」文书，回话就在这一格，不跳转' : avail.why),
        h('span', { className: 'ct-spacer' }),
        cur ? h('span', { className: 'ct-metric' }, '分支 ' + cur.childId) : null,
        lines.length ? h('span', { className: 'ct-metric' }, lines.length + ' 条') : null,
        st.running ? h('span', { className: 'ct-pulse', title: '分支正在办' }) : null,
        props.withToggle
          ? h('button', { className: 'ct-btn ct-btn-ghost', onClick: () => talk.toggle(scope) }, st.open ? '收起' : '展开')
          : null)

      const meta = h('div', { className: 'ct-talk-meta' },
        h('span', null, cur ? '随行文书 ' + cur.chars + ' 字' : '还没开分支：写下第一问，随行「' + scopeLabel(scope) + '」文书'),
        cur ? h('span', null, cur.running ? '分支回话中' : '分支待命') : null,
        cur ? h('span', null, '已递 ' + (cur.asked || 1) + ' 次') : null)

      const log = lines.length
        ? h('div', { className: 'ct-log' }, lines.map((l, i) => h('div', { key: i, className: 'ct-line ct-line-' + l.kind },
          h('span', { className: 'ct-line-who' }, whoOf(l.kind)),
          h('span', { className: 'ct-line-text' }, lineText(l)))))
        : (cur
          ? h('div', { className: 'ct-log' }, h('div', { className: 'ct-line' },
            h('span', { className: 'ct-line-who' }, '对'),
            h('span', { className: 'ct-line-text ct-muted' }, '文书已投喂，等它开口…')))
          : null)

      const input = h('div', { className: 'ct-talk-in' },
        h('textarea', {
          className: 'ct-input', rows: 2, value: st.q, placeholder: '就「' + scopeLabel(scope) + '」问一句（例如：为何封驳），或让它接着办',
          onChange: (e) => talk.setQ(scope, e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) talk.ask(scope) },
        }),
        h('div', { className: 'ct-btns' },
          h('button', { className: 'ct-btn ct-btn-primary', disabled: !canAsk, onClick: () => talk.ask(scope) }, st.busy ? '传达中…' : '递牌子'),
          cur && cur.running
            ? h('button', { className: 'ct-btn ct-btn-danger', onClick: () => talk.stop(scope), title: '止住分支这一轮，会话不散' }, '止')
            : null))

      const body = st.open
        ? h('div', { className: 'ct-talk-bd' }, meta, log, input,
          st.note ? h('div', { className: 'ct-flash ct-flash-' + (st.note.kind === 'ok' ? 'ok' : 'error'), style: { margin: '9px 0 0' } }, st.note.msg) : null,
          h('div', { className: 'ct-talk-hint' }, '分支会话在左侧会话列表里也找得到（标题：朝堂分支）；这一格只是把它的回话就地看着。'))
        : null

      return h('div', { className: 'ct-talk ct-talk-node' + (st.open ? ' is-open' : ''), 'data-scope': scope }, head, body)
    }

    /* ── 二十四司 → 面板节点 ──
       尚书下发的差事（plan）与本司回报（bureaus）合到一格里；四司一个不少：
       尚书没派到的那几司照样列出（「未派差事」+ 尚书的交代理由），二十四司看得见全貌。
       v0.7.0：每司牌上都写**本司差遣**（post/output）——不是空名册，二十四吏各有一件固定承办的事；
       派了差的写差事，没派的写「本场未派」与理由（尚书须逐司交代，见 host 的 unposted）。
       mode：'live'（本轮开了 si，司是承办节点）/ 'static'（未开 si，退回书志折叠）。 ── */
    const SI_STATUS_CN = { running: '承差中', done: '已回报', warn: '带疑', error: '未回报', idle: '未派差事' }
    const siChaishi = (s) => `${s.post || '（未定差遣）'}——${s.output || '（未定交付物）'}`
    function bureauNodes(dept, rec) {
      const plan = {}
      for (const p of (rec && rec.plan) || []) plan[p.si] = p
      const rep = {}
      for (const b of (rec && rec.bureaus) || []) rep[b.name] = b
      const unpost = {}
      for (const u of (rec && rec.unposted) || []) unpost[u.si] = u
      return (SI_BY_DEPT[dept] || []).map((s) => {
        const p = plan[s.name] || null
        const b = rep[s.name] || null
        const u = unpost[s.name] || null
        const status = b ? b.status : (p ? 'running' : 'idle')
        const jobsTxt = p
          ? `## 下发到本司的差事（本司差遣：${siChaishi(s)}）\n· [${(p.orders || []).join('、') || '未标敕令号'}] ${p.task}\n  交付物：${p.deliverable || '—'}\n  验收：${p.acceptance || '—'}`
          : ''
        const repTxt = b ? `\n## 本司回报（${stCn(b.status, SI_STATUS_CN)}${b.conclusion ? ' · ' + b.conclusion : ''}）\n${b.text || b.error || '（无回报）'}` : ''
        return {
          scope: siScopeOf(dept, s.name),
          name: s.name,
          office: s.head,
          rank: s.rank,
          power: '承差',
          // 派了差就写差事；没派的写本司差遣（二十四吏身上都有一件具体的事）
          duty: p ? clip(p.task, 44) : s.post,
          chaishi: s.post,
          dutyLine: `差遣：${siChaishi(s)}｜职掌（唐制）：${s.duty}`,
          status,
          statusText: b ? (b.conclusion || stCn(b.status, SI_STATUS_CN)) : (p ? '候差' : '未派差事'),
          ms: b ? b.ms : null,
          brief: b
            ? clip(b.brief || b.error || '', 150)
            : (p
              ? '待办：' + clip(p.task, 110)
              : `本场未派差事（本司差遣：${s.post}）${u && u.reason ? '——尚书交代：' + clip(u.reason, 90) : '——尚书未逐司交代理由'}`),
          text: [jobsTxt, repTxt].filter(Boolean).join('\n')
            || `## 本司差遣（二十四吏之一）\n· ${s.name}（${s.head}·${s.rank}）\n· 差遣：${siChaishi(s)}\n· 职掌（唐制）：${s.duty}\n\n## 本场未派差事\n${u && u.reason ? `尚书交代：${u.reason}` : '本场尚书未给本司下发差事，也未写明理由。'}`,
          // 弹窗的「差事」档（v0.8.0）：下发到本司的差事 与 本司回报 分开给，便于对着看
          jobs: jobsTxt,
          report: repTxt,
          canBranch: Boolean(b || p),
        }
      })
    }

    /* ── 奏折时间线（v0.4.0，参照 edict 的「五阶段时间线」）：状态流转 + 各段耗时 ── */
    function Timeline(props) {
      const tl = props.timeline || []
      const states = props.states || {}
      if (tl.length < 2) return null
      const items = tl.map((cur, i) => {
        const nextAt = i + 1 < tl.length ? tl[i + 1].at : (props.endedAt || Date.now())
        return { text: cur.text, state: cur.state, ms: Math.max(0, nextAt - cur.at) }
      })
      return h('div', { className: 'ct-timeline' },
        h('span', { className: 'ct-tl-kicker' }, '奏折时间线'),
        items.map((it, i) => h('span', { key: i, className: 'ct-tl', title: it.text },
          h('i', null, (states[it.state] && states[it.state].cn) || it.state || '—'),
          h('b', null, fmtMs(it.ms)))))
    }

    /* ── 官员总览（参照 edict 的「官员总览」）：按角色统计出场 / 平均用时 / 成败 ── */
    function Officials(props) {
      const st = props.stats || {}
      const rows = st.officials || []
      if (!rows.length) return null
      return h('details', { className: 'ct-fold' },
        h('summary', null, `官员总览（${st.runs} 场朝议 · 旨意 ${st.edicts} · 闲谈 ${st.chats} · agent ${st.agents} 人次 · 二十四司承差 ${st.siBureaus} 司）`),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['角色', '出场', '平均用时', '已成', '带疑', '失手'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, rows.map((o) => h('tr', { key: o.role },
            h('td', { style: { whiteSpace: 'nowrap', color: 'var(--c-gold)' } }, o.role),
            h('td', null, String(o.count)), h('td', null, fmtMs(o.avgMs)),
            h('td', null, String(o.done)), h('td', null, String(o.warn)), h('td', null, String(o.error)))))))
    }

    /* ── 旨库（参照 edict 的「旨库」）：九条圣旨模板，一键复制去下旨 ── */
    function Templates(props) {
      const list = props.templates || []
      const [copied, setCopied] = React.useState('')
      if (!list.length) return null
      return h('details', { className: 'ct-fold' },
        h('summary', null, `旨库（${list.length} 条圣旨模板：把占位填好即可下旨）`),
        list.map((t) => h('div', { key: t.id, className: 'ct-tpl' },
          h('div', { className: 'ct-tpl-hd' },
            h('b', null, t.name),
            h('span', { className: 'ct-subtle ct-mono' }, t.id),
            h('span', { className: 'ct-spacer' }),
            h('button', {
              className: 'ct-btn ct-btn-ghost',
              onClick: async () => { const ok = await copyText(t.edict); setCopied(ok ? t.id : '') },
            }, copied === t.id ? '已复制' : '复制圣旨')),
          h('div', { className: 'ct-tpl-edict' }, t.edict),
          h('div', { className: 'ct-tpl-ctx' }, '背景：' + t.context))))
    }

    /* ── 自上而下的树状图（v0.4.0）：干线 / 分叉总线 / 枝叶肘线 ─────────
       与旧版「嵌套卡片列表」的区别：① 干线是一列居中的方牌，牌与牌之间是**箭线**；
       ② 尚书省之下是一条**横总线**，六部各占一列从总线上垂下来（不是各自缩进一格的卡片）；
       ③ 每部之下四司用 ├─/└─ **肘线**挂在部下面（同一个部的一棵树）；
       ④ 御史台走虚线旁支，表示它不属六部、是独立监察线。
       每个方牌右上角两枚极小的「文 / 问」：点它们 → 该节点的文书与朝堂对话在**树下方那一格**展开
       （就地、不跳转、不新开页；同一时刻只有一格展开，收起只占一行）。 ── */
    /* ── 一览条（v0.6.0）：一眼看到全貌——主干八态进度轴 + 六部状态点阵 + 内侍监计度 ──
       放在朝堂图之上、随窗口折行。它不是树的替代，而是「不点开也知道走到哪一步、谁在办、烧了多少」。 */
    function OverviewBar(props) {
      const run = props.run
      const states = props.states || {}
      const cur = run.state || 'Pending'
      const blocked = cur === 'Blocked' || cur === 'Cancelled'
      const curIdx = TRUNK_STATES.indexOf(cur)
      const cp = run.comptroller || null
      const depts = props.depts || []
      const cn = (k) => (states[k] && states[k].cn) || k
      const flow = TRUNK_STATES.map((k, i) => {
        const past = curIdx >= 0 && i < curIdx
        const isCur = i === curIdx
        return h('span', {
          key: k,
          className: 'ct-flow-i' + (isCur ? ' is-cur' : past ? ' is-past' : '') + (isCur && blocked ? ' is-blocked' : ''),
          title: `状态机：${k}${states[k] ? `（${states[k].cn}，主责 ${states[k].who}）` : ''}`,
        }, cn(k))
      })
      if (blocked) flow.push(h('span', { key: 'blocked', className: 'ct-flow-i is-blocked', title: run.stateWhy || '' }, cn(cur)))
      const meterPct = cp ? (cp.budget > 0 ? Math.min(100, Math.round((cp.total / cp.budget) * 100)) : (cp.count ? 100 : 0)) : 0
      const lin = cp && cp.lineage ? cp.lineage : null
      return h('div', { className: 'ct-overview', 'data-overview': run.id },
        h('div', { className: 'ct-flow' }, flow),
        depts.length
          ? h('div', { className: 'ct-dots', title: '六部与御史台：方块颜色 = 该部当前状态' },
            depts.map((d) => h('span', { key: d.name, className: 'ct-dot ' + stCls(d.status), title: `${d.name}：${d.statusText || ''}` }, d.name)))
          : null,
        cp
          ? h('span', { className: 'ct-meter' + (cp.over ? ' is-over' : ((cp.alerts || 0) > 0 ? ' is-warn' : '')), title: (cp.brief || '') + (lin ? `\n重开并账：同旨累计 ${fmtTokens(lin.total)} tokens（含前 ${lin.count} 场）` : '') + '\n内侍监：掌御前用度之数（token 实测，不估算；额度运行中可调、各部立红线，可用额度跌破红线即上奏）' },
            h('span', null, '内侍监'),
            h('span', { className: 'ct-meter-bar' }, h('i', { style: { width: meterPct + '%' } })),
            h('b', null, fmtTokens(cp.total) + (cp.budget > 0 ? ' / ' + fmtTokens(cp.budget) : '')),
            lin ? h('span', { className: 'ct-meter-lin', title: `同一道旨意第 ${lin.count + 1} 场；前 ${lin.count} 场共 ${fmtTokens(Math.max(0, lin.total - (lin.own || 0)))} tokens` }, `同旨 ${fmtTokens(lin.total)}`) : null,
            (cp.alerts || 0) > 0 ? h('span', { className: 'ct-meter-alert', title: `内侍监奏 ${cp.alerts} 条：可用额度跌破红线（点内侍监那枚方牌的「计度 · 可调」看全部）` }, `奏 ${cp.alerts}`) : null,
            cp.over ? h('span', null, '· 已告匮') : (cp.count ? null : h('span', null, '· 未采到')))
          : null)
    }

    function ChartBox(props) {
      const o = props
      const talk = o.talk
      const st = talk && typeof talk.stateOf === 'function' ? talk.stateOf(o.scope) : null
      const stop = (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation() }
      return h('div', {
        className: 'ct-box ' + stCls(o.status) + (o.selected ? ' is-sel' : '') + (o.side ? ' is-side' : '') + (o.leaf ? ' is-leaf' : '') + (o.servant ? ' is-servant' : ''),
        'data-scope': o.scope,
        'data-kind': o.leaf ? 'bureau' : (o.kind || 'office'),
        title: o.brief || '',
        onClick: (e) => { stop(e); o.onPick && o.onPick(o.scope, 'doc') },
      },
        o.tip ? h('span', { className: 'ct-box-tip' }, o.tip) : null,
        o.office ? h('span', { className: 'ct-box-office' }, o.office, o.rank ? h('u', null, o.rank) : null) : null,
        h('span', { className: 'ct-box-name' }, o.name),
        // 司叶子窄（~110px），职权行被 CSS 隐去；差遣单独一行小字（v0.7.0：二十四吏牌面上要看得见自己那件差事）
        o.leaf && o.chaishi ? h('span', { className: 'ct-leaf-duty', title: o.dutyLine || '' }, o.chaishi) : null,
        o.power ? h('span', { className: 'ct-box-power' }, o.power, o.duty ? ' · ' + o.duty : '') : null,
        o.note ? h('span', { className: 'ct-box-note', title: o.brief || '' }, o.note) : null,
        h('span', { className: 'ct-box-ft' },
          h(Label, { text: o.statusText || stCn(o.status, o.statusTable), status: o.status }),
          o.ms != null ? h('span', { className: 'ct-box-ms' }, fmtMs(o.ms)) : null,
          // 长线徽（v0.8.0）：这一格背后有没有一位在朝的常任 agent，牌面上直接看得见
          o.crew ? h('span', { className: 'ct-crew' + (o.crew.alive ? ' is-live' : ' is-off'), title: o.crew.alive ? `长线子 agent 在朝：${o.crew.sessionId}（已办 ${o.crew.turns} 轮）——点牌子弹窗可直接问它本人` : '长线子 agent 已退班（散场后释放会话）' }, o.crew.alive ? `${o.crew.turns}轮` : '退班') : null),
        h('span', { className: 'ct-box-ctl' },
          o.text ? h('button', { className: 'ct-mini', title: '调出该节点弹窗（文书）', onClick: (e) => { stop(e); o.onPick && o.onPick(o.scope, 'doc') } }, '文') : null,
          o.canTalk ? h('button', { className: 'ct-mini', title: '调出该节点弹窗（问对：直连在朝的长线 agent）', onClick: (e) => { stop(e); o.onPick && o.onPick(o.scope, 'talk') } }, '问') : null,
          st && st.open ? h('span', { className: 'ct-mini is-on', title: '该格朝堂对话已展开' }, '●') : null))
    }

    /** 干线：皇帝 → 太子 → 中书省 → 门下省 → 尚书省（居中一列，箭头相连） */
    function ChartTrunk(props) {
      const nodes = props.nodes || []
      const out = []
      nodes.forEach((n, i) => {
        out.push(h(ChartBox, Object.assign({}, n, {
          key: n.scope, talk: props.talk, onPick: props.onPick, selected: props.selected === n.scope, kind: n.kind || 'trunk',
        })))
        if (i < nodes.length - 1) out.push(h('i', { key: 'v' + i, className: 'ct-vlink', 'aria-hidden': 'true' }))
      })
      return h('div', { className: 'ct-chart-trunk' }, ...out)
    }

    /** 分叉行：尚书省之下横总线，每列一个部；部下挂四司（枝） */
    function ChartRow(props) {
      return h('div', { className: 'ct-chart-row' }, (props.cols || []).map((c) => h('div', {
        key: c.scope,
        className: 'ct-chart-col' + (c.side ? ' is-side' : ''),
        'data-col': c.scope,
      },
        c.colTag ? h('span', { className: 'ct-col-tag' }, c.colTag) : null,
        h(ChartBox, Object.assign({}, c, { talk: props.talk, onPick: props.onPick, selected: props.selected === c.scope })),
        (c.leaves || []).length
          ? h('div', { className: 'ct-leaves' }, c.leaves.map((lf, i) => h('div', {
            key: lf.scope, className: 'ct-leafwrap' + (i === c.leaves.length - 1 ? ' is-last' : ''),
          }, h(ChartBox, Object.assign({}, lf, {
            talk: props.talk, onPick: props.onPick, selected: props.selected === lf.scope, leaf: true,
          })))))
          : null)))
    }

    /* ── 节点弹窗（v0.8.0，用户口径「点击调出对应弹窗」）────────────────────
       点树上任一节点（或它右上角的「文 / 问」）→ **就地弹窗**，三档：
         · 文书：该节点本轮的全部材料（敕草 / 涂归 / 差事 / 回报 / 按劾 / 奏疏原文）
         · 差事：二十四司专属——本司差遣、下发到本司的差事、本司回报
         · 问对：长线子 agent 直连（问当事人本人）；已退班或本节点没派人时退回分支问对
       弹窗是「就地」的另一半：不跳转、不新开页，但把这一节点的材料一次给全。
       ESC / 点遮罩 / 「✕ 关闭」皆可收。 ── */

    /** 长线问对面板：直连该节点的常任 agent（它记得自己的差事与回报，不必重述文书）。 */
    function CrewPanel(props) {
      const crew = props.crew || {}
      const ct = useCrewTalk(props.runId, props.scope)
      const [q, setQ] = React.useState('')
      const lines = ct.items || []
      const alive = Boolean(crew.alive)
      return h('div', { className: 'ct-crewbox' + (alive ? '' : ' is-off') },
        h('div', { className: 'ct-crewbox-hd' },
          h(Seal, { text: '问' }),
          h('b', null, crew.label || props.scope),
          h('span', { className: 'ct-crew' + (alive ? ' is-live' : ' is-off') }, alive ? `在朝 · 已办 ${crew.turns || 0} 轮` : '已退班'),
          crew.sessionId ? h('span', { className: 'ct-mono' }, String(crew.sessionId).slice(0, 18)) : null,
          h('span', { className: 'ct-spacer' }),
          h('span', { className: 'ct-metric' }, '问的是当事人本人：它自己领的差事、交的回报都在上下文里，不必重述文书')),
        h('div', { className: 'ct-talk-bd' },
          lines.length
            ? h('div', { className: 'ct-log' }, lines.map((l, i) => h('div', { key: i, className: 'ct-line ct-line-' + (l.kind === 'ask' ? 'ask' : 'reply') },
              h('span', { className: 'ct-line-who' }, l.kind === 'ask' ? '朕' : '对'),
              h('span', { className: 'ct-line-text' }, l.text),
              l.meta ? h('span', { className: 'ct-line-meta' }, l.meta) : null)))
            : h('div', { className: 'ct-muted', style: { fontSize: '12px' } }, '还没问过——写下第一问，直递这位承办官。'),
          h('div', { className: 'ct-talk-in' },
            h('textarea', {
              className: 'ct-input', rows: 2, value: q,
              placeholder: '就本节点问一句（例如：为何封驳 / 这条回报的依据是什么 / 接着办第二步）',
              onChange: (e) => setQ(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ct.ask(q).then(() => setQ('')) },
            }),
            h('div', { className: 'ct-btns' },
              h('button', { className: 'ct-btn ct-btn-primary', disabled: ct.busy || !alive, onClick: () => ct.ask(q).then(() => setQ('')) }, ct.busy ? '候对中…' : '递话'),
              ct.busy ? h('span', { className: 'ct-pulse' }) : null)),
          ct.note ? h('div', { className: 'ct-flash ct-flash-error', style: { margin: '9px 0 0' } }, ct.note.msg) : null,
          h('div', { className: 'ct-talk-hint' }, '问答只留在本弹窗；节点上那位 agent 一直都在，直到「退朝」散场时统一退班。')))
    }

    /* ── 内侍监计度（v0.9.0）：额度可调 + 各部红线 + 上奏 ────────────────────
       用户口径三件事，这一格就是那三件事的面：
         ① 改限额（运行中加/减；快捷 +10万 / ×1.5 / ×2 / 撤限额）；
         ② 逐部改 token 分额与**红线**（可用额度跌破红线即上奏）；
         ③ 看奏本（内侍监奏：谁跌破、余多少、红线多少）。
       调额后 host 会按新额度重新勘合一次，跌破即上奏——奏本也进 run.alerts 与奏折阁旁的 alerts/。 */
    function LedgerPanel(props) {
      const cp = props.cp || {}
      const run = props.run || {}
      const rows = cp.depts || []
      const alerts = run.alerts || []
      const names = props.depts || []
      // 全量奏本条数（v0.9.0 修）：快照列表按末 6 条截断，但「共 N 条」要报全量
      const alertsTotal = Number.isFinite(cp.alertsTotal) ? cp.alertsTotal
        : (Number.isFinite(cp.alerts) ? cp.alerts : alerts.length)
      const runRed = Number(cp.redline) || 0
      const runBad = cp.budget > 0 && runRed > 0 && cp.remain !== null && cp.remain !== undefined && cp.remain <= runRed
      const [budget, setBudget] = React.useState(String(cp.budget || 0))
      const [draft, setDraft] = React.useState({})
      const [note, setNote] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      // 「看全部奏本」（v0.9.0 修，审计抓到的口径差）：快照只带末 6 条，全量在 /court/api/alerts
      const [more, setMore] = React.useState(null)
      const loadMore = () => {
        setNote('取全部奏本…')
        fetch(API + '/alerts?id=' + encodeURIComponent(String(run.id)), { headers: { accept: 'application/json' } })
          .then((r) => r.json())
          .then((j) => {
            if (!j || !j.ok) throw new Error((j && j.error) || '空回执')
            setMore(j.alerts || [])
            setNote(`已取回全部 ${(j.alerts || []).length} 条奏本`)
          })
          .catch((e) => setNote('取奏本失败：' + ((e && e.message) || e)))
      }
      const rowOf = (name) => rows.filter((r) => r.dept === name)[0]
        || { dept: name, used: 0, quota: 0, remain: null, redline: 0, breach: false, exhausted: false }
      const cell = (name, kind) => {
        const d = draft[name]
        if (d && d[kind] !== undefined) return d[kind]
        const row = rowOf(name)
        return row[kind] ? String(row[kind]) : ''
      }
      const setCell = (name, kind, v) => setDraft((d) => {
        const one = Object.assign({}, d[name])
        one[kind] = v
        return Object.assign({}, d, { [name]: one })
      })
      const send = (opts, msg) => {
        setBusy(true)
        setNote('候内侍监勘合…')
        adjustBudget(run.id, opts)
          .then((j) => {
            const fired = (j && j.fired) || []
            setNote(`${msg}：限额 ${fmtTokens((j && j.budget) || 0)}（已用 ${fmtTokens(cp.total || 0)}）`
              + (fired.length ? `；内侍监奏 ${fired.length} 条——${fired[0]}` : '')
              + (j && j.stopped ? '；已用超过新限额：依制停派新差事（「可续办的叫停」，文书都保留）' : ''))
            props.onRefresh && props.onRefresh()
          })
          .catch((e) => setNote('调额失败：' + ((e && e.message) || e)))
          .then(() => setBusy(false))
      }
      const quick = (v, msg) => send({ tokenBudget: v }, msg)
      return h('div', { className: 'ct-ledger', 'data-ledger': run.id },
        h('div', { className: 'ct-kv' },
          h('span', { className: 'ct-kv-gold' }, '本场限额 ', h('b', null, cp.budget > 0 ? fmtTokens(cp.budget) : '未设（只计度不禁支）')),
          h('span', null, '已用 ', h('b', null, fmtTokens(cp.total || 0))),
          h('span', null, '可用 ', h('b', null, cp.budget > 0 ? fmtTokens(Math.max(0, cp.remain === null ? 0 : cp.remain)) : '—')),
          cp.redline > 0
            ? h('span', { className: (cp.remain !== null && cp.remain <= cp.redline) ? 'ct-kv-red' : '' }, '御前红线 ', h('b', null, fmtTokens(cp.redline)))
            : null,
          cp.over ? h('span', { className: 'ct-kv-red' }, '已告匮') : null,
          (cp.adjusts || []).length ? h('span', { className: 'ct-muted' }, `调额 ${(cp.adjusts || []).length} 次`) : null),
        h('div', { className: 'ct-budget-ctl' },
          h('span', { className: 'ct-metric' }, '调额'),
          h('input', {
            className: 'ct-input ct-input-num', type: 'number', min: 0, step: 100000, value: budget,
            title: '本场 token 限额（0 = 撤掉限额、只计度不禁支）',
            onChange: (e) => setBudget(e.target.value),
          }),
          h('button', { className: 'ct-btn ct-btn-primary', disabled: busy, onClick: () => quick(Number(budget) || 0, '已奉旨定限额') }, '定'),
          // 「+10万」的语义要跟文案对得上（v0.9.0 修，审计抓到的文案不符）：
          // 没设限额时以「已用 +10 万」为起点，设了限额就在原限额上加 10 万——两种情况都如实回话。
          h('button', {
            className: 'ct-btn', disabled: busy,
            title: '本场限额 +10 万（未设限额时先按「已用 +10 万」立一条）',
            onClick: () => {
              const next = cp.budget > 0 ? cp.budget + 100000 : (cp.total || 0) + 100000
              return quick(Math.max(1, next), cp.budget > 0 ? '已加额 10 万' : '未设限额，已按「已用 +10 万」立限')
            },
          }, '+10万'),
          h('button', { className: 'ct-btn', disabled: busy, onClick: () => quick(Math.max(1, Math.round(((cp.budget || cp.total || 1)) * 1.5)), '已按 1.5 倍加额') }, '×1.5'),
          h('button', { className: 'ct-btn', disabled: busy, onClick: () => quick(Math.max(1, (cp.budget || cp.total || 1) * 2), '已按 2 倍加额') }, '×2'),
          h('button', { className: 'ct-btn ct-btn-ghost', disabled: busy, onClick: () => quick(0, '已撤限额'), title: '撤掉限额：只计度不禁支（到限额不再叫停）' }, '撤限额')),
        h('div', { className: 'ct-ledger-hd' }, '各部 token 红线（可用额度跌破红线即上奏；分额用尽则该部不再派新差事）'),
        h('div', { className: 'ct-ledger-tb' },
          h('div', { className: 'ct-ledger-row is-head' },
            h('span', null, '部'), h('span', null, '已用'), h('span', null, '分额'), h('span', null, '可用'),
            h('span', null, '红线'), h('span', null, '状态'), h('span', null, '')),
          (names || []).map((name) => {
            const row = rowOf(name)
            const bad = row.breach || row.exhausted
            return h('div', { key: name, className: 'ct-ledger-row' + (bad ? ' is-breach' : ''), 'data-dept': name },
              h('span', { className: 'ct-ledger-dept' }, name),
              h('span', null, fmtTokens(row.used || 0)),
              h('span', null, h('input', {
                className: 'ct-input ct-input-num', type: 'number', min: 0, step: 50000, value: cell(name, 'quota'), placeholder: '不设',
                title: `${name}的 token 分额（留空/0=不设：与全场共用御前限额）`,
                onChange: (e) => setCell(name, 'quota', e.target.value),
              })),
              h('span', null, row.remain === null ? '—' : fmtTokens(Math.max(0, row.remain))),
              h('span', null, h('input', {
                className: 'ct-input ct-input-num', type: 'number', min: 0, step: 10000, value: cell(name, 'redline'), placeholder: '不设',
                title: `${name}的红线：可用额度跌破它即上奏皇帝与内侍监（只奏不停）`,
                onChange: (e) => setCell(name, 'redline', e.target.value),
              })),
              h('span', null, row.exhausted ? '分额已尽' : (row.breach ? '跌破红线' : '—')),
              h('span', null, h('button', {
                className: 'ct-btn ct-btn-ghost', disabled: busy,
                title: `存下${name}的分额与红线（留空/0 = 撤掉该条）`,
                onClick: () => send(
                  { quotas: { [name]: Number(cell(name, 'quota')) || 0 }, redlines: { [name]: Number(cell(name, 'redline')) || 0 } },
                  `${name}的分额/红线已改`),
              }, '存')))
          }),
          /* 御前行（v0.9.0 修，审计抓到「面板 _run 只读」）：御前余量红线原先只看不能改，
             而工具与路由都支持——补齐这一格，面板与两条入口才逐字段对齐。 */
          h('div', { className: 'ct-ledger-row is-run' + (runBad ? ' is-breach' : ''), 'data-dept': '_run' },
            h('span', { className: 'ct-ledger-dept', title: '御前（全场）' }, '御前'),
            h('span', null, fmtTokens(cp.total || 0)),
            h('span', { className: 'ct-muted', title: '御前没有分额（分额是部级的）：可用 = 本场限额 − 全场已用' }, '—'),
            h('span', null, cp.budget > 0 ? fmtTokens(Math.max(0, cp.remain === null ? 0 : cp.remain)) : '未设限额'),
            h('span', null, h('input', {
              className: 'ct-input ct-input-num', type: 'number', min: 0, step: 100000, value: cell('_run', 'redline'), placeholder: '不设',
              title: '御前余量红线：本场可用额度跌破它即上奏（需先有本场限额才判得出；只奏不停）',
              onChange: (e) => setCell('_run', 'redline', e.target.value),
            })),
            h('span', null, cp.budget > 0 ? (runBad ? '跌破红线' : '—') : '未设限额'),
            h('span', null, h('button', {
              className: 'ct-btn ct-btn-ghost', disabled: busy,
              title: '存下御前余量红线（留空/0 = 撤掉该条）',
              onClick: () => send({ redlines: { _run: Number(cell('_run', 'redline')) || 0 } }, '御前余量红线已改'),
            }, '存')))),
        alerts.length
          ? h('div', null,
            h('div', { className: 'ct-ledger-hd' },
              `内侍监奏（共 ${alertsTotal} 条，已上奏皇帝；奏本另存 alerts/）`,
              alertsTotal > alerts.length ? h('button', { className: 'ct-btn ct-btn-ghost', disabled: busy, style: { marginLeft: '8px' }, onClick: loadMore, title: '快照只带末 6 条：向 /court/api/alerts 取全量' }, `看全部 ${alertsTotal} 条`) : null),
            (more || alerts).slice(-6).reverse().map((a, i) => h('div', { key: i, className: 'ct-alert-line' + (a.kind === 'quota' ? ' is-quota' : '') },
              h('span', { className: 'ct-alert-tag' }, a.kind === 'quota' ? '止' : '奏'),
              h('span', null, a.text))))
          : h('div', { className: 'ct-muted', style: { fontSize: '12px', marginTop: '9px' } }, '尚无内侍监奏：可用额度都在红线之上。'),
        h('div', { className: 'ct-talk-hint' }, '调额后内侍监会按新额度**重新勘合**一次（跌破红线即上奏）；红线只奏不停，某部**分额用尽**才停它——不再给该部派新差事，其余各部照办。'),
        note ? h('div', { className: 'ct-flash ct-flash-warn', style: { margin: '9px 0 0' } }, note) : null)
    }

    function NodeModal(props) {
      const o = props.node
      const talk = props.talk
      const crew = props.crew || null
      const [tab, setTab] = React.useState(props.tab === 'talk' ? 'talk' : (props.tab === 'duty' && o && o.chaishi ? 'duty' : (props.tab === 'budget' && o && o.scope === 'neishijian' ? 'budget' : 'doc')))
      const [copied, setCopied] = React.useState('')
      React.useEffect(() => {
        const onKey = (e) => { if (e && e.key === 'Escape' && props.onClose) props.onClose() }
        try { window.addEventListener('keydown', onKey) } catch { /* 无 window（预览/测试）时忽略 */ }
        return () => { try { window.removeEventListener('keydown', onKey) } catch { /* ignore */ } }
      }, [])
      if (!o) return null
      const alive = Boolean(crew && crew.alive)
      const tabs = [{ id: 'doc', label: '文书' }]
      // 内侍监专属（v0.9.0）：计度——额度可调、各部红线、奏本
      if (o.scope === 'neishijian') tabs.push({ id: 'budget', label: '计度 · 可调' })
      if (o.chaishi) tabs.push({ id: 'duty', label: '差事' })
      tabs.push({ id: 'talk', label: '问对' + (alive ? ' · 直连在朝 agent' : '') })
      const facts = h('div', { className: 'ct-kv' },
        o.office ? h('span', { className: 'ct-kv-gold' }, '官称 ', h('b', null, o.office + (o.rank ? ' · ' + o.rank : ''))) : null,
        h('span', null, '状态 ', h('b', null, o.statusText || stCn(o.status, o.statusTable))),
        o.ms != null ? h('span', null, '用时 ', h('b', null, fmtMs(o.ms))) : null,
        o.chaishi ? h('span', { className: 'ct-kv-gold' }, '差遣 ', h('b', null, o.chaishi)) : null,
        crew
          ? h('span', { className: alive ? 'ct-kv-gold' : 'ct-kv-red' }, '长线子 agent ', h('b', null, alive ? `在朝 · 已办 ${crew.turns || 0} 轮` : '已退班（会话释放）'))
          : null)
      const body = tab === 'talk'
        ? (alive
          ? h(CrewPanel, { runId: props.runId, scope: o.scope, crew })
          : h('div', null,
            h('div', { className: 'ct-crewbox is-off' },
              h('div', { className: 'ct-crewbox-hd' },
                h(Seal, { text: '退' }),
                h('b', null, crew ? '这位已退班' : '本节点本场没有长线 agent'),
                h('span', null, crew
                  ? '散场时长线 agent 一律退班（会话已释放）——文书仍在，随时可翻；散朝不可续办（永久终止），要接着办请「重开」（照原旨另起一场）。'
                  : '本场未开长线口径，或该节点本场没派人——改用下面的分支问对（随行文书另起一个人）。'))),
            talk ? h(TalkBlock, { talk, scope: o.scope, canAsk: props.canAsk !== false, title: '分支问对 · ' + o.name }) : null))
        : (tab === 'budget' && o.scope === 'neishijian'
          ? h(LedgerPanel, { run: props.run, cp: props.cp || {}, depts: props.deptNames || [], onRefresh: props.onRefresh })
          : (tab === 'duty'
          ? h('div', null,
            h('div', { className: 'ct-kv' },
              h('span', { className: 'ct-kv-gold' }, '本司差遣 ', h('b', null, o.chaishi || '（未定）')),
              o.dutyLine ? h('span', null, o.dutyLine) : null),
            h('pre', { className: 'ct-pre ct-pre-gold' }, o.jobs || '（本场未给本司下发差事）'),
            o.report ? h('pre', { className: 'ct-pre' }, o.report) : null)
          : (o.text
            ? h('pre', { className: 'ct-pre ct-pre-gold' }, o.text)
            : h('div', { className: 'ct-muted', style: { fontSize: '12px' } }, '（该节点本轮没有文书）'))))
      return h('div', {
        className: 'ct-mask',
        onClick: (e) => { if (e.target === e.currentTarget && props.onClose) props.onClose() },
      },
        h('div', { className: 'ct-modal', 'data-modal': o.scope, role: 'dialog', 'aria-label': o.name },
          h('div', { className: 'ct-modal-hd' },
            h(Seal, { text: o.seal || '览', big: true }),
            o.office ? h('span', { className: 'ct-rank' }, o.office, o.rank ? h('u', null, o.rank) : null) : null,
            h('span', { className: 'ct-modal-name' }, o.name),
            h(Label, { text: o.statusText || stCn(o.status, o.statusTable), status: o.status }),
            o.ms != null ? h('span', { className: 'ct-metric' }, '用时 ' + fmtMs(o.ms)) : null,
            crew ? h('span', { className: 'ct-crew' + (alive ? ' is-live' : ' is-off') }, alive ? `长线在朝 · ${crew.turns || 0} 轮` : '长线已退班') : null,
            h('span', { className: 'ct-spacer' }),
            h('button', { className: 'ct-btn ct-btn-ghost', onClick: () => props.onClose && props.onClose(), title: '关闭弹窗（Esc）' }, '✕ 关闭')),
          h('div', { className: 'ct-modal-tabs' }, tabs.map((t) => h('button', {
            key: t.id, className: 'ct-tab' + (tab === t.id ? ' is-on' : ''), onClick: () => setTab(t.id), title: t.id === 'talk' ? '问对：直连该节点的长线子 agent' : '',
          }, t.label))),
          h('div', { className: 'ct-modal-bd' }, facts, body),
          h('div', { className: 'ct-modal-ft' },
            h('button', {
              className: 'ct-btn ct-btn-ghost',
              onClick: async () => { const ok = await copyText(o.text || ''); setCopied(ok ? '已复制该节点文书' : '复制失败') },
            }, '复制全文'),
            copied ? h('span', { className: 'ct-metric' }, copied) : null,
            h('span', { className: 'ct-spacer' }),
            h('span', { className: 'ct-metric' }, '节点 ' + o.scope + (crew && crew.sessionId ? '｜长线 agent ' + String(crew.sessionId).slice(0, 12) : '')))))
    }

    /** 树下方那一格（保留）：未弹窗时的提示条；弹窗打开时它就是弹窗本身。 */
    function NodeDetail(props) {
      const o = props.node
      if (!o) {
        return h('div', { className: 'ct-detail is-empty' },
          '点树上任一节点（或它右上角的「文 / 问」）→ 就地弹窗看该节点的文书 / 差事 / 问对；不跳转、不新开页。')
      }
      return h('div', { className: 'ct-detail', 'data-detail': o.scope },
        h('div', { className: 'ct-detail-hd' },
          h(Seal, { text: o.seal || '览' }),
          o.office ? h('span', { className: 'ct-rank' }, o.office, o.rank ? h('u', null, o.rank) : null) : null,
          h('span', { className: 'ct-detail-name' }, o.name),
          h(Label, { text: o.statusText || stCn(o.status, o.statusTable), status: o.status }),
          h('span', { className: 'ct-spacer' }),
          h('button', { className: 'ct-btn ct-btn-primary', onClick: () => props.onOpen && props.onOpen(o.scope, 'doc') }, '调出弹窗'),
          h('button', { className: 'ct-btn ct-btn-ghost', onClick: () => props.onClose && props.onClose() }, '收起这一格')))
    }

    /* ── 一场朝议 = 一棵树 ── */
    function RunCard(props) {
      const run = props.run
      const full = props.full
      const sessionId = props.sessionId || null
      const d = useDialogue(sessionId, run.id)
      const verdict = (run.reviews || [])[run.reviews.length - 1]
      const live = run.status === 'running'
      // 退朝即散场（v0.6.0）：终态后这一场自动收场——树默认收起，只留一栏散场条
      const disbanded = run.scene === 'disbanded'
      const cp = run.comptroller || null
      /* 置顶那一卷（v0.9.3，用户口径「新对话的树固定在最上方」）：列表第一场＝当朝——
         默认不折、朝堂图默认展开，且树提到整卷最前面：不必点、不必找、不必滚。 */
      const pinned = Boolean(props.pinned)
      /* 总开关（v0.11.0）：关闭态下「办学」类按钮（问对/续办/重开）置灰——host 也会拒，
         但按钮先说话，用户不必点一下才知道。叫停/退朝是善后，关闭态照旧可用。 */
      const courtOff = props.enabled === false
      const storedChart = uiGet('chart', run.id)
      const [showChart, setShowChart] = React.useState(() => (storedChart === null ? chartDefaultOf(run, pinned) : storedChart === true))
      const [ctlNote, setCtlNote] = React.useState('')
      const [sel, setSel] = React.useState(() => { const s = uiGet('sel', run.id); return typeof s === 'string' && s ? s : null })   // 树上被选中的节点（高亮；同时是弹窗那一个）
      /* 开合落盘（v0.9.1）：这三个开关都记一笔——刷新页面不再回到默认。
         props.folded 显式给定时是测试/预览的口径，那种情况下不落盘（别把夹具的态写成用户的态）。 */
      const chartTo = (v) => { setShowChart(v); uiSet('chart', run.id, v, run.id) }
      const selTo = (scope) => { setSel(scope); uiSet('sel', run.id, scope || null, run.id) }
      // 弹窗（v0.8.0）：{ scope, tab }——点节点/「文」「问」即调出；Esc、遮罩、✕ 皆可收
      const [modal, setModal] = React.useState(null)
      // 弹窗（v0.8.0）：{ scope, tab }——点节点/「文」「问」即调出；Esc、遮罩、✕ 皆可收。
      // v0.9.0 修（真机截图现形）：早先这里把「不是 talk 的一律当 doc」，于是案卷红条上
      // 的「调额 / 看奏」按了之后落在「文书」档——计度档根本打不开。「budget」要原样透传。
      const openModal = (scope, tab) => setModal({
        scope,
        tab: tab === 'talk' ? 'talk' : (tab === 'budget' ? 'budget' : 'doc'),
        at: Date.now(),
      })
      /* 退朝的朝议整体折叠（v0.8.0，用户口径）：退朝/散场/中止/存档默认收成一栏（只留案卷头一行），
         点在办/叫停的仍展开。用户在面板上的开合自己说了算；退朝那一刻自动折起来。
         v0.9.1：**用户点过的那一下要落盘**——没记过才用默认（退休态折、在办的不折）。 */
      const storedFold = uiGet('fold', run.id)
      const [folded, setFolded] = React.useState(props.folded === undefined ? (storedFold === null ? foldDefaultOf(run, pinned) : Boolean(storedFold)) : Boolean(props.folded))
      const foldTo = (v) => { setFolded(v); if (props.folded === undefined) uiSet('fold', run.id, v, run.id) }
      const wasActive = React.useRef(live || run.status === 'stopped')
      React.useEffect(() => {
        const activeNow = live || run.status === 'stopped'
        if (wasActive.current && !activeNow) foldTo(true)   // 点「退朝」→ 当场收成一栏（并且记住）
        wasActive.current = activeNow
      }, [live, run.status])
      /* 叫停 / 续办 / 重开 / 退朝：与 court_control 工具同一条 host 路由。
         退朝（v0.8.0）= 中止 + 当场散场 + 长线子 agent 退班（释放会话）。 */
      const act = (action) => {
        if (action === 'dismiss') {
          setCtlNote('退朝中…（退朝即散场：长线子 agent 一律退班）')
          dismiss(run.id).then((j) => {
            const n = j && j.released
            setCtlNote(`已退朝散场：官员退班${n ? `（${n} 名长线 agent 已释放会话）` : ''}；文书、按劾与奏折阁存档一律保留`)
            props.onRefresh && props.onRefresh()
          }).catch((e) => setCtlNote('退朝失败：' + ((e && e.message) || e)))
          return
        }
        // 内侍监告匮而止的场次：续办必须先加限（按已用翻倍），否则 host 会如实驳回「一续就再停」
        const over = Boolean(cp && cp.over)
        const budget = action === 'resume' && over ? Math.max((cp.total || 0) * 2, (cp.budget || 0) + 1) : undefined
        setCtlNote(action === 'stop' ? '叫停中…' : (action === 'reopen' ? '重开中…（照原旨另起一场）' : (budget ? `续办中…（内侍监加限至 ${fmtTokens(budget)}）` : '续办中…')))
        control(run.id, action, budget)
          .then((j) => {
            if (action === 'stop') setCtlNote('已叫停：已产出的部分保留，点「续办」接着办')
            else if (action === 'reopen') setCtlNote('已重开：' + ((j && j.id) || '新一场') + '（自 ' + run.id + '；原场存档不动，内侍监并账）')
            else setCtlNote(budget ? `已续办：内侍监限额加至 ${fmtTokens(budget)} tokens，正在补办没完成的部分` : '已续办：正在补办没完成的部分')
            props.onRefresh && props.onRefresh()
          })
          .catch((e) => setCtlNote('操作失败：' + ((e && e.message) || e)))
      }

      /* 三省状态 */
      const drafts = (run.drafts || []).filter((x) => !x.merged)
      const merged = (run.drafts || []).filter((x) => x.merged)
      const lastDraft = drafts[drafts.length - 1]
      const draftText = drafts.map((x, i) => `### 第 ${i + 1} 稿（${fmtMs(x.ms)}）\n${x.text || x.brief || '（无）'}`).join('\n\n')
        + (merged.length ? '\n\n### 并稿\n' + merged.map((x) => x.text || x.brief || '').join('\n') : '')
      const zsStatus = run.status === 'rejected' ? 'rejected' : (drafts.length ? (run.phase && String(run.phase).includes('中书') ? 'running' : 'done') : 'idle')

      const reviews = run.reviews || []
      const lastRev = reviews[reviews.length - 1]
      const revText = reviews.map((r) => {
        const L = [`### 第 ${r.round} 轮 · ${r.accept ? '准奏' : '封驳'}（${fmtMs(r.ms)}）`, r.reason || '（无理由）']
        if (r.opinions && r.opinions.length) L.push('涂归意见：', ...r.opinions.map((s, i) => `${i + 1}. ${s}`))
        if (r.concur && r.concur.length) L.push('附议：', ...r.concur.map((s, i) => `${i + 1}. ${s}`))
        return L.join('\n')
      }).join('\n\n')
      const mxStatus = !reviews.length ? 'idle'
        : (run.phase && String(run.phase).includes('门下') ? 'running' : (lastRev.accept ? 'done' : 'rejected'))

      const orders = run.orders || []
      const memorial = run.memorial
      const tri = run.triage || null
      const states = props.states || {}
      const sscStatus = !orders.length ? 'idle'
        : (run.phase && (String(run.phase).includes('尚书') || String(run.phase).includes('派工') || String(run.phase).includes('台省') || String(run.phase).includes('收官')) ? 'running'
          : (memorial && memorial.status === 'error' ? 'error' : 'done'))
      const ssText = [
        orders.length ? `## 敕令分派（${orders.length} 条）\n` + orders.map((o) => `· [${o.id}] ${o.ministry}：${o.task}\n  交付物：${o.deliverable || '—'}\n  验收：${o.acceptance || '—'}`).join('\n') : '',
        memorial ? `\n## 奏疏${run.reconcile ? '（都省收官终稿）' : ''}\n` + textOf(memorial) : '',
        (run.notes || []).length ? '\n## 都省注记\n' + run.notes.map((n) => '· ' + n).join('\n') : '',
      ].filter(Boolean).join('\n')

      /* ── 节点数据（树的一枚方牌 = 一条记录这里建一次） ── */
      const censor = run.censor
      const tzStatus = !tri ? 'idle'
        : (tri.kind === 'chat' ? 'done' : (run.state === 'Taizi' ? 'running' : 'done'))
      const tzText = tri
        ? [
          `太子分拣：${tri.kind === 'chat' ? '闲谈（不必开朝）' : '旨意'}｜${tri.reason || '无理由'}`,
          tri.title ? `标题：${tri.title}` : '',
          tri.urgency && tri.urgency !== 'normal' ? `紧急度：${tri.urgency}` : '',
          tri.edict ? `\n【规范化圣旨】\n${tri.edict}` : '',
          tri.acceptance && tri.acceptance.length ? `\n【验收口径】\n${tri.acceptance.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
          tri.reply ? `\n【直接回复】\n${tri.reply}` : '',
          run.triageText ? `\n【分拣原文】\n${run.triageText}` : '',
        ].filter(Boolean).join('\n')
        : ''
      /* 长线子 agent（v0.8.0）：键=节点 scope，值={label, sessionId, turns, alive}。
         方牌上的「在朝 · n 轮」徽与弹窗里的直连问对都吃它。 */
      const crewsByScope = {}
      for (const c of run.crews || []) crewsByScope[c.key] = c
      const box = (o) => Object.assign({
        canTalk: true, text: '', brief: '', statusText: '', ms: null, crew: null,
      }, o, { crew: crewsByScope[o.scope] || null })

      const byName = {}
      for (const m of run.ministers || []) byName[m.name] = m
      const siAll = run.si || {}
      const siOn = run.siOn !== false
      const siCount = Object.values(siAll).reduce((a, r) => a + ((r && r.bureaus) || []).length, 0)

      /* 干线：皇帝（圣旨）→ 内侍监（御前计度）→ 太子 → 中书 → 门下 → 尚书 */
      const throneNode = box({
        scope: 'all', kind: 'throne', seal: '敕', name: '皇帝 · 圣旨',
        status: live ? 'running' : (run.status === 'declined' ? 'declined' : 'done'),
        statusText: stCn(run.status), ms: run.ms || null,
        brief: clip(run.edict, 200),
        text: [`【圣旨】${run.edict}`, run.title ? `\n【标题】${run.title}` : '', run.context ? `\n【背景与约束】${run.context}` : '', `\n【办事根目录】${run.workspace || '（未记）'}`, run.state ? `\n【状态】${(states[run.state] && states[run.state].cn) || run.state}（${run.status}）` : ''].filter(Boolean).join('\n'),
      })
      const trunkNodes = [
        throneNode,
        /* 内侍监（v0.6.0）：立在皇帝与太子之间——御前计度线，直接对接御前；
           不派 agent，数字取各子会话的 tokenUsage 实测累计（取不到就如实写「未报」）。 */
        (() => {
          const cpStatus = !cp || !cp.count ? 'idle' : cp.over ? 'error' : (live ? 'running' : (cp.warned ? 'warn' : 'done'))
          const lin = cp && cp.lineage ? cp.lineage : null
          const linLine = lin ? `｜重开并账：同一道旨意第 ${lin.count + 1} 场，前 ${lin.count} 场共 ${fmtTokens(Math.max(0, lin.total - (lin.own || 0)))}，同旨累计 ${fmtTokens(lin.total)} tokens（限额仍按场计）` : ''
          const cpText = !cp || !cp.count
            ? '未采到 token 实测值：本场子 agent 未回报 usage（宿主未挂 token 计投影时即如此）。内侍监据实记「未报」，不估算、不编数。'
            : (cp.text || cp.brief || '')
          const alertN = (run.alerts || []).length
          const redLine = cp && cp.redline > 0 ? `｜御前红线 ${fmtTokens(cp.redline)}${cp.remain !== null && cp.remain <= cp.redline ? '（已跌破，已上奏）' : ''}` : ''
          const quotaLine = cp && (cp.depts || []).length
            ? `｜各部红线：${(cp.depts || []).filter((x) => x.redline > 0).map((x) => `${x.dept} ${fmtTokens(x.redline)}`).join('、') || '（未立）'}`
            : ''
          const alertLine = alertN ? `｜内侍监奏 ${alertN} 条（点「计度 · 可调」看全部）` : ''
          return box({
            scope: 'neishijian', office: '内侍监', rank: '从三品', tip: '御前', name: '内侍监', servant: true,
            power: '传宣·计度', duty: '御前用度',
            status: cpStatus,
            statusText: !cp || !cp.count ? '未采到' : (cp.over ? '已告匮' : (cp.budget > 0 ? Math.round((cp.total / cp.budget) * 100) + '% 用度' : '只计度')) + (alertN ? `·奏${alertN}` : ''),
            brief: (cp && cp.count ? cp.brief : '内侍监：掌御前用度之数（token 计度与限额）——数字取实测，不估算') + linLine + redLine + quotaLine + alertLine,
            note: cp && cp.count ? cp.brief : '未采到 token 实测值',
            text: cpText + (linLine ? `\n${linLine}` : '') + (alertN ? `\n\n【内侍监奏】\n${(run.alerts || []).map((a) => '· ' + a.text).join('\n')}` : ''),
          })
        })(),
        box({
          scope: 'taizi', office: '太子', tip: '〇 拣', name: '太子',
          power: '分拣权', duty: '接旨分拣',
          status: tzStatus, statusText: tzStatus === 'idle' ? '未分拣' : (tri.kind === 'chat' ? '闲谈·未开朝' : '旨意'),
          ms: run.triageMs || null, canTalk: Boolean(tri),
          // 干线上要能一眼看到太子判了什么、把旨意提炼成了什么标题
          note: tri ? (tri.kind === 'chat' ? '不必开朝：' + clip(tri.reply || '', 60) : clip(tri.title || tri.reason || '', 60)) : '',
          brief: tri ? (tri.kind === 'chat' ? '不必开朝：' + clip(tri.reply || '', 120) : clip(`${tri.title || ''}${tri.reason ? '｜' + tri.reason : ''}`, 150)) : '闲谈直接回，旨意才开朝',
          text: tzText || '（本轮未分拣：未开 taizi，或还没走到分拣这一步）',
        }),
        box({
          scope: 'zhongshu', office: '中书令', rank: '正三品', tip: '一 拟', name: '中书省',
          power: '出令权', duty: '取旨拟敕',
          status: zsStatus, statusText: zsStatus === 'idle' ? '未拟敕' : `${drafts.length} 稿`,
          ms: lastDraft ? lastDraft.ms : null,
          brief: lastDraft ? '敕草：' + clip(lastDraft.text || lastDraft.brief, 150) : (orders.length ? `已归一出敕令 ${orders.length} 条` : ''),
          text: draftText,
        }),
        box({
          scope: 'menxia', office: '侍中', rank: '正三品', tip: '二 审', name: '门下省',
          power: '审覆权', duty: '封驳涂归',
          status: mxStatus, statusText: mxStatus === 'idle' ? '未审覆' : (lastRev.accept ? '准奏' : '封驳'),
          ms: lastRev ? lastRev.ms : null,
          brief: lastRev ? (lastRev.accept ? '准奏：' : '封驳：') + clip(lastRev.reason, 140) : '',
          text: revText,
        }),
        box({
          scope: 'shangshu', office: '尚书令', rank: '正二品', tip: '三 行', name: '尚书省',
          power: '奉行权', duty: '勾检稽核',
          status: sscStatus, statusText: sscStatus === 'idle' ? '未派工' : (memorial ? '已覆核' : '派工中'),
          brief: orders.length ? `敕令 ${orders.length} 条，分派 ${new Set(orders.map((o) => o.ministry)).size} 部` : '',
          text: ssText,
        }),
      ]

      /* 分叉行：六部各一列（部下挂四司）＋ 御史台旁支 */
      const cols = DEPT_ROSTER.map((name) => {
        const m = byName[name]
        const myOrders = orders.filter((o) => o.ministry === name)
        const rec = siAll[name] || null
        const leaves = rec ? bureauNodes(name, rec) : []
        // 没开 si 时，四司仍以「书志叶子」列出来（不可问对、标未派差事）——二十四司始终看得见
        // 司叶子：bureauNodes 给的是 canBranch（数据层），面板方牌读 canTalk（视图层）——
        // 早先没对齐，导致**所有司叶子都没有「问」**（承了差的也问不了）；这里统一一次。
        const leavesAll = (leaves.length
          ? leaves
          : (SI_BY_DEPT[name] || []).map((s) => ({
            scope: siScopeOf(name, s.name), name: s.name, office: s.head, rank: s.rank,
            status: 'idle', statusText: '未派差事', power: '差遣', duty: s.post, chaishi: s.post,
            dutyLine: `差遣：${siChaishi(s)}｜职掌（唐制）：${s.duty}`,
            brief: `本场未开二十四司承差（本司差遣：${s.post}）`,
            canBranch: false, text: `## 本司差遣（二十四吏之一）\n· ${s.name}（${s.head}·${s.rank}）\n· 差遣：${siChaishi(s)}\n· 职掌（唐制）：${s.duty}`,
          })))
          .map((l) => Object.assign({}, l, { canTalk: l.canBranch !== false }))
        const onDuty = Boolean(m || myOrders.length)
        const taken = leaves.filter((b) => b.status !== 'idle')
        const siLine = rec
          ? (rec.fallback
            ? '\n【下发二十四司】未成，本部自理'
            : `\n【下发二十四司】${(rec.plan || []).length} 司领差${taken.length ? '：' + taken.map((b) => `${b.name}（${b.duty}）`).join('、') : ''}`
              + ((rec.unposted || []).length
                ? `\n【未派之司（尚书交代）】${rec.unposted.map((u) => `${u.si}${u.reason ? `（${u.reason}）` : '（未写理由）'}`).join('、')}`
                : ''))
          : ''
        const body = [
          myOrders.length ? '## 承办敕令\n' + myOrders.map((o) => `· [${o.id}] ${o.task}\n  验收：${o.acceptance || '—'}`).join('\n') : '',
          m ? '\n## 回报\n' + textOf(m) : '',
          '\n## 本部四司差遣\n' + (SI_BY_DEPT[name] || []).map((s) => `· ${s.name}（${s.head}·${s.rank}）：${siChaishi(s)}`).join('\n'),
        ].filter(Boolean).join('\n')
        return box({
          scope: name, office: DEPT_OFFICE[name], rank: rankOf(name), name,
          power: DEPT_POWER[name] || '', duty: DEPT_DUTY[name] || '',
          status: onDuty ? m.status : 'idle', statusText: stCn(onDuty ? m.status : 'idle', DEPT_CN),
          ms: m ? m.ms : null, canTalk: onDuty,
          brief: m ? clip(m.brief || m.error || '', 150) : (myOrders.length ? `待办 ${myOrders.length} 条敕令` : '本轮未派工'),
          // 未派工的部也留一句可读的文书：点「文」不至于给出一个空框
          text: (body + siLine) || `本轮未派工：无承办敕令，二十四司皆未派差事。${rec ? '' : '\n（本场未开 si 或该部未在下发之列）'}`,
          leaves: leavesAll,
        })
      })
      cols.push(box({
        scope: 'censor', office: '御史台', name: '御史台', side: true, colTag: '独立监察线',
        power: '监察权', duty: '只察不办',
        status: censor ? censor.status : 'idle',
        statusText: censor ? stCn(censor.status, DEPT_CN) : '本轮未设',
        ms: censor ? censor.ms : null, canTalk: Boolean(censor),
        brief: censor ? clip(censor.brief || censor.error || '', 150) : '不属六部，独立稽察六部办案虚实',
        text: censor ? textOf(censor) : '',
      }))

      const nodeOf = (scope) => {
        for (const n of trunkNodes) if (n.scope === scope) return n
        for (const c of cols) {
          if (c.scope === scope) return c
          for (const lf of c.leaves || []) if (lf.scope === scope) return lf
        }
        return null
      }
      const pick = (scope, what) => { selTo(scope); openModal(scope, what) }

      const selected = sel ? nodeOf(sel) : null
      const modalNode = modal ? nodeOf(modal.scope) : null
      const chartAvail = branchAvailability()
      /* 御史台按劾（v0.8.0）：有按劾就拉一条朱批线出来——按劾不是「一条卡」，是全场最该被看见的红 */
      const censorSaid = censor && String(censor.text || censor.brief || '').trim() ? String(censor.text || censor.brief).trim() : ''
      // 一览条吃的是「每部此刻什么状态」：部与御史台各一格点阵
      const deptDots = cols.map((c) => ({ name: c.name, status: c.status, statusText: c.statusText }))
      /* 散场条（v0.6.0，v0.8.0 提到正文之外）：折叠态下它是案卷头之外**唯一**可见的一行——
         「重开」「展开朝堂图」必须点得到，不能藏进「展开」里。 */
      const disbandRow = disbanded
        ? h('div', { className: 'ct-disband' },
          h(Seal, { text: '散' }),
          h('b', null, '已散场'),
          h('span', null, `${run.disbandWhy || '退朝'}——官员各归本衙；文书、按劾与奏折都还在，随时可翻。`),
          (run.crews || []).length
            ? h('span', { className: 'ct-crew is-off', title: '散场即退班：长线子 agent 的会话已释放（散朝不可续办；要再办请「重开」，会重新点卯）' }, `长线 agent ${(run.crews || []).length} 名已退班`)
            : null,
          cp && cp.count ? h('span', null, `本场用度 ${fmtTokens(cp.total)} tokens${cp.budget > 0 ? `／限 ${fmtTokens(cp.budget)}` : ''}${cp.lineage ? `｜同旨累计 ${fmtTokens(cp.lineage.total)}（第 ${cp.lineage.count + 1} 场）` : ''}`) : null,
          run.reopenOf ? h('span', { className: 'ct-muted' }, `重开自 ${run.reopenOf}`) : null,
          h('span', { className: 'ct-spacer' }),
          // 重开（v0.6.0）：散场不可续，但可照原旨另起一场——原场存档不动，内侍监把历次用度并账。
          // 叫停（stopped）不给重开：那一路正解是「续办」，别让两条路打架。
          run.status !== 'stopped' && run.status !== 'declined'
            ? h('button', {
              className: 'ct-btn ct-btn-primary',
              onClick: () => act('reopen'),
              disabled: courtOff,
              title: courtOff
                ? '朝堂已关闭：先拨开面板顶部的总开关（重开＝照原旨另起一场，属办学）'
                : '照原旨另起一场新朝议（沿用背景/根目录/限额与派工口径；原场存档不动）',
            }, '重开')
            : null,
          h('button', {
            className: 'ct-btn ct-btn-ghost',
            onClick: () => chartTo(!showChart),
            title: '散场只是收场：朝堂图与各节点文书都还在',
          }, showChart ? '收起朝堂图' : `展开朝堂图（${trunkNodes.length + cols.length + cols.reduce((a, c) => a + (c.leaves || []).length, 0)} 牌）`))
        : null

      /* 朝堂图与它下面那一格提示条（v0.9.3 抽出来：置顶那一卷要把树提到整卷最前面） */
      const chartBlock = (!disbanded || showChart)
        ? h('div', { className: 'ct-chart', 'data-chart': run.id },
          h(ChartTrunk, { nodes: trunkNodes, talk: d, onPick: pick, selected: sel }),
          h(ChartRow, { cols, talk: d, onPick: pick, selected: sel }))
        : null
      const detailUnit = h(NodeDetail, { node: null, talk: d, canAsk: chartAvail.ok, onOpen: (scope, tab) => { selTo(scope); openModal(scope, tab) }, onClose: () => selTo(null) })
      const pinNote = pinned ? h('div', { className: 'ct-pin-note' }, '当朝 · 本卷置顶：朝堂图固定在最上方') : null

      return h('div', { className: 'ct-case' + (disbanded ? ' is-disbanded' : '') + (live ? ' is-live' : '') + (folded ? ' is-folded' : '') + (pinned ? ' is-pinned' : ''), 'data-case': run.id },
        h('div', { className: 'ct-case-hd' },
          h('span', { className: 'ct-case-id' }, run.id),
          pinned ? h(Label, { text: '置顶', status: 'idle', title: '本卷固定在最上方（当朝）：朝堂图直接摆在这一卷的最前面；其余各卷照旧按退休态收成一栏' }) : null,
          run.archived ? h(Label, { text: '奏折阁', status: 'idle', title: '已落盘的存档（重启后仍可翻看）' }) : null,
          h(Label, { text: stCn(run.status), status: run.status }),
          disbanded
            ? h(Label, { text: '已散场', status: 'idle', title: `退朝即散场：${run.disbandWhy || '退朝'}——在办的子 agent 已中止、长线子 agent 已退班（会话释放）；文书与奏折阁存档仍在（朝堂图默认收起，可展开）` })
            : null,
          run.longLine !== false
            ? (() => {
              const crs = run.crews || []
              const on = crs.filter((c) => c.alive).length
              return h('span', { className: 'ct-crew' + (on ? ' is-live' : ' is-off'), title: `长线子智能体（v0.8.0）：一节点一常任 agent，共 ${crs.length} 名，在朝 ${on} 名——点节点弹窗可直接问当事人；退朝即散场时统一退班` },
                on ? `长线在朝 ${on}/${crs.length}` : (crs.length ? `长线 ${crs.length} 名已退班` : '长线口径'))
            })()
            : h('span', { className: 'ct-crew is-off', title: '本场为一次性 agent 口径（longLine:false）：每阶段一个子 agent，节点之间互不相识' }, '一次性口径'),
          run.state ? h('span', { className: 'ct-case-phase', title: '状态机' }, (states[run.state] && states[run.state].cn) || run.state) : null,
          live ? h('span', { className: 'ct-pulse' }) : null,
          run.stalled ? h(Label, { text: `停滞·升级${run.escalationLevel || 0}级`, status: 'stalled', title: `停滞处理：重试 ${run.retryCount || 0} 次，已升级 ${run.escalationLevel || 0} 级${run.rolledBack ? '，并已回滚当前阶段' : ''}` }) : null,
          run.phase && run.phase !== stCn(run.status) ? h('span', { className: 'ct-case-phase' }, run.phase) : null,
          /* 折叠态：这一行就是整卷（要点摆在这里，够判断要不要展开） */
          folded ? h('span', { className: 'ct-case-sum', title: '本卷要点（点右侧「展开」看文书、一览、朝堂图与散场条）' }, caseSummary(run)) : null,
          h('span', { className: 'ct-spacer' }),
          h('button', {
            className: 'ct-btn ct-btn-primary',
            onClick: () => d.toggle('all'),
            disabled: courtOff,
            title: courtOff
              ? '朝堂已关闭：问对属办学（host 会拒），先拨开面板顶部的总开关'
              : '在御座那一格就地开朝堂对话（另起分支，不跳转）',
          }, '朝堂问对'),
          live ? h('button', { className: 'ct-btn', onClick: () => act('stop'), title: '叫停：中止当前阶段，已产出的部分保留（可续办）' }, '叫停') : null,
          run.status === 'stopped' ? h('button', { className: 'ct-btn ct-btn-primary', onClick: () => act('resume'), disabled: courtOff, title: courtOff ? '朝堂已关闭：先拨开面板顶部的总开关（续办属办学）' : '续办：已有敕令不重拟，只补没办完的部（散朝过的场次不可续办，只能用「重开」另起一场）' }, '续办') : null,
          // 退朝（v0.8.0）：在办与已叫停的场次都点得动——点了就散场：长线子 agent 一律退班（会话释放）
          live || run.status === 'stopped'
            ? h('button', {
              className: 'ct-btn ct-btn-danger ct-btn-tuichao',
              onClick: () => act('dismiss'),
              title: '退朝即散场：中止本场，长线子 agent 一律退班（释放会话），朝堂图收成一栏散场条；文书、按劾与奏折阁存档一律保留',
            }, '退朝')
            : null,
          /* 整体折叠（v0.8.0）：退朝过的朝议默认只有这一行，点开才是整卷 */
          h('button', {
            className: 'ct-btn ct-btn-ghost ct-fold-btn',
            onClick: () => foldTo(!folded),
            title: folded
              ? '展开这一卷：文书 / 一览条 / 朝堂图 / 节点弹窗 / 散场条都在里面'
              : '收成一栏：退朝过的朝议默认一栏，列表一眼扫完（在办与叫停的不折）',
          }, folded ? '▸ 展开' : '▾ 收起')),
        folded ? h('div', { className: 'ct-case-bd ct-case-bd-folded' }, disbandRow) : h('div', { className: 'ct-case-bd' },
          /* 置顶卷（v0.9.3）：树与它那一格提示条摆在整卷最前——用户口径「树固定在最上方」 */
          pinned ? pinNote : null,
          pinned ? chartBlock : null,
          pinned ? detailUnit : null,
          h(OverviewBar, { run, states, depts: deptDots }),
          h('div', { className: 'ct-facts' },
            h(Fact, { value: elapsed(run), label: '用时' }),
            h(Fact, { value: String(orders.length), label: '敕令' }),
            h(Fact, { value: String((run.ministers || []).length), label: '回报的部' }),
            h(Fact, { value: siOn ? String(siCount) : '未启用', label: '二十四司承差', title: '六部把本部敕令下发本部四司后的承差之司数' }),
            h(Fact, { value: String(reviews.length), label: '门下审覆' }),
            h(Fact, { value: censor ? (censor.status === 'done' ? '已按劾' : stCn(censor.status, DEPT_CN)) : '未设', label: '御史台' }),
            h(Fact, {
              value: cp && cp.count ? fmtTokens(cp.total) + (cp.budget > 0 ? ' / ' + fmtTokens(cp.budget) : '') : '未采到',
              label: '内侍监 token',
              title: cp ? (cp.brief + '\n内侍监：掌御前用度之数（token 实测；超限即停派新差事）') : '本场未采到 token 实测值',
            })),
          /* 内侍监奏（v0.9.0）：可用额度跌破红线即上奏——第三条朱批线，摆在御史按劾之上。
             奏本要点在这里，调额与逐部红线在「内侍监」弹窗的「计度 · 可调」档。 */
          (run.alerts || []).length
            ? h('div', { className: 'ct-redline' },
              h('span', { className: 'ct-redline-tag' }, '内侍监奏'),
              h('span', null, clip((run.alerts || [])[(run.alerts || []).length - 1].text, 400)
                // 「另有 n 条」按**全量**算（v0.9.0 修）：快照列表只带末 6 条，拿它算会少报
                + ((cp && cp.alertsTotal > (run.alerts || []).length) ? `（另有 ${cp.alertsTotal - (run.alerts || []).length} 条，见「计度 · 可调」档）` : '')),
              h('span', { className: 'ct-spacer' }),
              h('button', {
                className: 'ct-btn ct-btn-ghost',
                onClick: () => { selTo('neishijian'); openModal('neishijian', 'budget') },
                title: '调出内侍监弹窗：调额（运行中可加可减）、逐部改分额与红线、看全部奏本',
              }, '调额 / 看奏'))
            : null,
          /* 御史台按劾（v0.8.0）：拉一条朱批线——按劾是全场最该被看见的红 */
          censorSaid
            ? h('div', { className: 'ct-redline' },
              h('span', { className: 'ct-redline-tag' }, '御史台按劾'),
              h('span', null, clip(censorSaid, 400)),
              h('span', { className: 'ct-spacer' }),
              h('button', {
                className: 'ct-btn ct-btn-ghost',
                onClick: () => { selTo('censor'); openModal('censor', 'doc') },
                title: '调出御史台弹窗：按劾全文 + 直连侍御史本人',
              }, '看全文'))
            : null,
          verdict
            ? h('div', { className: 'ct-verdict' + (verdict.accept ? '' : ' is-reject') },
              h(Seal, { text: verdict.accept ? '准' : '驳', title: verdict.accept ? '门下准奏' : '门下封驳' }),
              h('span', null, h('b', null, verdict.accept ? '门下准奏——' : '门下封驳——'), clip(verdict.reason, 220)))
            : null,
          h(Timeline, { timeline: run.timeline, states, endedAt: run.endedAt, startedAt: run.startedAt }),
          run.status === 'declined'
            ? h('div', { className: 'ct-flash ct-flash-ok' }, '太子分拣：闲谈，未开朝（省下一整场朝议的人力）——' + clip(run.reply || (tri && tri.reply) || '', 300))
            : null,
          run.status === 'stopped'
            ? (cp && cp.over
              ? h('div', { className: 'ct-flash ct-flash-alert' }, `内侍监告匮而止：已用 ${fmtTokens(cp.total)}／限 ${fmtTokens(cp.budget)} tokens，依制停派新差事（已产出的文书都保留）。点「续办」会自动加限（按已用翻倍）后接着办；也可 court_control { action: "resume", tokenBudget: N } 指定加多少。`)
              : h('div', { className: 'ct-flash ct-flash-warn' }, '已叫停（可续办）：已有敕令与各部回报都保留，点右上「续办」只补没办完的部分；点「退朝」则当场散场且永久终止——散朝不可续办，要接着办只能「重开」（照原旨另起一场）。'))
            : null,
          ctlNote ? h('div', { className: 'ct-flash ct-flash-warn' }, ctlNote) : null,
          run.error ? h('div', { className: 'ct-flash ct-flash-error' }, '中止：' + run.error) : null,
          /* 散场条（v0.6.0；v0.8.0 提到正文之外单独渲染，见上面的 disbandRow —— 折叠态下它也在一行里） */
          disbandRow,
          /* ── 朝堂图（v0.6.0 起随窗口伸缩：列按剩余宽度均分、窄窗折行，不留横向滚动条）──
             干线一列居中（皇帝 → 内侍监 → 太子 → 中书 → 门下 → 尚书），尚书之下横总线分叉六部，
             每部下挂四司（2×2 芯片阵），御史台虚线旁支。连线全是伪元素 border，无图库无 SVG。 */
          /* 非置顶卷：树留在原处（一览条 / 朱批线 / 时间线之后）；置顶卷的树已在整卷最前渲染过 */
          pinned ? null : chartBlock,
          pinned ? null : detailUnit,
          /* 节点弹窗（v0.8.0）：点节点 / 「文」「问」即调出；key 带上 scope 与发起时刻，
             换节点或再点「问」时整块重挂 —— tab 状态跟着重置（否则停在上一档） */
          modalNode
            ? h(NodeModal, {
              key: modal.scope + ':' + modal.tab + ':' + (modal.at || 0),
              node: modalNode, crew: modalNode.crew || null, runId: run.id, tab: modal.tab,
              talk: d, canAsk: chartAvail.ok,
              // 内侍监计度（v0.9.0）：调额面板要吃本场账、场上六部名与刷新回调。
              // 只给六部（v0.9.0 修，真机截图现形）：cols 里还含御史台那一列，而 host 的红线/分额
              // 只认六部名与 _run——把御史台摆进表里会出现「这一行的存按钮必被驳回」的假控件。
              run, cp, deptNames: DEPT_ROSTER, onRefresh: props.onRefresh,
              onClose: () => setModal(null),
            })
            : null,

          /* 文书三卷：树下面挂着 */
          orders.length
            ? h('details', { className: 'ct-fold', open: full },
              h('summary', null, '敕令清单（' + orders.length + ' 条）'), h(Orders, { orders }))
            : null,
          (run.notes || []).length
            ? h('details', { className: 'ct-fold' },
              h('summary', null, '都省注记（' + run.notes.length + ' 条）'),
              h('pre', { className: 'ct-pre' }, run.notes.join('\n')))
            : null,
          (run.progress || []).length
            ? h('details', { className: 'ct-fold' },
              h('summary', null, `奏折活动流（${run.progress.length} 条：流转 / 领差 / 回报 / 停滞）`),
              h('pre', { className: 'ct-pre' }, run.progress.map((p) => {
                const t = new Date(typeof p.at === 'number' ? p.at : Date.now())
                const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ':' + String(t.getSeconds()).padStart(2, '0')
                return `${hh} [${p.kind || '—'}] ${p.text || ''}`
              }).join('\n')))
            : null))
    }

    function Orders(props) {
      const orders = props.orders || []
      if (!orders.length) return h('div', { className: 'ct-muted', style: { fontSize: '12px' } }, '尚无准奏敕令。')
      return h('table', { className: 'ct-table' },
        h('thead', null, h('tr', null, ['编号', '承办', '任务', '验收'].map((t) => h('th', { key: t }, t)))),
        h('tbody', null, orders.map((o) => h('tr', { key: o.id },
          h('td', { className: 'ct-mono' }, o.id), h('td', null, o.ministry), h('td', null, o.task), h('td', null, o.acceptance || '—')))))
    }

    /* 制度依据（面板底部折叠） */
    function Roster(props) {
      const roster = props.roster || {}
      const power = roster.powerLines || {}
      const mins = roster.ministries || []
      return h('details', { className: 'ct-fold', open: props.open === true || undefined },
        h('summary', null, '三省六部职权名录（制度依据）'),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['官职', '权力', '职掌'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, Object.keys(power).map((k) => h('tr', { key: k },
            h('td', { style: { whiteSpace: 'nowrap', color: 'var(--c-gold)' } }, power[k].office),
            h('td', null, power[k].power), h('td', null, power[k].duty))))),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['部', '现代职能', '着力点'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, mins.map((m) => h('tr', { key: m.name },
            h('td', { style: { whiteSpace: 'nowrap', color: 'var(--c-gold)' } }, m.name), h('td', null, m.modern), h('td', null, m.focus))))),
        h(DoctrineBlock, { doc: props.doc }))
    }

    /* ── 作业条规（v0.5.0）：技能池里的两把尺子已编进各部承办提示词，面板上把「编了什么」摊开 ── */
    const DOCTRINE_ROLE_CN = {
      吏部: '吏部尚书', 户部: '户部尚书', 礼部: '礼部尚书', 兵部: '兵部尚书', 刑部: '刑部尚书', 工部: '工部尚书',
      si: '二十四司（承办之司）', censor: '御史台（按劾口径）', zhongshu: '中书省（拟敕）',
      menxia: '门下省（审覆）', shangshu: '尚书都省（覆核 / 奏疏）', taizi: '太子（分拣）',
    }
    function DoctrineBlock(props) {
      const doc = props.doc
      if (!doc) return h('div', { className: 'ct-muted', style: { fontSize: '12px', marginTop: '10px' } }, '作业条规：host 未上报（多半是旧版 host 与新版面板不同代）')
      const skills = doc.skills || []
      const roles = doc.roles || {}
      return h('div', { className: 'ct-doctrine' },
        h('div', { className: 'ct-sec' }, `作业条规（${doc.on ? '已编入承办提示词' : '已关闭'} · 条规 v${doc.version}）`),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['技能', '版本', '许可', '全文（技能池内，承办官按需 read）'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, skills.map((s) => h('tr', { key: s.name },
            h('td', { style: { whiteSpace: 'nowrap', color: 'var(--c-gold)' } }, s.name + ' · ' + (s.about || '')),
            h('td', { className: 'ct-mono', style: { whiteSpace: 'nowrap' } }, 'v' + s.version),
            h('td', { style: { whiteSpace: 'nowrap' } }, s.license),
            h('td', { className: 'ct-mono', style: { fontSize: '11px', wordBreak: 'break-all' } }, s.path + '　' + (s.upstream || '')))))),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['落点', '本部着力条规'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, Object.keys(roles).map((k) => h('tr', { key: k },
            h('td', { style: { whiteSpace: 'nowrap' } }, DOCTRINE_ROLE_CN[k] || k), h('td', null, roles[k]))))),
        h('div', { className: 'ct-muted', style: { fontSize: '11px' } },
          '阶梯（YAGNI → 复用 → 标准库 → 平台原生 → 已装依赖 → 一行 → 最小实现）＋节流（先量后压、保证据、压后自检）；御史台另按「过度设计 / 压缩失真」两条口径弹劾。DSH_COURT_DOCTRINE=0 关闭。'))
    }

    /* 总开关（v0.11.0）：朝堂**默认关闭**——这枚开关是面板上唯一的「开启」入口。
       关闭时面板照旧只读（案卷翻得到、树看得见），但 host 侧 court_hold / 续办 / 重开 / 问对
       一律拒绝；拨到关闭会当场收场（在办的叫停、在朝的长线 agent 退班还名额）。 */
    function PowerBar(props) {
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')
      const on = props.enabled === true
      const known = typeof props.enabled === 'boolean'
      const flip = async (want) => {
        setBusy(true); setNote('')
        try {
          const r = await power(want)
          const why = []
          if (r && r.released) why.push(`${r.released} 名在朝 agent 已退班`)
          if (r && r.stopped && r.stopped.length) why.push(`${r.stopped.length} 场已按「可续办的叫停」止住`)
          setNote((want ? '已开启' : '已关闭') + (why.length ? `（${why.join('；')}）` : ''))
          if (props.onChanged) props.onChanged()
        } catch (e) {
          setNote('拨动失败：' + String((e && e.message) || e))
        } finally { setBusy(false) }
      }
      return h('div', { className: 'ct-power' + (on ? ' is-on' : ''), 'data-power': on ? 'on' : 'off' },
        h('span', { className: 'ct-power-k' }, '朝堂总开关'),
        h('span', { className: 'ct-power-v' }, !known ? '未知' : (on ? '已开启' : '已关闭（默认）')),
        h('button', {
          className: 'ct-btn' + (on ? '' : ' ct-btn-primary'),
          disabled: busy || !known,
          onClick: () => flip(!on),
          title: on
            ? '关闭：当场收场——在办的叫停（可续办，文书保留）、在朝的长线子 agent 一律退班还名额'
            : '开启：court_hold 可开朝（朝堂是重器：一场朝议可拉起十几名常任子 agent，宿主名额只有 8）',
        }, busy ? '拨动中…' : (on ? '关闭朝堂' : '开启朝堂')),
        h('span', { className: 'ct-muted', style: { fontSize: '11px' } },
          on
            ? '开启中：可下旨开朝；关闭会当场收场（在办的叫停、在朝 agent 退班）'
            : '关闭中：court_hold / 续办 / 重开 / 问对一律拒绝（查阅不受影响）'),
        props.settingsFile ? h('span', { className: 'ct-muted', style: { fontSize: '11px' } }, `开关落盘 ${props.settingsFile}`) : null,
        note ? h('span', { className: 'ct-power-note' }, note) : null)
    }

    /* ── 会话视图：朝堂 ── */
    function CourtPage(props) {
      const sessionId = (props && props.sessionId) || null
      const [state, setState] = React.useState({ runs: [], roster: {}, live: 0, version: '', enabled: null })
      const [detail, setDetail] = React.useState(null)   // 最新一场的全文快照（走 /court/api/run）
      const [err, setErr] = React.useState('')
      const [tick, setTick] = React.useState(0)

      /* 退朝即散场 · 仪式（学 edict 的「上朝仪式」）：某场由在朝转为散场时，
         横幅报一次今日统计，3.5s 自散——有始（开朝）有终（散场），不必回看日志。 */
      const [rite, setRite] = React.useState(null)
      const liveIdsRef = React.useRef(null)
      React.useEffect(() => {
        const runs = state.runs || []
        const liveIds = new Set(runs.filter((r) => r.status === 'running').map((r) => r.id))
        const prev = liveIdsRef.current
        liveIdsRef.current = liveIds
        if (!prev) return
        const gone = runs.find((r) => prev.has(r.id) && !liveIds.has(r.id) && r.scene === 'disbanded')
        if (!gone) return
        setRite({
          id: gone.id,
          why: gone.disbandWhy || '退朝',
          title: gone.title || '',
          tokens: (gone.comptroller && gone.comptroller.total) || 0,
          n: runs.length,
          live: liveIds.size,
          done: runs.filter((r) => r.scene === 'disbanded').length,
          total: runs.reduce((a, r) => a + ((r.comptroller && r.comptroller.total) || 0), 0),
        })
      }, [state.runs])
      React.useEffect(() => {
        if (!rite) return undefined
        const t = setTimeout(() => setRite(null), 3500)
        return () => clearTimeout(t)
      }, [rite])

      React.useEffect(() => {
        let alive = true
        let timer = null
        const pull = async () => {
          try {
            const s = await getState()
            if (!alive) return null
            setState(s)
            setErr('')
            const top = orderRuns(s.runs)[0]
            if (top) {
              const dd = await getRun(top.id)
              if (alive && dd && dd.id === top.id) setDetail(dd)
            } else if (alive) {
              setDetail(null)
            }
            return s
          } catch (e) {
            if (alive) setErr(String((e && e.message) || e))
            return null
          }
        }
        const loop = async () => {
          const s = await pull()
          if (!alive) return
          timer = setTimeout(loop, s && s.live ? 1500 : 7000)
        }
        loop()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [tick])

      /* 次序（v0.9.3）：在办 → 可续办 → 未开朝 → 其余，同档新的在前。第一场即「置顶」那一卷——
         它的树默认展开且摆在整卷最前：用户口径「新对话的树固定在最上方」。 */
      const runs = orderRuns(state.runs)
      const avail = branchAvailability()
      return h('div', { className: 'ct-root' },
        ensureStyles() || null,
        h('div', { className: 'ct-hall' },
          h(Seal, { text: '朝', big: true, title: '朝堂' }),
          h('h2', { className: 'ct-hall-title' }, TITLE),
          h(Counter, { text: runs.length, title: '朝议场次' }),
          state.live ? h(Counter, { text: state.live + ' 在朝', gold: true }) : null,
          state.doctrine ? h('span', { className: 'ct-muted', style: { fontSize: '12px' }, title: (state.doctrine.skills || []).map((s) => `${s.name} v${s.version}（${s.license}，${s.upstream}）`).join('\n') + '\n作业条规已编入三省、六部与二十四司的承办提示词；技能全文在技能池，承办官按需 read。' }, state.doctrine.on ? '条规 ponytail+headroom' : '条规已关') : null,
          h('span', { className: 'ct-muted', style: { fontSize: '12px' } }, state.version ? 'v' + state.version : ''),
          h('span', { className: 'ct-spacer' }),
          h('button', { className: 'ct-btn', onClick: () => setTick((t) => t + 1) }, '刷新')),
        h(PowerBar, { enabled: state.enabled, settingsFile: state.settingsFile, onChanged: () => setTick((t) => t + 1) }),
        rite ? h('div', { className: 'ct-rite' },
          h(Seal, { text: '散', big: true }),
          h('b', null, '退朝 · 散场'),
          h('span', null, `${rite.why}${rite.title ? '｜' + clip(rite.title, 26) : '｜' + rite.id}`),
          rite.tokens ? h('span', null, `本场用度 ${fmtTokens(rite.tokens)} tokens`) : null,
          h('span', { className: 'ct-spacer' }),
          h('span', { className: 'ct-muted' }, `今日：开朝 ${rite.n}｜在朝 ${rite.live}｜已散场 ${rite.done}｜合计 ${fmtTokens(rite.total)} tokens`)) : null,
        err ? h('div', { className: 'ct-flash ct-flash-error' }, '面板取数失败：' + err + '（host 侧 /court/api 不可达）') : null,
        !avail.ok ? h('div', { className: 'ct-flash ct-flash-warn' }, '朝堂问对不可用：' + avail.why) : null,
        runs.length === 0
          ? h('div', { className: 'ct-blankslate' },
            h('h3', null, '尚无朝议'),
            state.enabled === false
              ? h('div', null, '朝堂已关闭（默认）：拨开上面的总开关，再让 agent 下旨开朝：', h('code', null, 'court_hold { edict: "要办的事" }'))
              : h('div', null, '让 agent 下旨即可开朝：', h('code', null, 'court_hold { edict: "要办的事" }')),
            h('div', { style: { marginTop: '10px', fontSize: '12px' } },
              '中书拟敕 → 门下审覆（可封驳）→ 尚书派工 → 六部并行 → 台省覆核 → 都省收官 → 奏疏待批'))
          : runs.map((run, i) => h(RunCard, {
            key: run.id,
            run: i === 0 && detail && detail.id === run.id ? detail : run,
            full: i === 0,
            pinned: i === 0,
            sessionId,
            states: state.states,
            enabled: state.enabled,
            onRefresh: () => setTick((t) => t + 1),
          })),
        h(Officials, { stats: state.stats }),
        h(Templates, { templates: state.templates }),
        h(Roster, { roster: state.roster, doc: state.doctrine }))
    }

    /* ── 设置页：职官与权力线 ── */
    function RosterPage() {
      const [data, setData] = React.useState(null)
      const [doc, setDoc] = React.useState(null)
      const [err, setErr] = React.useState('')
      React.useEffect(() => {
        let alive = true
        getState().then((s) => { if (alive) { setData(s.roster); setDoc(s.doctrine) } }).catch((e) => { if (alive) setErr(String((e && e.message) || e)) })
        return () => { alive = false }
      }, [])
      if (err) return h('div', { className: 'ct-root' }, ensureStyles() || null, h('div', { className: 'ct-flash ct-flash-error' }, '取数失败：' + err))
      if (!data) return h('div', { className: 'ct-root' }, ensureStyles() || null, h('div', { className: 'ct-muted' }, '载入中…'))
      const power = data.powerLines || {}
      return h('div', { className: 'ct-root' },
        ensureStyles() || null,
        h('div', { className: 'ct-hall' },
          h(Seal, { text: '职', big: true, title: '职官' }),
          h('h2', { className: 'ct-hall-title' }, '三省六部职官与权力线'),
          h(Counter, { text: Object.keys(power).length + 6, title: '官署数' })),
        h('table', { className: 'ct-table' },
          h('thead', null, h('tr', null, ['官职', '权力', '职掌', '权限边界'].map((t) => h('th', { key: t }, t)))),
          h('tbody', null, Object.keys(power).map((k) => h('tr', { key: k },
            h('td', { style: { whiteSpace: 'nowrap', color: 'var(--c-gold)' } }, power[k].office),
            h('td', null, power[k].power), h('td', null, power[k].duty), h('td', null, power[k].limit))))),
        h('div', { className: 'ct-sec' }, '六部'),
        h('div', { className: 'ct-tree' }, (data.ministries || []).map((m, i) => h(TreeNode, {
          key: m.name, depth: 1, last: i === (data.ministries || []).length - 1, node: 'office',
        }, h('div', { className: 'ct-office' },
          h('div', { className: 'ct-office-hd' },
            h('span', { className: 'ct-rank' }, DEPT_OFFICE[m.name] || m.name, h('u', null, '正三品')),
            h('span', { className: 'ct-office-name' }, m.name),
            h('span', { className: 'ct-office-power' }, h('em', null, DEPT_POWER[m.name] || m.modern || ''), ' ', DEPT_DUTY[m.name] || '')),
          h('div', { className: 'ct-office-brief' }, (m.duty || '') + (m.focus ? ' 着力点：' + m.focus : '')))))),
        h('div', { className: 'ct-sec' }, '作业条规（技能池）'),
        h(DoctrineBlock, { doc }),
        h('div', { className: 'ct-muted', style: { marginTop: '12px', fontSize: '12px' } },
          '品级与官称依插件 docs/history-sansheng-liubu.md（《唐六典》卷八·卷九）：中书令、侍中正三品，尚书令正二品，六部尚书并正三品；御史台不著品级，只列职掌。'))
    }

    module.exports = {
      name: 'dsh-court',
      inject: ['slots'],
      apply(ctx) {
        CTX = ctx
        try {
          ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
            name: 'conversation.view',
            id: 'dsh-court',
            order: 40,
            label: () => '朝堂',
          }, function CourtViewSlot(props) { return h(CourtPage, props || {}) })), 'dsh-court: conversation view')
        } catch (e) { (globalThis.__courtErrors = globalThis.__courtErrors || []).push('view:' + (e && e.message)) }
        try {
          ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'dsh-court-roster',
            order: 60,
            label: () => '三省六部',
          }, function CourtRosterSlot() { return h(RosterPage, null) })), 'dsh-court: settings section')
        } catch (e) { (globalThis.__courtErrors = globalThis.__courtErrors || []).push('settings:' + (e && e.message)) }
      },
      /* 非公开的内部钩子：仅供 tests/client-smoke.mjs 直接渲染与驱动问对链路（勿作外部依赖） */
      __internals: {
        CourtPage, RosterPage, RunCard, OfficeNode, TreeNode, TalkBlock, Orders, Roster, SI_BY_DEPT, SI_STATUS_CN, bureauNodes,
        DoctrineBlock, DOCTRINE_ROLE_CN,
        ChartBox, ChartTrunk, ChartRow, NodeDetail, NodeModal, CrewPanel, crewTalk, LedgerPanel, adjustBudget,
        foldDefaultOf, caseSummary, orderRuns, runRank, chartDefaultOf,
        /* 开合落盘（v0.9.1）：UI_KEY / uiGet / uiSet / uiEntries 供 client-smoke 直接验「记没记住」 */
        UI_KEY, uiLoad, uiGet, uiSet, uiEntries, uiReset,
        Timeline, Officials, Templates, control, dismiss, STATUS_CN,
        /* 总开关（v0.11.0）：PowerBar 与 power() 供 client-smoke 直接渲染 / 驱动拨动 */
        PowerBar, power,
        dialogueOpen, dialogueSay, dialogueStop, pickNew, askText, branchAvailability, stCls, SCOPES, VERSION, scopeLabel,
      },
    }

    return module.exports
  },
})
;
//# sourceMappingURL=??dsh-court/client.js.map&rev=921be3459b2c
