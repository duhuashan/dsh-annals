// 条号水位 —— 纯数据工具，不碰文件系统。
// 删除条目后不补号、条号永不复用；水位记录每个日期「下一个未发出的号」。
// 这不是墓碑：里面只有号码，不保存被删条目的 id/标题/正文，也不能用解析链接。

export const SEQ_VERSION = 1;

/** @returns {{version:number, days:Record<string,{next:number}>}} */
export function emptySequence() {
  return { version: SEQ_VERSION, days: {} };
}

/** 把任意解析结果规范成水位对象；坏日期/坏值丢弃，未知字段不保留。 */
export function normalizeSequence(raw) {
  const out = emptySequence();
  const days = raw && typeof raw === 'object' && raw.days && typeof raw.days === 'object' ? raw.days : {};
  for (const date of Object.keys(days).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const next = Number(days[date]?.next);
    if (Number.isInteger(next) && next >= 1) out.days[date] = { next };
  }
  return out;
}

/** 文本 → 水位对象；不存在/损坏按空水位处理（首次使用会按现有最大号补建）。 */
export function parseSequence(text) {
  try {
    return normalizeSequence(JSON.parse(String(text ?? '')));
  } catch {
    return emptySequence();
  }
}

/** 稳定输出 JSON（日期键已排序）。 */
export function sequenceJson(seq) {
  return JSON.stringify(normalizeSequence(seq), null, 2) + String.fromCharCode(10);
}

/** 某日下一个未使用号；没有记录时为 1。 */
export function nextNumber(seq, date) {
  const next = Number(seq?.days?.[date]?.next);
  return Number.isInteger(next) && next >= 1 ? next : 1;
}

/**
 * 只增不减地把水位抬到至少 `minNext`。
 * @returns {boolean} 是否发生变化。
 */
export function raiseSequence(seq, date, minNext) {
  if (!seq || typeof seq !== 'object') return false;
  if (!seq.days || typeof seq.days !== 'object') seq.days = {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return false;
  const floor = Math.max(1, Number.isInteger(Number(minNext)) ? Number(minNext) : 0);
  const cur = nextNumber(seq, date);
  if (floor <= cur) return false;
  seq.days[date] = { next: floor };
  return true;
}
