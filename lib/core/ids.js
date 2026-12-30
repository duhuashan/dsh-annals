// 稳定条目 id 与 schema 版本 —— 纯工具，不依赖任何迁移逻辑。
// 从 scripts/migrate-layout.js 抽出：运行时各模块（tools/events/core）只需要这些，
// 不该为它们去 import 一个名字叫“迁移”的文件。
import { randomBytes } from 'node:crypto';

/** 工作区日志 schema 版本（写入 日志/.annals-version.json）。 */
export const SCHEMA_VERSION = 2;

/** 合法条目 id 形状：6–16 位小写十六进制（与 assets/log-parse.mjs 的 ID_SHAPE、assets/anchors.mjs 的 ID_RE 同源）。 */
export const ID_RE = /^[0-9a-f]{6,16}$/;
export const isId = (v) => ID_RE.test(String(v ?? ''));

/**
 * 创建条目时一次性分配 id：64 位密码学随机数 → 16 位小写十六进制。
 * id 不随标题/条号/正文变化；这里只对当前库内已有 id 查重，不记录已删 id
 * （64 位随机空间下，删除过的 id 被重新抽中的概率可忽略，接受这一取舍）。
 *
 * @param {Set<string>|Iterable<string>} [existingIds] 当前库内已有 id。
 * @param {(size:number) => Uint8Array|Buffer} [rng] 随机源（测试注入）。
 * @returns {string} 16 位小写十六进制 id。
 */
export function allocateId(existingIds = new Set(), rng = randomBytes) {
  const used = existingIds instanceof Set ? existingIds : new Set(existingIds ?? []);
  for (let attempt = 0; attempt < 8; attempt++) {
    const buf = rng(8);
    const id = Buffer.from(buf ?? []).toString('hex');
    if (id.length !== 16) throw new Error('id 随机源必须返回 8 字节');
    if (!used.has(id)) return id;
  }
  throw new Error('无法分配唯一的日志 id：随机源连续 8 次碰撞');
}
