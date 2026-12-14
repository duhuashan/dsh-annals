# 变更记录

本文件记录 dsh-annals 的主要版本变更。格式参考 Keep a Changelog，版本遵循语义化。

## [0.10.0] — 2026-12-15

日志 View 从「点一条看一条」变成完整入口：左栏索引 + 右栏全库流式，选中正文任意文字即可引用进对话；切走再切回不卡、位置原样恢复。后台一并补了工作区解析、锚点自愈与取代标注。

### 新增
- **日志 View**（`conversation.view`，id `annals-log`，label `annals`）：两栏布局，左栏按日期分组列条目，右栏按天从新到旧连续滚动、天头吸顶；初始进入直接显示最新条目并高亮左栏，滚动时左栏自动跟随。
- **选中即引用**：正文按源文件逐行渲染，选中任意文字浮出「引用」按钮，把 `日志\YYYY-MM\YYYY-MM-DD.md:N-M · 第 K 条` 连同选中原文写进对话输入框（走会话标准属性 `inputActions.insertQuote`）；头部另有「引用整条」。不在会话里打开时不显示引用入口。
- **窗口化流式渲染**：右栏只挂 8 天窗口，滚到底补拉更早 8 天；上滑到顶整窗前移并按 scrollHeight 差值补 scrollTop。条目正文按视口懒渲染（上下各 600px 预取），未展开的块按行数占位，展开时不推挤下方内容。
- **只读路由**：`GET /annals/api/{tree,day,entry,briefs,stream}`（auth required，仅 Web 组合挂载）。`/briefs` 一次返回日期表与每天标题，带 `?since=<version>` 且未变时只回 `{ unchanged: true }`；`/stream?dates=` 一次给若干天全量，含逐行源行号、`ref`/`supersedes`/`inRefs`。
- **缓存与状态保持**：`loadLogs` 按 (路径, mtimeMs, size) 缓存单文件解析结果，只重读改过的文件；筛选档位、搜索词与结果、当前选中条目、两栏滚动位置随视图缓存，切走再切回原样恢复。
- **生成器**：锚点自愈（`[id]` 与内容寻址不符就重算，并连坐改所有指向旧 id 的 `[ref]`/`[supersedes]`）；标题为「更正第 N 条 / 更正前一条」时自动补 `supersedes`；索引与 `annals_query` / `annals_links` 给被取代条目加「已被取代」标注（只标注、不隐藏）；`writeLogEntry` 改多文件提交，连自动修复的历史文件一起提交。

### 修复
- 切回日志 View 卡顿：原先每次挂载 47 个请求 + 全库重解析（实测 565ms），改为 1 个请求 + 解析缓存复用；真机首开 207ms、切回 158ms。
- 日志 View 空白 / 前端 `Unexpected end of JSON input`：路由挂载改 `ctx.inject(['webServer'])` 可选注入；工作区按 `?session=` 从 `workspaceRegistry` 解析，不再落到残留的空工作区。
- `links.js` 把「路径+第 N 条」误标为 id；RULES 补 `E43` / `E44` 类型码。

### 兼容
- `/tree`、`/day`、`/search`、`/entry` 响应形状不变，新增字段与路由均为增量。
- 工作区格式不变（v3 条目 + 按月目录），升级不需要迁移脚本；生成器资产会在下次写入时自动刷新。

## [0.9.0] — 2026-12-10

一次较大的结构与能力升级：日志布局改为按月、条目格式进入 v3（自由正文）、生成器带类型码自检并自动修复、插件内部按职能拆模块。老工作区（0.8.1，扁平布局 + v2 三行条目）可用一键脚本迁到本版。

### 新增

- **按月布局（布局 v2）**：日志落在 `日志\YYYY-MM\YYYY-MM-DD.md`，生成器在 `日志\_生成器\`，新增 `日志\.annals-version.json` 版本戳。
- **v3 条目格式**：条目行带 `[fmt=v3]`、标题独立成行、其后为自由 Markdown 正文；不再要求 `正文：` 前缀与强制缩进。运行时双读 v2/v3（按 `[fmt=v3]` 识别）。
- **多值键 `ref` / `supersedes`**：条目可声明引用/取代；`annals_links` 出链入链关系图，`_日志索引.md` 行尾 `↪n` / `⟲n` 标记，悬空 id 只 WARN。
- **稳定条目 id**：条目行固定 `[id=]`（sha1(日期\0编号\0标题) 前 8 位），补一次永不变。
- **生成器类型码 RULES + 自动修复**：每条 FAIL/WARN 带 `[E## 名称] … —— 改正：…`；空白类自动修，`--fix-semantic`（默认开）再修三类语义错（时刻补零、标题行 `**标题** —— 正文` 拆分、档位按实测改）。
- **`annals_init` 一次调用落地**：首条日志 + 空词表 + 生成索引 + 一次性提交日志仓。
- **0.9.0 一键升级**：`node scripts/upgrade-0.9.mjs --cwd <工作区> [--apply]`，顺序做「布局 v1→v2 → 条目 v2→v3 → 刷新系统资产」，默认 dry-run，两段各自幂等。
- **系统资产版本自愈**：init / annals_write / upgrade 三处按 `.annals-version.json` 的 `generator` 与插件版本比对，落后就刷新工作区里的 `build-index.mjs` / `log-parse.mjs` / `.gitattributes`，无需手动拷。
- **独立条目迁移器**：`scripts/migrate-v2-to-v3.mjs`（零依赖、正则内冻、幂等；默认不写 `.bak`，`--backup` 开；git 工作区脏时拒绝）。

### 变更

- 项目键改为 AI 语义判定（删除机械晋升）；新增 `scripts/apply-project-keys.mjs` 回填。
- 插件内部按职能拆分：`lib/index.js` 收敛为薄入口，逻辑在 `lib/core/*`、`lib/tools/*`、`lib/events/*`；`idFor` / `SCHEMA_VERSION` 抽到 `lib/core/ids.js`。
- 检索解析统一：`lib/query.js` 的 `loadLogs` 复用 `assets/log-parse.mjs` 的 `parseLog`，消除三份重复解析。

### 修复

- 检索侧 v3 条目标题解析为空（`loadLogs` 未跳过条目行与标题之间的空行）——已修复。
- `annals_links` 与启用判定适配按月布局。
- `promoteProjects` 真写日志时的 `ReferenceError`。

### 升级说明

- 全新工作区：`annals_init(enabled=true)` 即按 v2 布局 + v3 条目初始化。
- 从 0.8.1 升级：升级插件后运行 `node scripts/upgrade-0.9.mjs --cwd <工作区> --apply`；之后首次 `annals_write` 也会自动刷新工作区生成器。

## [0.8.1] — 之前

见 git 历史。
