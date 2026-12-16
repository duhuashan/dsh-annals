// 验证 build-index 的「锚点自愈」：id 重算、ref/supersedes 连坐改、路径引用转 id、幂等、
// 以及 build-index 内联 idFor 与 lib/core/ids.js 同源、ID_SHAPE 与 ID_RE 同源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { idFor as libIdFor, ID_RE as libID_RE } from '../lib/core/ids.js';
import { ID_SHAPE } from '../assets/log-parse.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, '..', 'assets');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'annals-anchor-'));
  const gen = join(root, '日志', '_生成器');
  mkdirSync(gen, { recursive: true });
  copyFileSync(join(ASSETS, 'build-index.mjs'), join(gen, 'build-index.mjs'));
  copyFileSync(join(ASSETS, 'log-parse.mjs'), join(gen, 'log-parse.mjs'));
  return { root, gen };
}

const run = (gen) =>
  execFileSync(process.execPath, [join(gen, 'build-index.mjs')], { encoding: 'utf8', stdio: 'pipe' });

const DATE = '2026-12-12';
const T1 = '条目甲：正文';
const T2 = '条目乙：正文';
const T3 = '条目丙：正文';
const id1 = libIdFor(DATE, 1, T1);
const id2 = libIdFor(DATE, 2, T2);
const id3 = libIdFor(DATE, 3, T3);

function entry(num, id, title, extra = '') {
  const pad = ' '.repeat(String(num).length + 2);
  return `${num}. [id=${id}][time=10:00:0${num}][tier=A][fmt=v3]${extra}\n\n${pad}**${title}**\n\n${pad}正文内容。`;
}

test('id 重算 + 连坐 ref + 路径引用转 id，且幂等', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-12.md');
    const body = [
      `# ${DATE}`,
      '',
      entry(1, '00000000', T1),
      '',
      entry(2, id2, T2, '[ref=00000000]'),
      '',
      entry(3, id3, T3, '[ref=日志\\2026-12\\2026-12-12.md 第 1 条]'),
      '',
    ].join('\n');
    writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');

    const out1 = run(gen);
    const text = readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`\\[id=${id1}\\]`), 'E1 的 id 应重算为 idFor(date,num,title)');
    assert.equal((text.match(new RegExp(`\\[ref=${id1}\\]`, 'g')) || []).length, 2, 'E2、E3 的引用都应换成 id1');
    assert.doesNotMatch(text, /00000000/, '旧 id 不应残留');
    assert.doesNotMatch(text, /第 1 条/, '「路径+第N条」引用应已转成 id');
    assert.match(out1, /已自动修复/, '应报告自动修复');

    const before = readFileSync(file, 'utf8');
    run(gen);
    assert.equal(readFileSync(file, 'utf8'), before, '第二次运行应幂等，不再改动');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('非 id 形状的占位 id 也能内容寻址重算并连坐引用', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-12.md');
    const body = [
      `# ${DATE}`,
      '',
      entry(1, 'PLACEHOLDER', T1),
      '',
      entry(2, id2, T2, '[ref=PLACEHOLDER]'),
      '',
    ].join('\n');
    writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');

    const out = run(gen);
    const text = readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`\\[id=${id1}\\]`), '占位 id 应被内容寻址重算');
    assert.equal((text.match(new RegExp(`\\[ref=${id1}\\]`, 'g')) || []).length, 1, 'ref 应连坐改');
    assert.doesNotMatch(text, /PLACEHOLDER/, '占位符不应残留');
    assert.match(out, /已自动修复/, '应报告自动修复');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--no-fix 不跑锚点自愈：文件原样、不报已自动修复', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-12.md');
    const body = [`# ${DATE}`, '', entry(1, 'PLACEHOLDER', T1), ''].join('\n').replace(/\n/g, '\r\n');
    writeFileSync(file, body, 'utf8');

    const r = spawnSync(process.execPath, [join(gen, 'build-index.mjs'), '--no-fix'], { encoding: 'utf8' });
    assert.equal(readFileSync(file, 'utf8'), body, '--no-fix 不该改文件');
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /已自动修复/, '--no-fix 不该报已自动修复');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build-index 内联 idFor 与 lib/core/ids.js 同源、ID_SHAPE 与 ID_RE 同源', () => {
  assert.equal(ID_SHAPE.source, libID_RE.source, 'ID_SHAPE 与 ID_RE 必须同一正则');
  const { root, gen } = setup();
  try {
    const file = join(root, '日志', '2026-12-12.md');
    writeFileSync(
      file,
      [`# ${DATE}`, '', entry(1, 'aaaaaaaa', T1), ''].join('\n').replace(/\n/g, '\r\n'),
      'utf8',
    );
    run(gen);
    const text = readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`\\[id=${libIdFor(DATE, 1, T1)}\\]`), 'build-index 的 idFor 应等于 lib 的 idFor');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
