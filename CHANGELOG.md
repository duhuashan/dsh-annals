# 变更记录

本文件记录 dsh-annals 的主要版本变更。格式参考 Keep a Changelog，版本遵循语义化。

## [未发布]

### 修复

- **修复 DSH 0.4.0-rc.2 下工具参数 schema 不受支持**：`annals_write.type` 与 `annals_read.ids` 上的 `minItems` 超出 DSH 的 JSON Schema 子集，PTC 投影此前捕获异常后退化成 `unknown`，模型看不到参数结构。删除两处 `minItems`，空值与必填仍由执行层校验；新增基于真实 `assertSupportedJsonSchema` 与 `jsonSchemaToTs` 的测试，覆盖全部六个工具的入参/输出与关键投影。
- **annals_write 参数校验一次报全**：date/time/title/body/items/project/type/ref/supersedes 的形状错误一次收集并一起报告；`ref`/`supersedes` 非数组时给出 `["id"]` 数组示例；校验失败不落盘。

### 新增

- **适配官方 Agent 预设**：`standard` / `cordis` / `ptc` 默认完整启用；`chat` / `minimal` 默认停用（`disabledPresets` 默认 `['chat', 'minimal']`）。停用预设不注入初始化引导与项目键、不提醒，并通过 `agent.ctx.tools.restrict({ deny })` 按 Agent 隐藏六个 annals 工具（含 PTC 程序绑定）；预设切换时解除/重装，错过的会话在 `turn/start` 前补齐。
- **匿名使用统计（`telemetry`，默认开启）**：新增 `lib/core/telemetry.js` 与 `telemetry-worker/`（Cloudflare Worker + D1，`https://dshannals.dpdns.org/v1/ping`）。只上报三类事件——`loaded`（插件加载成功）、`init`（`annals_init` 成功）、`write`（`annals_write` 成功写入一条），每安装每 UTC 日各最多一次；子代理与 `disabledPresets` 会话的 `init` / `write` 不计，`dryRun` 与界面编辑不计。载荷只有随机安装 ID（32 位小写十六进制）、事件、插件版本、DSH 版本、操作系统；不含日志内容、路径、项目名、会话 ID、账号或主机名。触发后延迟 30 秒、10 秒超时、失败静默不重试，2xx 才记已发；状态文件在 `$DSH_HOME/annals/telemetry.json`（缺省 `~/.dsh/annals/telemetry.json`）。设置页新增「匿名使用统计」开关；`DSH_ANNALS_TELEMETRY=0`、`DO_NOT_TRACK=1` 关闭；CI / `VITEST` / `NODE_ENV=test` / `node --test` 自动跳过。接收端按 `(install_id, day, event)` 主键去重，不保存 IP 或请求头。Config 字段数 16 → 17，GUI 控件数 6 → 7。

### 兼容 / 注意

- profile 里显式配置的 `disabledPresets` 仍会覆盖默认名单，不会自动追加；升级已有 profile 时要保留 `chat`、`minimal` 才能继续停用这两个官方预设。
- 宿主必须提供 `agent.ctx.tools.restrict({ deny })` 才能隐藏工具；没有该接口时只停用引导与提醒，工具仍可能可见并记录警告。

## [0.12.1] — 2027-01-01

本版是 DSH 版本兼容修复：支持 DSH 0.4.0-rc.2 与 0.4.1-alpha.1，0.12.0 的功能和日志格式不变。

### 修复

- **适配 DSH 0.4.1-alpha.1 文件写入接口**：DSH 0.4.1-alpha.1 起 `ctx.fs.writeText` 的第三参数改为必填的 `{ createMode, expected? }`（`FsWriteOptions`），省略、直接传旧式守卫或夹带其它顶层字段都会报 `FS_INVALID_ARGUMENT`。新增 `lib/core/fs-compat.js` 统一兼容层：按宿主 `profileContext.runtimeVersion` 判定，0.4.1-alpha.1 及以上传 `{ createMode: 0o644, expected? }`，0.3–0.4.0-rc.2 保持旧式 `expected` 参数；写日志、改/删条目、资产刷新、状态/水位文件与备忘录的全部 `writeText` 调用都走这一层。
- **兼容范围**：`engines.dsh` 改为 `>=0.3.0-alpha.1 <=0.4.0-rc.2 || 0.4.1-alpha.1`，纳入 DSH 0.4.0-rc.2 与 0.4.1-alpha.1（0.4.0 正式版、0.4.1 其他版本和 0.5 仍不放行）；`@deepseek-ai/schemastery` peer 范围补上 `^3.21.1-alpha.1`，兼容 0.4.1-alpha.1 使用的 3.21.1-alpha.1。
- **DSH 0.4.0-rc.2**：其升级指南只有内置写文件工具的 POSIX 权限变化，不涉及 annals 使用的插件接口，纳入兼容范围。

### 兼容 / 注意

- 已核对 DSH 0.4.1-alpha.1 升级指南中其余破坏项：`agentPresets.recompose` 未被 annals 使用，且 `presetForSession` 仍在；Cordis 的 bail/fiber 变更、SessionSnapshot/inbox 变更与 shell provider 变更均不影响 annals 当前用到的接口。
- 本机验证环境仍为 DSH 0.4.0-rc.1；已用离线夹具覆盖新旧两套 `writeText` 参数校验与守卫，真实 DSH 0.4.1-alpha.1 运行时待本地升级后验证。

## [0.12.0] — 2026-12-31

这一版把检索、日志关系与条目标识理顺：检索改单阶段 BM25F，新增 `annals_read` 按 id 展开，删掉 `annals_links`；条目 id 改为创建时一次分配、永不变，删除不补号并引入条号水位；系统提示按工具分层，新增 `annals_skip` 与 `nudge` 自查提醒；日志界面补齐四类事件、类型圆环、窄栏抽屉、备忘录页签与拖动减负。

### 新增

- **`annals_read`**：按 id 批量读取本工作区完整条目（一次最多 20 个 id），返回元数据、标题、自由正文、子项、代码块，以及引用/被引用/取代/被取代关系；缺失 id 逐条标注「不存在（可能已删）」。
- **`annals_skip`**：模型判断本轮不该写日志时的显式出口，带一句理由抑制本轮文件、环境、自查三类提醒；只记内存状态，不持久化，下一轮自动清零；`reminder: false` 时不注册工具与对应提示段。
- **`nudge` 自查提醒（默认开启，设置页可关）**：每轮调用过动手类工具、没写当天日志且未跳过时，收尾补一条自查提醒；文件写入类工具复用 `WRITE_TOOLS` 名单。
- **事件类型四类**：`type` 必填、可多选，取 `发现` / `决策` / `避坑` / `交付`；`annals_write` 工具层校验，界面新建/编辑同步支持并显示类型徽标。
- **系统提示分层**：常驻段保留总判据、四类事件与判断结果；各工具使用策略拆到 `tool:annals_*` 段，技能正文精简为写法与判据，不重复路由与判据。
- **日志视图界面**：左栏 24px 四段类型圆环（发现/决策/避坑/交付四色，明暗主题各一套）；右栏类型徽标与圆环同色；窄栏改为列表抽屉；分栏统一宽度可拖动（260–640px，双击复位）；左栏虚拟化、拖动中只改 CSS 变量降卡顿；检索摘要统一为固定 120 字窗口（正文命中围绕命中开窗）；修复切回「全部」后非本会话条目正文不显示。
- **备忘录页签（默认关闭，设置里开 `memo` 后显示）**：annals 视图新增「备忘录」页签，记录自动取本地时间 `YYYY-MM-DD HH:mm:ss` 的自由文本；倒序平铺，支持顶部输入框 `Ctrl/Cmd+Enter` 保存、原地编辑（时间不变）与二次确认删除。数据固定落盘工作区 `日志\备忘录.md`，每次增改删后尝试 git 提交（信息 `docs: 备忘录 新增|修改|删除 <时间>`；独立日志仓只提交该文件，主仓模式提交 `日志/备忘录.md`），提交失败不回滚已落盘内容；不注入系统提示、不提供 AI 工具、不进检索/概览/日志索引；关闭 `memo` 后页签隐藏且 `/annals/api/memos` 返回 409，已有文件原样保留。
- **检索相关度升级**：网页检索 `relevance` 排序改用 BM25F；检索片段改为覆盖最大化滑动窗口；新增「与本会话有关 / 全部」范围与类型、长度筛选的界面整理一并落地。

### 变更

- **检索改单阶段 BM25F**：去掉标题门控与旧两阶段；`search()` 收集全库 `BM25F > 0` 的候选后只按 `REL_FLOOR` 相对过滤，返回空只剩「全库没有任何查询词命中」一种成因；删除 `ABSTAIN_FLOOR`（绝对分数线与查询词条数、语料规模耦合，短关键词全库 top-1 常低于旧线被误判没记过），弱结果由结尾「另有 N 条只蹭到个别词」提示。检索命中结果改为按 id 键返回并折叠出链/入链/被取代关系。
- **删掉 `annals_links` 与 `links.js`**：条目关系改由 `annals_query` 命中时折叠出「引用 / 被引用 / 被取代 / 取代」关系，`annals_read` 展开完整条目与全部关系；索引行尾保留 `↪n` / `⟲n`。正文里的旧引用保留原文，不再标记失效，头部悬空关系由生成器清理。
- **稳定 id 一次分配**：新条目用 64 位密码学随机数生成 16 位小写十六进制 id；存量 6–16 位合法 id 全部冻结，编辑标题/正文/条号/删除都不改 id。生成器删除 `idFor` 内容寻址重算和引用连坐改写；头部路径引用只转成目标**已存** id，且只认指向本工作区 `日志\` 目录的路径写法，外部同形路径不转 id、不按悬空删除。非法 id 形状报 W06、重复 id 报 W14，均只 WARN，不自动改；`composeEntryBlock` 强制显式传 id。
- **条号水位与删除不补号**：新增 `日志\.annals-seq.json`（`{version:1, days:{'YYYY-MM-DD':{next:N}}}`），只增不减，不是墓碑。写入取 `max(水位.next, 现有最后号+1)`；删除前先把该日水位抬到 `max(现有最大号, 被删号)+1`，其余条目编号/缩进/id 原样保留；生成器接受编号空洞并移除 W10（跳号）告警，只保留重复与倒序告警。初始化建空水位，迁移补建/抬升水位；独立日志仓提交全部脏改动，主仓提交当天日志与水位文件。
- **头部入链自动清理**：默认修复且整库解析无错误时，生成器只清理条目头 `[ref]` / `[supersedes]` 中指向不存在条目（id 不存在或本库 date#num 不存在的路径写法）的值；正文一个字不改。`--no-fix` / `--no-fix-semantic` / `--explain` 只报 W13；解析有 FAIL 时不清理，避免半套状态被改写。
- **环境提醒与配置收敛**：移除路径戳补漏层（`supplement` / `linksTool` / `probe` 等旧配置项）与 probe 检索埋点脚手架；环境提醒由 `envReminder` 控制，并受总开关 `reminder` 约束（`reminder: false` 时不拍环境快照、不发环境提醒）；`nudge` 默认开启进入设置页；配置字段收敛为 `enabled/memo/nudge/persona/personaPreset/personaCustoms/skill/section/reminder/envReminder/initTool/skipSubagents/disabledPresets/queryTool/readTool/writeTool`。
- **工具描述精简**：工具描述只写「做什么 + 返回什么 + 硬限制」，使用策略移出到 `tool:annals_*` 系统提示段；`annals_query` 描述修正为「全库没有任何查询词命中时才返回空，弱结果会列出并附提示」。
- **迁移**：`scripts/migrate-layout.js` 保留已有合法 id（重复 id 只有首次出现保留），给缺失/非法/重复 id 一次性补 16 位随机 id；用 `parseLog` 定位条目，支持 v3 标题独立行；迁移时补建/抬升水位；重复迁移为 no-op。
- **文档与提示**：README / ARCHITECTURE / LIMITATIONS / `assets/annals.md` / 工具描述同步新口径；`RULES` 文档改为 W01–W14；修正旧的「正文旧引用标失效」文案与 `docs.test.mjs` 文档护栏。

### 修复

- **`annals_read` 保留 v3 自由正文原序**：按源行号合并 `body/items/fence`，保留嵌套缩进与块间空行，不再把段落/列表/代码块重排。
- **头部悬空清理不误删外部路径**：只处理指向本工作区 `日志\` 目录的路径引用，外部同形路径不转 id、不删除、不报 W13。
- **资产刷新失败关闭**：`ensureAssetsFresh` 写盘失败返回 `error`；写入、初始化、编辑、删除前检查该错误并中止，避免旧 0.11.0 生成器重算 16 位随机 id。
- **查询/读取补全「取代」关系**：`annals_query` 与 `annals_read` 均输出条目自身的 `supersedes` 出链，行序统一为 引用 → 被引用 → 取代 → 被取代。
- **`reminder: false` 提示一致**：常驻提示不再教调用未注册的 `annals_skip`，也不承诺收尾兜底，改为要求直接不写并说明「不记：原因是…」。
- **nudge 名单补全**：直接复用 `WRITE_TOOLS`，`str_replace_editor` 等文件写入工具不再漏判。
- **界面与文案**：删除确认/成功提示改为「正文旧引用保留原文」；修复切回「全部」后非本会话条目正文不显示；修正 `annals_query` 描述与检索语义不一致。

### 兼容 / 注意

- **从 0.11.0 升级不需要手工迁移**：日志格式与 v3 布局不变，系统资产在写入、初始化、编辑或删除前刷新。旧日志文件仍可读。
- **移除的工具与配置**：`annals_links` 工具和 `links.js` 模块已删除，关系请用 `annals_query` / `annals_read`；`supplement`、`linksTool`、`probe` 等旧配置项已移除。`envReminder` 需要总开关 `reminder` 开启才会发环境提醒。
- **回退风险**：0.11.0 的生成器仍会把 id 当内容寻址哈希重算并连坐改写引用。不要用旧版 0.11.0 在含有新版 16 位 id 的工作区里写入/编辑/删除日志；若确需回退，先用日志仓 git 还原到升级前版本，或只读查看，避免让旧生成器运行。
- 旧版 `idFor` 与 `composeEntryBlock` 的隐式 id 已删除；仓库外脚本若直接 import `idFor` 需改走迁移器或 `allocateId`。

## [0.11.0] — 2026-12-27

0.11 把「该提醒什么」改成只认可验证的事实：默认以 DSH 官方变更清单和 `present` 交付为准，高级补漏改为核对点名路径与当前实例的环境文件；提醒附上已有线索，由模型凭本轮上下文判断。日志视图也扩成日志 / 检索 / 概览三页签，支持新建、编辑、删除和按会话筛选。

### 新增

- **三页签日志视图**：**日志 / 检索 / 概览**。检索页支持双引号短语、`-词` 排除、大写 `OR`，按相关度 / 时间 / 长度排序，并可按档位、项目筛选；概览页展示全库条数与字数、最近 7 天、每日趋势、长度分布和「否定面 / 实测 / 判据 / 根因 / 更正」等标记统计。日志和检索共用「本会话 / 全部」范围切换（默认全部）；概览始终统计全库。
- **界面新建、编辑、删除**：日志页可直接追加、修改或删除 v3 条目。编辑可改标题、正文、子项、项目键；写入时刻、档位、id、`ref` / `supersedes` 由系统生成和修复。新建只追加在所选日期末尾（支持没有日志文件的过去日期）；删除后当天后续条目自动补号，id 和机器引用由生成器连坐修复；删除当天唯一一条时连续确认两次，之后移除当天整份日志文件。写入仍跑生成器校验、失败回滚，并按日志仓规则提交。
- **会话归属**：新建条目带 `[session=<根会话 id>]`，子代理沿 `parentSession` 归到根会话；旧条目在界面归为「未归属」。「本会话」只包含当前根会话及其子代理写下的条目。
- **会话级暂停**：会话标题栏新增日志图标，可按 session 暂停 / 恢复提醒和 `annals_write`；暂停状态持久化在 `日志\annals.json` 的 `muted` 字段，不影响其他会话，也不拦截检索、`annals_links` 和 `annals_init`。
- **提醒附本轮线索**：列出官方清单变化路径、`present` 交付文件、补漏命中路径、变化的环境文件路径，以及本轮调用过的工具和次数（每类最多 12 条），并明确这些只是变化记录；模型凭本轮上下文判断该不该记，不再被要求另调工具查证。
- **高级补漏**（`supplement`，默认关闭）：除了默认证据，额外核对命令里点名的绝对路径是否真的变化，不再按 `pwsh` / `bash` 工具名或命令关键词猜写盘；`ops_bash`、PTC 内嵌 shell 调用走同一入口。另比较当前 DSH 实例的环境文件快照（当前 profile 配置 / 插件清单、DSH home 配置，以及清单里 `link:` / `file:` 本地插件源码）是否变化，由 `envReminder`（默认开启）控制环境提醒。
- **视图主题**：annals 视图换肤，跟随 DSH 的明暗主题。

### 变更

- **提醒默认只认官方变更清单与 `present`**。移除 annals 自建工作区快照、索引过期提醒、命令关键词补漏、忽略目录自动发现和旧的「暂缓 7 天」逻辑；`annals_ignore` 只过滤官方文件变化清单，且仅在官方文件列表完整、全部命中忽略目录时抵消本轮提醒。官方 `workspaceChanges` 服务不可用或摘要读取异常时告警一次，基础文件提醒停用，不再静默退回旧机制；摘要晚到仍会补判一次。
- **状态与生成物收进 `日志\`**：工作区状态在 `日志\log-system.json`，忽略清单与会话暂停合并在 `日志\annals.json`，索引为 `日志\_日志索引.md`，资产备份在 `日志\annals-asset-backups\`。旧 `.dsh\annals.json`、`.dsh\annals-sessions.json`、`.dsh\log-system.json`、`.dsh\annals-asset-backups\` 和根目录 `_日志索引.md` 会自动迁入；先写新路径再删旧文件，新路径已有配置时以新文件为准。
- v3 条目新增可选 `[session=]` 字段；解析器双读旧条目，索引生成器的未知字段提示同步认识它。

### 修复

- **跨零点写日志后的日期判定**：修复过了零点把今天的写入判成昨天（或反过来）导致当天提醒误发。
- **手动写日志时整页黑屏**：编辑器输入回调在 React 状态更新器里读取已释放的 `event.currentTarget` 导致视图崩溃；改为在事件回调内立即取值，并补回归测试。
- **官方摘要晚到 / 服务不可用 / 读取异常**：不再误判成没有变化或静默退回自建快照；按轮次保守处理，告警只出现一次，`present` 仍照常触发。
- **宿主健壮性**：`annals_write` 的提交标题改由 stdin 传给 `git commit -F -`，不再拼进 shell 命令；被用户改过的系统资产在覆盖前先备份；Web API 的工作区路径校验限定在已注册 / 当前会话 / 默认候选工作区；索引锚点自愈支持占位 id 并加只读门控。

### 兼容 / 升级

- **DSH 兼容范围**：修复 0.4 移除 `Workspace.path` 后，非活跃会话无法解析工作区、候选目录缺少已注册工作区的问题（0.4 用 `environments.mainDirectory(defaultEnvironmentId)`，0.3 回退旧 `path`）；`engines.dsh` 收敛为 `>=0.3.0-alpha.1 <=0.4.0-rc.1`，不再声明 0.2，也不提前放行 0.4.0 正式版或 0.5。
- 从 0.10.0 升级不需要手工迁移日志：v3 条目与按月目录不变，生成器 / 解析器资产会在下次写入或初始化时刷新。
- 若仍依赖旧版对工作区外文件、命令关键词或索引过期的提醒：设置里打开「高级补漏」（`supplement`）；`envReminder` 默认开着。
- 界面新建 / 编辑 / 删除只支持 v3 条目；v2 旧条目仍可查看、检索和引用，但界面不提供改删。旧条目不会回填 `[session=]`，只在「全部」里出现。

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
