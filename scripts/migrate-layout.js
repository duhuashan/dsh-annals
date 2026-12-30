// dsh-annals v2 迁移逻辑（纯 Node，无外部依赖）。
//
// 职责：把 v1 扁平布局 `<工作区>\日志\YYYY-MM-DD.md` 迁到 v2 按月布局
// `<工作区>\日志\YYYY-MM\YYYY-MM-DD.md`，补建/抬升条号水位、给缺 id 的旧条目一次性补
// 随机 id（已有合法 id 全部冻结，不按标题重算）、改写旧锚点、
// 把生成器托管进 `日志\_生成器\`、写仓级版本戳。全程可 dry-run、可事务回滚、幂等。
//
// 不自作主张：改写锚点的范围、是否跳过「历史上明确写了不动」的行，都由 options 控制，
// 默认只改「本站相对指针」（不碰带盘符/他工作区前缀的路径）。
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, statSync, rmdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SCHEMA_VERSION, allocateId, isId } from '../lib/core/ids.js';
import { parseLog } from '../assets/log-parse.mjs';
import { raiseSequence, sequenceJson, parseSequence } from '../lib/core/seq.js';
export { SCHEMA_VERSION, allocateId };

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const ASSET_DIR = join(SELF_DIR, '..', 'assets');

const DATE_NAME = /^(\d{4})-(\d{2})-(\d{2})\.md$/;
const REF_RE = /日志([\\\/])(\d{4})-(\d{2})-(\d{2})\.md/g;
const VERSION_FILE = join('日志', '.annals-version.json');
const GENERATOR_DIR = join('日志', '_生成器');

function readAsset(name) {
  return readFileSync(join(ASSET_DIR, name), 'utf8');
}

/** 读插件自身版本（用于版本戳）。读不到就返回空串。 */
function readGeneratorVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(SELF_DIR, '..', 'package.json'), 'utf8'));
    return String(pkg.version || '');
  } catch {
    return '';
  }
}

/** 探测工作区日志布局。不写文件。 */
export function detectLayout(cwd) {
  const logDir = join(cwd, '日志');
  if (!existsSync(logDir)) return { hasLogsDir: false, layout: 'none', flat: [], monthly: [], months: [], hasGenerator: false };
  const flat = [];
  const monthly = [];
  const months = new Set();
  for (const name of readdirSync(logDir)) {
    const full = join(logDir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      if (/^\d{4}-\d{2}$/.test(name)) {
        months.add(name);
        for (const f of readdirSync(full)) if (DATE_NAME.test(f)) monthly.push(`${name}\\${f}`);
      }
      continue;
    }
    if (DATE_NAME.test(name)) flat.push(name);
  }
  const hasGenerator = existsSync(join(cwd, GENERATOR_DIR, 'build-index.mjs'));
  let layout = 'empty';
  if (flat.length && monthly.length) layout = 'mixed';
  else if (flat.length) layout = 'legacy-flat';
  else if (monthly.length) layout = 'monthly';
  else layout = 'empty';
  return { hasLogsDir: true, layout, flat, monthly, months: [...months].sort(), hasGenerator };
}

/**
 * 把一份日志文本按 v2 规则变换，返回 {text, changes, idCount, refCount, entryIds}。不写盘。
 * entryIds 是规划阶段为每条已解析条目分配好的 id（顺序与 parseLog(text).entries 一致）。
 * 已有合法且未重复的 id 原样保留；缺 id / 非法 id / 重复 id 的条目标题行替换为分配值。
 */
function transformFile(text, date, opts, entryIds = []) {
  const hadCRLF = /\r\n/.test(text);
  const lines = text.split(/\r?\n/);
  const changes = [];
  let idCount = 0;
  let moveCount = 0;
  let refCount = 0;
  const entries = parseLog(text).entries;
  for (let ei = 0; ei < entries.length; ei++) {
    const e = entries[ei];
    const assigned = entryIds[ei] ?? e.id;
    if (!isId(assigned)) continue;
    const lineIdx = e.line - 1;
    if (lineIdx < 0 || lineIdx >= lines.length) continue;
    const orig = lines[lineIdx];
    if (e.id === assigned) continue;
    const idm = /\[id=([^\]]*)\]/.exec(orig);
    const next = orig.replace(/\s*\[id=[^\]]*\]/g, '').replace(/^(\d+\.\s+)/, `$1[id=${assigned}] `);
    if (next !== orig) {
      if (idm) moveCount++; else idCount++;
      changes.push({ line: e.line, type: idm ? 'id-replace' : 'id', before: orig, after: next });
      lines[lineIdx] = next;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const orig = lines[i];
    let line = orig;
    // 改旧锚点（仅「本站相对指针」，跳过带路径前缀的别处引用）
    if (opts.rewriteScope !== 'none' && REF_RE.test(line)) {
      REF_RE.lastIndex = 0;
      const skipHistorical = opts.skipHistoricalLines && /历史|不动/.test(line);
      if (!skipHistorical) {
        const rewritten = line.replace(REF_RE, (mm, sep, y, mo, d, offset, whole) => {
          if (opts.rewriteScope === 'relative-only') {
            const prev = offset > 0 ? whole[offset - 1] : '';
            if (prev === '\\' || prev === '/') return mm; // 绝对/他工作区路径，原样保留
          }
          return `日志${sep}${y}-${mo}${sep}${y}-${mo}-${d}.md`;
        });
        if (rewritten !== line) { refCount++; changes.push({ line: i + 1, type: 'ref', before: line, after: rewritten }); line = rewritten; }
      }
    }
    lines[i] = line; // 关键：把改好的行写回数组，否则 join 出来的还是原文
  }
  const nl = hadCRLF ? '\r\n' : '\n';
  return { text: lines.join(nl), changes, idCount, moveCount, refCount, entryIds: entries.map((_, i) => entryIds[i] ?? entries[i].id) };
}

/** 生成迁移计划（dry-run）。不写任何文件。 */
export function planMigration(cwd, opts = {}) {
  const o = { rewriteScope: 'relative-only', skipHistoricalLines: false, ...opts };
  const det = detectLayout(cwd);
  const logDir = join(cwd, '日志');
  const moves = [];
  const filePlans = [];
  let totalId = 0;
  let totalMove = 0;
  let totalRef = 0;
  const dayFiles = [];
  // 扁平 -> 按月
  for (const name of det.flat) {
    const m = DATE_NAME.exec(name);
    const month = `${m[1]}-${m[2]}`;
    const date = name.replace(/\.md$/, '');
    const from = join('日志', name);
    const to = join('日志', month, name);
    const raw = readFileSync(join(logDir, name), 'utf8');
    dayFiles.push({ from, to, date, raw, flat: true });
  }
  // 已在按月布局里的文件：也检查是否需要补 id / 改锚点（幂等）
  for (const rel of det.monthly) {
    const name = rel.split('\\')[1];
    const date = name.replace(/\.md$/, '');
    const raw = readFileSync(join(logDir, rel), 'utf8');
    dayFiles.push({ from: join('日志', rel), to: join('日志', rel), date, raw, flat: false });
  }
  dayFiles.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  // 全局 id 分配：先收集全库已有合法 id（预留，避免新随机值撞上它们），
  // 再按文件/条目顺序保留每个 id 的首次出现；缺 id、非法形状、重复出现者一次性补新 id。
  const reserved = new Set();
  for (const d of dayFiles) {
    d.entries = parseLog(d.raw).entries;
    for (const e of d.entries) if (isId(e.id)) reserved.add(e.id);
  }
  const keptOwners = new Set();
  for (const d of dayFiles) {
    d.entryIds = [];
    for (const e of d.entries) {
      if (isId(e.id) && !keptOwners.has(e.id)) {
        keptOwners.add(e.id);
        d.entryIds.push(e.id);
      } else {
        const id = allocateId(reserved);
        reserved.add(id);
        d.entryIds.push(id);
      }
    }
  }
  for (const d of dayFiles) {
    const t = transformFile(d.raw, d.date, o, d.entryIds);
    if (d.flat) {
      moves.push({ from: d.from, to: d.to });
      filePlans.push({ from: d.from, to: d.to, date: d.date, idCount: t.idCount, moveCount: t.moveCount, refCount: t.refCount, changes: t.changes, entryIds: d.entryIds });
      totalId += t.idCount;
      totalMove += t.moveCount;
      totalRef += t.refCount;
    } else if (t.idCount || t.moveCount || t.refCount) {
      filePlans.push({ from: d.from, to: d.to, date: d.date, idCount: t.idCount, moveCount: t.moveCount, refCount: t.refCount, changes: t.changes, inPlace: true, entryIds: d.entryIds });
      totalId += t.idCount;
      totalMove += t.moveCount;
      totalRef += t.refCount;
    }
  }
  // 条号水位：迁移时补建/抬升 .annals-seq.json，至少抬到每个日期现有最大号 + 1，
  // 已有更高值只增不减（之后即使删掉末尾条目也不会把号发回去）。
  const seqPath = join(logDir, '.annals-seq.json');
  const seqRaw = existsSync(seqPath) ? readFileSync(seqPath, 'utf8') : null;
  const seq = parseSequence(seqRaw ?? '');
  for (const d of dayFiles) {
    if (d.entries.length > 0) raiseSequence(seq, d.date, Math.max(...d.entries.map((e) => e.num)) + 1);
  }
  const sequenceText = sequenceJson(seq);
  const sequenceNeedsWrite = seqRaw !== sequenceText;
  const generatorMove = !det.hasGenerator && existsSync(join(logDir, 'build-index.mjs'))
    ? { from: join('日志', 'build-index.mjs'), to: join(GENERATOR_DIR, 'build-index.mjs'), also: join('日志', 'log-parse.mjs') }
    : null;
  return {
    cwd, layout: det.layout, opts: o,
    moves, filePlans, generatorMove, sequence: seq, sequenceText, sequenceNeedsWrite,
    summary: {
      filesToMove: moves.length,
      filesToPatch: filePlans.filter((f) => f.idCount || f.moveCount || f.refCount).length,
      idsToAdd: totalId,
      idsMoved: totalMove,
      refsToRewrite: totalRef,
      sequenceNeedsWrite,
      alreadyV2: det.layout === 'monthly' && totalId === 0 && totalMove === 0 && totalRef === 0 && !generatorMove && !sequenceNeedsWrite,
    },
  };
}

/** 执行迁移（事务：任一步失败则按日志逆序回滚）。幂等。 */
export function applyMigration(cwd, opts = {}) {
  const o = { rewriteScope: 'relative-only', skipHistoricalLines: false, commit: true, message: undefined, ...opts };
  const plan = planMigration(cwd, o);
  if (plan.summary.alreadyV2) {
    return { ok: true, noop: true, ...plan.summary, revertHint: '', commit: null };
  }
  const logDir = join(cwd, '日志');
  const journal = [];
  const rmMember = (arr, item) => { const i = arr.indexOf(item); if (i >= 0) arr.splice(i, 1); };

  const jWrite = (path, content) => {
    const existed = existsSync(path);
    journal.push({ type: 'write', path, existed, prev: existed ? readFileSync(path, 'utf8') : null });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  };
  const jDelete = (path) => {
    if (!existsSync(path)) return;
    journal.push({ type: 'delete', path, prev: readFileSync(path, 'utf8') });
    unlinkSync(path);
  };
  const jMkdir = (dir) => {
    if (!existsSync(dir)) { journal.push({ type: 'mkdir', path: dir }); mkdirSync(dir, { recursive: true }); }
  };

  try {
    // 1) 写新位置 + 删旧文件（内容已含补 id/改锚点）
    for (const fp of plan.filePlans) {
      if (fp.inPlace) {
        const raw = readFileSync(join(cwd, fp.from), 'utf8');
        const t = transformFile(raw, fp.date, o, fp.entryIds);
        jWrite(join(cwd, fp.from), t.text);
      } else {
        const raw = readFileSync(join(cwd, fp.from), 'utf8');
        const t = transformFile(raw, fp.date, o, fp.entryIds);
        jMkdir(dirname(join(cwd, fp.to)));
        jWrite(join(cwd, fp.to), t.text);
        jDelete(join(cwd, fp.from));
      }
    }
    // 2) 生成器托管：写 v2 生成器进 _生成器，删根目录旧副本
    jMkdir(join(cwd, GENERATOR_DIR));
    jWrite(join(cwd, GENERATOR_DIR, 'build-index.mjs'), readAsset('build-index.mjs'));
    jWrite(join(cwd, GENERATOR_DIR, 'log-parse.mjs'), readAsset('log-parse.mjs'));
    if (existsSync(join(logDir, 'build-index.mjs'))) jDelete(join(logDir, 'build-index.mjs'));
    if (existsSync(join(logDir, 'log-parse.mjs'))) jDelete(join(logDir, 'log-parse.mjs'));
    // 3) 仓级版本戳
    const stampless = { schema: SCHEMA_VERSION, generator: readGeneratorVersion(), migratedAt: new Date().toISOString() };
    jWrite(join(cwd, VERSION_FILE), JSON.stringify(stampless, null, 2) + '\n');
    if (plan.sequenceNeedsWrite) {
      jWrite(join(logDir, '.annals-seq.json'), plan.sequenceText);
    }

    // 4) 重建索引（--no-fix：迁移期不顺手改内容）。
    //    改写引用会让「正文/子项」字符数增加，个别原本贴档位上限的条目会被判超限；
    //    这类 FAIL 是迁移的连带效应，按实测字数把 tier 调到能容纳的最小档（A≤600< B≤1500< C），
    //    逐一登记进 tierBumps，绝不悄悄改。其它任何 FAIL 直接抛出并回滚。
    const tierBumps = [];
    const runBuild = () => spawnSync(process.execPath, [join(cwd, GENERATOR_DIR, 'build-index.mjs'), '--no-fix'], { cwd, encoding: 'utf8' });
    let build;
    for (let iter = 0; iter < 6; iter++) {
      build = runBuild();
      if (build.status === 0) break;
      const out = (build.stdout || '') + (build.stderr || '');
      const failN = Number((out.match(/^FAIL\s+(\d+)/m) || [])[1] || 0);
      const tierFails = [...out.matchAll(/([^\s:]+):(\d+) 第 (\d+) 条声明 `\[tier=([ABC])\]`，实测 (\d+) 字符/g)];
      if (!failN || tierFails.length === 0 || tierFails.length !== failN) {
        throw new Error(`迁移后 build-index 校验未通过（exit ${build.status}）：\n${out.trim() || '(无输出)'}`);
      }
      for (const m of tierFails) {
        const rel = m[1], ln = Number(m[2]), chars = Number(m[5]);
        const need = chars <= 600 ? 'A' : chars <= 1500 ? 'B' : 'C';
        const path = join(cwd, '日志', rel);
        const raw = readFileSync(path, 'utf8');
        const crlf = /\r\n/.test(raw);
        const lines = raw.split(/\r?\n/);
        lines[ln - 1] = lines[ln - 1].replace(/\[tier=[ABC]\]/, `[tier=${need}]`);
        jWrite(path, lines.join(crlf ? '\r\n' : '\n'));
        tierBumps.push(`${rel}:${ln} ${m[4]}→${need}（实测 ${chars} 字）`);
      }
    }
    if (build.status !== 0) throw new Error('迁移后多次调整仍无法通过 build-index 校验，已回滚。');

    // 5) 提交（仅当 日志 是 git 仓库）
    let commit = null;
    const gitDir = join(logDir, '.git');
    if (o.commit && existsSync(gitDir)) {
      const msg = o.message || `chore: 迁移到 v2 按月布局并补建稳定 id/条号水位（schema ${SCHEMA_VERSION}）`;
      const add = spawnSync('git', ['add', '-A'], { cwd: logDir, encoding: 'utf8' });
      if (add.status !== 0) throw new Error(`git add 失败：${add.stderr || add.stdout}`);
      const cm = spawnSync('git', ['commit', '-m', msg], { cwd: logDir, encoding: 'utf8' });
      if (cm.status !== 0 && !/nothing to commit/i.test((cm.stdout || '') + (cm.stderr || ''))) {
        throw new Error(`git commit 失败：${cm.stderr || cm.stdout}`);
      }
      const rev = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: logDir, encoding: 'utf8' });
      commit = (rev.stdout || '').trim() || null;
    }

    return {
      ok: true, ...plan.summary,
      commit,
      tierBumps,
      revertHint: commit ? `git -C 日志 revert ${commit}` : '（该工作区日志目录不是 git 仓库，未提交）',
      buildOutput: (build.stdout || '').trim(),
    };
  } catch (err) {
    // 事务回滚
    for (let i = journal.length - 1; i >= 0; i--) {
      const a = journal[i];
      try {
        if (a.type === 'write') {
          if (a.existed) writeFileSync(a.path, a.prev, 'utf8');
          else if (existsSync(a.path)) unlinkSync(a.path);
        } else if (a.type === 'delete') {
          writeFileSync(a.path, a.prev, 'utf8');
        } else if (a.type === 'mkdir') {
          try { rmdirSync(a.path); } catch { /* 非空目录则保留 */ }
        }
      } catch { /* 回滚里再失败只能记录，不能打断 */ }
    }
    return { ok: false, rolledBack: true, error: String(err && err.stack ? err.stack : err), summary: plan.summary };
  }
}
