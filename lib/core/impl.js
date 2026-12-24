// 工作区状态 / 写日志 / 扫描 / 判定辅助 —— core/impl.js（从 lib/index.js 拆出）
import { randomUUID, createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, normalizeUserText, DEFAULT_LIMIT, MAX_LIMIT } from '../query.js';
import { idFor, SCHEMA_VERSION } from './ids.js';
import { indexLinks, indexWorkspaceFiles, resolveTarget, findInLinks, findBareSuspects, renderOut, renderOutFile, renderIn, tallyBareLogRefs } from '../links.js';
import { planPromotion, VOCAB_HEADER } from '../projects.js';
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab } from '../../assets/log-parse.mjs';
import { WRITE_TOOLS, SHELL_TOOLS, SHELL_WRITE_HINTS, SHELL_WRITE_RE, SHELL_DSH_PLUGIN_WRITE_RE, SHELL_DOTNET_WRITE_RE, SHELL_OUTFILE_RE, DSH_ENV_DIR_RE, stripQuoted, stripHereString, SHELL_REDIRECT_RE, TEMP_PATH_RE, escapeRegExp, TEMP_ROOTS, TEMP_ROOT_ALT, TEMP_ROOT_RE, TEMP_SEGMENT_RE, ABS_PATH_RE, onlyTouchesTemp, looksLikeShellWrite, isEnvMutation, LOG_PATH_RE, SKIP_RE } from './detection.js';

import { localDate } from './messages.js';
import { DATE_FILE_RE, DISMISS_DAYS, GENERATOR_DIR, INDEX_FILE, INDEX_SCRIPT, LOG_DIR, STATE_FILE, VERSION_FILE, WORKSPACE_CONFIG_FILE, WORKSPACE_CONFIG_VERSION, annalsVersionStampJson, readPkgVersion, flatLogRel, generatorRelB, generatorRelF, isV2Workspace, logFileAbs, logFileRel, writeLogRel } from './paths.js';
import { SYSTEM_ASSETS, PERSONA_SIMPLE_TEXT, PERSONA_TEXT, readAsset } from './resources.js';
// ============================================================================
// 工作区状态：读、写、判定
// ============================================================================

/**
 * 记一条埋点到 `<工作区>\日志\annals-probe.jsonl`。
 *
 * 为什么要埋点：这次加的是「装门」（给模型一个查历史的入口），但门装上了不等于
 * 有人推。两周后要判断这扇门值不值得留，只能靠数据 —— 而「模型有没有调用」这件事
 * 模型自己说不准（事后自述都是编的），只有工具执行时记下来才算数。
 *
 * 埋点什么：只记「调了没、查了什么词、返回几条」。**不记内容、不记结果** ——
 * 这个文件是为了回答「门有没有人推」，不是为了攒语料。
 *
 * 失败一律吞掉：埋点是附加物，坏了不能影响检索本身。
 *
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {object} record - 要记的内容。
 */
export function recordProbe(ctx, cwd, record) {
  try {
    const dir = join(cwd, LOG_DIR);
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`;
    appendFileSync(join(dir, 'annals-probe.jsonl'), line, 'utf8');
  } catch (error) {
    ctx?.logger?.debug?.(`annals: 埋点写入失败（忽略）：${String(error)}`);
  }
}

/**
 * 记一条「对照埋点」：同一轮里模型自己编的查询 vs 用户原话，各查到什么。
 *
 * 要回答的问题只有一个：**换输入源到底有没有收益**。单看任何一边都不算数 ——
 * 模型词查得准可能只是运气，原话查得准也可能只是词更长。真正有信息量的是
 * `agree`：两边 top1 是不是同一条。若一直是 true，换不换都到同一处，这个方向
 * 就该放弃；若模型词频频落空而原话能命中，才值得换。
 *
 * 为什么记到 `日志\annals-probe.jsonl` 而不是日志正文里：`loadLogs` 只读
 * `日志\YYYY-MM-DD.md`，jsonl 不在检索范围内；把查询原文抄进日志正文等于
 * 改写下一次回测里每个 token 的 idf —— 这正是 `2026-10-26` 那两条记录干过的事，
 * `要重启吗` 的 idf 被自己写下的日志从 0 抬到 0.8696，整轮回测作废。
 *
 * 失败一律吞掉：埋点是附加物，坏了不能影响检索本身。
 *
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {{query: string, result: object, entries: object[], userText: string}} input
 *   模型查询、它的检索结果、全库条目、本轮用户原话。
 */
export function recordComparison(ctx, cwd, { query, result, entries, userText }) {
  try {
    const clean = normalizeUserText(userText);
    if (clean === '') return;
    // 原话和查询一模一样就没什么可对照的（模型直接照抄了用户的话）。
    if (clean.toLowerCase() === String(query ?? '').toLowerCase()) return;
    if (!Array.isArray(entries) || entries.length === 0) return;

    const userResult = searchLogs(entries, clean, DEFAULT_LIMIT);
    const keyOf = (hit) => (hit === undefined ? undefined : `${hit.date}#${hit.num}`);
    const queryTop = result.hits[0];
    const userTop = userResult.hits[0];
    const queryTopKey = keyOf(queryTop);
    const agree = queryTopKey !== undefined && queryTopKey === keyOf(userTop);
    // 模型词的 top1 在原话结果里排第几 —— 越小说明两边越接近。
    const rank = queryTopKey === undefined
      ? -1
      : userResult.hits.findIndex((h) => keyOf(h) === queryTopKey);

    recordProbe(ctx, cwd, {
      tool: 'probe-compare',
      query,
      queryHits: result.hits.length,
      // 只记定位与分数，不记标题 —— 标题里常含查询词，攒多了又是新的自指。
      queryTop: queryTop === undefined
        ? null
        : { date: queryTop.date, num: queryTop.num, score: Number(queryTop.score.toFixed(4)) },
      userText: clean,
      userHits: userResult.hits.length,
      userTop: userTop === undefined
        ? null
        : { date: userTop.date, num: userTop.num, score: Number(userTop.score.toFixed(4)) },
      agree,
      queryTopRankInUser: rank < 0 ? null : rank + 1,
    });
  } catch (error) {
    ctx?.logger?.debug?.(`annals: 对照埋点写入失败（忽略）：${String(error)}`);
  }
}

/**
 * 读状态文件；不存在或损坏都返回 undefined（损坏不等于拒绝，仍会询问一次）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @returns {Promise<{state?: string, at?: string} | undefined>} 解析后的状态对象。
 */
export async function readStateFile(ctx, cwd) {
  try {
    const target = await ctx.fs.resolve(STATE_FILE, { cwd });
    if ((await ctx.fs.stat(target)) === undefined) return undefined;
    const parsed = JSON.parse(await ctx.fs.readText(target));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ============================================================================
// 工作区级配置（忽略清单）
// ============================================================================

/**
 * 空配置。文件不存在、读不懂、字段类型不对，都退回它 —— 不阻断日志系统。
 * @returns {{version: number, ignoreDirs: string[], dismissed: Record<string, string>}}
 */
export function emptyWorkspaceConfig() {
  return { version: WORKSPACE_CONFIG_VERSION, ignoreDirs: [], dismissed: {} };
}

/**
 * 规范化一个忽略目录名。
 *
 * 只接受**工作区内相对路径**（统一成正斜杠）：绝对路径、盘符、`.`、`..`
 * 一律拒绝 —— 忽略清单是「工作区内的目录」，不是「整台机器的目录」。
 * `日志` 也拒绝：忽略它等于把日志系统自己排除在监控之外。
 *
 * @param {unknown} value - 用户/模型给的原始值。
 * @returns {string | undefined} 规范名；不合法时 undefined。
 */
export function normalizeIgnoreDir(value) {
  if (typeof value !== 'string') return undefined;
  const dir = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (dir === '' || dir === '.' || dir === '..') return undefined;
  if (dir.startsWith('/') || /^[A-Za-z]:/.test(dir)) return undefined;
  if (dir.split('/').some((part) => part === '' || part === '.' || part === '..')) return undefined;
  if (dir === LOG_DIR || dir.startsWith(`${LOG_DIR}/`)) return undefined;
  return dir;
}

/**
 * 规范化整个忽略清单：逐项校验 + 去重（Windows 不区分大小写，按小写判重）。
 * @param {unknown} values - 原始数组。
 * @returns {string[]} 合法项，保持原顺序。
 */
export function normalizeIgnoreDirs(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  const seen = new Set();
  for (const value of values) {
    const dir = normalizeIgnoreDir(value);
    if (dir === undefined) continue;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * 规范化 dismissed 表：键必须是合法目录名，值必须是可解析的时间。
 * @param {unknown} value - 原始对象。
 * @returns {Record<string, string>}
 */
export function normalizeDismissed(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [key, at] of Object.entries(value)) {
    const dir = normalizeIgnoreDir(key);
    if (dir === undefined) continue;
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) continue;
    out[dir] = at;
  }
  return out;
}

/**
 * 把任意 JSON 值收敛成工作区配置。多出来的字段直接丢掉。
 * @param {unknown} parsed - `JSON.parse` 的结果。
 * @returns {{version: number, ignoreDirs: string[], dismissed: Record<string, string>}}
 */
export function workspaceConfigFromParsed(parsed) {
  const base = emptyWorkspaceConfig();
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return base;
  return {
    version: WORKSPACE_CONFIG_VERSION,
    ignoreDirs: normalizeIgnoreDirs(parsed.ignoreDirs),
    dismissed: normalizeDismissed(parsed.dismissed),
  };
}

/**
 * 同步读工作区配置 —— 只给 `snapshotWorkspaceStamp()` 用（快照是同步的）。
 * 工具和轮尾判定请用异步版 `readWorkspaceConfig()`，它能区分「文件不存在」和「文件损坏」。
 *
 * @param {string} cwd - 工作区根。
 * @returns {{version: number, ignoreDirs: string[], dismissed: Record<string, string>}}
 */
export function readWorkspaceConfigSync(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return emptyWorkspaceConfig();
  try {
    return workspaceConfigFromParsed(JSON.parse(readFileSync(join(cwd, WORKSPACE_CONFIG_FILE), 'utf8')));
  } catch {
    return emptyWorkspaceConfig();
  }
}

/**
 * 读工作区配置。文件不存在或损坏都返回空清单，但用 `exists` / `corrupt` 标出来，
 * 供 `annals_ignore` 的 list/scan 提示「配置读不懂，先按空清单算」。
 *
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @returns {Promise<{version: number, ignoreDirs: string[], dismissed: Record<string, string>, exists: boolean, corrupt: boolean}>}
 */
export async function readWorkspaceConfig(ctx, cwd) {
  const empty = { ...emptyWorkspaceConfig(), exists: false, corrupt: false };
  try {
    const target = await ctx.fs.resolve(WORKSPACE_CONFIG_FILE, { cwd });
    if ((await ctx.fs.stat(target)) === undefined) return empty;
    try {
      return {
        ...workspaceConfigFromParsed(JSON.parse(await ctx.fs.readText(target))),
        exists: true,
        corrupt: false,
      };
    } catch {
      return { ...emptyWorkspaceConfig(), exists: true, corrupt: true };
    }
  } catch {
    return empty;
  }
}

/**
 * 写工作区配置（自动建 `.dsh\` 目录）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {object} config - 待写配置。
 * @param {object} [policy] - `SandboxExecutionPolicy`。
 * @returns {Promise<object>} 实际写下去的负载。
 */
export async function writeWorkspaceConfig(ctx, cwd, config, policy) {
  const target = await ctx.fs.resolve(WORKSPACE_CONFIG_FILE, { cwd });
  const payload = workspaceConfigFromParsed(config);
  await ctx.fs.writeText(target, JSON.stringify(payload, null, 2) + '\n', undefined, undefined, policy);
  return payload;
}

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
 * 写状态文件（自动建 `.dsh\` 目录）。
 * @param {any} ctx - 宿主上下文。
 * @param {string} cwd - 工作区根。
 * @param {'enabled' | 'declined'} state - 三态里的两个决定态。
 * @param {object} [policy] - `SandboxExecutionPolicy`；省略则后端用默认策略。
 * @returns {Promise<object>} 写下去的负载。
 */
export async function writeStateFile(ctx, cwd, state, policy) {
  const target = await ctx.fs.resolve(STATE_FILE, { cwd });
  const payload = { version: 1, state, at: new Date().toISOString(), workspace: cwd };
  await ctx.fs.writeText(target, JSON.stringify(payload, null, 2) + '\n', undefined, undefined, policy);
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
  await ctx.fs.writeText(target, content, undefined, undefined, policy);
  created.push(relPath);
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
    for (const a of SYSTEM_ASSETS) {
      const rel = a.dest(cwd);
      const target = await ctx.fs.resolve(rel, { cwd });
      await ctx.fs.writeText(target, readAsset(a.name), undefined, undefined, policy);
      files.push(rel);
    }
    const next = { ...stamp, schema: SCHEMA_VERSION, generator: cur, assetsHash, assetsUpdatedAt: new Date().toISOString() };
    await ctx.fs.writeText(stampTarget, JSON.stringify(next, null, 2) + String.fromCharCode(10), undefined, undefined, policy);
    return { refreshed: true, files };
  } catch {
    return { refreshed: false };
  }
}
export async function runShell(ctx, command, workdir, policy) {
  const spec = ctx.shell.resolve({ command, workdir, sandboxPolicy: policy });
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

  // 默认即按月布局（布局 v2）：先落版本戳，其后 logFileRel/generatorRel 走按月路径。
  await ensureFile(ctx, cwd, `${LOG_DIR}/${VERSION_FILE}`, annalsVersionStampJson(), created, kept, policy);
  for (const a of SYSTEM_ASSETS) {
    await ensureFile(ctx, cwd, a.dest(cwd), a.source, created, kept, policy);
  }
  await ensureAssetsFresh(ctx, cwd, policy); // 老工作区重跑 init：把落后资产刷到当前插件版本
  await ensureFile(ctx, cwd, `${logFileRel(cwd, today)}`, `# ${today}\n`, created, kept, policy);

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
  lines.push('', '下一步：干完活后按 annals 技能写 `日志\\YYYY-MM\\YYYY-MM-DD.md`。开了 `annals_write` 的话一次调用就写条目、跑生成器、提交当日文件（`commit:false` 可只写不提交）；手动写才需要自己 `node 日志\\_生成器\\build-index.mjs` 再 `git commit`。');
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
    const probe = `${head}${NL}${NL}${composeEntryBlock({ num: 1, time, tier: 'A', date: today, title, body, items })}${NL}`;
    const pe = parseLog(probe).entries.find((e) => e.num === 1);
    const chars = pe ? pe.chars : 0;
    const tier = tierOf(chars);
    const candidate = `${head}${NL}${NL}${composeEntryBlock({ num: 1, time, tier, date: today, title, body, items })}${NL}`;
    await ctx.fs.writeText(todayTarget, candidate.split(NL).join(CRLF), undefined, undefined, policy);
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
 * 拼一条日志正文块（**LF** 文本，末尾不带换行）。
 *
 * 骨架六行：条目行 / 空行 / 正文段 / 空行 / 子项…（子项之间不空行）。
 * 缩进宽度 W = 编号位数 + 2 —— 与 build-index.mjs 的校验口径逐字对齐
 * （它按 `hit[1].length + 2` 判缩进，这里必须一样，否则工具写出来的就是 FAIL）。
 *
 * @param {{num:number, time:string, tier:string, project?:string, title:string, body:string, items?:string[]}} e
 * @returns {string}
 */
export function composeEntryBlock({ num, time, tier, project = '', ref = [], supersedes = [], date, id, title, body, items = [] }) {
  const w = String(num).length + 2;
  const pad = ' '.repeat(w);
  const refFields = (Array.isArray(ref) ? ref : []).map((v) => `[ref=${v}]`).join('');
  const supFields = (Array.isArray(supersedes) ? supersedes : []).map((v) => `[supersedes=${v}]`).join('');
  const projField = project ? `[project=${project}]` : '';
  const entryId = id !== undefined && id !== null && String(id) !== '' ? String(id) : idFor(date, num, title);
  // v3（2026-12 结构层改造）：条目行带 [fmt=v3]，正文改为自由 Markdown ——
  // 不再写 `正文：` 前缀、不再逐行分 body/item/fence。正文行仍缩进 pad（避免被当成
  // 顶层条目）；子项用 `- `（Markdown 列表）。存量 v2 条目不受影响（双读）。
  const lines = [`${num}. [id=${entryId}] [time=${time}][tier=${tier}][fmt=v3]${projField}${refFields}${supFields}`, '', `${pad}**${title}**`, '', `${pad}${body}`];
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
    if (existed) await ctx.fs.writeText(target, original, undefined, undefined, policy);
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
  const safeTitle = String(title).replace(/["`]/g, "'").slice(0, 60);
  const message = `docs: ${date} ${safeTitle}`.trim();
  const add = await runShell(ctx, `git add -- "${fileRel}"`, workdir, policy);
  if (add?.exitCode !== 0) {
    const err = [add?.stderr?.text, add?.stdout?.text].filter(Boolean).join('\n').trim();
    return { ok: false, error: err || `git add exit ${add?.exitCode ?? 'null'}` };
  }
  const commit = await runShell(ctx, `git commit -m "${message}" -- "${fileRel}"`, workdir, policy);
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
  const safeTitle = String(title).replace(/["`]/g, "'").slice(0, 60);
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
  const commit = await runShell(ctx, `git commit -m "${message}"`, logDirAbs, policy);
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
 * annals_write 提交成功后顺手跑一次项目键晋升（Tier A）。
 *
 * 只在工作区已有 `日志\_项目词表.md` 时生效 —— 没有词表 = 项目键功能没启用，零副作用。
 * 晋升无状态、幂等：每轮扫全库日志现算，不落候选文件；词表变动单独 git 提交、可 revert。
 *
 * @returns {Promise<string|null>} 有变动则返回一句报告，否则 null。
 */
export async function promoteProjects(ctx, cwd, policy, date) {
  const vocabAbs = join(cwd, LOG_DIR, '_项目词表.md');
  if (!existsSync(vocabAbs)) return null;

  let vocabText = '';
  try {
    vocabText = readFileSync(vocabAbs, 'utf8');
  } catch {
    return null;
  }

  // 扫全库日志，收集「未归类」条目的标题与日期。
  const records = [];
  let names = [];
  try {
    names = readdirSync(join(cwd, LOG_DIR));
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) continue;
    let text;
    try {
      text = readFileSync(join(cwd, LOG_DIR, name), 'utf8');
    } catch {
      continue;
    }
    const { entries } = parseLog(text);
    const d = name.slice(0, 10);
    for (const e of entries) records.push({ date: d, title: e.title, project: e.project });
  }

  const plan = planPromotion({ records, vocabText, cap: 12 });
  if (plan.adds.length === 0) return plan.warnings.length ? `项目键：${plan.warnings.join('；')}` : null;

  // 追加新行（保留用户原有表头/内容），再单独提交词表文件。
  let text = vocabText;
  if (text.length > 0 && !text.endsWith('\n')) text += '\n';
  for (const a of plan.adds) text += `| ${a.key} |  | 自动晋升 |\n`;
  try {
    writeFileSync(vocabAbs, text, 'utf8');
  } catch (error) {
    return `⚠ 项目键晋升写词表失败：${String(error)}`;
  }

  const keys = plan.adds.map((a) => a.key).join('、');
  try {
    const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
    const ownRepo = existsSync(join(logDirAbs, '.git'));
    const workdir = ownRepo ? logDirAbs : cwd;
    const fileRel = ownRepo ? '_项目词表.md' : `${LOG_DIR}/_项目词表.md`;
    const safe = `docs: ${date} 晋升项目键 ${keys}`.replace(/["`]/g, "'").slice(0, 80);
    const add = await runShell(ctx, `git add -- "${fileRel}"`, workdir, policy);
    const commit = await runShell(ctx, `git commit -m "${safe}" -- "${fileRel}"`, workdir, policy);
    const ok = add?.exitCode === 0 && commit?.exitCode === 0;
    return `项目键已晋升：${keys}（写入 _项目词表.md${ok ? '，已提交' : '，提交未成功，请手动提交'}）`;
  } catch (error) {
    return `项目键已晋升：${keys}（已写 _项目词表.md，提交出错：${String(error)}）`;
  }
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
 * @returns {Promise<string>} 给人看的报告。
 */
export async function writeLogEntry(ctx, cwd, session, args = {}) {
  const policy = resolveWorkspacePolicy(ctx, session);

  const date = String(args.date ?? '').trim() || localDate();
  if (!isRealDate(date)) throw new Error(`date 不是合法日期（要 YYYY-MM-DD 且真实存在）：${date}`);
  const time = String(args.time ?? '').trim() || localTime();
  if (!TIME_SHAPE.test(time)) throw new Error(`time 必须是零填充的 HH:MM:SS（先跑 \`date +%H:%M:%S\` 取真实值）：${time}`);

  const title = String(args.title ?? '').trim();
  if (!title) throw new Error('title 不能为空');
  if (/[\r\n]/.test(title)) throw new Error('title 只能一行；需要分段请用 items');
  if (title.includes('**')) throw new Error('title 里不要写 `**`（会截断条目行语法），加粗由工具负责');

  const body = String(args.body ?? '').trim();
  if (!body) throw new Error('body 不能为空');
  if (/[\r\n]/.test(body)) throw new Error('body 只能是一行；要分段请拆成 items');

  const rawItems = args.items === undefined || args.items === null ? [] : args.items;
  if (!Array.isArray(rawItems)) throw new Error('items 必须是字符串数组');
  const items = rawItems.map((value, i) => {
    const s = String(value).trim();
    if (!s) throw new Error(`items[${i}] 为空`);
    if (/[\r\n]/.test(s)) throw new Error(`items[${i}] 含换行；每一项只放一行`);
    return s;
  });

  const project = String(args.project ?? '').trim();
  if (/[[\]\r\n]/.test(project)) throw new Error('project 只写键名：不含方括号或换行');

  // 多值元数据键 ref / supersedes：数组，去重保序，禁方括号与换行。
  const normMulti = (name) => {
    const raw = args[name] === undefined || args[name] === null ? [] : args[name];
    if (!Array.isArray(raw)) throw new Error(`${name} 必须是字符串数组`);
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const s = String(raw[i]).trim();
      if (!s) throw new Error(`${name}[${i}] 为空`);
      if (/[[\]\r\n]/.test(s)) throw new Error(`${name}[${i}] 不含方括号或换行`);
      if (!out.includes(s)) out.push(s);
    }
    return out;
  };
  const refList = normMulti('ref');
  const supersedeList = normMulti('supersedes');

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
    } else if (date !== localDate()) {
      throw new Error(`历史日期 ${date} 的日志文件不存在（${relPath}）—— 不凭空补写过去的日志`);
    }

    const lfOriginal = exists ? String(original).replace(/\r\n?/g, '\n') : `# ${date}\n`;
    const firstLine = lfOriginal.split('\n')[0].trim();
    if (exists && firstLine !== `# ${date}`) {
      throw new Error(`${relPath} 首行是「${firstLine}」，与日期 ${date} 不符（首行必须是 \`# ${date}\`）`);
    }

    // 取现有最后编号 + 1。
    const parsed = parseLog(exists ? original : `# ${date}\n`);
    let lastNum = 0;
    for (const e of parsed.entries) lastNum = Math.max(lastNum, e.num);
    num = lastNum + 1;

    // 去掉文末空行，保证条目之间恰好一个空行（item→entry / body→entry 规则）。
    const headLines = lfOriginal.split('\n');
    while (headLines.length > 0 && headLines[headLines.length - 1] === '') headLines.pop();
    const head = headLines.join('\n');

    // 先按实际内容算档位：tier 字段只是占位，不影响字符统计（parseLog 不计骨架）。
    const probeBlock = composeEntryBlock({ num, time, tier: 'A', project, ref: refList, supersedes: supersedeList, date, title, body, items });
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

    const block = composeEntryBlock({ num, time, tier: calcTier, project, ref: refList, supersedes: supersedeList, date, title, body, items });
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

    try { await ensureAssetsFresh(ctx, cwd, policy); } catch { /* 刷新失败不阻断写日志 */ }
    if (relPath === writeLogRel(cwd, date)) { try { mkdirSync(join(cwd, LOG_DIR, String(date).slice(0, 7)), { recursive: true }); } catch { /* ignore */ } }

    const expected = exists ? { kind: 'replaceIfVersion', version: info.version } : { kind: 'createIfAbsent' };
    try {
      await ctx.fs.writeText(target, candidate.replace(/\n/g, '\r\n'), expected, undefined, policy);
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

  const lines = [
    `✓ 已写入 ${relPath} 第 ${num} 条（${calcTier} 档，${chars} 字，time=${time}）。`,
    '索引已由 build-index 重新生成。',
  ];
  const warns = extractWarns(result?.stdout?.text);
  if (warns) lines.push('', warns);
  if (args.commit === false) {
    lines.push('', '下一步：`git diff` 看一眼，确认后自己 commit（本次传了 commit:false，工具没提交）。');
  } else {
    const cr = await commitLogChanges(ctx, cwd, date, title, policy);
    if (cr.ok) {
      const n = cr.files || 0;
      const extra = n > 1 ? `，含生成器自动修复的其它文件，共 ${n} 个` : '';
      lines.push('', `已提交${cr.hash ? ` ${cr.hash}` : ''}（${cr.dir === LOG_DIR ? '日志仓库' : '工作区仓库'}${extra}）。`);
    } else {
      lines.push('', `⚠ 提交失败：${cr.error}`, '本条已写入并通过生成器校验，未回滚；请手动 `git add` / `git commit`。');
    }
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

/**
 * 整目录跳过：**只为 `.git` 一个**。
 *
 * 这不是性能取舍，是判据正确性 —— `git status` / `git add` 会重写
 * `.git\index`（实测：把已跟踪文件的 mtime 推后 1 秒、内容一字不动，
 * `git status --porcelain` 仍返回空，但 `.git\index` 的 mtime 被改写了）。
 * 不跳过它，插件自己或模型跑的任何 git 命令都会被算成「改了工作区」。
 *
 * `node_modules` 等重目录**不在这里**：用户明确说先不管，等有人反映再加。
 */
export const SCAN_SKIP_DIRS = new Set(['.git']);

/**
 * 插件**自己写**的状态文件（工作区相对路径，正斜杠），整区快照要跳过。
 *
 * 与 `.git` 同一个道理，只是方向反过来：`git` 是外部工具顺手改的，
 * 这两个是插件自己每轮可能改的。不跳过就会出现**自指误报** ——
 * 实测 2026-10-25 18:46：调一次 `annals_query` 会往
 * `日志\annals-probe.jsonl` 追加一行，轮尾快照因此判「工作区改过」，
 * 于是当场催「你改过文件但还没写今天的日志」。而那一轮只做了一次只读检索，
 * 什么都没改。
 *
 * 危害不只是多一条提醒：它把「用这个工具」和「被催写日志」绑在了一起 ——
 * 查得越多，被催得越勤。这正好打在本工具要治的病上（检索意愿本来就低）。
 *
 * 只列这几个文件，**不整个跳过 `.dsh\`** —— 用户或模型可能在
 * `.dsh\skills\` 等子目录里干正事，那些改动该照常算数。
 *
 * `.dsh\annals.json` 也在这里：它是本插件的忽略清单配置，用户自己改它
 * （比如手动编辑）不该被算成「这轮改了工作区」。
 */
export const OWN_STATE_FILES = new Set([STATE_FILE, '日志/annals-probe.jsonl', WORKSPACE_CONFIG_FILE]);

/** 扫描上限：超过就放弃整区快照，退回关键词判定。防超大目录白烧时间。 */
export const SCAN_FILE_LIMIT = 20000;

/**
 * 给工作区拍一张「文件绝对路径 → 时间戳+大小」的快照。
 *
 * 为什么用整区快照而不是猜命令：命令串是文本，路径与语法混在一起
 * （`cd X; rm a.txt`、`Copy-Item A B`、`node -e "...writeFileSync"`），
 * 永远猜不全。而「这一轮工作区到底变没变」有客观答案 —— 拍两次快照对比即可，
 * 且一次性同时抓住**改动 / 新建 / 删除**三种情况。
 *
 * 不跟随符号链接（`Dirent.isDirectory()` 对链接返回 false），避免环。
 * 读不到的子目录跳过，不让一个权限错误毁掉整次快照。
 *
 * `ignoreDirs` 里的目录整棵跳过 —— 这是「别的插件自动写记忆库」那类误报的出口。
 * 省略参数时现读工作区配置；显式传 `[]` 表示本次不忽略任何目录（测试用）。
 *
 * @param {string} cwd - 工作区根。
 * @param {string[]} [ignoreDirs] - 忽略目录清单；省略则读 `.dsh\annals.json`。
 * @returns {Map<string, string> | undefined} 快照；拿不到或超限时 undefined。
 */
export function snapshotWorkspaceStamp(cwd, ignoreDirs) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined;
  const out = new Map();
  const ignored = normalizeIgnoreDirs(
    ignoreDirs === undefined ? readWorkspaceConfigSync(cwd).ignoreDirs : ignoreDirs,
  );

  /** @returns {boolean} false 表示超限，中止整次扫描。 */
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(cwd, full).split(sep).join('/');
      // 忽略目录整棵跳过：目录自身和它下面的一切。
      if (ignored.length > 0 && isUnderIgnored(rel, ignored)) continue;
      if (entry.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(entry.name)) continue;
        if (walk(full) === false) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      // 插件自己的状态文件不算工作区改动 —— 否则「调一次工具」就制造一次误报。
      if (OWN_STATE_FILES.has(rel)) continue;
      try {
        const stat = statSync(full);
        out.set(full, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        continue;
      }
      if (out.size > SCAN_FILE_LIMIT) return false;
    }
    return true;
  };

  if (walk(cwd) === false) return undefined;
  return out;
}

/**
 * 比对轮首与轮尾的工作区快照，返回**具体变化路径**。
 *
 * 一次循环同时覆盖三种变化：改过（戳不同）、新建（`before` 里没有）、
 * 删除（`before` 有、`after` 里 `get()` 得到 undefined，同样不等）。
 *
 * @param {Map<string, string> | undefined} before - 轮首快照。
 * @param {Map<string, string> | undefined} after - 轮尾快照。
 * @param {{cwd?: string, ignoreDirs?: string[]}} [options] - 传入时把忽略目录里的路径
 *   从两侧都滤掉。加忽略清单的那一轮，轮首快照里还有那些文件、轮尾已经跳过它们，
 *   不滤就会把「刚被忽略」误判成「一批文件被删」。
 * @returns {string[] | undefined} 变化文件的绝对路径；无法判定时 undefined。
 */
export function workspaceChangedPaths(before, after, options = {}) {
  if (before === undefined || after === undefined) return undefined;
  const { cwd, ignoreDirs } = options;
  const ignored = cwd !== undefined && Array.isArray(ignoreDirs) ? normalizeIgnoreDirs(ignoreDirs) : [];
  const keep = (path) => {
    if (ignored.length === 0) return true;
    const rel = toWorkspaceRel(cwd, path);
    return rel === '' || !isUnderIgnored(rel, ignored);
  };
  const out = [];
  for (const [path, stamp] of after) {
    if (before.get(path) !== stamp && keep(path)) out.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path) && keep(path)) out.push(path);
  }
  return out;
}

/**
 * 比对轮首与轮尾的工作区快照。
 *
 * @param {Map<string, string> | undefined} before - 轮首快照。
 * @param {Map<string, string> | undefined} after - 轮尾快照。
 * @returns {boolean | undefined} true=有变化，false=一字未动，undefined=无法判定。
 */
export function workspaceChangedSince(before, after) {
  const paths = workspaceChangedPaths(before, after);
  return paths === undefined ? undefined : paths.length > 0;
}

/**
 * 把绝对路径收敛成工作区相对路径（正斜杠）；工作区外返回空串。
 * @param {string} cwd - 工作区根。
 * @param {string} absPath - 绝对路径。
 * @returns {string}
 */
export function toWorkspaceRel(cwd, absPath) {
  try {
    const rel = relative(cwd, absPath);
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return '';
    return rel.split(sep).join('/');
  } catch {
    return '';
  }
}

/**
 * 把「变化路径」按一级目录聚合，并剔除**有明确归属**的那些。
 *
 * 有归属的四种：本轮 `write`/`edit` 写过的（`writtenPaths`）、shell 命令点名的
 * （`pathStamps`）、官方清单里的（`officialFiles`）、插件自己的状态文件和 `日志\`。
 * 剩下的才是「像是别的插件在自动写」的候选。
 *
 * 根目录下的散文件不归属任何一级目录，直接忽略 —— 自动发现只按目录聚合。
 *
 * @param {string[] | undefined} changedPaths - `workspaceChangedPaths()` 的结果。
 * @param {string} cwd - 工作区根。
 * @param {{writtenPaths?: Set<string>, pathStamps?: Map<string, unknown>, officialFiles?: string[]}} [evidence]
 * @returns {Map<string, number>} 一级目录 → 无归因变化文件数。
 */
export function classifyUnattributed(changedPaths, cwd, evidence = {}) {
  const result = new Map();
  if (!Array.isArray(changedPaths) || typeof cwd !== 'string') return result;
  const { writtenPaths, pathStamps, officialFiles } = evidence;
  const written = new Set([...(writtenPaths instanceof Set ? writtenPaths : [])].map((p) => String(p).toLowerCase()));
  const named = new Set([...(pathStamps instanceof Map ? pathStamps.keys() : [])].map((p) => String(p).toLowerCase()));
  const official = new Set(
    (Array.isArray(officialFiles) ? officialFiles : [])
      .map((path) => {
        const value = String(path);
        return isAbsolute(value) ? value.toLowerCase() : toWorkspaceRel(cwd, join(cwd, value)).toLowerCase();
      })
      .filter((path) => path !== ''),
  );

  for (const absPath of changedPaths) {
    const rel = toWorkspaceRel(cwd, absPath);
    if (rel === '') continue;
    if (OWN_STATE_FILES.has(rel)) continue;
    if (rel === WORKSPACE_CONFIG_FILE) continue;
    if (rel === LOG_DIR || rel.startsWith(`${LOG_DIR}/`)) continue;
    const lowerAbs = String(absPath).toLowerCase();
    if (written.has(lowerAbs) || named.has(lowerAbs) || official.has(lowerAbs)) continue;
    if (!rel.includes('/')) continue;
    const top = rel.split('/')[0];
    result.set(top, (result.get(top) ?? 0) + 1);
  }
  return result;
}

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

/**
 * 取某个目录的 dismiss 时间（大小写不敏感）。
 * @param {object} config - 工作区配置。
 * @param {string} dir - 目录名。
 * @returns {string | undefined}
 */
export function dismissedAt(config, dir) {
  const key = dir.toLowerCase();
  for (const [name, at] of Object.entries(config?.dismissed ?? {})) {
    if (name.toLowerCase() === key) return at;
  }
  return undefined;
}

/**
 * 这个目录是否还在「7 天不再提示」的窗口内。
 * @param {object} config - 工作区配置。
 * @param {string} dir - 目录名。
 * @param {number} [now] - 当前时间，测试注入用。
 * @returns {boolean}
 */
export function isDismissed(config, dir, now = Date.now()) {
  const at = dismissedAt(config, dir);
  if (typeof at !== 'string') return false;
  const ms = Date.parse(at);
  return !Number.isNaN(ms) && now - ms < DISMISS_DAYS * 86400000;
}

/**
 * 更新「无归因变化」的跨轮计数，并挑出本轮该提示的目录。
 *
 * 只在「没写日志」的轮次调用。规则：
 * - 只认**连续两轮**都在变的目录（中间断一轮就重新数）。
 * - 已忽略、7 天内被 dismiss 的目录不参与。
 * - 同一轮最多挑一个；按连续轮数、变化文件数降序，其余排队下一轮。
 *
 * @param {object} state - 会话状态（需含 `unattributed` / `writtenPaths` / `pathStamps`）。
 * @param {string} cwd - 工作区根。
 * @param {string[] | undefined} changedPaths - 本轮变化路径。
 * @param {string[] | undefined} officialFiles - 官方清单里的文件。
 * @param {number} turn - 当前轮次。
 * @param {object} [config] - 工作区配置；省略则现读。
 * @returns {{dir: string, turns: number, files: number} | undefined}
 */
export function updateUnattributedDirs(state, cwd, changedPaths, officialFiles, turn, config) {
  if (!(state.unattributed instanceof Map)) state.unattributed = new Map();
  const resolved = config ?? readWorkspaceConfigSync(cwd);
  const current = new Map(
    changedPaths === undefined
      ? []
      : classifyUnattributed(changedPaths, cwd, {
          writtenPaths: state.writtenPaths,
          pathStamps: state.pathStamps,
          officialFiles,
        }),
  );

  // 先清掉本轮不再变化的目录 —— 「连续」断了就从 1 重新数。
  for (const dir of [...state.unattributed.keys()]) {
    if (!current.has(dir)) state.unattributed.delete(dir);
  }

  let best;
  for (const [dir, fileCount] of current) {
    if (isIgnoredPath(dir, resolved.ignoreDirs)) {
      state.unattributed.delete(dir);
      continue;
    }
    if (isDismissed(resolved, dir)) {
      state.unattributed.delete(dir);
      continue;
    }
    const prev = state.unattributed.get(dir) ?? { count: 0, lastTurn: -1, files: 0, prompted: false };
    const adjacent = prev.lastTurn === turn - 1;
    const entry = {
      count: adjacent ? prev.count + 1 : 1,
      lastTurn: turn,
      files: Math.max(prev.files, fileCount),
      prompted: adjacent ? prev.prompted : false,
    };
    state.unattributed.set(dir, entry);
    if (!entry.prompted && entry.count >= 2) {
      if (best === undefined || entry.count > best.turns || (entry.count === best.turns && fileCount > best.files)) {
        best = { dir, turns: entry.count, files: fileCount };
      }
    }
  }
  return best;
}

/**
 * 一条命令里最多盯几个路径。
 *
 * 防的是 `find C:\ -name x` 这种把整台机器写进命令串的极端形态：
 * 不设上限就变成一次批量 stat，等于把「几乎零成本」变成「一次全盘扫描」。
 * 32 是拍的 —— 正常命令（拷几个文件、写一两个产物）远到不了。
 */
export const PATH_STAMP_LIMIT = 32;
export const HOME_DIR_LOWER = homedir().toLowerCase().replace(/[\\/]+$/, '');

/**
 * 宿主自己在**持续写**的目录（小写路径片段）。
 *
 * 为什么要排除：`byPaths` 的语义是「这条命令点到的路径，轮内变没变」。
 * 它默认「变了 = 是我干的」，这对交付物成立，对宿主自己的状态文件不成立 ——
 * `<家目录>\.dsh\sessions\<会话>\session.v4.jsonl.zstd` 是 DSH **每步都在追加写**的，
 * 只要某一轮的命令里出现过这个路径（哪怕是解压它出来做取证），该轮就必然被判「改过文件」。
 * 不是概率事件，是确定性触发：实测 turn 13 / turn 15 两次误报都是它。
 *
 * 排除只在这一个收集出口做，不动 `looksLikeShellWrite()` 的门控，
 * 也不动 `pathStampsChangedSince()` 的投票语义 —— 那两条是 `f1d99d1` 立的契约
 *（「只投赞成票，永不投否决票」「同一路径只在首次出现时拍基准」），改它们会把
 * 「关键词认不出、但命令里点了名的真写」重新放回盲区（实测 4192 条命令里有 2083 条靠它）。
 */
export const HOST_VOLATILE_SEGMENTS = [
  '\\.dsh\\sessions',
  '\\.dsh\\logs',
  '\\.dsh\\storages',
  '\\.dsh\\attachments',
];

/**
 * 这条路径是不是落在宿主自己持续写的目录里（含目录本身）。
 *
 * 目录本身也要算：`.dsh\sessions` 这一层在会话增删时 mtime 会跳，
 * 盯它同样归不了因 —— 实测 `session-clean` 删过一条会话，
 * 那一刻父目录 mtime 就变了。
 *
 * @param {string} lowerPath - 已小写、已去尾部斜杠的绝对路径。
 * @returns {boolean}
 */
export function isHostVolatilePath(lowerPath) {
  return HOST_VOLATILE_SEGMENTS.some(
    (segment) => lowerPath.endsWith(segment) || lowerPath.includes(`${segment}\\`),
  );
}

/**
 * 这个目标是不是宽到没有信息量 —— 盯它等于盯住一切，变了也说不清是不是自己动的。
 * @param {string} lowerPath - 已转小写、已去尾部斜杠的绝对路径。
 * @returns {boolean}
 */
export function isTooBroadTarget(lowerPath) {
  // 盘符根（`C:` / `C:\`）在调用处已被挡掉，这里兜住不带反斜杠的写法。
  if (/^[a-z]:$/.test(lowerPath)) return true;
  // 家目录本身：整台机器上绝大多数会话文件都在它下面。
  if (lowerPath === HOME_DIR_LOWER) return true;
  // 家目录下的 `.dsh` 根：DSH 的全部运行期状态都在这一层之下。
  return lowerPath === `${HOME_DIR_LOWER}\\.dsh`;
}

/**
 * 从 shell 命令里挑出「值得盯的具体路径」。
 *
 * 为什么需要它：`looksLikeShellWrite()` 是在猜命令**长得像不像写**，
 * 猜不出的命令（`node -e "...writeFileSync('D:\x')"`）一律漏掉。
 * 而命令里点名的绝对路径是**确定的事实** —— 拿它去 stat 就有了第二路证据。
 *
 * 只认绝对路径有三个理由：
 * - 相对路径要靠 cwd 解析，而 cwd 在工作区里 —— 那种情况 `snapshotWorkspaceStamp` 已经管了
 * - 相对路径会命中大量误伤（`node a.js` 里的 `a.js` 不是要写的文件）
 * - 工作区外的东西只能靠绝对路径指名，这是唯一入口
 *
 * 剥临时路径的规则与 `onlyTouchesTemp()` 共用：写临时文件本来就不算改工作区，
 * 盯它只会白 stat 一遍。
 *
 * @param {string} command - 完整命令行。
 * @returns {string[]} 去重后的绝对路径；没有则空数组。
 */
export function collectShellPaths(command) {
  if (typeof command !== 'string' || command.length === 0) return [];
  // here-string 的正文是**数据**不是命令：里面的路径是要写进文件的字面量，不是操作数。
  // 与 onlyTouchesTemp 同一条理由（turn 20 十条误判的主因）。
  const executable = stripHereString(command);
  const stripped = executable.replace(TEMP_SEGMENT_RE, ' ');
  const matches = stripped.match(ABS_PATH_RE);
  if (matches === null) return [];

  const out = [];
  const seen = new Set();
  for (const raw of matches) {
    // 尾巴上可能粘着命令分隔符或逗号（`D:\a.txt;`），那不是路径的一部分。
    const path = raw.replace(/[,;]+$/, '');
    // 盘符根（`C:\`）不是能 stat 的具体目标，盯它等于盯整块盘 —— 直接丢。
    if (/^[A-Za-z]:\\?$/.test(path)) continue;
    // Windows 路径不区分大小写，同一文件换个大小写不该记两份。
    const key = path.toLowerCase();
    // 宿主自己在持续写的目录、宽到没有信息量的目录：变了也归不了因，盯它只会制造误报。
    // 判据落在小写形态上，下面去重也用同一个 key。
    if (isHostVolatilePath(key) || isTooBroadTarget(key.replace(/\\+$/, ''))) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
    if (out.length >= PATH_STAMP_LIMIT) break;
  }
  return out;
}

/**
 * 给一组具体路径拍「时间戳 + 大小」基准。
 *
 * 只做单层 `stat`，**不递归** —— 这与 `snapshotWorkspaceStamp()` 的整区遍历
 * 不是一个量级：几十个路径各一次 stat 在毫秒级，扫几千个文件是几十到几百毫秒。
 * 「不扫描、只点名核对」正是这条路能补工作区外盲区的前提。
 *
 * 不存在的路径记成 `'absent'` 而不是跳过 —— 「本来没有、现在有了」是新建文件，
 * 恰恰最该算成改动。读不到（权限、路径非法）才跳过该条。
 *
 * @param {string[]} paths - 绝对路径列表。
 * @returns {Map<string, string> | undefined} 快照；没有有效路径时 undefined。
 */
export function snapshotPathStamps(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  const out = new Map();
  for (const path of paths) {
    if (typeof path !== 'string' || path.length === 0) continue;
    try {
      const stat = statSync(path);
      out.set(path, `${stat.mtimeMs}:${stat.size}`);
    } catch {
      // ENOENT 等：现在没有，不代表一直不会有。
      out.set(path, 'absent');
    }
  }
  return out.size === 0 ? undefined : out;
}

/**
 * 比对同一组路径的两份快照。
 *
 * 语义与 `workspaceChangedSince()` 一致，只是范围收窄到点名的那些路径：
 * 戳不同（改）、新增路径（建）、消失路径（删）都算 true。
 *
 * 与工作区快照的关键差别在于**它说 false 意味着什么**：
 * 工作区快照说 false 是「整个工作区一件没动」，可以下结论；
 * 这里说 false 只是「我盯的那几处没动」，别处一概没看 ——
 * 所以调用方只能拿它投赞成票，不能用它否决别的证据。见 `agent/turn-stopping` 处。
 *
 * @param {Map<string, string> | undefined} before - 轮内首次记录时的基准。
 * @param {Map<string, string> | undefined} after - 轮尾重拍的快照。
 * @returns {boolean | undefined} true=有点名的路径变了，false=都没变，undefined=无法判定。
 */
export function pathStampsChangedSince(before, after) {
  if (before === undefined || after === undefined) return undefined;
  if (before.size === 0 || after.size === 0) return undefined;
  for (const [path, stamp] of after) {
    if (before.get(path) !== stamp) return true;
  }
  for (const path of before.keys()) {
    if (!after.has(path)) return true;
  }
  return false;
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
 * @param {{enabled?: boolean, skill?: boolean, section?: boolean, persona?: boolean, personaPreset?: string, personaCustoms?: {id: string, name: string, text: string}[], reminder?: boolean, envReminder?: boolean, initTool?: boolean, queryTool?: boolean, linksTool?: boolean, probe?: boolean, skipSubagents?: boolean, disabledPresets?: string[]}} [config]
 *   插件配置。除 probe / persona 默认关闭外，其余默认全开；任何一项都不影响其它项。
 */
