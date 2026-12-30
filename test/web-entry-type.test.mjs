// /annals/api/entry 的 type 必填校验、编辑回填/保存，以及各读取接口的 type 透传。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { installWebApi } from '../lib/web/api.js';

const ENTRY = (num, fields, title, body) => [
  `${num}. [id=abcdef0${num}][time=0${num}:00:00][tier=A][fmt=v3]${fields}`,
  '',
  `   **${title}**`,
  '',
  `   ${body}`,
  '',
].join('\n');

const DAY = (date, entries) => `# ${date}\n\n` + entries.join('\n');

function makeCtx(root) {
  const shellCalls = [];
  const versionOf = (file) => {
    try { return createHash('md5').update(readFileSync(file)).digest('hex'); } catch { return undefined; }
  };
  const fs = {
    async resolve(p, opts = {}) { return { path: join(opts.cwd ?? root, p) }; },
    processPath(target) { return target.path; },
    async stat(target) {
      try {
        const s = statSync(target.path);
        return { kind: s.isDirectory() ? 'directory' : 'file', size: s.size, version: versionOf(target.path) };
      } catch { return undefined; }
    },
    async readText(target) { return readFileSync(target.path, 'utf8'); },
    async writeText(target, content, expected) {
      if (expected && expected.kind === 'replaceIfVersion' && expected.version !== versionOf(target.path)) {
        const err = new Error('stale');
        err.code = 'FS_STALE_VERSION';
        throw err;
      }
      writeFileSync(target.path, content, 'utf8');
      return { operation: 'modify' };
    },
    async deleteFile(target) {
      try { rmSync(target.path, { force: true }); } catch { /* 测试替身 */ }
      return { operation: 'delete' };
    },
  };
  const shell = {
    resolve(request) {
      shellCalls.push(request);
      return { ...request };
    },
    async execute(spec) {
      return {
        result: async () => ({
          exitCode: 0,
          stdout: { text: spec.command.startsWith('git commit') ? '[main abc1234] ok' : '' },
          stderr: { text: '' },
        }),
      };
    },
  };
  return { ctx: { fs, shell }, shellCalls };
}

function mount(root) {
  let handler;
  const { ctx } = makeCtx(root);
  installWebApi({ register(route) { handler = route.handler; return () => {}; } }, {
    cwds: () => [root],
    workspaceForSession: (sid) => (sid === 's-known' ? root : undefined),
    sessionForSession: (sid) => (sid === 's-known' ? { id: 's-root' } : undefined),
    editAvailable: () => true,
    writeAvailable: () => true,
    ctx,
  });
  return handler;
}

function call(handler, method, url, body) {
  return new Promise((resolve) => {
    const res = {
      code: 0,
      body: '',
      writeHead(code) { this.code = code; return this; },
      end(body) { this.body = body; resolve(this); },
    };
    if (method === 'POST') {
      const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
      req.method = 'POST';
      req.url = url;
      handler(req, res);
    } else {
      handler({ method, url }, res);
    }
  }).then((r) => ({ code: r.code, json: JSON.parse(r.body || '{}') }));
}

function tmpWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'annals-web-entry-type-'));
  mkdirSync(join(root, '日志', '.git'), { recursive: true });
  mkdirSync(join(root, '日志', '2026-12'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function post(handler, body) {
  return call(handler, 'POST', '/annals/api/entry', { session: 's-known', ...body });
}

test('Web API create：type 必填，合法多值写入 [type=…]；非法值不落盘', async (t) => {
  const root = tmpWorkspace(t);
  const file = join(root, '日志', '2026-12', '2026-12-06.md');
  const original = DAY('2026-12-06', [ENTRY(1, '[type=决策]', '旧条目', '旧正文。')]);
  writeFileSync(file, original, 'utf8');
  const handler = mount(root);
  const base = { action: 'create', date: '2026-12-06', title: '新条目', body: '新正文。', items: ['子项'] };

  for (const body of [
    { ...base },
    { ...base, type: [] },
    { ...base, type: '决策' },
    { ...base, type: ['决策', '乱写'] },
  ]) {
    const r = await post(handler, body);
    assert.equal(r.code, 400, `应拒绝非法 type：${JSON.stringify(body.type)}`);
    assert.match(r.json.error, /type|可选值/);
    assert.equal(readFileSync(file, 'utf8'), original, '被拒请求不能写文件');
  }

  const ok = await post(handler, { ...base, type: ['发现', '决策'] });
  assert.equal(ok.code, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.ok, true);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /\[fmt=v3\]\[type=发现\]\[type=决策\]/);
  assert.ok(!text.includes('[type=发现;决策]'));
});

test('Web API update：type 可选；给了就校验并保存，空数组合法性拒绝，老条目缺 type 不报错', async (t) => {
  const root = tmpWorkspace(t);
  const file = join(root, '日志', '2026-12', '2026-12-06.md');
  writeFileSync(file, DAY('2026-12-06', [
    ENTRY(1, '[type=决策][project=annals]', '第一条', '原文。'),
    ENTRY(2, '', '老条目', '旧格式正文。'),
  ]), 'utf8');
  const handler = mount(root);

  let r = await post(handler, { action: 'update', date: '2026-12-06', num: 1, title: '第一条改', body: '新正文。', items: [], type: ['避坑', '交付'] });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  let text = readFileSync(file, 'utf8');
  assert.ok(!text.includes('[type=决策]'));
  assert.match(text, /\[fmt=v3\]\[type=避坑\]\[type=交付\]\[project=annals\]/);
  assert.ok(text.includes('第一条改'));

  r = await post(handler, { action: 'update', date: '2026-12-06', num: 1, title: '第一条再改', body: '再改正文。', items: [] });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  text = readFileSync(file, 'utf8');
  assert.ok(text.includes('[type=避坑][type=交付]'), '省略 type 时保留原值');

  r = await post(handler, { action: 'update', date: '2026-12-06', num: 1, title: '第一条再改', body: '再改正文。', items: [], project: 'dsh', type: ['决策'] });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  text = readFileSync(file, 'utf8');
  assert.match(text, /\[fmt=v3\]\[type=决策\]\[project=dsh\]/, '改项目键与 type 时顺序仍为 fmt → type → project');

  r = await post(handler, { action: 'update', date: '2026-12-06', num: 1, title: '第一条再改', body: '再改正文。', items: [], type: [] });
  assert.equal(r.code, 400, '编辑时给了空数组应拒绝');
  r = await post(handler, { action: 'update', date: '2026-12-06', num: 1, title: '第一条再改', body: '再改正文。', items: [], type: ['未知'] });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /不合法/);

  r = await post(handler, { action: 'update', date: '2026-12-06', num: 2, title: '老条目改', body: '补类型正文。', items: [], type: ['决策'] });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  text = readFileSync(file, 'utf8');
  assert.match(text, /2\. \[id=[^\]]+\]\[time=[^\]]+\]\[tier=[^\]]+\]\[fmt=v3\]\[type=决策\]/);
});

test('Web API 读取接口透传 type；缺 type 的老条目返回空数组', async (t) => {
  const root = tmpWorkspace(t);
  const file = join(root, '日志', '2026-12', '2026-12-06.md');
  writeFileSync(file, DAY('2026-12-06', [
    ENTRY(1, '[type=决策][type=避坑]', '带类型', '正文。'),
    ENTRY(2, '', '不带类型', '老正文。'),
  ]), 'utf8');
  const handler = mount(root);
  const base = '/annals/api/';
  const query = '?session=s-known';

  let r = await call(handler, 'GET', base + 'briefs' + query);
  assert.equal(r.code, 200);
  assert.deepEqual(r.json.entries['2026-12-06'][0].type, ['决策', '避坑']);
  assert.deepEqual(r.json.entries['2026-12-06'][1].type, []);

  r = await call(handler, 'GET', base + 'stream' + query + '&dates=2026-12-06');
  assert.equal(r.code, 200);
  assert.deepEqual(r.json.days[0].entries[0].type, ['决策', '避坑']);
  assert.deepEqual(r.json.days[0].entries[1].type, []);

  r = await call(handler, 'GET', base + 'entry' + query + '&date=2026-12-06&num=1');
  assert.equal(r.code, 200);
  assert.deepEqual(r.json.entry.type, ['决策', '避坑']);
  r = await call(handler, 'GET', base + 'entry' + query + '&date=2026-12-06&num=2');
  assert.deepEqual(r.json.entry.type, []);

  r = await call(handler, 'GET', base + 'search' + query + '&q=类型');
  assert.equal(r.code, 200);
  assert.ok(r.json.hits.some((h) => Array.isArray(h.type)));
});

test('client：新建无默认 type、编辑回填，表单校验与徽标接线存在', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.match(src, /const ENTRY_TYPE_OPTIONS = \['发现', '决策', '避坑', '交付'\]/);
  assert.match(src, /type: \[\], deleteWholeDay/);
  assert.match(src, /type: Array\.isArray\(entry\.type\) \? entry\.type\.slice\(\) : \[\]/);
  assert.match(src, /payload\.type = cur\.type/);
  assert.match(src, /typeBadges\(detail\)/);
  assert.match(src, /事件类型（至少选一类，可多选）/);
});
