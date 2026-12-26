// 界面检索（旧看板语法）+ /annals/api/search 的会话过滤与排序。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installWebApi } from '../lib/web/api.js';
import { parseViewQuery, searchView } from '../lib/query.js';
import { buildOverview } from '../lib/web/stats.js';
import { rootSessionIdOf } from '../lib/core/impl.js';

function entry(num, title, body, session = '') {
  return [
    `${num}. [id=abc0000${num}][time=0${num}:00:00][tier=A][fmt=v3]${session ? `[session=${session}]` : ''}`,
    '',
    `   **${title}**`,
    '',
    `   ${body}`,
    '',
  ].join('\n');
}

const day = (title, entries) => `# ${title}\n\n` + entries.join('\n');

test('parseViewQuery：短语、排除、OR 与大小写', () => {
  const p = parseViewQuery('"hello world" foo -bad alpha OR gamma');
  assert.deepEqual(p.phrases, ['hello world']);
  assert.deepEqual(p.must, ['foo']);
  assert.deepEqual(p.exclude, ['bad']);
  assert.deepEqual(p.any, ['alpha', 'gamma']);
  assert.deepEqual(parseViewQuery('foo or bar').must, ['foo', 'or', 'bar']);
  assert.deepEqual(parseViewQuery('-').must, []);
  assert.deepEqual(parseViewQuery('-').exclude, []);
});

test('searchView：匹配规则、总数与三种排序', () => {
  const entries = [
    { date: '2026-12-01', num: 1, title: 'Alpha beta', body: ['hello world'], items: [], fence: [], chars: 50, session: 'root' },
    { date: '2026-12-02', num: 1, title: 'gamma', body: ['hello there alpha'], items: [], fence: [], chars: 90, session: 'child' },
    { date: '2026-12-03', num: 1, title: 'delta', body: ['nothing here'], items: [], fence: [], chars: 10, session: 'root' },
  ];
  let r = searchView(entries, '"hello world"');
  assert.equal(r.total, 1);
  assert.equal(r.hits[0].title, 'Alpha beta');
  assert.match(r.hits[0].snippet, /hello world/);

  r = searchView(entries, 'hello -world');
  assert.equal(r.total, 1);
  assert.equal(r.hits[0].title, 'gamma');

  r = searchView(entries, 'alpha OR gamma');
  assert.equal(r.total, 2);
  r = searchView(entries, 'hello alpha', { sort: 'length' });
  assert.equal(r.hits[0].title, 'gamma', '长度倒序');
  r = searchView(entries, 'hello alpha', { sort: 'date' });
  assert.equal(r.hits[0].date, '2026-12-02', '日期倒序');
  r = searchView(entries, 'hello alpha', { sort: 'relevance' });
  assert.ok(r.hits[0].score >= r.hits[1].score);

  assert.equal(searchView(entries, '').total, 0);
  assert.equal(searchView(entries, '   ').total, 0);
});

test('buildOverview：全库统计、分布与每日趋势', () => {
  const entries = [
    { date: '2026-12-01', num: 1, title: 'Alpha beta', body: ['hello world'], items: [], fence: [], chars: 50 },
    { date: '2026-12-02', num: 1, title: 'gamma', body: ['hello there alpha'], items: ['子项实测'], fence: [], chars: 90 },
    { date: '2026-12-03', num: 1, title: 'delta', body: ['nothing here'], items: [], fence: [], chars: 10 },
  ];
  const o = buildOverview(entries, { fileCount: 3 });
  assert.equal(o.totalEntries, 3);
  assert.equal(o.days, 3);
  assert.equal(o.firstDate, '2026-12-01');
  assert.equal(o.lastDate, '2026-12-03');
  assert.equal(o.minLen, 10);
  assert.equal(o.maxLen, 90);
  assert.equal(o.medianLen, 50);
  assert.equal(o.daily.length, 3);
  assert.equal(o.today.date, '2026-12-03');
  assert.equal(o.sparkline.length, 3);
  assert.equal(o.distributions.body.bars.reduce((a, b) => a + b.count, 0), 3);
  assert.equal(o.markers.find((x) => x.marker === '实测').hit, 1);
});

test('rootSessionIdOf：subagent 沿 parentSession 追到根会话', () => {
  const root = { id: 'root', header: { origin: 'session' } };
  const child = { id: 'child', header: { origin: 'subagent', parentSession: 'root' } };
  const grand = { id: 'grand', header: { origin: 'subagent', parentSession: 'child' } };
  const store = new Map([[root.id, root], [child.id, child], [grand.id, grand]]);
  const ctx = { get: (name) => (name === 'sessions' ? store : undefined) };
  assert.equal(rootSessionIdOf(ctx, root), 'root');
  assert.equal(rootSessionIdOf(ctx, child), 'root');
  assert.equal(rootSessionIdOf(ctx, grand), 'root');
});

function mount(cwd, rootSession) {
  let handler;
  installWebApi({ register(route) { handler = route.handler; return () => {}; } }, {
    cwds: () => [cwd],
    workspaceForSession: (sid) => (sid === 's-root' || sid === 's-child' ? cwd : undefined),
    sessionForSession: (sid) => (sid === 's-root' ? { id: rootSession } : sid === 's-child' ? { id: 's-child', header: { origin: 'subagent', parentSession: rootSession } } : undefined),
    editAvailable: () => true,
  });
  return handler;
}

function get(handler, url) {
  return new Promise((resolve) => {
    const res = { code: 0, body: '', writeHead(code) { this.code = code; return this; }, end(body) { this.body = body; resolve(this); } };
    handler({ method: 'GET', url }, res);
  });
}

test('/annals/api/search：scope=self 只看根会话及其子代理；briefs 带会话与编辑可用', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'annals-web-search-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '日志', '2026-12');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-12-01.md'), day('2026-12-01', [
    entry(1, '根会话条目', 'hello root', 's-root'),
    entry(2, '另一个根会话', 'hello other', 's-other'),
  ]));
  const handler = mount(root, 's-root');
  const base = '/annals/api/search?q=hello&session=s-root&sort=date';
  let payload = JSON.parse((await get(handler, base)).body);
  assert.equal(payload.total, 2);
  assert.deepEqual(payload.hits.map((h) => h.session).sort(), ['s-other', 's-root']);
  payload = JSON.parse((await get(handler, base + '&scope=self')).body);
  assert.equal(payload.total, 1);
  assert.equal(payload.hits[0].title, '根会话条目');
  payload = JSON.parse((await get(handler, '/annals/api/briefs?session=s-root')).body);
  assert.equal(payload.sessionRoot, 's-root');
  assert.equal(payload.editAvailable, true);
  assert.equal(payload.entries['2026-12-01'][0].session, 's-root');
  const ov = JSON.parse((await get(handler, '/annals/api/overview?session=s-root')).body);
  assert.equal(ov.totalEntries, 2);
  assert.equal(ov.daily.length, 1);
});

test('编辑器 onChange 不把 ev.currentTarget 留到 state updater 里读', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const bad = src.split('\n').filter((line) => /setEditor\(\(prev\)\s*=>/.test(line) && /currentTarget/.test(line));
  assert.deepEqual(bad, [], 'React 事件池释放后 currentTarget 为 null，会让整个 annals 视图崩掉');
});
