// ensureAssetsFresh：系统资产随插件版本自愈（build-index / log-parse / .gitattributes）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { ensureAssetsFresh } from '../lib/core/impl.js';
import { BUILD_INDEX_SOURCE, LOG_PARSE_SOURCE, GITATTRIBUTES_SOURCE } from '../lib/core/resources.js';
import { readPkgVersion } from '../lib/core/paths.js';
import { SCHEMA_VERSION } from '../lib/core/ids.js';

function stubCtx() {
  return {
    fs: {
      resolve: async (rel, { cwd }) => join(cwd, rel),
      stat: async (abs) => (existsSync(abs) ? { size: 1 } : undefined),
      readText: async (abs) => readFileSync(abs, 'utf8'),
      writeText: async (abs, content) => { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, content); },
      processPath: (p) => p,
    },
  };
}

test('ensureAssetsFresh：stamp 落后 → 三份资产刷新、回写 stamp、幂等', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'annals-assets-'));
  try {
    mkdirSync(join(cwd, '日志', '_生成器'), { recursive: true });
    writeFileSync(join(cwd, '日志', '.annals-version.json'), JSON.stringify({ schema: SCHEMA_VERSION, generator: '0.8.1-old' }, null, 2));
    writeFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'OLD BUILD');
    writeFileSync(join(cwd, '日志', '.gitattributes'), 'OLD GA');

    const r = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r.refreshed, true, '版本落后应刷新');
    assert.equal(readFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'utf8'), BUILD_INDEX_SOURCE, 'build-index 应换成包内新版');
    assert.equal(readFileSync(join(cwd, '日志', '_生成器', 'log-parse.mjs'), 'utf8'), LOG_PARSE_SOURCE, 'log-parse 应落地');
    assert.equal(readFileSync(join(cwd, '日志', '.gitattributes'), 'utf8'), GITATTRIBUTES_SOURCE, '.gitattributes 应刷新');
    assert.equal(existsSync(join(cwd, '日志', '_生成器', 'build-index.mjs.bak')), false, '不再留 .bak（git 撤销）');
    assert.equal(JSON.parse(readFileSync(join(cwd, '日志', '.annals-version.json'), 'utf8')).generator, readPkgVersion(), 'stamp.generator 应回写为当前版本');

    const r2 = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r2.refreshed, false, '版本一致时应跳过（幂等）');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('ensureAssetsFresh：戳缺 assetsHash（旧版写戳/文件被回退）→ 重新铺设并按新版对齐', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'annals-assets3-'));
  try {
    mkdirSync(join(cwd, '日志', '_生成器'), { recursive: true });
    // 模拟旧进程：戳里版本号已写成当前版本、但没有 assetsHash，且落地的 build-index 是旧内容
    writeFileSync(join(cwd, '日志', '.annals-version.json'), JSON.stringify({ schema: SCHEMA_VERSION, generator: readPkgVersion() }, null, 2));
    writeFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'STALE OLD BUILD');

    const r = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r.refreshed, true, '戳缺 assetsHash 时应重铺（修复旧进程陈旧资产坑）');
    assert.equal(readFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'utf8'), BUILD_INDEX_SOURCE, '应按磁盘新版覆盖旧内容');

    const r2 = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r2.refreshed, false, '铺好、戳含 assetsHash 后应幂等返回 false');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('ensureAssetsFresh：未初始化工作区（无 stamp）不动', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'annals-assets2-'));
  try {
    const r = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r.refreshed, false);
    assert.equal(existsSync(join(cwd, '日志', '_生成器', 'build-index.mjs')), false, '不该凭空创建资产');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('ensureAssetsFresh：用户改过的系统资产先备份再刷新，不丢原稿', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'annals-assets4-'));
  try {
    mkdirSync(join(cwd, '日志', '_生成器'), { recursive: true });
    writeFileSync(join(cwd, '日志', '.annals-version.json'), JSON.stringify({ schema: SCHEMA_VERSION, generator: 'old' }, null, 2));
    writeFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'PLACEHOLDER');
    await ensureAssetsFresh(stubCtx(), cwd, undefined);

    // 用户手改了系统生成器；随后插件资产更新（用陈旧 assetsHash 触发一次刷新）。
    const buildPath = join(cwd, '日志', '_生成器', 'build-index.mjs');
    writeFileSync(buildPath, 'MY CUSTOM BUILD');
    const stampPath = join(cwd, '日志', '.annals-version.json');
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    stamp.assetsHash = 'stale-assets-hash';
    writeFileSync(stampPath, JSON.stringify(stamp, null, 2));

    const r = await ensureAssetsFresh(stubCtx(), cwd, undefined);
    assert.equal(r.refreshed, true);
    assert.equal(readFileSync(buildPath, 'utf8'), BUILD_INDEX_SOURCE, '系统资产仍会升级');
    const backup = (r.backups ?? []).find((p) => p.endsWith('_生成器/build-index.mjs'));
    assert.ok(backup, '被改过的 build-index 应先备份');
    assert.ok(backup.includes('日志/annals-asset-backups/'), '备份放在日志目录内');
    assert.equal(readFileSync(join(cwd, backup), 'utf8'), 'MY CUSTOM BUILD', '备份保留用户原稿');
    const next = JSON.parse(readFileSync(stampPath, 'utf8'));
    assert.equal(typeof next.assetFiles['日志/_生成器/build-index.mjs'], 'string', '逐文件哈希应写回 stamp');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('ensureAssetsFresh：刷新写盘失败 → 返回 error 而不是静默 refreshed:false', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'annals-assets-fail-'));
  try {
    mkdirSync(join(cwd, '日志', '_生成器'), { recursive: true });
    writeFileSync(join(cwd, '日志', '.annals-version.json'), JSON.stringify({ schema: SCHEMA_VERSION, generator: 'old' }, null, 2));
    writeFileSync(join(cwd, '日志', '_生成器', 'build-index.mjs'), 'OLD BUILD');
    const ctx = stubCtx();
    const origWrite = ctx.fs.writeText;
    ctx.fs.writeText = async (abs, content) => {
      if (String(abs).includes('build-index.mjs')) throw new Error('disk full');
      return origWrite(abs, content);
    };

    const r = await ensureAssetsFresh(ctx, cwd, undefined);
    assert.equal(r.refreshed, false);
    assert.match(r.error, /disk full/, '失败必须带 error 交给调用方失败关闭');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
