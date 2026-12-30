// 并发版本守卫测试：验证 writeLogEntry 在「读-改-写」之间文件被改过时，
// 不会拿旧底稿整篇覆盖（丢条目），而是撞 FS_STALE_VERSION 后重读重算再写。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';

import { initWorkspace, writeLogEntry, composeEntryBlock } from '../lib/core/impl.js';
import { localDate } from '../lib/core/messages.js';

/** 带 version 语义的真实磁盘 fs 适配器：writeText 校验 expected，不符抛 FS_STALE_VERSION。 */
function makeStoreFs() {
  const store = new Map(); // abs -> { content:string|null, version:number }
  const attempts = new Map(); // abs -> 写尝试次数
  const rec = (p) => { if (!store.has(p)) store.set(p, { content: null, version: 0 }); return store.get(p); };
  let beforeWrite = null;

  const fs = {
    async resolve(p, opts = {}) { return { path: resolvePath(opts.cwd ?? process.cwd(), p) }; },
    processPath(t) { return t.path; },
    async stat(t) {
      const r = rec(t.path);
      return r.content === null ? undefined : { version: 'v' + r.version, type: 'file', size: r.content.length };
    },
    async readText(t) { return rec(t.path).content ?? ''; },
    async writeText(t, content, expected) {
      const r = rec(t.path);
      attempts.set(t.path, (attempts.get(t.path) ?? 0) + 1);
      if (beforeWrite) beforeWrite(t.path, r);
      if (expected && expected.kind === 'createIfAbsent' && r.content !== null) {
        const e = new Error('already exists'); e.code = 'FS_NOT_OBSERVED'; throw e;
      }
      if (expected && expected.kind === 'replaceIfVersion' && (r.content === null || ('v' + r.version) !== expected.version)) {
        const e = new Error('stale version'); e.code = 'FS_STALE_VERSION'; throw e;
      }
      const existed = r.content !== null;
      r.content = content; r.version += 1;
      mkdirSync(dirname(t.path), { recursive: true });
      writeFileSync(t.path, content, 'utf8');
      return { operation: existed ? 'update' : 'create', version: 'v' + r.version };
    },
    async deleteFile(t) {
      const r = rec(t.path); r.content = null; r.version += 1;
      if (existsSync(t.path)) unlinkSync(t.path);
    },
  };
  return { fs, attempts, setBeforeWrite(fn) { beforeWrite = fn; } };
}

const shell = {
  resolve({ command, workdir, sandboxPolicy }) { return { command, workdir, sandboxPolicy }; },
  async execute(spec) {
    try {
      const stdout = execFileSync(spec.command, { cwd: spec.workdir, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { result: async () => ({ exitCode: 0, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }) };
    } catch (e) {
      return { result: async () => ({ exitCode: e.status ?? 1, stdout: { text: String(e.stdout ?? ''), truncated: false }, stderr: { text: String(e.stderr ?? e.message), truncated: false } }) };
    }
  },
};

function makeCtx(fs) {
  return {
    fs, shell,
    get(n) { return n === 'sandboxPolicy' ? { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) } : undefined; },
    logger: { info() {}, warn() {} },
  };
}

test('writeLogEntry：读-改-写之间文件被改过 → 拒旧底稿、重读重算、不丢条目', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-vg-'));
  try {
    const { fs, attempts, setBeforeWrite } = makeStoreFs();
    const ctx = makeCtx(fs);
    const session = { id: 'vg-session' };
    await initWorkspace(ctx, root, session);
    const today = localDate();
    const logPath = join(root, '日志', today.slice(0, 7), `${today}.md`);
    const key = resolvePath(logPath);

    // 第一条：正常写入
    await writeLogEntry(ctx, root, session, { title: '第一条', body: '正常写入。', time: '01:00:00', commit: false });
    const before = attempts.get(key) ?? 0;

    // 模拟并发写入者：在本次正式落盘前把一条合法条目追加进文件并抬高版本。
    let fired = false;
    setBeforeWrite((abs, r) => {
      if (fired || !abs.endsWith(`${today}.md`)) return;
      fired = true;
      const head = String(r.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
      const block = composeEntryBlock({ num: 2, id: '22222222', time: '01:30:00', tier: 'A', date: today, title: '外部并发条目', body: '另一会话写入。' });
      const next = `${head}\n\n${block}\n`;
      r.content = next; r.version += 1; writeFileSync(abs, next, 'utf8');
    });

    const report = await writeLogEntry(ctx, root, session, { title: '并发后写入', body: '本会话写入。', time: '02:00:00', commit: false });
    assert.match(report, /已写入/);

    const text = readFileSync(logPath, 'utf8');
    const nums = [...text.matchAll(/^(\d+)\. \[id=/gm)].map((m) => Number(m[1]));
    assert.deepEqual(nums, [1, 2, 3], '三条编号必须连续，外部条目不能被覆盖');
    assert.ok(text.includes('外部并发条目'), '外部并发写入的条目不丢');
    assert.ok(text.includes('并发后写入'), '本会话的条目要写入');

    const after = attempts.get(key) ?? 0;
    assert.equal(after - before, 2, '应经历一次 stale 拒绝 + 一次成功');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
