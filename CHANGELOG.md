# 变更记录

本文件记录 dsh-annals 的主要版本变更。格式参考 Keep a Changelog，版本遵循语义化。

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
