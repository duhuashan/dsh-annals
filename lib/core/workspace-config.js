// 工作区状态与配置 —— core/workspace-config.js
//
// 统一放在日志目录内：
//   `日志/annals.json`     忽略清单 + 会话暂停表（version 2）
//   `日志/log-system.json` 初始化三态（enabled / declined）
// 旧版把这两类文件放在 `.dsh/` 下，读路径会先做一次幂等迁移。
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ASSET_BACKUPS_DIR, INDEX_FILE, LEGACY_ASSET_BACKUPS_DIR, LEGACY_INDEX_FILE,
  LEGACY_SESSION_MUTES_FILE, LEGACY_STATE_FILE, LEGACY_WORKSPACE_CONFIG_FILE,
  LOG_DIR, STATE_FILE, WORKSPACE_CONFIG_FILE, WORKSPACE_CONFIG_VERSION,
} from './paths.js';

/** `日志/.gitignore` 由插件维护的固定条目。 */
export const LOG_GITIGNORE_LINES = Object.freeze([
  '_日志索引.md',
  'annals.json',
  'log-system.json',
  'annals-probe.jsonl',
  'annals-asset-backups/',
]);
const LOG_GITIGNORE_HEADER = '# annals 运行状态与生成物（由 annals 管理）';

function emptyConfig() {
  return { version: WORKSPACE_CONFIG_VERSION, ignoreDirs: [], muted: {} };
}

function normalizeMutedMap(value) {
  const out = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, at] of Object.entries(value)) {
    if (typeof id === 'string' && id.length > 0 && typeof at === 'string') out[id] = at;
  }
  return out;
}

/** 解析 `日志/annals.json` 的文本；未知版本与坏字段按损坏处理，不覆盖原文件。 */
function parseConfigDocument(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  if (parsed.version !== undefined && parsed.version !== 1 && parsed.version !== WORKSPACE_CONFIG_VERSION) return undefined;
  if (parsed.ignoreDirs !== undefined && !Array.isArray(parsed.ignoreDirs)) return undefined;
  if (parsed.muted !== undefined && (parsed.muted === null || typeof parsed.muted !== 'object' || Array.isArray(parsed.muted))) return undefined;
  return {
    version: WORKSPACE_CONFIG_VERSION,
    ignoreDirs: normalizeIgnoreDirs(parsed.ignoreDirs),
    muted: normalizeMutedMap(parsed.muted),
  };
}

function readLegacyJson(file) {
  if (!existsSync(file)) return { exists: false, ok: true, value: undefined };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { exists: true, ok: false };
    return { exists: true, ok: true, value: parsed };
  } catch {
    return { exists: true, ok: false };
  }
}

function writeFileAtomic(target, text) {
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(temp, text, 'utf8');
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* 临时文件可能还没生成 */ }
    throw error;
  }
}

/**
 * 确保日志目录存在（不会创建日志文件）。
 * @param {string} cwd
 * @returns {string} 日志目录绝对路径。
 */
export function ensureLogDir(cwd) {
  const dir = join(cwd, LOG_DIR);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 在日志目录的 `.gitignore` 补上缺失的固定条目，保留用户自己的行。
 * 日志目录不存在时什么都不做。
 * @param {string} cwd
 */
export function ensureLogGitignore(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return;
  const logDir = join(cwd, LOG_DIR);
  if (!existsSync(logDir)) return;
  const target = join(logDir, '.gitignore');
  let raw = '';
  try {
    raw = readFileSync(target, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const existing = new Set(raw.split(/\r?\n/).map((line) => line.trim()));
  const missing = LOG_GITIGNORE_LINES.filter((line) => !existing.has(line));
  if (missing.length === 0) return;
  const prefix = raw.length === 0 || raw.endsWith('\n') ? raw : `${raw}\n`;
  const header = existing.has(LOG_GITIGNORE_HEADER) ? '' : `${LOG_GITIGNORE_HEADER}\n`;
  writeFileSync(target, `${prefix}${header}${missing.join('\n')}\n`, 'utf8');
}

/**
 * 一次性幂等迁移：旧 `.dsh` 状态 → `日志/`。任何新文件都先写成功再删旧文件；
 * 新路径已有配置/状态时以新文件为准，不覆盖、不合并旧文件。
 * 失败吞掉（比如只读工作区），下次读路径还会再试。
 *
 * @param {string} cwd
 * @returns {{migrated: boolean, blocked?: string}}
 */
export function ensureWorkspaceLayout(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return { migrated: false };
  try {
    let changed = false;
    let blocked;

    // 1) 配置 + 会话暂停表合并。只有新配置不存在时才迁旧文件。
    const newConfig = join(cwd, WORKSPACE_CONFIG_FILE);
    if (!existsSync(newConfig)) {
      const oldConfig = readLegacyJson(join(cwd, LEGACY_WORKSPACE_CONFIG_FILE));
      const oldSessions = readLegacyJson(join(cwd, LEGACY_SESSION_MUTES_FILE));
      if (oldConfig.exists || oldSessions.exists) {
        if (!oldConfig.ok || !oldSessions.ok) {
          blocked = 'legacy-config-corrupt';
        } else {
          const payload = {
            version: WORKSPACE_CONFIG_VERSION,
            ignoreDirs: normalizeIgnoreDirs(oldConfig.value?.ignoreDirs),
            muted: normalizeMutedMap(oldSessions.value?.muted),
          };
          ensureLogDir(cwd);
          writeFileAtomic(newConfig, JSON.stringify(payload, null, 2) + '\n');
          const check = parseConfigDocument(readFileSync(newConfig, 'utf8'));
          if (check === undefined) throw new Error('新配置校验失败');
          if (oldConfig.exists) unlinkSync(join(cwd, LEGACY_WORKSPACE_CONFIG_FILE));
          if (oldSessions.exists) unlinkSync(join(cwd, LEGACY_SESSION_MUTES_FILE));
          changed = true;
        }
      }
    }

    // 2) 初始化状态文件：只搬不翻译，保持原 payload。
    const newState = join(cwd, STATE_FILE);
    const oldState = join(cwd, LEGACY_STATE_FILE);
    if (!existsSync(newState) && existsSync(oldState)) {
      const raw = readFileSync(oldState, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        writeFileAtomic(newState, raw);
        unlinkSync(oldState);
        changed = true;
      }
    }

    // 3) 旧备份目录搬进日志目录（同名不覆盖，旧目录空了就删）。
    const oldBackups = join(cwd, LEGACY_ASSET_BACKUPS_DIR);
    if (existsSync(oldBackups)) {
      const newBackups = join(cwd, ASSET_BACKUPS_DIR);
      mkdirSync(newBackups, { recursive: true });
      for (const name of readdirSync(oldBackups)) {
        const src = join(oldBackups, name);
        const dst = join(newBackups, name);
        if (!existsSync(dst)) renameSync(src, dst);
      }
      try { rmdirSync(oldBackups); } catch { /* 有同名冲突时旧目录留着 */ }
    }

    // 4) 根目录旧索引：新位置没有就搬，新位置已有则保留旧文件不覆盖。
    const oldIndex = join(cwd, LEGACY_INDEX_FILE);
    const newIndex = join(cwd, INDEX_FILE);
    if (existsSync(oldIndex) && !existsSync(newIndex)) {
      ensureLogDir(cwd);
      renameSync(oldIndex, newIndex);
      changed = true;
    }

    // 5) 日志目录已有内容时顺手补齐 `.gitignore`。
    ensureLogGitignore(cwd);
    return blocked === undefined ? { migrated: changed } : { migrated: changed, blocked };
  } catch {
    return { migrated: false, blocked: 'migration-failed' };
  }
}

/**
 * 空配置。文件不存在、读不懂、字段类型不对，都退回它 —— 不阻断日志系统。
 * @returns {{version: number, ignoreDirs: string[], muted: Record<string, string>}}
 */
export function emptyWorkspaceConfig() {
  return emptyConfig();
}

/**
 * 规范化一个忽略目录名：只接受工作区内相对路径（统一成正斜杠）。
 * 绝对路径、盘符、`.`、`..` 与 `日志` 一律拒绝。
 * @param {unknown} value
 * @returns {string | undefined}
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
 * 规范化整个忽略清单：逐项校验 + 去重（Windows 不区分大小写）。
 * @param {unknown} values
 * @returns {string[]}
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
 * 把任意 JSON 值收敛成工作区配置；多出来的字段直接丢掉。
 * @param {unknown} parsed
 * @returns {{version: number, ignoreDirs: string[], muted: Record<string, string>}}
 */
export function workspaceConfigFromParsed(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyConfig();
  return {
    version: WORKSPACE_CONFIG_VERSION,
    ignoreDirs: normalizeIgnoreDirs(parsed.ignoreDirs),
    muted: normalizeMutedMap(parsed.muted),
  };
}

/**
 * 读配置文件的详细版（同步，含 exists / corrupt / path）。
 * @param {string} cwd
 * @returns {{version: number, ignoreDirs: string[], muted: Record<string, string>, exists: boolean, corrupt: boolean, path: string}}
 */
export function readWorkspaceConfigFile(cwd) {
  const out = { ...emptyConfig(), exists: false, corrupt: false, path: '' };
  if (typeof cwd !== 'string' || cwd.length === 0) return out;
  ensureWorkspaceLayout(cwd);
  out.path = join(cwd, WORKSPACE_CONFIG_FILE);
  let raw;
  try {
    raw = readFileSync(out.path, 'utf8');
    out.exists = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') out.corrupt = true;
    return out;
  }
  const parsed = parseConfigDocument(raw);
  if (parsed === undefined) {
    out.corrupt = true;
    return out;
  }
  out.version = parsed.version;
  out.ignoreDirs = parsed.ignoreDirs;
  out.muted = parsed.muted;
  return out;
}

/**
 * 同步读合并后的工作区配置（轮尾提醒判定用）。
 * @param {string} cwd
 * @returns {{version: number, ignoreDirs: string[], muted: Record<string, string>}}
 */
export function readWorkspaceConfigSync(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return emptyConfig();
  const doc = readWorkspaceConfigFile(cwd);
  return { version: WORKSPACE_CONFIG_VERSION, ignoreDirs: doc.ignoreDirs, muted: doc.muted };
}

/**
 * 读工作区配置；文件不存在或损坏都返回空清单，但用 `exists` / `corrupt` 标出来。
 * @param {any} _ctx
 * @param {string} cwd
 * @returns {Promise<{version: number, ignoreDirs: string[], muted: Record<string, string>, exists: boolean, corrupt: boolean}>}
 */
export async function readWorkspaceConfig(_ctx, cwd) {
  ensureWorkspaceLayout(cwd);
  const { version, ignoreDirs, muted, exists, corrupt } = readWorkspaceConfigFile(cwd);
  return { version, ignoreDirs, muted, exists, corrupt };
}

/**
 * 写入合并后的配置（同步原子替换）；保留当前文件的暂停表。
 * 文件损坏时抛错且不覆盖；调用方可按需改 `config.muted`（测试/内部用，
 * 会话暂停请走 `setSessionMuted`）。
 * @param {any} _ctx
 * @param {string} cwd
 * @param {{ignoreDirs?: string[], muted?: Record<string, string>}} config
 * @param {object} [_policy]
 * @returns {Promise<{version: number, ignoreDirs: string[], muted: Record<string, string>}>}
 */
export async function writeWorkspaceConfig(_ctx, cwd, config, _policy) {
  const current = readWorkspaceConfigFile(cwd);
  if (current.corrupt) throw new Error(`工作区配置文件损坏：${current.path}（未改动）`);
  const payload = {
    version: WORKSPACE_CONFIG_VERSION,
    ignoreDirs: normalizeIgnoreDirs(config?.ignoreDirs),
    muted: current.exists ? current.muted : normalizeMutedMap(config?.muted),
  };
  ensureLogDir(cwd);
  writeFileAtomic(join(cwd, WORKSPACE_CONFIG_FILE), JSON.stringify(payload, null, 2) + '\n');
  return payload;
}

/**
 * 直接写合并后的配置负载（给会话暂停表用，避免两次读取之间丢字段）。
 * @param {string} cwd
 * @param {string[]} ignoreDirs
 * @param {Record<string, string>} muted
 * @returns {{version: number, ignoreDirs: string[], muted: Record<string, string>}}
 */
export function writeWorkspaceConfigPayload(cwd, ignoreDirs, muted) {
  const payload = {
    version: WORKSPACE_CONFIG_VERSION,
    ignoreDirs: normalizeIgnoreDirs(ignoreDirs),
    muted: normalizeMutedMap(muted),
  };
  ensureLogDir(cwd);
  writeFileAtomic(join(cwd, WORKSPACE_CONFIG_FILE), JSON.stringify(payload, null, 2) + '\n');
  return payload;
}
