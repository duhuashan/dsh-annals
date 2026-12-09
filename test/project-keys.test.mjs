/**
 * project-keys.test.mjs —— 项目键 review / apply 的单元与集成测试。
 *
 * 覆盖：
 *  1. projectKeySyntaxError 语法口径；
 *  2. reviewProjects 在临时工作区列出未归类数与候选；
 *  3. applyProjectKeys 的 dryRun 只预览不写盘；
 *  4. applyProjectKeys 真写入 [project=键]（并用真实 build-index 校验通过）；
 *  5. build-index 校验失败时整批回滚（用 stub 生成器强制 exit 1）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewProjects, applyProjectKeys, projectKeySyntaxError } from '../lib/project-keys.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = join(HERE, '..', 'assets');

function mkws() {
  const root = mkdtempSync(join(tmpdir(), 'annals-pk-'));
  const dir = join(root, '日志');
  mkdirSync(dir, { recursive: true });
  return { root, dir };
}

// 拼一个格式合法（能被 log-parse / build-index 接受）的日志文件。
function logFile(date, entries) {
  const out = [`# ${date}`, ''];
  entries.forEach((e, i) => {
    const num = i + 1;
    out.push(`${num}. [time=${e.time}][tier=${e.tier}]${e.project ? `[project=${e.project}]` : ''} **${e.title}**`);
    out.push('');
    out.push(`   正文：${e.body || '一条正文。'}`);
    out.push('');
  });
  return out.join('\n');
}

test('projectKeySyntaxError：层级路径合法、空段/空白非法', () => {
  assert.equal(projectKeySyntaxError('dsh'), '');
  assert.equal(projectKeySyntaxError('dsh/annals'), '');
  assert.equal(projectKeySyntaxError('dsh/annals/retrieval'), '');
  assert.notEqual(projectKeySyntaxError('dsh//annals'), '');
  assert.notEqual(projectKeySyntaxError('dsh/annals/'), '');
  assert.notEqual(projectKeySyntaxError('/dsh'), '');
  assert.notEqual(projectKeySyntaxError('dsh annals'), '');
  assert.notEqual(projectKeySyntaxError(''), '');
});

test('reviewProjects：统计未归类数与标题候选', () => {
  const { root, dir } = mkws();
  try {
    writeFileSync(join(dir, '2026-12-01.md'), logFile('2026-12-01', [
      { time: '10:00:00', tier: 'A', title: '修复登录问题' },
      { time: '10:05:00', tier: 'A', title: '部署准备' },
    ]), 'utf8');
    writeFileSync(join(dir, '2026-12-02.md'), logFile('2026-12-02', [
      { time: '09:00:00', tier: 'A', title: '修复登录再改' },
      { time: '09:30:00', tier: 'A', title: '部署收尾' },
      { time: '09:40:00', tier: 'B', title: '归档完成', project: 'annals' },
    ]), 'utf8');
    const r = reviewProjects({ cwd: root, minEntries: 2, minDays: 2 });
    assert.equal(r.totalEntries, 5);
    assert.equal(r.unclassifiedCount, 4); // 只有第 2 天第 3 条带 project
    assert.equal(r.fileCount, 2);
    assert.ok(r.candidateTotal >= 2, `候选应至少 2 个，实际 ${r.candidateTotal}`);
    assert.ok(r.candidates.some((c) => c.key.includes('修复')), '应有含「修复」的候选');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyProjectKeys：dryRun 只预览不写盘', () => {
  const { root, dir } = mkws();
  try {
    const f = join(dir, '2026-12-03.md');
    writeFileSync(f, logFile('2026-12-03', [{ time: '10:00:00', tier: 'A', title: '一个持续项目' }]), 'utf8');
    const before = readFileSync(f, 'utf8');
    const r = applyProjectKeys({ cwd: root, mapping: [{ key: 'annals', targets: ['2026-12-03#1'] }], dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.equal(r.applied, 1);
    assert.equal(r.changedFiles.length, 1);
    assert.equal(readFileSync(f, 'utf8'), before, 'dryRun 不应改动文件');
    assert.ok(!/\[project=/.test(readFileSync(f, 'utf8')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyProjectKeys：真写入 [project=键] 并通过真实 build-index 校验', () => {
  const { root, dir } = mkws();
  try {
    // 需要真实生成器与它的词法依赖
    cpSync(join(ASSETS, 'build-index.mjs'), join(dir, 'build-index.mjs'));
    cpSync(join(ASSETS, 'log-parse.mjs'), join(dir, 'log-parse.mjs'));
    const f = join(dir, '2026-12-03.md');
    writeFileSync(f, logFile('2026-12-03', [{ time: '10:00:00', tier: 'A', title: '一个持续项目' }]), 'utf8');
    const r = applyProjectKeys({ cwd: root, mapping: [{ key: 'dsh/annals', targets: ['2026-12-03#1'] }], commit: false });
    assert.equal(r.ok, true, `应成功：${JSON.stringify(r.errors)}`);
    assert.equal(r.applied, 1);
    assert.ok(r.notes.some((n) => n.includes('build-index 校验通过')), `应有校验通过：${JSON.stringify(r.notes)}`);
    const after = readFileSync(f, 'utf8');
    assert.ok(/\[tier=A\]\[project=dsh\/annals\]/.test(after), `应写入 project：\n${after}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyProjectKeys：build-index 失败时整批回滚', () => {
  const { root, dir } = mkws();
  try {
    // stub 生成器：直接失败
    writeFileSync(join(dir, 'build-index.mjs'), 'process.exit(1);\n', 'utf8');
    const f = join(dir, '2026-12-04.md');
    writeFileSync(f, logFile('2026-12-04', [{ time: '10:00:00', tier: 'A', title: '会回滚的条目' }]), 'utf8');
    const before = readFileSync(f, 'utf8');
    const r = applyProjectKeys({ cwd: root, mapping: [{ key: 'annals', targets: ['2026-12-04#1'] }], commit: false });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('回滚')), `应报回滚：${JSON.stringify(r.errors)}`);
    assert.equal(readFileSync(f, 'utf8'), before, '失败后应回滚到原文');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyProjectKeys：目标对不上时整体不动', () => {
  const { root, dir } = mkws();
  try {
    const f = join(dir, '2026-12-05.md');
    writeFileSync(f, logFile('2026-12-05', [{ time: '10:00:00', tier: 'A', title: '只有第1条' }]), 'utf8');
    const before = readFileSync(f, 'utf8');
    const r = applyProjectKeys({ cwd: root, mapping: [{ key: 'annals', targets: ['2026-12-05#9'] }], commit: false });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes('找不到第 9 条')), JSON.stringify(r.errors));
    assert.equal(readFileSync(f, 'utf8'), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
