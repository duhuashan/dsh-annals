// 迁移器 scripts/migrate-v2-to-v3.mjs 的行为测试：结构转换 / 幂等 / 备份 / dry-run 不写。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'scripts', 'migrate-v2-to-v3.mjs');

// 两个 v2 条目：标题同行、正文带「正文：」前缀、子项缩进 3 空格。
const V2 = [
  '# 2026-12-01',
  '',
  '1. [id=aaaaaaaa] [time=08:40:26][tier=B][project=demo] **第一条标题**',
  '',
  '   正文：这是第一条的正文内容。',
  '',
  '   - 子项甲',
  '   - 子项乙',
  '',
  '2. [id=bbbbbbbb] [time=09:00:00][tier=A] **第二条**',
  '',
  '   正文：第二条正文。',
  '',
].join('\r\n') + '\r\n';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'annals-mig-'));
  const dir = join(root, '日志', '2026-12');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, '2026-12-01.md');
  writeFileSync(f, V2, 'utf8');
  return { root, f };
}

const run = (root, extra = []) =>
  spawnSync(process.execPath, [SCRIPT, '--cwd', root, ...extra], { encoding: 'utf8' });

test('v2 → v3：结构转换 + 幂等 + 默认不备份 + dry-run 不写', () => {
  const { root, f } = setup();
  try {
    // dry-run 一个字节都不许改
    const dr = run(root, ['--dry-run']);
    assert.equal(dr.status, 0, dr.stderr);
    assert.equal(readFileSync(f, 'utf8'), V2, 'dry-run 不得改文件');

    // 真跑
    const r1 = run(root);
    assert.equal(r1.status, 0, r1.stderr);
    const out = readFileSync(f, 'utf8');
    // 第 1 条原声明 B，去掉「正文：」前缀后字数跌破 600 下限，按「只降不升」降为 A
    assert.match(out, /1\. \[id=aaaaaaaa\] \[time=08:40:26\]\[tier=A\]\[project=demo\]\[fmt=v3\]/);
    assert.match(r1.stdout, /降档 1 条/, '应报告降档 1 条');
    assert.match(out, /^\*\*第一条标题\*\*$/m, '标题应独立成行');
    assert.doesNotMatch(out, /正文：/, '应去掉「正文：」前缀');
    assert.match(out, /^   - 子项甲$/m, '子项缩进应保留');
    assert.equal(existsSync(`${f}.bak-v2`), false, '默认不生成 .bak-v2');

    // 幂等：再跑不得再改任何字节
    const r2 = run(root);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(readFileSync(f, 'utf8'), out, '二次运行不得再改');
    assert.match(r2.stdout, /改动 0 个/, '二次运行应报 0 改动');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--backup 时才生成 .bak-v2', () => {
  const { root, f } = setup();
  try {
    const r = run(root, ['--backup']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(`${f}.bak-v2`), '--backup 应生成 .bak-v2');
    assert.equal(readFileSync(`${f}.bak-v2`, 'utf8'), V2, '.bak-v2 应是迁移前原文');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
