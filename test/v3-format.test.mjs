// v3（2026-12 结构层改造）用例：
//  - v3 = 条目头 `N. [字段…]`（**标题在下一行**），其正文到下一个条目之间是
//    **自由 Markdown**，build-index 不再逐行认 body/item/fence/blank 种类与缩进。
//  - v2 存量（标题与字段同行、无 fmt）仍按老规则校验；「没写正文段」的 v2 仍应 FAIL。
//  - v3 若把标题写回条目行（旧写法）会被当成 v2，因缺「正文：」而 FAIL —— 标题必须独立成行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseLog } from '../assets/log-parse.mjs';
import { composeEntryBlock } from '../lib/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'assets', 'build-index.mjs');
const PARSE = join(HERE, '..', 'assets', 'log-parse.mjs');
const DAY = '2026-12-09';

function makeWs(files) {
  const root = mkdtempSync(join(tmpdir(), 'v3-'));
  const logDir = join(root, '日志');
  mkdirSync(logDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(logDir, name), content);
  copyFileSync(SCRIPT, join(logDir, 'build-index.mjs'));
  copyFileSync(PARSE, join(logDir, 'log-parse.mjs'));
  return { root, logDir };
}
function run(ws) {
  let code = 0;
  let out = '';
  try {
    out = execFileSync(process.execPath, [join(ws.logDir, 'build-index.mjs')], { encoding: 'utf8', stdio: 'pipe' });
  } catch (err) {
    code = err.status ?? 1;
    out = `${err.stdout || ''}${err.stderr || ''}`;
  }
    const idx = join(ws.root, '日志', '_日志索引.md');
  const index = existsSync(idx) ? readFileSync(idx, 'utf8') : null;
  return { code, out, index };
}

test('v3：标题独立成行 + 自由正文（含子项、箭头、任意缩进）通过', () => {
  const content = [
    `# ${DAY}`,
    '',
    '1. [id=abcdef01][time=00:00:00][tier=A][fmt=v3]',
    '   **甲**',
    '',
    '   这是自由正文，第一段可以有任意内容。',
    '   → 甚至一条箭头推理',
    '',
    '   - 子项照样写',
    '   - 第二项',
    '',
  ].join('\n');
  const ws = makeWs({ [`${DAY}.md`]: content });
  const r = run(ws);
  rmSync(ws.root, { recursive: true, force: true });
  assert.equal(r.code, 0, `应 exit 0，实际输出：\n${r.out}`);
  assert.doesNotMatch(r.out, /FAIL/);
  assert.match(r.index, /甲/, '索引应收录标题「甲」');
});

test('v3：多值元数据键 ref/supersedes 重复出现被接受（不再报未知字段）', () => {
  const content = [
    `# ${DAY}`,
    '',
    '1. [id=abcdef02][time=00:00:00][tier=A][fmt=v3][ref=a][ref=b][supersedes=c]',
    '   **乙**',
    '',
    '   正文。',
    '',
  ].join('\n');
  const ws = makeWs({ [`${DAY}.md`]: content });
  const r = run(ws);
  rmSync(ws.root, { recursive: true, force: true });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /未知方括号字段/);
});

test('回归：v2 条目「没写正文段」仍 FAIL（不会被当成 v3 放过）', () => {
  const content = [
    `# ${DAY}`,
    '',
    '1. [id=abcdef03][time=00:00:00][tier=A] **丙**',
    '',
    '   - 只有子项，没有正文段',
    '',
  ].join('\n');
  const ws = makeWs({ [`${DAY}.md`]: content });
  const r = run(ws);
  rmSync(ws.root, { recursive: true, force: true });
  assert.notEqual(r.code, 0, '缺正文段的 v2 应 FAIL');
  assert.match(r.out, /没有正文段/);
});

test('回归：v3 若把标题写回条目行（旧写法）按 v2 判、缺正文段 FAIL', () => {
  const content = [
    `# ${DAY}`,
    '',
    '1. [id=abcdef04][time=00:00:00][tier=A][fmt=v3] **丁**',
    '',
    '   自由正文但标题仍在同行。',
    '',
  ].join('\n');
  const ws = makeWs({ [`${DAY}.md`]: content });
  const r = run(ws);
  rmSync(ws.root, { recursive: true, force: true });
  assert.notEqual(r.code, 0, '标题在行内的 v3 应 FAIL');
  assert.match(r.out, /没有正文段/);
});

test('parseLog 读取 v3：标题取下一行、正文计入字数', () => {
  const text = [
    `# ${DAY}`,
    '',
    '1. [id=abcdef05][time=00:00:00][tier=A][fmt=v3]',
    '   **戊**',
    '',
    '   自由第一行。',
    '   自由第二行。',
    '',
  ].join('\n');
  const { entries } = parseLog(text);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fmt, 'v3');
  assert.equal(entries[0].title, '戊');
  assert.ok(entries[0].body.length >= 2, `body=${JSON.stringify(entries[0].body)}`);
  assert.ok(entries[0].chars > 0);
});

test('composeEntryBlock 产出 v3：标题独立成行、正文无「正文：」，可被 parseLog 回读', () => {
  const block = composeEntryBlock({
    num: 1, id: '1111111111111111', date: DAY, time: '08:00:00', tier: 'A', title: '己', body: '自由正文。', items: ['一', '二'],
  });
  assert.ok(block.includes('[fmt=v3]'), block);
  assert.ok(!block.includes('正文：'), block);
  const ls = block.split('\n');
  assert.ok(ls[0].includes('[fmt=v3]') && !ls[0].includes('**己**'), `条目行不应含标题：${ls[0]}`);
  assert.equal(ls[2].trim(), '**己**', `第三行应是标题（第二行是空行）：${ls[2]}`);
  const { entries } = parseLog(block);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].fmt, 'v3');
  assert.equal(entries[0].title, '己');
  assert.ok(entries[0].chars > 0);
});

test('composeEntryBlock：ref/supersedes 多值键写进条目头并可回读', () => {
  const block = composeEntryBlock({
    num: 3, id: '3333333333333333', date: DAY, time: '09:00:00', tier: 'A', title: '庚', body: '正文。',
    ref: ['aaaa0001', 'bbbb0002'], supersedes: ['cccc0003'],
  });
  assert.ok(block.includes('[ref=aaaa0001]'), block);
  assert.ok(block.includes('[ref=bbbb0002]'), block);
  assert.ok(block.includes('[supersedes=cccc0003]'), block);
  const { entries } = parseLog(block);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, '庚');
});

test('composeEntryBlock：type 多值键与 ref 同为重复方括号，可回读', () => {
  const block = composeEntryBlock({
    num: 4, id: '4444444444444444', date: DAY, time: '10:00:00', tier: 'A', title: '辛', body: '正文。',
    type: ['发现', '决策', '避坑', '交付'],
  });
  assert.ok(block.includes('[type=发现][type=决策][type=避坑][type=交付]'), block);
  assert.ok(!block.includes('[type=发现;决策]'), '不能自己发明分号拼接');
  const { entries } = parseLog(block);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].type, ['发现', '决策', '避坑', '交付']);
});

test('build-index：有 type（含多值）通过；老条目缺 type 也通过', () => {
  for (const fields of ['[type=决策]', '[type=决策][type=避坑][type=交付]', '']) {
    const content = [
      `# ${DAY}`,
      '',
      `1. [id=abcdef06][time=00:00:00][tier=A][fmt=v3]${fields}`,
      '   **无类型老条目也合法**',
      '',
      '   正文。',
      '',
    ].join('\n');
    const ws = makeWs({ [`${DAY}.md`]: content });
    const r = run(ws);
    rmSync(ws.root, { recursive: true, force: true });
    assert.equal(r.code, 0, `type=${fields || '(缺)'} 应通过：${r.out}`);
    assert.doesNotMatch(r.out, /类型（type）/);
  }
});

test('build-index：发现为新合法 type；只有旧三种类型或无 type 的老条目仍通过', () => {
  for (const fields of ['[type=发现]', '[type=发现][type=决策][type=避坑][type=交付]', '[type=决策][type=避坑][type=交付]', '']) {
    const content = [
      `# ${DAY}`,
      '',
      `1. [id=abcdef09][time=00:00:00][tier=A][fmt=v3]${fields}`,
      '   **老条目与新类型共存也合法**',
      '',
      '   正文。',
      '',
    ].join('\n');
    const ws = makeWs({ [`${DAY}.md`]: content });
    const r = run(ws);
    rmSync(ws.root, { recursive: true, force: true });
    assert.equal(r.code, 0, `type=${fields || '(缺)'} 应通过：${r.out}`);
    assert.doesNotMatch(r.out, /类型（type）/);
  }
});

test('build-index：有 type 但值非法 → E45 非零退出', () => {
  for (const bad of ['乱写', '决策;避坑', '']) {
    const content = [
      `# ${DAY}`,
      '',
      `1. [id=abcdef07][time=00:00:00][tier=A][fmt=v3][type=决策][type=${bad}]`,
      '   **类型非法**',
      '',
      '   正文。',
      '',
    ].join('\n');
    const ws = makeWs({ [`${DAY}.md`]: content });
    const r = run(ws);
    rmSync(ws.root, { recursive: true, force: true });
    assert.notEqual(r.code, 0, `type「${bad}」应 FAIL`);
    assert.match(r.out, /类型（type）「/);
    assert.match(r.out, /\[E45 /);
  }
});
