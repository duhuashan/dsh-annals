// DSH 文件写入兼容层：0.4.1-alpha.1 的 FsWriteOptions 与旧式 expected 守卫。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';

import {
  compareDshVersion,
  usesFsWriteOptions,
  writeTextCompat,
  WORKSPACE_CREATE_MODE,
} from '../lib/core/fs-compat.js';
import { initWorkspace, writeLogEntry } from '../lib/core/impl.js';
import { updateLogEntry } from '../lib/core/authoring.js';
import { localDate } from '../lib/core/messages.js';

test('compareDshVersion：SemVer 主次修订与预发布优先级', () => {
  assert.equal(compareDshVersion('0.4.0-rc.1', '0.4.0-rc.2'), -1);
  assert.equal(compareDshVersion('0.4.0-rc.2', '0.4.1-alpha.1'), -1);
  assert.equal(compareDshVersion('0.4.1-alpha.1', '0.4.1-alpha.1'), 0);
  assert.equal(compareDshVersion('0.4.1-alpha.2', '0.4.1-alpha.1'), 1);
  assert.equal(compareDshVersion('0.4.1', '0.4.1-alpha.1'), 1);
  assert.equal(compareDshVersion('0.4.1-alpha.10', '0.4.1-alpha.2'), 1);
  assert.equal(compareDshVersion('not-a-version', '0.4.1-alpha.1'), null);
});

test('usesFsWriteOptions：0.4.1-alpha.1 起切新参数，旧版本与缺失版本走旧参数', () => {
  for (const v of ['0.3.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.2+build.1']) {
    assert.equal(usesFsWriteOptions(v), false, v);
  }
  for (const v of ['0.4.1-alpha.1', '0.4.1-alpha.2', '0.4.1', '0.5.0']) {
    assert.equal(usesFsWriteOptions(v), true, v);
  }
  assert.equal(usesFsWriteOptions(undefined), false);
  assert.equal(usesFsWriteOptions('unknown'), false);
});

test('writeTextCompat：旧宿主传 expected，0.4.1-alpha.1 传 { createMode, expected }', async () => {
  const calls = [];
  const fs = { async writeText(...args) { calls.push(args); } };
  const guard = { kind: 'replaceIfVersion', version: 'v1' };

  const oldCtx = {
    fs,
    get(name) { return name === 'profileContext' ? { runtimeVersion: '0.4.0-rc.2' } : undefined; },
  };
  await writeTextCompat(oldCtx, 'target', 'text', guard, 'signal', 'policy');
  assert.deepEqual(calls.at(-1), ['target', 'text', guard, 'signal', 'policy']);
  await writeTextCompat(oldCtx, 'target', 'text', undefined, undefined, 'policy');
  assert.deepEqual(calls.at(-1), ['target', 'text', undefined, undefined, 'policy']);

  const newCtx = {
    fs,
    get(name) { return name === 'profileContext' ? { runtimeVersion: '0.4.1-alpha.1' } : undefined; },
  };
  await writeTextCompat(newCtx, 'target', 'text', guard, 'signal', 'policy');
  assert.deepEqual(calls.at(-1), [
    'target',
    'text',
    { createMode: WORKSPACE_CREATE_MODE, expected: guard },
    'signal',
    'policy',
  ]);
  await writeTextCompat(newCtx, 'target', 'text', undefined, undefined, 'policy');
  assert.deepEqual(calls.at(-1), [
    'target',
    'text',
    { createMode: WORKSPACE_CREATE_MODE },
    undefined,
    'policy',
  ]);
});

/** 复刻 dsh-util-file-operations 0.4.1-alpha.1 的 requireWriteOptions 校验。 */
function validateAlphaWriteOptions(options) {
  const invalid = () => {
    const err = new Error('invalid FsWriteOptions');
    err.code = 'FS_INVALID_ARGUMENT';
    return err;
  };
  if (typeof options !== 'object' || options === null || !('createMode' in options)) throw invalid();
  if (Object.keys(options).some((key) => key !== 'createMode' && key !== 'expected')) throw invalid();
  const { createMode } = options;
  if (!Number.isInteger(createMode) || createMode < 0 || createMode > 0o777) throw invalid();
  const guard = 'expected' in options ? options.expected : undefined;
  if (guard === undefined) return options;
  if (typeof guard !== 'object' || guard === null || !('kind' in guard)) throw invalid();
  if (guard.kind === 'createIfAbsent' && Object.keys(guard).length === 1) return options;
  if (guard.kind === 'replaceIfVersion' && typeof guard.version === 'string' && Object.keys(guard).length === 2) return options;
  throw invalid();
}

test('alpha.1 严格校验：旧式第三参数会被拒，兼容层的新参数通过且保留守卫', async () => {
  assert.throws(
    () => validateAlphaWriteOptions({ kind: 'createIfAbsent' }),
    (err) => err.code === 'FS_INVALID_ARGUMENT',
  );

  const calls = [];
  const fs = {
    async writeText(target, content, options) {
      validateAlphaWriteOptions(options);
      calls.push({ target, content, options });
    },
  };
  const ctx = {
    fs,
    get(name) { return name === 'profileContext' ? { runtimeVersion: '0.4.1-alpha.1' } : undefined; },
  };
  const guard = { kind: 'createIfAbsent' };
  await writeTextCompat(ctx, 't', 'c', guard, undefined, 'policy');
  assert.deepEqual(calls.at(-1).options, { createMode: 0o644, expected: guard });
});

/** 真磁盘 + 严格 alpha.1 校验的宿主 fs，用来验证 annals 真实写路径。 */
function makeStrictFs() {
  const store = new Map();
  const writes = [];
  const rec = (p) => {
    if (!store.has(p)) store.set(p, { content: null, version: 0 });
    return store.get(p);
  };
  return {
    writes,
    async resolve(p, opts = {}) { return { path: resolvePath(opts.cwd ?? process.cwd(), p) }; },
    processPath(t) { return t.path; },
    async stat(t) {
      const r = rec(t.path);
      return r.content === null ? undefined : { version: 'v' + r.version, kind: 'file', size: r.content.length };
    },
    async readText(t) { return rec(t.path).content ?? ''; },
    async writeText(t, content, options, _signal, policy) {
      validateAlphaWriteOptions(options);
      const r = rec(t.path);
      if (options.expected?.kind === 'createIfAbsent' && r.content !== null) {
        const err = new Error('already exists'); err.code = 'FS_NOT_OBSERVED'; throw err;
      }
      if (options.expected?.kind === 'replaceIfVersion' && (r.content === null || 'v' + r.version !== options.expected.version)) {
        const err = new Error('stale version'); err.code = 'FS_STALE_VERSION'; throw err;
      }
      const existed = r.content !== null;
      r.content = content; r.version += 1;
      mkdirSync(dirname(t.path), { recursive: true });
      writeFileSync(t.path, content, 'utf8');
      writes.push({ path: t.path, options, hasPolicy: policy !== undefined });
      return { operation: existed ? 'update' : 'create', version: 'v' + r.version };
    },
    async deleteFile(t) {
      const r = rec(t.path);
      r.content = null; r.version += 1;
    },
  };
}

const strictShell = {
  resolve({ command, workdir, sandboxPolicy }) { return { command, workdir, sandboxPolicy }; },
  async execute(spec) {
    try {
      const stdout = execFileSync(spec.command, { cwd: spec.workdir, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { result: async () => ({ exitCode: 0, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }) };
    } catch (err) {
      return { result: async () => ({ exitCode: err.status ?? 1, stdout: { text: String(err.stdout ?? ''), truncated: false }, stderr: { text: String(err.stderr ?? err.message), truncated: false } }) };
    }
  },
};

test('集成：alpha.1 严格校验下 initWorkspace 与 writeLogEntry 全部写入通过', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-fs-compat-'));
  try {
    const fs = makeStrictFs();
    const ctx = {
      fs,
      shell: strictShell,
      logger: { info() {}, warn() {} },
      get(name) {
        if (name === 'profileContext') return { runtimeVersion: '0.4.1-alpha.1' };
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: root }) };
        return undefined;
      },
    };
    const session = { id: 'fs-compat-session' };
    await initWorkspace(ctx, root, session);
    const report = await writeLogEntry(ctx, root, session, { title: '兼容写入', body: 'alpha.1 路径。', time: '00:01:00' });
    assert.match(report, /已写入/);
    const today = localDate();
    const logPath = join(root, '日志', today.slice(0, 7), `${today}.md`);
    const logText = readFileSync(logPath, 'utf8');
    assert.match(logText, /兼容写入/);
    await updateLogEntry(ctx, root, session, { date: today, num: 1, title: '兼容写入（改）' });
    assert.match(readFileSync(logPath, 'utf8'), /兼容写入（改）/);
    assert.ok(fs.writes.length > 0);
    assert.ok(fs.writes.every((w) => w.options.createMode === 0o644 && w.hasPolicy), '每次写入都应带 createMode 与 sandboxPolicy');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
