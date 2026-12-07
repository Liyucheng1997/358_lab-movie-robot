const { test } = require('node:test');
const assert = require('node:assert/strict');
const blocked = require('../src/blocked');
const douban = require('../src/douban');

test('下架名单里的条目被识别，数字和字符串 ID 都算', () => {
  assert.ok(blocked.isBlocked('38230888'));
  assert.ok(blocked.isBlocked(38230888));
  assert.ok(blocked.isBlocked('36617768'));
  assert.ok(blocked.isBlocked('36884295'));
  assert.ok(blocked.isBlocked('36884293'));
  assert.ok(!blocked.isBlocked('1292052'));
});

test('列表里去掉下架条目，其他条目保持原顺序', () => {
  const items = [{ id: '1292052' }, { id: '38230888' }, { id: 1291546 }];
  assert.deepEqual(blocked.filter(items).map((it) => String(it.id)), ['1292052', '1291546']);
  assert.deepEqual(blocked.filter([{ target_id: '38230888' }], (it) => it.target_id), []);
  assert.equal(blocked.filter(null), null);
});

test('下架条目的详情和相关推荐直接当作不存在，不去请求豆瓣', async () => {
  await assert.rejects(douban.detail('38230888'), (e) => e.notFound === true);
  await assert.rejects(douban.related('38230888'), (e) => e.notFound === true);
});
