// 工具事件与路径形状 —— core/detection.js
//
// 这里只保留两类结构性事实：哪些工具是文件工具（WRITE_TOOLS），
// 以及日志路径形状（LOG_PATH_RE）。不判断命令是否写盘，也不解析
// 命令里的路径；文件改动证据来自 DSH 官方 workspaceChanges 与 present。
/** 一调用就必然改动文件系统的工具（不需要看参数）。 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor']);

/** 日志文件形状：`日志\2026-10-19.md` 或 `日志/2026-10-19.md`。 */
export const LOG_PATH_RE = /日志[\\/](?:\d{4}-\d{2}[\\/])?\d{4}-\d{2}-\d{2}\.md/;
