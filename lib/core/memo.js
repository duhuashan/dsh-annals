// lib/core/memo.js —— 备忘录：日志目录下的独立纯文本便签文件。
//
// 它不参与日志体系：不进索引、不进检索/概览、不触发提醒、不注入提示、没有 AI 工具。
// 数据放在各工作区的 `日志\备忘录.md`，每次保存自动在日志仓只提交这一个文件。
//
// 文件格式（CRLF，末尾一个换行）：
//
//   # 备忘录
//
//   ## 2026-12-28 09:30:00
//
//   正文……
//
// 解析只把整行形如 `## YYYY-MM-DD HH:mm:ss` 的标题当条目分隔；其余内容都是上一条的正文。
// 遇到重复时间、空条目、无法识别的标题前内容一律报格式错误，写操作拒绝覆盖原文件。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOG_DIR, MEMO_FILE } from './paths.js';
import { writeTextCompat } from './fs-compat.js';
import { localTime, resolveWorkspacePolicy, runShell } from './impl.js';

export const MEMO_TITLE = '# 备忘录';
export const MEMO_MAX_CHARS = 20000;

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const HEADING_RE = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*$/;
const HEADING_LIKE_RE = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s*$/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区的 `YYYY-MM-DD HH:mm:ss`（与日志的本地时间口径一致）。 */
export function memoTimeString(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${localTime(d)}`;
}

/** 校验 `YYYY-MM-DD HH:mm:ss` 是真实存在的本地时刻。 */
export function isRealMemoTime(time) {
  const m = TIME_RE.exec(String(time));
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const dt = new Date(y, mo - 1, d, h, mi, s);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d
    && dt.getHours() === h && dt.getMinutes() === mi && dt.getSeconds() === s;
}

/** 生成新条目时间：取 now，撞上已有时间就往后加 1 秒直到唯一。 */
export function nextMemoTime(existingTimes, now = new Date()) {
  const taken = new Set(Array.isArray(existingTimes) ? existingTimes : []);
  let dt = new Date((now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()).getTime());
  for (let i = 0; i < 86400; i++) {
    const s = memoTimeString(dt);
    if (!taken.has(s)) return s;
    dt = new Date(dt.getTime() + 1000);
  }
  throw new Error('无法生成唯一的备忘时间');
}

/** 校验并规整用户输入：统一 LF、去首尾空白、拒绝空内容 / 超长 / 会破坏标题格式的行。 */
export function validateMemoText(value) {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (text === '') throw new Error('备忘录内容不能为空');
  if (text.length > MEMO_MAX_CHARS) throw new Error(`单条备忘录最多 ${MEMO_MAX_CHARS} 字符`);
  if (text.split('\n').some((line) => HEADING_LIKE_RE.test(line.trimEnd()))) {
    throw new Error('内容里有一行像备忘时间标题（## YYYY-MM-DD HH:mm:ss），会破坏文件格式，请改写这一行');
  }
  return text;
}

/**
 * 解析 `备忘录.md` 全文。返回文件顺序的条目（未排序）。
 * @param {string} text
 * @returns {{time: string, text: string}[]}
 */
export function parseMemoText(text) {
  const fail = (msg) => {
    throw new Error(`备忘录文件格式错误：${msg}`);
  };
  const lf = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = lf.split('\n');
  const preamble = [];
  const raw = [];
  let current = null;
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = HEADING_RE.exec(line);
    const looksLikeHeading = HEADING_LIKE_RE.test(line);
    if (m) {
      const time = m[1];
      if (!isRealMemoTime(time)) fail(`第 ${i + 1} 行的时间无效：${time}`);
      if (seen.has(time)) fail(`条目时间重复：${time}`);
      seen.add(time);
      if (current) raw.push(current);
      current = { time, lines: [], lineNo: i + 1 };
      continue;
    }
    if (looksLikeHeading) fail(`第 ${i + 1} 行的条目时间格式不对：${line.trim()}`);
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  if (current) raw.push(current);
  const pre = preamble.join('\n').trim();
  if (pre !== '' && pre !== MEMO_TITLE) fail(`条目之前只允许标题「${MEMO_TITLE}」或留空`);
  return raw.map((e) => {
    const body = e.lines.join('\n').trim();
    if (body === '') fail(`条目 ${e.time} 没有正文`);
    return { time: e.time, text: body };
  });
}

/** 序列化为文件文本：时间正序、CRLF、末尾一个换行。 */
export function serializeMemoText(entries) {
  const list = Array.from(entries || [], (e) => ({ time: String(e.time), text: String(e.text) }));
  list.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const parts = [MEMO_TITLE];
  for (const e of list) parts.push(`## ${e.time}`, e.text);
  return parts.join('\n\n').replace(/\n/g, '\r\n') + '\r\n';
}

/** 界面顺序：时间倒序（新条目在前）。 */
export function sortMemosDesc(entries) {
  return Array.from(entries || []).slice().sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
}

/** 读工作区日志目录下的备忘录；文件不存在返回空列表。格式错误直接抛出。 */
export function readMemosFromDir(logDir) {
  const file = join(logDir, MEMO_FILE);
  if (!existsSync(file)) return [];
  return sortMemosDesc(parseMemoText(readFileSync(file, 'utf8')));
}

async function readDoc(ctx, cwd) {
  const target = await ctx.fs.resolve(`${LOG_DIR}/${MEMO_FILE}`, { cwd });
  let info;
  try {
    info = await ctx.fs.stat(target);
  } catch {
    info = undefined;
  }
  if (!info || info.kind === 'directory') return { target, exists: false, version: undefined, entries: [] };
  const original = await ctx.fs.readText(target);
  return { target, exists: true, version: info.version, entries: parseMemoText(original) };
}

async function writeDoc(ctx, doc, entries, policy) {
  const nextText = serializeMemoText(entries);
  // 首次创建也必须有写入意图：两个会话都读到不存在时，后写者不能覆盖先写者。
  const expected = doc.exists && doc.version !== undefined
    ? { kind: 'replaceIfVersion', version: doc.version }
    : { kind: 'createIfAbsent' };
  try {
    await writeTextCompat(ctx, doc.target, nextText, expected, undefined, policy);
  } catch (error) {
    if (error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED') {
      throw new Error('备忘录文件被改动过，请刷新后再试');
    }
    throw error;
  }
}

/**
 * 只在日志仓提交 `备忘录.md` 这一个文件（独立日志仓时是 日志\备忘录.md，否则是工作区的 日志/备忘录.md）。
 * 提交失败不抛错、不回滚：内容已经落盘，返回 { ok:false, error } 交给界面提示。
 * @returns {Promise<{ok:boolean, hash?:string, dir?:string, error?:string, skipped?:boolean}>}
 */
export async function commitMemoFile(ctx, cwd, action, time, policy) {
  try {
    const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
    const ownRepo = existsSync(join(logDirAbs, '.git'));
    const workdir = ownRepo ? logDirAbs : cwd;
    const fileRel = ownRepo ? MEMO_FILE : `${LOG_DIR}/${MEMO_FILE}`;
    const safeTime = String(time).replace(/[\r\n]+/g, ' ').slice(0, 32);
    const message = `docs: 备忘录 ${action} ${safeTime}`.trim();
    const add = await runShell(ctx, `git add -- "${fileRel}"`, workdir, policy);
    if (add?.exitCode !== 0) {
      const err = [add?.stderr?.text, add?.stdout?.text].filter(Boolean).join('\n').trim();
      return { ok: false, error: err || `git add exit ${add?.exitCode ?? 'null'}` };
    }
    const commit = await runShell(ctx, `git commit -F - -- "${fileRel}"`, workdir, policy, message);
    if (commit?.exitCode !== 0) {
      const err = [commit?.stderr?.text, commit?.stdout?.text].filter(Boolean).join('\n').trim();
      return { ok: false, error: err || `git commit exit ${commit?.exitCode ?? 'null'}` };
    }
    const m = String(commit?.stdout?.text ?? '').match(/\[[^\]]*?\s([0-9a-f]{7,40})\]/);
    return { ok: true, hash: m ? m[1] : '', dir: ownRepo ? LOG_DIR : '.' };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** 新增一条备忘。options.now 仅测试注入，API 不传。 */
export async function createMemo(ctx, cwd, session, args = {}, options = {}) {
  const text = validateMemoText(args.text);
  const policy = resolveWorkspacePolicy(ctx, session);
  const doc = await readDoc(ctx, cwd);
  const time = nextMemoTime(doc.entries.map((e) => e.time), options.now || new Date());
  const entries = [...doc.entries, { time, text }];
  await writeDoc(ctx, doc, entries, policy);
  const commit = await commitMemoFile(ctx, cwd, '新增', time, policy);
  return { entries: sortMemosDesc(entries), entry: { time, text }, commit };
}

/** 修改一条备忘：只改正文，时间不变。 */
export async function updateMemo(ctx, cwd, session, args = {}) {
  const text = validateMemoText(args.text);
  const time = String(args.time ?? '');
  if (!isRealMemoTime(time)) throw new Error('缺少或无效的备忘时间');
  const policy = resolveWorkspacePolicy(ctx, session);
  const doc = await readDoc(ctx, cwd);
  const idx = doc.entries.findIndex((e) => e.time === time);
  if (idx < 0) throw new Error('找不到这条备忘（可能已被删除）');
  if (doc.entries[idx].text === text) {
    return { entries: sortMemosDesc(doc.entries), entry: doc.entries[idx], commit: { ok: true, skipped: true } };
  }
  const entries = doc.entries.map((e, i) => (i === idx ? { time: e.time, text } : e));
  await writeDoc(ctx, doc, entries, policy);
  const commit = await commitMemoFile(ctx, cwd, '修改', time, policy);
  return { entries: sortMemosDesc(entries), entry: { time, text }, commit };
}

/** 删除一条备忘。删掉最后一条时文件保留为空备忘录（只有标题）。 */
export async function deleteMemo(ctx, cwd, session, args = {}) {
  const time = String(args.time ?? '');
  if (!isRealMemoTime(time)) throw new Error('缺少或无效的备忘时间');
  const policy = resolveWorkspacePolicy(ctx, session);
  const doc = await readDoc(ctx, cwd);
  const idx = doc.entries.findIndex((e) => e.time === time);
  if (idx < 0) throw new Error('找不到这条备忘（可能已被删除）');
  const entries = doc.entries.filter((e, i) => i !== idx);
  await writeDoc(ctx, doc, entries, policy);
  const commit = await commitMemoFile(ctx, cwd, '删除', time, policy);
  return { entries: sortMemosDesc(entries), commit };
}
