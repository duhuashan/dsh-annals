/**
 * query.js —— 日志检索。给 `annals_query` 工具用的纯逻辑，不碰 ctx。
 *
 * 设计目标（2026-10-25 定案，见日志 2026-10-25 与 grilling 十一问）：
 * 让模型在「这件事好像做过」的瞬间花一次工具调用就能确认，而不是重做一遍。
 *
 * 三个刻意的取舍：
 *
 * 1. **标题优先，正文兜底**。日志标题是人工浓缩过的（187 条标题合计约 7,600 字符，
 *    全库正文 251,341 字符，差 33 倍），先扫标题等于先筛 33 倍小的池子。标题命中
 *    够数（≥3 条）就不下钻正文 —— 这既是速度，也是精度：正文里「重启」这种词
 *    到处都是，全下钻只会把真正相关的条目淹掉。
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

// 权重：标题命中比正文命中重要得多。同一次命中封顶，避免一个词重复十次把分数刷满。
const W_TITLE = 0.3;
const CAP_TITLE = 0.6;
const W_BODY = 0.1;
const CAP_BODY = 0.3;
const W_ITEM = 0.06;
const CAP_ITEM = 0.2;
const W_FENCE = 0.02;
const CAP_FENCE = 0.1;

// 整串查询原样出现（忽略大小写）时的额外加成。这是最强的信号 ——
// 「重启插件」四个字连在一起出现，比「重启」「插件」各自出现有意义得多。
const PHRASE_BONUS = 0.5;

// 低于最高分这个比例的命中直接丢掉。
// 没有它的话，只在一个子项里蹭到一次「插件」的条目也会以 0.06 分挤进结果，
// 把真正相关的那几条淹掉 —— 检索最怕的不是漏，是噪声排在有价值的结果旁边。
const REL_FLOOR = 0.25;

// 覆盖率折算成乘子的下限：全命中（cov=1）不打折，一个词都没覆盖到只剩这个系数。
//
// 用**平方**而不是线性，是因为线性折算挡不住「半个查询命中」的假阳性：
// 搜「机器学习模型训练」时切出「机器」「模型」两个通用词，它们在这条里都出现，
// 字符覆盖率算到 0.5，线性折算还剩 0.57 的分数 —— 足够越过 ABS_FLOOR 混进来。
// 平方后 0.5 只剩 0.29，整批落到下限以下。
//
// 残留的已知盲区：一条查询如果由若干常见 bigram **拼满**（比如「完全不存在的东西」
// 拆成 完全/全不/不存/存在/在的/东西，恰好每条都能在某一条日志里找到），
// 字符覆盖率会算到 1.0，平方也压不下去。字符级 bigram 检索没有词典，
// 分不清「存在」是词还是「不存在的」里的一段，这是这类实现的固有代价 ——
// 工具输出里「这里搜不到不代表从未做过」那句就是给这种情况兜底的。
const COVERAGE_FLOOR = 0.05;
const coverageMultiplier = (coverage) => COVERAGE_FLOOR + (1 - COVERAGE_FLOOR) * coverage * coverage;

// 一条命中的**绝对**下限。低于它直接判为没命中。
//
// 光有相对阈值（REL_FLOOR）不够：搜一个全库都没有的词时，所有条目分数都极低，
// 相对阈值会让「矮子里的高个」照样通过。实测搜「完全不存在的词xyz」返回 3 条
// 全无关的条目（靠 bigram 里的「存在」蹭上的），就是这个洞。
// 0.10 的含义：至少得有一个中等稀有度的词实打实命中，才算找到东西。
const ABS_FLOOR = 0.1;

// 覆盖率的分母怎么算 —— 这一条踩过两次坑，两次的根因是同一个。
//
// 一开始分母是「所有词条 idf 之和」。搜「重启插件」切出
// `重启插件` / `重启` / `启插` / `插件`，其中「启插」这个 bigram 是纯粹的
// 副产品（四个字里只有它不构成词）。它在全库几乎不出现，idf 逼近 1.0，
// 一个词就占了 40% 的分母；真正有意义的「重启」(0.27) + 「插件」(0.20)
// 加起来才 0.47，覆盖率被压到 0.19，乘 COVERAGE_FLOOR 后整批落到 ABS_FLOOR
// 以下 —— 明明有 24 条标题含这些词，检索返回 0 条。
//
// 第二次更荒谬：给第 14 条日志写了「重启插件」这四个字之后，这个短语在库里
// 出现了 1 次，idf 从 0 跳到满值 1.0，于是**库里多了一条记录，检索反而坏掉了**。
//
// 所以分母不能是「词条的稀有度之和」，得是「查询本身的字符数」：
// 覆盖率 = 被命中的查询字符数 / 查询总字符数。无意义的 bigram 不命中就只是
// 不贡献覆盖率，不会凭空撑大分母。库里多写一条含该短语的日志，也不会再把检索搞坏。
// 折算成乘子时用哪个系数见上面的 COVERAGE_FLOOR。

/**
 * 查询串里被命中的字符占比。
 *
 * 用「在原串上标记被覆盖的位置」而不是「命中词数 / 总词数」：
 * bigram 之间是重叠的（重启 / 启插 / 插件 覆盖的其实是同一段字），
 * 按词数算会把重叠的部分重复计数，按字符位置算取的是并集。
 *
 * 空白不计入分母 —— 查询里敲的空格不是要找的内容。
 *
 * @param {string} queryLower 小写查询串。
 * @param {string[]} tokens 词条。
 * @param {string[]} texts 该条目各层的文本（小写）。
 * @returns {number} 0..1。
 */
function coverageOf(queryLower, tokens, texts) {
  const n = queryLower.length;
  if (n === 0) return 0;
  const marked = new Uint8Array(n);
  for (const t of tokens) {
    if (!t) continue;
    // 这个词得真的在这一条里出现过，才算它覆盖了查询中的那一段。
    if (!texts.some((x) => x.includes(t))) continue;
    let from = 0;
    for (;;) {
      const at = queryLower.indexOf(t, from);
      if (at < 0) break;
      for (let k = at; k < at + t.length; k++) marked[k] = 1;
      from = at + 1;
    }
  }
  let covered = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (/\s/.test(queryLower[i])) continue;
    total++;
    if (marked[i]) covered++;
  }
  return total > 0 ? covered / total : 0;
}

// 片段：命中词前后各取多少。总数 240 —— 够看清上下文，又不至于一条占满屏幕。
const SNIPPET_AHEAD = 90;
const SNIPPET_BEHIND = 150;

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 20;
// 标题命中到这个数就不下钻正文了。低于它说明标题没覆盖住，正文里可能有货。
export const TITLE_HIT_ENOUGH = 3;

const DATE_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;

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
 * 为什么要洗：覆盖率的分母是查询串的字符数（见 `coverageOf`），「你好，能不能帮我
 * 看看…」这类前缀会凭空把分母撑大，而它们一个都不可能出现在日志里 —— 分母虚高，
 * 覆盖率就上不去，`ABS_FLOOR` 一卡整批结果消失。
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
 * 给一条打分。返回 `{ score, where }`，score 为 0 表示没命中。
 *
 * 两层加权：
 *   · 位置权重 —— 标题 > 正文 > 子项 > 代码围栏
 *   · 词频权重 —— 一个词在全库出现得越多，它这次命中的信息量越小。
 *     「插件」在 99/187 条里都有，它命中几乎不说明任何事；「tierOf」只在 3 条里出现，
 *     命中就是强信号。
 *
 * 外加一层**覆盖率**：命中的字符占查询总字符的比例。这一层专治 bigram 的假命中 ——
 * 搜「完全不存在的词」会被切成「完全/全不/不存/存在/…」，其中「存在」满库都是，
 * 光看「有没有命中」会把一堆无关条目捞上来。按覆盖率一算，它只占几十分之一，
 * 分数自然塌下去（平方折算的细节见 COVERAGE_FLOOR）。
 *
 * @param {object} e 条目。
 * @param {string[]} tokens 词条。
 * @param {Map<string, number>} idf 每个词的稀有度（0..1，越大越稀有）。
 * @param {string} phrase 整串查询（小写）。既用来做整串加成，也是覆盖率的分母来源。
 */
function scoreEntry(e, tokens, idf, phrase) {
  let score = 0;
  let where = '';
  const titleLower = e.title.toLowerCase();
  const bodyText = e.body.join('\n').toLowerCase();
  const itemText = e.items.join('\n').toLowerCase();
  const fenceText = e.fence.join('\n').toLowerCase();

  let titleW = 0;
  let bodyW = 0;
  let itemW = 0;
  let fenceW = 0;
  for (const t of tokens) {
    const w = idf.get(t) ?? 0;
    if (!w) continue;
    if (titleLower.includes(t)) titleW += w;
    if (bodyText.includes(t)) bodyW += w;
    if (itemText.includes(t)) itemW += w;
    if (fenceText.includes(t)) fenceW += w;
  }

  if (titleW > 0) {
    score += Math.min(titleW * W_TITLE, CAP_TITLE);
    where = '标题';
  }
  if (bodyW > 0) {
    score += Math.min(bodyW * W_BODY, CAP_BODY);
    if (!where) where = '正文';
  }
  if (itemW > 0) {
    score += Math.min(itemW * W_ITEM, CAP_ITEM);
    if (!where) where = '子项';
  }
  if (fenceW > 0) {
    score += Math.min(fenceW * W_FENCE, CAP_FENCE);
    if (!where) where = '代码';
  }
  if (score === 0) return { score: 0, where: '' };

  // 整串原样出现：最强的信号，不受覆盖率打折。
  if (phrase && (titleLower.includes(phrase) || bodyText.includes(phrase) || itemText.includes(phrase))) {
    return { score: Math.min(score + PHRASE_BONUS, 1), where };
  }

  // 覆盖率：按查询串里「有几个字被这一条覆盖到了」算，不用词条数。
  // 理由见 COVERAGE_FLOOR 上面那段注释 —— 按词条算会栽在 bigram 副产品上。
  const coverage = coverageOf(phrase, tokens, [titleLower, bodyText, itemText, fenceText]);
  return { score: Math.min(score * coverageMultiplier(coverage), 1), where };
}

/**
 * 算每个词的稀有度。`idf = log(1 + 总条数 / 出现条数) / log(1 + 总条数)`，落在 0..1。
 *
 * 出现条数取「标题 + 正文 + 子项」的并集 —— 和打分时的判定面一致，
 * 否则会给一个「标题里没出现、正文里满篇都是」的词算出虚高的权重。
 *
 * **全库 0 出现的词给 0，不是给 1。** 这一条是必须的：bigram 会切出
 * 「启插」「重启插件」这类永远不会命中的片段，如果它们按「最稀有」拿满分，
 * 覆盖率的分母就被撑大一倍，真实命中（重启 + 插件）的覆盖率会被压到 0.19，
 * 结果就是明明该命中的条目一条都过不了阈值。没出现过的词没有任何信息量，
 * 不该参与分母。
 *
 * @param {object[]} entries 全部条目。
 * @param {string[]} tokens 词条。
 * @returns {Map<string, number>}
 */
export function buildIdf(entries, tokens) {
  const map = new Map();
  const total = Math.max(entries.length, 1);
  const denom = Math.log(1 + total);
  for (const t of tokens) {
    const lt = t.toLowerCase();
    let count = 0;
    for (const e of entries) {
      if (
        e.title.toLowerCase().includes(lt) ||
        e.body.join('\n').toLowerCase().includes(lt) ||
        e.items.join('\n').toLowerCase().includes(lt)
      ) {
        count++;
      }
    }
    map.set(t, count === 0 ? 0 : Math.log(1 + total / count) / denom);
  }
  return map;
}

/**
 * 取片段。围绕**最短的命中查询词**在正文/子项/代码里的首次出现位置开窗。
 *
 * 为什么挑最短的而不是第一个：短词（尤其是 bigram 查询里的二/三字词）通常
 * 比「日志」「文件」这类通用词更有辨识度；有多个同长候选时取 tokens 里靠前的。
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
  let best = -1;
  let bestLen = Infinity;
  for (const t of tokens) {
    const at = lower.indexOf(t);
    if (at >= 0 && t.length < bestLen) {
      best = at;
      bestLen = t.length;
    }
  }
  if (best < 0) return '';
  const from = Math.max(0, best - SNIPPET_AHEAD);
  const to = Math.min(text.length, best + SNIPPET_BEHIND);
  let s = text.slice(from, to).replace(/\s+/g, ' ').trim();
  if (from > 0) s = `…${s}`;
  if (to < text.length) s = `${s}…`;
  return s;
}

/**
 * 检索。两阶段：先只扫标题，标题命中不够才下钻正文。
 *
 * @param {object[]} entries 全部条目。
 * @param {string} query 查询串。
 * @param {number} [limit] 返回条数上限。
 * @returns {{hits: object[], titleHitCount: number, scannedBody: boolean}}
 */
export function search(entries, query, limit = DEFAULT_LIMIT) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return { hits: [], titleHitCount: 0, scannedBody: false };
  const idf = buildIdf(entries, tokens);
  const phrase = String(query ?? '').trim().toLowerCase();
  const score = (e) => scoreEntry(e, tokens, idf, phrase);

  // 阶段一：标题
  const titleHits = [];
  for (const e of entries) {
    const tl = e.title.toLowerCase();
    if (tokens.some((t) => tl.includes(t))) titleHits.push({ e, s: score(e) });
  }

  if (titleHits.length >= TITLE_HIT_ENOUGH) {
    titleHits.sort((a, b) => b.s.score - a.s.score);
    const top = titleHits[0].s.score;
    const kept = titleHits
      .filter((h) => h.s.score >= ABS_FLOOR && h.s.score >= top * REL_FLOOR)
      .slice(0, limit);
    return {
      hits: kept.map(({ e, s }) => ({ ...e, score: s.score, where: s.where, snippet: snippetOf(e, tokens) })),
      titleHitCount: titleHits.length,
      scannedBody: false,
    };
  }

  // 阶段二：全部（标题已命中的自然分数更高）
  const all = [];
  for (const e of entries) {
    const s = score(e);
    if (s.score > 0) all.push({ e, s });
  }
  all.sort((a, b) => b.s.score - a.s.score);
  const top = all.length > 0 ? all[0].s.score : 0;
  const kept = all
    .filter((x) => x.s.score >= ABS_FLOOR && x.s.score >= top * REL_FLOOR)
    .slice(0, limit);
  return {
    hits: kept.map(({ e, s }) => ({ ...e, score: s.score, where: s.where, snippet: snippetOf(e, tokens) })),
    titleHitCount: titleHits.length,
    scannedBody: true,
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

function countViewOccurrences(hay, word) {
  let n = 0;
  let at = 0;
  while (word && (at = hay.indexOf(word, at)) >= 0) {
    n++;
    at += word.length;
    if (n >= 10) break;
  }
  return n;
}

function viewScore(e, pred) {
  const hay = viewHaystack(e);
  const title = String(e.title || '').toLowerCase();
  const words = [...pred.must, ...pred.any, ...pred.phrases];
  let score = 0;
  for (const w of words) {
    if (title.includes(w)) score += 10;
    score += countViewOccurrences(hay, w);
  }
  return score;
}

function viewSnippet(e, pred) {
  const text = [...(e.body || []), ...(e.items || []), ...(e.fence || [])].join('\n');
  if (!text) return '';
  const lower = text.toLowerCase();
  const words = [...pred.phrases, ...pred.must, ...pred.any].filter(Boolean).sort((a, b) => b.length - a.length);
  let at = -1;
  for (const w of words) {
    const p = lower.indexOf(w);
    if (p >= 0) {
      at = p;
      break;
    }
  }
  if (at < 0) return '';
  const from = Math.max(0, at - 80);
  const to = Math.min(text.length, at + 160);
  let s = text.slice(from, to).replace(/\s+/g, ' ').trim();
  if (from > 0) s = `…${s}`;
  if (to < text.length) s = `${s}…`;
  return s;
}

/**
 * 界面检索。空查询返回空结果；排序：relevance | date | length。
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
  const matched = entries.filter((e) => matchViewEntry(e, pred));
  const scored = matched.map((e) => ({ e, score: sort === 'relevance' ? viewScore(e, pred) : 0 }));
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

export function render(result, ctx) {
  const { query, limit, entries, fileCount, charTotal } = ctx;
  const supersededBy = buildSupersededBy(entries);
  const { hits, titleHitCount, scannedBody } = result;

  if (entries.length === 0) {
    return `日志里还没有任何条目（${fileCount} 个文件，${charTotal} 字符）。先写一条再来查。`;
  }

  if (hits.length === 0) {
    return [
      `没有匹配「${query}」的条目。`,
      '',
      `检索范围：日志\\*.md 的标题与正文，共 ${entries.length} 条 / ${fileCount} 个文件 / ${charTotal} 字符。`,
      '**这里搜不到不代表从未做过** —— 可能当时用了别的说法，也可能只记在了别的文档里。',
      '换个说法再试一次，或者直接读 `日志/_日志索引.md` 的标题列表扫一眼。',
    ].join('\n');
  }

  const lines = [];
  const scope = scannedBody ? '标题 + 正文' : '标题';
  lines.push(`匹配「${query}」：${hits.length} 条（范围 ${scope}，日志全库 ${entries.length} 条）`);
  lines.push('');

  for (const h of hits) {
    const tier = h.tier ? `[${h.tier}]` : '';
    const time = h.time || '--:--:--';
    lines.push(`- ${h.date} ${time}${tier} 第 ${h.num} 条 **${h.title}**`);
    lines.push(`  锚点：日志\\${h.file}:${h.line}　命中：${h.where}`);
    if (h.snippet) lines.push(`  ${h.snippet}`);
    if (h.id && supersededBy.has(h.id)) {
      const t = supersededBy.get(h.id);
      lines.push(`  ↳ 已被 ${t.date} 第 ${t.num} 条「${t.title}」取代`);
    }
    lines.push('');
  }

  // 被过滤掉多少、为什么过滤 —— 说清楚，否则模型会以为「就这些」。
  const dropped = titleHitCount - hits.length;
  if (dropped > 0) {
    lines.push(
      `另有 ${dropped} 条标题里只蹭到了查询中的个别词（分数远低于上面这些），没列出来。`,
    );
  }
  if (hits.length >= limit) {
    lines.push(`要更多就调大 \`limit\`（上限 ${MAX_LIMIT}）。`);
  }

  return lines.join('\n').trimEnd();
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
