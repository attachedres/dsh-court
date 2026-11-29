// GB-09：状态机通配边短路，导致 Blocked 无法转 Cancelled（阻滞中的朝议散不掉）。
// 期望值独立于实现：EDGES 里既有 ['*','Blocked'] 又有 ['*','Cancelled']，
// 通配目标必须逐个匹配，不能因先遇到别的通配边就提前返回。
import test from 'node:test';
import assert from 'node:assert/strict';
import { canTransition } from '../lib/protocol.js';

test('GB-09 阻滞中的朝议必须能散朝（Blocked→Cancelled）', () => {
  assert.equal(canTransition('Blocked', 'Cancelled', 'Doing'), true);
});

test('GB-09 阻滞中也能叫停（Blocked→Cancelled，无 blockedFrom）', () => {
  assert.equal(canTransition('Blocked', 'Cancelled', undefined), true);
});

test('GB-09 对照：任何活动状态都能进 Blocked', () => {
  for (const from of ['Pending', 'Taizi', 'Zhongshu', 'Menxia', 'Assigned', 'Doing', 'Review']) {
    assert.equal(canTransition(from, 'Blocked', from), true, `${from}→Blocked`);
  }
});

test('GB-09 对照：Blocked 只能回到 blockedFrom', () => {
  assert.equal(canTransition('Blocked', 'Doing', 'Doing'), true);
  assert.equal(canTransition('Blocked', 'Review', 'Doing'), false);
});

test('GB-09 对照：普通非法跳转仍被拒', () => {
  assert.equal(canTransition('Pending', 'Done'), false);
  assert.equal(canTransition('Doing', 'Pending'), false);
});

test('GB-09 对照：非阻滞状态不能借用 blockedFrom 复活', () => {
  assert.equal(canTransition('Pending', 'Doing', 'Doing'), false);
});
