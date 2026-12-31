// 匿名使用统计（遥测）—— lib/core/telemetry.js
//
// 只回答一个问题：“大概有多少人真的在用 dsh-annals”。默认开启，可关：
// - 设置页「匿名使用统计」开关（Config.telemetry）
// - 环境变量 DSH_ANNALS_TELEMETRY=0（或 false/off/no）或 DO_NOT_TRACK=1（任意非 0/false 值）
// - CI / VITEST / NODE_ENV=test / node --test（NODE_TEST_CONTEXT）自动不发
//
// 只上报三类事件，每安装每 UTC 日各最多一次（服务端也按 install_id + 日期 + 事件去重）：
// - loaded：插件加载成功
// - init：annals_init 成功启用工作区
// - write：annals_write 成功写入一条日志
// 负载只有 { id, event, v, hv, os }：
// - id：本机生成并持久化的 32 位小写十六进制随机安装 ID（不是设备指纹，不含用户/账号信息）
// - v：dsh-annals 版本；hv：DSH 版本（读 DSH_INSTALL_DIR 的 package.json）
// - os：windows | macos | linux（其它平台退化为平台名）
// 不含日志内容、工作区路径、项目名、会话 ID、账号、主机名、IP（接收端也不存入库）。
//
// 发送策略：调用后延迟 30 秒（timers.unref，不拖住进程退出）、10 秒超时、失败静默不重试、
// 只有收到 2xx 才在状态文件里记为已发送。状态文件在 `$DSH_HOME/annals/telemetry.json`
// （DSH_HOME 缺省为 `~/.dsh`），内容是安装 ID 与最近几天的已发事件。
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readFlag } from './impl.js';
import { readPkgVersion } from './paths.js';

/** 接收端地址（Cloudflare Worker + D1，见仓库 telemetry-worker/）。 */
export const TELEMETRY_ENDPOINT = 'https://dshannals.dpdns.org/v1/ping';

/** 允许上报的事件名（服务端同样校验这三类）。 */
export const TELEMETRY_EVENTS = Object.freeze(['loaded', 'init', 'write']);

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_VERSION = 1;
const MAX_DAYS_KEPT = 8;
const ID_RE = /^[0-9a-f]{32}$/;

function envText(env, name) {
  const value = env?.[name];
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isTruthyFlag(value) {
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/**
 * 解析状态文件路径：`$DSH_HOME/annals/telemetry.json`，DSH_HOME 缺省 `~/.dsh`。
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [home]
 * @returns {string}
 */
export function resolveTelemetryStatePath(env = process.env, home = homedir()) {
  const raw = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const dshHome = raw.length > 0 ? resolve(raw) : resolve(join(home, '.dsh'));
  return join(dshHome, 'annals', 'telemetry.json');
}

/**
 * 环境变量是否要求关闭遥测；返回关闭原因（空串表示没有）。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function telemetryDisabledReason(env = process.env) {
  if (['0', 'false', 'off', 'no'].includes(envText(env, 'DSH_ANNALS_TELEMETRY'))) return 'env:DSH_ANNALS_TELEMETRY';
  if (isTruthyFlag(envText(env, 'DO_NOT_TRACK'))) return 'env:DO_NOT_TRACK';
  if (isTruthyFlag(envText(env, 'CI'))) return 'env:CI';
  if (isTruthyFlag(envText(env, 'VITEST'))) return 'env:VITEST';
  if (envText(env, 'NODE_ENV') === 'test') return 'env:NODE_ENV';
  if (envText(env, 'NODE_TEST_CONTEXT') !== '') return 'env:NODE_TEST_CONTEXT';
  return '';
}

/**
 * 当前配置与环境是否允许上报。
 * @param {Record<string, unknown> | undefined} config
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function telemetryEnabled(config, env = process.env) {
  if (!readFlag(config, 'telemetry', true)) return false;
  return telemetryDisabledReason(env) === '';
}

/**
 * 把 process.platform 折成服务端白名单里的操作系统名。
 * @param {string} [platform]
 * @returns {string}
 */
export function telemetryOs(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  const cleaned = String(platform).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 16) : 'unknown';
}

/**
 * 读 DSH 宿主版本（$DSH_INSTALL_DIR 指向 @deepseek-ai/dsh，版本在它自己的 package.json）。
 * 读不到返回空串，调用方回退 'unknown'。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveHostVersion(env = process.env) {
  const dir = typeof env?.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR.trim() : '';
  if (dir.length === 0) return '';
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    return /^[\x20-\x7e]{1,32}$/.test(version) ? version : '';
  } catch {
    return '';
  }
}

function readState(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    raw = undefined;
  }
  const state = { version: STATE_VERSION, id: '', sent: {} };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return state;
  if (typeof raw.id === 'string' && ID_RE.test(raw.id)) state.id = raw.id;
  if (raw.sent !== null && typeof raw.sent === 'object' && !Array.isArray(raw.sent)) {
    for (const [day, events] of Object.entries(raw.sent)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Array.isArray(events)) continue;
      const kept = [...new Set(events.filter((event) => TELEMETRY_EVENTS.includes(event)))];
      if (kept.length > 0) state.sent[day] = kept;
    }
  }
  return state;
}

function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch {
    // Windows 上目标已存在时 rename 可能失败：删旧再改名，仍失败就把临时文件留下（不致命）。
    try {
      unlinkSync(path);
      renameSync(tmp, path);
    } catch {
      try { unlinkSync(tmp); } catch { /* 忽略 */ }
    }
  }
}

function pruneState(state, today) {
  const cutoff = Date.parse(`${today}T00:00:00.000Z`) - (MAX_DAYS_KEPT - 1) * DAY_MS;
  for (const day of Object.keys(state.sent)) {
    const stamp = Date.parse(`${day}T00:00:00.000Z`);
    if (!Number.isFinite(stamp) || stamp < cutoff) delete state.sent[day];
  }
}

function unrefTimer(handle) {
  if (handle && typeof handle.unref === 'function') handle.unref();
  return handle;
}

/**
 * 建一个遥测发送器。依赖可注入，便于离线测试。
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   env?: Record<string, string | undefined>,
 *   statePath?: string,
 *   version?: string,
 *   hostVersion?: string,
 *   platform?: string,
 *   fetchImpl?: typeof fetch,
 *   delayMs?: number,
 *   timeoutMs?: number,
 *   schedule?: (fn: () => unknown, ms: number) => unknown,
 *   now?: () => Date,
 *   random?: () => string,
 * }} [options]
 * @returns {{ report: (event: string) => boolean, statePath: string }}
 */
export function createTelemetry(options = {}) {
  const {
    config,
    env = process.env,
    statePath = resolveTelemetryStatePath(env),
    version = readPkgVersion() || 'unknown',
    hostVersion = resolveHostVersion(env) || 'unknown',
    platform = process.platform,
    fetchImpl = globalThis.fetch,
    delayMs = 30_000,
    timeoutMs = 10_000,
    schedule = (fn, ms) => unrefTimer(setTimeout(fn, ms)),
    now = () => new Date(),
    random = () => randomBytes(16).toString('hex'),
  } = options;

  /** 同一进程里尚未发出的 `日期|事件`，防止重复调度。 */
  const pending = new Set();

  function loadState() {
    const state = readState(statePath);
    if (!state.id) {
      const candidate = random();
      state.id = typeof candidate === 'string' && ID_RE.test(candidate) ? candidate : randomBytes(16).toString('hex');
      try { writeState(statePath, state); } catch { /* 状态写不了下次再生成，不阻断插件 */ }
    }
    return state;
  }

  function saveState(state) {
    try { writeState(statePath, state); } catch { /* 写失败只影响本地去重，不影响主流程 */ }
  }

  /**
   * 请求上报一个事件。返回是否已排队（去重/关闭返回 false）。
   * @param {string} event
   * @returns {boolean}
   */
  function report(event) {
    if (!TELEMETRY_EVENTS.includes(event)) return false;
    if (!telemetryEnabled(config, env)) return false;
    if (typeof fetchImpl !== 'function') return false;

    const state = loadState();
    const day = now().toISOString().slice(0, 10);
    const key = `${day}|${event}`;
    const already = Array.isArray(state.sent[day]) && state.sent[day].includes(event);
    if (already || pending.has(key)) return false;
    pending.add(key);

    schedule(async () => {
      try {
        if (!telemetryEnabled(config, env)) return;
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
        const timer = controller ? unrefTimer(setTimeout(() => controller.abort(), timeoutMs)) : undefined;
        let response;
        try {
          response = await fetchImpl(TELEMETRY_ENDPOINT, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: state.id, event, v: version, hv: hostVersion, os: telemetryOs(platform) }),
            signal: controller?.signal,
          });
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (!response || !response.ok) return;
        const fresh = readState(statePath);
        const events = Array.isArray(fresh.sent[day]) ? fresh.sent[day] : [];
        if (!events.includes(event)) events.push(event);
        fresh.sent[day] = events;
        pruneState(fresh, day);
        saveState(fresh);
      } catch {
        // 遥测失败一律静默：不重试、不影响插件功能。
      } finally {
        pending.delete(key);
      }
    }, delayMs);

    return true;
  }

  return { report, statePath };
}
