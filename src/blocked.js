// 下架名单：这些豆瓣条目本站不收录——详情页、播放源、弹幕、相关推荐一律 404，
// 分类列表、榜单、搜索结果和推荐候选里也不出现。要下架新的条目，把豆瓣 ID 加到这里。
const IDS = new Set([
  '38230888', // 公主与八戒（2026，短片）
  '36617768', // 大学战争（2023，真人秀）
  '36884295', // 大学战争2
  '36884293', // 大学战争3
]);

const isBlocked = (id) => IDS.has(String(id));

// 从列表里去掉下架条目；item 的 ID 默认取 id 字段
const filter = (items, idOf = (it) => it && it.id) => (Array.isArray(items) ? items.filter((it) => !isBlocked(idOf(it))) : items);

module.exports = { IDS, isBlocked, filter };
