// 会话级「暂停写日志」开关的持久状态 —— core/session-mutes.js
//
// 存放：<工作区>/.dsh/annals-sessions.json
// 形状：{ "version": 1, "muted": { "<sessionId>": "<ISO 时间>" } }
//
// 只做同步小读写：提醒判定和 annals_write 执行时都要立刻知道当前状态。
// 损坏/未知版本一律按「空状态」读（fail-open），避免文件坏了反而把写日志锁死；
// 但写回时拒绝覆盖损坏文件，避免把用户尚可修的数据悄悄清掉。
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SESSION_MUTES_FILE } from './paths.js';

const VERSION = 1;

function sessionKey(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '';
}

function statePath(cwd) {
  return join(cwd, SESSION_MUTES_FILE);
}

/**
 * 读工作区里的会话静音状态。
 *
 * @param {string} cwd - 工作区根。
 * @returns {{version: number, muted: Record<string, string>, exists: boolean, corrupt: boolean, path: string}}
 */
export function readSessionMutes(cwd) {
  const out = { version: VERSION, muted: {}, exists: false, corrupt: false, path: '' };
  if (typeof cwd !== 'string' || cwd.length === 0) return out;
  const target = statePath(cwd);
  out.path = target;
  let raw;
  try {
    raw = readFileSync(target, 'utf8');
    out.exists = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') out.corrupt = true;
    return out;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    out.corrupt = true;
    return out;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    out.corrupt = true;
    return out;
  }
  if (parsed.version !== undefined && parsed.version !== VERSION) {
    out.corrupt = true;
    return out;
  }
  const muted = parsed.muted;
  if (muted === undefined) return out;
  if (muted === null || typeof muted !== 'object' || Array.isArray(muted)) {
    out.corrupt = true;
    return out;
  }
  for (const [id, at] of Object.entries(muted)) {
    if (sessionKey(id) !== '' && typeof at === 'string') out.muted[id] = at;
  }
  return out;
}

/**
 * 这个会话当前是否暂停写日志。读不到/损坏按未暂停处理。
 *
 * @param {string} cwd - 工作区根。
 * @param {string} sessionId - 会话 id。
 * @returns {boolean}
 */
export function isSessionMuted(cwd, sessionId) {
  const id = sessionKey(sessionId);
  if (id === '') return false;
  const doc = readSessionMutes(cwd);
  return Object.hasOwn(doc.muted, id);
}

/**
 * 设置一个会话的暂停状态。只改当前 sessionId 的键，保留其他会话条目。
 * 文件损坏时抛错，不覆盖原文件。
 *
 * @param {string} cwd - 工作区根。
 * @param {string} sessionId - 会话 id。
 * @param {boolean} muted - true=暂停写日志。
 * @returns {{version: number, muted: Record<string, string>, path: string}}
 */
export function setSessionMuted(cwd, sessionId, muted) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('缺少工作区目录');
  const id = sessionKey(sessionId);
  if (id === '') throw new Error('缺少或无效的 session');
  const doc = readSessionMutes(cwd);
  if (doc.corrupt) throw new Error(`会话日志状态文件损坏：${doc.path}（未改动）`);
  const next = { ...doc.muted };
  if (muted === true) next[id] = new Date().toISOString();
  else delete next[id];
  const payload = { version: VERSION, muted: next };
  const target = statePath(cwd);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const text = JSON.stringify(payload, null, 2) + '\n';
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, text, 'utf8');
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* 临时文件可能还没生成 */ }
    throw error;
  }
  return { version: VERSION, muted: next, path: target };
}
