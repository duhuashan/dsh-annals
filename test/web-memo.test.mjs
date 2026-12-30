// /annals/api/memos：备忘录的读取 / 新建 / 编辑 / 删除、开关关闭拒绝读写、格式损坏保护。
// 只认能解析到工作区的 session，不接受客户端 cwd；文件固定在工作区的 日志\备忘录.md。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { installWebApi } from '../lib/web/api.js';
import { loadLogs } from '../lib/query.js';

const MEMO_FILE = '备忘录.md';

function makeCtx(root) {
  const shellCalls = [];
  const versionOf = (file) => {
    try {
      return createHash('md5').update(readFileSync(file)).digest('hex');
    } catch {
      return undefined;
    }
  };
  const fs = {
    async resolve(p, opts = {}) {
      return { path: join(opts.cwd ?? root, p) };
    },
    processPath(target) {
      return target.path;
    },
    async stat(target) {
      try {
        const s = statSync(target.path);
        return { kind: s.isDirectory() ? 'directory' : 'file', size: s.size, version: versionOf(target.path) };
      } catch {
        return undefined;
      }
    },
    async readText(target) {
      return readFileSync(target.path, 'utf8');
    },
    async writeText(target, content, expected) {
      if (expected?.kind === 'createIfAbsent' && existsSync(target.path)) {
        const err = new Error('already created');
        err.code = 'FS_NOT_OBSERVED';
        throw err;
      }
      if (expected && expected.kind === 'replaceIfVersion' && expected.version !== versionOf(target.path)) {
        const err = new Error('stale');
        err.code = 'FS_STALE_VERSION';
        throw err;
      }
      writeFileSync(target.path, content, 'utf8');
      return { operation: 'modify' };
    },
  };
  const shell = {
    resolve(request) {
      shellCalls.push({ command: request.command, workdir: request.workdir, stdin: request.stdin });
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

function mount(root, overrides = {}) {
  let handler;
  const web = {
    register(route) {
      handler = route.handler;
      return () => {};
    },
  };
  const { ctx } = makeCtx(root);
  installWebApi(web, {
    cwds: () => [root],
    workspaceForSession: (sid) => (sid === 's-known' ? root : undefined),
    writeAvailable: () => true,
    editAvailable: () => true,
    memoAvailable: () => true,
    ctx,
    ...overrides,
  });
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

function tmpWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'annals-web-memo-'));
  mkdirSync(join(root, '日志', '.git'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const briefEntry = (num, title) => [
  `${num}. [id=abcdef0${num}][time=0${num}:00:00][tier=B][project=annals][fmt=v3]`,
  '',
  `   **${title}**`,
  '',
  `   正文 ${num}。`,
  '',
].join('\n');

test('/annals/api/memos：开关关时 GET/POST 都 409，已有文件原样保留', async (t) => {
  const root = tmpWorkspace(t);
  const file = join(root, '日志', MEMO_FILE);
  writeFileSync(file, '# 备忘录\r\n\r\n## 2026-12-28 09:30:00\r\n\r\n原来的内容\r\n', 'utf8');
  const handler = mount(root, { memoAvailable: () => false });

  let r = await call(handler, 'GET', '/annals/api/memos?session=s-known');
  assert.equal(r.code, 409);
  assert.match(r.json.error, /备忘录未开启/);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '不该写进去' });
  assert.equal(r.code, 409);
  assert.equal(readFileSync(file, 'utf8'), '# 备忘录\r\n\r\n## 2026-12-28 09:30:00\r\n\r\n原来的内容\r\n');

  // 关闭时不联网也能拒：即使 session 无效，也先报未开启
  r = await call(handler, 'GET', '/annals/api/memos');
  assert.equal(r.code, 409);
});

test('/annals/api/memos：校验 session / 请求体 / action；无文件不建文件', async (t) => {
  const root = tmpWorkspace(t);
  const handler = mount(root);
  const file = join(root, '日志', MEMO_FILE);

  let r = await call(handler, 'GET', '/annals/api/memos');
  assert.equal(r.code, 400);
  r = await call(handler, 'GET', '/annals/api/memos?session=unknown');
  assert.equal(r.code, 404);
  r = await call(handler, 'GET', '/annals/api/memos?session=' + encodeURIComponent('../x'));
  assert.equal(r.code, 404);
  r = await call(handler, 'POST', '/annals/api/memos', '{not json');
  assert.equal(r.code, 400);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 'unknown', action: 'create', text: 'x' });
  assert.equal(r.code, 404);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'wat', text: 'x' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /action 必须是/);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '   ' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /不能为空/);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'update', time: 'bad', text: 'x' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /缺少或无效的备忘时间/);
  assert.equal(existsSync(file), false, '读取与无效请求都不应创建文件');

  // 未知 session + 任意 cwd 参数不能把文件带到别处
  r = await call(handler, 'GET', '/annals/api/memos?session=unknown&cwd=' + encodeURIComponent(root));
  assert.equal(r.code, 404);
});

test('/annals/api/memos：create → GET 倒序 → update 保时间 → delete；落盘 CRLF 且自动提交', async (t) => {
  const root = tmpWorkspace(t);
  const handler = mount(root);
  const file = join(root, '日志', MEMO_FILE);

  let r = await call(handler, 'GET', '/annals/api/memos?session=s-known');
  assert.equal(r.code, 200);
  assert.deepEqual(r.json.entries, []);

  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '第一条\n第二行' });
  assert.equal(r.code, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.entries.length, 1);
  const firstTime = r.json.entries[0].time;
  assert.match(firstTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(r.json.entries[0].text, '第一条\n第二行');
  assert.equal(r.json.commit.ok, true);

  const raw = readFileSync(file, 'utf8');
  assert.match(raw, /\r\n/);
  assert.equal(raw.replace(/\r\n/g, '').includes('\n'), false, '文件应为 CRLF');
  assert.match(raw, /^# 备忘录\r\n\r\n## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\r\n\r\n第一条\r\n第二行\r\n$/);

  // 第二条落在最上面（倒序）
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '第二条' });
  assert.equal(r.code, 200);
  assert.equal(r.json.entries.length, 2);
  assert.equal(r.json.entries[0].text, '第二条');
  assert.equal(r.json.entries[1].text, '第一条\n第二行');
  const secondTime = r.json.entries[0].time;

  r = await call(handler, 'GET', '/annals/api/memos?session=s-known');
  assert.equal(r.json.entries.length, 2);
  assert.equal(r.json.entries[0].time, secondTime);

  // 编辑第一条：时间不变，正文更新
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'update', time: firstTime, text: '改过的第一条' });
  assert.equal(r.code, 200);
  assert.equal(r.json.entries.find((e) => e.time === firstTime).text, '改过的第一条');

  // 删除第二条
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'delete', time: secondTime });
  assert.equal(r.code, 200);
  assert.deepEqual(r.json.entries.map((e) => e.time), [firstTime]);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'delete', time: secondTime });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /找不到这条备忘/);
});

test('/annals/api/memos：并发首次新建不能静默覆盖已保存的备忘', { timeout: 5000 }, async (t) => {
  const root = tmpWorkspace(t);
  const { ctx } = makeCtx(root);
  const file = join(root, '日志', MEMO_FILE);
  const stat = ctx.fs.stat;
  let absentReads = 0;
  let release;
  const bothObservedAbsent = new Promise((resolve) => { release = resolve; });
  // 强制两次请求在首次落盘前都观察到文件不存在，消除竞态测试的时序随机性。
  ctx.fs.stat = async (target) => {
    const result = await stat(target);
    if (target.path === file && result === undefined) {
      if (++absentReads === 2) release();
      await bothObservedAbsent;
    }
    return result;
  };
  const handler = mount(root, { ctx, workspaceForSession: () => root });
  const create = (session, text) => call(handler, 'POST', '/annals/api/memos', { session, action: 'create', text });
  const texts = ['会话 A 的备忘', '会话 B 的备忘'];
  const results = await Promise.all([create('s-a', texts[0]), create('s-b', texts[1])]);
  const success = results.findIndex((r) => r.code === 200);
  const failure = results.findIndex((r) => r.code === 400);
  const saved = await call(handler, 'GET', '/annals/api/memos?session=s-a');
  assert.deepEqual(results.map((r) => r.code).sort(), [200, 400],
    `不能两次都报成功但只保留一条：${JSON.stringify(saved.json.entries)}`);
  assert.match(results[failure].json.error, /被改动过，请刷新/);
  assert.deepEqual(saved.json.entries.map((e) => e.text), [texts[success]]);

  // 冲突请求保留原草稿，刷新后重试应追加而非覆盖。
  const retry = await create(failure === 0 ? 's-a' : 's-b', texts[failure]);
  assert.equal(retry.code, 200);
  assert.deepEqual(retry.json.entries.map((e) => e.text).sort(), [...texts].sort());
  const persisted = await call(handler, 'GET', '/annals/api/memos?session=s-a');
  assert.equal(persisted.code, 200);
  assert.deepEqual(persisted.json.entries.map((e) => e.text).sort(), [...texts].sort());
});

test('/annals/api/memos：文件损坏时 GET 500、POST 400 且不覆盖原文', async (t) => {
  const root = tmpWorkspace(t);
  const handler = mount(root);
  const file = join(root, '日志', MEMO_FILE);
  writeFileSync(file, '这不是合法的备忘录格式', 'utf8');

  let r = await call(handler, 'GET', '/annals/api/memos?session=s-known');
  assert.equal(r.code, 500);
  assert.match(r.json.error, /格式错误/);
  r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '新内容' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /格式错误/);
  assert.equal(readFileSync(file, 'utf8'), '这不是合法的备忘录格式');
});

test('/annals/api/briefs：带 memoAvailable（完整响应与 since 命中都带），备忘录不进日志', async (t) => {
  const root = tmpWorkspace(t);
  const dir = join(root, '日志', '2026-12');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '2026-12-06.md'), '# 2026-12-06\n\n' + briefEntry(1, '简报甲') + '\n', 'utf8');
  const handler = mount(root);

  const first = await call(handler, 'GET', '/annals/api/briefs?session=s-known');
  assert.equal(first.code, 200);
  assert.equal(first.json.memoAvailable, true);
  assert.equal(first.json.editAvailable, true);
  assert.equal(first.json.writeAvailable, true);
  const since = first.json.version;

  // 同版本命中 since：仍返回可用性标志
  const same = await call(handler, 'GET', '/annals/api/briefs?session=s-known&since=' + since);
  assert.equal(same.json.unchanged, true);
  assert.equal(same.json.memoAvailable, true);

  const off = mount(root, { memoAvailable: () => false });
  const second = await call(off, 'GET', '/annals/api/briefs?session=s-known&since=' + since);
  assert.equal(second.json.unchanged, true);
  assert.equal(second.json.memoAvailable, false, '开关切换后即使日志没变也能读到新状态');

  // 写一条备忘录后，日志解析结果不变
  let r = await call(handler, 'POST', '/annals/api/memos', { session: 's-known', action: 'create', text: '不入日志的备忘' });
  assert.equal(r.code, 200);
  const { entries } = loadLogs(join(root, '日志'));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, '简报甲');
  const after = await call(handler, 'GET', '/annals/api/briefs?session=s-known');
  assert.equal(after.json.totalEntries, 1);
  assert.equal(after.json.entries['2026-12-06'].length, 1);
});
