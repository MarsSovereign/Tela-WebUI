// Local: 多段 故事板树谱 — where the cards go (studio/static/segments-tree.js, no DOM needed)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const ctx = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../studio/static/segments-tree.js'), 'utf8'), ctx);
const run = routes => {
  const r = ctx.window.SeqTree.layout(Object.entries(routes).map(([id, ids]) => ({ id, ids: [...ids] })));
  const at = Object.fromEntries(r.nodes.map(n => [n.key, `${n.col},${n.row}`]));
  const places = Object.values(at);
  assert.equal(new Set(places).size, places.length, 'two cards on one place');
  const col = Object.fromEntries(r.nodes.map(n => [n.key, n.col]));
  r.edges.forEach(e => assert.ok(col[e.to] > col[e.from], `${e.from}>${e.to} runs backwards`));
  return { ...r, at };
};
test('one route is one row', () => {
  assert.deepEqual(run({ m: 'abc' }).at, { a: '0,0', b: '1,0', c: '2,0' });
});
test('forks get their own rows, the latest fork nearest to the route it leaves', () => {
  const r = run({ m: 'abcd', x: 'aefgh', y: 'abci' });
  assert.deepEqual(r.at, { a: '0,0', b: '1,0', c: '2,0', d: '3,0', e: '1,2', f: '2,2', g: '3,2', h: '4,2', i: '3,1' });
  assert.equal(r.ends.x, 'h');
  assert.deepEqual([...r.edges.find(e => e.to === 'b').rids], ['m', 'y']);
});
test('a remade card joins the same next card again', () => {
  const r = run({ m: 'abcd', x: 'axcd' });
  assert.deepEqual(r.at, { a: '0,0', b: '1,0', c: '2,0', d: '3,0', x: '1,1' });
  assert.equal(r.edges.filter(e => e.to === 'c').length, 2);
});
test('a card added in between or in front pushes the shared ones on', () => {
  assert.deepEqual(run({ m: 'abc', x: 'abzc', y: 'qabc' }).at, { q: '0,1', a: '1,0', b: '2,0', z: '3,1', c: '4,0' });
});
test('cards in another order never make a circle', () => {
  const r = run({ m: 'abcd', x: 'acbd', y: 'dcba' });
  assert.ok(r.nodes.some(n => n.key.includes('@')));
});
test('a route without cards of its own keeps its end', () => {
  const r = run({ m: 'abc', x: 'ab' });
  assert.equal(r.nodes.length, 3); assert.equal(r.ends.x, 'b');
});
