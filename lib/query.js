/**
 * query.js —— 日志检索。给 `annals_query` 工具用的纯逻辑，不碰 ctx。
 *
 * 设计目标（2026-10-25 定案，见日志 2026-10-25 与 grilling 十一问）：
 * 让模型在「这件事好像做过」的瞬间花一次工具调用就能确认，而不是重做一遍。
 *
 * 三个刻意的取舍：
 *
 * 1. **全库打分，标题权重最高**。每次查询都用 BM25F 对全库条目打分，不再先扫标题再
 *    决定要不要下钻正文。标题权重最高、正文与子项等权、代码围栏最低，排序仍天然偏向
 *    标题 —— 但所有条目都会参与竞争。
 *
 * 2. **返回片段而不是全文**。模型拿到片段后如果真需要细节会自己 read 那个锚点。
 *    直接把全文塞进上下文，等于用检索的成本做读取的事，而且会挤掉它本来要干的活。
 *    价值在于「把范围从 25 万字符缩到 3 条」，省的是筛的时间不是找的时间。
 *
 * 3. **空结果必须说清楚搜的是什么范围**。零命中时回一句「共 N 条 / M 个文件，
 *    范围 = 日志\*.md 的标题与正文，不含其他文档。这里搜不到不代表从未做过」——
 *    否则模型会把「没搜到」当成「没做过」，那比不搜更糟。
 *
 * 零依赖（只用 node:fs / node:path）。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseLog } from '../assets/log-parse.mjs';

// BM25F 字段权重：标题 > 正文 = 子项 > 代码围栏。
const FIELD_WEIGHTS = { title: 3, body: 1, items: 1, fence: 0.3 };
const BM25_K1 = 1.2;
const BM25_B = 0.75;

// 低于最高分这个比例的命中直接丢掉。
// 没有它的话，只在一个子项里蹭到一次「插件」的低分条目也会挤进结果，
// 把真正相关的那几条淹掉 —— 检索最怕的不是漏，是噪声排在有价值的结果旁边。
const REL_FLOOR = 0.25;

// 这里刻意没有「绝对分数线」（曾经有过 `ABSTAIN_FLOOR = 10.2`），别再把它加回来：
// BM25F 分随查询词条数一起涨、跨查询不可比 —— 短查询（「缓存」「重启」）全库 top-1
// 只有 1～8 分，整句随便二三十分，任何固定线都会把短查询整批判成「库里没有」。
// 弱结果不靠分数线挡，靠 render() 末尾「另有 N 条只蹭到了查询中的个别词」提示模型别硬信。

// 检索片段窗口：前 120 + 后 200 = 320 字。初值 320，待评测集回标后收敛。
const WINDOW_AHEAD = 120;
const WINDOW_BEHIND = 200;
// 界面检索的规范化摘要窗口（viewSnippet 专用）：固定 120 字，前面留 20 字上下文。
const VIEW_EXCERPT_BEFORE = 20;
const VIEW_EXCERPT_LEN = 120;

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 20;

const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;
// 关系字段里的条目 id 形态；文件路径等非 hex 值不算条目关系。
const RELATION_ID_RE = /^[0-9a-f]{6,16}$/;

/**
 * 切词。空格分词 → 每段再按「中文段 / 非中文段」拆开 → 中文补 bigram。
 *
 * 为什么要拆中英混排：`非git` 如果整体当一个词，中文部分只剩单字「非」，
 * 而「非」几乎每条都有，等于凭空塞进一个万能词。拆成 `非` + `git` 之后，
 * `git` 才是那个真正有区分度的词。
 *
 * 为什么要 bigram：中文没有词边界，「重启插件」不切就搜不到「重启」。
 * 切成 bigram（重启 / 启插 / 插件）后能命中，代价是产生「启插」这种无意义片段 ——
 * 但它们几乎不会单独出现在日志里，实际不带来假命中。
 *
 * 单字只在**整段就只有一个字**时才留（搜「坑」这种），不作为 bigram 的副产品。
 *
 * @param {string} q 原始查询。
 * @returns {string[]} 去重后的小写词条。
 */
export function tokenize(q) {
  const raw = String(q ?? '').toLowerCase();
  const out = new Set();
  for (const part of raw.split(/[\s,，、;；|]+/)) {
    const s = part.trim();
    if (!s) continue;
    // 整段原样留一份（精确短语）
    out.add(s);
    // 按「中文 / 非中文」切段
    for (const seg of s.match(/[\u4e00-\u9fff]+|[^\u4e00-\u9fff]+/g) ?? []) {
      if (!/[\u4e00-\u9fff]/.test(seg)) {
        const t = seg.trim();
        if (t) out.add(t);
        continue;
      }
      // 单字只在「整个查询就这一个字」时才收。`非git` 里的「非」不能收 ——
      // 它在 187 条里几乎处处都有，收进来等于给每条都白送一个命中。
      if (seg.length === 1) {
        if (s === seg) out.add(seg);
        continue;
      }
      for (let i = 0; i + 2 <= seg.length; i++) out.add(seg.slice(i, i + 2));
    }
  }
  return [...out];
}

// 寒暄与虚词的候选词。**这里不用管顺序** —— 下面拼正则时会按长度倒序，
// 理由见 `FILLER_CN_RE` 的注释。
const FILLER_CN = [
  '你好', '您好',
  '请你', '请帮', '帮忙', '帮我看看', '帮我查查', '帮我找找', '帮我', '你帮我',
  '麻烦你', '麻烦', '劳驾', '辛苦你', '辛苦', '谢谢', '多谢', '感谢你', '感谢',
  '请问', '问一下', '想问一下', '我想问一下', '我想问', '我想知道',
  '你可不可以', '可不可以', '能不能', '能否', '可以吗',
  '给我', '看看', '查查', '查一下', '查查', '找找', '瞧瞧',
  '然后', '接着', '另外', '还有', '顺便', '对了',
];

/**
 * 中文寒暄词的正则。**必须按长度倒序拼接** —— `/g` 是位置驱动的，从左到右
 * 在每个位置依次尝试候选：若「我想问」排在「我想问一下」前面，那么
 * 「我想问一下检索…」会在位置 0 被「我想问」吃掉，留下「一下，检索…」这半截
 * 残渣，既是新噪声，又把分母算错。
 */
const FILLER_CN_RE = new RegExp(
  [...new Set(FILLER_CN)].sort((a, b) => b.length - a.length).join('|'),
  'g',
);

// 英文寒暄只剥**开头**的，且要求词边界 —— 全局替换会把 `this` 里的 `hi` 挖掉。
const FILLER_EN_RE = /^(?:hi|hello|hey)\b[\s,，。!！~～]*/i;

// 句尾语气词。只在后面跟空白或标点（或串尾）时剥，避免把 `吧台` 挖成 `台`。
const FILLER_TAIL_RE = /(?:吧|呢|啊|哦|嘛|哈|呀|啦)(?=[\s,，。?？!！~～]|$)/g;

/**
 * 把用户原话洗成可以拿去检索的一串。
 *
 * 为什么要洗：寒暄词会被切成额外的查询词（含 bigram），它们一个都不可能出现在日志里，
 * 只会稀释真正关键词的匹配密度；「你好，能不能帮我看看…」这类前缀会把有效词的 BM25F
 * 得分拉低，让泛词盖过真正要找的关键词。
 *
 * 为什么**只**剥寒暄不删技术词：判断「哪部分是技术词」需要意图理解，那正是这个
 * 插件刻意不做的事（`lib/index.js` 里漏查探测那段的注释解释过：意图分类最容易错，
 * 判错等于静默不检索）。剥寒暄只需要一张固定词表，错了也只是少剥几个字。
 *
 * 为什么取**最后** N 字：用户提问的实质内容通常在句尾（「…为什么会这样」「…
 * 要怎么改」），前面往往是铺垫。截断只发生在超长消息上，阈值内原样返回。
 *
 * @param {string} text 原始用户消息。
 * @param {number} [maxChars] 最多保留多少字符（从尾部取）。
 * @returns {string} 清洗后的一行文本；没有实质内容时返回空串。
 */
export function normalizeUserText(text, maxChars = 300) {
  let s = String(text ?? '');
  if (s === '') return '';
  // 换行压成空格：tokenize 会按空白切分，留着换行只是给分母多加几个字符。
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(FILLER_EN_RE, ' ');
  s = s.replace(FILLER_CN_RE, ' ');
  s = s.replace(FILLER_TAIL_RE, ' ');
  // 剥完可能留下多余空格与孤零零的标点。
  s = s.replace(/\s+/g, ' ').replace(/^[\s,，。!！?？、;；:：~～-]+/, '').trim();
  if (s === '') return '';
  // 只有标点 / 只有一个字的算不上实质内容 —— 拿去查只会命中一切。
  if (s.replace(/[^\u4e00-\u9fff\w]/g, '').length < 2) return '';
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 300;
  return s.length > limit ? s.slice(s.length - limit) : s;
}

/**
 * 载入全部日志。返回按日期升序的条目数组。
 *
 * 按文件缓存解析结果：`/annals/api` 每个请求都调它，Web 视图一次挂载要 47 次
 * （1 次 tree + 每天 1 次 day），全库重解析实测 565ms，是切回视图卡顿的主因。
 * 缓存键是 (绝对路径, mtimeMs, size)，日志写完文件必变，不会读到旧内容；
 * 文件被删/改名则自然从遍历结果里消失。
 *
 * @param {string} logDir `日志\` 的绝对路径。
 * @returns {{entries: object[], fileCount: number, charTotal: number, version: string}}
 */

// 单文件解析缓存。条目对象跨调用共享，调用方按只读对待（search 等会 spread 出新对象）。
const fileCache = new Map(); // abs path -> { mtimeMs, size, chars, entries }

export function loadLogs(logDir) {
  const entries = [];
  let fileCount = 0;
  let charTotal = 0;
  const files = [];
  (function walk(absDir, relDir) {
    let list;
    try {
      list = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (d.isDirectory()) {
        if (/^\d{4}-\d{2}$/.test(d.name)) walk(join(absDir, d.name), relDir ? `${relDir}/${d.name}` : d.name);
      } else if (DATE_FILE_RE.test(d.name)) {
        files.push(relDir ? `${relDir}/${d.name}` : d.name);
      }
    }
  })(logDir, '');
  files.sort();
  const stamps = [];
  for (const name of files) {
    const abs = join(logDir, name);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      fileCache.delete(abs);
      continue;
    }
    let parsed = fileCache.get(abs);
    if (!parsed || parsed.mtimeMs !== stat.mtimeMs || parsed.size !== stat.size) {
      let text;
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        fileCache.delete(abs);
        continue;
      }
      const base = name.split('/').pop();
      const date = base.slice(0, -3);
      const result = parseLog(text);
      parsed = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        chars: text.length,
        entries: result.entries.map((e) => ({
          date,
          file: name,
          num: e.num,
          line: e.line,
          title: e.title,
          time: e.time,
          tier: e.tier,
          type: e.type || [],
          project: e.project,
          session: e.session || '',
          id: e.id,
          fmt: e.fmt,
          ref: e.ref,
          supersedes: e.supersedes,
          chars: e.chars,
          body: e.body,
          items: e.items,
          fence: e.fence,
          bodySrc: e.bodySrc || [],
          itemsSrc: e.itemsSrc || [],
          fenceSrc: e.fenceSrc || [],
        })),
      };
      fileCache.set(abs, parsed);
    }
    fileCount++;
    charTotal += parsed.chars;
    for (const e of parsed.entries) entries.push(e);
    stamps.push(`${name}:${stat.mtimeMs}:${stat.size}`);
  }
  const version = createHash('sha1').update(stamps.join('|')).digest('hex').slice(0, 12);
  return { entries, fileCount, charTotal, version };
}

/**
 * 把一条目四个字段转成小写文本。
 */
function fieldTextsOf(e) {
  return {
    title: String(e.title ?? '').toLowerCase(),
    body: (e.body ?? []).join('\n').toLowerCase(),
    items: (e.items ?? []).join('\n').toLowerCase(),
    fence: (e.fence ?? []).join('\n').toLowerCase(),
  };
}

/**
 * 某词在字段文本里出现的次数（允许重叠，和 bigram 的滑动窗口一致）。
 */
function countTerm(text, term) {
  if (!term) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at < 0) break;
    count++;
    from = at + 1;
  }
  return count;
}

/**
 * 字段长度，按中文 bigram / 非中文词块计，用于 BM25 的长度归一。
 */
function fieldLength(text) {
  let n = 0;
  for (const seg of String(text ?? '').match(/[\u4e00-\u9fff]+|[a-z0-9][a-z0-9_.\-]*/g) ?? []) {
    if (/[\u4e00-\u9fff]/.test(seg)) {
      if (seg.length > 1) n += seg.length - 1;
    } else {
      n++;
    }
  }
  return n;
}

/**
 * 给全库建 BM25F 的字段词频、字段长度和文档频率。
 */
function buildBm25Stats(entries, tokens) {
  const docs = entries.map((e) => {
    const fields = fieldTextsOf(e);
    const lens = {
      title: fieldLength(fields.title),
      body: fieldLength(fields.body),
      items: fieldLength(fields.items),
      fence: fieldLength(fields.fence),
    };
    const tfs = new Map();
    for (const t of tokens) {
      const tf = {
        title: countTerm(fields.title, t),
        body: countTerm(fields.body, t),
        items: countTerm(fields.items, t),
        fence: countTerm(fields.fence, t),
      };
      if (tf.title || tf.body || tf.items || tf.fence) tfs.set(t, tf);
    }
    return { e, fields, lens, tfs };
  });
  const N = docs.length;
  const avg = {};
  for (const f of Object.keys(FIELD_WEIGHTS)) {
    avg[f] = N ? docs.reduce((sum, d) => sum + d.lens[f], 0) / N : 0;
  }
  const df = new Map(tokens.map((t) => [t, 0]));
  for (const d of docs) {
    for (const t of tokens) {
      if (d.tfs.has(t)) df.set(t, df.get(t) + 1);
    }
  }
  const idf = new Map();
  for (const t of tokens) {
    const n = df.get(t) ?? 0;
    idf.set(t, Math.log((N - n + 0.5) / (n + 0.5) + 1));
  }
  return { docs, avg, idf };
}

/**
 * BM25F 打分。字段内词频是出现次数（不再用 includes 的布尔命中）。
 * 返回 `{ score, where }`，score 为 0 表示没有词条命中或 idf 为 0。
 */
function scoreEntry(doc, tokens, idf, avg) {
  const { lens, tfs } = doc;
  let score = 0;
  let hasTitle = false;
  let hasBody = false;
  let hasItems = false;
  let hasFence = false;
  for (const t of tokens) {
    const tf = tfs.get(t);
    if (!tf) continue;
    let pseudo = 0;
    for (const f of Object.keys(FIELD_WEIGHTS)) {
      if (!tf[f] || !avg[f]) continue;
      pseudo += FIELD_WEIGHTS[f] * tf[f] / (1 - BM25_B + BM25_B * lens[f] / avg[f]);
    }
    if (!pseudo) continue;
    const w = idf.get(t) ?? 0;
    score += w * (pseudo * (BM25_K1 + 1)) / (pseudo + BM25_K1);
    if (tf.title) hasTitle = true;
    if (tf.body) hasBody = true;
    if (tf.items) hasItems = true;
    if (tf.fence) hasFence = true;
  }
  if (!(score > 0)) return { score: 0, where: '' };

  const where = hasTitle ? '标题' : hasBody ? '正文' : hasItems ? '子项' : hasFence ? '代码' : '';
  return { score, where };
}

/**
 * 取片段。在正文/子项/代码里收集所有查询词命中位置，用宽度上限 320 字的
 * 滑动窗口覆盖尽可能多的不同查询词；并列取窗口更窄（span 更小）、再取起点更前。
 * 标题不参与片段，正文无命中返回空串。
 *
 * @param {object} e 条目。
 * @param {string[]} tokens 词条。
 * @returns {string} 片段（可能为空）。
 */
function snippetOf(e, tokens) {
  const parts = [...e.body, ...e.items, ...e.fence];
  if (parts.length === 0) return '';
  const text = parts.join('\n');
  const lower = text.toLowerCase();
  const maxWidth = WINDOW_AHEAD + WINDOW_BEHIND;
  const uniqueTokens = [...new Set(tokens.filter(Boolean))];
  const occ = [];
  for (let ti = 0; ti < uniqueTokens.length; ti++) {
    const t = uniqueTokens[ti];
    let at = 0;
    while ((at = lower.indexOf(t, at)) >= 0) {
      // 超长 token 无法整体塞进窗口时，最多让它占到窗口宽度，避免死循环/无候选。
      occ.push({ pos: at, end: Math.min(at + t.length, at + maxWidth), token: ti });
      at += 1;
    }
  }
  if (occ.length === 0) return '';
  occ.sort((a, b) => a.pos - b.pos || a.end - b.end || a.token - b.token);

  const counts = new Map();
  let distinct = 0;
  let left = 0;
  let best = null;
  const maxEnds = [];

  const addOcc = (i) => {
    const ev = occ[i];
    const n = counts.get(ev.token) ?? 0;
    counts.set(ev.token, n + 1);
    if (n === 0) distinct++;
    while (maxEnds.length > 0 && occ[maxEnds[maxEnds.length - 1]].end <= ev.end) maxEnds.pop();
    maxEnds.push(i);
  };
  const removeOcc = (i) => {
    const ev = occ[i];
    const n = counts.get(ev.token) - 1;
    if (n === 0) {
      counts.delete(ev.token);
      distinct--;
    } else {
      counts.set(ev.token, n);
    }
  };
  const dropStaleMaxEnds = () => {
    while (maxEnds.length > 0 && maxEnds[0] < left) maxEnds.shift();
  };

  for (let right = 0; right < occ.length; right++) {
    addOcc(right);
    while (left <= right && occ[maxEnds[0]].end - occ[left].pos > maxWidth) {
      removeOcc(left);
      left++;
      dropStaleMaxEnds();
    }
    // 去掉窗口左端重复的同一 token：覆盖不变，但 span 更窄，符合并列规则。
    while (left < right && (counts.get(occ[left].token) ?? 0) > 1) {
      removeOcc(left);
      left++;
      dropStaleMaxEnds();
    }
    const start = occ[left].pos;
    const end = occ[maxEnds[0]].end;
    const span = end - start;
    if (
      best === null ||
      distinct > best.distinct ||
      (distinct === best.distinct && (span < best.span || (span === best.span && start < best.start)))
    ) {
      best = { distinct, span, start, end };
    }
  }
  if (best === null) return '';

  let from = Math.max(0, best.start - WINDOW_AHEAD);
  let to = Math.min(text.length, from + maxWidth);
  if (to < best.end) {
    to = Math.min(text.length, best.end);
    from = Math.max(0, to - maxWidth);
  }
  let s = text.slice(from, to).replace(/\s+/g, ' ').trim();
  if (from > 0) s = `…${s}`;
  if (to < text.length) s = `${s}…`;
  return s;
}

/**
 * 检索。单阶段：BM25F 给全库打分，按相对最高分过滤后取前 limit 条。
 *
 * 没有绝对分数线：只有「全库没有任何查询词命中」才会返回空，
 * 理由见文件上方 `REL_FLOOR` 后面那段注释。
 *
 * @param {object[]} entries 全部条目。
 * @param {string} query 查询串。
 * @param {number} [limit] 返回条数上限。
 * @returns {{hits: object[], candidateCount: number}} candidateCount 是相对阈值过滤前的候选总数。
 */
export function search(entries, query, limit = DEFAULT_LIMIT) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return { hits: [], candidateCount: 0 };
  const { docs, avg, idf } = buildBm25Stats(entries, tokens);

  const all = [];
  for (const doc of docs) {
    const s = scoreEntry(doc, tokens, idf, avg);
    if (s.score > 0) all.push({ e: doc.e, s });
  }
  all.sort((a, b) => b.s.score - a.s.score);
  const top = all.length > 0 ? all[0].s.score : 0;
  const kept = all
    .filter((x) => x.s.score >= top * REL_FLOOR)
    .slice(0, limit);
  return {
    hits: kept.map(({ e, s }) => ({ ...e, score: s.score, where: s.where, snippet: snippetOf(e, tokens) })),
    candidateCount: all.length,
  };
}

/**
 * 每个词在全库出现在多少条里。用来判断「这个词太泛了」。
 *
 * @param {object[]} entries 全部条目。
 * @param {string[]} tokens 词条。
 * @returns {Array<{token: string, count: number}>} 按出现条数降序。
 */
export function termFrequency(entries, tokens) {
  return tokens
    .map((t) => {
      const lt = t.toLowerCase();
      let count = 0;
      for (const e of entries) {
        const hay = `${e.title}\n${e.body.join('\n')}\n${e.items.join('\n')}`.toLowerCase();
        if (hay.includes(lt)) count++;
      }
      return { token: t, count };
    })
    .sort((a, b) => b.count - a.count);
}

// ---------------------------------------------------------------------------
// 界面检索（日志 View / 原日志看板口径）。与给模型用的 search() 分开：
// - 支持旧看板的 "短语"、-排除、A OR B；
// - 不走 IDF 覆盖率截断，避免排除型/长句查询被阈值吞掉；
// - 返回总数和排序方式，供页面分页展示。
// ---------------------------------------------------------------------------

/**
 * 把界面查询串拆成谓词。
 * 支持双引号短语、-排除（紧跟词）、大写 OR（左右两侧任一命中）。
 * 空查询返回四类均为空。
 */
export function parseViewQuery(query) {
  const raw = String(query ?? '');
  const tokens = [];
  let buf = '';
  let inQuote = false;
  for (const ch of raw) {
    if (ch === '"') {
      if (inQuote) {
        if (buf) tokens.push({ text: buf, phrase: true });
        buf = '';
      } else if (buf) {
        tokens.push({ text: buf, phrase: false });
        buf = '';
      }
      inQuote = !inQuote;
    } else if (inQuote) {
      buf += ch;
    } else if (/\s/.test(ch)) {
      if (buf) {
        tokens.push({ text: buf, phrase: false });
        buf = '';
      }
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push({ text: buf, phrase: inQuote });

  const orMember = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i].phrase && tokens[i].text === 'OR') {
      if (i - 1 >= 0) orMember.add(i - 1);
      if (i + 1 < tokens.length) orMember.add(i + 1);
    }
  }
  const pred = { must: [], any: [], exclude: [], phrases: [] };
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (!tk.phrase && tk.text === 'OR') continue;
    if (tk.phrase) {
      if (tk.text.trim()) pred.phrases.push(tk.text.toLowerCase());
      continue;
    }
    if (tk.text.startsWith('-') && tk.text.length > 1) {
      pred.exclude.push(tk.text.slice(1).toLowerCase());
      continue;
    }
    if (!tk.text.trim() || tk.text === '-') continue;
    if (orMember.has(i)) pred.any.push(tk.text.toLowerCase());
    else pred.must.push(tk.text.toLowerCase());
  }
  return pred;
}

function viewHaystack(e) {
  return [e.title || '', ...(e.body || []), ...(e.items || []), ...(e.fence || [])].join('\n').toLowerCase();
}

export function matchViewEntry(e, pred) {
  const hay = viewHaystack(e);
  for (const p of pred.phrases) if (!hay.includes(p)) return false;
  for (const w of pred.must) if (!hay.includes(w)) return false;
  if (pred.any.length && !pred.any.some((w) => hay.includes(w))) return false;
  for (const w of pred.exclude) if (hay.includes(w)) return false;
  return true;
}

function viewSnippet(e, pred) {
  // 界面检索的规范化摘要：所有命中一视同仁，不因命中在标题还是正文而有无摘要。
  // 固定窗口 120 字（前面留 20 字上下文）：正文里有查询词就围绕最早出现位置开窗，
  // 只在标题命中（正文无词）就取正文开头；窗口外补省略号。
  const text = [...(e.body || []), ...(e.items || []), ...(e.fence || [])].join('\n').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  const words = [...pred.phrases, ...pred.must, ...pred.any].filter(Boolean);
  let at = -1;
  let atLen = 0;
  for (const w of words) {
    const p = lower.indexOf(w);
    if (p < 0) continue;
    if (at < 0 || p < at || (p === at && w.length > atLen)) {
      at = p;
      atLen = w.length;
    }
  }
  const start = at < 0 ? 0 : Math.min(Math.max(0, at - VIEW_EXCERPT_BEFORE), Math.max(0, text.length - VIEW_EXCERPT_LEN));
  const end = Math.min(text.length, start + VIEW_EXCERPT_LEN);
  let s = text.slice(start, end);
  if (start > 0) s = `…${s}`;
  if (end < text.length) s = `${s}…`;
  return s;
}

/**
 * 界面检索。空查询返回空结果；排序：relevance | date | length。
 * relevance 用全库 BM25F 裸分（不套 REL_FLOOR、不截断命中）；date/length 不变。
 * @param {object[]} entries
 * @param {string} query
 * @param {{sort?: string, limit?: number, offset?: number}} [options]
 */
export function searchView(entries, query, options = {}) {
  const sort = options.sort === 'date' || options.sort === 'length' ? options.sort : 'relevance';
  const limit = Math.max(1, Math.min(Number(options.limit) || 100, 300));
  const offset = Math.max(0, Number(options.offset) || 0);
  const pred = parseViewQuery(query);
  const hasTerm = pred.must.length + pred.any.length + pred.phrases.length + pred.exclude.length > 0;
  if (!hasTerm) return { query: String(query ?? ''), sort, hits: [], total: 0, truncated: false, pred, scanned: 0 };
  const tokens = sort === 'relevance'
    ? tokenize([...pred.must, ...pred.any, ...pred.phrases].join(' '))
    : [];
  const stats = sort === 'relevance' && tokens.length > 0 ? buildBm25Stats(entries, tokens) : null;
  const scored = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!matchViewEntry(e, pred)) continue;
    let score = 0;
    if (stats) score = scoreEntry(stats.docs[i], tokens, stats.idf, stats.avg).score;
    scored.push({ e, score });
  }
  if (sort === 'date') scored.sort((a, b) => (a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : b.e.num - a.e.num));
  else if (sort === 'length') scored.sort((a, b) => (b.e.chars - a.e.chars) || (a.e.date < b.e.date ? 1 : -1));
  else scored.sort((a, b) => (b.score - a.score) || (a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : b.e.num - a.e.num));
  const page = scored.slice(offset, offset + limit);
  return {
    query: String(query ?? ''),
    sort,
    hits: page.map(({ e, score }) => ({ ...e, score: Math.round(score * 1000) / 1000, snippet: viewSnippet(e, pred) })),
    total: scored.length,
    truncated: offset + limit < scored.length,
    pred,
    scanned: entries.length,
  };
}

/**
 * 把检索结果渲染成给模型看的文本。
 *
 * 四段提示各自对应一种「模型会误判」的情形，见文件头注释。
 *
 * @param {object} result `search()` 的返回。
 * @param {object} ctx `{ query, limit, entries, fileCount, charTotal }`。
 * @returns {string}
 */
/**
 * 从全库条目建「被取代」反向表：supersedes 的值是被取代条目的 id。
 * 返回 Map<id, {date, num, title}>（指向取代它的那条），供查询结果标注。
 */
export function buildSupersededBy(entries) {
  const map = new Map();
  for (const e of entries) {
    for (const s of (e.supersedes || [])) {
      if (typeof s === 'string' && /^[0-9a-f]{6,16}$/.test(s)) {
        map.set(s, { date: e.date, num: e.num, title: e.title });
      }
    }
  }
  return map;
}

/**
 * 从全库条目建「被取代」反向表（render 用）：存取代者的 id + 标题。
 * 与 buildSupersededBy 的旧 {date,num,title} 过渡性并存，Web 迁移后再合并。
 */
export function buildSupersededForRender(entries) {
  const map = new Map();
  for (const e of entries) {
    for (const s of (e.supersedes || [])) {
      if (typeof s === 'string' && RELATION_ID_RE.test(s)) {
        map.set(s, { id: e.id, title: e.title });
      }
    }
  }
  return map;
}

/**
 * 从全库条目建「被引用」反向表：Map<被引用id, Array<{id,title}>>。
 * 只收 hex 条目 id；ref 里的文件路径不收。
 */
export function buildRefsBy(entries) {
  const map = new Map();
  for (const e of entries) {
    for (const r of (e.ref || [])) {
      if (typeof r === 'string' && RELATION_ID_RE.test(r)) {
        const list = map.get(r);
        const item = { id: e.id, title: e.title };
        if (list) list.push(item);
        else map.set(r, [item]);
      }
    }
  }
  return map;
}

export function render(result, ctx) {
  const { query, limit, entries, fileCount, charTotal } = ctx;
  const { hits, candidateCount } = result;

  if (entries.length === 0) {
    return `日志里还没有任何条目（${fileCount} 个文件，${charTotal} 字符）。先写一条再来查。`;
  }

  const lines = [];
  lines.push(`匹配「${query}」：${hits.length} 条（范围 标题 + 正文，日志全库 ${entries.length} 条）`);
  lines.push('');
  if (hits.length === 0) {
    lines.push('**这里搜不到不代表从未做过** —— 可能当时用了别的说法，也可能只记在了别的文档里。');
    lines.push('换个说法再试一次，或者直接读 `日志/_日志索引.md` 的标题列表扫一眼。');
    return lines.join('\n').trimEnd();
  }

  const entryById = new Map();
  for (const e of entries) {
    if (e.id) entryById.set(e.id, { title: e.title });
  }
  const supersededBy = buildSupersededForRender(entries);
  const refsBy = buildRefsBy(entries);
  const relationText = (id, title) => (title ? `${id}「${title}」` : `${id}`);

  for (const h of hits) {
    const idPart = h.id ? ` ${h.id}` : '';
    lines.push(`- ${h.date}${idPart} **${h.title}**`);
    if (h.snippet) lines.push(`  ${h.snippet}`);
    const outRefs = (Array.isArray(h.ref) ? h.ref : [])
      .filter((v) => typeof v === 'string' && RELATION_ID_RE.test(v))
      .map((id) => relationText(id, entryById.get(id)?.title));
    if (outRefs.length > 0) lines.push(`  引用：${outRefs.join('、')}`);
    const inRefs = h.id ? (refsBy.get(h.id) || []) : [];
    if (inRefs.length > 0) {
      lines.push(`  被引用：${inRefs.map((r) => relationText(r.id, r.title)).join('、')}`);
    }
    const outSupersedes = (Array.isArray(h.supersedes) ? h.supersedes : [])
      .filter((v) => typeof v === 'string' && RELATION_ID_RE.test(v))
      .map((supId) => relationText(supId, entryById.get(supId)?.title));
    if (outSupersedes.length > 0) {
      lines.push(`  取代：${outSupersedes.join('、')}`);
    }
    if (h.id && supersededBy.has(h.id)) {
      const t = supersededBy.get(h.id);
      lines.push(`  被取代：${relationText(t.id, t.title)}`);
    }
    lines.push('');
  }

  // 被过滤掉多少、为什么过滤 —— 说清楚，否则模型会以为「就这些」。
  const dropped = candidateCount - hits.length;
  if (dropped > 0) {
    lines.push(
      `另有 ${dropped} 条只蹭到了查询中的个别词（分数远低于上面这些），没列出来。`,
    );
  }
  if (hits.length >= limit) {
    lines.push(`要更多就调大 \`limit\`（上限 ${MAX_LIMIT}）。`);
  }

  return lines.join('\n').trimEnd();
}

function fenceBlock(fenceLines) {
  const lines = fenceLines.map((l) => String(l));
  const nonEmpty = lines.filter((l) => l.trim() !== '');
  const first = nonEmpty[0];
  const last = nonEmpty[nonEmpty.length - 1];
  const alreadyFenced = nonEmpty.length >= 2
    && /^```/.test(first.trimStart())
    && /^```/.test(last.trimStart());
  return alreadyFenced ? lines.join('\n') : ['```', ...lines, '```'].join('\n');
}

function itemLineOf(raw) {
  const s = String(raw).replace(/^\s+/, '');
  return s.startsWith('- ') ? s : `- ${s}`;
}

/**
 * v3 自由正文的原始行序：body/items/fence 与其源行号合并排序，
 * 保留原文缩进与块间空行。源行号缺失、不合法或长度不一致时返回 null，
 * 由调用方回退到 v2 的固定分段渲染。
 */
function v3SourceLines(e) {
  if (e.fmt !== 'v3') return null;
  const groups = [
    { lines: Array.isArray(e.body) ? e.body : [], src: Array.isArray(e.bodySrc) ? e.bodySrc : [] },
    { lines: Array.isArray(e.items) ? e.items : [], src: Array.isArray(e.itemsSrc) ? e.itemsSrc : [] },
    { lines: Array.isArray(e.fence) ? e.fence : [], src: Array.isArray(e.fenceSrc) ? e.fenceSrc : [] },
  ];
  if (groups.some((g) => g.lines.length !== g.src.length)) return null;
  const rows = [];
  for (const g of groups) {
    for (let i = 0; i < g.lines.length; i++) {
      const n = Number(g.src[i]);
      if (!Number.isInteger(n) || n <= 0) return null;
      rows.push({ n, text: String(g.lines[i]) });
    }
  }
  rows.sort((a, b) => a.n - b.n);
  const out = [];
  let prev = null;
  for (const row of rows) {
    if (prev !== null) for (let n = prev + 1; n < row.n; n++) out.push('');
    out.push(row.text);
    prev = row.n;
  }
  return out;
}

/**
 * 按 id 批量渲染完整条目（annals_read 的纯逻辑）。
 * id→entry、被引用反向表、被取代反向表各建一次；缺失 id 逐条显式标注。
 */
export function renderReadEntries(entries, ids) {
  const entryById = new Map();
  for (const e of entries) {
    if (e.id) entryById.set(e.id, e);
  }
  const refsBy = buildRefsBy(entries);
  const supersededBy = buildSupersededForRender(entries);
  const relationText = (id, title) => {
    if (!id) return title ? `「${title}」` : '';
    return title ? `${id}「${title}」` : id;
  };
  const blocks = [];

  for (const id of ids) {
    const e = entryById.get(id);
    if (!e) {
      blocks.push(`ID ${id} 不存在（可能已删）`);
      continue;
    }
    const sections = [];
    const header = [];
    if (e.id) header.push(`id：${e.id}`);
    if (e.date) header.push(`date：${e.date}`);
    if (e.time) header.push(`time：${e.time}`);
    if (e.tier) header.push(`tier：${e.tier}`);
    if (e.num !== undefined && e.num !== null && e.num !== '') header.push(`第 ${e.num} 条`);
    const types = Array.isArray(e.type) ? e.type.filter(Boolean) : [];
    if (types.length) header.push(`type：${types.join(' / ')}`);
    if (e.project) header.push(`project：${e.project}`);
    if (header.length) sections.push(header.join('　'));

    if (e.title) sections.push(`**${e.title}**`);
    const v3Lines = v3SourceLines(e);
    if (v3Lines !== null) {
      if (v3Lines.length) sections.push(v3Lines.join('\n'));
    } else {
      const body = Array.isArray(e.body) ? e.body : [];
      if (body.length) sections.push(body.join('\n'));
      const items = Array.isArray(e.items) ? e.items : [];
      if (items.length) sections.push(items.map(itemLineOf).join('\n'));
      const fence = Array.isArray(e.fence) ? e.fence : [];
      if (fence.length) sections.push(fenceBlock(fence));
    }

    const relLines = [];
    const outRefs = (Array.isArray(e.ref) ? e.ref : [])
      .filter((v) => typeof v === 'string' && RELATION_ID_RE.test(v))
      .map((refId) => relationText(refId, entryById.get(refId)?.title))
      .filter(Boolean);
    if (outRefs.length) relLines.push(`引用：${outRefs.join('、')}`);
    const inRefs = e.id ? (refsBy.get(e.id) || []) : [];
    const inText = inRefs.map((r) => relationText(r.id, r.title)).filter(Boolean);
    if (inText.length) relLines.push(`被引用：${inText.join('、')}`);
    const outSupersedes = (Array.isArray(e.supersedes) ? e.supersedes : [])
      .filter((v) => typeof v === 'string' && RELATION_ID_RE.test(v))
      .map((supId) => relationText(supId, entryById.get(supId)?.title))
      .filter(Boolean);
    if (outSupersedes.length) relLines.push(`取代：${outSupersedes.join('、')}`);
    if (e.id && supersededBy.has(e.id)) {
      const t = supersededBy.get(e.id);
      const txt = relationText(t.id, t.title);
      if (txt) relLines.push(`被取代：${txt}`);
    }
    if (relLines.length) sections.push(relLines.join('\n'));
    blocks.push(sections.join('\n\n'));
  }
  return blocks.join('\n\n---\n\n');
}

/**
 * 一个词的命中条数远超其他词时，给一句提示。
 *
 * @param {Array<{token: string, count: number}>} freq `termFrequency()` 的返回。
 * @param {number} total 全库条目数。
 * @returns {string} 提示（可能为空）。
 */
export function genericTermHint(freq, total) {
  if (freq.length < 2) return '';
  const [first, ...rest] = freq;
  if (first.count < total * 0.3) return '';
  const others = rest.filter((f) => f.count < first.count / 3);
  if (others.length === 0) return '';
  return `「${first.token}」在 ${first.count}/${total} 条里都有，基本筛不掉什么。试试只搜 ${others
    .map((o) => `「${o.token}」`)
    .join(' / ')}。`;
}
