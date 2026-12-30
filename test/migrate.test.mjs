import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateId, detectLayout, planMigration, applyMigration } from '../scripts/migrate-layout.js';

test('allocateId 分配 64 位随机 hex，并跳过当前库已有 id', () => {
  const bytes = [Buffer.from('0000000000000000', 'hex'), Buffer.from('ffffffffffffffff', 'hex')];
  let i = 0;
  const a = allocateId(new Set(['0000000000000000']), () => bytes[i++]);
  assert.equal(a, 'ffffffffffffffff');
  assert.equal(i, 2, '撞到已有 id 应重抽');
});

test('detectLayout 区分扁平与按月布局', () => {
  const d = mkdtempSync(join(tmpdir(), 'annals-mig-'));
  try {
    mkdirSync(join(d, '日志'));
    writeFileSync(join(d, '日志', '2026-10-24.md'), '# 2026-10-24\n');
    assert.equal(detectLayout(d).layout, 'legacy-flat');
    mkdirSync(join(d, '日志', '2026-10'));
    writeFileSync(join(d, '日志', '2026-10', '2026-10-24.md'), '# 2026-10-24\n');
    rmSync(join(d, '日志', '2026-10-24.md'));
    assert.equal(detectLayout(d).layout, 'monthly');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('planMigration dry-run：数字正确、补 id、改引用，且不写盘', () => {
  const d = mkdtempSync(join(tmpdir(), 'annals-mig-'));
  try {
    const logDir = join(d, '日志');
    mkdirSync(logDir);
    const file = join(logDir, '2026-10-24.md');
    const body = '# 2026-10-24\r\n\r\n1. [time=00:00:01][tier=A] **标题**\r\n\r\n   正文：见 日志\\2026-10-23.md。\r\n';
    writeFileSync(file, body);
    const before = readFileSync(file, 'utf8');
    const plan = planMigration(d, {});
    assert.equal(plan.summary.filesToMove, 1);
    assert.equal(plan.summary.idsToAdd, 1);
    assert.equal(plan.summary.refsToRewrite, 1);
    // dry-run 完全不写盘
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(join(logDir, '2026-10')), false);
    const ch = plan.filePlans[0].changes;
    assert.ok(ch.some((c) => c.type === 'id' && /\[id=[0-9a-f]{16}\]/.test(c.after)), '应补 16 位 [id=]');
    assert.ok(ch.some((c) => c.type === 'ref' && c.after.includes('日志\\2026-10\\2026-10-23.md')), '应改写成按月路径');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('applyMigration 遇非法内容：报错并事务回滚，原文件/目录不变', () => {
  const d = mkdtempSync(join(tmpdir(), 'annals-mig-'));
  try {
    const logDir = join(d, '日志');
    mkdirSync(logDir);
    const file = join(logDir, '2026-11-01.md');
    const bad = '# 2026-11-01\r\n\r\n这是一行未归类内容\r\n';
    writeFileSync(file, bad);
    const r = applyMigration(d, { commit: false });
    assert.equal(r.ok, false);
    assert.equal(r.rolledBack, true);
    assert.equal(readFileSync(file, 'utf8'), bad, '原文件应原样恢复');
    assert.equal(existsSync(join(logDir, '2026-11')), false, '按月目录应被回滚删除');
    assert.equal(existsSync(join(logDir, '_生成器')), false, '_生成器 应被回滚删除');
    assert.equal(existsSync(join(logDir, '.annals-version.json')), false, '版本戳应被回滚删除');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
