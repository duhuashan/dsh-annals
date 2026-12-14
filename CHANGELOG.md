# 变更记录

本文件记录 dsh-annals 的主要版本变更。格式参考 Keep a Changelog，版本遵循语义化。

## [0.9.12] — 2026-12-14

日志 View 改成「左栏索引 + 右栏全库流式」两栏：右栏按天连续滚动、天头吸顶，引用定位到选中文字所属的条目块。

### 新增
- `/annals/api/stream?dates=`：一次取若干天的全量条目（含逐行源行号、ref/supersedes/inRefs），供右栏按天懒加载。
- 右栏从「选中一条看正文」改为全库流式：按天从新到旧渲染，天头吸顶；滚到底部自动补拉更早 8 天。
- 初始进入直接显示最新一条（左栏高亮同步），不需要先点一条。
- 滚动时左栏自动跟随高亮当前视口顶部的条目；窗口位置随视图缓存恢复。
- 右栏只挂 8 天窗口：跳转先把窗口平移到目标附近，上滑到顶再整窗前移 8 天（按 scrollHeight 差补 scrollTop），不会一次把几十天塞进 DOM。
- 条目正文按视口懒渲染（IntersectionObserver，上下各 600px 预取），未展开的块按行数占位，展开时不把下面的内容推走。

### 修复
- 选中右栏任意条目里的文字，「引用」按所在条目块生成定位（日志\…md:行号 · 第 N 条），不再依赖单独打开的详情。

### 兼容
- `/tree`、`/day`、`/search`、`/entry`、`/briefs` 形状不变；`/stream` 为新增路由。

## [0.9.11] — 2026-12-14

日志 View 切走再切回：解析结果按文件缓存、一次请求拿全、筛选与滚动位置随视图恢复。

### 新增
- `/annals/api/briefs`：一次返回日期表 + 每天条目标题（原来是 1 次 `/tree` + 每天 1 次 `/day`，46 天就是 47 个请求）。带 `?since=<version>` 且数据未变时只返回 `{ unchanged: true, version }`。
- `loadLogs` 返回值增 `version`（文件名 + mtime + size 的 12 位短 hash），客户端拿它做缓存校验。
- 日志 View 的筛选档位、搜索词与结果、当前选中条目、左右两栏滚动位置存进模块级缓存，切走再切回原样恢复；数据先用缓存渲染，后台按 `version` 校验，变了才替换。

### 修复
- 切回日志 View 卡零点几秒：原先每次挂载都 47 个请求 × 全库重解析（实测 565ms）。`loadLogs` 改为按 (路径, mtimeMs, size) 缓存单文件解析结果，只重读改过的文件；挂载请求数 47 → 1。缓存随文件变化自动失效，不会读到旧内容。

### 兼容
- `/tree`、`/day`、`/search`、`/entry` 响应形状不变（`/briefs` 为新增路由）；`loadLogs` 只加字段不改字段。

## [0.9.10] — 2026-12-14

日志 View 支持「选中即引用」：圈行号、走官方 `inputActions.insertQuote` 送进对话输入框。

### 新增
- `/annals/api/entry` 增 `file`、`line`（条目头行号）、`bodyLines`、`itemLines`（逐行 `{ n, text }`，`n` 为源文件 1-based 行号）；解析层（`assets/log-parse.mjs`）记录 `bodySrc/itemsSrc/fenceSrc`，`loadLogs` 透传。无逐行数据的旧 Host 返回空数组，客户端退回整段渲染。
- `annals` View 详情正文按源行逐行渲染（`data-annals-line`）：选中文字后浮出「引用」按钮，点一下把 `日志\YYYY-MM\YYYY-MM-DD.md:N-M · 第 K 条` 加选中原文交给 `insertQuote`；头部另有「引用整条」。输入框不可写（`insertQuote` 返回 false）时复制到剪贴板并提示。
- 选择来自会话作用域的 `inputActions` 标准属性；不在会话里打开时不显示引用入口，不报错。

### 兼容
- 新增字段全为增量，`build-index`/`query`/`links`/`migrate` 与既有 `/annals/api` 响应形状不受影响。

## [0.9.9] — 2026-12-13

按「会话所属工作区」解析日志目录，修 Web「日志」分页空白。

### 修复
- `/annals/api` 原按工作区注册表首个「含 日志」目录解析，会落到残留旧工作区（空日志）。改为：client 传 `?session=<sessionId>`，host 在 `workspaceRegistry.list()` 找 `sessionIds` 含该会话的 workspace.path；其余候选（?cwd、默认目录、process.cwd）仅兜底。

## [0.9.8] — 2026-12-13

`/annals/api` 改用 workspaceRegistry 解析工作区目录（修 0.9.7 落空）。

### 修复
- 0.9.7 用 `workingDirectory.defaultDirectory` 解析目录，实测指向 `C:\Users\brilliant\.dsh`（该层无 `日志`），导致 `/annals/api/tree` 返回空。改为先遍历 `workspaceRegistry.list()` 的 `workspace.path`，再退回默认目录与 `process.cwd()`。

## [0.9.7] — 2026-12-13

修 `/annals/api/*` 解析工作区路径时崩溃（workingDirectory 服务没有 `current()`）。

### 修复
- 只读 API 不再调 `ctx.workingDirectory.current()`（不存在）。改为候选目录解析：`?cwd=` 显式优先，否则在 `[workingDirectory.defaultDirectory, process.cwd()]` 里取第一个含 `日志` 子目录的。

## [0.9.6] — 2026-12-13

修复：Web UI「日志」View 的数据路由没挂上（`/annals/api/tree` 返回 404，前端报 Unexpected end of JSON input）。

### 修复
- `/annals/api` 挂载从 `ctx.get('webServer')` 改为 `ctx.inject(['webServer'], …)` 可选注入：webServer 可能在 apply 之后才激活，直接 get 得到 undefined 导致路由根本没注册；可选注入在依赖缺席（CLI）时回调不跑，也不阻断插件加载。

## [0.9.5] — 2026-12-13

新增 Web UI 的「日志」View（只读日志浏览），挂 Host 只读 `/annals/api` 路由。

### 新增
- **「日志」View**：在会话页顶部分页注册 `conversation.view`（id `annals-log`，label「日志」，order 15，排在「轨迹」之后）。按天列出 → 点某天看条目列表 → 点某条看正文（纯文本）。
- **只读数据路由** `GET /annals/api/{tree,day,entry}`：挂 `webServer` 前缀路由（auth required），复用 `lib/query.js` 的 `loadLogs`，不重写解析。仅在 `webServer` 存在（Web 组合）时挂载，CLI 场景零影响。

## [0.9.4] — 2026-12-13

修 `ensureAssetsFresh` 用 import 期缓存资产部署、却按磁盘版本写戳的坑。

### 修复
- **按需读盘 + 内容比对**：`ensureAssetsFresh` 部署时不再用 `resources.js` 在进程启动时缓存的 `a.source`，改为每次 `readAsset(a.name)` 读磁盘；并逐文件比对「落地内容 vs 磁盘新版」，不一致就覆盖。这样既避免「旧进程用缓存旧资产抢先铺旧版、却把版本戳写成新版本，导致新进程此后跳过重铺」，也能在「戳已最新但文件被回退」时自愈。
- 新增 `test/assets-fresh.test.mjs` 用例：戳已最新但 `build-index` 被回退 → 按磁盘内容覆盖并幂等。

## [0.9.3] — 2026-12-13

`annals_query` / `annals_links` 命中被取代的旧条目时标注「已被 X 取代」（只标注、不隐藏）。

### 新增
- **查询/链接的「已被取代」标注**：`annals_query` 的每条命中、`annals_links` 的入链/出链，若该条目被更晚条目的 `supersedes` 指向，输出里加一行「已被 <日期> 第 N 条「…」取代」，原结果照常保留。
- 反向表由 `buildSupersededBy(entries)` 现算（全库一遍），与索引标注同源。

## [0.9.2] — 2026-12-13

按标题补 `supersedes`，索引对「已被取代」只标注不隐藏；RULES 补两条未打码的 push。

### 新增
- **按标题补 `supersedes`**：`build-index` 归一化阶段遇到标题「更正第 N 条」/「更正前一条」，且目标存在、更早、本条尚未带 `supersedes` 时，自动补 `[supersedes=<目标 id>]`。只加字段、不改正文，幂等；目标缺失静默跳过。
- **索引折叠标注**：`_日志索引.md` 给被 `supersedes` 指向的旧条目行尾加「（已被 <日期> 第 N 条取代）」，旧条目仍保留（只标注不隐藏）。

### 修复
- RULES 补 `E43`（锚点修正写不回去）、`E44`（修复结果写不回去），两条 push 此前没有类型码。

## [0.9.1] — 2026-12-13

生成器新增「锚点自愈」：`build-index` 每次运行前扫全库，`[id]` 与 `idFor(date,num,title)` 不符就按内容寻址重算并连坐改所有指向旧 id 的 `[ref]/[supersedes]`；`[ref]` 为「路径+第N条」且能唯一解析时换成目标 id；撞车/解析不到留 WARN 不动。只改方括号字段值，不碰正文。

### 新增
- **锚点自愈**：`build-index.mjs` 内置 `normalizeAnchors()`，全库 id/ref 字段按内容寻址与唯一性自动修正。
- **单一真源**：`lib/core/ids.js` 导出 `ID_RE`/`isId`/`idFor`，`links.js` 判 ref/supersedes 形状统一复用。
- **多文件提交**：`writeLogEntry` 改用 `commitLogChanges`，提交本次所有改动文件（当天条目 + 被自动修复的历史文件 + 生成器资产），不再只提交当天一个。

### 修复
- `links.js` 的 `supersedes` 分支不再把「路径+第N条」误标为 id。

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
