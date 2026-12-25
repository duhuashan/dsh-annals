// /annals/api/mute：会话级「暂停写日志」开关的读取与切换。
// Host 只接受能解析到工作区的 session id；界面传来的 cwd 一律不认。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { installWebApi } from '../lib/web/api.js';
import { readSessionMutes } from '../lib/core/session-mutes.js';

function mount(root, overrides = {}) {
  let handler;
  const web = {
    register(route) {
      handler = route.handler;
      return () => {};
    },
  };
  const deps = {
    cwds: () => [root],
    workspaceForSession: (sid) => (sid === 's-known' || sid === 's-other' ? root : undefined),
    writeAvailable: () => true,
    ...overrides,
  };
  installWebApi(web, deps);
  return handler;
}

function call(handler, method, url, body) {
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
    if (method === 'POST') {
      const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}))]);
      req.method = 'POST';
      req.url = url;
      handler(req, res);
    } else {
      handler({ method, url }, res);
    }
  }).then((r) => ({ code: r.code, json: JSON.parse(r.body || '{}') }));
}

test('/annals/api/mute：GET 读状态，POST 按 session 切换并持久化', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'annals-mute-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志'), { recursive: true });
  const handler = mount(root);

  let r = await call(handler, 'GET', '/annals/api/mute?session=s-known');
  assert.equal(r.code, 200);
  assert.equal(r.json.available, true);
  assert.equal(r.json.muted, false);

  r = await call(handler, 'POST', '/annals/api/mute', { session: 's-known', muted: true });
  assert.equal(r.code, 200);
  assert.equal(r.json.muted, true);
  assert.equal(readSessionMutes(root).muted['s-known'] !== undefined, true);

  r = await call(handler, 'GET', '/annals/api/mute?session=s-known');
  assert.equal(r.json.muted, true);
  r = await call(handler, 'GET', '/annals/api/mute?session=s-other');
  assert.equal(r.json.muted, false, '一个 session 的开关不影响另一个');

  r = await call(handler, 'POST', '/annals/api/mute', { session: 's-known', muted: false });
  assert.equal(r.code, 200);
  assert.equal(r.json.muted, false);
  assert.deepEqual(readSessionMutes(root).muted, {});
});

test('/annals/api/mute：校验 session、布尔值与 JSON；关闭写工具时返回 409', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'annals-mute-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志'), { recursive: true });
  const handler = mount(root);

  assert.equal((await call(handler, 'GET', '/annals/api/mute')).code, 400);
  assert.equal((await call(handler, 'GET', '/annals/api/mute?session=' + encodeURIComponent('../x'))).code, 404);
  assert.equal((await call(handler, 'GET', '/annals/api/mute?session=unknown')).code, 404);
  assert.equal((await call(handler, 'POST', '/annals/api/mute', { session: 's-known', muted: 'yes' })).code, 400);
  assert.equal((await call(handler, 'POST', '/annals/api/mute', '{not json')).code, 400);
  assert.equal((await call(handler, 'POST', '/annals/api/mute', { session: 'unknown', muted: true })).code, 404);
  assert.equal(readSessionMutes(root).exists, false, '无效请求不得创建状态文件');

  const disabled = mount(root, { writeAvailable: () => false });
  let r = await call(disabled, 'GET', '/annals/api/mute?session=s-known');
  assert.equal(r.code, 200);
  assert.equal(r.json.available, false);
  r = await call(disabled, 'POST', '/annals/api/mute', { session: 's-known', muted: true });
  assert.equal(r.code, 409);
  assert.equal(readSessionMutes(root).exists, false);
});

test('/annals/api/mute：损坏状态仍可 GET，但 POST 如实返回 500 且不改文件', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'annals-mute-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志'), { recursive: true });
  mkdirSync(join(root, '.dsh'), { recursive: true });
  const file = join(root, '.dsh', 'annals-sessions.json');
  writeFileSync(file, '{broken', 'utf8');
  const handler = mount(root);

  let r = await call(handler, 'GET', '/annals/api/mute?session=s-known');
  assert.equal(r.code, 200);
  assert.equal(r.json.muted, false);
  assert.equal(r.json.corrupt, true);

  r = await call(handler, 'POST', '/annals/api/mute', { session: 's-known', muted: true });
  assert.equal(r.code, 500);
  assert.match(r.json.error, /状态文件损坏/);
  assert.equal(readFileSync(file, 'utf8'), '{broken', '损坏文件不得被覆盖');
});
