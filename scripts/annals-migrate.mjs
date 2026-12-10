#!/usr/bin/env node
// dsh-annals 显式迁移 CLI：把 v1 扁平布局 `<工作区>/日志/YYYY-MM-DD.md`
// 迁到 v2 按月布局 `<工作区>/日志/YYYY-MM/YYYY-MM-DD.md`，补稳定 [id=]，改写旧锚点。
//
// 默认 dry-run，只打印计划、不写盘；加 --apply 才落盘（事务：失败自动回滚）。
// 用法：
//   node scripts/annals-migrate.mjs --cwd <工作区>            # dry-run
//   node scripts/annals-migrate.mjs --cwd <工作区> --apply    # 执行
//   选项：--rewrite-scope relative-only|all|none  默认 relative-only
//         --skip-historical   跳过含「历史/不动」的行不改引用
//         --no-commit         不提交（默认若 日志 是 git 仓库则提交）
//         --json              机器可读输出
import { planMigration, applyMigration, detectLayout } from './migrate-layout.js';

const argv = process.argv.slice(2);
const opt = { cwd: process.cwd(), apply: false, commit: true, rewriteScope: 'relative-only', skipHistoricalLines: false, json: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--cwd') opt.cwd = argv[++i];
  else if (a === '--apply') opt.apply = true;
  else if (a === '--dry-run') opt.apply = false;
  else if (a === '--no-commit') opt.commit = false;
  else if (a === '--rewrite-scope') opt.rewriteScope = argv[++i];
  else if (a === '--skip-historical') opt.skipHistoricalLines = true;
  else if (a === '--json') opt.json = true;
  else if (a === '-h' || a === '--help') {
    console.log('node scripts/annals-migrate.mjs --cwd <工作区> [--apply] [--rewrite-scope relative-only|all|none] [--skip-historical] [--no-commit] [--json]');
    process.exit(0);
  } else { console.error('未知参数：' + a); process.exit(2); }
}

const det = detectLayout(opt.cwd);
if (!det.hasLogsDir) { console.error('找不到 日志/ 目录：' + opt.cwd); process.exit(2); }

if (opt.json) {
  const r = opt.apply ? applyMigration(opt.cwd, opt) : { layout: det.layout, plan: planMigration(opt.cwd, opt) };
  console.log(JSON.stringify(r, null, 2));
  process.exit(opt.apply && r.ok === false ? 1 : 0);
}

if (!opt.apply) {
  const plan = planMigration(opt.cwd, opt);
  console.log(`当前布局：${plan.layout}`);
  console.log(`将搬迁 ${plan.summary.filesToMove} 个文件 / 补 id ${plan.summary.idsToAdd} 条 / 改写引用 ${plan.summary.refsToRewrite} 行 / 生成器托管：${plan.generatorMove ? '是' : '否'}`);
  console.log(plan.summary.alreadyV2 ? '已是 v2，无需迁移。' : '（dry-run 未写盘；加 --apply 执行）');
  process.exit(0);
}

const r = applyMigration(opt.cwd, opt);
if (!r.ok) { console.error('迁移失败，已回滚：\n' + r.error); process.exit(1); }
console.log('✓ 迁移完成');
console.log(`搬迁 ${r.filesToMove} 文件 / 补 id ${r.idsToAdd} / 改引用 ${r.refsToRewrite} 行`);
if (r.tierBumps && r.tierBumps.length) {
  console.log('档位随路径变长自动调和（透明列出）：');
  for (const b of r.tierBumps) console.log('  - ' + b);
}
console.log('提交：' + (r.commit || '（未提交）'));
console.log('回滚：' + r.revertHint);
