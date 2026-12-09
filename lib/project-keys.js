/**
 * project-keys.js —— 项目键的两件机械事：审视出清单（review）与机械回填（apply）。
 *
 * 设计（2026-12-09「项目键无感归类」定稿，见 其他文档/2026-12-09-annals项目键无感归类-设计备忘录.md）：
 * 判定「一条日志属于哪个项目」是 AI 的语义活；插件只负责两件不需要判断的机械事：
 *   - review：把「未归类条目 + 标题 n-gram 候选」列出来，交 AI 审；
 *   - apply：把 AI 定好的 {键 → 条目} 机械写回 `[project=键]`，跑生成器、失败回滚、可提交。
 *
 * 刻意的边界：
 *   - 不自动 apply —— 必须显式传 mapping，绝不猜。
 *   - 词表 = 历史 project 的去重集合，不再「自动晋升」（那个产出过 100% 噪声，已删）。
 *   - 项目键只校验语法（层级路径），不拦新键 —— 新键由 AI 判、由历史归并收敛。
 *
 * 零第三方依赖：只用 node:fs / node:path / node:child_process，词法复用 assets/log-parse.mjs，
 * 挖掘复用 projects.js（extractTitleTerms / planPromotion），与 build-index 同一套算法。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseLog, parseVocab } from '../assets/log-parse.mjs';
import { planPromotion } from './projects.js';

const LOG_DIR_NAME = '日志';
const VOCAB_FILE = '_项目词表.md';
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})\.md$/;

// 项目键语法校验 —— 与 assets/build-index.mjs 的 projectKeySyntaxError 保持同一口径。
// 只允许：字母 / 数字 / 汉字 / _ / -，层级用 / 分隔；不允许空段、空白、首尾 /。
const PROJECT_KEY_MAX = 80;
const PROJECT_SEG_MAX = 40;
const PROJECT_SEG_RE = /^[\p{L}\p{N}_-]+$/u;

/** @returns {string} 空串=合法；否则是不合法的原因。 */
export function projectKeySyntaxError(key) {
  if (typeof key !== 'string' || key === '') return '项目键为空';
  if (key.length > PROJECT_KEY_MAX) return `项目键超过 ${PROJECT_KEY_MAX} 字符`;
  for (const seg of key.split('/')) {
    if (seg === '') return '项目键含空段（连续 / 或首尾 /）';
    if (seg.length > PROJECT_SEG_MAX) return `项目键单段超过 ${PROJECT_SEG_MAX} 字符`;
    if (!PROJECT_SEG_RE.test(seg)) return `项目键「${key}」含非法字符（只允许字母/数字/汉字/_/-，层级用 / 分隔）`;
  }
  return '';
}

function listLogFiles(cwd) {
  const dir = join(cwd, LOG_DIR_NAME);
  if (!existsSync(dir)) return { dir, files: [] };
  const files = readdirSync(dir).filter((n) => DATE_RE.test(n)).sort();
  return { dir, files };
}

/** 把所有日期日志文件解析成 [{date,num,title,project}]。 */
export function collectRecords(cwd) {
  const { dir, files } = listLogFiles(cwd);
  const records = [];
  for (const name of files) {
    const date = name.slice(0, 10);
    let parsed;
    try {
      parsed = parseLog(readFileSync(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    for (const e of parsed.entries || []) {
      records.push({ date, num: e.num, title: e.title, project: e.project || '' });
    }
  }
  return { records, files };
}

/**
 * 审视：列未归类条目，并把标题 n-gram 候选按出现条数排出来交 AI 审。
 * @returns {{totalEntries:number,unclassifiedCount:number,fileCount:number,existingKeys:string[],candidateTotal:number,candidates:Array}}
 */
export function reviewProjects({ cwd, maxCandidates = 200, minEntries = 3, minDays = 2 } = {}) {
  const { records, files } = collectRecords(cwd);
  const dir = join(cwd, LOG_DIR_NAME);
  const vocabPath = join(dir, VOCAB_FILE);
  const vocabText = existsSync(vocabPath) ? readFileSync(vocabPath, 'utf8') : '';
  const existingKeys = parseVocab(vocabText).rows.map((r) => (r && (r.key ?? r.name)) || '').filter(Boolean);
  const unclassified = records.filter((r) => !r.project);
  // cap 设成无上限：这里只要「按条数排好序的全集」，不截断成词表规模。
  const { candidates } = planPromotion({ records, vocabText, cap: Number.MAX_SAFE_INTEGER, minEntries, minDays });
  return {
    totalEntries: records.length,
    unclassifiedCount: unclassified.length,
    fileCount: files.length,
    existingKeys,
    candidateTotal: candidates.length,
    candidates: candidates.slice(0, maxCandidates),
  };
}

function parseTarget(t) {
  if (t && typeof t === 'object') return { date: String(t.date), num: Number(t.num) };
  const m = /^(.+?)#(\d+)$/.exec(String(t));
  if (!m) throw new Error(`target 格式应为 "YYYY-MM-DD#N" 或 {date,num}：${t}`);
  return { date: m[1], num: Number(m[2]) };
}

/**
 * 回填：把 {key → [target]} 机械写成 `[project=key]`（紧跟 [tier=]）。
 * dryRun=true 只预览不落盘；commit=true 才在日志仓 add+commit（需是 git 仓库）。
 * 任何一条目标对不上就整体不动（返回 errors）。写完后跑 build-index，非 0 回滚全部改动。
 * @returns {{ok:boolean,dryRun:boolean,applied:number,changedFiles:Array,errors:string[],notes:string[],commitHash:?string,revertHint:?string}}
 */
export function applyProjectKeys({ cwd, mapping = [], dryRun = false, commit = false, message } = {}) {
  if (!Array.isArray(mapping) || mapping.length === 0) {
    throw new Error('mapping 为空：需传 [{ key: "父/子", targets: ["YYYY-MM-DD#N", ...] }]');
  }
  const dir = join(cwd, LOG_DIR_NAME);

  // 1) 归一化目标，先做全量校验（语法 + 目标格式），有问题直接整体放弃。
  const byDate = new Map(); // date -> [{num,key}]
  const preErrors = [];
  for (const item of mapping) {
    const key = item && item.key;
    const kerr = projectKeySyntaxError(key);
    if (kerr) {
      preErrors.push(`键「${key}」不合法：${kerr}`);
      continue;
    }
    const targets = item.targets || item.entries || [];
    if (!Array.isArray(targets) || targets.length === 0) {
      preErrors.push(`键「${key}」没有 targets`);
      continue;
    }
    for (const t of targets) {
      let pt;
      try {
        pt = parseTarget(t);
      } catch (e) {
        preErrors.push(e.message);
        continue;
      }
      if (!byDate.has(pt.date)) byDate.set(pt.date, []);
      byDate.get(pt.date).push({ num: pt.num, key });
    }
  }
  if (preErrors.length) return { ok: false, dryRun, applied: 0, changedFiles: [], errors: preErrors, notes: [], commitHash: null, revertHint: null };

  // 2) 逐文件定位条目行并插入 [project=key]。
  const errors = [];
  const notes = [];
  const changedFiles = [];
  const backups = new Map();
  let applied = 0;

  for (const [date, items] of byDate) {
    const path = join(dir, `${date}.md`);
    if (!existsSync(path)) {
      errors.push(`日志文件不存在：${date}.md`);
      continue;
    }
    const original = readFileSync(path, 'utf8');
    const eol = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/);
    let fileApplied = 0;
    for (const { num, key } of items) {
      const entryRe = /^(\d+)\.\s/;
      let idx = -1;
      for (let i = 0; i < lines.length; i++) {
        const m = entryRe.exec(lines[i]);
        if (m && Number(m[1]) === num) {
          idx = i;
          break;
        }
      }
      if (idx === -1) {
        errors.push(`${date}.md 找不到第 ${num} 条`);
        continue;
      }
      if (/\[project=/.test(lines[idx])) {
        errors.push(`${date}.md 第 ${num} 条已有 [project=]`);
        continue;
      }
      if (!/\[tier=[^\]]*\]/.test(lines[idx])) {
        errors.push(`${date}.md 第 ${num} 条找不到 [tier=]`);
        continue;
      }
      lines[idx] = lines[idx].replace(/(\[tier=[^\]]*\])/, `$1[project=${key}]`);
      fileApplied++;
      applied++;
    }
    if (fileApplied > 0) {
      changedFiles.push({ date, file: `${date}.md`, count: fileApplied, dryRun });
      if (!dryRun) {
        backups.set(path, original);
        writeFileSync(path, lines.join(eol), 'utf8');
      }
    }
  }

  const result = { ok: errors.length === 0, dryRun, applied, changedFiles, errors, notes, commitHash: null, revertHint: null };
  if (errors.length || dryRun) return result;

  // 3) 跑生成器校验；失败则回滚全部改动。
  const buildPath = join(dir, 'build-index.mjs');
  if (existsSync(buildPath)) {
    const r = spawnSync(process.execPath, [buildPath], { cwd, encoding: 'utf8' });
    if (r.status !== 0) {
      for (const [p, orig] of backups) writeFileSync(p, orig, 'utf8');
      result.ok = false;
      result.errors.push(`build-index 校验失败，已回滚全部改动：${((r.stdout || '') + (r.stderr || '')).trim()}`);
      return result;
    }
    notes.push('build-index 校验通过');
  } else {
    notes.push('未找到 日志/build-index.mjs，跳过校验');
  }

  // 4) 可选提交（仅当日志目录是 git 仓库时）。
  if (commit) {
    const inRepo = spawnSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    if (inRepo.status === 0) {
      spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8' });
      const msg = message || `fix: 回填项目键（${applied} 条）`;
      const c = spawnSync('git', ['-C', dir, 'commit', '-m', msg], { encoding: 'utf8' });
      if (c.status === 0) {
        const rev = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
        result.commitHash = (rev.stdout || '').trim();
        result.revertHint = `git -C "${dir}" revert ${result.commitHash}`;
      } else {
        notes.push(`git commit 未成功：${(c.stderr || c.stdout || '').trim()}`);
      }
    } else {
      notes.push('日志目录不是 git 仓库，跳过提交');
    }
  }
  return result;
}

/** 把 reviewProjects 的结果渲染成给模型看的文本。 */
export function renderReview(r) {
  const lines = ['项目键候选审视（只列候选，不写入）', ''];
  lines.push(`- 扫描：${r.fileCount} 个日志文件，${r.totalEntries} 条条目，其中 ${r.unclassifiedCount} 条未归类`);
  lines.push(`- 现有词表键（${r.existingKeys.length}）：${r.existingKeys.join(', ') || '（空）'}`);
  lines.push(`- 候选（按出现条数降序，共 ${r.candidateTotal} 个，显示 ${r.candidates.length} 个）：`);
  if (r.candidates.length === 0) {
    lines.push('  （无候选 —— 未归类条目太少或标题里没有可复用的词）');
  } else {
    r.candidates.forEach((c, i) => {
      const days = c.days != null ? c.days : Array.isArray(c.dates) ? c.dates.length : '?';
      lines.push(`  ${i + 1}. \`${c.key}\` — ${c.count} 条 / ${days} 天`);
    });
  }
  lines.push('');
  lines.push('判定项目键是 AI 的语义活：从上面挑出真正的项目（忽略通用动词与碎片），');
  lines.push('再用 annals_keys_apply 传 { key, targets: ["YYYY-MM-DD#N"] } 机械回填；不自动改历史。');
  return lines.join('\n');
}

/** 把 applyProjectKeys 的结果渲染成文本。 */
export function renderApply(r) {
  const lines = [r.dryRun ? '项目键回填：DRY-RUN 预览（未写入）' : '项目键回填：已处理', ''];
  lines.push(`- 计划/已改动：${r.applied} 条${r.dryRun ? '（预览）' : ''}`);
  for (const f of r.changedFiles || []) lines.push(`  - ${f.file}：${f.count} 条`);
  if (r.notes && r.notes.length) for (const n of r.notes) lines.push(`- ${n}`);
  if (r.errors && r.errors.length) {
    lines.push('- 错误：');
    for (const e of r.errors) lines.push(`  - ${e}`);
  }
  lines.push(`- 提交：${r.commitHash ? r.commitHash : '未提交'}`);
  if (r.revertHint) lines.push(`- 回滚：${r.revertHint}`);
  return lines.join('\n');
}
