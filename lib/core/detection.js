// 工具事件与路径形状 —— core/detection.js
//
// 这里只保留结构性事实：哪些工具是文件工具、日志路径/不用记话术形状、
// 以及从命令文本抽取「绝对路径候选」的纯函数。
//
// 不再在这里判断「这条命令像不像写盘」或「这条命令像不像改运行环境」：
// 命令关键词既认不全写法，又会把只读命令误当写盘。补漏只把命令里出现的
// 绝对路径当候选，轮尾 stat 比对（是否真的变了）才是证据。
import { homedir, tmpdir } from 'node:os';
import { posix as pathPosix, win32 as pathWin32 } from 'node:path';

/** 一调用就必然改动文件系统的工具（不需要看参数）。 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor']);

/**
 * 剥掉 PowerShell here-string 的正文，只留会执行的命令。
 *
 * `@'` … `'@` 之间是字面文本，`@"` … `"@` 之间只有 `$` 变量会展开 ——
 * 两者正文里的绝对路径是数据（要写进文件的内容），不是命令的操作数。
 *
 * @param {string} command - 完整命令行。
 * @returns {string} here-string 正文被清空的命令。
 */
export function stripHereString(command) {
  if (typeof command !== 'string') return '';
  return command
    .replace(/@'[ \t]*\r?\n[\s\S]*?\r?\n'@/g, "@''@")
    .replace(/@"[ \t]*\r?\n[\s\S]*?\r?\n"@/g, '@""@');
}

/** 把一段字面文本转义成正则片段。 */
export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 运行时收集的临时目录绝对路径。
 *
 * `os.tmpdir()` 是本机权威答案（Windows 的 `$env:TEMP` 也通常展开成它）；
 * `/tmp`、`/var/tmp` 作为 POSIX 惯例补位。过滤掉根目录，避免豁免扩到整盘。
 */
export const TEMP_ROOTS = (() => {
  const roots = [];
  try {
    const fromOs = tmpdir();
    if (typeof fromOs === 'string' && fromOs.length > 0) roots.push(fromOs);
  } catch {
    // 取不到就只保留惯例路径；不影响主流程。
  }
  roots.push('/tmp', '/var/tmp');
  return [...new Set(
    roots
      .map((root) => root.replace(/[\\/]+$/, ''))
      .filter((root) => root.length > 0 && !/^[A-Za-z]:$/.test(root) && root !== '/'),
  )];
})();

const TEMP_ROOT_ALT = TEMP_ROOTS.length > 0
  ? TEMP_ROOTS.map(escapeRegExp).join('|')
  : '(?!)';

/**
 * 命令里一段「临时路径」的具体形态，剥掉它之后再看还有没有别的绝对路径。
 *
 * 真实临时根后面要求是分隔符 / 空白 / 结尾：`D:\Tempest\x` 不能被
 * `D:\Temp` 前缀吃掉。`$env:TEMP\...` 这类变量写法也一并剥。
 */
export const TEMP_SEGMENT_RE = new RegExp(
  '(?:\\$env:TEMP|\\$env:TMP|%TEMP%|%TMP%)(?:[\\\\/][^\\s"\';|)]*)?'
  + '|\\\\AppData\\\\Local\\\\Temp\\\\[^\\s"\';|)]*'
  + `|(?:${TEMP_ROOT_ALT})(?=$|[\\\\/\\s"\';|)])(?:[\\\\/][^\\s"\';|)]*)?`,
  'gi',
);

/** 归一成用于大小写/分隔符无关比较的形态（小写、正斜杠、去尾斜杠）。 */
function comparablePath(path) {
  let value = String(path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (value.length === 0) value = '/';
  return value;
}

const HOME_COMPARE = comparablePath(homedir());
export const HOME_DIR_LOWER = HOME_COMPARE;

/**
 * 这个绝对路径是否在临时目录里（含临时根本身）。
 * @param {string} normalizedPath - normalizeExtractedPath 的输出。
 * @returns {boolean}
 */
export function isTempAbsolutePath(normalizedPath) {
  if (typeof normalizedPath !== 'string' || normalizedPath.length === 0) return false;
  const p = comparablePath(normalizedPath);
  for (const root of TEMP_ROOTS) {
    const r = comparablePath(root);
    if (p === r || p.startsWith(`${r}/`)) return true;
  }
  return false;
}

// ---- 绝对路径候选：只从命令文本取候选，是否变化由轮尾 stat 决定 -----------

const WIN_DRIVE_PATH_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"';|)]*/g;
const WIN_MSYS_PATH_RE = /(?<![A-Za-z0-9_.:\\/])\/[A-Za-z](?=\/|[\s"';|)]|$)(?:\/[^\s"';|)]*)?/g;
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9_.:\\/])\/[A-Za-z0-9._~-][^\s"';|)]*/g;

/**
 * 归一一条从命令里抽到的绝对路径。
 *
 * - Windows：`C:\x` / `C:/x` 统一成反斜杠形式；MSYS 的 `/c/Users/x` 归一成 `C:\Users\x`。
 * - POSIX：`/home/u/x` 原样走 posix normalize（折叠 `.` / `..` 与重复斜杠）。
 * - 不合法或不认识的形态返回空串。
 *
 * @param {string} raw
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function normalizeExtractedPath(raw, platform = process.platform) {
  if (typeof raw !== 'string') return '';
  let path = raw.replace(/[,;]+$/, '');
  if (path.length === 0) return '';

  if (platform === 'win32') {
    // Git Bash / MSYS 单字母盘符：/c/Users/x → C:\Users\x（/c 与 /c/ 是盘符根）。
    const msys = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path);
    if (msys !== null) {
      const rest = msys[2] === undefined ? '' : msys[2].replace(/\//g, '\\');
      path = `${msys[1].toUpperCase()}:\\${rest}`;
    } else if (!/^[A-Za-z]:[\\/]/.test(path)) {
      return '';
    }
    path = path.replace(/\//g, '\\');
    try {
      path = pathWin32.normalize(path);
    } catch {
      return '';
    }
    // 去尾部冗余分隔符，但保留盘符根 `C:\`（后面会被「过宽目标」过滤）。
    if (path.length > 3 && path.endsWith('\\')) path = path.slice(0, -1);
    return path;
  }

  if (!path.startsWith('/')) return '';
  try {
    path = pathPosix.normalize(path);
  } catch {
    return '';
  }
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

/**
 * 从命令文本里抽取绝对路径候选（去重、保持出现顺序）。
 *
 * 这里不做「写盘/只读」判断：命令里点到某路径只是候选，最终证据是轮尾
 * stat 显示它真的被改/新建/删除了。
 *
 * @param {string} command
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function extractAbsolutePaths(command, platform = process.platform) {
  if (typeof command !== 'string' || command.length === 0) return [];

  // here-string 正文是数据；临时路径段整段剥掉（它们不是要盯的目标）。
  const executable = stripHereString(command);
  const cleaned = executable.replace(TEMP_SEGMENT_RE, ' ');

  const patterns = platform === 'win32'
    ? [WIN_DRIVE_PATH_RE, WIN_MSYS_PATH_RE]
    : [POSIX_ABS_PATH_RE];
  const found = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      found.push({ index: match.index, raw: match[0] });
    }
  }
  found.sort((a, b) => a.index - b.index);

  const out = [];
  const seen = new Set();
  for (const item of found) {
    const normalized = normalizeExtractedPath(item.raw, platform);
    if (normalized.length === 0) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

/** 日志文件形状：`日志\2026-10-19.md` 或 `日志/2026-10-19.md`。 */
export const LOG_PATH_RE = /日志[\\/](?:\d{4}-\d{2}[\\/])?\d{4}-\d{2}-\d{2}\.md/;

/**
 * 用户这句话表示本轮不用记 —— 尊重它，别提醒。
 *
 * 取向：宁可漏压（多提醒一次），不可误压（该提醒时不提醒）。
 * 分支说明：
 * - `不[用要]记` 保底覆盖裸的「不用记/不要记」（不带「日志」二字）；
 * - `不记(?!得|录)` 「不记」但挡住「不记得」「不记录」；
 * - `不记录(?!一下)` 挡住「不记录一下的话…请写」；
 * - `不[用要]?[写记碰动]日志` 覆盖「不写日志/不记日志/不碰日志/不动日志」；
 * - `别[记写碰动](?!不)` 「动不动」是固定词（意为「轻易、频繁」），不加 `(?!不)`
 *   会把「别动不动就改我代码」误当成不让碰日志。
 */
export const SKIP_RE =
  /不[用要]记|不记(?!得|录)|不记录(?!一下)|不[用要]?[写记碰动]日志|别[记写碰动](?!不)|无需记录|不需要记录|跳过日志|免记/;
