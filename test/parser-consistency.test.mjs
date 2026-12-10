// 一致性 tripwire：query.js 的 loadLogs 与 assets/log-parse.mjs 的 parseLog
// 必须对同一份日志给出相同的条目视图。历史上这是两份独立解析器，改一处漏一处会静默漂移。
// loadLogs 现已委托 parseLog；本测试既做金标准校验（防解析回归），也做等价校验（防再次分叉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLogs } from '../lib/query.js';
import { parseLog } from '../assets/log-parse.mjs';

const BT = String.fromCharCode(96);
const F = BT + BT + BT;

const V2 = [
  '# 2026-11-30', '',
  '1. [time=09:00:00][tier=A] **v2 标题甲**', '',
  '   正文：这是 v2 正文。', '',
  '   - 子项一', '   - 子项二', '',
  '2. [time=10:00:00][tier=B] **v2 标题乙**', '',
  '   正文：第二段。', '',
  '   ' + F, '   代码行', '   ' + F, '',
].join('\n');

// 注意：v3 条目行与 **标题** 之间刻意留空行 —— 这正是旧 loadLogs 直接读 i+1 会拿到空行、
// 导致标题为空的触发点。
const V3 = [
  '# 2026-12-01', '',
  '1. [id=abcd1234][time=08:00:00][tier=B][project=annals][fmt=v3]', '',
  '   **v3 标题带空行**', '',
  '   第一段自由正文。', '',
  '   第二段，含 ref 引用。', '',
  '   - 真子项', '',
  '2. [id=ef567890][time=08:30:00][tier=A][fmt=v3]', '',
  '   **v3 标题二**', '',
  '   正文二。', '',
].join('\n');

test('loadLogs 与 parseLog 一致，且 v3 空行后标题不丢（v2+v3）', () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-parity-'));
  try {
    mkdirSync(join(root, '日志', '2026-11'), { recursive: true });
    mkdirSync(join(root, '日志', '2026-12'), { recursive: true });
    writeFileSync(join(root, '日志', '2026-11', '2026-11-30.md'), V2);
    writeFileSync(join(root, '日志', '2026-12', '2026-12-01.md'), V3);

    const { entries, fileCount } = loadLogs(join(root, '日志'));
    assert.equal(fileCount, 2);

    const v2 = entries.filter((e) => e.file.endsWith('2026-11-30.md'));
    const v3 = entries.filter((e) => e.file.endsWith('2026-12-01.md'));

    // ---- 金标准 ----
    assert.equal(v2.length, 2, 'v2 条目数');
    assert.equal(v2[0].title, 'v2 标题甲');
    assert.deepEqual(v2[0].body, ['   正文：这是 v2 正文。']);
    assert.deepEqual(v2[0].items, ['   - 子项一', '   - 子项二']);
    assert.equal(v2[1].fence.length, 3, 'v2 围栏行数');

    assert.equal(v3.length, 2, 'v3 条目数');
    assert.equal(v3[0].title, 'v3 标题带空行', 'v3 标题（空行后）不能为空');
    assert.deepEqual(v3[0].body, ['   第一段自由正文。', '   第二段，含 ref 引用。']);
    assert.deepEqual(v3[0].items, ['   - 真子项']);
    assert.equal(v3[0].fmt, 'v3');
    assert.equal(v3[1].title, 'v3 标题二');

    // ---- 等价：loadLogs 与 parseLog 逐字段相同（防再次分叉） ----
    const fields = ['num', 'line', 'title', 'time', 'tier', 'project', 'id', 'fmt', 'ref', 'supersedes', 'chars', 'body', 'items', 'fence'];
    const pairs = [[v2, V2, 'V2'], [v3, V3, 'V3']];
    for (const [got, text, tag] of pairs) {
      const want = parseLog(text).entries;
      assert.equal(got.length, want.length, tag + ' 条目数一致');
      for (let i = 0; i < want.length; i++) {
        for (const f of fields) assert.deepEqual(got[i][f], want[i][f], `${tag} 第${i + 1}条 ${f}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
