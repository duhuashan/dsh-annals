// 日志条目的词法与结构定义 —— **单一份**。
//
// 为什么单独成文件：同一套「什么算一条日志」的判定原来有三份副本，
// 其中一份（`日志看板\app\logparser.py`）在 2026-10-25 的结构化改造后
// 一条都匹配不上，7 个日志文件全解析出 0 条，而它不报错、只是静默空着。
// 正则散落在各处时，改格式就一定会漏掉某一处，且漏掉的那处不会喊。
//
// 这里只放**纯函数与常量**：不读文件、不写文件、不 process.exit、不打印。
// 调用方（`build-index.mjs` 的校验、`lib\query.js` 的检索、一致性测试）各自
// 决定拿它做什么。校验逻辑本身不在这里 —— 它和「修不修、报什么」绑在一起，
// 留在 build-index.mjs 里。
//
// 零依赖。

// ---- 行类型 ----

// 日期标题：容忍行首空白（有人从别处复制会带前导空格）。
export const DATE_TITLE = /^\s*#\s+(\d{4}-\d{2}-\d{2})\s*$/;

// 代码围栏。围栏内的一切都是内容，不参与任何判定。
export const FENCE = /^\s*(?:```|~~~)/;

// 正文段与子项的前缀。缩进宽度另校验。
export const BODY_PREFIX = /^( *)(正文：)(.*)$/;
export const ITEM_PREFIX = /^( *)- (.*)$/;

// 条目行：顶层无缩进、编号 + 可选方括号字段 + 加粗标题，**行尾不许再有任何东西**。
// 加 `\s*$` 是 2026-10-25 的结构化改造：旧写法 `N. **标题** —— 正文` 把正文黏在
// 标题行上，导致「标题」和「正文」在同一行里没有各自的位置。现在正文必须独立成段
// （body 行），词法上就不可能再黏回去。
export const ENTRY = /^(\d+)\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*(.+?)\*\*\s*$/;

// 「看起来像条目但写法不对」：全角数字、全角句点、顿号、以及 `1.**`（缺空格）。
// 这些形状 ENTRY 匹配不上，于是整条静默消失，一条 FAIL/WARN 都没有 ——
// 必须单独捞出来，否则是最坏形态：以为记下了，索引里根本没有。
export const LOOSE_ENTRY = /^[０-９\d]+\s*[.．、]\s*\*\*/;

// ---- 方括号字段 ----

// 写入时刻：2026-10-25 起必填，永远第一个字段。只认零填充的 `HH:MM:SS` ——
// 不做「9:05」这类宽松解析：生成器补不了真实时刻，所以宁可 FAIL 让人重取一次，
// 也不要吞进一个半懂的值。日期不进字段（文件名已经给了，写两处就是两个真源）。
export const TIME_FIELD = /\[time=([^\]]*)\]/;
export const TIME_SHAPE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

// 详略档位：2026-10-25 起必填，紧跟 [time=] 之后。只认大写 A / B / C ——
// 索引里显示的就是 [A]，两处大小写不一致会让人以为索引错了。
// 它记的是**动笔前的声明**（这条我打算写多细），不是写完量出来的标签；
// 但声明必须与实测一致（见 TIER_A_MAX / TIER_B_MAX），否则档位就成了
// 「想写多长写多长」的橡皮图章。
export const TIER_FIELD = /\[tier=([^\]]*)\]/;
export const TIER_SHAPE = /^[ABC]$/;

// 项目键：条目行里可选的 `[project=KEY]`，放在 `[tier=]` 之后。缺省或空 = 未归类。
// 值必须能在 `日志\_项目词表.md` 里找到（成员校验在 build-index.mjs 里做）。
// 这里只给词法与词表解析，不判「词表里到底有没有这个键」—— 那是校验方的事。
export const PROJECT_FIELD = /\[project=([^\]]*)\]/;

/** 词表键的归一化：去首尾空白、转小写、压掉内部空白。成员判定两边都用它。 */
export const normVocabKey = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, '');

// 稳定条目 id：`[id=xxxxxxxx]`，可选字段。内容寻址（`日期#编号#标题` 的哈希前 8 位），
// 迁移时补一次、之后永不变；用于「引用永不指错」——编号重排/拆合都不影响已有引用。
export const ID_FIELD = /\[id=([^\]]*)\]/;
export const ID_SHAPE = /^[0-9a-f]{6,16}$/;

// 条目格式版本标记：2026-12 结构层改造起，v3 条目行带 `[fmt=v3]`，
// 其正文改为「到下一个条目之间的自由 Markdown」（不再要求 `正文：` 前缀与逐行种类）。
// 显式标记是为了把 v3 与「v2 漏写正文段」区分开 —— 后者仍按 v2 校验并 FAIL。
export const FMT_FIELD = /\[fmt=([^\]]*)\]/;

// v3 条目头：`N. [字段…]`（**标题在下一行**）。
// 与 v2 区分：v2 的标题在同一行（`N. [字段] **标题**`），v3 标题另起一行。
export const V3_ENTRY = /^(\d+)\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)+$/;

// 方括号字段注册表：核心键 time/tier/project，迁移补的 id，格式标记 fmt；
// 多值元数据键：ref / supersedes / type（可重复出现，解析时同名聚合为列表）：
//   ref        指向其它条目/文档的引用（可多个）
//   supersedes 本条取代的旧条目 id（可多个）
//   type       本条的四类事件（发现/决策/避坑/交付，可多个；值域由 build-index 校验）
// （tag/attach/related 已于 2026-12-09 移除：无消费端、易沦为自由文本噪声。）
// 未知键过去被当「预留」静默吞掉，现在由 build-index 报 WARN（拼错的 `[tierr=]` 不再无声消失）。
export const ENTRY_TYPES = Object.freeze(['发现', '决策', '避坑', '交付']);
export const KNOWN_FIELD_KEYS = new Set([
'time', 'tier', 'project', 'session', 'id', 'fmt',
'ref', 'supersedes', 'type',
]);
const FIELD_TOKEN = /\[([a-z][a-z0-9-]*)=([^\]]*)\]/g;

/** 收集一行里出现的所有方括号字段 key。纯函数。 */
export function collectFieldKeys(line) {
  const keys = new Set();
  FIELD_TOKEN.lastIndex = 0;
  let m;
  while ((m = FIELD_TOKEN.exec(String(line ?? '')))) keys.add(m[1]);
  return keys;
}

/** 一行里不在注册表内的方括号字段 key（可能拼错）。纯函数。 */
export function unknownFieldKeys(line) {
  return [...collectFieldKeys(line)].filter((k) => !KNOWN_FIELD_KEYS.has(k));
}

/**
 * 收集一行里所有方括号字段的 key→值数组（**同名键聚合为列表**，用于多值元数据）。纯函数。
 * 例：`2. [time=…][ref=x][ref=y][supersedes=z] **t**`
 *   → { time:['…'], ref:['x','y'], supersedes:['z'] }
 * @param {string} line
 * @returns {Record<string, string[]>}
 */
export function collectFields(line) {
  const out = {};
  FIELD_TOKEN.lastIndex = 0;
  let m;
  while ((m = FIELD_TOKEN.exec(String(line ?? '')))) {
    const k = m[1];
    (out[k] ||= []).push(m[2]);
  }
  return out;
}

/**
 * 解析 `日志\_项目词表.md` 的一张 markdown 表。**纯函数**：不读文件、不校验、不写。
 *
 * 期望形态（表头行与分隔行自动跳过）：
 *   | 键 | 别名 | 一句话 |
 *   | --- | --- | --- |
 *   | annals | 日志系统,日志 | ... |
 *
 * @param {string} text 词表文件全文。
 * @returns {{rows: {key:string, aliases:string[], desc:string}[], normalized: Set<string>}}
 *   `normalized` 是「键 + 全部别名」归一化后的集合，成员校验直接拿它判。
 */
export function parseVocab(text) {
  const rows = [];
  const normalized = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
    if (cells.length === 0) continue;
    const key = cells[0];
    if (!key || /^[-: ]+$/.test(key)) continue; // 分隔行 |---|---|
    if (/^(键|key)$/i.test(key)) continue; // 表头
    const aliases = String(cells[1] ?? '').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    rows.push({ key, aliases, desc: String(cells[2] ?? '') });
    normalized.add(normVocabKey(key));
    for (const a of aliases) normalized.add(normVocabKey(a));
  }
  return { rows, normalized };
}

// 三档详略的字数边界。技能正文 §2.3 写的是同一组数字 —— 改一处必须改两处，
// 没有第二份定义（这里算，正文只是照抄给模型看）。
// 两个都是**上限**，比较符都用 `<=`：原来写成 A_MAX 600 / C_MIN 1501，一个配 `<=`
// 一个配 `<`，读的人得在脑子里换算一次才敢确认边界到底落在 1500 还是 1501。
//
// 口径（2026-10-25 起）：只算**正文段行 + 子项行 + 围栏内行**，不算编号、方括号字段、
// 标题、条目内空行。原来按整条算，于是「加了 [time=] 那 17 个字符」本身就能把条目
// 推过 600 —— 实测 3 条因此跨档。骨架不该参与「这条写了多少东西」的度量。
export const TIER_A_MAX = 600;
export const TIER_B_MAX = 1500;

/** 按字数给出应有的档位。 */
export const tierOf = (chars) => (chars <= TIER_A_MAX ? 'A' : chars <= TIER_B_MAX ? 'B' : 'C');

/** 把合法形状的 HH:MM:SS 换算成秒，只为判断「往回走了多少」。 */
export const secOf = (t) =>
  Number(t.slice(0, 2)) * 3600 + Number(t.slice(3, 5)) * 60 + Number(t.slice(6, 8));

// ---- 空行 ----

// 空行只允许出现在这 5 个位置（前一个非空行 kind → 后一个非空行 kind）。
// 每处恰好 1 个。多一个、错位置、连续两个、文件首尾 —— 全是 FAIL。
export const BLANK_OK = new Set(['date→entry', 'entry→body', 'body→item', 'body→entry', 'item→entry']);

// ---- 纯词法分类 ----

/**
 * 逐行给出词法类型。**不看上下文、不校验、不修**。
 *
 * 和 `build-index.mjs` 里那份「带校验的分类」不是一回事：那份边分类边判缩进、
 * 边报错，分类结果会随校验失败退化成 `unclassified`。这份只回答「这一行长得像什么」。
 * 两者对**合法行**的判断一致（同一个 ENTRY / DATE_TITLE / FENCE / BODY_PREFIX /
 * ITEM_PREFIX），差异只在非法行的处置上 —— 那是校验方的职责。
 *
 * @param {string[]} lines 已经按行切开、行尾不含 `\r` 的行数组。
 * @returns {string[]} 每行一个 kind：date / blank / entry / body / item / fence / fenceInner / unclassified。
 */
export function lightKinds(lines) {
  const kinds = new Array(lines.length).fill('unclassified');
  let inF = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      kinds[i] = 'fence';
      inF = !inF;
      continue;
    }
    if (inF) {
      kinds[i] = 'fenceInner';
      continue;
    }
    if (line.length === 0) kinds[i] = 'blank';
    else if (DATE_TITLE.test(line)) kinds[i] = 'date';
    else if (ENTRY.test(line)) kinds[i] = 'entry';
    else if (BODY_PREFIX.test(line)) kinds[i] = 'body';
    else if (ITEM_PREFIX.test(line)) kinds[i] = 'item';
  }
  return kinds;
}

// ---- 只读解析 ----

/**
 * 把一份日志文本解析成条目列表。**只读**：不校验、不报错、不修改。
 *
 * 这是给检索用的视图 —— 它要知道每条讲了什么、多长、什么时候写的。
 * 校验仍归 `build-index.mjs`（它有修复能力和逐行错误定位，那是它的活）。
 *
 * @param {string} text 日志文件全文。
 * @returns {{lines: string[], kinds: string[], entries: object[]}}
 *   entries 每项：`{ num, line, title, time, tier, project, session, chars, body, items, fence,
 *   bodySrc, itemsSrc, fenceSrc }`
 *   —— `body` / `items` / `fence` 都是原始行（不含行尾换行）。
 *   —— `bodySrc` / `itemsSrc` / `fenceSrc` 是同上三个数组逐项对应的**源文件行号**
 *   （1-based）。用来把一段正文精确指回文件里的某一行，例如引用定位
 *   `日志\2026-12\2026-12-14.md:12`。顺序与各自数组一一对应。
 */
export function parseLog(text) {
  const lines = String(text)
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''));
  // 最后一个换行符之后是「空元素」，不是一行内容。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const kinds = lightKinds(lines);
  const entries = [];
  let cur = null;

  let skipTitleLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (i === skipTitleLine) { skipTitleLine = -1; continue; }
    const k = kinds[i];
    const v3m = V3_ENTRY.exec(lines[i]);
    if (v3m && /\[fmt=v3\]/.test(lines[i])) {
      let ts = i + 1;
      while (ts < lines.length && lines[ts].trim() === "") ts += 1;
      const tl = /^\s*\*\*(.+?)\*\*\s*$/.exec(lines[ts] ?? '');
      const tm3 = TIME_FIELD.exec(lines[i]);
      const tr3 = TIER_FIELD.exec(lines[i]);
      const pm3 = PROJECT_FIELD.exec(lines[i]);
      const idm3 = ID_FIELD.exec(lines[i]);
      const cf3 = collectFields(lines[i]);
      cur = {
        num: Number(v3m[1]),
        line: i + 1,
        title: tl ? tl[1].trim() : '',
        time: tm3 ? tm3[1] : '',
        tier: tr3 ? tr3[1] : '',
        project: pm3 ? pm3[1] : '',
        session: cf3.session ? cf3.session[0] : '',
        id: idm3 ? idm3[1] : '',
        fmt: 'v3',
        ref: cf3.ref || [],
        supersedes: cf3.supersedes || [],
        type: cf3.type || [],
        chars: 0,
        body: [],
        items: [],
        fence: [],
        bodySrc: [],
        itemsSrc: [],
        fenceSrc: [],
      };
      entries.push(cur);
      skipTitleLine = ts;
      continue;
    }
    if (k === 'entry') {
      const m = ENTRY.exec(lines[i]);
      const tm = TIME_FIELD.exec(lines[i]);
      const tr = TIER_FIELD.exec(lines[i]);
      const pm = PROJECT_FIELD.exec(lines[i]);
      const idm = ID_FIELD.exec(lines[i]);
      const fm = FMT_FIELD.exec(lines[i]);
      const cfv = collectFields(lines[i]);
      cur = {
        num: Number(m[1]),
        line: i + 1,
        title: m[2].trim(),
        time: tm ? tm[1] : '',
        tier: tr ? tr[1] : '',
        project: pm ? pm[1] : '',
        session: cfv.session ? cfv.session[0] : '',
        id: idm ? idm[1] : '',
        fmt: fm ? fm[1] : '',
        ref: cfv.ref || [],
        supersedes: cfv.supersedes || [],
        type: cfv.type || [],
        chars: 0,
        body: [],
        items: [],
        fence: [],
        bodySrc: [],
        itemsSrc: [],
        fenceSrc: [],
      };
      entries.push(cur);
      continue;
    }
    if (!cur) continue;
    if (k === 'body') { cur.body.push(lines[i]); cur.bodySrc.push(i + 1); }
    else if (k === 'item') { cur.items.push(lines[i]); cur.itemsSrc.push(i + 1); }
    else if (k === 'fence' || k === 'fenceInner') { cur.fence.push(lines[i]); cur.fenceSrc.push(i + 1); }
    else if (k === 'unclassified' && cur.fmt === 'v3' && lines[i].trim() !== '') {
      // v3 自由正文
      cur.body.push(lines[i]);
      cur.bodySrc.push(i + 1);
    }
    // blank / date / 非 v3 的 unclassified：不属于任何条目的内容，不计入。
  }

  // 字数口径：只算正文段行 + 子项行 + 围栏内行，不算编号、方括号字段、标题、
  // 条目内空行。与 build-index.mjs 的 e.chars 是同一个算法，必须一致 ——
  // 不一致就会出现「看板说这条 800 字、生成器说 400 字」。
  for (const e of entries) {
    let n = 0;
    for (const l of e.body) n += l.length + 1;
    for (const l of e.items) n += l.length + 1;
    for (const l of e.fence) n += l.length + 1;
    e.chars = n > 0 ? n - 1 : 0;
  }

  return { lines, kinds, entries };
}
