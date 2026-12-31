// 验证 annals_query 的「被取代」标注（只标注，不隐藏）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLogs, search, render, buildSupersededBy, DEFAULT_LIMIT } from '../lib/query.js';

const DATE = '2026-12-12';
const T1 = '条目甲：正文';
const T2 = '更正第 1 条：改甲';
const id1 = 'aaaaaaaa';
const id2 = 'bbbbbbbb';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'annals-annot-'));
  const dir = join(root, '2026-12');
  mkdirSync(dir, { recursive: true });
  const md = [
    `# ${DATE}`,
    '',
    `1. [id=${id1}][time=10:00:01][tier=A][fmt=v3]`,
    '',
    '   **条目甲：正文**',
    '',
    '   内容甲。',
    '',
    `2. [id=${id2}][time=10:00:02][tier=A][fmt=v3][supersedes=${id1}]`,
    '',
    '   **更正第 1 条：改甲**',
    '',
    '   内容乙。',
    '',
  ].join('\n');
  writeFileSync(join(dir, `${DATE}.md`), md.replace(/\n/g, '\r\n'), 'utf8');
  return root;
}

test('buildSupersededBy：旧 id → 取代它的那条', () => {
  const root = setup();
  try {
    const { entries } = loadLogs(join(root, '2026-12'));
    const map = buildSupersededBy(entries);
    assert.deepEqual(map.get(id1), { date: DATE, num: 2, title: T2 });
    assert.equal(map.has(id2), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annals_query 命中旧条目时标注「被取代」，旧条目仍列出', () => {
  const root = setup();
  try {
    const { entries, fileCount, charTotal } = loadLogs(join(root, '2026-12'));
    const res = search(entries, '条目甲', DEFAULT_LIMIT, 0);
    const out = render(res, { query: '条目甲', limit: 8, entries, fileCount, charTotal });
    assert.match(out, /条目甲/, '旧条目仍应出现在结果里');
    assert.match(out, /被取代：bbbbbbbb「更正第 1 条：改甲」/, '应标注被取代的 id 与标题');
    assert.match(out, /更正第 1 条：改甲/, '应点出取代者标题');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
