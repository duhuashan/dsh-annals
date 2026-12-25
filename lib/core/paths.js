// 路径 / 常量 / 版本戳 —— 从 lib/index.js 拆出（core/paths.js）
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from './ids.js';

export const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 初始化时写进 日志/.annals-version.json 的版本戳（与迁移器同 schema）。 */
export function readPkgVersion() {
  try { return JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}
export function annalsVersionStampJson() {
  return JSON.stringify({ schema: SCHEMA_VERSION, generator: readPkgVersion(), migratedAt: new Date().toISOString() }, null, 2) + String.fromCharCode(10);
}

/** 技能名。与工作区 `.dsh\skills\annals` 同名时，项目源 rank 100 覆盖运行时 rank 250 —— 用户可改。 */
export const SKILL_NAME = 'annals';

/** 技能描述（会出现在 available_skills 目录里，≤500 字符）。 */
export const SKILL_DESCRIPTION =
  '当用户要求记日志、写日志、记录一下、把本次记录写入日志、或当你要往 `日志\\YYYY-MM\\YYYY-MM-DD.md` 写今天的日志、判断某件事该不该记进日志、决定这条记多详细、或问"这个要不要写进日志""日志怎么记"时使用；**也用于查历史 —— 用户问「以前是怎么弄的」「这个是不是做过」「上次那个怎么解决的」，或你要动手做一件「感觉做过」的事之前先确认有没有现成结论**（查历史/查引用走 `annals_query`/`annals_links`，用法见工具描述）。含该写/不该写清单、v3 骨架与方括号键（time/tier 必填等）、标题判据、A/B/C 三档详略、正文四条硬要求（否定面四类、引用兑现）、生成器类型码与 RULES、写完自检与提交、手写兜底。不含封卷、不含待办 —— 这两个机制已被取消。';

export const LOG_DIR = '日志';
export const INDEX_SCRIPT = 'build-index.mjs';
export const INDEX_FILE = '_日志索引.md';
export const STATE_FILE = '.dsh/log-system.json';
/** 工作区级配置（忽略清单）。与 log-system.json 同目录，但生命周期不同：这个可以随时改。 */
export const WORKSPACE_CONFIG_FILE = '.dsh/annals.json';
/** 会话级「暂停写日志」开关的持久状态；与忽略配置分开，避免两边互相覆盖。 */
export const SESSION_MUTES_FILE = '.dsh/annals-sessions.json';
/** 忽略清单配置的版本号。将来结构变了靠它迁移。 */
export const WORKSPACE_CONFIG_VERSION = 1;

/** v2 按月布局检测：`日志/.annals-version.json` 存在 = 已迁移到 v2。 */
export const VERSION_FILE = '.annals-version.json';
export const GENERATOR_DIR = '_生成器';
export function isV2Workspace(cwd) {
  try { return existsSync(join(cwd, LOG_DIR, VERSION_FILE)); } catch { return false; }
}
export function writeLogRel(cwd, date) {
  const d = String(date);
  return `${LOG_DIR}/${d.slice(0, 7)}/${d}.md`;
}
// 旧扁平布局路径，仅供「读侧兼容 / 当日文件已存在则沿用」用；写入默认不再新建扁平文件。
export function flatLogRel(cwd, date) {
  const d = String(date);
  return `${LOG_DIR}/${d}.md`;
}


export function logFileRel(cwd, date) {
  const d = String(date);
  return isV2Workspace(cwd) ? `${LOG_DIR}/${d.slice(0, 7)}/${d}.md` : `${LOG_DIR}/${d}.md`;
}
export function logFileAbs(cwd, date) {
  const d = String(date);
  return isV2Workspace(cwd) ? join(cwd, LOG_DIR, d.slice(0, 7), `${d}.md`) : join(cwd, LOG_DIR, `${d}.md`);
}
export function generatorRelF(cwd) {
  return isV2Workspace(cwd) ? `${LOG_DIR}/${GENERATOR_DIR}/${INDEX_SCRIPT}` : `${LOG_DIR}/${INDEX_SCRIPT}`;
}
export function generatorRelB(cwd) {
  return isV2Workspace(cwd) ? `${LOG_DIR}\\${GENERATOR_DIR}\\${INDEX_SCRIPT}` : `${LOG_DIR}\\${INDEX_SCRIPT}`;
}
export const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;
