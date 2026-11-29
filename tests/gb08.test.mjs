// GB-08 原子归档（离线）
//
// 现场（PLAN.md GB-08）：`archiveNow` 直接 `writeFileSync` 目标档，写到一半断掉（ENOSPC/进程被杀）
// 就留下**半份 JSON**：旧档被截断、新档也读不回，奏折阁里那场朝议就此消失。
// 清理超量时又用**空串覆盖**旧档——空串既不是档，也不是干净的删除；坏档被 hydrate 静默跳过，无从定位。
//
// 做法：从 lib/engine.js **原样提取**真实 `archiveNow`（VM 里执行，不复制、不改写被测逻辑），
// 只把 fs 边界（真 fs / 可注入 ENOSPC 的内存 fs）与 `archiveProjection`（纯数据投影）换成夹具。
// hydrate 侧用真实 createEngine + 真临时目录。不触网、不写业务盘、不调真实宿主。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import { createEngine } from '../lib/engine.js'
import { testConfig } from './court-offline-harness.mjs'

const engineSource = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')

function sourceOf(name) {
  const m = engineSource.match(new RegExp(`^  function ${name}\\([^]*?^  }$`, 'm'))
  assert.ok(m, `必须找到真实的 ${name}（engine.js 行号可能已偏移，以函数声明文本为准）`)
  return m[0]
}

/** 真 fs 适配（形状与内存 fs 一致）。 */
const realFs = { mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, unlinkSync }

/**
 * 内存 fs：只模拟 `archiveNow` 用到的几个调用。
 * `failWrite(path)` 返回真时**先写半份再抛 ENOSPC**——忠实模拟「写到一半断掉」。
 */
function memFs(initial = {}, { failWrite = () => false } = {}) {
  const files = new Map(Object.entries(initial))
  const fs = {
    files,
    mkdirSync() { /* 目录只是键名的前缀，不必真建 */ },
    writeFileSync(p, body) {
      const key = String(p)
      if (failWrite(key)) {
        files.set(key, String(body).slice(0, 8))
        const e = new Error('ENOSPC: no space left on device, write')
        e.code = 'ENOSPC'
        throw e
      }
      files.set(key, String(body))
    },
    readFileSync(p) {
      const key = String(p)
      if (!files.has(key)) {
        const e = new Error(`ENOENT: no such file or directory, open '${key}'`)
        e.code = 'ENOENT'
        throw e
      }
      return files.get(key)
    },
    readdirSync() { return [...files.keys()].map((p) => p.split(/[\\/]/).pop()) },
    renameSync(a, b) {
      const from = String(a)
      const to = String(b)
      if (!files.has(from)) { const e = new Error(`ENOENT: ${from}`); e.code = 'ENOENT'; throw e }
      files.set(to, files.get(from))
      files.delete(from)
    },
    unlinkSync(p) { files.delete(String(p)) },
  }
  return fs
}

/** 把真实 archiveNow 装进 VM：fs 边界与数据投影是夹具，函数本体原样执行。 */
function loadArchiveNow({ fs, dir, projection, archiveLimit = 50 }) {
  const context = vm.createContext({
    cfg: { archive: true, archiveLimit },
    archiveDir: () => dir,
    archiveProjection: (run) => projection(run),
    log: () => {},
    errText: (e) => String((e && (e.message || e.reason || e.code)) || e),
    // 临时档名里的 process.pid / 时钟属外部边界：VM 里给固定/可控值
    process: { pid: 0 },
    now: () => Date.now(),
    join,
    mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync, readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync, renameSync: fs.renameSync, unlinkSync: fs.unlinkSync,
  })
  return vm.runInContext(`(${sourceOf('archiveNow')})`, context, { filename: 'engine.js:archiveNow' })
}

// 若写目标档时直接覆盖（旧口径），ENOSPC 会把旧完整档截断——本测必失败。
test('GB08 写入中断/ENOSPC：旧完整档仍可读，不留半份目标档、不留残骸', () => {
  const dir = join(tmpdir(), 'court-gb08-mem')
  const target = join(dir, 'court-gb08.json')
  const oldBody = JSON.stringify({ v: 3, id: 'court-gb08', note: '旧完整档' })
  const fs = memFs({ [target]: oldBody }, { failWrite: () => true })   // 任何一次写都断
  const archiveNow = loadArchiveNow({ fs, dir, projection: () => ({ v: 3, id: 'court-gb08', note: '新档' }) })
  const run = { id: 'court-gb08', archived: false }

  assert.throws(() => archiveNow(run), /ENOSPC/, '写不进去要抛出（由调用方记日志），不得静默吞掉')

  assert.equal(fs.files.get(target), oldBody, '旧完整档必须原样保留（不得被截断/覆盖）')
  assert.doesNotThrow(() => JSON.parse(fs.files.get(target)), '旧档仍可解析')
  assert.equal([...fs.files.keys()].some((p) => String(p).includes('.tmp')), false, '失败的临时档要清掉，不留残骸')
  assert.equal(fs.files.has(`${target}.bak`), false, '写失败不得把半份内容当「上一好档」留存')
})

// 若归档直接写目标档（没有临时档 + rename），成功后不会留下「上一好档」——本测必失败。
test('GB08 归档成功：新档可解析、上一好档留存，且无临时档残留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-gb08-ok-'))
  const run = { id: 'court-gb08-ok', archived: false }
  const state = { text: '第一版' }
  const archiveNow = loadArchiveNow({ fs: realFs, dir, projection: () => ({ v: 3, id: run.id, note: state.text }) })
  const file = join(dir, 'court-gb08-ok.json')

  archiveNow(run)
  assert.ok(existsSync(file), '首写要落档')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).note, '第一版')

  state.text = '第二版'
  archiveNow(run)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).note, '第二版', '目标档要是最新一份')
  assert.ok(existsSync(`${file}.bak`), '上一好档要留存（同目录 .bak，不进 court-*.json 的 hydrate 口径）')
  assert.equal(JSON.parse(readFileSync(`${file}.bak`, 'utf8')).note, '第一版', '留存的必须正是上一份完整档')
  assert.equal(readdirSync(dir).some((f) => f.includes('.tmp')), false, '成功后不得留临时档')
})

// 若超量清理用空串覆盖旧档（旧口径），清完会留下一堆「存在但读不回」的空文件——本测必失败。
test('GB08 超量清理：真删旧档，不用空串覆盖（留下的都是可解析的完整档）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-gb08-clean-'))
  const ids = ['court-gb08-a', 'court-gb08-b', 'court-gb08-c']
  for (const id of ids) {
    const run = { id, archived: false }
    loadArchiveNow({ fs: realFs, dir, projection: () => ({ v: 3, id }), archiveLimit: 1 })(run)
  }

  const left = readdirSync(dir).filter((f) => f.endsWith('.json'))
  assert.deepEqual(left, ['court-gb08-c.json'], '超量只留最新一份')
  assert.equal(existsSync(join(dir, 'court-gb08-a.json')), false, '旧档要真删（不是留一个空串文件）')
  assert.equal(existsSync(join(dir, 'court-gb08-b.json')), false)
  for (const f of left) {
    assert.doesNotThrow(() => JSON.parse(readFileSync(join(dir, f), 'utf8')), `留下的 ${f} 必须是完整可解析档`)
  }
})

// 若 hydrate 静默跳过坏档（旧口径），面板/运维无从知道哪一份坏了——本测必失败。
test('GB08 坏档可定位不崩：hydrate 跳过坏档、报出文件名，好档照常读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'court-gb08-hyd-'))
  const engine = createEngine({ ctx: { get: () => undefined }, config: testConfig({ archive: true, archiveDir: dir }), log: () => {} })

  const good = {
    v: 3, id: 'court-gb08-good', edict: '离线圣旨', title: 'T', status: 'done', state: 'Done',
    notes: [], progress: [], drafts: [], reviews: [], orders: [], ministers: [], si: {}, crews: [], alerts: [],
  }
  writeFileSync(join(dir, 'court-gb08-good.json'), JSON.stringify(good), 'utf8')
  const badBody = '{坏档：这不是 JSON'
  writeFileSync(join(dir, 'court-gb08-bad.json'), badBody, 'utf8')

  assert.equal(typeof engine.hydrateReport, 'function', '要能查「读回了几份、哪几份坏了」')

  const n = engine.hydrate()
  assert.equal(n, 1, '好档读回一份')
  assert.ok(engine.get('court-gb08-good'), '好档要真的进了内存')

  const report = engine.hydrateReport()
  assert.equal(report.loaded, 1, '报告要给读回份数')
  assert.equal(report.bad.length, 1, '坏档要被记下来（不是静默跳过）')
  assert.match(String(report.bad[0].file), /court-gb08-bad\.json/, '要能定位到是哪一份')
  assert.ok(String(report.bad[0].error).length > 0, '要带上坏在哪（解析错误原文）')
  assert.equal(readFileSync(join(dir, 'court-gb08-bad.json'), 'utf8'), badBody, '坏档不得被改写（留着才好定位）')
})
