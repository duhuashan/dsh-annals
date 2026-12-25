// 验证 build-index 的「按标题补 supersedes」与索引折叠标注（只标注不隐藏）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { idFor } from '../lib/core/ids.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, '..', 'assets');

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'annals-supersede-'));
  const gen = join(root, '日志', '_生成器');
  mkdirSync(gen, { recursive: true });
  copyFileSync(join(ASSETS, 'build-index.mjs'), join(gen, 'build-index.mjs'));
  copyFileSync(join(ASSETS, 'log-parse.mjs'), join(gen, 'log-parse.mjs'));
  return { root, gen };
}
const run = (gen) => execFileSync(process.execPath, [join(gen, 'build-index.mjs')], { encoding: 'utf8', stdio: 'pipe' });

const DATE = '2026-12-12';
const T1 = '条目甲：正文';
const T2 = '更正第 1 条：把甲改成乙';
const T3 = '条目丙：正文';
const T4 = '更正前一条：再改一次';
const id1 = idFor(DATE, 1, T1);
const id2 = idFor(DATE, 2, T2);
const id3 = idFor(DATE, 3, T3);
const id4 = idFor(DATE, 4, T4);

function entry(num, title, id) {
  const pad = ' '.repeat(String(num).length + 2);
  return `${num}. [id=${id}][time=10:00:0${num}][tier=A][fmt=v3]\n\n${pad}**${title}**\n\n${pad}正文内容。`;
}

test('更正第 N 条 / 前一条 → 自动补 supersedes；只加字段、不改正文；幂等；索引只标注', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const body = [`# ${DATE}`, '', entry(1, T1, id1), '', entry(2, T2, id2), '', entry(3, T3, id3), '', entry(4, T4, id4), ''].join('\n');
    writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');

    run(gen);
    const text = readFileSync(file, 'utf8');
    assert.match(text, new RegExp(`\\[supersedes=${id1}\\]`), '第 2 条应 supersedes 第 1 条');
    assert.match(text, new RegExp(`\\[supersedes=${id3}\\]`), '第 4 条（更正前一条）应 supersedes 第 3 条');
    assert.equal((text.match(/\[supersedes=/g) || []).length, 2, '只有两条更正类该补字段');
    assert.match(text, /把甲改成乙/, '标题不应被改');
    assert.match(text, /正文内容。/, '正文不应被改');

    const before = text;
    run(gen);
    assert.equal(readFileSync(file, 'utf8'), before, '第二次运行应幂等');

    const idx = readFileSync(join(root, '日志', '_日志索引.md'), 'utf8');
    assert.match(idx, /已被 12-12 第 2 条取代/, '索引应标注第 1 条已被第 2 条取代');
    assert.match(idx, /已被 12-12 第 4 条取代/, '索引应标注第 3 条已被第 4 条取代');
    assert.ok(idx.includes('条目甲：正文'), '只标注不隐藏：旧条目仍应在索引里');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('更正第 99 条（目标不存在）→ 不补字段、不报错', () => {
  const { root, gen } = setup();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const T9 = '更正第 99 条：目标不存在';
    const body = [`# ${DATE}`, '', entry(1, T1, id1), '', entry(2, T9, idFor(DATE, 2, T9)), ''].join('\n');
    writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');
    run(gen);
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /\[supersedes=/, '目标不存在时不应补 supersedes');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
