// build-index 不再重算 id / 不再连坐改引用：已有合法 id 冻结、路径头部引用转已存 id、
// 缺 id 只告警、--no-fix 不写盘、ID_SHAPE 与 ID_RE 同源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ID_RE as libID_RE } from '../lib/core/ids.js';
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
const id1 = '00000000';
const id2 = 'bbbbbbbb';
const id3 = 'cccccccc';

function entry(num, id, title, extra = '') {
  const pad = ' '.repeat(String(num).length + 2);
  return `${num}. [id=${id}][time=10:00:0${num}][tier=A][fmt=v3]${extra}\n\n${pad}**${title}**\n\n${pad}正文内容。`;
}

test('id 永不重算、ref 不连坐；路径引用转已存 id，且幂等', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-12.md');
    const body = [
      `# ${DATE}`,
      '',
      entry(1, id1, T1),
      '',
      entry(2, id2, T2, '[ref=00000000]'),
      '',
      entry(3, id3, T3, '[ref=日志\\2026-12\\2026-12-12.md 第 1 条]'),
      '',
    ].join('\n');
    writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');

    const out1 = run(gen);
    const text = readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`\\[id=${id1}\\]`), '已有合法 id 必须原样保留，不随标题重算');
    assert.equal((text.match(new RegExp(`\\[ref=${id1}\\]`, 'g')) || []).length, 2, 'id 引用保留、路径引用换成已存 id1');
    assert.match(out1, /头部路径引用规范化/, '应报告路径引用规范化');

    const before = readFileSync(file, 'utf8');
    run(gen);
    assert.equal(readFileSync(file, 'utf8'), before, '第二次运行应幂等，不再改动');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('非 id 形状的占位 id 不再被内容寻址重算，只报 W06', () => {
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
    assert.match(text, /\[id=PLACEHOLDER\]/, '工具不得自行重算或删掉占位 id');
    assert.match(text, /\[ref=PLACEHOLDER\]/, '非指向已存条目的引用不被改写');
    assert.match(out, /W06|形状不合法/, '应报 id 形状 W06');
    assert.doesNotMatch(out, /内容寻址/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--no-fix 不跑任何自动修：文件原样、不改水位、不报已自动修复', () => {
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

test('ID_SHAPE 与 ID_RE 同源；build-index 保留已有 id', () => {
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
    assert.match(text, /\[id=aaaaaaaa\]/, '合法 8 位存量 id 必须原样保留');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
