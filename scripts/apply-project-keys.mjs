#!/usr/bin/env node
/**
 * apply-project-keys.mjs —— 项目键机械回填的命令行入口。
 *
 * 判定「一条日志属于哪个项目」是 AI 的语义活；本脚本只负责不需要判断的机械事：
 * 把 AI 定好的 {键 → 条目} 写成条目行里的 `[project=键]`，跑生成器校验、失败回滚、可选提交。
 *
 * 这是过去 `annals_keys_apply` 工具的「脚本版」——回填是一次性、低频的活，
 * 不值得每会话常驻一个工具（工具 schema 会一直占着上下文）。逻辑与
 * `lib/project-keys.js` 的纯函数同一份，零重写。
 *
 * 用法：
 *   node scripts/apply-project-keys.mjs <mapping.json> [--cwd DIR] [--dry-run] [--commit] [--message "..."]
 *
 * mapping.json：`[{ "key": "父/子", "targets": ["YYYY-MM-DD#N", ...] }]`
 *   也接受 `{ "mapping": [ ... ] }` 的包裹形式。
 *
 * 退出码：0=成功 / 预览成功；1=有错误（含校验失败回滚）；2=参数或读数错误。
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyProjectKeys, renderApply } from '../lib/project-keys.js';

const USAGE = `用法：node scripts/apply-project-keys.mjs <mapping.json> [--cwd DIR] [--dry-run] [--commit] [--message "..."]
  <mapping.json>  [{ "key": "父/子", "targets": ["YYYY-MM-DD#N", ...] }]
  --cwd DIR       工作区目录（含 日志/），默认当前目录
  --dry-run, -n   只预览不写盘
  --commit        校验通过后在 日志 仓 add+commit（需是 git 仓库）
  --message, -m   自定义提交信息（默认 fix: 回填项目键（N 条））
  --help, -h      显示本帮助`;

function parseArgs(argv) {
  const out = { rest: [], dryRun: false, commit: false, message: undefined, cwd: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') out.dryRun = true;
    else if (a === '--commit') out.commit = true;
    else if (a === '--message' || a === '-m') out.message = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('-')) { console.error(`未知参数：${a}`); out.help = true; }
    else out.rest.push(a);
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); process.exit(0); }
  if (args.rest.length === 0) { console.error(USAGE); process.exit(2); }

  const mapPath = resolve(args.rest[0]);
  if (!existsSync(mapPath)) { console.error(`mapping 文件不存在：${mapPath}`); process.exit(2); }
  let raw;
  try {
    raw = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch (e) {
    console.error(`mapping 不是合法 JSON：${mapPath}\n${e.message}`);
    process.exit(2);
  }
  const mapping = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.mapping) ? raw.mapping : null);
  if (!mapping) { console.error('mapping 应是数组，或 { "mapping": [...] } 包裹'); process.exit(2); }

  const cwd = resolve(args.cwd || process.cwd());
  let r;
  try {
    r = applyProjectKeys({ cwd, mapping, dryRun: args.dryRun, commit: args.commit, message: args.message });
  } catch (e) {
    console.error(`回填失败：${e.message}`);
    process.exit(1);
  }
  console.log(renderApply(r));
  process.exit(r.ok ? 0 : 1);
}

main();
