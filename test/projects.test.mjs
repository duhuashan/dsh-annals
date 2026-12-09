// 项目键晋升逻辑的单测：只需要 assets/log-parse.mjs 与 lib/projects.js，不碰 ctx。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseLog, parseVocab, normVocabKey } from '../assets/log-parse.mjs';
import { extractTitleTerms, planPromotion, renderVocabTable } from '../lib/projects.js';
import { promoteProjects } from '../lib/index.js';

const V = (rows) => ['| 键 | 别名 | 一句话 |', '| --- | --- | --- |', ...rows.map((r) => `| ${r} |  |  |`)].join('\n');

test('parseLog 抽出 project 字段；缺省为空串', () => {
  const text = [
    '# 2026-12-09',
    '',
    '1. [time=09:00:00][tier=A][project=annals] **带键**',
    '',
    '   正文：x',
    '',
    '2. [time=09:01:00][tier=A] **不带键**',
    '',
    '   正文：y',
  ].join('\n');
  const { entries } = parseLog(text);
  assert.equal(entries[0].project, 'annals');
  assert.equal(entries[1].project, '');
});

test('extractTitleTerms：拉丁词小写化，中文出 2~4 字 n-gram，通用词被滤掉', () => {
  const terms = extractTitleTerms('DSH build-index 日志系统');
  assert.ok(terms.includes('dsh'));
  assert.ok(terms.includes('build-index'));
  // 「日志」在停用词里，不该出现；但「系统」也在停用词里
  assert.ok(!terms.includes('日志'));
  assert.ok(terms.includes('日志系')); // 2~4 字 n-gram 仍在（由跨条目频次淘）
});

test('parseVocab：跳过表头/分隔行，别名也进 normalized', () => {
  const text = [
    '| 键 | 别名 | 一句话 |',
    '| --- | --- | --- |',
    '| annals | 日志系统,日志 | 日志体系 |',
    '| 插件 | plugin | 插件开发 |',
  ].join('\n');
  const { rows, normalized } = parseVocab(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].aliases, ['日志系统', '日志']);
  assert.ok(normalized.has(normVocabKey('annals')));
  assert.ok(normalized.has(normVocabKey('plugin')));
  assert.ok(normalized.has(normVocabKey('日志')));
});

test('planPromotion：≥3 条且 ≥2 天 → 晋升；不足门槛 → 不晋升', () => {
  const records = [
    { date: '2026-12-01', title: '修复登录崩溃' },
    { date: '2026-12-02', title: '登录崩溃排查' },
    { date: '2026-12-02', title: '登录崩溃回归' },
  ];
  const { adds } = planPromotion({ records });
  assert.deepEqual(adds.map((a) => a.key), ['登录崩溃']);

  const few = records.slice(0, 2); // 只 2 条
  assert.equal(planPromotion({ records: few }).adds.length, 0);
});

test('planPromotion：已归类的条目不参与', () => {
  const records = [
    { date: '2026-12-01', title: '修复登录崩溃', project: 'annals' },
    { date: '2026-12-02', title: '登录崩溃排查', project: 'annals' },
    { date: '2026-12-02', title: '登录崩溃回归', project: 'annals' },
  ];
  assert.equal(planPromotion({ records }).adds.length, 0);
});

test('planPromotion：被词表键或别名覆盖的候选项不晋升', () => {
  const records = [
    { date: '2026-12-01', title: '修复登录崩溃' },
    { date: '2026-12-02', title: '登录崩溃排查' },
    { date: '2026-12-02', title: '登录崩溃回归' },
  ];
  // 「登录崩溃」已作为别名存在 → 覆盖
  const vocabText = V([]).replace('| --- | --- | --- |', '| --- | --- | --- |\n| 登录 | 登录崩溃 | 已有 |');
  assert.equal(planPromotion({ records, vocabText }).adds.length, 0);
});

test('planPromotion：子串冗余只留更长的词（自动发现 压过 自动发）', () => {
  const records = [
    { date: '2026-12-01', title: '自动发现机制' },
    { date: '2026-12-02', title: '自动发现问题' },
    { date: '2026-12-03', title: '自动发现复测' },
  ];
  const keys = planPromotion({ records }).adds.map((a) => a.key);
  assert.ok(keys.includes('自动发现'));
  assert.ok(!keys.includes('自动发'));
});

test('planPromotion：达到上限时截断并给出 warning', () => {
  const records = [
    { date: '2026-12-01', title: '登录崩溃甲' },
    { date: '2026-12-02', title: '登录崩溃乙' },
    { date: '2026-12-03', title: '登录崩溃丙' },
    { date: '2026-12-01', title: '网络超时甲' },
    { date: '2026-12-02', title: '网络超时乙' },
    { date: '2026-12-03', title: '网络超时丙' },
  ];
  const { adds, warnings } = planPromotion({ records, cap: 1 });
  assert.equal(adds.length, 1);
  assert.ok(warnings.some((w) => w.includes('上限')));
});

test('renderVocabTable 与 parseVocab 对称（往返一致）', () => {
  const rows = [{ key: 'annals', aliases: ['日志'], desc: 'x' }, { key: '插件', aliases: [], desc: 'y' }];
  const { rows: back } = parseVocab(renderVocabTable(rows));
  assert.deepEqual(back.map((r) => r.key), ['annals', '插件']);
});

test('promoteProjects：真实落盘会写词表（防 writeFileSync 未导入回归）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-promo-'));
  try {
    const logDir = join(root, '日志');
    mkdirSync(logDir);
    writeFileSync(
      join(logDir, '_项目词表.md'),
      '# 项目词表\n\n| 键 | 别名 | 一句话 |\n| --- | --- | --- |\n| annals |  | x |\n',
      'utf8',
    );
    const mk = (d, t) =>
      writeFileSync(join(logDir, `${d}.md`), `# ${d}\n\n1. [time=09:00:00][tier=A] **${t}**\n\n   正文：x\n`, 'utf8');
    mk('2026-12-01', '登录崩溃甲');
    mk('2026-12-02', '登录崩溃乙');
    mk('2026-12-03', '登录崩溃丙');
    const ctx = {
      fs: { resolve: async (rel, { cwd }) => join(cwd, rel), processPath: (p) => p },
      shell: {
        resolve: ({ command }) => ({ command }),
        execute: async () => ({ result: async () => ({ exitCode: 0, stdout: { text: '[main abc1234] ' }, stderr: { text: '' } }) }),
      },
    };
    const report = await promoteProjects(ctx, root, 'policy', '2026-12-09');
    assert.ok(report && report.includes('登录崩溃'), `报告应提到晋升的键，实际：${report}`);
    const vocab = readFileSync(join(logDir, '_项目词表.md'), 'utf8');
    assert.ok(vocab.includes('登录崩溃'), '词表应被写入新键');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
