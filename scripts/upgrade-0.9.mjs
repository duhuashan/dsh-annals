#!/usr/bin/env node
// 0.8.1 → 0.9.0 一键升级编排（随包发布：npm 用户可 `pnpm migrate:0.9`，或直接 node 本脚本）。
// 顺序两段，各自幂等、重跑安全：
//   ① 布局 v1 扁平 → v2 按月：scripts/migrate-layout.js（事务+自动回滚、补 [id=]、改锚点、托管生成器、写版本戳）
//   ② 条目 v2 三行 → v3 自由正文：scripts/migrate-v2-to-v3.mjs
//      （冻结正则、逐文件 .bak-v2；用子进程调它的 CLI，保持它独立可复现、不 import 运行时 parser）
// 默认 dry-run，只打印两段计划；加 --apply 才落盘。
// 用法：
//   node scripts/upgrade-0.9.mjs --cwd <工作区>            # dry-run 预览
//   node scripts/upgrade-0.9.mjs --cwd <工作区> --apply    # 执行
//   选项：--rewrite-scope relative-only|all|none  透传布局迁移
//         --skip-historical                      透传布局迁移（跳过含「历史/不动」的行）
//         --no-backup                            透传条目迁移（不生成 .bak-v2）
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { planMigration, applyMigration, detectLayout } from './migrate-layout.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { readPkgVersion } from '../lib/core/paths.js';
import { SYSTEM_ASSETS } from '../lib/core/resources.js';
import { SCHEMA_VERSION } from '../lib/core/ids.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRIES = join(HERE, 'migrate-v2-to-v3.mjs');

const argv = process.argv.slice(2);
const opt = { cwd: process.cwd(), apply: false, rewriteScope: 'relative-only', skipHistoricalLines: false, noBackup: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--cwd') opt.cwd = resolve(argv[++i]);
  else if (a === '--apply') opt.apply = true;
  else if (a === '--dry-run') opt.apply = false;
  else if (a === '--rewrite-scope') opt.rewriteScope = argv[++i];
  else if (a === '--skip-historical') opt.skipHistoricalLines = true;
  else if (a === '--no-backup') opt.noBackup = true;
  else if (a === '-h' || a === '--help') {
    console.log('node scripts/upgrade-0.9.mjs --cwd <工作区> [--apply] [--rewrite-scope relative-only|all|none] [--skip-historical] [--no-backup]');
    process.exit(0);
  } else { console.error('未知参数：' + a); process.exit(2); }
}

const det = detectLayout(opt.cwd);
if (!det.hasLogsDir) { console.error('找不到 日志/ 目录：' + opt.cwd); process.exit(2); }
console.log(`升级目标：${opt.cwd}\n当前布局：${det.layout}　模式：${opt.apply ? 'APPLY（写盘）' : 'dry-run（仅预览）'}`);

console.log('\n① 布局 v1→v2（扁平→按月）：');
if (!opt.apply) {
  const plan = planMigration(opt.cwd, opt);
  console.log('   ' + (plan.summary.alreadyV2
    ? '已是 v2，跳过。'
    : `将搬迁 ${plan.summary.filesToMove} 文件 / 补 id ${plan.summary.idsToAdd} 条 / 改引用 ${plan.summary.refsToRewrite} 行 / 生成器托管：${plan.generatorMove ? '是' : '否'}`));
} else {
  const r = applyMigration(opt.cwd, opt);
  if (!r.ok) { console.error('① 布局迁移失败，已回滚：\n' + r.error); process.exit(1); }
  console.log(`   搬迁 ${r.filesToMove} 文件 / 补 id ${r.idsToAdd} / 改引用 ${r.refsToRewrite} 行${Array.isArray(r.tierBumps) && r.tierBumps.length ? ` / 档位调和 ${r.tierBumps.length} 条` : ''}`);
  console.log('   提交：' + (r.commit || '（未提交）'));
}

console.log('\n② 条目 v2→v3（三行→自由正文）：');
const eargs = [ENTRIES, '--cwd', opt.cwd];
if (!opt.apply) eargs.push('--dry-run');
if (opt.noBackup) eargs.push('--no-backup');
const e = spawnSync(process.execPath, eargs, { stdio: 'inherit' });
if (e.status !== 0) { console.error('\n✗ ② 条目迁移失败。布局段已完成且幂等，修好可重跑本脚本。'); process.exit(e.status || 1); }
// ③ 刷新工作区内系统资产到本插件版本（仅 APPLY；dry-run 不落盘）
if (opt.apply) {
  const stampPath = join(opt.cwd, '日志', '.annals-version.json');
  let stamp = {};
  try { stamp = JSON.parse(readFileSync(stampPath, 'utf8')); } catch { stamp = {}; }
  const ver = readPkgVersion();
  if (stamp.generator !== ver || stamp.schema !== SCHEMA_VERSION) {
    let n = 0;
    for (const a of SYSTEM_ASSETS) {
      const dest = join(opt.cwd, ...a.dest(opt.cwd).split('/'));
      try {
        if (existsSync(dest)) { const oldTxt = readFileSync(dest, 'utf8'); if (oldTxt !== a.source) { try { writeFileSync(dest + '.bak', oldTxt); } catch { /* ignore */ } } }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, a.source);
        n++;
      } catch { /* 单个失败不阻断 */ }
    }
    const nextStamp = { ...stamp, schema: SCHEMA_VERSION, generator: ver, assetsUpdatedAt: new Date().toISOString() };
    writeFileSync(stampPath, JSON.stringify(nextStamp, null, 2) + String.fromCharCode(10));
    console.log(`
③ 系统资产已刷新到 ${ver}（${n} 个文件）。`);
  } else {
    console.log(`
③ 系统资产已是最新（${ver}），跳过。`);
  }
}
console.log(opt.apply ? '\n✓ 升级完成（布局 + 条目两段均已执行）。' : '\n（dry-run 结束：未写任何文件。加 --apply 执行两段。）');
