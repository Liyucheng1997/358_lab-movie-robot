const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../public/ai-danmaku-core');

const ids = (list) => list.map((p) => p.id);

test('出场的 AI 观众：按影片类型自动挑，人数可调，手动选的优先', () => {
  assert.deepEqual(ids(core.pickPersonas(['悬疑', '犯罪'], 3, null)), ['plot', 'craft', 'newbie']);
  assert.deepEqual(ids(core.pickPersonas(['喜剧'], 2, null)), ['funny', 'trivia']);
  assert.deepEqual(ids(core.pickPersonas([], 1, null)), ['funny'], '没有类型时用默认顺序');
  assert.deepEqual(ids(core.pickPersonas(['历史', '战争'], 4, ['music'])), ['music', 'history', 'craft', 'funny'], '手动选的不够时按类型补');
  assert.deepEqual(ids(core.pickPersonas(['喜剧'], 2, ['music', 'acting', 'plot'])), ['music', 'acting']);
  assert.equal(core.pickPersonas(['剧情'], 99, null).length, core.PERSONAS.length, '最多全员出场');
  assert.equal(core.pickPersonas(['剧情'], 0, ['不存在']).length, 1, '至少一位，忽略不认识的代号');
  assert.equal(new Set(ids(core.pickPersonas(['悬疑', '剧情', '喜剧'], 8, null))).size, 8, '不重复');
});

test('频率决定每批写几条', () => {
  assert.equal(core.batchSize('low', 60), 2);
  assert.equal(core.batchSize('mid', 60), 5);
  assert.equal(core.batchSize('max', 120), 36);
  assert.equal(core.batchSize('mid', core.BATCH.window), 10, '默认每批 120 秒、适中频率 10 条');
  assert.equal(core.batchSize('low', 10), 1, '再短也至少一条');
  assert.equal(core.batchSize('不存在', 60), 5, '不认识的设置按「适中」');
});

test('解析模型输出的弹幕行', () => {
  const cast = core.pickPersonas(['悬疑'], 3, null); // plot craft newbie
  assert.deepEqual(core.parseLine('craft|12|这个推轨镜头一直压着人走', cast, 60), { id: 'craft', offset: 12, text: '这个推轨镜头一直压着人走' });
  assert.deepEqual(core.parseLine(' 课代表 ｜ +7秒 ｜ “注意他手里的钥匙” ', cast, 60), { id: 'plot', offset: 7, text: '注意他手里的钥匙' });
  assert.equal(core.parseLine('newbie|500|啊啊啊别开门', cast, 60).offset, 60, '秒数不超过这一批的长度');
  assert.equal(core.parseLine('newbie|3|萌新：他是谁啊', cast, 60).text, '他是谁啊', '去掉重复的名字前缀');
  assert.equal(core.parseLine('funny|3|没出场的人不算', cast, 60), null);
  assert.equal(core.parseLine('好的，下面是弹幕：', cast, 60), null);
  assert.equal(core.parseLine('craft|3|', cast, 60), null);
  assert.equal(core.parseLine('craft|5|' + '长'.repeat(80), cast, 60).text.length, 40);
  assert.equal(core.parseLine('craft|5|' + '长'.repeat(80), cast, 60, core.MAX_REPLY_TEXT).text.length, 60, '回应用户时可以长一点');
});

test('流式输出按行切，半行等下一段', () => {
  const s = core.lineSplitter();
  assert.deepEqual(s.push('craft|1|第一'), []);
  assert.deepEqual(s.push('条\nplot|5|第二条\r\nnew'), ['craft|1|第一条', 'plot|5|第二条']);
  assert.deepEqual(s.flush(), ['new']);
  assert.deepEqual(s.flush(), []);
});

test('已生成的时间段：合并、查询、让出没生成完的部分', () => {
  let spans = [];
  spans = core.addSpan(spans, 0, 60);
  spans = core.addSpan(spans, 60, 120);
  spans = core.addSpan(spans, 300, 360);
  assert.deepEqual(spans, [[0, 120], [300, 360]]);
  assert.equal(core.coveredEnd(spans, 30), 120);
  assert.equal(core.coveredEnd(spans, 120), 120, '段尾之后还没生成');
  assert.equal(core.coveredEnd(spans, 200), 200);
  assert.equal(core.coveredEnd(spans, 310), 360);
  assert.deepEqual(core.removeSpan(spans, 90, 120), [[0, 90], [300, 360]]);
  assert.deepEqual(core.removeSpan(spans, 310, 320), [[0, 120], [300, 310], [320, 360]]);
  assert.deepEqual(core.addSpan(spans, 5, 5), spans, '空段不加');
});

test('提示词：系统提示只有影片资料和规则，每批变化的内容在用户消息里', () => {
  const record = { title: '肖申克的救赎', year: '1994', info: { originalTitle: 'The Shawshank Redemption', genres: ['剧情', '犯罪'], directors: ['弗兰克·德拉邦特'], intro: '希望让人自由。' } };
  const system = core.systemPrompt(record);
  assert.ok(system.includes('片名：肖申克的救赎（原名 The Shawshank Redemption）'));
  assert.ok(system.includes('代号|秒数|内容'));
  assert.ok(!system.includes('吐槽役'), '出场观众不写进系统提示');
  assert.equal(system, core.systemPrompt(record), '同一部片每次都一样，才能命中提示缓存');

  const cast = core.pickPersonas(['剧情', '犯罪'], 2, null);
  const user = core.userPrompt({
    where: '正片 · 现在 12:34 / 2:22:00', windowSec: 60, count: 5, spoiler: true, shot: true, personas: cast,
    danmaku: [{ dt: -12.4, text: '名场面' }, { dt: 8, text: '前方高能' }],
    recent: [{ name: '课代表', text: '注意这把锤子' }],
  });
  assert.ok(user.includes('一共写 5 条') && user.includes('防剧透：开') && user.includes('附了当前画面的截图'));
  assert.ok(user.includes(cast[0].id + '|' + cast[0].name + '|'));
  assert.ok(user.includes('-12s 名场面') && user.includes('+8s 前方高能'));
  assert.ok(user.includes('<recent>\n课代表：注意这把锤子\n</recent>'));
  assert.ok(!user.includes('<thread>') && !user.includes('只写对用户的回应'), '平时的一批不带对话');
  assert.ok(system.includes('<thread>'));

  // 用户直接发弹幕：由最合适的观众接话
  const bare = core.userPrompt({ where: '正片 · 现在 0:10', windowSec: 12, count: 2, spoiler: false, shot: false, personas: cast,
    thread: [{ name: core.ME, text: '好看吗' }], reply: true });
  assert.ok(!bare.includes('<danmaku>') && !bare.includes('<recent>') && bare.includes('防剧透：关'));
  assert.ok(bare.includes('<thread>\n用户：好看吗\n</thread>') && bare.includes('由最合适的观众接话或回答'));

  // 用户点了某条 AI 弹幕回复：主要由那位观众接着聊，带上之前的对话
  const talk = core.userPrompt({ where: '正片 · 现在 0:10', windowSec: 12, count: 2, spoiler: true, shot: false, personas: cast,
    thread: [{ name: '课代表', text: '注意这把锤子' }, { name: core.ME, text: '锤子后面有用吗' }], reply: true,
    replyTo: { id: 'plot', name: '课代表', text: '注意这把锤子' } });
  assert.ok(talk.includes('<thread>\n课代表：注意这把锤子\n用户：锤子后面有用吗\n</thread>'));
  assert.ok(talk.includes('用户点了「课代表」的弹幕「注意这把锤子」') && talk.includes('主要由课代表（代号 plot）接着聊'));
});
