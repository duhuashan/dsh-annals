// /annals/api/stream：按天一次取全量（含逐行源行号），供右栏流式视图懒加载。
// 只认 YYYY-MM-DD 日期；返回形状与 /entry 相同，客户端按天缓存后直接渲染。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installWebApi } from '../lib/web/api.js';

const entry = (num, title, extra = '') =>
  [
    `${num}. [id=abcdef0${num}][time=0${num}:00:00][tier=B][project=annals][fmt=v3]${extra}`,
    '',
    `   **${title}**`,
    '',
    `   正文 ${num}。`,
    '',
  ].join('\n');

const day = (titles) => '# 2026-12-06\n\n' + titles.map((t, i) => entry(i + 1, t)).join('\n');

function mountApi(cwd) {
  let handler;
  const web = {
    register(route) {
      handler = route.handler;
      return () => {};
    },
  };
  installWebApi(web, { cwds: () => [cwd], workspaceForSession: () => cwd });
  return handler;
}

function get(handler, url) {
  return new Promise((resolve) => {
    const res = {
      code: 0,
      body: '',
      writeHead(code) {
        this.code = code;
        return this;
      },
      end(body) {
        this.body = body;
        resolve(this);
      },
    };
    handler({ method: 'GET', url }, res);
  });
}

test('/annals/api/stream 按天返回全量条目与逐行源行号', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-stream-'));
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-12-06.md'), day(['流式甲', '流式乙']) + '\n' + entry(3, '引用乙', '[ref=abcdef02]'));
    const handler = mountApi(root);
    const url = '/annals/api/stream?cwd=' + encodeURIComponent(root) + '&dates=2026-12-06,not-a-date';

    const res = await get(handler, url);
    assert.equal(res.code, 200);
    const payload = JSON.parse(res.body);
    assert.match(payload.version, /^[0-9a-f]{12}$/);
    // 非法日期被丢掉，只回请求的那一天
    assert.deepEqual(payload.days.map((d) => d.date), ['2026-12-06']);
    const list = payload.days[0].entries;
    assert.deepEqual(list.map((e) => e.num), [1, 2, 3]);
    const first = list[0];
    assert.equal(first.file, '2026-12/2026-12-06.md');
    assert.ok(first.line > 0);
    // 逐行源行号：正文与子项都带 { n, text }，n 是文件里的 1-based 行号
    assert.deepEqual(first.bodyLines.map((x) => x.text.trim()), ['正文 1。']);
    assert.ok(first.bodyLines.every((x) => x.n > 0));
    assert.deepEqual(first.itemLines, []);
    // 引用关系：第 3 条 ref 指向第 2 条，第 2 条要看到入链
    assert.deepEqual(list[2].ref, ['abcdef02']);
    assert.deepEqual(list[1].inRefs, [{ date: '2026-12-06', num: 3, title: '引用乙' }]);
    assert.equal(list[1].supersededBy, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('/annals/api/stream 不存在的日期返回空条目', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-stream-empty-'));
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-12-06.md'), day(['只一天']));
    const handler = mountApi(root);
    const res = await get(handler, '/annals/api/stream?cwd=' + encodeURIComponent(root) + '&dates=2026-12-09');
    assert.equal(res.code, 200);
    const payload = JSON.parse(res.body);
    assert.deepEqual(payload.days, [{ date: '2026-12-09', entries: [] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
