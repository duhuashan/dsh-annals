#!/usr/bin/env node
// 一次性把 v2 日志条目迁移为 v3 格式。
//
// 存在理由：v3 单轨后 runtime 不再维护 v2 的「六行骨架」兼容；老工作区的 v2 日志
// 先跑这个脚本一次性转成 v3，之后所有更新都只需管 v3，不必永远背着早期格式。
//
// 零依赖、正则内冻（**故意不 import lib/log-parse**）：迁移器是一次性历史工具，
// 它的判定必须冻结在写下这一刻。若它 import 运行时 parser，日后 parser 改格式时
// 迁移器会跟着「变聪明」，同一份旧日志不同时间迁移出不同结果 —— 那就不可复现了。
//
// 用法：
//   node scripts/migrate-v2-to-v3.mjs [--cwd <工作区>] [--dry-run] [--backup] [--force] [--help]
//   --cwd       工作区根（默认当前目录），其下有 日志\
//   --dry-run   只打印计划，不写任何文件
//   --backup    额外生成 <file>.bak-v2（默认不生成）
//   --force     日志仓工作树脏也强制迁移（默认脏了拒绝）
//
// 逐条规则（v2 → v3）：
//   1. 条目行 `N. [字段…] **标题**` → `N. [字段…][fmt=v3]`，标题另起一行 `**标题**`
//   2. 正文段 `W 空格 + 正文：内容` → `内容`（去「正文：」前缀，行首无缩进）
//   3. 子项 `W 空格 + - 内容` 原样保留（v3 自由正文里仍是缩进列表）
//   4. 围栏原样保留（含缩进）
//   5. 重算 chars/tier：按 v3 计法（正文块内非空行长度和），若与声明档不符则改成实测档
//      —— 只会降档（去前缀后字数只减不增），降档无需理由
//
// 幂等：已含 [fmt=v3] 的条目跳过；重复跑不改任何字节。

import { existsSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const BACKUP = args.includes('--backup');
const FORCE = args.includes('--force');
const HELP = args.includes('--help') || args.includes('-h');

function argValue(flag) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

if (HELP) {
  console.log(`用法：node scripts/migrate-v2-to-v3.mjs [--cwd <工作区>] [--dry-run] [--backup] [--force]

把 <工作区>\\日志 下的 v2 条目一次性迁移为 v3（[fmt=v3] + 标题独立行 + 自由正文）。
--dry-run 只报计划；默认不备份，--backup 生成 <文件>.bak-v2；日志仓脏时加 --force。幂等，可重复跑。`);
  process.exit(0);
}

const CWD = resolve(argValue('--cwd') || process.cwd());
const LOG_DIR = join(CWD, '日志');

// git 守卫：目标是 git 日志仓且工作树脏时拒绝（撤销靠 git，脏了撤销不可靠）；--force 越过。
if (!DRY && existsSync(join(LOG_DIR, '.git')) && !FORCE) {
  const gs = spawnSync('git', ['-C', LOG_DIR, 'status', '--porcelain'], { encoding: 'utf8' });
  if (gs.status === 0 && String(gs.stdout || '').trim() !== '') {
    console.error('日志仓工作树有未提交改动；迁移前先 commit/stash（撤销依赖 git），或加 --force 越过。');
    process.exit(2);
  }
}

// ---- 冻结词法（不随运行时 parser 变化）----
const ENTRY_V2 = /^(\d+)\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*(.+?)\*\*\s*$/; // v2：标题同行
const ENTRY_V3 = /^(\d+)\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)+$/; // v3：仅字段
const FMT_V3 = /\[fmt=v3\]/;
const BODY_V2 = /^( *)(正文：)(.*)$/;
const FENCE = /^\s*(?:```|~~~)/;
const TIER_FIELD = /\[tier=([^\]]*)\]/;
const TIER_SHAPE = /^[ABC]$/;
const TIER_A_MAX = 600;
const TIER_B_MAX = 1500;
const tierOf = (n) => (n <= TIER_A_MAX ? 'A' : n <= TIER_B_MAX ? 'B' : 'C');
const DATE_NAME = /^\d{4}-\d{2}-\d{2}\.md$/;

// ---- 收集日志文件（只认 YYYY-MM 月目录 + 扁平 YYYY-MM-DD.md）----
function collectFiles(dir, rel, out) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (name.startsWith('.') || name.startsWith('_')) continue; // .git / _生成器
      if (/^\d{4}-\d{2}$/.test(name)) collectFiles(full, `${rel}${name}/`, out);
      continue;
    }
    if (DATE_NAME.test(name)) out.push({ rel: rel + name, full });
  }
}

// ---- 把一个文件的行数组迁移；返回 {lines, migrated, tierAdjusted} ----
function migrateLines(lines) {
  let migrated = 0;
  let tierAdjusted = 0;

  // 计算所有条目起点（跳过围栏内），用来切块
  const starts = [];
  {
    let inF = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (FENCE.test(l)) {
        inF = !inF;
        continue;
      }
      if (inF) continue;
      if (ENTRY_V2.test(l) || (ENTRY_V3.test(l) && FMT_V3.test(l))) starts.push(i);
    }
  }

  const header = lines.slice(0, starts.length ? starts[0] : lines.length);
  // 去掉 header 尾部空行（分离符稍后统一补）
  while (header.length && header[header.length - 1].trim() === '') header.pop();

  const blocks = [];
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s];
    const to = s + 1 < starts.length ? starts[s + 1] : lines.length;
    let block = lines.slice(from, to);
    while (block.length && block[block.length - 1].trim() === '') block.pop();

    const entryLine = block[0];
    const isV2 = ENTRY_V2.test(entryLine) && !FMT_V3.test(entryLine);
    if (!isV2) {
      blocks.push(block); // 已是 v3 或其它，原样保留
      continue;
    }

    // ---- v2 → v3 ----
    const m = ENTRY_V2.exec(entryLine);
    const title = m[2].trim();
    // 去掉行尾的 ` **标题**`，再补 [fmt=v3]
    let fieldsLine = entryLine.replace(/\s*\*\*.+?\*\*\s*$/, '').trimEnd();
    if (!FMT_V3.test(fieldsLine)) fieldsLine += '[fmt=v3]';

    // 正文：去掉首部空行，逐行转换
    const bodyRaw = block.slice(1);
    while (bodyRaw.length && bodyRaw[0].trim() === '') bodyRaw.shift();
    const bodyOut = [];
    let inF = false;
    for (const l of bodyRaw) {
      if (FENCE.test(l)) {
        inF = !inF;
        bodyOut.push(l);
        continue;
      }
      if (inF) {
        bodyOut.push(l);
        continue;
      }
      if (l.trim() === '') {
        bodyOut.push('');
        continue;
      }
      const bm = BODY_V2.exec(l);
      if (bm) {
        bodyOut.push(bm[3]); // 去缩进 + 去「正文：」前缀
        continue;
      }
      bodyOut.push(l); // 子项 / 其它（含缩进）原样
    }
    // 规整：内部连续空行压成一个，去掉尾部空行
    const tidy = [];
    for (const l of bodyOut) {
      if (l === '' && tidy.length && tidy[tidy.length - 1] === '') continue;
      tidy.push(l);
    }
    while (tidy.length && tidy[tidy.length - 1] === '') tidy.pop();

    // chars/tier 重算（v3 计法：正文块内非空行长度和，末行省 1）
    let n = 0;
    for (const l of tidy) if (l.trim() !== '') n += l.length + 1;
    if (n > 0) n -= 1;
    const tf = TIER_FIELD.exec(fieldsLine);
    const declared = tf ? tf[1] : '';
    const actual = tierOf(n);
    if (TIER_SHAPE.test(declared) && declared !== actual && tierOf(n) < declared) {
      // 只降档：把 [tier=X] 换成实测档
      fieldsLine = fieldsLine.replace(/\[tier=[^\]]*\]/, `[tier=${actual}]`);
      tierAdjusted++;
    }

    const newBlock = [fieldsLine, '', `**${title}**`];
    if (tidy.length) {
      newBlock.push('', ...tidy);
    }
    blocks.push(newBlock);
    migrated++;
  }

  // 重组：header + 空行 + 块之间一个空行
  const out = [];
  if (header.length) {
    out.push(...header);
    if (blocks.length) out.push('');
  }
  for (let i = 0; i < blocks.length; i++) {
    out.push(...blocks[i]);
    if (i < blocks.length - 1) out.push('');
  }
  return { lines: out, migrated, tierAdjusted };
}

function migrateText(text) {
  const hadCrlf = /\r\n/.test(text);
  const lines = text.replace(/\r+\n/g, '\n').replace(/\r$/, '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop(); // 末尾换行产生空元素
  const r = migrateLines(lines);
  const outText = r.lines.join(hadCrlf ? '\r\n' : '\n') + (r.lines.length ? (hadCrlf ? '\r\n' : '\n') : '');
  const changed = outText.replace(/\r\n/g, '\n') !== text.replace(/\r+\n/g, '\n');
  return { ...r, text: outText, changed };
}

// ---- main ----
if (!existsSync(LOG_DIR)) {
  console.error(`找不到日志目录：${LOG_DIR}`);
  process.exit(1);
}

const files = [];
collectFiles(LOG_DIR, '', files);
files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

let totalFiles = 0;
let totalMigrated = 0;
let totalTier = 0;
let totalChangedFiles = 0;

for (const f of files) {
  let raw;
  try {
    raw = readFileSync(f.full, 'utf8');
  } catch (err) {
    console.error(`! 读不出：${f.rel}（${err.code || err.name}）`);
    continue;
  }
  const hadBom = raw.startsWith('\uFEFF');
  const text = hadBom ? raw.slice(1) : raw;
  const r = migrateText(text);
  totalFiles++;
  if (!r.changed || r.migrated === 0) continue;
  totalChangedFiles++;
  totalMigrated += r.migrated;
  totalTier += r.tierAdjusted;
  console.log(`${DRY ? '[dry] ' : ''}${f.rel}：迁移 ${r.migrated} 条${r.tierAdjusted ? `，降档 ${r.tierAdjusted} 条` : ''}`);
  if (!DRY) {
    if (BACKUP) {
      try {
        writeFileSync(`${f.full}.bak-v2`, raw, 'utf8');
      } catch (err) {
        console.error(`  ! 备份失败，跳过本文件：${err.code || err.name}`);
        continue;
      }
    }
    const withBom = hadBom ? '\uFEFF' : '';
    writeFileSync(f.full, withBom + r.text, 'utf8');
  }
}

console.log(
  `\n${DRY ? '[dry-run] ' : ''}扫描 ${totalFiles} 个文件，改动 ${totalChangedFiles} 个，迁移条目 ${totalMigrated} 条，降档 ${totalTier} 条。` +
    (DRY ? '\n（dry-run：未写任何文件）' : ''),
);
