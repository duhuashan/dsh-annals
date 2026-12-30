// 备忘录（core/memo.js）：文件格式、时间、增改删与只提交单文件的边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync,
  existsSync, copyFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  parseMemoText, serializeMemoText, memoTimeString, isRealMemoTime, nextMemoTime,
  validateMemoText, readMemosFromDir, createMemo, updateMemo, deleteMemo,
} from '../lib/core/memo.js';
import { loadLogs } from '../lib/query.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 模拟宿主 fs/shell 的最小 ctx：真实读写临时目录、版本号取内容哈希、shell 只记调用。 */
function makeEnv(root) {
  const logDir = join(root, '日志');
  const writes = [];
  const shellCalls = [];
  const state = { failCommit: false, failAdd: false, onWrite: null };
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
    async writeText(target, content, expected, _signal, policy) {
      writes.push({ path: target.path, content, expected, hasPolicy: policy !== undefined });
      if (typeof state.onWrite === 'function') return state.onWrite(target, content, expected);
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
      let exitCode = 0;
      let stdout = '';
      let stderr = '';
      if (spec.command.startsWith('git commit')) {
        if (state.failCommit) {
          exitCode = 1;
          stderr = 'nothing to commit';
        } else {
          stdout = `[main abc1234] ${spec.stdin || ''}`;
        }
      } else if (spec.command.startsWith('git add') && state.failAdd) {
        exitCode = 1;
        stderr = 'add failed';
      }
      return {
        result: async () => ({ exitCode, stdout: { text: stdout }, stderr: { text: stderr } }),
      };
    },
  };
  return { root, logDir, fs, shell, writes, shellCalls, state };
}

function withEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'annals-memo-'));
  mkdirSync(join(root, '日志', '.git'), { recursive: true });
  const env = makeEnv(root);
  env.ctx = { fs: env.fs, shell: env.shell };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return env;
}

const AT = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s);

test('备忘录格式：解析 / 序列化往返（多行、空行、Markdown 形似内容、CRLF）', () => {
  const entries = [
    { time: '2026-12-28 09:30:00', text: '第一行\n\n第二段，**加粗** 和 `代码`\n## 小标题不算分隔' },
    { time: '2026-12-28 10:02:11', text: '另一条' },
  ];
  const text = serializeMemoText(entries);
  assert.equal(text.endsWith('\r\n'), true);
  assert.equal(text.includes('\n') && text.replace(/\r\n/g, '').includes('\n'), false, '落盘文件应为纯 CRLF');
  assert.match(text, /^# 备忘录\r\n\r\n## 2026-12-28 09:30:00\r\n\r\n/);
  assert.deepEqual(parseMemoText(text), entries);
  // 序列化按时间正序，不依赖入参顺序
  const reversed = serializeMemoText([...entries].reverse());
  assert.equal(reversed, text);
  // 空文件 / 只有标题
  assert.deepEqual(parseMemoText(''), []);
  assert.deepEqual(parseMemoText('# 备忘录\r\n'), []);
  assert.equal(serializeMemoText([]), '# 备忘录\r\n');
});

test('备忘录格式错误：坏时间、重复时间、空条目、标题前有杂物都整份拒绝', () => {
  assert.throws(() => parseMemoText('一段没有标题的文字'), /格式错误/);
  assert.throws(() => parseMemoText('# 别的标题\n\n## 2026-12-28 09:30:00\n\n正文'), /格式错误/);
  assert.throws(() => parseMemoText('## 2026-02-30 09:30:00\n\n正文'), /时间无效/);
  assert.throws(() => parseMemoText('## 2026-12-28 09:30:00\n\n甲\n\n## 2026-12-28 09:30:00\n\n乙'), /重复/);
  assert.throws(() => parseMemoText('## 2026-12-28 09:30:00\n\n   \n\n## 2026-12-28 09:31:00\n\n乙'), /没有正文/);
  assert.deepEqual(parseMemoText('# 备忘录\n\n## 2026-12-28 09:30:00\n\n甲'), [
    { time: '2026-12-28 09:30:00', text: '甲' },
  ]);
});

test('备忘录正文校验与时间生成：trim、撞秒递增、真实时间判断', () => {
  assert.equal(validateMemoText('  第一行\r\n第二行  '), '第一行\n第二行');
  assert.throws(() => validateMemoText('   \n '), /不能为空/);
  assert.throws(() => validateMemoText('x'.repeat(20001)), /最多 20000/);
  assert.throws(() => validateMemoText('前面\n## 2026-12-28 10:00:00\n后面'), /破坏文件格式/);
  assert.equal(validateMemoText('前面\n## 小标题\n后面'), '前面\n## 小标题\n后面');

  assert.equal(memoTimeString(AT(2026, 12, 28, 9, 5, 7)), '2026-12-28 09:05:07');
  assert.equal(isRealMemoTime('2026-12-28 09:05:07'), true);
  assert.equal(isRealMemoTime('2026-02-30 09:05:07'), false);
  assert.equal(isRealMemoTime('2026-12-28 24:00:00'), false);
  assert.equal(
    nextMemoTime(['2026-12-28 09:30:00', '2026-12-28 09:30:01'], AT(2026, 12, 28, 9, 30, 0)),
    '2026-12-28 09:30:02',
  );
  assert.equal(nextMemoTime([], AT(2026, 12, 28, 9, 30, 0)), '2026-12-28 09:30:00');
});

test('备忘录增改删：CRLF 落盘、时间不变、只提交该文件、删空保留标题', async (t) => {
  const env = withEnv(t);
  const { ctx, root, logDir } = env;
  const file = join(logDir, '备忘录.md');

  const first = await createMemo(ctx, root, undefined, { text: '第一条\r\n第二行' }, { now: AT(2026, 12, 28, 9, 30, 0) });
  assert.equal(first.entry.time, '2026-12-28 09:30:00');
  assert.equal(first.entry.text, '第一条\n第二行');
  assert.equal(first.commit.ok, true);
  assert.equal(existsSync(file), true);
  const raw = readFileSync(file, 'utf8');
  assert.equal(raw, '# 备忘录\r\n\r\n## 2026-12-28 09:30:00\r\n\r\n第一条\r\n第二行\r\n');
  assert.deepEqual(env.writes[0].expected, { kind: 'createIfAbsent' }, '首次创建不能覆盖并发创建的文件');

  // 同一秒再记一条：时间递增到下一秒；走 replaceIfVersion
  const second = await createMemo(ctx, root, undefined, { text: '第二条' }, { now: AT(2026, 12, 28, 9, 30, 0) });
  assert.equal(second.entry.time, '2026-12-28 09:30:01');
  assert.equal(env.writes[1].expected.kind, 'replaceIfVersion');
  assert.deepEqual(second.entries.map((e) => e.time), ['2026-12-28 09:30:01', '2026-12-28 09:30:00']);

  // 提交命令只碰 备忘录.md，工作目录是独立日志仓，提交信息经 stdin 传入
  assert.equal(env.shellCalls[0].command, 'git add -- "备忘录.md"');
  assert.equal(env.shellCalls[0].workdir, logDir);
  assert.equal(env.shellCalls[1].command, 'git commit -F - -- "备忘录.md"');
  assert.equal(env.shellCalls[1].stdin, 'docs: 备忘录 新增 2026-12-28 09:30:00');

  // 编辑：时间不变、正文更新、提交信息为「修改」
  const upd = await updateMemo(ctx, root, undefined, { time: '2026-12-28 09:30:00', text: '改过的第一条' });
  assert.equal(upd.entry.time, '2026-12-28 09:30:00');
  assert.equal(upd.entries.find((e) => e.time === '2026-12-28 09:30:00').text, '改过的第一条');
  assert.equal(env.shellCalls.at(-1).stdin, 'docs: 备忘录 修改 2026-12-28 09:30:00');

  // 内容没变：不写盘、不提交
  const callsBefore = env.shellCalls.length;
  const writesBefore = env.writes.length;
  const same = await updateMemo(ctx, root, undefined, { time: '2026-12-28 09:30:00', text: '改过的第一条' });
  assert.equal(same.commit.skipped, true);
  assert.equal(env.shellCalls.length, callsBefore);
  assert.equal(env.writes.length, writesBefore);

  // 删除两条；删空后文件保留，只剩标题
  const d1 = await deleteMemo(ctx, root, undefined, { time: '2026-12-28 09:30:01' });
  assert.deepEqual(d1.entries.map((e) => e.time), ['2026-12-28 09:30:00']);
  const d2 = await deleteMemo(ctx, root, undefined, { time: '2026-12-28 09:30:00' });
  assert.deepEqual(d2.entries, []);
  assert.equal(readFileSync(file, 'utf8'), '# 备忘录\r\n');
  assert.equal(env.shellCalls.at(-1).stdin, 'docs: 备忘录 删除 2026-12-28 09:30:00');
  assert.deepEqual(readMemosFromDir(logDir), []);

  // 找不到 / 无效时间
  await assert.rejects(() => updateMemo(ctx, root, undefined, { time: '2026-12-28 09:30:00', text: 'x' }), /找不到这条备忘/);
  await assert.rejects(() => deleteMemo(ctx, root, undefined, { time: '2026-12-28 09:30:00' }), /找不到这条备忘/);
  await assert.rejects(() => updateMemo(ctx, root, undefined, { time: 'bad', text: 'x' }), /缺少或无效的备忘时间/);
});

test('备忘录失败面：坏文件不覆盖、版本冲突报刷新、提交失败不回滚、非独立仓路径', async (t) => {
  const env = withEnv(t);
  const { ctx, root, logDir, state } = env;
  const file = join(logDir, '备忘录.md');

  // 损坏文件：拒绝写入，原文不动
  writeFileSync(file, '手工写的没有条目头的内容', 'utf8');
  assert.throws(() => readMemosFromDir(logDir), /格式错误/);
  await assert.rejects(() => createMemo(ctx, root, undefined, { text: '新的' }), /格式错误/);
  assert.equal(readFileSync(file, 'utf8'), '手工写的没有条目头的内容');
  assert.equal(env.writes.length, 0);

  // 版本冲突：给出刷新提示，不静默覆盖
  writeFileSync(file, '# 备忘录\r\n', 'utf8');
  state.onWrite = async () => {
    const err = new Error('stale');
    err.code = 'FS_STALE_VERSION';
    throw err;
  };
  await assert.rejects(() => createMemo(ctx, root, undefined, { text: '新的' }), /被改动过，请刷新/);
  state.onWrite = null;

  // 提交失败：内容已落盘，只返回 commit.ok=false
  state.failCommit = true;
  const r = await createMemo(ctx, root, undefined, { text: '提交会失败的一条' });
  state.failCommit = false;
  assert.equal(r.commit.ok, false);
  assert.match(r.commit.error, /nothing to commit/);
  assert.equal(readFileSync(file, 'utf8').includes('提交会失败的一条'), true);

  // 非独立日志仓：提交路径是 日志/备忘录.md、工作目录是工作区根
  const env2 = withEnv(t);
  rmSync(join(env2.logDir, '.git'), { recursive: true, force: true });
  await createMemo(env2.ctx, env2.root, undefined, { text: '主仓模式' });
  assert.equal(env2.shellCalls[0].workdir, env2.root);
  assert.equal(env2.shellCalls[0].command, 'git add -- "日志/备忘录.md"');
  assert.equal(env2.shellCalls[1].command, 'git commit -F - -- "日志/备忘录.md"');
});

test('备忘录不进入日志扫描与索引：生成器照常只处理日期文件', async (t) => {
  const env = withEnv(t);
  const { ctx, root, logDir } = env;
  await createMemo(ctx, root, undefined, { text: '这是灵光一闪，不该进日志索引' });

  // 放一份最小合法日志 + 真实生成器
  writeFileSync(
    join(logDir, '2026-12-28.md'),
    '# 2026-12-28\r\n\r\n1. [time=00:00:00][tier=A] **甲**\r\n\r\n   正文：正文甲。\r\n',
    'utf8',
  );
  copyFileSync(join(HERE, '..', 'assets', 'build-index.mjs'), join(logDir, 'build-index.mjs'));
  copyFileSync(join(HERE, '..', 'assets', 'log-parse.mjs'), join(logDir, 'log-parse.mjs'));
  const out = execFileSync(process.execPath, [join(logDir, 'build-index.mjs')], { encoding: 'utf8', stdio: 'pipe' });
  assert.match(out, /✓/);
  const index = readFileSync(join(logDir, '_日志索引.md'), 'utf8');
  assert.equal(index.includes('这是灵光一闪'), false);
  assert.match(index, /甲/);

  const { entries } = loadLogs(logDir);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, '甲');
});
