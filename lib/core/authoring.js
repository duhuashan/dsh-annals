// 用户通过 Web UI 改、删日志条目。写入前在这里重建当天文本；写后仍由 build-index
// 统一校验、自动重算 id / 修锚点 / 改档位，所以这里绝不自作主张改 id 或补号。
//
// 约定（2026-12-26 老大拍板）：
// - 只改标题、正文、子项、项目键、type 事件类型；time/tier/id/ref/supersedes 归系统。
// - 新建由 writeLogEntry 做，且只往当天末尾追加；没有中插。
// - 删除后当天后面的条目自动补号；正文里手写的「第 N 条」永远不改，也不弹确认。

import { parseLog } from '../../assets/log-parse.mjs';
import { loadLogs } from '../query.js';
import { LOG_DIR, generatorRelB } from './paths.js';
import {
  resolveWorkspacePolicy,
  runShell,
  commitLogChanges,
  rollbackLogFile,
  extractWarns,
  normalizeEntryTypes,
} from './impl.js';

function toLf(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

/** 与 parseLog 同一口径的源行数组：LF、去掉末尾换行造成的空元素。 */
function sourceLines(text) {
  const lf = toLf(text);
  const lines = lf.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lf, lines };
}

function trimTrailingBlank(lines) {
  const out = lines.slice();
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
  return out;
}

function entryBlock(lines, entries, index) {
  const start = entries[index].line - 1;
  const end = index + 1 < entries.length ? entries[index + 1].line - 1 : lines.length;
  return trimTrailingBlank(lines.slice(start, end));
}

function validateTitle(value) {
  const title = String(value ?? '').trim();
  if (!title) throw new Error('标题不能为空');
  if (/[\r\n]/.test(title)) throw new Error('标题只能一行');
  if (title.includes('**')) throw new Error('标题里不要写 **（会截断条目行语法）');
  return title;
}

function validateItems(value) {
  if (!Array.isArray(value)) throw new Error('items 必须是字符串数组');
  return value.map((v, i) => {
    const s = String(v ?? '').trim();
    if (!s) throw new Error(`第 ${i + 1} 个子项为空`);
    if (/[\r\n]/.test(s)) throw new Error(`第 ${i + 1} 个子项含换行`);
    return s;
  });
}

function validateProject(value) {
  const project = String(value ?? '').trim();
  if (project === '') return '';
  if (/[[\]\r\n]/.test(project)) throw new Error('项目键不能包含方括号或换行');
  if (/\s/.test(project)) throw new Error('项目键不能包含空白');
  if (project.split('/').some((part) => part === '')) throw new Error('项目键的层级不能有空段');
  return project;
}

function plainBody(e) {
  const pad = ' '.repeat(String(e.num).length + 2);
  return e.body.map((line) => {
    const raw = String(line);
    return raw.startsWith(pad) ? raw.slice(pad.length) : raw;
  }).join('\n');
}

function plainItems(e) {
  return e.items.map((line) => String(line).replace(/^\s*-\s?/, '').trim());
}

/** 这条 v3 条目用改过字段重建后的块（不含与下一条之间的空行）。 */
function rebuildEntryBlock(e, changes) {
  const num = e.num;
  const pad = ' '.repeat(String(num).length + 2);
  const title = changes.title === undefined ? e.title : validateTitle(changes.title);
  let header = e.line >= 1 ? null : '';
  // 调用方传入原块首行；这里通过临时对象带回（见 updateDayText）。保持 id 原样，
  // 让 build-index 的锚点自愈去连坐改 [id]/[ref]/[supersedes]。
  header = changes.__headerLine;

  if (changes.project !== undefined) {
    const project = validateProject(changes.project);
    if (project !== (e.project || '')) {
      header = header.replace(/\[project=[^\]]*\]/g, '');
      if (project) header = header.replace(/(\[fmt=v3\](?:\[type=[^\]]*\])*)/, `$1[project=${project}]`);
    }
  }

  if (changes.type !== undefined) {
    const types = normalizeEntryTypes(changes.type, { required: true });
    const oldTypes = Array.isArray(e.type) ? e.type : [];
    if (types.join('\u0000') !== oldTypes.join('\u0000')) {
      header = header.replace(/\[type=[^\]]*\]/g, '');
      const typeFields = types.map((v) => `[type=${v}]`).join('');
      header = header.replace(/(\[fmt=v3\])/, `$1${typeFields}`);
    }
  }

  let bodyLines;
  if (changes.body === undefined) {
    bodyLines = e.body.map((line) => String(line));
  } else {
    const bodyText = toLf(changes.body).replace(/\n+$/, '');
    bodyLines = bodyText === ''
      ? []
      : bodyText.split('\n').map((line) => (line.trim() === '' ? '' : `${pad}${line}`));
  }

  let itemLines;
  if (changes.items === undefined) {
    itemLines = e.items.map((line) => String(line));
  } else {
    itemLines = validateItems(changes.items).map((item) => `${pad}- ${item}`);
  }

  if (bodyLines.length === 0 && itemLines.length === 0) {
    throw new Error('正文和子项不能同时为空');
  }

  const out = [header, '', `${pad}**${title}**`];
  if (bodyLines.length > 0) out.push('', ...bodyLines);
  if (itemLines.length > 0) out.push('', ...itemLines);
  if (e.fence.length > 0) out.push('', ...e.fence.map((line) => String(line)));
  return { lines: out, title };
}

/**
 * 纯函数：修改一条 v3 日志。返回新文件文本（CRLF，结尾一个换行）。
 * 不跑生成器、不碰磁盘；调用方必须再让 build-index 校验。
 *
 * @param {string} text 当天文件全文。
 * @param {number} num 第几条。
 * @param {{title?:string, body?:string, items?:string[], project?:string, type?:string[]}} changes
 * @returns {string}
 */
export function updateDayText(text, num, changes = {}) {
  const { lf, lines } = sourceLines(text);
  const parsed = parseLog(lf);
  const entries = parsed.entries;
  const idx = entries.findIndex((e) => e.num === num);
  if (idx < 0) throw new Error(`找不到第 ${num} 条`);
  const e = entries[idx];
  if (e.fmt !== 'v3') throw new Error('界面编辑目前只支持 v3 条目');

  const block = entryBlock(lines, entries, idx);
  if (block.length === 0) throw new Error(`第 ${num} 条的源块为空`);
  const rebuilt = rebuildEntryBlock(e, { ...changes, __headerLine: block[0] });

  const prefix = trimTrailingBlank(lines.slice(0, entries[0].line - 1));
  const out = [];
  if (prefix.length > 0) out.push(...prefix);
  for (let i = 0; i < entries.length; i++) {
    const linesOfBlock = i === idx ? rebuilt.lines : entryBlock(lines, entries, i);
    if (out.length > 0) out.push('');
    out.push(...linesOfBlock);
  }
  return out.join('\n').replace(/\n/g, '\r\n') + '\r\n';
}

/** 删除后补号：修改块首行编号，并把旧编号宽度的缩进整体平移。 */
function renumberBlock(block, oldNum, newNum) {
  if (oldNum === newNum) return block;
  const oldPad = String(oldNum).length + 2;
  const newPad = String(newNum).length + 2;
  const delta = newPad - oldPad;
  const out = block.slice();
  out[0] = out[0].replace(/^(\s*)\d+\./, `$1${newNum}.`);
  if (delta !== 0) {
    for (let i = 1; i < out.length; i++) {
      const m = /^( *)/.exec(out[i]);
      if (!m || out[i].trim() === '') continue;
      const lead = m[1].length;
      if (lead >= oldPad) out[i] = ' '.repeat(Math.max(0, lead + delta)) + out[i].slice(lead);
    }
  }
  return out;
}

/**
 * 纯函数：删除一条 v3 日志并重排当天剩余条目的编号。
 * 保留各条目的原 id，build-index 会自动算新 id 并修所有 [id]/[ref]/[supersedes]。
 *
 * @param {string} text 当天文件全文。
 * @param {number} num 要删除的第几条。
 * @returns {string}
 */
export function deleteDayText(text, num) {
  const { lf, lines } = sourceLines(text);
  const parsed = parseLog(lf);
  const entries = parsed.entries;
  const idx = entries.findIndex((e) => e.num === num);
  if (idx < 0) throw new Error(`找不到第 ${num} 条`);
  if (entries.length <= 1) throw new Error('当天只有这一条；删整份文件请走 deleteLogEntry 的 deleteWholeDay 分支');
  if (entries[idx].fmt !== 'v3') throw new Error('界面删除目前只支持 v3 条目');

  const blocks = entries.map((e, i) => entryBlock(lines, entries, i));
  const remaining = [];
  for (let i = 0; i < blocks.length; i++) {
    if (i === idx) continue;
    remaining.push(blocks[i]);
  }

  const prefix = trimTrailingBlank(lines.slice(0, entries[0].line - 1));
  const out = [];
  if (prefix.length > 0) out.push(...prefix);
  let newNum = 0;
  for (let i = 0; i < entries.length; i++) {
    if (i === idx) continue;
    newNum += 1;
    const block = renumberBlock(blocks[i], entries[i].num, newNum);
    if (out.length > 0) out.push('');
    out.push(...block);
  }
  return out.join('\n').replace(/\n/g, '\r\n') + '\r\n';
}

/**
 * 读取一条日志当前所在文件并返回 { entry, target, text }。
 * @param {any} ctx
 * @param {string} cwd
 * @param {string} date
 * @param {number} num
 */
async function locateEntry(ctx, cwd, date, num) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('date 必须是 YYYY-MM-DD');
  if (!Number.isInteger(num) || num < 1) throw new Error('num 必须是正整数');
  const logDirAbs = ctx.fs.processPath(await ctx.fs.resolve(LOG_DIR, { cwd }));
  const { entries } = loadLogs(logDirAbs);
  const entry = entries.find((e) => e.date === date && e.num === num);
  if (!entry) throw new Error(`找不到 ${date} 第 ${num} 条`);
  const target = await ctx.fs.resolve(`${LOG_DIR}/${entry.file}`, { cwd });
  return { entry, target };
}

function changedTitleOf(e, changes) {
  return changes.title === undefined ? e.title : validateTitle(changes.title);
}

async function commitWithReport(ctx, cwd, date, messageTitle, policy) {
  const cr = await commitLogChanges(ctx, cwd, date, messageTitle, policy);
  const lines = [];
  if (cr.ok) {
    const n = cr.files || 0;
    lines.push(`已提交${cr.hash ? ` ${cr.hash}` : ''}${n > 1 ? `（含自动修复的其它文件，共 ${n} 个）` : ''}。`);
  } else {
    lines.push(`⚠ 提交失败：${cr.error}`, '改动已写入并通过生成器校验，未回滚；请手动 `git add` / `git commit`。');
  }
  return lines.join('\n');
}

/**
 * 改一条日志。只接受标题/正文/子项/项目键/type 事件类型，其余字段原样保留。
 * build-index 失败则恢复原文件并抛错。
 * @returns {Promise<{report:string, date:string, num:number}>}
 */
export async function updateLogEntry(ctx, cwd, session, args = {}) {
  const policy = resolveWorkspacePolicy(ctx, session);
  const date = String(args.date ?? '');
  const num = Number(args.num);
  const { entry, target } = await locateEntry(ctx, cwd, date, num);
  if (args.expectedId && entry.id && String(args.expectedId) !== entry.id) {
    throw new Error('这条日志已经被改动过，请刷新后再试');
  }
  const info = await ctx.fs.stat(target);
  const original = await ctx.fs.readText(target);
  const changes = {};
  for (const k of ['title', 'body', 'items', 'project', 'type']) {
    if (args[k] !== undefined) changes[k] = args[k];
  }
  if (Object.keys(changes).length === 0) throw new Error('没有要修改的字段');
  const changedTitle = changedTitleOf(entry, changes);
  const nextText = updateDayText(original, num, changes);

  const expected = info?.version !== undefined ? { kind: 'replaceIfVersion', version: info.version } : undefined;
  try {
    await ctx.fs.writeText(target, nextText, expected, undefined, policy);
  } catch (error) {
    if (error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED') {
      throw new Error('日志文件被修改过，请刷新后再试');
    }
    throw error;
  }

  let result;
  try {
    result = await runShell(ctx, `node ${generatorRelB(cwd)}`, cwd, policy);
  } catch (error) {
    await rollbackLogFile(ctx, target, true, original, policy);
    throw new Error(`跑 build-index 失败：${String(error)}；已回滚`);
  }
  if (result?.exitCode !== 0) {
    const output = [result?.stdout?.text, result?.stderr?.text].filter(Boolean).join('\n').trim();
    await rollbackLogFile(ctx, target, true, original, policy);
    throw new Error(`build-index 校验未通过（exit ${result?.exitCode ?? 'null'}），已回滚：\n${output || '(无输出)'}`);
  }

  const reportLines = [`✓ 已修改 ${date} 第 ${num} 条：${changedTitle}`, '索引已由 build-index 重新生成。'];
  const warns = extractWarns(result?.stdout?.text);
  if (warns) reportLines.push('', warns);
  reportLines.push('', await commitWithReport(ctx, cwd, date, `修改第 ${num} 条：${changedTitle}`, policy));
  return { report: reportLines.join('\n'), date, num };
}

/**
 * 删除一条日志。build-index 失败则恢复原文件并抛错。
 * @returns {Promise<{report:string, date:string, num:number}>}
 */
export async function deleteLogEntry(ctx, cwd, session, args = {}) {
  const policy = resolveWorkspacePolicy(ctx, session);
  const date = String(args.date ?? '');
  const num = Number(args.num);
  const { entry, target } = await locateEntry(ctx, cwd, date, num);
  if (args.expectedId && entry.id && String(args.expectedId) !== entry.id) {
    throw new Error('这条日志已经被改动过，请刷新后再试');
  }
  const info = await ctx.fs.stat(target);
  const original = await ctx.fs.readText(target);
  const entries = parseLog(original).entries;
  const onlyEntry = entries.length === 1;
  if (onlyEntry && entry.fmt !== 'v3') throw new Error('界面删除目前只支持 v3 条目');
  if (onlyEntry && args.deleteWholeDay !== true) throw new Error('当天只有这一条，删除会移除整份日志文件；请二次确认');
  if (!onlyEntry && args.deleteWholeDay === true) throw new Error('当天已经不止一条，请关闭删除窗口后重新打开');
  const nextText = onlyEntry ? null : deleteDayText(original, num);

  const expected = info?.version !== undefined ? { kind: 'replaceIfVersion', version: info.version } : undefined;
  try {
    if (onlyEntry) await ctx.fs.deleteFile(target, expected, undefined, policy);
    else await ctx.fs.writeText(target, nextText, expected, undefined, policy);
  } catch (error) {
    if (error?.code === 'FS_STALE_VERSION' || error?.code === 'FS_NOT_OBSERVED') {
      throw new Error('日志文件被修改过，请刷新后再试');
    }
    throw error;
  }

  let result;
  try {
    result = await runShell(ctx, `node ${generatorRelB(cwd)}`, cwd, policy);
  } catch (error) {
    await rollbackLogFile(ctx, target, true, original, policy);
    throw new Error(`跑 build-index 失败：${String(error)}；已回滚`);
  }
  if (result?.exitCode !== 0) {
    const output = [result?.stdout?.text, result?.stderr?.text].filter(Boolean).join('\n').trim();
    await rollbackLogFile(ctx, target, true, original, policy);
    throw new Error(`build-index 校验未通过（exit ${result?.exitCode ?? 'null'}），已回滚：\n${output || '(无输出)'}`);
  }

  const reportLines = onlyEntry
    ? [`✓ 已删除 ${date} 当天唯一一条：${entry.title}`, '当天日志文件已移除，索引已由 build-index 重新生成。']
    : [`✓ 已删除 ${date} 第 ${num} 条：${entry.title}`, '索引已由 build-index 重新生成，当天后续条目已补号。'];
  const warns = extractWarns(result?.stdout?.text);
  if (warns) reportLines.push('', warns);
  reportLines.push('', await commitWithReport(ctx, cwd, date, onlyEntry ? `删除当天唯一一条：${entry.title}` : `删除第 ${num} 条：${entry.title}`, policy));
  return { report: reportLines.join('\n'), date, num };
}
