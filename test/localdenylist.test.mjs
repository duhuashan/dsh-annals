// 本机专属词守卫 —— 防止把本机敏感词（例如某个会话预设的前缀）误提交进公开仓。
// 机制：仓库根放一个被 .gitignore 忽略的 `annals.localdenylist`，每行一个不许进公开仓的词；
// 测试读它，扫 git 已跟踪的文本文件，命中即失败。文件不存在（如 CI 环境）自动跳过。
// 运行：node --test test/localdenylist.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const denylistPath = join(repoRoot, 'annals.localdenylist');
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.md', '.json', '.yml', '.yaml',
  '.txt', '.svg', '.html', '.css', '.sh', '.ps1',
]);

test('本机专属词守卫：已跟踪文本文件不得含 annals.localdenylist 里的词', (t) => {
  if (!existsSync(denylistPath)) {
    t.skip('无 annals.localdenylist（如 CI 环境），跳过');
    return;
  }
  const tokens = readFileSync(denylistPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (tokens.length === 0) {
    t.skip('annals.localdenylist 为空，跳过');
    return;
  }
  const tracked = execSync('git ls-files', { cwd: repoRoot, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((rel) => rel.length > 0);
  const hits = [];
  for (const rel of tracked) {
    if (!TEXT_EXT.has(extname(rel).toLowerCase())) continue;
    let content;
    try {
      content = readFileSync(join(repoRoot, rel), 'utf8');
    } catch {
      continue;
    }
    for (const token of tokens) {
      if (content.includes(token)) hits.push(`${rel} 含「${token}」`);
    }
  }
  assert.deepEqual(hits, [], `已跟踪文件命中了本机专属词，别把它们提交进公开仓：\n${hits.join('\n')}`);
});
