## 0.9.0

一次较大的结构与能力升级：日志改为按月布局、条目格式进入 v3（自由正文）、生成器带类型码自检并自动修复、插件内部按职能拆模块。老的 0.8.1 工作区（扁平布局 + v2 三行条目）可用一键脚本迁到本版。

### 主要变更

- **按月布局**：日志落在 `日志\YYYY-MM\YYYY-MM-DD.md`，生成器在 `日志\_生成器\`，新增 `日志\.annals-version.json` 版本戳。
- **v3 条目格式**：`[fmt=v3]` + 标题独立成行 + 自由 Markdown 正文；不再要求 `正文：` 前缀与强制缩进。运行时双读 v2/v3（按 `[fmt=v3]` 识别）。
- **生成器类型码 + 自动修复**：每条 FAIL/WARN 带 `[E## 名称] … —— 改正：…`；空白类自动修，`--fix-semantic`（默认开）再修三类语义错：时刻补零、标题行 `**标题** —— 正文` 拆分、档位按实测改。
- **ref / supersedes 关系**：`annals_links` 出链入链关系图，`_日志索引.md` 行尾 `↪n` / `⟲n` 标记，悬空 id 只 WARN。
- **系统资产自愈 + 一键升级**：`node scripts/upgrade-0.9.mjs --cwd <工作区> [--apply]` 顺序做「布局 → 条目 → 刷资产」，默认 dry-run、两段各自幂等；`annals_init` / `annals_write` / upgrade 三处会自动刷新工作区里的生成器。
- **内部重构**：`lib/index.js` 收敛为薄入口，逻辑在 `lib/core/*`、`lib/tools/*`、`lib/events/*`；`loadLogs` 复用 `parseLog`，消除三份重复解析。

### 升级（从 0.8.1）

```powershell
dsh plugin --profile web add dsh-annals            # 升级插件
node scripts/upgrade-0.9.mjs --cwd <工作区>        # 先 dry-run 看计划
node scripts/upgrade-0.9.mjs --cwd <工作区> --apply
```

之后首次 `annals_write` 也会自动刷新工作区生成器。

### 安装（全新）

```powershell
dsh plugin --profile web add dsh-annals
```
