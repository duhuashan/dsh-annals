// ref/supersedes 多值键的解析与关系消费（Step2）：
//   解析层 log-parse.parseLog / query.loadLogs / build-index 收进 entry；
//   links.indexLinks 出链关系 + findInLinks 按 id 入链；
//   build-index 悬空 id WARN + 索引标记。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseLog, collectFields } from '../assets/log-parse.mjs';
import { indexLinks, findInLinks, renderOut, renderIn } from '../lib/links.js';

function makeWs(files) {
  const root = mkdtempSync(join(tmpdir(), 'rel-'));
  const logDir = join(root, '日志');
  mkdirSync(logDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(logDir, name), content, 'utf8');
  return { root, logDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('collectFields：同名键聚合为数组', () => {
  const r = collectFields('2. [time=10:00:00][ref=a][ref=b][supersedes=c] **t**');
  assert.deepEqual(r.ref, ['a', 'b']);
  assert.deepEqual(r.supersedes, ['c']);
  assert.deepEqual(r.time, ['10:00:00']);
});

test('parseLog v3：ref/supersedes 进 entry', () => {
  const text = [
    '# 2026-12-10',
    '',
    '1. [id=aaaa1111] [time=10:00:00][tier=A][fmt=v3][ref=bbbb2222][ref=tools\\x.mjs][supersedes=cccc3333]',
    '',
    '   **标题甲**',
    '',
    '   自由正文。',
    '',
  ].join('\n');
  const { entries } = parseLog(text);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].ref, ['bbbb2222', 'tools\\x.mjs']);
  assert.deepEqual(entries[0].supersedes, ['cccc3333']);
  assert.equal(entries[0].id, 'aaaa1111');
});

test('parseLog v2：ref 进 entry', () => {
  const text = ['# 2026-12-10', '', '1. [time=10:00:00][tier=A][ref=dddd4444] **标题**', '', '   正文：一。', ''].join('\n');
  const { entries } = parseLog(text);
  assert.deepEqual(entries[0].ref, ['dddd4444']);
  assert.deepEqual(entries[0].supersedes, []);
});

test('links：关系出链 + 按 id 入链', () => {
  const file = [
    '# 2026-12-10',
    '',
    '1. [id=aaaa1111] [time=10:00:00][tier=A] **甲**',
    '',
    '   正文：一。',
    '',
    '2. [id=bbbb2222] [time=10:01:00][tier=A][ref=aaaa1111] **乙**',
    '',
    '   正文：二。',
    '',
  ].join('\n');
  const ws = makeWs({ '2026-12-10.md': file });
  try {
    const idx = indexLinks(ws.logDir);
    const it2 = idx.items.find((i) => i.num === 2);
    assert.equal(it2.relations.length, 1);
    assert.equal(it2.relations[0].rel, 'ref');
    assert.equal(it2.relations[0].id, 'aaaa1111');
    assert.equal(it2.relations[0].target.num, 1);

    const target = { ok: true, kind: 'log', logPath: '日志\\2026-12-10.md', entry: 1, label: 'x' };
    const hits = findInLinks(idx.items, target);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].item.num, 2);
    assert.equal(hits[0].rels.length, 1);

    const out = renderOut(it2);
    assert.match(out, /【关系】/);
    assert.match(out, /id:aaaa1111/);

    const inText = renderIn(hits, target, { items: idx.items.length, fileCount: idx.fileCount });
    assert.match(inText, /关系 引用：id:aaaa1111/);
  } finally {
    ws.cleanup();
  }
});

test('build-index：悬空 id WARN + 索引标记 ↪', () => {
  const file = [
    '# 2026-12-10',
    '',
    '1. [id=aaaa1111] [time=10:00:00][tier=A] **甲**',
    '',
    '   正文：一。',
    '',
    '2. [id=bbbb2222] [time=10:01:00][tier=A][ref=aaaa1111] **乙**',
    '',
    '   正文：二。',
    '',
    '3. [id=cccc3333] [time=10:02:00][tier=A][ref=deadbeef] **丙**',
    '',
    '   正文：三。',
    '',
  ].join('\n');
  const ws = makeWs({ '2026-12-10.md': file });
  try {
    const genDir = join(ws.logDir, '_生成器');
    mkdirSync(genDir, { recursive: true });
    const here = fileURLToPath(new URL('.', import.meta.url));
    writeFileSync(join(genDir, 'build-index.mjs'), readFileSync(join(here, '..', 'assets', 'build-index.mjs'), 'utf8'), 'utf8');
    writeFileSync(join(genDir, 'log-parse.mjs'), readFileSync(join(here, '..', 'assets', 'log-parse.mjs'), 'utf8'), 'utf8');
    let output = '';
    let exit = 0;
    try {
      output = execFileSync(process.execPath, [join(genDir, 'build-index.mjs'), '--no-fix'], { cwd: ws.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      exit = e.status ?? 1;
      output = String(e.stdout ?? '') + String(e.stderr ?? e.message);
    }
    assert.equal(exit, 0, output);
    assert.match(output, /悬空引用/);
    const idx = readFileSync(join(ws.root, '日志', '_日志索引.md'), 'utf8');
    assert.match(idx, /↪1/, '第 2 条应有 ref 标记 ↪1');
  } finally {
    ws.cleanup();
  }
});
