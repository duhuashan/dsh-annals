// 消息构造 —— core/messages.js
import { randomUUID } from 'node:crypto';
import { SKILL_NAME } from './paths.js';

// ============================================================================
// 消息构造（复刻 createUserMessage，避免 import @deepseek-ai/dsh-llm）
// ============================================================================

/**
 * 深冻结 —— 复刻 `createMessage` 的要求：消息发布前必须冻结，防止下游改动。
 * @param {any} value - 任意对象图。
 * @returns {any} 同一个对象，已就地冻结。
 */
export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/**
 * 构造一条 user 消息。
 * `form: 'notice'` 表示「一件刚发生的事，不取代任何东西」，需要一行摘要（≤120 字符）。
 * @param {string} text - 模型可见正文。
 * @param {string} summary - 折叠状态下的一行说明。
 * @returns {object} 冻结的 user 消息。
 */
export function makeUserMessage(text, summary) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SKILL_NAME, form: 'notice', summary },
  });
}

/**
 * `tool/call` 的 `arguments` 是模型原样产出的 JSON 字符串，可能不合法。
 * @param {unknown} raw - 原始参数字符串。
 * @returns {Record<string, any>} 解析结果，失败时给空对象。
 */
export function parseArgs(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 从消息的 content 块里拼出纯文本。
 * @param {unknown} content - 消息 content 数组。
 * @returns {string} 所有 text 块拼接结果。
 */
export function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map((block) => block.text)
    .join('\n');
}

/**
 * 本地时区的 YYYY-MM-DD（日志按用户所在时区分天，不是 UTC）。
 * @param {Date} [now] - 测试用固定时间。
 * @returns {string} 日期字符串。
 */
export function localDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
