// 当前 DSH 实例的环境文件观察 —— core/env-surface.js
//
// 这里不猜命令：只看当前实例真正落盘的环境文件有没有变化。
//
// 范围只用运行时可解析的根，不写死任何用户名/盘符/local-plugins 目录名：
// - $DSH_HOME（缺省 ~/.dsh）的 cordis.patch.yml；
// - $DSH_PROFILE_DIR（缺省按 $DSH_PROFILE 推导）的 profile 配置与包管理清单；
// - 当前 profile 清单里 link:/file: 指向目录的本地插件源码树。
//
// 明确不扫 sessions/logs/cache/storages/attachments/node_modules/.git/.credentials 等。
// 快照只在轮首、轮尾各拍一次；纯节点内置 fs/path，不依赖宿主文件服务。
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';

/** profile 里属于「环境状态」的固定文件（不存在也记缺席，轮内新建可被发现）。 */
export const ENV_PROFILE_FILES = [
  'cordis.patch.yml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'compatibility.json',
];

/** 本地插件源码树里不看的目录（版本库、依赖、缓存）。 */
export const ENV_SKIP_TREE_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.cache',
]);

/** 单个本地插件源码树的快照条目上限；超过后该来源本次判不了，不拿半张表比对。 */
export const ENV_TREE_LIMIT = 5000;

/** 一个 profile 最多跟多少个本地插件目录；防异常清单。 */
export const ENV_LOCAL_DIR_LIMIT = 64;

function envString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stampFile(path) {
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'absent';
  }
}

/**
 * 从当前运行环境解析环境观察范围（不写死绝对路径）。
 *
 * 优先级按 DSH 的 home 约定：显式配置不在进程环境内，这里取运行时给出的
 * `DSH_HOME`；没有则默认 `~/.dsh`。profile 先用 `DSH_PROFILE_DIR`；缺失且
 * `DSH_PROFILE` 是安全的单个 profile 名时，才按 `home/profiles/<name>` 推导。
 * 没 profile 的启动方式（例如部分 SDK）不猜 profile，仅观察 home 配置。
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [home]
 * @returns {{ dshHome: string, profileDir: string | undefined, home: string, homeFiles: string[], profileFiles: string[] }}
 */
export function resolveEnvScope(env = process.env, home = osHomedir()) {
  const e = env !== null && typeof env === 'object' ? env : {};
  const userHome = typeof home === 'string' && home.length > 0 ? home : osHomedir();
  const rawHome = envString(e.DSH_HOME);
  const dshHome = rawHome.length > 0 ? resolve(rawHome) : resolve(join(userHome, '.dsh'));

  let profileDir;
  const rawProfileDir = envString(e.DSH_PROFILE_DIR);
  if (rawProfileDir.length > 0 && isAbsolute(rawProfileDir)) {
    profileDir = resolve(rawProfileDir);
  } else {
    const profile = envString(e.DSH_PROFILE);
    if (
      profile.length > 0
      && profile !== '.'
      && profile !== '..'
      && !/[\\/]/.test(profile)
      && !profile.includes('\0')
    ) {
      profileDir = resolve(join(dshHome, 'profiles', profile));
    }
  }

  return {
    dshHome,
    profileDir,
    home: userHome,
    homeFiles: [join(dshHome, 'cordis.patch.yml')],
    profileFiles: profileDir === undefined
      ? []
      : ENV_PROFILE_FILES.map((file) => join(profileDir, file)),
  };
}

/**
 * 从 profile 的 package.json 清单里找本地插件源码目录。
 *
 * 只认 `link:` / `file:` 前缀且解析后确实是目录的依赖；`file:` 指向 .tgz 等文件
 * 不算源码目录。相对路径按 profileDir 解析，`~` 指用户家目录。名字叫
 * `local-plugins` 还是别的什么都无所谓 —— 清单指向哪里就跟到哪里。
 *
 * @param {string | undefined} profileDir
 * @param {string} [home]
 * @param {number} [limit]
 * @returns {string[]}
 */
export function discoverLocalPluginDirs(profileDir, home = osHomedir(), limit = ENV_LOCAL_DIR_LIMIT) {
  if (typeof profileDir !== 'string' || profileDir.length === 0) return [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
  } catch {
    return [];
  }
  const deps = pkg !== null && typeof pkg === 'object' ? pkg.dependencies : undefined;
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) return [];

  const userHome = typeof home === 'string' && home.length > 0 ? home : osHomedir();
  const out = [];
  const seen = new Set();
  for (const spec of Object.values(deps)) {
    if (typeof spec !== 'string') continue;
    let raw;
    if (spec.startsWith('link:')) raw = spec.slice('link:'.length);
    else if (spec.startsWith('file:')) raw = spec.slice('file:'.length);
    else continue;
    raw = raw.trim();
    if (raw.length === 0 || raw.includes('\0')) continue;

    let target = raw;
    if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
      target = join(userHome, target.slice(2));
    }
    let abs;
    try {
      abs = resolve(profileDir, target);
    } catch {
      continue;
    }
    if (seen.has(abs)) continue;
    try {
      if (!statSync(abs).isDirectory()) continue;
    } catch {
      continue;
    }
    seen.add(abs);
    out.push(abs);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 给一个本地插件源码树拍快照（含目录自身的时间戳、递归文件）。
 *
 * @param {string} root
 * @param {number} limit
 * @returns {{ complete: boolean, stamps: Map<string, string> }}
 */
function snapshotTree(root, limit) {
  const stamps = new Map();
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (stamps.size >= limit) return { complete: false, stamps: new Map() };
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // 读不了/半途消失：整棵来源当不可靠，不拿半张表比对。
      return { complete: false, stamps: new Map() };
    }
    stamps.set(dir, stampFile(dir));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // 不跟符号链接，防环/防跟出范围
      if (entry.isDirectory()) {
        if (ENV_SKIP_TREE_DIRS.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile()) {
        if (stamps.size >= limit) return { complete: false, stamps: new Map() };
        stamps.set(full, stampFile(full));
      }
    }
  }
  return { complete: true, stamps };
}

/**
 * 拍当前实例环境快照：固定配置文件存在与否都记（absent 便于抓新建），
 * 加上每个本地插件源码树（不含被排除目录）。快照不是 Promise，轮首/轮尾同步调用。
 *
 * @param {ReturnType<typeof resolveEnvScope>} scope
 * @param {{ limit?: number, localDirLimit?: number }} [options]
 * @returns {{ stamps: Map<string, string>, unreliable: string[] } | undefined}
 */
export function snapshotEnvSurface(scope, options = {}) {
  if (scope === null || typeof scope !== 'object') return undefined;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : ENV_TREE_LIMIT;
  const dirLimit = Number.isInteger(options.localDirLimit) && options.localDirLimit > 0
    ? options.localDirLimit
    : ENV_LOCAL_DIR_LIMIT;
  const stamps = new Map();
  const unreliable = [];

  for (const file of [...(scope.homeFiles ?? []), ...(scope.profileFiles ?? [])]) {
    if (typeof file !== 'string' || file.length === 0) continue;
    try {
      const key = resolve(file);
      stamps.set(key, stampFile(key));
    } catch {
      // 单条非法路径跳过
    }
  }

  const dirs = discoverLocalPluginDirs(scope.profileDir, scope.home, dirLimit);
  for (const root of dirs) {
    const tree = snapshotTree(root, limit);
    if (!tree.complete) {
      unreliable.push(root);
      continue;
    }
    for (const [path, stamp] of tree.stamps) stamps.set(path, stamp);
  }
  return { stamps, unreliable };
}

/**
 * 比对轮首/轮尾环境快照，返回发生新增、删除或 mtime/size 变化的路径。
 * 超过条目上限的本地源码树两份都剔除，宁可不判也不拿半张表误报。
 *
 * @param {{stamps: Map<string, string>, unreliable?: string[]} | undefined} before
 * @param {{stamps: Map<string, string>, unreliable?: string[]} | undefined} after
 * @returns {string[] | undefined} 变化路径（已排序）；undefined=没有可比基准
 */
export function envSurfaceChangedPaths(before, after) {
  const valid = (snap) => snap !== null
    && typeof snap === 'object'
    && snap.stamps instanceof Map
    && (snap.unreliable === undefined || Array.isArray(snap.unreliable));
  if (!valid(before) || !valid(after)) return undefined;

  const insensitive = process.platform === 'win32';
  const roots = [...new Set([...(before.unreliable ?? []), ...(after.unreliable ?? [])])].map((root) => {
    const value = resolve(root);
    return insensitive ? value.toLowerCase() : value;
  });
  const isUnreliable = (path) => {
    const value = insensitive ? path.toLowerCase() : path;
    return roots.some((root) => value === root || value.startsWith(`${root}${sep}`));
  };
  const filter = (map) => new Map([...map].filter(([path]) => !isUnreliable(path)));
  const a = filter(before.stamps);
  const b = filter(after.stamps);
  if (a.size === 0 && b.size === 0 && roots.length > 0) return undefined;

  const changed = [];
  for (const [path, stamp] of b) {
    if (!a.has(path) || a.get(path) !== stamp) changed.push(path);
  }
  for (const path of a.keys()) {
    if (!b.has(path)) changed.push(path);
  }
  changed.sort();
  return changed;
}

/**
 * 比对轮首/轮尾环境快照。新增、删除、mtime/size 变化都算变。
 * 保留旧的布尔接口，供只需要「变没变」的调用方使用。
 *
 * @param {{stamps: Map<string, string>, unreliable?: string[]} | undefined} before
 * @param {{stamps: Map<string, string>, unreliable?: string[]} | undefined} after
 * @returns {boolean | undefined} true=变了，false=没变，undefined=没有可比基准
 */
export function envSurfaceChangedSince(before, after) {
  const changed = envSurfaceChangedPaths(before, after);
  return changed === undefined ? undefined : changed.length > 0;
}
