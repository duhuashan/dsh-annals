// loadLogs 的单文件解析缓存：命中必须复用，文件变了必须重解析。
// 缓存是 Web 视图切回不卡的前提（一次挂载 47 个请求，每个都 loadLogs），
// 所以「命不命中」和「新不新鲜」都得钉住，不能只测返回形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLogs } from '../lib/query.js';

const entry = (num, title) =>
  [
    `${num}. [time=0${num}:00:00][tier=A][fmt=v3]`,
    '',
    `   **${title}**`,
    '',
    `   正文 ${num}。`,
    '',
  ].join('\n');

const day = (titles) => '# 2026-12-05\n\n' + titles.map((t, i) => entry(i + 1, t)).join('\n');

test('loadLogs 按 mtime+size 缓存：未变复用、变了重解析、删了消失', () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-cache-'));
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-05.md');
    writeFileSync(file, day(['缓存甲', '缓存乙']));

    const a = loadLogs(join(root, '日志'));
    assert.equal(a.entries.length, 2);
    assert.match(a.version, /^[0-9a-f]{12}$/, 'version 是 12 位短 hash');
    assert.equal(a.charTotal, day(['缓存甲', '缓存乙']).length);

    // 同一份文件再读：版本不变，条目对象是同一个（证明没重解析）
    const b = loadLogs(join(root, '日志'));
    assert.equal(b.version, a.version);
    assert.equal(b.entries[0], a.entries[0], '命中缓存应复用同一对象');
    assert.equal(b.entries[0].title, '缓存甲');
    assert.equal(b.charTotal, a.charTotal);

    // 追加内容并把 mtime 推后：必须重新解析
    writeFileSync(file, day(['缓存甲', '缓存乙', '新增丙']));
    const future = new Date(Date.now() + 3600_000);
    utimesSync(file, future, future);
    const c = loadLogs(join(root, '日志'));
    assert.equal(c.entries.length, 3);
    assert.equal(c.entries[2].title, '新增丙');
    assert.notEqual(c.version, a.version, '内容变了 version 必须变');
    assert.ok(c.charTotal > a.charTotal);

    // 删文件：不再出现在遍历结果里
    rmSync(file);
    const d = loadLogs(join(root, '日志'));
    assert.equal(d.entries.length, 0);
    assert.equal(d.fileCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});