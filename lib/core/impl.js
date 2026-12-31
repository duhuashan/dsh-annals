// 工作区状态 / 写日志 / 扫描 / 判定辅助 —— core/impl.js（从 lib/index.js 拆出）
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { allocateId, isId, SCHEMA_VERSION } from './ids.js';
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab, ENTRY_TYPES } from '../../assets/log-parse.mjs';
import { loadLogs } from '../query.js';

import { localDate } from './messages.js';
import { ASSET_BACKUPS_DIR, DATE_FILE_RE, GENERATOR_DIR, INDEX_SCRIPT, LOG_DIR, SEQ_FILE, SEQ_REL, STATE_FILE, VERSION_FILE, annalsVersionStampJson, readPkgVersion, flatLogRel, generatorRelB, generatorRelF, isV2Workspace, logFileAbs, logFileRel, writeLogRel } from './paths.js';
import { emptySequence, nextNumber, parseSequence, raiseSequence, sequenceJson } from './seq.js';
import { writeTextCompat } from './fs-compat.js';
import { SYSTEM_ASSETS, PERSONA_SIMPLE_TEXT, PERSONA_TEXT, readAsset } from './resources.js';
import {
  emptyWorkspaceConfig, ensureLogDir, ensureLogGitignore, ensureWorkspaceLayout, normalizeIgnoreDir,
  normalizeIgnoreDirs, readWorkspaceConfig, readWorkspaceConfigSync, workspaceConfigFromParsed,
  writeWorkspaceConfig,
} from './workspace-config.js';

export {
  emptyWorkspaceConfig, normalizeIgnoreDir, normalizeIgnoreDirs, readWorkspaceConfig,
  readWorkspaceConfigSync, workspaceConfigFromParsed, writeWorkspaceConfig,
} from './workspace-config.js';

/** 新词表的开头说明（首次创建时写）。 */
export const VOCAB_HEADER = [
  '# 项目词表',
  '',
  '> 这是 **可选** 的项目键清单。写日志时能从下表挑一个键就带上 `[project=键]`，挑不到就留空。',
  '> 日常不靠程序自动增键：需要时由人工或 AI 按项目语义补一行，程序不自动改词表。',
  '> 表头三列固定：键 / 别名（逗号分隔）/ 一句话。别名与键都能被 AI 认出来。',
  '',
].join('\n');
// ============================================================================
// 工作区状态：读、写、判定
// ============================================================================

/**
 * 读状态文件；不存在或损坏都返回 undefined（损坏不等于拒绝，仍会询问一次）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @returns {Promise<{state?: string, at?: string} | undefined>} 解析后的状态对象。
 */
export async function readStateFile(ctx, cwd) {
  ensureWorkspaceLayout(cwd);
  try {
    const target = await ctx.fs.resolve(STATE_FILE, { cwd });
    if ((await ctx.fs.stat(target)) === undefined) return undefined;
    const parsed = JSON.parse(await ctx.fs.readText(target));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// 工作区级配置的读取 / 规范化已移到 core/workspace-config.js。

/**
 * 判断一个工作区相对路径是否落在某个忽略目录的子树里。
 * 目录自身与所有后代都算 —— 忽略是整棵子树，不是只忽略那一层。
 *
 * @param {string} relPath - 工作区相对路径（正反斜杠都行）。
 * @param {string[]} ignoreDirs - 忽略清单。
 * @returns {boolean}
 */
export function isIgnoredPath(relPath, ignoreDirs) {
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (rel === '') return false;
  return isUnderIgnored(rel, normalizeIgnoreDirs(ignoreDirs));
}

/**
 * 内部版：调用方已经规范化过清单时省一次 normalize。
 * @param {string} rel - 正斜杠相对路径。
 * @param {string[]} normalized - 已规范化的清单。
 * @returns {boolean}
 */
export function isUnderIgnored(rel, normalized) {
  const lower = rel.toLowerCase();
  return normalized.some((dir) => {
    const key = dir.toLowerCase();
    return lower === key || lower.startsWith(`${key}/`);
  });
}

/**
 * 解析当前会话的沙箱策略，供插件直调 `ctx.fs` 时使用。
 * 工具侧写入会带会话的 standing policy；插件直调 fs 时若省略策略，
 * 后端会用默认策略（workspace-write + 进程 cwd），在别的工作区写入会被拒。
 * @param {any} ctx - 宿主上下文。
 * @param {any} [session] - 会话句柄；省略时只解析默认策略。
 * @returns {object | undefined} `SandboxExecutionPolicy`；服务缺失时为 undefined。
 */
export function resolveWorkspacePolicy(ctx, session) {
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined;
    if (service === undefined || service === null || typeof service.resolve !== 'function') {
      return undefined;
    }
    return service.resolve({ ...(session ? { session } : {}) });
  } catch {
    return undefined;
  }
}

/**
 * 日志归属的会话：子代理沿 parentSession 往上找到发起它的主会话。
 * 读取失败时退回直接父会话 id（至少不把子代理自己的 id 当成主会话）；
 * 不是子代理、没有会话时返回自己的 id 或空串。
 *
 * @param {any} ctx - 宿主上下文。
 * @param {any} [session] - 当前会话。
 * @returns {string} 根会话 id（空串表示无法归属）。
 */
export function rootSessionIdOf(ctx, session) {
  if (!session) return '';
  let current = session;
  const seen = new Set();
  for (let depth = 0; depth < 32; depth++) {
    const header = current?.header;
    if (header?.origin !== 'subagent') break;
    const parentId = header?.parentSession ? String(header.parentSession) : '';
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    let parent;
    try {
      const store = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined;
      const lookup = store?.get ?? ctx?.sessions?.get;
      parent = typeof lookup === 'function' ? lookup.call(store ?? ctx.sessions, parentId) : undefined;
    } catch {
      parent = undefined;
    }
    if (!parent) return parentId;
    current = parent;
  }
  return String(current?.id ?? session?.id ?? '');
}

/**
 * 写状态文件到 `日志/log-system.json`（没有日志目录时会先建目录）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {'enabled' | 'declined'} state - 三态里的两个决定态。
 * @param {object} [policy] - `SandboxExecutionPolicy`；省略则后端用默认策略。
 * @returns {Promise<object>} 写下去的负载。
 */
export async function writeStateFile(ctx, cwd, state, policy) {
  ensureWorkspaceLayout(cwd);
  ensureLogDir(cwd);
  ensureLogGitignore(cwd);
  const target = await ctx.fs.resolve(STATE_FILE, { cwd });
  const payload = { version: 1, state, at: new Date().toISOString(), workspace: cwd };
  await writeTextCompat(ctx, target, JSON.stringify(payload, null, 2) + '\n', undefined, undefined, policy);
  return payload;
}

/**
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {string} relPath - 相对工作区的路径。
 * @returns {Promise<boolean>} 是否存在。
 */
export async function pathExists(ctx, cwd, relPath) {
  try {
    const target = await ctx.fs.resolve(relPath, { cwd });
    return (await ctx.fs.stat(target)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * 判定一个工作区的日志系统状态。
 * - `declined`：状态文件说拒绝 → 静默
 * - `enabled`：状态文件说启用且生成器在，或没有状态文件但生成器在（兼容老工作区）
 * - `undecided`：其它 → 询问一次
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @returns {Promise<'declined' | 'enabled' | 'undecided'>} 状态。
 */
export async function classifyWorkspace(ctx, cwd) {
  const state = await readStateFile(ctx, cwd);
  if (state?.state === 'declined') return 'declined';
  // v2 按月布局下生成器在 `日志/_生成器/`，并带 `.annals-version.json` 版本戳；
  // 老工作区是扁平 `日志/_生成器/build-index.mjs`。三种任一存在即算「生成器在」。
  const hasGen = (await pathExists(ctx, cwd, `${LOG_DIR}/${INDEX_SCRIPT}`))
    || (await pathExists(ctx, cwd, `${LOG_DIR}/${GENERATOR_DIR}/${INDEX_SCRIPT}`))
    || (await pathExists(ctx, cwd, `${LOG_DIR}/${VERSION_FILE}`));
  // 生成器在（扁平或 _生成器）即视为已启用；状态文件只负责 declined 的静默判定。
  return hasGen ? 'enabled' : 'undecided';
}

/**
 * 写文件，但已存在就跳过（初始化绝不覆盖用户数据）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {string} relPath - 相对工作区的路径。
 * @param {string} content - 要写入的内容。
 * @param {string[]} created - 新建清单（原地追加）。
 * @param {string[]} kept - 跳过清单（原地追加）。
 * @param {object} [policy] - `SandboxExecutionPolicy`；省略则后端用默认策略。
 */
export async function ensureFile(ctx, cwd, relPath, content, created, kept, policy) {
  const target = await ctx.fs.resolve(relPath, { cwd });
  if ((await ctx.fs.stat(target)) !== undefined) {
    kept.push(relPath);
    return;
  }
  await writeTextCompat(ctx, target, content, undefined, undefined, policy);
  created.push(relPath);
}

/**
 * 读条号水位文件；缺失/损坏按空水位处理（缺失不表示 0 号可用，取号时还会结合现有最大号）。
 */
export async function readSequence(ctx, cwd) {
  try {
    const target = await ctx.fs.resolve(SEQ_REL, { cwd });
    if ((await ctx.fs.stat(target)) === undefined) return emptySequence();
    return parseSequence(await ctx.fs.readText(target));
  } catch {
    return emptySequence();
  }
}

/** 写条号水位文件（只增不减由调用方保证）。 */
export async function writeSequence(ctx, cwd, seq, policy) {
  const target = await ctx.fs.resolve(SEQ_REL, { cwd });
  await writeTextCompat(ctx, target, sequenceJson(seq), undefined, undefined, policy);
}

/**
 * 把某日水位抬到至少 `minNext` 并立刻落盘（删除前必须先调用，删完日志里就看不到被删号了）。
 * @returns {Promise<boolean>} 是否写入过（水位无变化时返回 false）。
 */
export async function ensureSequenceFloor(ctx, cwd, date, minNext, policy) {
  const seq = await readSequence(ctx, cwd);
  if (!raiseSequence(seq, date, minNext)) return false;
  await writeSequence(ctx, cwd, seq, policy);
  return true;
}

/** 收集当前日志库已有的 id；用于新条目分配时避免在当前库内撞车。 */
export async function existingLogIds(ctx, cwd) {
  try {
    const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
    const { entries } = loadLogs(logDirAbs);
    return new Set(entries.map((e) => e.id).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** 新条目一次性分配 id；调用方拿到后必须在 probe/final/重试里复用同一个值。 */
export async function allocateEntryId(ctx, cwd) {
  return allocateId(await existingLogIds(ctx, cwd));
}

/**
 * 跑一条 shell 命令，返回合并后的结果。
 * @param {any} ctx - 宿主上下文。
 * @param {string} command - 命令（跨平台用简单命令）。
 * @param {string} workdir - 工作目录（绝对路径）。
 * @param {object} [policy] - `SandboxExecutionPolicy`；省略则执行器用默认策略。
 * @returns {Promise<any>} `ShellRunResult`。
 */
export async function ensureAssetsFresh(ctx, cwd, policy) {
  try {
    const stampRel = `${LOG_DIR}/${VERSION_FILE}`;
    const stampTarget = await ctx.fs.resolve(stampRel, { cwd });
    if ((await ctx.fs.stat(stampTarget)) === undefined) return { refreshed: false };
    let stamp = {};
    try { stamp = JSON.parse(await ctx.fs.readText(stampTarget)); } catch { stamp = {}; }
    const cur = readPkgVersion();
    // 用「资产内容哈希」判新鲜，而不是 import 期缓存的 a.source：每次 readAsset 从磁盘读。
    // 这样旧进程用陈旧内存资产抢先铺了旧版、或戳缺 assetsHash（旧版写的戳）时，下次调用会重铺；
    // 用户手改的生成器只要戳里 assetsHash 仍与插件资产一致就不动（不覆盖用户改动）。
    const assetsHash = createHash('sha256').update(SYSTEM_ASSETS.map((a) => readAsset(a.name)).join('\u0000')).digest('hex');
    const stampOk = stamp && stamp.generator === cur && stamp.schema === SCHEMA_VERSION && stamp.assetsHash === assetsHash;
    if (stampOk) return { refreshed: false };
    const files = [];
    const backups = [];
    const assetFiles = {};
    const previousFiles = stamp && typeof stamp.assetFiles === 'object' && stamp.assetFiles !== null
      ? stamp.assetFiles
      : {};
    const backupRoot = `${ASSET_BACKUPS_DIR}/${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (const a of SYSTEM_ASSETS) {
      const rel = a.dest(cwd);
      const target = await ctx.fs.resolve(rel, { cwd });
      const nextText = readAsset(a.name);
      assetFiles[rel] = createHash('sha256').update(nextText).digest('hex');
      if ((await ctx.fs.stat(target)) !== undefined) {
        const oldText = await ctx.fs.readText(target);
        const oldHash = createHash('sha256').update(oldText).digest('hex');
        const recorded = typeof previousFiles[rel] === 'string' ? previousFiles[rel] : undefined;
        if (oldText !== nextText && (recorded === undefined || recorded !== oldHash)) {
          const backupRel = `${backupRoot}/${rel.replace(/^日志[\\/]/, '').replace(/\\/g, '/')}`;
          const backupTarget = await ctx.fs.resolve(backupRel, { cwd });
          await writeTextCompat(ctx, backupTarget, oldText, undefined, undefined, policy);
          backups.push(backupRel);
        }
      }
      await writeTextCompat(ctx, target, nextText, undefined, undefined, policy);
      files.push(rel);
    }
    const next = { ...stamp, schema: SCHEMA_VERSION, generator: cur, assetsHash, assetFiles, assetsUpdatedAt: new Date().toISOString() };
    await writeTextCompat(ctx, stampTarget, JSON.stringify(next, null, 2) + String.fromCharCode(10), undefined, undefined, policy);
    return backups.length > 0 ? { refreshed: true, files, backups } : { refreshed: true, files };
  } catch (error) {
    // 刷新失败必须让调用方看见：旧版 0.11.0 生成器会按内容哈希重算 id，不能带着它继续写。
    return { refreshed: false, error: String(error?.message ?? error) };
  }
}
export async function runShell(ctx, command, workdir, policy, stdin) {
  const request = { command, workdir, sandboxPolicy: policy };
  if (stdin !== undefined) request.stdin = String(stdin);
  const spec = ctx.shell.resolve(request);
  const execution = await ctx.shell.execute(spec);
  return execution.result();
}

/**
 * 初始化一个工作区的日志系统（幂等，不覆盖）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {any} [session] - 会话句柄，用于解析沙箱策略（工具侧传入）。
 * @returns {Promise<{report: string, created: string[], kept: string[]}>} 结果报告。
 */
export async function initWorkspace(ctx, cwd, session) {
  const created = [];
  const kept = [];
  const today = localDate();
  const policy = resolveWorkspacePolicy(ctx, session);
  ensureWorkspaceLayout(cwd);

  // 默认即按月布局（布局 v2）：先落版本戳，其后 logFileRel/generatorRel 走按月路径。
  await ensureFile(ctx, cwd, `${LOG_DIR}/${VERSION_FILE}`, annalsVersionStampJson(), created, kept, policy);
  await ensureFile(ctx, cwd, SEQ_REL, sequenceJson(emptySequence()), created, kept, policy);
  for (const a of SYSTEM_ASSETS) {
    await ensureFile(ctx, cwd, a.dest(cwd), a.source, created, kept, policy);
  }
  const assetRefresh = await ensureAssetsFresh(ctx, cwd, policy); // 老工作区重跑 init：把落后资产刷到当前插件版本
  if (assetRefresh?.error) {
    throw new Error(`刷新日志系统资产失败：${assetRefresh.error}；已中止初始化，请修复后重试。`);
  }
  await ensureFile(ctx, cwd, `${logFileRel(cwd, today)}`, `# ${today}\n`, created, kept, policy);
  ensureLogDir(cwd);
  ensureLogGitignore(cwd);

  if (await pathExists(ctx, cwd, `${LOG_DIR}/.git`)) {
    kept.push(`${LOG_DIR}/.git`);
  } else {
    const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
    const result = await runShell(ctx, 'git init', logDirAbs, policy);
    if (result.exitCode !== 0) {
      const stderr = result.stderr?.text?.trim() ?? '';
      throw new Error(`git init 失败（exit ${result.exitCode ?? 'null'}）：${stderr || '(无输出)'}`);
    }
    created.push(`${LOG_DIR}/.git`);
  }

  await writeStateFile(ctx, cwd, 'enabled', policy);
  created.push(STATE_FILE);

  const lines = ['✓ 日志系统已在本工作区启用。'];
  if (created.length > 0) lines.push(`  新建：${created.join('、')}`);
  if (kept.length > 0) lines.push(`  已存在跳过：${kept.join('、')}`);
  if (Array.isArray(assetRefresh?.backups) && assetRefresh.backups.length > 0) {
    lines.push(`  已备份并刷新被改过的系统资产：${assetRefresh.backups.join('、')}`);
  }
  lines.push('', '下一步：干完活后按 annals 技能写 `日志\\YYYY-MM\\YYYY-MM-DD.md`。开了 `annals_write` 的话一次调用就写条目、跑生成器并自动提交日志仓待提交改动（日志目录是独立仓时整仓提交，主仓只提交当天日志与条号水位文件）；手动写才需要自己 `node 日志\\_生成器\\build-index.mjs` 再 `git commit`。');
  lines.push('以后发现某个目录总被别的插件自动改，可以跟我说「忽略那个目录」，我会把它加进这个工作区的忽略清单，不再为它催日志。');
  return { report: lines.join('\n'), created, kept };
}

/**
 * 完整初始化：在 initWorkspace 的骨架上再补齐「首条日志 + 空词表 + 生成索引 + 一次性提交」，
 * 让 AI 一次 annals_init(enabled=true) 调用就把日志系统完整落地，不必再补跑生成器/提交。
 *
 * 只提交日志仓（git 仓库在 日志/ 下），不 init 主仓、不动主仓文件；重复调用幂等。
 * @returns {Promise<{report:string, created:string[], kept:string[], notes:string[]}>}
 */
export async function bootstrapWorkspace(ctx, cwd, session) {
  const NL = String.fromCharCode(10);
  const CRLF = String.fromCharCode(13, 10);
  const policy = resolveWorkspacePolicy(ctx, session);
  const today = localDate();
  const { report, created, kept } = await initWorkspace(ctx, cwd, session);
  const notes = [];

  // 空词表：只含固定表头；老工作区若缺也补上，已存在则不覆盖。
  await ensureFile(ctx, cwd, `${LOG_DIR}/_项目词表.md`, VOCAB_HEADER + NL, created, kept, policy);
  if (created.includes(`${LOG_DIR}/_项目词表.md`)) notes.push(`空词表：已建 ${LOG_DIR}/_项目词表.md（只含表头）。`);

  const todayRel = logFileRel(cwd, today);
  const todayTarget = await ctx.fs.resolve(todayRel, { cwd });
  const freshToday = created.includes(todayRel);

  if (freshToday) {
    const time = localTime();
    const title = '本工作区启用日志系统';
    const body = `在 ${cwd} 首次启用 annals 日志系统，日志目录与生成器已就位。`;
    const items = [
      `目录：${LOG_DIR}/_生成器/（build-index.mjs、log-parse.mjs）、${LOG_DIR}/.gitattributes`,
      `日志仓库：${LOG_DIR}/.git（独立 git，只提交日志、不碰主仓库）`,
    ];
    const head = `# ${today}`;
    const ownerSession = rootSessionIdOf(ctx, session);
    const entryId = await allocateEntryId(ctx, cwd);
    const probe = `${head}${NL}${NL}${composeEntryBlock({ num: 1, time, tier: 'A', session: ownerSession, date: today, id: entryId, title, body, items })}${NL}`;
    const pe = parseLog(probe).entries.find((e) => e.num === 1);
    const chars = pe ? pe.chars : 0;
    const tier = tierOf(chars);
    const candidate = `${head}${NL}${NL}${composeEntryBlock({ num: 1, time, tier, session: ownerSession, date: today, id: entryId, title, body, items })}${NL}`;
    await writeTextCompat(ctx, todayTarget, candidate.split(NL).join(CRLF), undefined, undefined, policy);
    const built = await runShell(ctx, `node ${generatorRelF(cwd)}`, cwd, policy);
    if (built?.exitCode !== 0) {
      await rollbackLogFile(ctx, todayTarget, true, `# ${today}${NL}`, policy);
      const out = [built?.stdout?.text, built?.stderr?.text].filter(Boolean).join(NL).trim();
      notes.push(`⚠ 首条日志校验未通过，已回滚：${out || '无输出'}`);
    } else {
      notes.push(`首条日志：已写入 ${todayRel} 第 1 条（${tier} 档，${chars} 字）。`);
    }
  } else {
    try { await runShell(ctx, `node ${generatorRelF(cwd)}`, cwd, policy); } catch { /* 索引刷新失败不阻断初始化 */ }
  }

  // 仅在「日志仓是本次新建」时一次性提交全部，避免把老工作区的脏改动卷进来。
  if (created.includes(`${LOG_DIR}/.git`)) {
    const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
    const add = await runShell(ctx, 'git add -A', logDirAbs, policy);
    const commit = await runShell(ctx, 'git commit -m "init: 启用日志系统"', logDirAbs, policy);
    if (add?.exitCode === 0 && commit?.exitCode === 0) {
      let hash = '';
      try {
        const rev = await runShell(ctx, 'git rev-parse --short HEAD', logDirAbs, policy);
        if (rev?.exitCode === 0) hash = String(rev.stdout?.text ?? '').trim();
      } catch { /* hash 取不到不影响提交结果 */ }
      notes.push(`已提交日志仓库${hash ? ` ${hash}` : ''}（一次提交 init 全部文件）。`);
    } else {
      const err = [commit?.stderr?.text, add?.stderr?.text].filter(Boolean).join(NL).trim();
      notes.push(`⚠ 日志仓提交失败（文件已建，请手动提交）：${err || '未知错误'}`);
    }
  }

  const extra = notes.length ? `${NL}${NL}${notes.join(NL)}` : '';
  return { report: report + extra, created, kept, notes };
}

// ----------------------------------------------------------------------------
// 写日志（annals_write 的核心）—— 机械部分全在这里，纯逻辑与副作用分开
// ----------------------------------------------------------------------------

/** 本地时区的零填充 HH:MM:SS（日志按用户本地时分秒记，不是 UTC）。 */
export function localTime(now = new Date()) {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

/**
 * 校验 YYYY-MM-DD 是否真实存在（拒绝 2026-02-30、2026-13-01 这类）。
 * 只认零填充，与 DATE_TITLE / 文件名口径一致。
 * @param {string} date
 * @returns {boolean}
 */
export function isRealDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return false;
  const [y, m, d] = String(date).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 归一 type 多值键：值为 发现/决策/避坑/交付，去重保序。
 * required 为 true 时拒绝缺失或空数组；工具层与 Web 新建/编辑都传 true，内部调用可省略 type。
 * @param {unknown} value
 * @param {{required?: boolean, errors?: string[]}} [opts]
 *   errors 传入数组时只把问题追加进去、不在本函数抛错，便于与其它参数错误一次报全。
 * @returns {string[]}
 */
export function normalizeEntryTypes(value, { required = false, errors = null } = {}) {
  const options = ENTRY_TYPES.join(' / ');
  const emptyMsg = `type 必填：至少选一类（可选值：${options}，可多选，传字符串数组）；四类都不像就不写（见系统提示「日志系统」）`;
  const problems = [];
  const out = [];
  if (value === undefined || value === null) {
    if (required) problems.push(emptyMsg);
  } else if (!Array.isArray(value)) {
    problems.push(`type 必须是字符串数组（可选值：${options}，可多选）`);
  } else {
    let hadElementProblem = false;
    for (let i = 0; i < value.length; i++) {
      const s = String(value[i]).trim();
      if (!s) {
        problems.push(`type[${i}] 为空（可选值：${options}，可多选）`);
        hadElementProblem = true;
        continue;
      }
      if (!ENTRY_TYPES.includes(s)) {
        problems.push(`type[${i}]「${s}」不合法（可选值：${options}，可多选）`);
        hadElementProblem = true;
        continue;
      }
      if (!out.includes(s)) out.push(s);
    }
    if (required && out.length === 0 && !hadElementProblem) problems.push(emptyMsg);
  }
  if (problems.length > 0) {
    if (Array.isArray(errors)) {
      errors.push(...problems);
      return out;
    }
    throw new Error(problems.join('\n'));
  }
  return out;
}

/**
 * 拼一条日志正文块（**LF** 文本，末尾不带换行）。
 *
 * 骨架六行：条目行 / 空行 / 正文段 / 空行 / 子项…（子项之间不空行）。
 * 缩进宽度 W = 编号位数 + 2 —— 与 build-index.mjs 的校验口径逐字对齐
 * （它按 `hit[1].length + 2` 判缩进，这里必须一样，否则工具写出来的就是 FAIL）。
 *
 * @param {{num:number, id:string, time:string, tier:string, project?:string, title:string, body:string, items?:string[]}} e
 * @returns {string}
 */
export function composeEntryBlock({ num, time, tier, project = '', session = '', ref = [], supersedes = [], type = [], date, id, title, body, items = [] }) {
  if (!isId(id)) throw new Error(`条目 id 必须由创建流程显式分配（6–16 位小写十六进制），收到：${String(id ?? '')}`);
  const entryId = String(id);
  const w = String(num).length + 2;
  const pad = ' '.repeat(w);
  const refFields = (Array.isArray(ref) ? ref : []).map((v) => `[ref=${v}]`).join('');
  const supFields = (Array.isArray(supersedes) ? supersedes : []).map((v) => `[supersedes=${v}]`).join('');
  const typeFields = (Array.isArray(type) ? type : []).map((v) => `[type=${v}]`).join('');
  const projField = project ? `[project=${project}]` : '';
  const sessionField = session ? `[session=${session}]` : '';
  // v3（2026-12 结构层改造）：条目行带 [fmt=v3]，正文改为自由 Markdown ——
  // 不再写 `正文：` 前缀、不再逐行分 body/item/fence。正文行仍缩进 pad（避免被当成
  // 顶层条目）；子项用 `- `（Markdown 列表）。存量 v2 条目不受影响（双读）。
  // 正文可以多行（界面新建/编辑用；annals_write 工具自身仍只收一行，免得模型写飞）。
  // 空行不写进条目：单个空行会给生成器的空行规则带来无谓歧义。
  const bodyLines = String(body).split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const lines = [`${num}. [id=${entryId}] [time=${time}][tier=${tier}][fmt=v3]${typeFields}${projField}${sessionField}${refFields}${supFields}`, '', `${pad}**${title}**`, '', `${pad}${bodyLines[0] || ''}`];
  for (const extra of bodyLines.slice(1)) lines.push(`${pad}${extra}`);
  if (items.length > 0) {
    lines.push('');
    for (const item of items) lines.push(`${pad}- ${item}`);
  }
  return lines.join('\n');
}

/** 从 build-index 的 stdout 里抽出 WARN 段落（没有则空串）。 */
export function extractWarns(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const idx = lines.findIndex((l) => /^WARN \d+$/.test(l.trim()));
  if (idx < 0) return '';
  const out = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '' || /^FAIL \d+$/.test(t) || t.startsWith('✓')) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

/** 回滚：文件原来存在则写回原文，原来不存在则删掉。失败只记日志，不掩盖原始错误。 */
export async function rollbackLogFile(ctx, target, existed, original, policy) {
  try {
    if (existed) await writeTextCompat(ctx, target, original, undefined, undefined, policy);
    else await ctx.fs.deleteFile(target, undefined, undefined, policy);
  } catch (error) {
    ctx.logger?.warn?.(`annals: 回滚日志文件失败：${String(error)}`);
  }
}

/**
 * 只提交刚写入的那一个日志文件。
 *
 * `日志\` 自身是独立 git 仓库时（`annals_init` 建的）就在它里面提交，否则视作
 * 工作区主仓库的一部分、提交 `日志/<date>.md`。用 `git add -- <file>` +
 * `git commit -m msg -- <file>` 限定路径，避免把仓库里别的未提交改动卷进来。
 *
 * 提交失败**不抛错也不回滚**：条目已写入并通过生成器校验，只是没进历史，
 * 降级成报告里一句「请手动提交」由模型/用户处理。
 *
 * @returns {Promise<{ok:boolean, hash?:string, dir?:string, error?:string}>}
 */
export async function commitLogFile(ctx, cwd, date, title, policy) {
  const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
  const ownRepo = existsSync(join(logDirAbs, '.git'));
  const workdir = ownRepo ? logDirAbs : cwd;
  const fileRel = ownRepo ? (isV2Workspace(cwd) ? `${date.slice(0, 7)}/${date}.md` : `${date}.md`) : logFileRel(cwd, date);
  // 标题可能来自模型/用户，绝不能拼进 shell 命令；git commit -F - 从 stdin 读提交信息。
  const safeTitle = String(title).replace(/[\r\n]+/g, ' ').slice(0, 60);
  const message = `docs: ${date} ${safeTitle}`.trim();
  const seqRel = ownRepo ? SEQ_FILE : SEQ_REL;
  const addPaths = [fileRel, ...(existsSync(join(workdir, seqRel)) ? [seqRel] : [])];
  const pathsArg = addPaths.map((p) => `"${p}"`).join(' ');
  const add = await runShell(ctx, `git add -- ${pathsArg}`, workdir, policy);
  if (add?.exitCode !== 0) {
    const err = [add?.stderr?.text, add?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git add exit ${add?.exitCode ?? 'null'}` };
  }
  const commit = await runShell(ctx, `git commit -F - -- ${pathsArg}`, workdir, policy, message);
  if (commit?.exitCode !== 0) {
    const err = [commit?.stderr?.text, commit?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git commit exit ${commit?.exitCode ?? 'null'}` };
  }
  const m = String(commit?.stdout?.text ?? '').match(/\[[^\]]*?\s([0-9a-f]{7,40})\]/);
  return { ok: true, hash: m ? m[1] : '', dir: ownRepo ? LOG_DIR : '.' };
}

/**
 * 提交日志仓库里本次改动过的所有文件：当天条目 + 生成器自动修复的历史文件 + 索引。
 * 日志目录是独立 git 仓库时，用 `git status --porcelain` 收集改动、`git add -A` 一次提交，
 * 保证自动修复不会留下未提交的脏文件；不是独立仓库时退回「只提交当天那一个文件」（主仓可能有别的改动）。
 * 提交失败不抛错、不回滚（条目已通过生成器校验），降级成报告里一句提示。
 *
 * @returns {Promise<{ok:boolean, hash?:string, dir?:string, files?:number, error?:string}>}
 */
export async function commitLogChanges(ctx, cwd, date, title, policy) {
  const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
  const ownRepo = existsSync(join(logDirAbs, '.git'));
  if (!ownRepo) return commitLogFile(ctx, cwd, date, title, policy);
  const safeTitle = String(title).replace(/[\r\n]+/g, ' ').slice(0, 60);
  const message = `docs: ${date} ${safeTitle}`.trim();
  const st = await runShell(ctx, 'git status --porcelain -- .', logDirAbs, policy);
  if (st?.exitCode !== 0) {
    const err = [st?.stderr?.text, st?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git status exit ${st?.exitCode ?? 'null'}` };
  }
  const dirty = String(st?.stdout?.text ?? '').split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
  if (dirty.length === 0) return { ok: true, hash: '', dir: LOG_DIR, files: 0 };
  const add = await runShell(ctx, 'git add -A -- .', logDirAbs, policy);
  if (add?.exitCode !== 0) {
    const err = [add?.stderr?.text, add?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git add exit ${add?.exitCode ?? 'null'}` };
  }
  const commit = await runShell(ctx, 'git commit -F -', logDirAbs, policy, message);
  if (commit?.exitCode !== 0) {
    const err = [commit?.stderr?.text, commit?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git commit exit ${commit?.exitCode ?? 'null'}` };
  }
  const m = String(commit?.stdout?.text ?? '').match(/\[[^\]]*?\s([0-9a-f]{7,40})\]/);
  return { ok: true, hash: m ? m[1] : '', dir: LOG_DIR, files: dirty.length };
}

/**
 * 生成「可用项目键」的注入文本（每轮 assemble 现读一次词表）。
 * 词表不存在 → 空串（空 section 会被 renderPrompt 丢掉，等于没注入）。
 */
export function readVocabPrompt(cwd) {
  try {
    const p = join(cwd, LOG_DIR, '_项目词表.md');
    if (!existsSync(p)) return '';
    const { rows } = parseVocab(readFileSync(p, 'utf8'));
    if (rows.length === 0) return '';
    const keys = rows.map((r) => (r.aliases && r.aliases.length ? `${r.key}(${r.aliases.join('/')})` : r.key)).join('、');
    return `可用项目键（历史出现过的；写持续项目时带 [project=键]，一次性杂事留空；能归队就归队，确无才新造层级键如 父/子）：${keys}`;
  } catch {
    return '';
  }
}

/**
 * 归一化写日志参数，并把所有参数形状错误一次收集后抛出。
 * 只报错、不落盘；校验顺序与旧的逐项检查一致，便于已有调用方解释错误。
 */
function normalizeWriteArgs(args = {}, { requireType = false } = {}) {
  const errors = [];

  const date = String(args.date ?? '').trim() || localDate();
  if (!isRealDate(date)) errors.push(`date 不是合法日期（要 YYYY-MM-DD 且真实存在）：${date}`);
  const time = String(args.time ?? '').trim() || localTime();
  if (!TIME_SHAPE.test(time)) errors.push(`time 必须是零填充的 HH:MM:SS（先跑 \`date +%H:%M:%S\` 取真实值）：${time}`);

  const title = String(args.title ?? '').trim();
  if (!title) {
    errors.push('title 不能为空');
  } else {
    if (/[\r\n]/.test(title)) errors.push('title 只能一行；需要分段请用 items');
    if (title.includes('**')) errors.push('title 里不要写 `**`（会截断条目行语法），加粗由工具负责');
  }

  const body = String(args.body ?? '').trim();
  if (!body) errors.push('body 不能为空');
  else if (/[\r\n]/.test(body) && args.allowMultilineBody !== true) {
    errors.push('body 只能是一行；要分段请拆成 items');
  }

  const rawItems = args.items === undefined || args.items === null ? [] : args.items;
  const items = [];
  if (!Array.isArray(rawItems)) {
    errors.push('items 必须是字符串数组；例如 ["第一条", "第二条"]');
  } else {
    rawItems.forEach((value, i) => {
      const s = String(value).trim();
      if (!s) errors.push(`items[${i}] 为空`);
      else if (/[\r\n]/.test(s)) errors.push(`items[${i}] 含换行；每一项只放一行`);
      else items.push(s);
    });
  }

  const project = String(args.project ?? '').trim();
  if (/[[\]\r\n]/.test(project)) errors.push('project 只写键名：不含方括号或换行');

  // 多值元数据键 ref / supersedes：数组，去重保序，禁方括号与换行。
  const normMulti = (name) => {
    const raw = args[name] === undefined || args[name] === null ? [] : args[name];
    if (!Array.isArray(raw)) {
      errors.push(`${name} 必须是字符串数组；单个也写 ["id"]（不要直接传字符串）`);
      return [];
    }
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const s = String(raw[i]).trim();
      if (!s) errors.push(`${name}[${i}] 为空`);
      else if (/[[\]\r\n]/.test(s)) errors.push(`${name}[${i}] 不含方括号或换行`);
      else if (!out.includes(s)) out.push(s);
    }
    return out;
  };
  const refList = normMulti('ref');
  const supersedeList = normMulti('supersedes');
  const typeList = normalizeEntryTypes(args.type, { required: requireType, errors });

  if (errors.length > 0) {
    const message = errors.length === 1
      ? errors[0]
      : `参数校验未通过，共 ${errors.length} 处：\n${errors.map((e, i) => `${i + 1}. ${e}`).join('\n')}`;
    throw new Error(message);
  }
  return { date, time, title, body, items, project, refList, supersedeList, typeList };
}

/**
 * 往 `日志\<date>.md` 追加一条日志，跑一次 build-index 校验，非 0 则回滚。
 *
 * 这是 `annals_write` 的全部逻辑，抽成导出的纯流程函数便于单测与 e2e 复用。
 * 前置校验不过一律抛错且**不落盘**；落盘后任何失败都恢复原文件再抛错。
 *
 * @param {any} ctx - 宿主上下文（需 fs / shell / logger）。
 * @param {string} cwd - 工作区根。
 * @param {any} [session] - 会话句柄，用于解析沙箱策略。
 * @param {{title?:string, body?:string, items?:string[], tier?:string, time?:string, date?:string, dryRun?:boolean}} [args]
 * @param {{requireType?: boolean}} [options] - requireType 由 annals_write 工具传入；其它内部调用保持 type 可选。
 * @returns {Promise<string>} 给人看的报告。
 */
export async function writeLogEntry(ctx, cwd, session, args = {}, options = {}) {
  const policy = resolveWorkspacePolicy(ctx, session);
  const ownerSession = rootSessionIdOf(ctx, session);
  const { date, time, title, body, items, project, refList, supersedeList, typeList } = normalizeWriteArgs(
    args,
    { requireType: options.requireType === true },
  );
  // 一次性分配：probe/final 与并发重试都复用这个 id，绝不放进 composeEntryBlock 的缺省值。
  const entryId = await allocateEntryId(ctx, cwd);

  // 严写：新条目一律写按月布局；仅当该日期的旧扁平文件已存在时沿用，避免同一天拆成两个文件。
  let relPath = writeLogRel(cwd, date);
  if (!(await pathExists(ctx, cwd, relPath)) && (await pathExists(ctx, cwd, flatLogRel(cwd, date)))) {
    relPath = flatLogRel(cwd, date);
  }
  const target = await ctx.fs.resolve(relPath, { cwd });

  // 读-改-写带版本守卫：并发写入可能让两个会话读到同一份旧底稿、算出同一个编号，
  // 后写者覆盖先写者造成静默丢条目。ctx.fs.writeText 本身已是原子发布（staging + rename），
  // 但挡不住这种「基于旧底稿的整篇覆盖」。这里用 FsWriteIntent 让写入在「文件自我读到写之间
  // 被改过」时被拒绝（FS_STALE_VERSION / FS_NOT_OBSERVED），再重读重算重试。
  const MAX_WRITE_ATTEMPTS = 3;
  let num = 0;
  let chars = 0;
  let calcTier = 'A';
  let existedForRollback = false;
  let originalForRollback = '';
  for (let attempt = 1; ; attempt++) {
    const info = await ctx.fs.stat(target);
    const exists = info !== undefined;
    let original = '';
    if (exists) {
      original = await ctx.fs.readText(target);
    } else if (date !== localDate() && args.allowCreateHistorical !== true) {
      throw new Error(`历史日期 ${date} 的日志文件不存在（${relPath}）—— 不凭空补写过去的日志`);
    }

    const lfOriginal = exists ? String(original).replace(/\r\n?/g, '\n') : `# ${date}\n`;
    const firstLine = lfOriginal.split('\n')[0].trim();
    if (exists && firstLine !== `# ${date}`) {
      throw new Error(`${relPath} 首行是「${firstLine}」，与日期 ${date} 不符（首行必须是 \`# ${date}\`）`);
    }

    // 取号 = max(已发出水位, 现有最后编号 + 1)。删除留下的空洞永不回填。
    const parsed = parseLog(exists ? original : `# ${date}\n`);
    let lastNum = 0;
    for (const e of parsed.entries) lastNum = Math.max(lastNum, e.num);
    const seq = await readSequence(ctx, cwd);
    num = Math.max(nextNumber(seq, date), lastNum + 1);

    // 去掉文末空行，保证条目之间恰好一个空行（item→entry / body→entry 规则）。
    const headLines = lfOriginal.split('\n');
    while (headLines.length > 0 && headLines[headLines.length - 1] === '') headLines.pop();
    const head = headLines.join('\n');

    // 先按实际内容算档位：tier 字段只是占位，不影响字符统计（parseLog 不计骨架）。
    const probeBlock = composeEntryBlock({ num, id: entryId, time, tier: 'A', project, session: ownerSession, ref: refList, supersedes: supersedeList, type: typeList, date, title, body, items });
    const probeText = `${head}\n\n${probeBlock}\n`;
    const entry = parseLog(probeText).entries.find((e) => e.num === num);
    chars = entry ? entry.chars : 0;
    calcTier = tierOf(chars);

    const declared = args.tier === undefined || args.tier === null ? undefined : String(args.tier).trim().toUpperCase();
    if (declared !== undefined && declared !== calcTier) {
      const range = calcTier === 'A' ? `≤${TIER_A_MAX}` : calcTier === 'B' ? `${TIER_A_MAX + 1}–${TIER_B_MAX}` : `>${TIER_B_MAX}`;
      throw new Error(
        `声明 tier=${declared} 与实测不符：本条实测 ${chars} 字，应声明 tier=${calcTier}（${range}）。`
        + '改 tier 或调整篇幅后重试；内容未落盘。',
      );
    }

    const block = composeEntryBlock({ num, id: entryId, time, tier: calcTier, project, session: ownerSession, ref: refList, supersedes: supersedeList, type: typeList, date, title, body, items });
    const candidate = `${head}\n\n${block}\n`;

    if (args.dryRun === true) {
      return [
        '（预览，未写盘）',
        '',
        block,
        '',
        `→ 将写入 ${relPath} 第 ${num} 条，实测 ${chars} 字，${calcTier} 档，time=${time}`,
      ].join('\n');
    }

    const freshAssets = await ensureAssetsFresh(ctx, cwd, policy);
    if (freshAssets?.error) {
      throw new Error(`刷新日志系统资产失败：${freshAssets.error}；为防旧版生成器改写 id，本次未写入。`);
    }
    if (relPath === writeLogRel(cwd, date)) { try { mkdirSync(join(cwd, LOG_DIR, String(date).slice(0, 7)), { recursive: true }); } catch { /* ignore */ } }

    const expected = exists ? { kind: 'replaceIfVersion', version: info.version } : { kind: 'createIfAbsent' };
    try {
      await writeTextCompat(ctx, target, candidate.replace(/\n/g, '\r\n'), expected, undefined, policy);
      existedForRollback = exists;
      originalForRollback = original;
      break;
    } catch (error) {
      const code = error?.code;
      const conflict = code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED';
      if (conflict && attempt < MAX_WRITE_ATTEMPTS) continue;
      if (conflict) {
        throw new Error(`日志文件被并发修改，重试 ${MAX_WRITE_ATTEMPTS} 次仍冲突，本条未写入：${relPath}`);
      }
      throw error;
    }
  }

  let result;
  try {
    result = await runShell(ctx, `node ${generatorRelB(cwd)}`, cwd, policy);
  } catch (error) {
    await rollbackLogFile(ctx, target, existedForRollback, originalForRollback, policy);
    throw new Error(`跑 build-index 失败：${String(error)}；已回滚本条`);
  }
  if (result?.exitCode !== 0) {
    const out = [result?.stdout?.text, result?.stderr?.text].filter(Boolean).join('\n').trim();
    await rollbackLogFile(ctx, target, existedForRollback, originalForRollback, policy);
    throw new Error(`build-index 校验未通过（exit ${result?.exitCode ?? 'null'}），已回滚本条：\n${out || '(无输出)'}`);
  }
  // 生成器正常情况下已经把水位抬到 num+1；这里兜底（例如测试里替换了生成器，或写入后生成器被跳过）。
  try { await ensureSequenceFloor(ctx, cwd, date, num + 1, policy); } catch { /* 生成器已持久化；不让兜底写失败掩盖成功写入 */ }

  const lines = [
    `✓ 已写入 ${relPath} 第 ${num} 条（${calcTier} 档，${chars} 字，time=${time}）。`,
    '索引已由 build-index 重新生成。',
  ];
  const warns = extractWarns(result?.stdout?.text);
  if (warns) lines.push('', warns);
  const cr = await commitLogChanges(ctx, cwd, date, title, policy);
  if (cr.ok) {
    const n = cr.files || 0;
    const extra = n > 1 ? `，含生成器自动修复的其它文件，共 ${n} 个` : '';
    lines.push('', `已提交${cr.hash ? ` ${cr.hash}` : ''}（${cr.dir === LOG_DIR ? '日志仓库' : '工作区仓库'}${extra}）。`);
  } else {
    lines.push('', `⚠ 提交失败：${cr.error}`, '本条已写入并通过生成器校验，未回滚；请手动 `git add` / `git commit`。');
  }
  return lines.join('\n');
}

/**
 * 读某天日志文件的时间戳快照，用于判断「这一轮有没有动过那份日志」。
 *
 * 为什么不用命令串猜：写日志的写法太多（`Set-Content`、`[System.IO.File]::WriteAllText`、
 * `>>` 重定向、JS 的 `appendFileSync`），且路径在不同引号/转义层级下形态各异
 * （`日志\x.md` 与 `日志\\x.md`）—— 关键词与正则永远漏。文件系统时间戳是唯一
 * 「真的写了才变」的客观信号，读文件不会改它。
 *
 * 它比的是「轮首 vs 轮尾」同一个文件变没变：能抓住「写了又还原」（mtime 变了、
 * 内容一样）这种关键词方案靠运气才抓到的情况。轮次跨零点时不能只盯一天，
 * 由 `snapshotLogStamps` / `logWroteInRange` 把所有日期文件放在一起看。
 *
 * @param {string} cwd - 工作区根（真实绝对路径）。
 * @param {string} date - 日期 `YYYY-MM-DD`。
 * @returns {{mtimeMs: number, size: number} | null} 文件不存在或读不到时 null。
 */
export function snapshotLogStamp(cwd, date) {
  try {
    const stat = statSync(logFileAbs(cwd, date));
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * 比对轮首与轮尾的日志文件快照。
 *
 * @param {{mtimeMs: number, size: number} | null | undefined} before - 轮首快照。
 *   `undefined` 表示轮首没取到（拿不到 cwd / 工作区未定），此时无法判定。
 * @param {{mtimeMs: number, size: number} | null} after - 轮尾快照。
 * @returns {boolean | undefined} true=动过，false=没动，undefined=无法判定。
 */
export function logChangedSince(before, after) {
  if (before === undefined) return undefined;
  // 一侧存在、一侧不存在 —— 创建或删除，都算动过。
  if (before === null || after === null) return before !== after;
  return before.mtimeMs !== after.mtimeMs || before.size !== after.size;
}

/**
 * 给工作区里所有日期日志文件拍一张 `日期 → {mtimeMs, size}` 的轻量快照。
 * 按月布局与旧的扁平布局都扫；只 stat，不读正文。
 *
 * @param {string} cwd - 工作区根。
 * @returns {Map<string, {mtimeMs: number, size: number}>} 日期到时间戳的映射；日志目录不存在时为空 Map。
 */
export function snapshotLogStamps(cwd) {
  const out = new Map();
  const root = join(cwd, LOG_DIR);
  const addFile = (date, absolute) => {
    try {
      const stat = statSync(absolute);
      out.set(date, { mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      /* 与单文件快照一致：读不到的文件不进表。 */
    }
  };
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name)) {
      let monthEntries;
      try {
        monthEntries = readdirSync(join(root, entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of monthEntries) {
        if (file.isFile() && DATE_FILE_RE.test(file.name)) {
          addFile(file.name.slice(0, -3), join(root, entry.name, file.name));
        }
      }
    } else if (entry.isFile() && DATE_FILE_RE.test(entry.name)) {
      addFile(entry.name.slice(0, -3), join(root, entry.name));
    }
  }
  return out;
}

/**
 * 轮首/轮尾的两张日期日志快照之间，在 `[startDate, endDate]`（含端点）内有没有日志文件变过。
 * 只要有一个落在区间内的日期创建、改动或被删，就算本轮写过日志 —— 这样跨零点后
 * 写次日日志也能被认出来，而只改更早日期的旧日志不会冒充「写了本轮日志」。
 *
 * @param {Map<string, {mtimeMs: number, size: number}> | undefined} before - 轮首快照。
 * @param {Map<string, {mtimeMs: number, size: number}> | undefined} after - 轮尾快照。
 * @param {string | undefined} startDate - 轮首日期 `YYYY-MM-DD`。
 * @param {string | undefined} endDate - 轮尾当天日期 `YYYY-MM-DD`。
 * @returns {boolean | undefined} true=区间内有日志变过，false=没有，undefined=无法判定。
 */
export function logWroteInRange(before, after, startDate, endDate) {
  if (!(before instanceof Map) || !(after instanceof Map)
    || typeof startDate !== 'string' || typeof endDate !== 'string') return undefined;
  const lo = startDate <= endDate ? startDate : endDate;
  const hi = startDate <= endDate ? endDate : startDate;
  if (startDate === '' || endDate === '') return undefined;
  for (const date of before.keys()) {
    if (!after.has(date) && date >= lo && date <= hi) return true;
  }
  for (const [date, stamp] of after) {
    if (date < lo || date > hi) continue;
    const prev = before.has(date) ? before.get(date) : null;
    if (logChangedSince(prev, stamp) === true) return true;
  }
  return false;
}

/**
 * 这个路径在不在工作区里面。
 *
 * 文件工具的 `file_path` 是**结构化参数**：一个干净的、带盘符的绝对路径
 * （全会话实测 70/70 都是绝对路径），可以直接判。命令行那条不行 ——
 * `command` 是一整串文本，路径与语法混在一起，还可能 `cd` 过，
 * 所以那边不用这个函数，改用整区快照比对。
 *
 * 语义细节：
 * - `cwd` 拿不到 → 返回 true（当成在里面）。判不了就别拦，宁可多报。
 * - 相对路径按 `cwd` 解析后判断。
 * - `..` 逃出工作区 → false。判据是 `relative()` 结果以 `..` 开头
 *   （`.foo` 这种以点开头的目录名不会被误伤，因为比的是 `..` + 分隔符）。
 * - 跨盘符 → false（`relative()` 会原样返回绝对路径）。
 * - Windows 大小写差异由 `path.relative` 自己处理（`D:\X` vs `D:\x` 视为同一层）。
 *
 * @param {string} cwd - 工作区根。
 * @param {string} target - 待判路径，绝对或相对。
 * @returns {boolean} 是否落在工作区内。
 */
export function isInsideWorkspace(cwd, target) {
  if (typeof cwd !== 'string' || cwd.length === 0) return true;
  if (typeof target !== 'string' || target.length === 0) return true;
  let rel;
  try {
    const absolute = isAbsolute(target) ? target : join(cwd, target);
    rel = relative(cwd, absolute);
  } catch {
    return true;
  }
  if (rel.length === 0) return true;
  if (isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** 目录扫描跳过的目录：只跳过 `.git`（索引与对象不计入目录统计）。 */
export const SCAN_SKIP_DIRS = new Set(['.git']);

// ============================================================================
// 目录扫描与忽略清单工具（annals_ignore 的支撑）
// ============================================================================

/** 算「像源码/文档」的扩展名。只用于 add 时的误配警告，不参与检索。 */
export const SOURCE_DOC_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.kt', '.md',
  '.json', '.yaml', '.yml', '.toml', '.sql', '.sh', '.ps1', '.html', '.css',
]);

/** 单目录扫描上限：防用户对一个大目录点 scan 时白烧时间。 */
export const SCAN_DIR_FILE_LIMIT = 5000;

/**
 * 递归统计一个目录：文件数、源码/文档文件数、最近修改时间。
 * 跳过 `.git` 和 `node_modules`（与整区快照的取舍一致）。
 * @param {string} dir - 绝对路径。
 * @returns {{files: number, source: number, latest: number}}
 */
export function scanDirStats(dir) {
  let files = 0;
  let source = 0;
  let latest = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files >= SCAN_DIR_FILE_LIMIT) return;
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        walk(join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const full = join(current, entry.name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      files += 1;
      if (SOURCE_DOC_EXTS.has(extname(entry.name).toLowerCase())) source += 1;
      if (stat.mtimeMs > latest) latest = stat.mtimeMs;
    }
  };
  walk(dir);
  return { files, source, latest };
}

/**
 * 列工作区一级目录及统计，按最近修改降序。`日志\` 单列并标记不可忽略。
 * @param {string} cwd - 工作区根。
 * @returns {Array<{name: string, files: number | null, source: number | null, latest: number | null, log: boolean}>}
 */
export function scanTopLevelDirs(cwd) {
  let entries;
  try {
    entries = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SCAN_SKIP_DIRS.has(entry.name)) continue;
    if (entry.name === LOG_DIR) {
      out.push({ name: entry.name, files: null, source: null, latest: null, log: true });
      continue;
    }
    const stats = scanDirStats(join(cwd, entry.name));
    out.push({ name: entry.name, ...stats, log: false });
  }
  return out.sort((a, b) => (b.latest ?? 0) - (a.latest ?? 0) || a.name.localeCompare(b.name));
}

/**
 * 把毫秒时间戳格式化成 `YYYY-MM-DD HH:mm`（本地时区）。
 * @param {number | null | undefined} ms - 时间戳。
 * @returns {string}
 */
export function formatLocalStamp(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 解析用户/模型给的目录参数，分成合法与不合法两堆。
 * `add` 需要分别报告「加了哪些」和「哪几个不合法」，不能静默丢弃。
 * @param {unknown} raw - `dirs` 参数。
 * @returns {{ok: string[], invalid: string[]}}
 */
export function parseRequestedDirs(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const ok = [];
  const invalid = [];
  for (const item of list) {
    const dir = normalizeIgnoreDir(item);
    if (dir === undefined) invalid.push(String(item));
    else ok.push(dir);
  }
  return { ok: normalizeIgnoreDirs(ok), invalid };
}

// ============================================================================
// 插件主体
// ============================================================================

/**
 * 读一个开关字段。
 *
 * 字段在 Config 里带 `.volatile()`：GUI 设置表单要它，但 Loader 校验后的值会是
 * cosmokit 的「运行时引用」对象（`{ get(), [cosmokit.volatile.write] }`），
 * 不是直接的 boolean（`cosmokit/lib/index.js:102-110`）。所以这里解包 `get()`。
 *
 * @param {Record<string, unknown> | undefined} config
 * @param {string} field
 * @param {boolean} [fallback=true] - 字段完全没给时的缺省值。
 * @returns {boolean} 缺省返回 fallback；只有显式 false 才算关。
 */
export function readFlag(config, field, fallback = true) {
  const raw = config?.[field];
  if (raw === undefined) return fallback;
  const value =
    raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw;
  return value !== false;
}

/**
 * 读一个字符串字段；和 readFlag 一样要解包 volatile 运行时引用。
 *
 * @param {Record<string, unknown> | undefined} config
 * @param {string} field
 * @param {string} [fallback='']
 * @returns {string}
 */
export function readString(config, field, fallback = '') {
  const raw = config?.[field];
  if (raw === undefined) return fallback;
  const value =
    raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw;
  return typeof value === 'string' ? value : fallback;
}

/**
 * 读一个数组字段；和 readFlag / readString 一样要解包 volatile 运行时引用。
 *
 * @param {Record<string, unknown> | undefined} config
 * @param {string} field
 * @param {unknown[]} [fallback=[]]
 * @returns {unknown[]}
 */
export function readArray(config, field, fallback = []) {
  const raw = config?.[field];
  if (raw === undefined) return fallback;
  const value =
    raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw;
  return Array.isArray(value) ? value : fallback;
}

/**
 * 解析当前应该注入的人设正文。
 *
 * `personaPreset` 为 `custom:<id>` 时从 `personaCustoms` 里找对应项；找不到或文本为空
 * 就兜底回标准版 —— UI 会阻止保存空文本，这里再防一手手动改 YAML。
 *
 * @param {Record<string, unknown> | undefined} config
 * @returns {string}
 */
export function resolvePersonaText(config) {
  const preset = readString(config, 'personaPreset', 'standard');
  if (preset.startsWith('custom:')) {
    const id = preset.slice('custom:'.length);
    const item = readArray(config, 'personaCustoms', []).find(
      (entry) => entry && typeof entry === 'object' && entry.id === id,
    );
    const text = item && typeof item.text === 'string' ? item.text.trim() : '';
    return text.length > 0 ? text : PERSONA_TEXT;
  }
  if (preset === 'simple') return PERSONA_SIMPLE_TEXT;
  return PERSONA_TEXT;
}

/**
 * @param {any} ctx - 宿主上下文。
 * @param {import('../index.js').Config} [config] - 插件配置；字段、默认值与 GUI 投影以
 *   `lib/index.js` 的 `Config` 为唯一真源。`apply` 里统一用 `readFlag` / `readString` /
 *   `readArray` 解包 Loader 的 volatile 引用，不直接读 `config.x`。
 */
