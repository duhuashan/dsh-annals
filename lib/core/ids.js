// 稳定条目 id 与 schema 版本 —— 纯工具，不依赖任何迁移逻辑。
// 从 scripts/migrate-layout.js 抽出：运行时各模块（tools/events/core）只需要这两个，
// 不该为它们去 import 一个名字叫“迁移”的文件。
import { createHash } from 'node:crypto';

/** 工作区日志 schema 版本（写入 日志/.annals-version.json）。 */
export const SCHEMA_VERSION = 2;

/** 稳定条目 id：sha1(日期\u0000编号\u0000标题) 前 8 位十六进制。内容寻址，补一次永不变。 */
export function idFor(date, num, title) {
  return createHash('sha1').update(`${date}\u0000${num}\u0000${title}`).digest('hex').slice(0, 8);
}
