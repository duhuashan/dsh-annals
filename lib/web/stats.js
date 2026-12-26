// lib/web/stats.js —— 日志概览的纯计算（不碰文件系统）。
// 口径直接来自 entries（loadLogs 的结果），不依赖原 日志看板 的 Python。

const MARKERS = ['否定面', '实测', '判据', '根因', '更正'];

export function stripMarkdown(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(?<![*\w])\*([^*\n]+?)\*(?!\*)/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*#+\s+/gm, '')
    .replace(/\s+/g, '');
}

export function entryLengths(e) {
  const body = [...(e.body || []), ...(e.items || []), ...(e.fence || [])].join('\n');
  const bodyChars = Number(e.chars) || body.length;
  const plainChars = stripMarkdown(body).length;
  return { body: bodyChars, plain: plainChars };
}

function pickNiceWidth(raw) {
  if (!(raw > 0)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  for (const mult of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    const cand = base * mult;
    if (cand >= raw) return Math.max(1, Math.round(cand));
  }
  return Math.max(1, Math.round(base * 10));
}

function quantile(sorted, percent) {
  const n = sorted.length;
  if (!n) return 0;
  const k = Math.max(0, Math.min(n, Math.round((percent / 100) * n)));
  return k <= 0 ? sorted[0] : sorted[k - 1];
}

export function histogram(values, bars = 16) {
  const vals = values.map((v) => Number(v) || 0).sort((a, b) => a - b);
  const n = vals.length;
  if (!n) return { width: 1, maxCount: 0, bars: [], percentiles: { min: 0, max: 0, mean: 0 } };
  const width = pickNiceWidth(vals[n - 1] / Math.max(1, bars));
  const maxCount = Math.floor(vals[n - 1] / width) + 1;
  const counts = new Array(maxCount).fill(0);
  for (const v of vals) counts[Math.min(Math.floor(v / width), maxCount - 1)]++;
  let running = 0;
  const out = counts.map((count, i) => {
    running += count;
    return {
      from: i * width,
      to: (i + 1) * width - 1,
      count,
      cum: running,
      cumPct: Math.round((running / n) * 10000) / 100,
    };
  });
  return {
    width,
    maxCount: Math.max(...counts),
    bars: out,
    percentiles: {
      min: vals[0],
      max: vals[n - 1],
      mean: Math.round((vals.reduce((a, b) => a + b, 0) / n) * 10) / 10,
      p10: quantile(vals, 10),
      p25: quantile(vals, 25),
      p50: quantile(vals, 50),
      p75: quantile(vals, 75),
      p90: quantile(vals, 90),
      p95: quantile(vals, 95),
      p99: quantile(vals, 99),
    },
  };
}

export function buildOverview(entries, meta = {}) {
  const es = Array.isArray(entries) ? entries : [];
  if (!es.length) return { empty: true, totalEntries: 0, fileCount: meta.fileCount || 0 };

  const byDate = new Map();
  for (const e of es) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }
  const dates = [...byDate.keys()].sort();
  const today = dates[dates.length - 1];
  const lens = es.map((e) => entryLengths(e).body).sort((a, b) => a - b);
  const n = lens.length;
  const sum = lens.reduce((a, b) => a + b, 0);
  const longest = es.reduce((a, b) => (entryLengths(b).body > entryLengths(a).body ? b : a), es[0]);
  const todayEntries = byDate.get(today) || [];
  const longestToday = todayEntries.reduce((a, b) => (entryLengths(b).body > entryLengths(a).body ? b : a), todayEntries[0]);
  const daily = dates.map((date) => {
    const group = byDate.get(date) || [];
    const entriesWithLen = group.map((e) => ({ e, len: entryLengths(e).body }));
    const longestRow = entriesWithLen.reduce((a, b) => (b.len > a.len ? b : a), entriesWithLen[0]);
    const lensDay = entriesWithLen.map((x) => x.len);
    return {
      date,
      count: group.length,
      chars: lensDay.reduce((a, b) => a + b, 0),
      avg: Math.round((lensDay.reduce((a, b) => a + b, 0) / Math.max(1, group.length)) * 10) / 10,
      max: Math.max(...lensDay, 0),
      longestTitle: longestRow ? longestRow.e.title : '',
      longestNum: longestRow ? longestRow.e.num : 0,
    };
  });
  const markerStats = MARKERS.map((marker) => {
    let hit = 0;
    for (const e of es) {
      const text = `${e.title}\n${(e.body || []).join('\n')}\n${(e.items || []).join('\n')}`;
      if (text.includes(marker)) hit++;
    }
    return { marker, hit, pct: Math.round((hit / n) * 1000) / 10 };
  });
  return {
    empty: false,
    totalEntries: n,
    totalChars: sum,
    days: dates.length,
    fileCount: meta.fileCount || 0,
    firstDate: dates[0],
    lastDate: today,
    avgLen: Math.round((sum / n) * 10) / 10,
    medianLen: quantile(lens, 50),
    maxLen: lens[n - 1],
    minLen: lens[0],
    longest: {
      date: longest.date,
      num: longest.num,
      title: longest.title,
      chars: entryLengths(longest).body,
    },
    today: {
      date: today,
      count: todayEntries.length,
      chars: todayEntries.reduce((a, b) => a + entryLengths(b).body, 0),
      longestTitle: longestToday ? longestToday.title : '',
      longestChars: longestToday ? entryLengths(longestToday).body : 0,
    },
    sparkline: daily.slice(-7).map((x) => ({ date: x.date, count: x.count })),
    daily,
    markers: markerStats,
    distributions: {
      body: histogram(es.map((e) => entryLengths(e).body)),
      plain: histogram(es.map((e) => entryLengths(e).plain)),
    },
  };
}
