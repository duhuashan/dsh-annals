/**
 * 项目键的自动晋升 —— 纯函数，零依赖。
 *
 * 干什么：日志条目可选带一个 `[project=KEY]`。AI 写日志时会尽量从
 * `日志\_项目词表.md` 里挑键、挑不到就留空（Tier A「几乎不要求用户」）。
 * 剩下的活交给这里：从**标题**里挖出反复出现的话题词，够格的（≥3 条、
 * ≥2 天）自动晋升进词表，下一轮注入就让 AI 看得到。用户日常零动作。
 *
 * 为什么只挖标题：标题是人为浓缩过的话题标签，比正文干净得多；正文里
 * 到处是「如果/当前/需要」这类高频虚词，挖正文只会淹出噪声。
 *
 * 为什么纯函数：晋升 = 「给一批已解析的条目 + 现有词表，算出一份变更计划」。
 * 这一步不碰文件、不碰 ctx，能把阈值、去重、上限这些边界钉死在单测里。
 * 真正落盘/提交在 lib/index.js 里做（它才知道 ctx 与 session）。
 */

import { normVocabKey, parseVocab } from '../assets/log-parse.mjs';

// 反复出现但从不构成「项目」的通用词。宁可漏晋升，也不要让词表被它们占满。
const STOP = new Set([
  '这个', '那个', '一次', '一下', '已经', '可以', '需要', '应该', '如果', '因为', '所以',
  '现在', '当前', '之前', '之后', '然后', '而是', '不是', '没有', '一个', '两个', '这样',
  '什么', '怎么', '为什', '时候', '地方', '东西', '问题', '情况', '状态', '内容', '位置',
  '日志', '条目', '记录', '本轮', '下轮', '功能', '方案', '改动', '修改', '实现', '代码',
  '脚本', '文件', '目录', '测试', '验证', '工作', '系统', '时间', '数据', '字段', '格式',
  '输出', '输入', '错误', '通过', '失败', '运行', '执行', '处理', '使用', '支持', '要求',
]);

/**
 * 从标题里抠候选术语：
 * - 拉丁词：长度 ≥3 的标识符片段（小写化），覆盖 DSH / annals / build-index 这类。
 * - 中文：一段连续汉字里所有 2~4 字的 n-gram —— 中文没空格，只能这么切；
 *   靠后面的「跨多条目出现」把噪声淘干净。
 *
 * @param {string} title
 * @returns {string[]}
 */
export function extractTitleTerms(title) {
  const s = String(title ?? '');
  const terms = new Set();
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}/g)) terms.add(m[0].toLowerCase());
  const runs = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of runs) {
    const max = Math.min(4, run.length);
    for (let n = 2; n <= max; n++) {
      for (let i = 0; i + n <= run.length; i++) {
        const t = run.slice(i, i + n);
        if (!STOP.has(t)) terms.add(t);
      }
    }
  }
  return [...terms];
}

/**
 * 算出「这批条目该往词表里晋升哪些键」。
 *
 * @param {object} opts
 * @param {{date:string, title:string, project?:string}[]} [opts.records] - 已解析条目（project 为空者参与）。
 * @param {string} [opts.vocabText] - 现有词表全文（可为空）。
 * @param {number} [opts.cap=12] - 词表容量上限（按「键」数算，不含别名）。
 * @param {number} [opts.minEntries=3] - 晋升门槛：至少出现在几条里。
 * @param {number} [opts.minDays=2] - 晋升门槛：至少跨几天。
 * @returns {{adds:{key:string,count:number,days:number}[], warnings:string[], candidates:{key:string,count:number,days:number}[]}}
 */
export function planPromotion({ records = [], vocabText = '', cap = 12, minEntries = 3, minDays = 2 } = {}) {
  const { rows, normalized } = parseVocab(vocabText);
  const stat = new Map(); // term -> { count, dates:Set }
  for (const r of records) {
    if (String(r?.project ?? '').trim() !== '') continue; // 已归类的跳过
    const date = String(r?.date ?? '');
    for (const t of extractTitleTerms(r?.title)) {
      const e = stat.get(t) ?? { count: 0, dates: new Set() };
      e.count += 1;
      if (date) e.dates.add(date);
      stat.set(t, e);
    }
  }

  // 够门槛、且没被词表覆盖。覆盖判据：候选与某个已有键/别名「互相包含」即算
  // 同一个项目 —— '登录崩' ⊆ '登录崩溃' 跳过；'登录崩溃处理' ⊇ '登录崩溃' 也跳过。
  const coveredByVocab = (term) => {
    const t = normVocabKey(term);
    for (const v of normalized) {
      if (!v) continue;
      if (v === t || v.includes(t) || t.includes(v)) return true;
    }
    return false;
  };
  let cands = [];
  for (const [term, e] of stat) {
    if (e.count < minEntries || e.dates.size < minDays) continue;
    if (coveredByVocab(term)) continue;
    cands.push({ key: term, count: e.count, days: e.dates.size });
  }

  // 去子串冗余：短词被更长的候选包含、且支撑度差不多 → 丢掉短的（「自动发」让给「自动发现」）。
  cands.sort((a, b) => b.key.length - a.key.length || b.count - a.count);
  const kept = [];
  for (const c of cands) {
    const subsumed = kept.some((k) => k.key.includes(c.key) && k.count >= c.count * 0.6);
    if (!subsumed) kept.push(c);
  }
  kept.sort((a, b) => b.count - a.count || b.key.length - a.key.length);

  const remaining = Math.max(0, cap - rows.length);
  const adds = kept.slice(0, remaining);
  const warnings = [];
  if (kept.length > remaining) {
    warnings.push(`还有 ${kept.length - remaining} 个候选因词表上限（${cap}）未晋升；要收就手工加行或删旧键`);
  }
  return { adds, warnings, candidates: kept };
}

/**
 * 把词表行渲染成 markdown 表（与 parseVocab 对称）。用于自动写回。
 *
 * @param {{key:string, aliases?:string[], desc?:string}[]} rows
 * @returns {string}
 */
export function renderVocabTable(rows) {
  const head = ['| 键 | 别名 | 一句话 |', '| --- | --- | --- |'];
  const body = rows.map((r) => `| ${r.key} | ${(r.aliases ?? []).join(',')} | ${r.desc ?? ''} |`);
  return [...head, ...body].join('\n');
}

/** 新词表的开头说明（首次创建时写）。 */
export const VOCAB_HEADER = [
  '# 项目词表',
  '',
  '> 这是 **可选** 的项目键清单。写日志时能从下表挑一个键就带上 `[project=键]`，挑不到就留空。',
  '> 日常不用维护：annals 会从反复出现的标题里自动往这里加行（≥3 条且 ≥2 天），每次变动单独 git 提交、可 revert。',
  '> 表头三列固定：键 / 别名（逗号分隔）/ 一句话。别名与键都能被 AI 认出来。',
  '',
].join('\n');
