// GB-10：显式「无限制模式」开关（unrestrictedSpawn）
//
// 背景：现代宿主 spec 里没有 toolFilter 字段。默认路线是「白名单改由引擎在
// agent/created 里落实」（adaptSubagents 的 enforcesToolFilter），本开关是
// 下放权限的最后手段：子 agent 拿全部工具。
//
// 契约：
// - 默认关闭（false/缺省）：GB-01/02 的 fail-closed 行为**完全不变**（回归保护）。
// - 显式 true 时：携 toolFilter 的启动不再拒绝，改为丢弃该字段继续。
// - 开关只影响「toolFilter 这一项」，**不影响退班路径**：任何模式下都不得用
//   drainDescendants 整树清退顶替定向释放（宿主会把该 root 永久记进 closingRoots，
//   此后整个会话都拉不起子 agent）。这一条单独由 gb01-gb02 的回归用例守护。
// - 非法值按 false 处理。
import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptSubagents, toModernRequest } from '../lib/dsh-api-shim.js';

const parent = { id: 'root' };
const prompt = [{ type: 'text', text: '离线任务' }];
const def = (name, execute = () => name) => ({ name, execute });

function modernBoundary(extra = {}) {
  const calls = [];
  const raw = {
    async startActivation(spec) {
      calls.push(spec);
      return { childId: 'child', messageId: 'message', result: Promise.resolve({ output: [], stopReason: 'completed' }), async dispose() {} };
    },
    ...extra,
  };
  return { raw, calls };
}

// ── 默认（关闭）：GB-01/02 fail-closed 必须原样保留 ──────────────────────

test('GB-10 默认关闭：携 toolFilter 仍 fail-closed', async () => {
  const { raw, calls } = modernBoundary();
  const shim = adaptSubagents(raw);
  await assert.rejects(
    () => shim.start('spawn', { parent, prompt, toolFilter: { allow: ['read'] } }),
    { code: 'COURT_TOOL_FILTER_UNSUPPORTED' },
  );
  assert.equal(calls.length, 0);
});

test('GB-10 默认关闭：toModernRequest 仍拒绝 toolFilter', () => {
  assert.throws(() => toModernRequest({ parent, prompt, toolFilter: { allow: ['read'] } }), { code: 'COURT_TOOL_FILTER_UNSUPPORTED' });
});

test('GB-10 默认关闭：缺精确 drainChildren 仍拒绝', async () => {
  let tree = 0;
  const { raw } = modernBoundary({ async drainDescendants() { tree++; } });
  const shim = adaptSubagents(raw);
  await assert.rejects(() => shim.drainContinuableChildren(parent, ['a']), { code: 'COURT_EXACT_DRAIN_UNSUPPORTED' });
  assert.equal(tree, 0);
});

test('GB-10 非法开关值按关闭处理（只接受字面 true）', async () => {
  for (const value of ['true', 1, {}, [], 'yes']) {
    const { raw, calls } = modernBoundary();
    const shim = adaptSubagents(raw, { unrestrictedSpawn: value });
    await assert.rejects(
      () => shim.start('spawn', { parent, prompt, toolFilter: { allow: ['read'] } }),
      { code: 'COURT_TOOL_FILTER_UNSUPPORTED' },
      `unrestrictedSpawn=${JSON.stringify(value)} 不应开启`,
    );
    assert.equal(calls.length, 0);
  }
});

// ── 显式开启：降级为「无工具限制」，并留痕 ──────────────────────────────

test('GB-10 显式开启：携 toolFilter 不再拒绝，且该字段被丢弃', async () => {
  const { raw, calls } = modernBoundary();
  const shim = adaptSubagents(raw, { unrestrictedSpawn: true });
  const handle = await shim.start('spawn', { parent, prompt, toolFilter: { allow: ['read'] } });
  assert.equal(calls.length, 1);
  const spec = calls[0];
  assert.equal(spec.toolFilter, undefined, 'toolFilter 不得传给宿主');
  assert.equal(spec.parent, parent);
  assert.equal(spec.delivery, 'caller');
  assert.equal(handle.id, 'child');
});

test('GB-10 显式开启：toModernRequest 不再抛错且剔除 toolFilter', () => {
  const out = toModernRequest({ parent, prompt, toolFilter: { allow: ['read'] } }, { unrestrictedSpawn: true });
  assert.equal(out.toolFilter, undefined);
  assert.equal(out.parent, parent);
});

test('GB-10 显式开启：缺精确 drainChildren 时**仍拒绝**（整树清退会毒死 root，故不再作为降级）', async () => {
  let tree = 0;
  const { raw } = modernBoundary({ async drainDescendants(parents) { tree++; assert.equal(parents[0], parent); } });
  const shim = adaptSubagents(raw, { unrestrictedSpawn: true });
  await assert.rejects(() => shim.drainContinuableChildren(parent, ['a']), { code: 'COURT_EXACT_DRAIN_UNSUPPORTED' });
  assert.equal(tree, 0, 'drainDescendants 不得被调用');
});

test('GB-10 显式开启：有精确 drainChildren 时仍优先精确释放', async () => {
  const calls = [];
  const { raw } = modernBoundary({ async drainChildren(...args) { calls.push(args); } });
  const shim = adaptSubagents(raw, { unrestrictedSpawn: true });
  await shim.drainContinuableChildren(parent, ['a', 'b']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ['a', 'b']);
});

test('GB-10 显式开启：非法 ids 仍拒绝，不因开关而放宽输入校验', async () => {
  const { raw } = modernBoundary({ async drainDescendants() {} });
  const shim = adaptSubagents(raw, { unrestrictedSpawn: true });
  for (const ids of [null, undefined, 'a', [''], [' '], [1]]) {
    await assert.rejects(() => shim.drainContinuableChildren(parent, ids), { code: 'COURT_INVALID_DRAIN_TARGETS' });
  }
});

test('GB-10 显式开启：标记可查（含「不得整树清退」这一条）', () => {
  const { raw } = modernBoundary();
  const on = adaptSubagents(raw, { unrestrictedSpawn: true });
  const off = adaptSubagents(raw, {});
  assert.equal(on.__courtApiShim.unrestrictedSpawn, true);
  assert.equal(off.__courtApiShim.unrestrictedSpawn, false);
});
