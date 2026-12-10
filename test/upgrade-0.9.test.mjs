// scripts/upgrade-0.9.mjs 的端到端行为测试：
// 造一个「0.8.1 形态」夹具（扁平布局 + v2 三行条目），跑一键升级，断言
// 终态 = 按月布局 + v3 条目 + 生成器托管 + build-index 绿；并验证 dry-run 不写、二次 apply 幂等。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const UPGRADE = join(ROOT, 'scripts', 'upgrade-0.9.mjs');
const run = (args, cwd) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });

function makeFixture() {
  const ws = mkdtempSync(join(tmpdir(), 'annals-up9-'));
  const log = join(ws, '日志');
  mkdirSync(log);
  // 0.8.1：生成器在 日志/ 根（扁平），没有 _生成器、没有按月目录
  writeFileSync(join(log, 'build-index.mjs'), readFileSync(join(ROOT, 'assets', 'build-index.mjs')));
  writeFileSync(join(log, 'log-parse.mjs'), readFileSync(join(ROOT, 'assets', 'log-parse.mjs')));
  // 一个 v2 三行条目日志（正文：前缀 + 缩进 + 子项）
  const md = [
    '# 2026-10-22', '',
    '1. [time=09:10:11][tier=A] **老条目一**', '',
    '   正文：这是第一版三行写法的正文。', '',
    '   - 子项甲', '',
    '2. [time=09:12:00][tier=B] **老条目二**', '',
    '   正文：第二条正文，稍长一点，勉强算 B 档的一段话。', '',
  ].join('\n');
  writeFileSync(join(log, '2026-10-22.md'), md);
  return ws;
}

test('upgrade-0.9：0.8.1(扁平+v2) → 0.9.0(按月+v3)，且 dry-run 不写、幂等', () => {
  const ws = makeFixture();
  try {
    // dry-run：文件与目录都不该变
    const before = readFileSync(join(ws, '日志', '2026-10-22.md'), 'utf8');
    const dry = run([UPGRADE, '--cwd', ws], ws);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.equal(readFileSync(join(ws, '日志', '2026-10-22.md'), 'utf8'), before, 'dry-run 不应改文件');
    assert.ok(!existsSync(join(ws, '日志', '2026-10')), 'dry-run 不应搬目录');

    // apply
    const ap = run([UPGRADE, '--cwd', ws, '--apply'], ws);
    assert.equal(ap.status, 0, ap.stdout + ap.stderr);

    const moved = join(ws, '日志', '2026-10', '2026-10-22.md');
    assert.ok(existsSync(moved), '应搬到按月目录 2026-10/');
    const out = readFileSync(moved, 'utf8');
    assert.match(out, /\[fmt=v3\]/, '条目应带 [fmt=v3]');
    assert.match(out, /\*\*老条目一\*\*/, '标题应独立成行');
    assert.ok(!/正文：/.test(out), 'v3 不应再有「正文：」前缀');
    assert.ok(existsSync(join(ws, '日志', '_生成器', 'build-index.mjs')), '生成器应托管到 _生成器');

    // 生成器校验：应无 FAIL
    const gen = run([join(ws, '日志', '_生成器', 'build-index.mjs'), '--no-fix'], ws);
    assert.equal(gen.status, 0, gen.stdout + gen.stderr);
    assert.ok(!/FAIL/.test(gen.stdout), '不应有 FAIL：' + gen.stdout);

    // 幂等：再 apply 一次，字节不变
    const afterOne = readFileSync(moved, 'utf8');
    const ap2 = run([UPGRADE, '--cwd', ws, '--apply'], ws);
    assert.equal(ap2.status, 0, ap2.stdout + ap2.stderr);
    assert.equal(readFileSync(moved, 'utf8'), afterOne, '第二次 apply 应零改动');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
