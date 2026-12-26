// 提醒注入文案 —— core/reminder-prompt.js
//
// 只把本轮已有的线索排成短清单：变更路径、present 文件、环境路径、工具调用次数。
// 这些线索都可能有其他会话的份，也可能只是调用过、并没有改动；文案不能把它们
// 说成「本会话改的」。真正的判断留给拿到提醒的模型，依据它已有的本轮上下文。
import { REMINDER_INTRO_TEXT, REMINDER_TAIL_TEXT } from './prompts.js';

/** 每个清单最多列多少条/多少种工具。超过只写总数，避免注入一大段路径。 */
export const REMINDER_MAX_ITEMS = 12;

/** 路径/工具名都压成一行；Markdown 内联代码的反引号换成单引号。 */
function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function inlineCode(value) {
  return `\`${value.replace(/`/g, "'")}\``;
}

/**
 * 去重并清掉不是路径的东西；容忍测试/宿主偶尔给 `{ path }` 形状。
 * @param {unknown} value
 * @returns {string[]}
 */
function cleanPaths(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const raw = typeof item === 'string'
      ? item
      : item !== null && typeof item === 'object' && typeof item.path === 'string'
        ? item.path
        : '';
    const path = cleanText(raw);
    if (path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/**
 * @param {string} label
 * @param {string[]} paths
 * @param {{ total?: number, truncated?: boolean }} [options]
 * @returns {string}
 */
function listSection(label, paths, options = {}) {
  const total = Number.isFinite(options.total) ? Math.max(Number(options.total), paths.length) : paths.length;
  const notes = [`共 ${total} 个`];
  if (options.truncated === true) {
    notes.push(paths.length > 0 ? `清单被截断（只返回 ${paths.length} 个路径）` : '清单被截断');
  }
  if (paths.length > REMINDER_MAX_ITEMS) notes.push(`仅列前 ${REMINDER_MAX_ITEMS} 个`);

  const desc = notes.join('，');
  // 有些标题自带说明括号（如「补漏候选路径（…）」）；把数量并进同一个括号里。
  const head = label.endsWith('）')
    ? `- ${label.slice(0, -1)}，${desc}）：`
    : `- ${label}（${desc}）：`;
  const lines = [head];
  if (paths.length === 0) {
    lines.push('  - （未返回路径）');
  } else {
    for (const path of paths.slice(0, REMINDER_MAX_ITEMS)) lines.push(`  - ${inlineCode(path)}`);
  }
  return lines.join('\n');
}

/**
 * @param {unknown} tools - Map<string, number>、普通对象或 entries 数组。
 * @returns {string}
 */
function toolSection(tools) {
  let entries = [];
  if (tools instanceof Map) entries = [...tools.entries()];
  else if (Array.isArray(tools)) entries = tools;
  else if (tools !== null && typeof tools === 'object') entries = Object.entries(tools);

  const counts = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const name = cleanText(entry[0]);
    const count = Number(entry[1]);
    if (name.length === 0 || !Number.isFinite(count) || count <= 0) continue;
    counts.push([name, count]);
  }
  counts.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  if (counts.length === 0) return '- 本轮调用过的工具：未记录到';

  const shown = counts.slice(0, REMINDER_MAX_ITEMS).map(([name, count]) => `${inlineCode(name)}×${count}`);
  let line = `- 本轮调用过的工具（调用次数；不代表哪个工具改了什么）：${shown.join('、')}`;
  if (counts.length > REMINDER_MAX_ITEMS) line += `（另有 ${counts.length - REMINDER_MAX_ITEMS} 种未列）`;
  return line;
}

/**
 * 把线索排成提示词的小节。只输出有数据的小节；工具小节永远有（没有则写未记录到）。
 * @param {{
 *   official?: { paths?: string[], total?: number, truncated?: boolean },
 *   pathCandidates?: string[],
 *   presentFiles?: string[],
 *   envPaths?: string[],
 *   tools?: Map<string, number> | Record<string, number> | Array<[string, number]>,
 * }} facts
 * @returns {string}
 */
export function renderReminderFacts(facts = {}) {
  const blocks = [];
  if (facts.official !== undefined && facts.official !== null) {
    blocks.push(listSection('官方文件清单', cleanPaths(facts.official.paths), {
      total: facts.official.total,
      truncated: facts.official.truncated === true,
    }));
  }

  const pathCandidates = cleanPaths(facts.pathCandidates);
  if (pathCandidates.length > 0) {
    blocks.push(listSection('补漏候选路径（命令里点名、轮尾确认有变化）', pathCandidates));
  }

  const presentFiles = cleanPaths(facts.presentFiles);
  if (presentFiles.length > 0) {
    blocks.push(listSection('本轮 present 的文件', presentFiles));
  }

  const envPaths = cleanPaths(facts.envPaths);
  if (envPaths.length > 0) {
    blocks.push(listSection('有变化的环境路径', envPaths));
  }

  blocks.push(toolSection(facts.tools));
  return blocks.join('\n');
}

/**
 * @param {'files' | 'present' | 'env'} kind
 * @param {object} facts
 * @returns {string}
 */
export function buildReminderSummary(kind, facts = {}) {
  if (kind === 'files') {
    const officialTotal = facts.official !== undefined && facts.official !== null
      ? Number(facts.official.total)
      : 0;
    const count = Number.isFinite(officialTotal) && officialTotal > 0
      ? officialTotal
      : cleanPaths(facts.pathCandidates).length;
    return count > 0 ? `检测到 ${count} 个文件变化，尚未写今日日志` : '检测到文件变化，尚未写今日日志';
  }
  if (kind === 'present') {
    const count = cleanPaths(facts.presentFiles).length;
    return count > 0 ? `本轮 present 交付了 ${count} 个文件，尚未写今日日志` : '本轮 present 交付了文件，尚未写今日日志';
  }
  if (kind === 'env') {
    const count = cleanPaths(facts.envPaths).length;
    return count > 0 ? `环境有 ${count} 个路径变化，尚未写今日日志` : '环境有路径变化，尚未写今日日志';
  }
  return '本轮未写今日日志';
}

/**
 * @param {'files' | 'present' | 'env'} kind
 * @param {object} facts
 * @returns {{ text: string, summary: string }}
 */
export function buildReminderMessage(kind, facts = {}) {
  const intro = REMINDER_INTRO_TEXT[kind];
  if (typeof intro !== 'string') throw new TypeError(`未知提醒类型：${String(kind)}`);
  return {
    text: `${intro}\n\n${renderReminderFacts(facts)}\n\n${REMINDER_TAIL_TEXT}`,
    summary: buildReminderSummary(kind, facts),
  };
}
