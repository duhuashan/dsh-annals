// 从工作区的 `日志\` 生成 `日志\_日志索引.md`。
// 用法：node 日志\_生成器\build-index.mjs                  # 先尝试修复，再校验，再写最近 100 条
//       node 日志\_生成器\build-index.mjs --no-fix         # 只校验 + 写索引，不碰日志文件
//       node 日志\_生成器\build-index.mjs --explain        # 只报每行归属的行类型，不写索引
//       node 日志\_生成器\build-index.mjs --max-entries N  # 改默认窗口条数（默认 100）
//       node 日志\_生成器\build-index.mjs --all            # 全量写索引
//       node 日志\_生成器\build-index.mjs --no-fix-semantic  # 关闭语义自动修（时刻补零/拆正文行/按实测改档；默认开启，会改字）
// 零依赖。
//
// 三个入口的分工：
//   --explain  只报行类型归属（诊断用）
//   --no-fix   纯只读校验 + 写索引 —— 日志文件一个字节都不碰
//   默认       尝试性修复 → 用修复后的内容校验 → 写索引
//
// 索引窗口：默认从最新往下累计到 100 条；如果第 100 条落在某一天，
// 那一天剩下的条目全部补齐（不把一天切成两半）。`--all` 写全量。
// 窗口只影响输出，校验、FAIL、WARN 始终扫全部日志文件。
//
// 「尝试性修复」只修**答案唯一**的东西：缩进该是几个空格、空行该在哪，
// 这些都有唯一解，而且都是空白维度 —— 一个字都不会被改。答案有两个以上的
// （比如一行 `    **否定面**：…` 该算上一条的子项、正文续行、还是下一条的一部分）
// 一律不修，报 FAIL 让人定。修复了什么必须逐条打印出来，不许悄悄修。
//
// 骨架格式（2026-10-25 起）：
//   1 date   # YYYY-MM-DD                      每文件恰好 1 条，第一个非空行
//   2 blank  长度 0                            只允许出现在 5 处，每处恰好 1 个
//   3 entry  N. [k=v…] **标题**                顶层无缩进，尾部不许再有内容
//   4 body   W 空格 + "正文：" + 内容           每条恰好 1 个，非空，单行
//   5 item   W 空格 + "- " + 内容              0..n
//   6 fence  W+2 空格 + ``` 围栏               只能在 item 内，内部原样
// 其中 W = 编号位数 + 2（`1. ` → 3 空格，`10. ` → 4 空格）。
// 归不进这 6 类的行一律 FAIL「未归类行」—— 这是「每一行都有定义」的机器保证。

import { existsSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// 词法定义只有一份，在 log-parse.mjs —— 检索、看板、一致性测试都读同一份。
// 这里 import 而不是抄一遍：抄的那份改格式时不会喊，只会静默解析出 0 条。
import {
  ENTRY,
  TIME_FIELD,
  TIME_SHAPE,
  TIER_FIELD,
  TIER_SHAPE,
  TIER_A_MAX,
  TIER_B_MAX,
  tierOf,
  secOf,
  DATE_TITLE,
  LOOSE_ENTRY,
  FENCE,
  BODY_PREFIX,
  ITEM_PREFIX,
  BLANK_OK,
  lightKinds,
  PROJECT_FIELD,
  parseVocab,
  normVocabKey,
  ID_FIELD,
  ID_SHAPE,
  unknownFieldKeys,
  collectFields,
  FMT_FIELD,
  V3_ENTRY,
  parseLog,
  ENTRY_TYPES,
} from './log-parse.mjs';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const EXPLAIN = process.argv.includes('--explain');
const NO_FIX = process.argv.includes('--no-fix');
const ALL = process.argv.includes('--all');
// --explain 是诊断入口，不该有副作用；--no-fix 是明确的「别碰日志」。
const DO_FIX = !NO_FIX && !EXPLAIN;
const FIX_SEMANTIC = DO_FIX && !process.argv.includes('--no-fix-semantic');

// ---- 头部引用规范化（默认开；--no-fix-semantic 关）----
// 条目 id 创建时一次性随机分配、之后永不变，绝不按标题/条号重算，也不连坐改引用。
// 「路径+第N条」形态的头部引用，能唯一解析就换成目标**已存** id；目标无 id 就保留。
// 目标已被删除的悬空头部关系在解析完整个库后统一清理（正文永远不动）。
const ID_RE = /^[0-9a-f]{6,16}$/;
const isId = (v) => ID_RE.test(String(v ?? ''));
const ENTRY_REF_RE = /^(.*?)(\d{4}-\d{2}-\d{2})\.md\s*第\s*(\d+)\s*条$/;

// 只认指向本工作区日志目录的「路径 + 第 N 条」引用；外部路径/其它写法一律不碰。
// normalizeAnchors 不把外部路径换成本库 id，悬空清理也不把外部路径当已删条目删掉。
function localEntryRef(v) {
  const mm = ENTRY_REF_RE.exec(String(v ?? '').trim());
  if (!mm) return null;
  const prefix = mm[1];
  if (prefix === '' || !/[\\/]$/.test(prefix)) return null;
  const date = mm[2];
  const num = Number(mm[3]);
  const filePart = `${prefix}${date}.md`;
  const abs = isAbsolute(filePart) ? resolve(filePart) : resolve(WORK_ROOT, filePart);
  const rel = relative(LOG_DIR, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return { date, num };
}

function normalizeAnchors(fileList) {
  const datas = [];
  for (const f of fileList) {
    let raw;
    try { raw = readFileSync(join(LOG_DIR, f.rel), 'utf8'); } catch { continue; }
    datas.push({ rel: f.rel, date: basename(f.name, '.md'), raw, entries: parseLog(raw).entries });
  }
  const all = [];
  for (const d of datas) {
    for (const e of d.entries) all.push({ date: d.date, num: e.num, title: e.title, id: e.id, ref: e.ref || [], supersedes: e.supersedes || [] });
  }
  const byDateNum = new Map();
  for (const x of all) byDateNum.set(`${x.date}#${x.num}`, x);
  const resolvePathRef = (v) => {
    const ref = localEntryRef(v);
    if (!ref) return null;
    const t = byDateNum.get(`${ref.date}#${ref.num}`);
    return t ? (isId(t.id) ? t.id : null) : null;
  };
  // 按标题补 [supersedes]：唯一真源是 supersedes 字段（折叠只读它）。
  // 标题「更正第 N 条」→ 本文件第 N 条；「更正前一条」→ num−1。
  // 只认同文件、目标更早且存在；不覆盖已有 supersedes；只加字段，不改正文。
  const addSupersedes = new Map();
  for (const x of all) {
    if (x.supersedes && x.supersedes.length) continue;
    const mNum = /(?:更正|补正)\s*第\s*(\d+)\s*条/.exec(x.title);
    const mPrev = /(?:更正|补正)\s*前一条/.exec(x.title);
    let tnum = null;
    if (mNum) tnum = Number(mNum[1]);
    else if (mPrev) tnum = x.num - 1;
    if (tnum === null || !(tnum > 0) || !(tnum < x.num)) continue;
    const t = byDateNum.get(`${x.date}#${tnum}`);
    if (!t || !isId(t.id)) continue;
    const tid = t.id;
    addSupersedes.set(`${x.date}#${x.num}`, tid);
  }
  for (const d of datas) {
    const lf = d.raw.replace(/\r\n?/g, '\n');
    const rows = lf.split('\n');
    const lineEntry = new Map();
    for (const e of d.entries) lineEntry.set(e.line, e);
    let hits = 0;
    for (let i = 0; i < rows.length; i++) {
      const before = rows[i];
      rows[i] = before.replace(/\[(ref|supersedes)=([^\]]*)\]/g, (whole, key, val) => {
        if (isId(val)) return whole;
        const r = resolvePathRef(val);
        return r ? `[${key}=${r}]` : whole;
      });
      const ent = lineEntry.get(i + 1);
      const add = ent && addSupersedes.get(`${d.date}#${ent.num}`);
      if (add && !/\[supersedes=/.test(rows[i])) {
        rows[i] = `${rows[i].replace(/\s+$/, '')}[supersedes=${add}]`;
      }
      if (rows[i] !== before) hits += 1;
    }
    if (hits === 0) continue;
    const outText = rows.join('\n').replace(/\n/g, '\r\n');
    try {
      writeFileSync(join(LOG_DIR, d.rel), outText, 'utf8');
      fixes.push(`${d.rel}: 头部路径引用规范化 ${hits} 处`);
    } catch (err) {
      errors.push(`${d.rel}: 锚点修正写不回去 —— ${err.code || err.name}`);
    }
  }
}

function argValue(flag) {
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === flag) return process.argv[i + 1];
    if (process.argv[i].startsWith(`${flag}=`)) return process.argv[i].slice(flag.length + 1);
  }
  return undefined;
}

const MAX_ENTRIES = (() => {
  const raw = argValue('--max-entries');
  if (raw === undefined) return 100;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`--max-entries 需要正整数，收到：${raw}`);
    process.exit(1);
  }
  return n;
})();

// 判据：目录里有 .md 文件。
// 注意这里**不能**只认 YYYY-MM-DD.md —— 那样「日志目录里只有 2026-10-22-补充.md」
// 会被判成「找不到工作区」，真正的原因（文件名不合规范）永远报不出来。
// 放宽到 *.md 之后，这种情况能走到文件名校验，报出人话。
function hasMdFile(dir) {
  try {
    return readdirSync(dir).some((f) => /\.md$/i.test(f));
  } catch {
    return false;
  }
}

// 工作区锚点就是脚本自己：只认两种合法位置，别处一律报错。
// 不猜、不错建 —— 脚本被挪到无关目录时立刻失败，而不是把索引写到某个碰巧有 日志\ 的目录。
//   A. <工作区>\日志\_生成器\build-index.mjs  → 工作区根 = 上级目录
//   B. <工作区>\build-index.mjs       → 工作区根 = 自己所在目录
let WORK_ROOT = null;
let LOG_DIR = null;
let baseCase = null;
if (basename(SELF_DIR) === '日志' && hasMdFile(SELF_DIR)) {
  WORK_ROOT = dirname(SELF_DIR);
  LOG_DIR = SELF_DIR;
  baseCase = 'A';
} else if (basename(SELF_DIR) === '_生成器' && basename(dirname(SELF_DIR)) === '日志') {
  // v2 托管布局：生成器在 <工作区>\日志\_生成器\build-index.mjs，日志正文在其父目录 日志\。
  LOG_DIR = dirname(SELF_DIR);
  WORK_ROOT = dirname(LOG_DIR);
  baseCase = 'A';
} else if (hasMdFile(join(SELF_DIR, '日志'))) {
  WORK_ROOT = SELF_DIR;
  LOG_DIR = join(SELF_DIR, '日志');
  baseCase = 'B';
}

if (!WORK_ROOT) {
  console.error('找不到工作区。build-index.mjs 只允许放在：');
  console.error('  1) <工作区>\\日志\\_生成器\\build-index.mjs  (v2 默认布局)');
  console.error('  2) <工作区>\\日志\\build-index.mjs  (v1 扁平布局)');
  console.error('  3) <工作区>\\build-index.mjs');
  console.error(`当前：${SELF_DIR}`);
  console.error('工作区必须包含 日志\\ 目录，且其中至少一个 .md 文件。');
  process.exit(1);
}

const OUT = join(LOG_DIR, '_日志索引.md');

if (!EXPLAIN) {
  console.log(`✓ 工作区：${WORK_ROOT}`);
  console.log(`  日志目录：${LOG_DIR}`);
  console.log(`  输出：${OUT}`);
  console.log(`  索引窗口：${ALL ? '--all（全量）' : `最近 ${MAX_ENTRIES} 条（截断日整天保留）`}`);
  if (!DO_FIX) console.log(`  模式：${NO_FIX ? '--no-fix' : '--explain'}（只读，不改日志文件）`);
}

// 条目行 / 写入时刻 / 详略档位 / 日期标题 / 围栏 / 正文段与子项的前缀 ——
// 这些词法定义全在 `log-parse.mjs`，本文件只 import，不再抄第二份。
// 空行白名单同样在那里（BLANK_OK）。

// ============================================================================
// 错误类型码表（RULES）——「生成器会拒绝什么」的唯一真源。
// FAIL 记 [E##]、WARN 记 [W##]。报错时自动在每条消息前打码、后附「改正：…」。
// 加/改一条校验规则只改这里；技能正文只指向本表，不再复述。
// ============================================================================
// ---- FAIL：现行 v3 日志会碰到的（文件级 / 条目行 / 标题 / 档位）----
const FAIL_V3 = [
  { code: 'E01', scope: 'v3', name: '文件名不合规', fix: '一天一个文件，名必须是 YYYY-MM-DD.md', test: /文件名不合规范/ },
  { code: 'E02', scope: 'v3', name: '文件名日期不存在', fix: '用真实存在的日期命名', test: /文件名里的日期不存在/ },
  { code: 'E03', scope: 'v3', name: '文件读不出来', fix: '检查路径与权限（是目录/无权限）', test: /读不出来 ——/ },
  { code: 'E04', scope: 'v3', name: '空文件', fix: '没东西要记就别建文件', test: /: 空文件$/ },
  { code: 'E05', scope: 'v3', name: '首行非日期标题', fix: '第一行写 # YYYY-MM-DD', test: /第一行不是 "# YYYY-MM-DD"/ },
  { code: 'E06', scope: 'v3', name: '日期标题与文件名不一致', fix: '两处写同一天', test: /与文件名 .* 不一致/ },
  { code: 'E07', scope: 'v3', name: '第二个日期标题', fix: '每个文件只有一个日期标题（第一行）', test: /第二个日期标题/ },
  { code: 'E11', scope: 'v3', name: '缺写入时刻', fix: '条目行带 [time=HH:MM:SS]', test: /缺写入时刻/ },
  { code: 'E12', scope: 'v3', name: '写入时刻形状', fix: '24 小时制两位补零 HH:MM:SS', test: /写入时刻「/ },
  { code: 'E13', scope: 'v3', name: '写入时刻倒退', fix: '按写入顺序往后；只有跨零点才往回走', test: /早于上一条的/ },
  { code: 'E14', scope: 'v3', name: '缺详略档位', fix: '条目行带 [tier=A/B/C]', test: /缺详略档位/ },
  { code: 'E15', scope: 'v3', name: '详略档位形状', fix: '只认大写 A / B / C', test: /详略档位「/ },
  { code: 'E16', scope: 'v3', name: '项目键不合法', fix: '项目键用合法层级名（如 dsh、dsh/annals）', test: /项目键「.*」不合法/ },
  { code: 'E17', scope: 'v3', name: '标题为空', fix: '** 之间写真正的内容', test: /标题是空的/ },
  { code: 'E19', scope: 'v3', name: '方括号字段不合法', fix: '[小写key=值]，可多个', test: /方括号字段不合法/ },
  { code: 'E21', scope: 'v3', name: '条目未加粗', fix: '条目行标题用 **…** 包起来', test: /条目未加粗/ },
  { code: 'E22', scope: 'v3', name: '条目写法不规范', fix: '半角数字 + 半角小数点 + 一个空格', test: /条目写法不规范/ },
  { code: 'E35', scope: 'v3', name: '档位不符(A超)', fix: '删到 600 以内，或改 [tier=B]（升档要理由）', test: /声明 .*\[tier=A\].*实测/ },
  { code: 'E36', scope: 'v3', name: '档位不符(B)', fix: '字数不在 B 档区间，按提示改 A 或 C（降档不用理由）', test: /声明 .*\[tier=B\].*实测/ },
  { code: 'E37', scope: 'v3', name: '档位不符(C不足)', fix: '没到 C 档下限，改 [tier=B]（降档不用理由）', test: /声明 .*\[tier=C\].*实测/ },
  { code: 'E38', scope: 'v3', name: '文件开头空行', fix: '首部不许有空行', test: /文件开头的空行/ },
  { code: 'E39', scope: 'v3', name: '文件末尾空行', fix: '尾部不许有空行', test: /文件末尾的空行/ },
  { code: 'E40', scope: 'v3', name: '连续空行', fix: '只许一个空行', test: /连续空行/ },
  { code: 'E43', scope: 'v3', name: '锚点修正写不回去', fix: '检查文件权限/路径，锚点自愈没能落盘', test: /锚点修正写不回去/ },
  { code: 'E44', scope: 'v3', name: '修复结果写不回去', fix: '检查文件权限/占用；索引仍按内存内容生成', test: /修复结果写不回去/ },
  { code: 'E45', scope: 'v3', name: '类型不合法', fix: 'type 只认 发现 / 决策 / 避坑 / 交付（可多个，每个值写一个 [type=…]）', test: /类型（type）「/ },
];

// ---- FAIL：仅解析存量 v2 条目时会触发（v3 自由正文不走这些）----
const FAIL_V2 = [
  { code: 'E08', scope: 'v2', name: '空白行含空格', fix: '空行必须是长度 0 的真空行', test: /空白行里带了空格或制表符/ },
  { code: 'E09', scope: 'v2', name: '围栏缩进', fix: '围栏缩进 = 编号位数 + 4（W+2）', test: /代码围栏缩进/ },
  { code: 'E10', scope: 'v2', name: '围栏不在条目内', fix: '围栏只能嵌在子项里', test: /代码围栏不在任何条目内/ },
  { code: 'E18', scope: 'v2', name: '正文写在标题行', fix: '另起一行、W 空格 + 正文：…', test: /正文还写在标题行上/ },
  { code: 'E20', scope: 'v2', name: '标题后又写内容', fix: '多余的话挪到正文段或子项', test: /标题后面还有内容/ },
  { code: 'E23', scope: 'v2', name: '缩进条目加粗', fix: '缩进子项不要加粗，用 -', test: /缩进的条目加了粗/ },
  { code: 'E24', scope: 'v2', name: '未归类行', fix: '按 6 类写：日期标题/空行/条目/正文段/子项/围栏', test: /未归类行/ },
  { code: 'E25', scope: 'v2', name: '正文段在条目之前', fix: '正文段必须跟在条目行之后', test: /「正文：」出现在任何条目之前/ },
  { code: 'E26', scope: 'v2', name: '正文段缩进', fix: '缩进 = 编号位数 + 2（W）', test: /正文段缩进/ },
  { code: 'E27', scope: 'v2', name: '正文段为空', fix: '正文：后面写内容', test: /正文段是空的/ },
  { code: 'E28', scope: 'v2', name: '第二个正文段', fix: '每条只能有一个正文段', test: /有第二个正文段/ },
  { code: 'E29', scope: 'v2', name: '正文段在子项后', fix: '正文段紧跟条目行', test: /正文段出现在子项之后/ },
  { code: 'E30', scope: 'v2', name: '子项在条目之前', fix: '子项必须挂在某条条目下', test: /子项出现在任何条目之前/ },
  { code: 'E31', scope: 'v2', name: '子项缩进', fix: '子项缩进 = W（编号位数 + 2）', test: /子项缩进/ },
  { code: 'E32', scope: 'v2', name: '子项为空', fix: '- 后面写内容', test: /子项是空的/ },
  { code: 'E33', scope: 'v2', name: '子项先于正文', fix: '正文段必须在子项之前', test: /先出现子项、后补正文/ },
  { code: 'E34', scope: 'v2', name: '缺正文段', fix: '条目行下缩进写一行 正文：…', test: /没有正文段/ },
  { code: 'E41', scope: 'v2', name: '空行位置不对', fix: '空行只允许在固定几处（见 BLANK_OK）', test: /空行位置不对/ },
  { code: 'E42', scope: 'v2', name: '缺空行', fix: '该有的空行必须有（见 BLANK_OK）', test: /缺空行/ },
];

// ---- WARN：现行日志会看到的（文件/编号/引用/围栏等）----
const WARN_V3 = [
  { code: 'W01', scope: 'v3', name: '目录读不出来', fix: '检查日志目录权限', test: /目录读不出来/ },
  { code: 'W02', scope: 'v3', name: '词表读不出来', fix: '检查 _项目词表.md', test: /_项目词表\.md 读不出来/ },
  { code: 'W03', scope: 'v3', name: '生成器位置可疑', fix: '确认 build-index.mjs 没放错位置', test: /确认脚本没放错位置/ },
  { code: 'W04', scope: 'v3', name: '非 UTF-8 字节', fix: '转成 UTF-8 重新保存', test: /含无法解码的字节/ },
  { code: 'W05', scope: 'v3', name: '项目键不在词表', fix: '按新键放行；如需归并见 _项目词表.md', test: /不在当前词表/ },
  { code: 'W06', scope: 'v3', name: 'id 形状', fix: 'id 用 6-16 位小写十六进制', test: /形状不合法（应为 6-16/ },
  { code: 'W07', scope: 'v3', name: '未知方括号字段', fix: '已知 time/tier/project/session/id/fmt/ref/supersedes/type，拼错的改对或删', test: /未知方括号字段/ },
  { code: 'W08', scope: 'v3', name: '编号重复', fix: '编号不得重复；删除后的空洞可保留，但不得复用', test: /重复（上一条也是/ },
  { code: 'W09', scope: 'v3', name: '编号倒序', fix: '编号往后排', test: /比上一条 .* 小（这里应是/ },
  { code: 'W12', scope: 'v3', name: '围栏未闭合', fix: '补上闭合的 ```', test: /代码围栏没有闭合/ },
  { code: 'W13', scope: 'v3', name: '悬空引用', fix: 'ref/supersedes 指向不存在的条目；默认修复会清理，--no-fix 只警告', test: /悬空引用/ },
  { code: 'W14', scope: 'v3', name: 'id 重复', fix: 'id 创建后不可变；人工核对哪条改 id，工具不自动改', test: /在本库重复/ },
];

// ---- WARN：仅存量 v2（概览行机制已取消，只在旧文件里出现）----
const WARN_V2 = [
  { code: 'W11', scope: 'v2', name: '概览行', fix: '该机制已取消，删掉', test: /出现了「概览」行/ },
];

// scope:'v3' = 现行 v3 日志会碰到；scope:'v2' = 仅解析存量 v2 条目时触发。
const FAIL_RULES = [...FAIL_V3, ...FAIL_V2];
const WARN_RULES = [...WARN_V3, ...WARN_V2];

// 收集器：对每条 push 进来的消息打类型码 + 改正提示；未命中规则的保持原文。
function collector(rules) {
  const arr = [];
  const tag = (msg) => {
    const s = String(msg);
    for (const r of rules) {
      if (r.test.test(s)) return `[${r.code} ${r.name}] ${s} —— 改正：${r.fix}`;
    }
    return s;
  };
  return {
    push(...xs) { for (const x of xs) arr.push(tag(x)); },
    get length() { return arr.length; },
    [Symbol.iterator]() { return arr[Symbol.iterator](); },
  };
}

const errors = collector(FAIL_RULES);
const warnings = collector(WARN_RULES);
const entries = [];
const fixedEol = [];
const strippedBom = [];
const explainLines = [];
const fixes = [];
const kindCount = { date: 0, blank: 0, entry: 0, title: 0, body: 0, item: 0, fence: 0, fenceInner: 0, unclassified: 0 };

// ---- 尝试性修复 ----
// 硬线：空白修复只修**答案唯一**的东西，只动空白、一个字不改；另有三类语义修复见下方 if (semantic)，默认开。
//   L0 行内改写  —— 缩进该是几个空格、空白行里多的空格。不增删行，行号不变。
//   L1 增行      —— 该有空行的地方补一个。插入点唯一（就在那两行之间）。
//   L2 删行      —— 连续空行只留一个、文件首尾的空行全删。
// 不修的（答案有两个以上，必须人来定）：
//   * 位置不对的空行 —— 是删掉它，还是它本来想分隔两条条目、只是漏了条目行？判不出来。
//   * 顶格的 `- xxx` 前面一条条目都没有 —— 不知道它属于谁。
//   * 围栏内部的行 —— 那是代码内容，缩进是内容的一部分，动了就是改字。
//   * 正文还写在标题行上、方括号字段不合法、第二个正文段…… 这些要改写文本。
// 逐行分类（lightKinds）来自 `log-parse.mjs` —— 那份是纯词法，不看上下文。
// 本文件下面那段「带校验的分类」才是这里的活：边分类边判缩进、边报错。
// 两者对**合法行**判断一致（同一组正则），差异只在非法行的处置上。

function repairLog(lines, tailIdx, semantic = false) {
  const done = [];
  let arr = lines.slice(0, tailIdx);

  // ---- L0-a 空白行里带空格/制表符 → 真空行 ----
  for (let i = 0; i < arr.length; i++) {
    if (arr[i].length > 0 && arr[i].trim() === '') {
      done.push(`第 ${i + 1} 行 空行里有空格或制表符 → 改成真空行`);
      arr[i] = '';
    }
  }

  // ---- L0-b 缩进（子项 / 正文段 / 围栏标记）----
  // 每行归属于它前面最近的那条条目；没有条目就不知道 W，不修。
  {
    const ownerW = new Array(arr.length).fill(null);
    let curW = null;
    for (let i = 0; i < arr.length; i++) {
      const hit = ENTRY.exec(arr[i]);
      if (hit) {
        curW = hit[1].length + 2;
        ownerW[i] = curW;
        continue;
      }
      ownerW[i] = curW;
    }
    let inF = false;
    for (let i = 0; i < arr.length; i++) {
      const line = arr[i];
      if (FENCE.test(line)) {
        if (inF) {
          inF = false;
          continue;
        }
        inF = true;
        const w = ownerW[i];
        if (w === null) continue; // 没有归属条目 —— 让校验去报「围栏不在任何条目内」
        const want = w + 2;
        const got = line.length - line.trimStart().length;
        if (got !== want) {
          done.push(`第 ${i + 1} 行 代码围栏缩进 ${got} → ${want} 空格`);
          arr[i] = ' '.repeat(want) + line.trimStart();
        }
        continue;
      }
      if (inF) continue; // 围栏内部：那是代码内容，一个字都不能动
      const w = ownerW[i];
      if (w === null) continue;
      const bm = BODY_PREFIX.exec(line);
      if (bm) {
        if (bm[1].length !== w) {
          done.push(`第 ${i + 1} 行 正文段缩进 ${bm[1].length} → ${w} 空格`);
          arr[i] = ' '.repeat(w) + '正文：' + bm[3];
        }
        continue;
      }
      const im = ITEM_PREFIX.exec(line);
      if (im && im[1].length !== w) {
        done.push(`第 ${i + 1} 行 子项缩进 ${im[1].length} → ${w} 空格`);
        arr[i] = ' '.repeat(w) + '- ' + im[2];
      }
    }
  }

  // ---- L2-a 文件开头的空行 ----
  {
    let head = 0;
    while (head < arr.length && arr[head] === '') head++;
    if (head > 0) {
      done.push(`删掉文件开头的 ${head} 个空行`);
      arr = arr.slice(head);
    }
  }
  // ---- L2-b 文件末尾的空行 ----
  {
    let tail = arr.length;
    while (tail > 0 && arr[tail - 1] === '') tail--;
    if (tail < arr.length) {
      done.push(`删掉文件末尾的 ${arr.length - tail} 个空行`);
      arr = arr.slice(0, tail);
    }
  }
  // ---- L2-c 连续空行只留一个 ----
  {
    const kept = [];
    let dropped = 0;
    for (const line of arr) {
      if (line === '' && kept.length > 0 && kept[kept.length - 1] === '') {
        dropped++;
        continue;
      }
      kept.push(line);
    }
    if (dropped > 0) {
      done.push(`删掉 ${dropped} 个多余的空行（连续空行只留一个）`);
      arr = kept;
    }
  }

  // ---- L1 该有空行的地方补一个 ----
  // 放在最后：前面的删行会让「谁挨着谁」发生变化，必须基于最终形态判断。
  {
    const kinds = lightKinds(arr);
    const out = [];
    let added = 0;
    for (let i = 0; i < arr.length; i++) {
      out.push(arr[i]);
      if (i + 1 >= arr.length) continue;
      const a = kinds[i];
      const b = kinds[i + 1];
      if (a === 'blank' || b === 'blank' || a === 'unclassified' || b === 'unclassified') continue;
      if (!BLANK_OK.has(`${a}→${b}`)) continue;
      out.push('');
      added++;
    }
    if (added > 0) {
      done.push(`补上 ${added} 个缺失的空行`);
      arr = out;
    }
  }

  // ---- 语义类修复（仅 --fix-semantic，默认关）----
  if (semantic) {
    // S1 写入时刻补零：9:5:3 / 09:05 等能解析成合法 H/M/S 的，补成 HH:MM:SS
    for (let i = 0; i < arr.length; i++) {
      if (!/^\d+\.\s/.test(arr[i])) continue; // 条目行（含尚未拆分的「标题 —— 正文」形态）
      const m = /\[time=([^\]]*)\]/.exec(arr[i]);
      if (!m) continue;
      const t = m[1].trim();
      if (TIME_SHAPE.test(t)) continue;
      const pm = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(t);
      if (!pm) continue;
      const h = Number(pm[1]), mi = Number(pm[2]), se = pm[3] === undefined ? 0 : Number(pm[3]);
      if (h > 23 || mi > 59 || se > 59) continue; // 越界补零修不了，留给校验报错
      const fix = String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0') + ':' + String(se).padStart(2, '0');
      if (fix !== t) {
        done.push(`第 ${i + 1} 行 写入时刻「${t}」→「${fix}」（补零）`);
        arr[i] = arr[i].replace(/\[time=[^\]]*\]/, `[time=${fix}]`);
      }
    }
    // S2 正文黏在标题行（旧式 `**标题** —— 正文`，且已带 time/tier）：拆成标题行 + 正文段
    for (let i = 0; i < arr.length; i++) {
      const line = arr[i];
      const sm = /^(\d+\.)(\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*.+?\*\*)\s*——\s*(.+)$/.exec(line);
      if (!sm) continue;
      if (!/\[time=[^\]]*\]/.test(line) || !/\[tier=[^\]]*\]/.test(line)) continue; // 缺字段的旧式不拆
      // 若该条目后面已经有一个「正文：」段，则 —— 里的内容归哪边不唯一，不拆，留给校验报错
      let nb2 = i + 1;
      while (nb2 < arr.length && arr[nb2].trim() === '') nb2++;
      if (nb2 < arr.length && BODY_PREFIX.test(arr[nb2])) continue;
      const w = sm[1].length + 1; // sm[1] 是 "N."，W = 数字位数 + 2 = (len-1)+2
      done.push(`第 ${i + 1} 行 正文黏在标题行 → 拆出正文段`);
      arr[i] = sm[1] + sm[2];
      arr.splice(i + 1, 0, '', ' '.repeat(w) + '正文：' + sm[3]);
    }
  }

  return { lines: arr, fixes: done };
}

// 文件名必须是 YYYY-MM-DD.md。不合规范的**不静默跳过** —— 整份日志会被吞掉，
// 一条都不会进索引，而且什么信号都没有。判据只看「像不像日期」：完全不相关的
// 说明文件（README.md 之类）放过，日期形状的（2026-10-22-补充.md、20261022.md）报。
//
// v2 布局双读：既认扁平 `<日志>\YYYY-MM-DD.md`，也认按月 `<日志>\YYYY-MM\YYYY-MM-DD.md`。
// 子目录只认 `YYYY-MM` 形状（月份目录）；`.`/`_` 开头的（.git、_生成器 等系统目录）整体跳过。
// `files` 每项 `{ rel, name }`：`rel` 是相对 LOG_DIR 的路径（用于消息与索引锚点），`name` 是纯文件名。
const DATE_NAME = /^\d{4}-\d{2}-\d{2}\.md$/;
const DATE_LIKE = /^\d{4}[-_]?\d{2}[-_]?\d{2}/;
const files = [];
function collectFromDir(dir, relPrefix) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    warnings.push(`${relPrefix || '日志'}: 目录读不出来 —— ${err.code || err.name}`);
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
      if (name.startsWith('.') || name.startsWith('_')) continue; // .git / _生成器 / 系统目录
      if (/^\d{4}-\d{2}$/.test(name)) {
        collectFromDir(full, `${relPrefix}${name}\\`);
        continue;
      }
      if (DATE_NAME.test(name)) {
        files.push({ rel: relPrefix + name, name }); // 同名目录：留给后面读文件时报「这是个目录」
        continue;
      }
      continue; // 其它非月份子目录不递归（避免把无关目录当日志）
    }
    if (!/\.md$/i.test(name)) continue;
    if (DATE_NAME.test(name)) {
      files.push({ rel: relPrefix + name, name });
      continue;
    }
    if (DATE_LIKE.test(name)) {
      errors.push(`${relPrefix}${name}: 文件名不合规范，整份日志不会进索引（应为 YYYY-MM-DD.md）`);
    }
  }
}
collectFromDir(LOG_DIR, '');
files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

// 项目键词表 = 历史日志里出现过的 project 值的去重汇总（供 AI 归队参考、供检索分组）。
// 它不再是准入白名单：条目里的 `[project=KEY]` 只校验语法，合法即放行；词表里没有的键
// 只提示一句「新键，待后台归并」，不拦。文件可以不存在（项目键功能未启用时）。
// 词表本身不是日志：它的文件名不带日期，下面的日志文件筛查不会把它收进来。
let vocabKeys = new Set();
let vocabPresent = false;
{
  const vocabPath = join(LOG_DIR, '_项目词表.md');
  if (existsSync(vocabPath)) {
    vocabPresent = true;
    try {
      vocabKeys = parseVocab(readFileSync(vocabPath, 'utf8')).normalized;
    } catch (err) {
      warnings.push(`_项目词表.md 读不出来（本次不做「新键」提示）：${err.code || err.name}`);
    }
  }
}

// 项目键的语法校验：只认「层级路径」形状——用 / 分段，每段非空，字符限于字母/数字/
// 下划线/连字符/中文（中文键也放行），不含空白与方括号。语法不合法才 FAIL；语法合法的
// 陌生键交给后台归并。这是「任意合法父/子键都能写」的落点。
const PROJECT_KEY_MAX = 80;
const PROJECT_SEG_MAX = 40;
const PROJECT_SEG_RE = /^[\p{L}\p{N}_-]+$/u;
function projectKeySyntaxError(key) {
  if (key.length > PROJECT_KEY_MAX) return `太长（>${PROJECT_KEY_MAX} 字符）`;
  for (const s of key.split('/')) {
    if (s === '') return '有空段（不能以 / 开头或结尾，也不能出现 //）';
    if (!PROJECT_SEG_RE.test(s)) return `段「${s}」含不允许的字符（只能字母/数字/下划线/连字符/中文）`;
    if (s.length > PROJECT_SEG_MAX) return `段「${s}」太长（>${PROJECT_SEG_MAX} 字符）`;
  }
  return '';
}
const newProjectKeys = new Set();

if (files.length === 0) {
  console.error(`日志目录里没有 YYYY-MM-DD.md：${LOG_DIR}`);
  // 先把已经攒下的 FAIL 打出来再退出。否则「目录里只有一个 2026-10-22-补充.md」
  // 这种情况只会说「没有 YYYY-MM-DD.md」，真正的原因（文件名不合规范）被吞掉，
  // 人会以为日志丢了。
  if (errors.length) {
    console.error(`\nFAIL ${errors.length}`);
    for (const e of errors) console.error(`  ${e}`);
  }
  process.exit(1);
}

// 位置提示：B 情形下，若祖先目录里也有 日志\，很可能脚本被复制到了子目录。
// 只是提示，不阻断 —— 子目录确实可以是独立工作区。
if (baseCase === 'B') {
  let probe = dirname(WORK_ROOT);
  for (let depth = 0; depth < 6 && probe !== dirname(probe); depth++, probe = dirname(probe)) {
    if (hasMdFile(join(probe, '日志'))) {
      warnings.push(`${WORK_ROOT}: 祖先目录 ${probe} 下也有 日志\\，确认脚本没放错位置`);
      break;
    }
  }
}

// 头部路径引用先跑一遍：把 [ref]/[supersedes] 里的「路径+第N条」换成目标已存 id，
// 并按标题补 supersedes。id 永不重算；悬空头部关系在整库解析完后统一清理。
// 它属于语义自动修，必须受门控：--no-fix / --explain 只看不写。
if (FIX_SEMANTIC) normalizeAnchors(files);

for (const fobj of files) {
  const file = fobj.rel;
  const dateFromName = basename(fobj.name, '.md');
  const fullPath = join(LOG_DIR, file);
  const firstEntryIdx = entries.length;

  // 文件名校验：形状对 `\d{4}-\d{2}-\d{2}` 之外，还要真的是个日期。
  // 2026-13-45.md 这种「形状合法但日期不存在」的，静默收进索引毫无意义。
  const parsed = new Date(`${dateFromName}T00:00:00`);
  const roundTrip = `${String(parsed.getFullYear()).padStart(4, '0')}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
  if (Number.isNaN(parsed.getTime()) || roundTrip !== dateFromName) {
    errors.push(`${file}: 文件名里的日期不存在（${dateFromName}），不会被收录`);
    continue;
  }

  let raw;
  try {
    raw = readFileSync(fullPath, 'utf8');
  } catch (err) {
    // 目录同名、权限不足、被占用…… 默认行为是把整个栈喷出来、索引不生成。
    // 对使用者来说「哪一行错了」比栈有用，所以转成一条 FAIL 并继续处理其它文件。
    const hint =
      err.code === 'EISDIR'
        ? '这是个目录，不是文件'
        : err.code === 'EPERM' || err.code === 'EACCES'
          ? '没有读写权限（只读或被占用）'
          : `${err.code || err.name}: ${err.message}`;
    errors.push(`${file}: 读不出来 —— ${hint}`);
    continue;
  }

  // UTF-8 BOM：PowerShell 5 的 Out-File、某些编辑器会加。
  // 不剥的话第一行永远不是 `# YYYY-MM-DD`，报 FAIL 而条目其实解析得好好的 ——
  // 自相矛盾的信号。剥掉再继续，并且写回时一并清掉。
  const hadBom = raw.startsWith('\uFEFF');
  const text = hadBom ? raw.slice(1) : raw;

  // 编码自检：非法/非 UTF-8 字节被 readFileSync 解成 U+FFFD。
  // 不报的话整份日志会以乱码进索引，而退出码是 0。
  if (text.includes('\uFFFD')) {
    warnings.push(`${file}: 含无法解码的字节（疑似非 UTF-8），索引里会是乱码`);
  }

  // 行尾统一成 CRLF。写文件的工具默认输出 LF，光靠约定守不住，
  // 这里每次运行顺手修正 —— 它跑的时候日志文件一定已经写完了。
  // 只动行尾，不动任何字；修不出问题再报。
  //
  // 第一句必须是 `/\r+\n/` 而不是 `/\r\n/`：遇已损坏的 `\r\r\n` 时，
  // `/\r\n/g` 只吃后一个 CR 得到 `\r\n`，第二句又把 `\n` 变回 `\r\n`，净效果为零
  // —— 跑完字节一个不变，且什么信号都没有（PowerShell 的 Set-Content/Out-File
  // 对已含 CRLF 的字符串会按 \n 分行再以 \r\n 连接，孤立 CR 就是这么来的）。
  // `\r+` 把任意多个连续 CR 先收敛成一个，再统一转 CRLF，修复与幂等同时成立。
  const crlf = text.replace(/\r+\n/g, '\n').replace(/\n/g, '\r\n');

  const lines = crlf.split('\n');
  // split('\n') 之后每行末尾可能带 \r（CRLF 文件），统一剥掉再匹配
  for (let i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/\r$/, '');
  // 文件末尾的那个空元素是「最后一个换行符之后」，不是一行内容
  let tailIdx = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;

  // ---- 尝试性修复（只在默认模式下跑）----
  // 修完必须重新落到 lines/tailIdx 上：修复会增删行，后面的校验必须看修完的形态。
  // 强调「重新」不是多余的 —— 如果拿修之前的 kinds 继续校验，缩进修好了却按旧的报错。
  let repaired = null;
  if (DO_FIX && lines.length > 0) {
    const r = repairLog(lines, tailIdx, FIX_SEMANTIC);
    if (r.fixes.length > 0) {
      repaired = r.lines;
      tailIdx = r.lines.length;
      for (const f of r.fixes) fixes.push(`${file}: ${f}`);
    }
  }
  const body = repaired ?? lines.slice(0, tailIdx);

  // 落盘：把修复结果 + CRLF 收敛 + 剥 BOM 一次性写回。
  // --no-fix / --explain 一律不写 —— 「只读」必须是真的只读，
  // 否则 2026-10-25 那条「`--explain` 会改日志文件」的坑会换个入口再犯一次。
  const outText = body.length ? `${body.join('\r\n')}\r\n` : '';
  if (DO_FIX && (outText !== raw || hadBom)) {
    try {
      writeFileSync(fullPath, outText, 'utf8');
      if (outText !== raw && crlf !== text) fixedEol.push(file);
      if (hadBom) strippedBom.push(file);
    } catch (err) {
      // 写不进去不要紧：内存里已经是修好的内容，继续拿它解析，
      // 索引不会缺条目。只是修复落不了盘，报出来让人知道。
      const hint =
        err.code === 'EPERM' || err.code === 'EACCES' ? '文件只读或被占用' : `${err.code || err.name}: ${err.message}`;
      errors.push(`${file}: 修复结果写不回去 —— ${hint}（索引按内存内容生成，不受影响）`);
    }
  }

  const lines2 = body;

  // ---- v3 条目识别（2026-12 结构层改造）----
  // v3：条目行带 [fmt=v3]，其后到下一个条目之间的正文是**自由 Markdown**
  // （不再要求「正文：」前缀、不再逐行认 body/item/fence/blank 种类与缩进）。
  // 用显式 [fmt=v3] 标记（而非「没有正文段」）是为了把 v3 与「v2 漏写正文段」区分开：
  // 后者没有标记，仍按 v2 校验并 FAIL。v2 存量文件全无 fmt，v3 数组全 false，零影响。
  const v3 = new Array(tailIdx).fill(false);
  const v3title = new Array(tailIdx).fill(false);
  {
    let inF = false;
    const entryStarts = [];
    for (let i = 0; i < tailIdx; i++) {
      const l = lines2[i];
      if (FENCE.test(l)) { inF = !inF; continue; }
      if (inF) continue;
      if (ENTRY.test(l) || (V3_ENTRY.test(l) && /\[fmt=v3\]/.test(l))) entryStarts.push(i);
    }
    for (let s = 0; s < entryStarts.length; s++) {
      const from = entryStarts[s];
      const to = s + 1 < entryStarts.length ? entryStarts[s + 1] : tailIdx;
      const fm = FMT_FIELD.exec(lines2[from]);
      if (fm && fm[1] === 'v3' && V3_ENTRY.test(lines2[from])) {
        let ts = from + 1;
        while (ts < to && lines2[ts].trim() === "") ts += 1;
        v3title[ts] = true; // 标题行（**标题**，可与上方隔一空行），单独标记，不计入正文
        for (let j = from + 1; j < to; j++) v3[j] = true;
      }
    }
  }

  // 校验第一个非空行是日期标题、且与文件名一致（自证）
  const firstContent = lines2.findIndex((l, i) => i < tailIdx && l.trim() !== '');
  if (firstContent === -1) {
    errors.push(`${file}: 空文件`);
    continue;
  }
  const m = DATE_TITLE.exec(lines2[firstContent]);
  if (!m) {
    errors.push(`${file}:${firstContent + 1} 第一行不是 "# YYYY-MM-DD" 日期标题`);
  } else if (m[1] !== dateFromName) {
    errors.push(`${file}:${firstContent + 1} 日期标题 ${m[1]} 与文件名 ${dateFromName} 不一致`);
  }

  // 单日规模不做检查。曾经有条 20,000 字符的 WARN，2026-10-22 取消：
  // 长度不是质量的判据（一天一个文件本身已经限制了最大规模），且历史文件
  // 一旦超线就会永久报警、修不掉，只会训练出对 WARN 的麻木。检索靠向量，
  // 不靠人肉控制单文件长度。

  // ---- 逐行分类 ----
  // 每个元素：{ kind, i, ... }。kindCount 顺便累计，供报告输出。
  const kinds = new Array(tailIdx).fill('unclassified');
  let lastNum = 0;
  let prevTime = null; // 同日单调的锚点：上一条合法的写入时刻
  let lastEntryLine = -1;
  let inFence = false;
  let fenceStart = -1;
  let curEntry = null; // { num, line, w, bodyCount, bodyLine, sawItem }

  for (let i = 0; i < tailIdx; i++) {
    const line = lines2[i];

    // v3 标题行（条目行下一行的 **标题**）：单独标记，既不算正文也不校验缩进。
    if (v3title[i]) {
      kinds[i] = 'title';
      continue;
    }

    // v3 自由正文块：块内非条目行一律当正文，不做种类/缩进/空行校验（结构层改造）。
    if (v3[i]) {
      if (line.length === 0) kinds[i] = 'blank';
      else { kinds[i] = 'body'; if (curEntry) curEntry.bodyCount = 1; }
      continue;
    }

    // 代码围栏：``` 或 ~~~ 之间的一切都是「给别人看的示例」，不是条目。
    // 不屏蔽的话，日志里贴一段格式示例（非常常见）就会被当成真条目收进索引 ——
    // 假阳性；围栏内缩进加粗的示例还会误报 FAIL。
    // 注意：围栏判定必须在空行判定之前 —— 否则「先丢空行、后判围栏」会把代码块里的空行吃掉。
    if (FENCE.test(line)) {
      kinds[i] = 'fence';
      if (inFence) {
        inFence = false;
        fenceStart = -1;
      } else {
        inFence = true;
        fenceStart = i + 1;
        // 围栏标记行必须在 item 内，且缩进 = W+2
        if (curEntry) {
          const want = curEntry.w + 2;
          const got = line.length - line.trimStart().length;
          if (got !== want) {
            errors.push(
              `${file}:${i + 1} 代码围栏缩进 ${got} 空格，应为 ${want} 空格（= 编号位数 + 4，要能嵌在子项里）`,
            );
          }
        } else {
          errors.push(`${file}:${i + 1} 代码围栏不在任何条目内（围栏只能嵌在子项里）`);
        }
      }
      continue;
    }
    if (inFence) {
      kinds[i] = 'fenceInner';
      continue;
    }

    // 空行：整行长度必须为 0。只含空格/制表符的「看起来是空行」单独报 ——
    // 它会渲染成正常空行，但逐字节比对时是脏数据，且会让人以为空行规则已满足。
    if (line.length === 0) {
      kinds[i] = 'blank';
      continue;
    }
    if (line.trim() === '') {
      kinds[i] = 'unclassified';
      errors.push(`${file}:${i + 1} 空白行里带了空格或制表符（空行必须是长度 0 的真空行）`);
      continue;
    }

    // 日期标题：每个文件只能有一个，且必须是第一条内容。
    // 原来这里任何位置都无条件接受，于是文件中间插一个 `# 2026-10-23` 既不报错，
    // 索引里那些条目还全被记在前一天的日期下（entries.push 只按文件名取 date）——
    // 日期标题成了一个纯装饰物：写错了没人知道，写对了也没有任何作用。
    if (DATE_TITLE.test(line)) {
      if (i !== firstContent) {
        kinds[i] = 'unclassified';
        errors.push(
          `${file}:${i + 1} 文件中间出现第二个日期标题（每个文件只能有一个，就是第 ${firstContent + 1} 行）`,
        );
        continue;
      }
      kinds[i] = 'date';
      continue;
    }

    let hit = ENTRY.exec(line);
    if (!hit) {
      const vh = V3_ENTRY.exec(line);
      if (vh && /\[fmt=v3\]/.test(line)) {
        let ts = i + 1;
        while (ts < tailIdx && lines2[ts].trim() === "") ts += 1;
        const tl = /^\s*\*\*(.+?)\*\*\s*$/.exec(lines2[ts] ?? '');
        hit = ENTRY.exec(line + ' **' + (tl ? tl[1].trim() : '') + '**');
      }
    }
    if (hit) {
      const num = Number(hit[1]);
      const w = hit[1].length + 2;
      // 写入时刻：必填、形状固定、同日不许倒退。这三条是机器能判的部分；
      // 判不了的（这个时间是不是真的）不在生成器的职责里 —— 它只保证
      // 「有、长得对、顺序自洽」，真假靠写的人当场取值。
      const tm = TIME_FIELD.exec(hit[0]);
      const time = tm ? tm[1] : '';
      if (!tm) {
        errors.push(
          `${file}:${i + 1} 第 ${num} 条缺写入时刻（条目行要带 \`[time=HH:MM:SS]\`，如 \`1. [time=09:05:00] **标题**\`；写之前先取一次当前时间）`,
        );
      } else if (!TIME_SHAPE.test(time)) {
        errors.push(
          `${file}:${i + 1} 第 ${num} 条的写入时刻「${time}」不合法（应为 24 小时制的两位 \`HH:MM:SS\`，如 \`09:05:00\`）`,
        );
      } else {
        if (prevTime !== null && time < prevTime && secOf(prevTime) - secOf(time) <= 12 * 3600) {
          // 往回走一点点 = 事后编的（或换过时区）。往回走超过 12 小时只可能是跨了零点：
          // 一份 10-20 的日志写到次日 00:07 是常事（2026-10-20 第 16 条就是这样），不是错。
          errors.push(
            `${file}:${i + 1} 第 ${num} 条的写入时刻 ${time} 早于上一条的 ${prevTime}（同一天的条目按写入顺序往后；只有跨零点才会往回走，往回走不到 12 小时说明这个时间不对）`,
          );
        }
        prevTime = time;
      }
      // 详略档位：必填、只认大写 A/B/C。这一层只管「有没有、长得对不对」，
      // 「声明和实测对不对得上」要等 chars 算出来（见下面一致性校验那一段）——
      // 分开报是因为改法不同：形状错是改字母，声明错是删字或换档。
      const tr = TIER_FIELD.exec(hit[0]);
      const tier = tr ? tr[1] : '';
      if (!tr) {
        errors.push(
          `${file}:${i + 1} 第 ${num} 条缺详略档位（条目行要带 \`[tier=A]\`／\`[tier=B]\`／\`[tier=C]\`，紧跟 \`[time=]\` 之后，如 \`1. [time=09:05:00][tier=B] **标题**\`）`,
        );
      } else if (!TIER_SHAPE.test(tier)) {
        errors.push(
          `${file}:${i + 1} 第 ${num} 条的详略档位「${tier}」不合法（只认大写 \`A\` / \`B\` / \`C\` 三个字母）`,
        );
      }

      // 项目键（可选）：空/缺省 = 未归类，放行。键是「持续项目的层级名」（如 dsh、dsh/annals），
      // 词表 = 历史 project 值的自动去重汇总，不作准入白名单。这里只校验**键的语法**：
      // 语法合法即放行；词表里没有的陌生键只记一次「新键」提示，等后台归并，不 FAIL。
      const pm = PROJECT_FIELD.exec(hit[0]);
      const project = pm ? pm[1].trim() : '';
      if (project !== '') {
        const bad = projectKeySyntaxError(project);
        if (bad) {
          errors.push(`${file}:${i + 1} 第 ${num} 条的项目键「${project}」不合法：${bad}`);
        } else if (vocabPresent && !vocabKeys.has(normVocabKey(project)) && !newProjectKeys.has(project)) {
          newProjectKeys.add(project);
          warnings.push(`项目键「${project}」不在当前词表（按新键放行，待后台归并；词表见 _项目词表.md）`);
        }
      }

      // 稳定 id（可选）：形状不合法只 WARN（迁移补的；旧条目不强制）。
      const idm = ID_FIELD.exec(hit[0]);
      const id = idm ? idm[1] : '';
      if (idm && !ID_SHAPE.test(id)) {
        warnings.push(`${file}:${i + 1} 第 ${num} 条的 [id=${id}] 形状不合法（应为 6-16 位小写十六进制）`);
      }
      // 方括号字段注册表：未知键不再静默当「预留」，报一次 WARN（多半是拼错）。
      for (const u of unknownFieldKeys(hit[0])) {
        warnings.push(`${file}:${i + 1} 第 ${num} 条出现未知方括号字段 [${u}=…]（已知 time/tier/project/session/id/fmt/ref/supersedes/type）；拼错的会被当预留静默吞掉，请改对或删掉`);
      }

      // 标题只有空白：`(.+?)` 允许纯空格，`trim()` 之后就成空串，索引里会多出一条
      // 「- 10-22   · 日志\2026-10-22.md:3」—— 一条没有标题的条目。
      // 真空 `****` 反而进不来（被 `\s*$` 挡下、落到「条目未加粗」那条），所以只查这一种。
      // 注意这里不能 `continue` 掉整个条目，也不能把 kinds 标成 unclassified：
      // 它结构上仍然是个条目行（正文字项都挂在它下面），标错了会让空行校验取不到
      // 前一个 kind，连带报一串「空行位置不对」，从一个错变三个错。
      const title = hit[2].trim();
      if (title === '') {
        errors.push(
          `${file}:${i + 1} 第 ${num} 条标题是空的（\`**\` 之间必须写内容，否则索引里是一条没有标题的条目）`,
        );
        kinds[i] = 'entry';
        curEntry = { num, line: i, w, bodyCount: 0, bodyLine: -1, sawItem: false };
        lastEntryLine = i;
        continue;
      }
      kinds[i] = 'entry';
      curEntry = { num, line: i, w, bodyCount: 0, bodyLine: -1, sawItem: false };

      // 条号只增不减、允许删除留下的空洞（空洞永不复用），所以只报重复与倒序。
      if (num === lastNum) {
        warnings.push(`${file}:${i + 1} 编号 ${num} 重复（上一条也是 ${num}）`);
      } else if (num < lastNum) {
        warnings.push(`${file}:${i + 1} 编号 ${num} 比上一条 ${lastNum} 小（这里应是 ${lastNum + 1}）`);
      }
      lastNum = Math.max(lastNum, num);
      lastEntryLine = i;
      const cf = collectFields(hit[0]);
      const fmtv = V3_ENTRY.test(line) && /\[fmt=v3\]/.test(line) ? 'v3' : '';
      for (const t of cf.type || []) {
        if (!ENTRY_TYPES.includes(t)) {
          errors.push(`${file}:${i + 1} 第 ${num} 条的类型（type）「${t}」不合法（只认 发现 / 决策 / 避坑 / 交付；可多选，每个值写一个 [type=…]）`);
        }
      }
      entries.push({ date: dateFromName, file, line: i + 1, num, title, time, tier, project, id, fmt: fmtv, ref: cf.ref || [], supersedes: cf.supersedes || [], type: cf.type || [] });
      continue;
    }

    // 正文段：缩进必须恰好 W，内容必须非空，每条最多一个，且必须在任何 item 之前。
    const bm = BODY_PREFIX.exec(line);
    if (bm) {
      const indent = bm[1].length;
      if (!curEntry) {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 「正文：」出现在任何条目之前`);
        continue;
      }
      if (indent !== curEntry.w) {
        kinds[i] = 'unclassified';
        errors.push(
          `${file}:${i + 1} 正文段缩进 ${indent} 空格，应为 ${curEntry.w} 空格（第 ${curEntry.num} 条是 ${String(curEntry.num).length} 位编号）`,
        );
        continue;
      }
      if (bm[3].trim() === '') {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 正文段是空的（第 ${curEntry.num} 条）：\`正文：\` 后面必须写内容`);
        continue;
      }
      if (curEntry.bodyCount > 0) {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 第 ${curEntry.num} 条有第二个正文段（每条只能有一个）`);
        continue;
      }
      if (curEntry.sawItem) {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 第 ${curEntry.num} 条的正文段出现在子项之后（应紧跟条目行）`);
        continue;
      }
      kinds[i] = 'body';
      curEntry.bodyCount++;
      curEntry.bodyLine = i;
      continue;
    }

    // 子项：缩进必须恰好 W。
    const im = ITEM_PREFIX.exec(line);
    if (im) {
      const indent = im[1].length;
      if (!curEntry) {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 子项出现在任何条目之前`);
        continue;
      }
      if (indent !== curEntry.w) {
        kinds[i] = 'unclassified';
        errors.push(
          `${file}:${i + 1} 子项缩进 ${indent} 空格，应为 ${curEntry.w} 空格（第 ${curEntry.num} 条是 ${String(curEntry.num).length} 位编号；缩进不对会让 Markdown 从此处断开列表）`,
        );
        continue;
      }
      if (im[2].trim() === '') {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 子项是空的（第 ${curEntry.num} 条）：\`- \` 后面必须写内容`);
        continue;
      }
      if (curEntry.bodyCount === 0) {
        kinds[i] = 'unclassified';
        errors.push(`${file}:${i + 1} 第 ${curEntry.num} 条先出现子项、后补正文（正文段必须紧跟条目行）`);
        continue;
      }
      kinds[i] = 'item';
      curEntry.sawItem = true;
      continue;
    }

    // 「概览」行是已取消的机制。它不会被索引收录，也不会被任何
    // 检查拦住 —— 写了就等于白写，还占篇幅。
    // 用户可能加粗（`**概览**：`），所以中间允许星号。
    if (/^\s*\**\s*概览\s*\**\s*[:：]/.test(line)) {
      warnings.push(`${file}:${i + 1} 出现了「概览」行（该机制已取消，扫标题就够了）`);
    }

    // ---- 以下是「知道你想写条目，但写法不对」的各种形态，各给一句人话 ----

    // 行首无缩进的 `N. `：细分四种，别混成一句「条目未加粗」。
    // 这一段必须排在 LOOSE_ENTRY 之前 —— LOOSE_ENTRY 的 `\s*` 会连正确的
    // `6. **标题** 多余内容` 一起吞掉，于是报出「写法不规范」这种误导的话。
    if (/^\d+\.\s/.test(line)) {
      // ① 正文还黏在标题行上 —— 2026-10-25 改造前的写法
      if (/^\d+\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*.+\*\*\s*——/.test(line)) {
        errors.push(
          `${file}:${i + 1} 正文还写在标题行上（\` —— \` 之后的部分）。正文段要另起一行，缩进 ${String(line.match(/^\d+/)[0].length + 2)} 空格写 \`正文：…\``,
        );
        continue;
      }
      // ② 方括号字段不合法（缺 `=` 或 key 不是小写）
      if (/^\d+\.\s+\[/.test(line) && /^\d+\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*/.test(line) === false) {
        errors.push(
          `${file}:${i + 1} 条目行的方括号字段不合法（应为 \`[小写key=值]\`，可多个，如 \`[time=14:32:05]\`）：${line.trim().slice(0, 60)}`,
        );
        continue;
      }
      // ③ 加了粗但尾部还有别的内容（标题已闭合，后面又写了字）
      if (/^\d+\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*.+\*\*/.test(line)) {
        errors.push(
          `${file}:${i + 1} 条目行标题后面还有内容（条目行只能是 \`N. [字段…] **标题**\`，多余的话挪到正文段或子项）：${line.trim().slice(0, 60)}`,
        );
        continue;
      }
      // ④ 真的没加粗
      errors.push(`${file}:${i + 1} 条目未加粗，索引会漏掉：${line.slice(0, 60)}`);
      continue;
    }

    // 像条目但写法不规范：全角数字、全角句点、顿号、以及 `1.**`（缺空格）。
    // ENTRY 一个都匹配不上，于是**完全静默**（exit 0、索引 0 条、零提示）。
    // 这是最坏形态，必须指名道姓地报出来。
    // 注意正则里的 `\s*` 只在「点号后直接接 `**`」时才危险 —— 上面那段已经把所有
    // 「点号 + 空格」的情形接走了，能走到这里的 `\s*` 只可能是 `1.  **`（两个空格）。
    if (/^[０-９\d]+[.．、]\*{0,2}/.test(line) && LOOSE_ENTRY.test(line)) {
      errors.push(
        `${file}:${i + 1} 条目写法不规范（编号用半角数字 + 半角小数点 + 空格），索引会漏掉：${line.trim().slice(0, 60)}`,
      );
      continue;
    }
    // 缩进的 `N. **标题**` —— 比不加粗更隐蔽：ENTRY 匹配行首，缩进行不命中，
    // 于是整条**静默消失**（不进索引、不报 WARN、不报 FAIL）。模型很容易为了
    // 表示从属关系顺手把子项加粗，结果以为记下了、索引里根本没有。必须 FAIL。
    if (/^\s+\d+\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*/.test(line)) {
      errors.push(
        `${file}:${i + 1} 缩进的条目加了粗（缩进子项不要加粗，用 "-"，否则这条会静默消失）：${line.trim().slice(0, 60)}`,
      );
      continue;
    }

    // 走到这里说明归不进 6 类里的任何一类 —— 这就是「未归类行」FAIL。
    // 它是本设计的核心保证：只要生成器 exit 0，日志里每一行就都有明确定义。
    // 报错前先把「这一行大概想干什么」给出来，否则人只知道错了、不知道往哪改。
    const shown = line.trim().slice(0, 70);
    let guess = '';
    if (/^\s*正文/.test(line)) guess = '　（想在正文段写，但「正文：」前有缩进以外的东西，或冒号用了半角）';
    else if (/^\s*[-*+]\s/.test(line)) guess = '　（像子项，但缩进不等于所属条目的编号位数 + 2）';
    else if (/^\s{2,}/.test(line)) guess = '　（有缩进但既不是正文段也不是子项）';
    errors.push(`${file}:${i + 1} 未归类行（既不是日期标题 / 空行 / 条目 / 正文段 / 子项 / 围栏）：${shown}${guess}`);
  }

  // 围栏没闭合：剩下的半个文件全被当成代码，条目一条都收不进来。
  // 报出来，否则就是「越写越少」的静默丢数据。
  if (inFence) {
    warnings.push(`${file}:${fenceStart} 代码围栏没有闭合，往后的条目全被跳过`);
  }

  // ---- 每条必须有恰好一个正文段 ----
  // 正文段把「这条讲了什么」从标题行解放出来。缺了它就是旧写法（正文黏在标题上），
  // 多了就是同一件事写了两遍。两种都要报 —— 缺了不报等于新规则形同虚设。
  let tierRewrote = false;
  const mine = entries.slice(firstEntryIdx);
  for (let k = 0; k < mine.length; k++) {
    const e = mine[k];
    const from = e.line - 1;
    const to = k + 1 < mine.length ? mine[k + 1].line - 1 : tailIdx;
    let bodyFound = -1;
    for (let j = from + 1; j < to; j++) {
      if (kinds[j] === 'body') {
        bodyFound = j;
        break;
      }
    }
    if (bodyFound === -1 && e.fmt !== 'v3') {
      errors.push(`${file}:${e.line} 第 ${e.num} 条「${e.title}」没有正文段（条目行下面要缩进写一行 \`正文：…\`）`);
    }
    // 每条的字数（口径见 TIER_A_MAX 处：只算正文段 + 子项 + 围栏内行，
    // 不算编号、方括号字段、标题、条目内空行 —— 骨架不该参与度量）。
    let n = 0;
    for (let j = from; j < to; j++) {
      const k = kinds[j];
      if (k === 'body' || k === 'item' || k === 'fence' || k === 'fenceInner') n += lines2[j].length + 1;
    }
    if (n > 0) n -= 1; // 最后一行没有行尾换行
    e.chars = n;

    // ---- 档位声明 vs 实测 ----
    // 档位是动笔前的声明（这条打算写多细），但声明必须与实测对得上，否则它就
    // 只是橡皮图章 —— 写多长都行，反正档位可以事后随手填。所以这里 FAIL。
    // 三条文案分开写，因为改法不同：声明低了是删字或升档，声明高了只是降档。
    if (e.tier && TIER_SHAPE.test(e.tier)) {
      const actual = tierOf(e.chars);
      if (actual !== e.tier) {
        if (FIX_SEMANTIC) {
          const oldTier = e.tier;
          e.tier = actual;
          const ln = e.line - 1;
          if (lines2[ln] && /\[tier=[ABC]\]/.test(lines2[ln])) lines2[ln] = lines2[ln].replace(/\[tier=[ABC]\]/, `[tier=${actual}]`);
          fixes.push(`${file}: 第 ${e.num} 条 [tier=${oldTier}]→[tier=${actual}]（实测 ${e.chars} 字符，已按实测改档）`);
          tierRewrote = true;
        } else if (e.tier === 'A') {
          errors.push(
            `${file}:${e.line} 第 ${e.num} 条声明 \`[tier=A]\`，实测 ${e.chars} 字符（正文与子项），已超 A 档上限 ${TIER_A_MAX}。删到 ${TIER_A_MAX} 以内，或把 \`[tier=A]\` 改成 \`[tier=B]\`（升档要理由，写进正文）`,
          );
        } else if (e.tier === 'B') {
          errors.push(
            `${file}:${e.line} 第 ${e.num} 条声明 \`[tier=B]\`，实测 ${e.chars} 字符（正文与子项），${e.chars <= TIER_A_MAX ? `没到 B 档下限（A 档上限 ${TIER_A_MAX}），应改 \`[tier=A]\`` : `已超 B 档上限 ${TIER_B_MAX}，应改 \`[tier=C]\``}（降档不用理由）`,
          );
        } else {
          errors.push(
            `${file}:${e.line} 第 ${e.num} 条声明 \`[tier=C]\`，实测 ${e.chars} 字符（正文与子项），没到 C 档下限（B 档上限 ${TIER_B_MAX}），应改 \`[tier=B]\`（降档不用理由）`,
          );
        }
      }
    }
  }

  // ---- 语义改档落盘（--fix-semantic）：tier 是解析后才算出来的，这里补一次写回 ----
  if (FIX_SEMANTIC && tierRewrote) {
    const outText3 = body.length ? body.join(String.fromCharCode(13, 10)) + String.fromCharCode(13, 10) : '';
    try {
      writeFileSync(fullPath, outText3, 'utf8');
    } catch {
      // 内存里已按实测改档，落盘失败不影响索引
    }
  }
  // ---- 空行位置校验（只允许那 5 个位置，每处恰好 1 个）----
  // 判定用「前一个非空且已归类的行」和「后一个非空且已归类的行」——
  // 未归类行的身份本来就未定，拿它去判空行位置只会连出一串假报。
  for (let i = 0; i < tailIdx; i++) {
    if (kinds[i] !== 'blank') continue;
    if (v3[i]) continue; // v3 自由正文块内的空行不参与 v2 空行位置校验
    if (v3[i]) continue; // v3 自由正文块内不校验空行位置
    if (i === 0) {
      errors.push(`${file}:1 文件开头的空行（首部不许有空行）`);
      continue;
    }
    if (i === tailIdx - 1) {
      errors.push(`${file}:${i + 1} 文件末尾的空行（尾部不许有空行）`);
      continue;
    }
    if (kinds[i - 1] === 'blank') {
      errors.push(`${file}:${i + 1} 连续空行（两个空行会渲染成段间大缝隙，只许一个）`);
      continue;
    }
    if (kinds[i + 1] === 'blank') continue; // 由上面那条报，这里不重复

    let prevKind = null;
    for (let j = i - 1; j >= 0; j--) {
      if (kinds[j] === 'blank' || kinds[j] === 'unclassified' || v3[j] || kinds[j] === 'title') continue;
      prevKind = kinds[j];
      break;
    }
    let nextKind = null;
    for (let j = i + 1; j < tailIdx; j++) {
      if (kinds[j] === 'blank' || kinds[j] === 'unclassified' || v3[j] || kinds[j] === 'title') continue;
      nextKind = kinds[j];
      break;
    }
    // 前后有一边未归类：未归类行自己已经报过 FAIL，这里不再叠加
    if (prevKind === null || nextKind === null) continue;
    const pair = `${prevKind}→${nextKind}`;
    if (!BLANK_OK.has(pair)) {
      errors.push(
        `${file}:${i + 1} 空行位置不对（${prevKind} → ${nextKind}）。空行只允许在这 5 处：日期标题后、条目行后、正文段后（接子项或下一条）、最后一个子项后`,
      );
    }
  }

  // ---- 反过来：该有空行的地方必须有 ----
  // 上面那圈只遍历 blank 行，于是「只允许」被读成了「只要出现就合法」——
  // 一条都不写反而全部通过。实测后果：条目行紧接正文段时 marked 把正文并进标题的
  // 同一个 text token（`text → space → list`，而不是 `text → space → text → space → list`），
  // 「正文段」这个结构当场失效，而生成器一声不响。
  // 判据与上面完全对称：相邻两行若是 BLANK_OK 里的组合，中间必须恰好一个空行。
  for (let i = 0; i + 1 < tailIdx; i++) {
    if (v3[i] || v3[i + 1] || v3title[i] || v3title[i + 1]) continue; // v3 块内不计
    if (v3[i] || v3[i + 1]) continue; // v3 自由正文块不强制空行
    if (kinds[i] === 'title' || kinds[i + 1] === 'title') continue; // 标题行不参与空行配对
    if (kinds[i] === 'blank' || kinds[i] === 'unclassified') continue;
    if (kinds[i + 1] === 'blank' || kinds[i + 1] === 'unclassified') continue;
    const pair = `${kinds[i]}→${kinds[i + 1]}`;
    if (!BLANK_OK.has(pair)) continue;
    errors.push(
      `${file}:${i + 2} 缺空行（${kinds[i]} → ${kinds[i + 1]} 之间必须有恰好一个空行，现在一个都没有）。该有的空行不是可有可无：少了它 Markdown 会把下一行并进上一块，结构当场失效`,
    );
  }

  // 行类型累计（跨文件）
  for (let i = 0; i < tailIdx; i++) kindCount[kinds[i]]++;

  if (EXPLAIN) {
    explainLines.push(`${file}`);
    for (let i = 0; i < tailIdx; i++) {
      let tag = '';
      if (kinds[i] === 'entry') {
        const e = entries.find((x) => x.file === file && x.line === i + 1);
        if (e) tag = `  #${e.num} ${e.title.slice(0, 40)}`;
      }
      explainLines.push(`  ${String(i + 1).padStart(5)}  ${kinds[i].padEnd(13)}${tag}`);
    }
  }
}

// 悬空头部关系：ref/supersedes 指向已删除/不存在的条目。
// 默认只清理**条目头字段**（全库解析完整且无任何错误时才动手）；正文一个字都不改，
// 也不做失效标记。--no-fix / --no-fix-semantic / --explain 只警告不写。
{
  const idSet = new Set(entries.map((e) => e.id).filter(Boolean));
  const byDateNum = new Map(entries.map((e) => [`${e.date}#${e.num}`, e]));
  const classifyRef = (key, v) => {
    if (isId(v)) return { kind: 'id', dangling: !idSet.has(v) };
    const ref = localEntryRef(v);
    if (ref) return { kind: 'path', dangling: !byDateNum.has(`${ref.date}#${ref.num}`) };
    return null; // 外部路径/文档路径/其它值不按本库条目标识判悬空
  };

  if (FIX_SEMANTIC && errors.length === 0) {
    const byFile = new Map();
    for (const e of entries) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    for (const [file, list] of byFile) {
      let raw;
      try {
        raw = readFileSync(join(LOG_DIR, file), 'utf8');
      } catch (err) {
        errors.push(`${file}: 清理头部悬空引用前读不出来 —— ${err.code || err.name}`);
        continue;
      }
      const rows = raw.replace(/\r+\n/g, '\n').split('\n').map((l) => l.replace(/\r$/, ''));
      const pending = [];
      for (const e of list) {
        const drop = new Map();
        const removed = [];
        const keepRef = [];
        const keepSup = [];
        for (const key of ['ref', 'supersedes']) {
          const keep = key === 'ref' ? keepRef : keepSup;
          const ds = new Set();
          for (const v of e[key] || []) {
            const r = classifyRef(key, v);
            if (r && r.dangling) {
              ds.add(v);
              removed.push(`[${key}=${v}]`);
            } else {
              keep.push(v);
            }
          }
          if (ds.size > 0) drop.set(key, ds);
        }
        if (removed.length === 0) continue;
        const idx = e.line - 1;
        if (idx < 0 || idx >= rows.length) {
          errors.push(`${file}:${e.line} 清理头部悬空引用找不到原行`);
          continue;
        }
        const before = rows[idx];
        for (const [key, ds] of drop) {
          const re = new RegExp(`\\[${key}=([^\\]]*)\\]`, 'g');
          rows[idx] = rows[idx].replace(re, (whole, val) => (ds.has(val) ? '' : whole));
        }
        if (rows[idx] === before) {
          errors.push(`${file}:${e.line} 清理头部悬空引用未能定位字段`);
          continue;
        }
        pending.push({ e, keepRef, keepSup, removed });
      }
      if (pending.length === 0) continue;
      try {
        writeFileSync(join(LOG_DIR, file), rows.join('\n').replace(/\n/g, '\r\n'), 'utf8');
      } catch (err) {
        errors.push(`${file}: 清理头部悬空引用写不回去 —— ${err.code || err.name}`);
        continue;
      }
      for (const p of pending) {
        p.e.ref = p.keepRef;
        p.e.supersedes = p.keepSup;
        fixes.push(`${file}:${p.e.line} 第 ${p.e.num} 条清理头部悬空引用 ${p.removed.join('、')}`);
      }
    }
  }

  const seenDangle = new Set();
  for (const e of entries) {
    for (const key of ['ref', 'supersedes']) {
      for (const v of e[key] || []) {
        const r = classifyRef(key, v);
        if (!r || !r.dangling) continue;
        const dk = `${e.file}:${e.line}:${key}:${v}`;
        if (seenDangle.has(dk)) continue;
        seenDangle.add(dk);
        if (r.kind === 'id') {
          warnings.push(`${e.file}:${e.line} 第 ${e.num} 条的 [${key}=${v}] 指向的 id 在本库不存在（悬空引用）`);
        } else {
          warnings.push(`${e.file}:${e.line} 第 ${e.num} 条的 [${key}=${v}] 指向的条目在本库不存在（悬空引用）`);
        }
      }
    }
  }

  const firstById = new Map();
  for (const e of entries) {
    if (!e.id) continue;
    if (firstById.has(e.id)) {
      const f = firstById.get(e.id);
      warnings.push(`${e.file}:${e.line} 第 ${e.num} 条的 [id=${e.id}] 在本库重复（首次出现于 ${f.file}:${f.line} 第 ${f.num} 条）`);
    } else {
      firstById.set(e.id, e);
    }
  }
}

// 条号水位：默认修复模式且本次全库无错误时，把每日 next 抬到至少 max(现有编号)+1。
// 只增不减；--no-fix / --explain 不写（--no-fix-semantic 仍做机械的号码登记）。
if (DO_FIX && errors.length === 0) {
  try {
    const seqPath = join(LOG_DIR, '.annals-seq.json');
    const raw = existsSync(seqPath) ? readFileSync(seqPath, 'utf8') : null;
    let parsed = { version: 1, days: {} };
    try {
      const obj = raw === null ? parsed : JSON.parse(raw);
      if (obj && typeof obj === 'object' && obj.days && typeof obj.days === 'object') {
        const days = {};
        for (const date of Object.keys(obj.days).sort()) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
          const next = Number(obj.days[date]?.next);
          if (Number.isInteger(next) && next >= 1) days[date] = { next };
        }
        parsed = { version: 1, days };
      }
    } catch { parsed = { version: 1, days: {} }; }
    for (const e of entries) {
      const cur = Number(parsed.days[e.date]?.next ?? 1);
      if (e.num + 1 > cur) parsed.days[e.date] = { next: e.num + 1 };
    }
    const out = JSON.stringify(parsed, null, 2) + String.fromCharCode(10);
    if (raw !== out) writeFileSync(seqPath, out, 'utf8');
  } catch (err) {
    errors.push(`.annals-seq.json: 读写条号水位失败 —— ${err.code || err.name}`);
  }
}

// 档位分布按**声明**统计（声明与实测不一致的已在上面的循环里 FAIL，所以两者恒等）。
// 只统计、不判定：2026-10-22 曾取消过一条 20,000 字符的长度 WARN，理由是
// 「历史文件一旦超线就永久报警、修不掉，只会训练出对 WARN 的麻木」。那条理由
// 对**事后测量**仍然成立 —— 所以这里输出的还是分布，不是报警。
// 区别在于：档位现在是**动笔前声明、写完校验**，超了可修（删字，或显式改字段升档），
// 不存在「历史永远报警、修不掉」的困境。
const tierCount = { A: 0, B: 0, C: 0 };
const tierChars = { A: 0, B: 0, C: 0 };
for (const e of entries) {
  const t = TIER_SHAPE.test(e.tier) ? e.tier : tierOf(e.chars);
  tierCount[t]++;
  tierChars[t] += e.chars;
}
// 最近一天 = 文件名日期最大的那天，也就是刚写完的那天。
const latestDate = [...new Set(entries.map((e) => e.date))].sort().pop();
const latest = entries.filter((e) => e.date === latestDate);
const latestTier = { A: 0, B: 0, C: 0 };
for (const e of latest) latestTier[TIER_SHAPE.test(e.tier) ? e.tier : tierOf(e.chars)]++;
const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

// --explain：只报行类型归属，不写索引
if (EXPLAIN) {
  for (const l of explainLines) console.log(l);
  console.log(`\n行类型合计：${Object.entries(kindCount).map(([k, v]) => `${k} ${v}`).join(' / ')}`);
  if (errors.length) {
    console.log(`\nFAIL ${errors.length}`);
    for (const e of errors) console.log(`  ${e}`);
    process.exit(1);
  }
  process.exit(0);
}

// 按日期分组（日期降序，最新在前）
const byDate = new Map();
for (const e of entries) {
  if (!byDate.has(e.date)) byDate.set(e.date, []);
  byDate.get(e.date).push(e);
}
const allDates = [...byDate.keys()].sort().reverse();

// 折叠（只标注、不隐藏）：谁被后续条目 [supersedes] 指向。
// 只读 supersedes 字段，不再回头解析标题 —— 标题推断已在归一化阶段写进字段。
const byId = new Map();
for (const e of entries) if (e.id) byId.set(e.id, e);
const supersededBy = new Map();
for (const e of entries) {
  for (const v of e.supersedes || []) {
    if (byId.has(v)) supersededBy.set(v, { date: e.date, num: e.num });
  }
}

// 同一天内部也倒序：全篇一个方向，从新到旧往下读。
// 不这样就是「日期倒序 + 日内正序」—— 从顶上读下来是「今早 → 刚才 → 昨早 → 昨晚」，
// 时间线来回跳。日志文件里必须正序（那是叙述），索引里必须同向。
for (const list of byDate.values()) list.reverse();

// 索引窗口：按条数，不按天数。条数直接对应阅读成本，日志写得多的一天不会
// 因为「同一天」就白占一整页。截断日整天保留 —— 半天的标题列表比多几条更难读。
let dates = allDates;
let cutoffDate = null;
let visibleEntries = entries.length;
if (!ALL && entries.length > MAX_ENTRIES) {
  let acc = 0;
  for (let i = 0; i < allDates.length; i++) {
    acc += byDate.get(allDates[i]).length;
    if (acc >= MAX_ENTRIES) {
      dates = allDates.slice(0, i + 1);
      cutoffDate = allDates[i];
      visibleEntries = acc;
      break;
    }
  }
}

// 按月分组
const byMonth = new Map();
for (const d of dates) {
  const month = d.slice(0, 7);
  if (!byMonth.has(month)) byMonth.set(month, []);
  byMonth.get(month).push(d);
}
const months = [...byMonth.keys()].sort().reverse();

const out = [];
out.push('# 日志索引');
out.push('');
out.push('> 自动生成，勿手改。生成：`node 日志\\_生成器\\build-index.mjs`');
out.push('');
if (cutoffDate) {
  out.push(
    `全库 ${allDates.length} 天 / ${entries.length} 条。**本索引显示最近 ${MAX_ENTRIES} 条所在的 ${dates.length} 天（实际 ${visibleEntries} 条，截断日 ${cutoffDate.slice(5)} 当天全部保留）**；更早的用 \`annals_query\` 或 \`--all\`。`,
  );
} else {
  out.push(`共 ${allDates.length} 天 / ${entries.length} 条（全量）。**全篇从新到旧** —— 日期降序，同一天内也倒序。`);
}
out.push('');

for (const month of months) {
  out.push(`## ${month}`);
  out.push('');
  for (const date of byMonth.get(month)) {
    for (const e of byDate.get(date)) {
      // 锚点用「文件 + 第 N 条」，不用行号。
      // 行号会因为前面插/删空行而整体漂移，而它漂的时候不报错 —— 静默指错。
      // 条目编号只在「拆条/合并」时才会漂，那是内容变化，本来就该被看见。
      // 时刻照抄字段、不截到分：两处精度不同的话，索引和文件对不上时没人知道信哪份。
      // 缺时刻的条目照样进索引（FAIL 已经报了），用 `--:--:--` 留个显眼的空位。
      // 日期、时刻、档位各自加方括号：三列都是定宽骨架，括起来才一眼分得清哪段是什么，
      // 也不会跟标题里的字黏在一起。日期不带年份 —— 上面已经有 `## 2026-10` 分组头了。
      out.push(
        `- [${date.slice(5)}] [${e.time || '--:--:--'}] [${e.tier || '?'}]${e.project ? ` [@${e.project}]` : ''}  ${e.title}${e.ref && e.ref.length ? ` ↪${e.ref.length}` : ''}${e.supersedes && e.supersedes.length ? ` ⟲${e.supersedes.length}` : ''}${supersededBy.has(e.id) ? ` （已被 ${supersededBy.get(e.id).date.slice(5)} 第 ${supersededBy.get(e.id).num} 条取代）` : ''} · 日志\\${e.file} 第 ${e.num} 条`,
      );
    }
  }
  out.push('');
}

try {
  writeFileSync(OUT, out.join('\n'), 'utf8');
} catch (err) {
  console.error(`写不出索引文件：${OUT}`);
  console.error(`  ${err.code || err.name}: ${err.message}`);
  process.exit(1);
}

// 报告
const chars = out.join('\n').length;
console.log(`✓ ${files.length} 个文件 / 全库 ${allDates.length} 天 / ${entries.length} 条 → 日志/_日志索引.md（${chars} 字符）`);
if (cutoffDate) {
  console.log(`  索引窗口：最近 ${MAX_ENTRIES} 条（截断日 ${cutoffDate.slice(5)} 整天保留）→ 实际 ${visibleEntries} 条 / ${dates.length} 天`);
}
if (entries.length) {
  const total = tierChars.A + tierChars.B + tierChars.C;
  const pct = (n) => (total ? ((n / total) * 100).toFixed(1) : '0.0');
  console.log(
    `  详略（全库）：A ${tierCount.A} / B ${tierCount.B} / C ${tierCount.C}` +
      `，字数 A ${pct(tierChars.A)}% / B ${pct(tierChars.B)}% / C ${pct(tierChars.C)}%` +
      `，单条中位 ${median(entries.map((e) => e.chars))} 字符`,
  );
  if (latest.length) {
    console.log(
      `  详略（${latestDate.slice(5)}）：A ${latestTier.A} / B ${latestTier.B} / C ${latestTier.C}` +
        `，单条中位 ${median(latest.map((e) => e.chars))} 字符`,
    );
  }
  console.log(
    `  行类型：${Object.entries(kindCount).map(([k, v]) => `${k} ${v}`).join(' / ')}`,
  );
}
if (fixedEol.length) {
  console.log(`  行尾修正为 CRLF：${fixedEol.join('、')}`);
}
if (strippedBom.length) {
  console.log(`  剥离 UTF-8 BOM：${strippedBom.join('、')}`);
}
// 修复必须说出口，而且排在 FAIL 之前 —— 因为「修了什么」是判断「还错什么」的前提。
// 悄悄修好等于把根因藏起来：2026-10 那 26 处「两位编号配 3 空格」如果当时被脚本
// 一次次默默修掉，就永远发现不了「技能正文一个字没提缩进多少」这个真因
// （10-15 自评：把判断换成外部检查 —— 但外部检查一旦自动修，就成了掩盖问题）。
if (fixes.length) {
  console.log(`\n已自动修复 ${fixes.length} 处`);
  for (const f of fixes) console.log(`  ${f}`);
  if (DO_FIX) {
    console.log('  → 修复可能改了字，提交前请 git diff 复核：');
    console.log('    空白类修复 diff 为空；语义类（时刻补零/拆行/改档）会有可见改动。');
  }
}
if (warnings.length) {
  console.log(`\nWARN ${warnings.length}`);
  for (const w of warnings) console.log(`  ${w}`);
}
if (errors.length) {
  console.log(`\nFAIL ${errors.length}`);
  for (const e of errors) console.log(`  ${e}`);
  process.exit(1);
}
