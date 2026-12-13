// 验证 annals_query / annals_links 的「已被取代」标注（只标注，不隐藏）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idFor } from '../lib/core/ids.js';
import { loadLogs, search, render, buildSupersededBy } from '../lib/query.js';
import { indexWorkspaceFiles, indexLinks, renderOut, renderIn } from '../lib/links.js';

const DATE = '2026-12-12';
const T1 = '条目甲：正文';
const T2 = '更正第 1 条：改甲';
const id1 = idFor(DATE, 1, T1);
const id2 = idFor(DATE, 2, T2);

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

test('annals_query 命中旧条目时标注「已被…取代」，旧条目仍列出', () => {
  const root = setup();
  try {
    const { entries, fileCount, charTotal } = loadLogs(join(root, '2026-12'));
    const res = search(entries, '条目甲');
    const out = render(res, { query: '条目甲', limit: 8, entries, fileCount, charTotal });
    assert.match(out, /条目甲/, '旧条目仍应出现在结果里');
    assert.match(out, /已被 .* 第 2 条/, '应标注已被第 2 条取代');
    assert.match(out, /更正第 1 条：改甲/, '应点出取代者标题');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('annals_links：item.supersededBy 注入 + renderOut / renderIn 标注', () => {
  const root = setup();
  try {
    const idx = indexLinks(join(root, '2026-12'), indexWorkspaceFiles(root));
    const it1 = idx.items.find((i) => i.num === 1);
    const it2 = idx.items.find((i) => i.num === 2);
    assert.deepEqual(it1.supersededBy, { date: DATE, num: 2, title: T2 });
    assert.equal(it2.supersededBy, undefined, '取代者自身不应被标为已取代');

    assert.match(renderOut(it1), /已被 .* 第 2 条/, '出链渲染应标已被取代');
    assert.doesNotMatch(renderOut(it2), /已被 .* 取代/, '取代者不应被标');

    const inOut = renderIn([], { label: '2026-12-12.md 第 1 条', supersededBy: it1.supersededBy }, { items: idx.items.length, fileCount: idx.fileCount });
    assert.match(inOut, /已被 .* 第 2 条/, '入链渲染应标已被取代');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
