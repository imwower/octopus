import test from 'node:test';
import assert from 'node:assert/strict';
import { createPageCloser } from './bridge.mjs';

function fakeCdp(...ids) {
  const pages = new Map(ids.map(id => [id, 'https://example.invalid/']));
  const acknowledged = new Set();
  const forgotten = [], calls = [];
  const close = createPageCloser(async (method, params) => {
    calls.push([method, params]);
    if (method === 'Target.getTargets') return { targetInfos: [...pages].map(([targetId, url]) => ({ targetId, url, type: 'page' })) };
    if (method === 'Target.createTarget') {
      pages.set('blank', params.url);
      return { targetId: 'blank' };
    }
    assert.equal(method, 'Target.closeTarget');
    // Chromium 可以在目标实际关闭前返回成功；保留旧目标模拟这段时间。
    acknowledged.add(params.targetId);
    assert.ok([...pages.keys()].some(id => !acknowledged.has(id)), '关闭会退出 Chromium');
    return { success: true };
  }, id => forgotten.push(id));
  return { close, calls, forgotten };
}

test('Chrome 关闭唯一页面前创建空白页，不将空白页登记给 worker', async () => {
  const w = fakeCdp('last');
  await assert.rejects(w.close({ page_id: 'missing' }), { code: 'NOT_FOUND' });
  assert.deepEqual(await w.close({ page_id: 'last' }), { closed: true });
  assert.deepEqual(w.calls, [
    ['Target.getTargets', undefined], ['Target.getTargets', undefined],
    ['Target.createTarget', { url: 'about:blank' }], ['Target.closeTarget', { targetId: 'last' }],
  ]);
  assert.deepEqual(w.forgotten, ['last']);
});

test('Chrome 并发关闭最后两页时只为末页补一张空白页', async () => {
  const w = fakeCdp('first', 'last');
  assert.deepEqual(await Promise.all([w.close({ page_id: 'first' }), w.close({ page_id: 'last' })]), [{ closed: true }, { closed: true }]);
  assert.deepEqual(w.calls, [
    ['Target.getTargets', undefined], ['Target.closeTarget', { targetId: 'first' }],
    ['Target.getTargets', undefined], ['Target.createTarget', { url: 'about:blank' }], ['Target.closeTarget', { targetId: 'last' }],
  ]);
});
