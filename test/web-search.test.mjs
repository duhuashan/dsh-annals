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

test('searchView：relevance 按 BM25F 打分，罕见词命中排在高频词命中之前，-排除仍生效', () => {
  const entries = [
    { date: '2026-12-01', num: 1, title: '罕见词记录', body: ['只有这一条提到罕见词'], items: [], fence: [], chars: 20, session: '' },
    { date: '2026-12-02', num: 1, title: '高频词记录', body: ['这里出现高频词'], items: [], fence: [], chars: 20, session: '' },
  ];
  for (let i = 1; i <= 6; i++) {
    entries.push({
      date: `2026-12-0${i + 2}`, num: 1, title: `背景记录 ${i}`, body: ['高频词在背景里反复出现'],
      items: [], fence: [], chars: 20, session: '',
    });
  }
  entries.push({
    date: '2026-12-09', num: 1, title: '带排除词的记录', body: ['罕见词和排除词都在这里'],
    items: [], fence: [], chars: 20, session: '',
  });

  const r = searchView(entries, '罕见词 OR 高频词 -排除词', { sort: 'relevance' });
  const rareAt = r.hits.findIndex((h) => h.title === '罕见词记录');
  const frequentAt = r.hits.findIndex((h) => h.title === '高频词记录');
  assert.ok(rareAt >= 0, '含罕见词的条目应命中');
  assert.ok(frequentAt >= 0, '含高频词的条目应命中');
  assert.ok(rareAt < frequentAt, '罕见词的 idf 更高，relevance 应排在只含高频词的条目之前');
  assert.ok(!r.hits.some((h) => h.title === '带排除词的记录'), '-排除词仍由布尔匹配过滤掉');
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

test('searchView：规范化摘要——标题命中取正文开头，正文命中围绕命中，窗口固定', () => {
  const entries = [
    { date: '2026-12-01', num: 1, title: '只有标题有小鲸鱼', body: ['开头一段普通正文。'.repeat(20)], items: [], fence: [], chars: 50, session: '' },
    { date: '2026-12-02', num: 1, title: '普通标题', body: ['前缀'.repeat(40) + '小鲸鱼' + '后缀'.repeat(40)], items: [], fence: [], chars: 90, session: '' },
    { date: '2026-12-03', num: 1, title: '短正文', body: ['短正文里有小鲸鱼'], items: [], fence: [], chars: 10, session: '' },
    { date: '2026-12-04', num: 1, title: '空正文也有小鲸鱼', body: [], items: [], fence: [], chars: 0, session: '' },
  ];
  const r = searchView(entries, '小鲸鱼');
  assert.equal(r.total, 4);
  const byTitle = (t) => r.hits.find((h) => h.title === t);

  const titleOnly = byTitle('只有标题有小鲸鱼');
  assert.ok(titleOnly.snippet.length > 0, '只在标题命中也要有摘要');
  assert.ok(titleOnly.snippet.startsWith('开头一段普通正文。'), '标题命中取正文开头');
  assert.ok(titleOnly.snippet.length <= 122, '固定 120 字窗口 + 省略号');

  const bodyHit = byTitle('普通标题');
  assert.ok(bodyHit.snippet.includes('小鲸鱼'), '正文命中摘要含查询词');
  assert.ok(bodyHit.snippet.startsWith('…'), '窗口前有截断省略号');
  assert.ok(bodyHit.snippet.length <= 122);

  const short = byTitle('短正文');
  assert.equal(short.snippet, '短正文里有小鲸鱼', '短正文不截断也不加省略号');
  assert.equal(byTitle('空正文也有小鲸鱼').snippet, '', '空正文由界面显示占位');
});

test('client：检索/列表界面整理接线存在（去档位徽标、短中长筛选、两行标题、统一摘要、共享分栏）', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /badgeStyle \}/, '档位徽标样式不再出现在行/详情里（只留 typeBadgeStyle 展开）');
  assert.match(src, /\['', '全部', '不限档位'\], \['A', '短', 'A 档：≤600 字'\], \['B', '中', 'B 档：601–1500 字'\], \['C', '长', 'C 档：>1500 字'\]/);
  assert.doesNotMatch(src, /key: 'tier' \+ t/, '日志页不再有档位筛选');
  assert.match(src, /WebkitLineClamp: 2/);
  assert.match(src, /data-annals-splitter/);
  assert.match(src, /SIDE_KEY = 'dsh-annals\.sideWidth'/);
  assert.match(src, /const narrow = viewW > 0 && viewW < sideWidth \+ RIGHT_MIN/);
  assert.doesNotMatch(src, /var\(--annals-side-width\)/, '宽度不再挂根节点 CSS 变量（可继承属性会波及整棵子树样式）');
  assert.ok((src.match(/data-annals-left-col/g) || []).length >= 3, '日志左栏、检索左栏（及分界目标）带可拖拽标记');
  const dragMove = src.slice(src.indexOf('onPointerMove: (ev) => {'), src.indexOf('onPointerUp: finishSplit'));
  assert.ok(dragMove.length > 0, '找到分界线的 onPointerMove 处理段');
  assert.doesNotMatch(dragMove, /setSideWidth\(/, '拖动中不能逐次 setState：整棵视图重渲染会卡');
  assert.match(dragMove, /requestAnimationFrame/, '拖动更新按帧合并');
  assert.match(dragMove, /data-annals-left-col/, '拖动中直接写两页左列宽度');
  assert.match(dragMove, /data-annals-splitter/, '拖动中直接挪分界线');
  assert.doesNotMatch(dragMove, /document\.body/, '拖动中不碰 body 全局样式');
  assert.match(src, /contentVisibility: 'auto'/, '右栏条目块 / 检索命中启用 content-visibility');
  assert.match(src, /containIntrinsicSize: 'auto /, '离屏块有固有尺寸占位');
  assert.match(src, /data-annals-list-top/, '左栏只渲染视口附近的天（上下占位撑高度）');
  assert.match(src, /data-annals-list-bottom/);
  assert.match(src, /dayHeightsRef/, '左栏渲染后实测日期高度');
  assert.match(src, /splitDrag\) return undefined;[\s\S]{0,200}IntersectionObserver/, '拖动期间暂停展开新正文');
  assert.doesNotMatch(src, /hit\.snippet \? h\(/, '摘要行不再按 snippet 有无条件渲染');
  assert.match(src, /const excerpt = hit\.snippet \|\| '（无正文）'/);
});

test('client：左栏类型圆环（24px、四角色环配色、仅日志左栏与检索命中行）', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.ok(src.includes("dark: { '发现': '#55BFD6', '决策': '#BB7AE0', '避坑': '#E0685C', '交付': '#8FC56F', track: 'rgba(255,255,255,.16)' }"), '深色四色与轨道色');
  assert.ok(src.includes("light: { '发现': '#2E9FB7', '决策': '#925BD6', '避坑': '#D4554B', '交付': '#6BA54A', track: 'rgba(0,0,0,.16)' }"), '浅色同色相深一档');
  assert.ok(src.includes("['发现', 'M 12.63 3.02 A 9 9 0 0 1 20.98 11.37']"), '发现=右上弧');
  assert.ok(src.includes("['决策', 'M 20.98 12.63 A 9 9 0 0 1 12.63 20.98']"), '决策=右下弧');
  assert.ok(src.includes("['避坑', 'M 11.37 20.98 A 9 9 0 0 1 3.02 12.63']"), '避坑=左下弧');
  assert.ok(src.includes("['交付', 'M 3.02 11.37 A 9 9 0 0 1 11.37 3.02']"), '交付=左上弧');
  assert.ok(src.includes("const ringColors = ANNALS_TYPE_RING[colorScheme === 'light' ? 'light' : 'dark'];"), '圆环跟随宿主明暗取色');
  const ringFn = src.slice(src.indexOf('const typeRing = (entry) => {'), src.indexOf('const rowStyle = (isActive) => ({'));
  assert.ok(ringFn.length > 0, '找到 typeRing 定义');
  assert.match(ringFn, /width: 24, height: 24/, '圆环 24px');
  assert.match(ringFn, /fontSize: 11/, '圆心条号 11px');
  assert.match(ringFn, /stroke: values\.includes\(type\) \? ringColors\[type\] : ringColors\.track/, '有该 type 亮对应段，否则轨道色');
  assert.ok(ringFn.includes('data-annals-type-ring'), '圆环带可查询标记');
  assert.ok(ringFn.includes("'第 ' + numText + ' 条 · 类型：' + (values.length ? values.join('、') : '无')"), '悬停/无障碍文字含条号与类型');
  const logRow = src.slice(src.indexOf("'data-annals-row'"), src.indexOf("'list-bottom-pad'"));
  assert.match(logRow, /typeRing\(e\)/, '日志左栏标题行前放圆环');
  assert.doesNotMatch(logRow, /typeBadges\(e\)/, '日志左栏不再有标题下的类型文字徽标');
  const hitSeg = src.slice(src.indexOf('const searchHits = visibleHits.map'), src.indexOf('const detailSection ='));
  assert.match(hitSeg, /typeRing\(hit\)/, '检索命中行标题前放圆环');
  assert.doesNotMatch(hitSeg, /typeBadges\(hit\)/, '检索命中行不再有文字徽标');
  assert.doesNotMatch(hitSeg, /第 ' \+ hit\.num \+ ' 条/, '条号进圆环后 meta 不再重复写第 N 条');
  assert.match(hitSeg, /hit\.date \+ \(hit\.session \? ' · 有会话' : ''\)/, 'meta 行只留日期与会话标记');
  assert.match(hitSeg, /paddingLeft: 32/, 'meta 与摘要按圆环宽度缩进');
  const entrySeg = src.slice(src.indexOf('const entryBlock = (date, briefEntry) => {'), src.indexOf('const changeScope'));
  assert.match(entrySeg, /typeBadges\(e\)/, '右栏条目头仍用文字徽标');
  assert.match(src, /typeBadges\(detail\)/, '检索详情头仍用文字徽标');
  const badgeFn = src.slice(src.indexOf('const typeBadgeStyle = (value) => ({'), src.indexOf('const typeBadges = (entry) =>'));
  assert.ok(badgeFn.length > 0, '找到 typeBadgeStyle');
  assert.match(badgeFn, /color: ringColors\[value\] \|\| COLORS\.warn/, '右栏类型徽标与左栏圆环共用同一套四色');
});

test('client：切换会话范围后新露出的条目会重新接入正文展开与补拉（scope 进依赖）', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const ioSeg = src.slice(src.indexOf('// 视口附近才展开正文'), src.indexOf('// 右栏滚到哪一天'));
  assert.match(ioSeg, /\[tree, entriesByDay, projF, startDay, windowDays, fullDays, scope, splitDrag\]/, 'IntersectionObserver 依赖含 scope：否则「本会话→全部」新出现的非本会话块永远不被观察，正文空白');
  const ensureSeg = src.slice(src.indexOf('// 窗口内的天补齐全量条目'), src.indexOf('// 筛选把天数改短时'));
  assert.match(ensureSeg, /\[tree, entriesByDay, projF, windowDays, startDay, scope\]/, '补拉全量条目依赖含 scope');
  const clampSeg = src.slice(src.indexOf('// 筛选把天数改短时'), src.indexOf('// 跳转请求：等目标块渲染出来再滚过去'));
  assert.match(clampSeg, /\[tree, entriesByDay, projF, scope\]/, '窗口越界收敛依赖含 scope');
});
