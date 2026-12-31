// DSH 文件写入兼容层 —— core/fs-compat.js
//
// DSH 0.4.1-alpha.1 起，`FileSystem.writeText` / `writeBytes` 的第三个参数从
// 可选的旧式守卫（FsWriteIntent）改为必填的 `{ createMode, expected? }`
// （FsWriteOptions）。省略 options、直接传守卫，或夹带其它顶层字段都会报
// FS_INVALID_ARGUMENT（见 dsh-fs 的 requireWriteOptions）。
//
// annals 同时兼容 0.3 / 0.4.0-rc.2 与 0.4.1-alpha.1，因此在调用前按宿主
// `profileContext.runtimeVersion` 选择参数形状；版本缺失或无法解析时退回旧式
// 参数（0.3 的 profileContext 没有 runtimeVersion，而 0.3–0.4.0-rc.2 都用旧签名）。

/** 需要 FsWriteOptions 的起始 DSH 版本。 */
export const FS_WRITE_OPTIONS_SINCE = '0.4.1-alpha.1';

/** 工作区内共享文件的默认权限位；已有文件替换时宿主会保留原 rwx 位。 */
export const WORKSPACE_CREATE_MODE = 0o644;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * 解析 SemVer（忽略 build metadata）。
 * @param {unknown} version
 * @returns {{ core: [number, number, number], pre: string[] } | null}
 */
export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : [],
  };
}

/**
 * 按 SemVer 优先级比较两个版本。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null} 任一无法解析时返回 null。
 */
export function compareDshVersion(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (va.core[i] < vb.core[i]) return -1;
    if (va.core[i] > vb.core[i]) return 1;
  }
  if (va.pre.length === 0 && vb.pre.length === 0) return 0;
  if (va.pre.length === 0) return 1;
  if (vb.pre.length === 0) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = va.pre[i];
    const bi = vb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const an = /^\d+$/.test(ai);
    const bn = /^\d+$/.test(bi);
    if (an && bn) {
      const diff = BigInt(ai) - BigInt(bi);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    }
    if (an !== bn) return an ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

/**
 * 该 DSH 版本是否使用新的 FsWriteOptions 参数。
 * @param {unknown} runtimeVersion
 * @returns {boolean}
 */
export function usesFsWriteOptions(runtimeVersion) {
  const cmp = compareDshVersion(runtimeVersion, FS_WRITE_OPTIONS_SINCE);
  return cmp !== null && cmp >= 0;
}

/**
 * 兼容新旧 DSH 的 `ctx.fs.writeText`。
 * @param {any} ctx - 宿主上下文（含 fs；可选 get('profileContext')）。
 * @param {any} target - 已 resolve 的目标。
 * @param {string} content - 完整内容。
 * @param {any} expected - 旧式 FsWriteIntent；无条件写入时为 undefined。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @param {any} sandboxPolicy - 每次调用的沙箱策略。
 * @returns {Promise<any>}
 */
export function writeTextCompat(ctx, target, content, expected, signal, sandboxPolicy) {
  let runtimeVersion;
  try {
    runtimeVersion = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.runtimeVersion : undefined;
  } catch {
    runtimeVersion = undefined;
  }
  if (usesFsWriteOptions(runtimeVersion)) {
    const options = expected === undefined
      ? { createMode: WORKSPACE_CREATE_MODE }
      : { createMode: WORKSPACE_CREATE_MODE, expected };
    return ctx.fs.writeText(target, content, options, signal, sandboxPolicy);
  }
  return ctx.fs.writeText(target, content, expected, signal, sandboxPolicy);
}
