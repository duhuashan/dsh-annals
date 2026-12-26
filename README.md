# dsh-annals

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

给 AI 一份跟着每个工作区走的跨会话记忆。这一轮的 DSH 官方变更清单报了文件改动，或通过 `present` 交付了文件，收尾时提醒 AI 落一条日志；日志旁边有一份能检索的索引，和一个独立 git 仓库。

> DSH（DeepSeek Harness）插件 | 版本 0.10.0 | [Releases](https://github.com/duhuashan/dsh-annals/releases)

## 为什么装它

### 每个新会话都从零开始

AI 开一个新会话，之前的事一件不剩。上一轮定下的方案、踩过的坑、否掉的路线，全没了。你只能再解释一遍，它再推荐一遍你早就排除掉的办法。

麻烦的不只是那几分钟。是你慢慢不再信它的判断，因为你知道它没查过前情，得你自己盯。

### 自己搭一套，通常卡在三步

写日志这件事，靠人自觉、靠 AI 主动，都靠不住。自己动手搭，一般卡在：

1. AI 想不起来要记。得它自己想起「这次该记一下」，而它最容易忘的正是这个。
2. 规矩写着写着就散了。只写在 `AGENTS.md` 里，AI 有时读不到、读一半，或被更长的指令挤掉。
3. 装好还得手动初始化。建目录、放生成器、`git init`，一步都不能少。

插件把这三步压成一次初始化。装好、开一次，之后干完活它自己判断该不该记，该记就落盘。

### 它不读心

插件靠文件事实触发：DSH 的官方变更清单说这一轮有文件变化（不按工作区内、外过滤），或者模型通过 `present` 交付了文件，它才会在收尾提醒 AI 判断要不要记。你想的、聊的，只要没落成文件、也没让它记，就不进日志。官方清单也有盲区（例如仓库外由 shell 脚本直接写文件）；默认不补这部分，打开「高级补漏」后，还会看本会话命令点名的绝对路径是否真的变了，以及当前 DSH 实例的环境文件（profile 配置/插件清单、本地插件源码）是否真的变了。

所以别期待太多，它不替你写周报。能指望的是这几件：

| 你会看到 | 怎么来的 |
|---|---|
| 少解释一遍 | 写过日志的事，`annals_query` 一次查出当时怎么定的 |
| 坑不重踩 | 失败和踩坑进过日志，下次先查再动手 |
| 决定留痕 | 你说「记一下」的取舍，三个月后自己翻得回来 |
| 能交接 | 换 AI、换人，读日志接上前情 |

补的是你和 AI 之间没有共享上下文这件事。

## 安装

从 [Releases](https://github.com/duhuashan/dsh-annals/releases) 下载最新的 `dsh-annals-<版本>.tgz`，然后：

```powershell
dsh plugin --profile web add C:\path\to\dsh-annals-0.10.0.tgz
```

装完重启 DSH 生效。兼容范围是 DSH `^0.3.0-rc.4`（见 `package.json` 的 `engines.dsh`）；当前只在 Windows 上验证。

开发时可以从源码目录链进去（依赖不会自动装，需自备 `@deepseek-ai/schemastery`）：

```powershell
dsh plugin --profile web add link:C:/path/to/dsh-annals
```

> **两个装完才知道的坑**
>
> 1. **本地 tgz 是按绝对路径记的，不是解包副本**。`dsh plugin add` 会在 profile 的 `package.json` 里写下 `"dsh-annals": "file:D:/path/to/xxx.tgz"`，tgz 一删，这个 profile 就装不上了。想长期用，把它放到不会被清理的位置。
> 2. **从 tgz 装会自动装依赖**（`@deepseek-ai/schemastery`），从 `link:` 装不会。这是 pnpm 的行为，跟插件无关。

## 装完会发生什么

### 第一次进新工作区：它问你一次

不用你记着启用。插件注入一条提示，让模型问你一次：

> 要不要在本工作区启用日志系统？它会建 `日志\` 目录、索引生成器和一个独立的 git 仓库，我每次干完活会把事情记进去。

- 你说要 → 它调用 `annals_init(enabled=true)`，一次建好全部文件
- 你说不要 → 写一条拒绝记录，之后完全静默：不询问、不提醒、零副作用

反悔了随时能开：让模型调用 `annals_init(enabled=true)`，或者删掉 `日志\log-system.json` 让它重新问。

### 启用后：初始化建了什么

`annals_init(enabled=true)` 一次完成。已有日志、词表、状态文件和 `.git` 不会被动；系统资产（生成器、解析器、`.gitattributes`）会按插件版本刷新：

1. `日志\.gitattributes`：`*.md` 用 CRLF、`*.mjs` 用 LF
2. `日志\_生成器\build-index.mjs`：索引生成器，零依赖
3. `日志\_生成器\log-parse.mjs`：生成器用的解析模块
4. `日志\.annals-version.json`：版本戳＋系统资产内容哈希
5. `日志\YYYY-MM\YYYY-MM-DD.md`：今天的日志骨架（不存在才建）
6. `日志\_项目词表.md` 与 `日志\` 下的 `git init`
7. `日志\log-system.json`：状态文件
8. `日志\.gitignore`：忽略下面这些运行时数据与生成物，不随日志仓提交：`_日志索引.md`、`annals.json`、`log-system.json`、`annals-probe.jsonl`、`annals-asset-backups/`

系统资产被用户改过、即将被新版覆盖时，旧文件先备份到 `日志\annals-asset-backups\<时间>\`；没改过的旧资产直接平滑刷新，不产生备份。

只碰 `日志\`，不在工作区根创建任何文件。

旧布局会自动迁进来：如果发现旧 `.dsh\annals.json`、`.dsh\annals-sessions.json`、`.dsh\log-system.json`、`.dsh\annals-asset-backups\` 或工作区根的 `_日志索引.md`，读路径会一次性把它们搬进 `日志\`。先写并校验新文件再删旧文件；新路径已有配置时以新文件为准，不合并也不覆盖旧文件。

> 顺带一个坑：插件跑的是裸 `git init`。全局没设 `init.defaultBranch` 时，新仓叫 `master`，想要 `main` 就自己 `git branch -m main`。

### v0.9 按月布局与迁移

日志正文按月放进 `日志\YYYY-MM\YYYY-MM-DD.md`；生成器 `build-index.mjs` 与解析器 `log-parse.mjs` 归到 `日志\_生成器\`；`日志\_日志索引.md`、`日志\_项目词表.md` 放 `日志\` 根；`日志\.annals-version.json` 是仓级版本戳。解析器双读，扁平旧布局与按月新布局都能读。

老工作区一次性迁移：`node scripts/annals-migrate.mjs --cwd <工作区>` 先看 dry-run diff，确认后加 `--apply` 落盘——事务式，任一步失败整体回滚，并顺带把日志正文里的旧锚点改成新路径。新增 `[id=]` 稳定 id 与方括号字段注册表：未知字段名会在索引生成时报 WARN，不再静默。

### v3 日志条目（自由正文 + 多值键）

新建条目（`annals_write` 或界面新建）带 `[fmt=v3]`：标题独立成行（条目行下空一行写 `**标题**`），其后到下一个条目之间是自由 Markdown 正文，不再要求 `正文：` 前缀、不再校验子项缩进与空行位置。存量条目（有 `正文：`）继续按原严格格式校验；解析按条目是否带 `[fmt=v3]` 自动识别、双读，`chars`/档位口径一致。新增多值方括号键 `ref / supersedes`（同名聚合为列表）。新建条目还会带 `[session=<根会话 id>]`：子代理沿 `parentSession` 归到根会话；旧条目没有该字段，界面里归为「未归属」。`annals_links` 已消费 ref/supersedes：出链显示【关系】，按 id 汇入入链；索引行尾 `↪n`/`⟲n` 标引用/取代数，悬空 id 只 WARN。


### 干活的时候：基础提醒

提醒不进 GUI 对话流。它通过 `agent.steer()` 注入给模型，界面上看不到，你只会发现 AI 突然回头补了日志。

默认只认 **DSH 官方变更清单里的本轮文件变化**（不按工作区内外过滤），以及模型通过 `present` 交付的文件：

| 什么时候 | 提醒什么 |
|---|---|
| 官方变更清单报了本轮有改动，或通过 `present` 交付了文件，但没写今天的日志 | 列出已有线索，让模型凭本轮上下文判断该不该记；该记才加载技能写日志 |

提醒附上已经拿到的线索：官方清单的文件路径、`present` 交付的文件、补漏命中的路径、有变化的环境路径，以及本轮调用过的工具及次数。文案明确说这些只是变化记录，不证明是本会话或某个工具改的；环境文件由当前实例的多个会话共享。模型被要求不要再调用其他工具查证，直接根据已有上下文判断：该记才加载 `annals` 技能并调用一次 `annals_write`，不该记就用一句话说明「不记：原因是…」。每类线索最多列 12 条（工具最多 12 种）。

官方清单由宿主 `dsh-workspace-changes` 服务给出：git 工作区里，仓库内任何来源的改动（含 shell）都在清单里；仓库外只有文件工具（`write` / `edit` / `apply_patch` 等）的改动才看得到。设置页打开「高级补漏」（`supplement`，默认关闭）后，额外观察两类文件事实：

| 高级补漏额外提醒 | 说明 |
|---|---|
| 这一轮命令里点名的绝对路径真的变了（官方清单没报） | 轮首对命令里的绝对路径拍基准、轮尾 stat 比对；只有改/建/删才补一条文件提醒。不再判断命令像不像写盘，不按 `pwsh` / `bash` 固定工具名；`ops_bash`、PTC 内嵌 shell 调用也走同一入口。看不到脚本内部没写进命令串的文件操作 |
| 这一轮当前 DSH 实例的环境文件真的变了，但没写日志 | 比较轮首/轮尾快照：当前 profile 的 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`compatibility.json`，DSH home 的 `cordis.patch.yml`，以及 profile 清单里 `link:` / `file:` 指向目录的本地插件源码。`envReminder` 关掉时不发 |

官方 `workspaceChanges` 服务不可用时，基础文件提醒停用并只在日志里告警一次，不再拿 annals 自己拍的工作区快照顶替；`present` 和高级补漏仍照常工作。官方摘要是异步写入时，插件会等 `workspace/changes` 事件到达后补判当前轮。

默认只提醒，不代劳。该不该记、记什么，模型判断，插件不替它决定。想让插件把「写文件」也包了，可以开 `annals_write`（见「能力一览」）：它负责排版、算档位、跑生成器校验、失败回滚并提交（日志目录是独立仓时提交仓内全部待提交改动，含生成器自动修复的历史文件与索引；日志目录在主仓里时只提交当天文件）。`commit:false` 可关。仍然不判断该不该记。

### 工作区的三种状态

状态记在 `<工作区>\日志\log-system.json`：

| 状态 | 怎么进入 | 之后的行为 |
|---|---|---|
| 未决定（无状态文件） | 默认 | 新会话时注入提示，让模型问你一次；不催写日志 |
| 已启用（`state: "enabled"`） | 你同意，或已有按月/旧扁平生成器（或版本戳） | 正常提醒 |
| 已拒绝（`state: "declined"`） | 你拒绝 | 完全静默 |

兼容老工作区：没有状态文件、但已经有 `日志\_生成器\build-index.mjs`（或旧扁平生成器/版本戳）的，直接当作已启用，不重复询问。

## 你可以说什么

大部分时候你什么都不用说，它会自己问、自己提醒。下面这些说出来有明确效果：

| 你说 | 会发生什么 |
|---|---|
| 「好」/「启用吧」（在它问的时候） | 初始化整个日志系统 |
| 「不用了」 | 写拒绝记录，之后不再问、不再提醒 |
| 「记一下」/「先记一下」 | 让模型现在就把当前进展写进日志 |
| 「简单记」/「详细记」 | 决定这条写多细（A 档 / C 档）；不说默认 B 档 |
| 「这个不用记」/「别碰日志」 | 不再由插件自动静音；仍照规则评估，由模型按技能决定不写并说明 |
| 点会话标题栏的日志小图标 | 暂停或恢复**这个会话**写日志；不影响其他会话 |
| 「以前那个 X 是怎么弄的？」 | 触发 `annals_query`，按内容捞历史 |
| 「这个文件以前哪些条目碰过？」 | 触发 `annals_links`，按关系反查 |

记不记由模型判断。普通轮次由变化事实宽触发提醒，模型先凭本轮已有上下文判断；该写时才加载 `annals` 技能，按里面那份正反清单来定，拿不准会问你一句，日常小事不问也不写。提醒不要求它为了「弄清楚要不要记」再调工具调查。

## 能力一览

| 能力 | 是什么 | 什么时候用得上 |
|---|---|---|
| `annals` 技能 | 写日志的完整规矩（该不该写、写多细、怎么排版、写完做什么） | 模型要写日志时自动加载 |
| 常驻规矩 | 一段精简版日志规矩，每轮都在系统提示里 | 防止「模型没加载技能就忘了要记」 |
| 小鲸鱼人设 | 标准版/精简版/自定义三种语气提示，默认关闭，设置页可开 | 想让每轮对话多一点趣味时 |
| 轮次提醒 | 轮次收尾时看 DSH 官方变更清单有没有本轮改动、或有没有 `present` 交付，却没写日志；提醒带文件路径和本轮工具调用次数 | 提醒本身不占你注意力，只在它漏记时出现 |
| 环境变更提醒 | 开启 `supplement` 后，按当前实例环境文件快照判断 profile 配置/插件清单或本地插件源码是否真的变了却没写日志；提醒带有变化的路径 | 这类文件常在官方变更清单之外，开高级补漏才观察 |
| `annals_init` | 一次初始化整个日志系统 | 首次启用；或反悔后重新启用 |
| `annals_query` | 按内容找：忘了一件事在哪，用关键词捞 | 动手做一件「感觉做过」的事之前 |
| `annals_links` | 按关系找：知道是哪一条，看它引了谁、谁引了它 | 改文件前想知道以前哪些条目碰过它 |
| `annals_ignore` | 把一个目录加进工作区忽略清单（只过滤官方文件变化，不是免提醒开关） | 某个目录的官方文件变化总在提醒里出现时 |
| 会话级开关 | 会话标题栏的小图标，按 session 暂停写日志与提醒；持久化在工作区 | 某个会话临时不想记日志，又不想改全局设置时 |
| `annals_write` | 按固定骨架写一条日志：自动取时间、算编号与档位、转 CRLF、跑生成器校验、失败回滚 | 模型判断「该记」之后，想少出错地落盘时 |
| 日志视图 | 会话里的 annals 页：日志 / 检索 / 概览三页签；日志和检索可切「本会话 / 全部」 | 翻日志、找全文、看全库统计 |
| 界面新建 / 编辑 / 删除 | 在日志视图里追加、修改（标题 / 正文 / 子项 / 项目键）或删除 v3 条目；删除后自动补号并修复机器引用 | 改错字、补一条、删掉作废条目 |

`annals_query` 和 `annals_links` 分工不同。前者是「记得做过、忘了在哪」，后者是「知道是哪条、想看它牵到谁」。

## 日志视图：日志、检索、概览

在会话里打开 annals 视图，顶端是 **日志｜检索｜概览** 三个页签。日志和检索共用右侧的 **本会话｜全部** 范围切换（默认「全部」）；「本会话」包含当前会话及其子代理写下的条目。概览始终统计全库。

- **日志**：按时间看条目。v3 条目旁有「编辑 / 删除 / 引用整条」，上方「＋ 写日志」可在所选日期末尾新建一条（也能选过去日期；没有日志文件的日期可新建）。新建走和 `annals_write` 同一套骨架、生成器和提交逻辑。
- **检索**：支持用双引号写完整短语（`"重启插件"`）、`-词` 排除、大写 `OR` 表示任一，其余空格分词按 AND；排序可选相关度 / 时间 / 长度，结果还可按档位、项目筛选。点结果看完整正文。
- **概览**：全库条数与字数、最近 7 天、每日趋势、长度分布（正文 / 含 Markdown 两口径），以及「否定面 / 实测 / 判据 / 根因 / 更正」等标记统计。

界面上新建 / 编辑只改**标题、正文、子项、项目键**；写入时刻、档位、id、ref / supersedes 由系统生成和修复。新建只追加在当天末尾，不往旧条目中间插。删除后当天后续条目自动补号，id、ref、supersedes 由生成器连坐修复；正文里手写的「第 N 条」不会改动。每次写入后都跑生成器校验，失败回滚；成功后按日志仓规则提交，历史仍可从日志仓的 git 里追回。

### 项目键回填（一次性流程）

给历史日志补 `[project=键]` 是一次性、低频的活，不值得每会话常驻一个工具。流程：

1. 让 AI 读工作区 `日志\_日志索引.md`（已含 日期#N + 标题 + 项目标记 `[@键]`），把归属定成 `mapping.json`：`[{ "key": "dsh/annals", "targets": ["2026-12-09#11", ...] }]`
2. 预览（不落盘）：`node <插件目录>/scripts/apply-project-keys.mjs mapping.json --dry-run`
3. 落库：`... mapping.json --commit`（跑 `日志/_生成器/build-index.mjs` 校验，失败自动回滚；日志目录是 git 仓库才提交，返回 commit 与回滚命令）
4. 回滚：`git -C 日志 revert <hash>`

脚本复用 `lib/project-keys.js` 的纯函数。`--cwd` 指定工作区（默认当前目录），`--message` 自定义提交信息。（原来的 `annals_keys_apply` 工具已删除，回填只走这个脚本。）

### 忽略某个目录

有些目录是别的插件在自动写（比如 `.dsh-meow` 记忆库），不是这一轮的活。把目录加进工作区的忽略清单后，**只有 DSH 官方本轮文件变更清单完整、且所有变化都落在忽略目录里时**，才不因这些变化催写日志。

注意它不是沙箱，也不是「永远不再提醒」的开关：

- 官方清单被截断、混入其它目录的改动时，仍会提醒；
- 开启 `supplement` 后，shell 命令点名的绝对路径变化、当前实例环境文件变化仍可能提醒；
- 不阻止任何插件继续写该目录；`日志\` 目录本身不能忽略。

直接跟 AI 说「忽略 .dsh-meow」就行，它会调用 `annals_ignore` 写进 `日志\annals.json`。也可以手动调：

- `annals_ignore({ action: "scan" })`：列一级目录，看哪个像插件自动写的
- `annals_ignore({ action: "add", dirs: [".dsh-meow"] })`：加入清单（目录里有源码/文档会先警告并说明作用范围，但允许保存）
- `annals_ignore({ action: "list" })` / `{ action: "remove", dirs: [...] }`

清单每个工作区一份，存在 `日志\annals.json`，不随插件升级丢失。忽略只作用于官方文件变化清单，无论哪种情况都不阻止任何插件继续写那个目录。

### 暂停某个会话的日志

会话标题栏右侧有一个小本子图标，点一下暂停当前会话写日志，再点恢复。开关是按 session 记的，和忽略清单合并在工作区 `日志\annals.json` 的 `muted` 字段里，重开 DSH 或换会话都保持；别的会话不受影响，`annals_query` / `annals_links` / `annals_init` 和检索记录也不关门。

暂停后，这个会话的普通/环境提醒都不发；模型如果仍调用 `annals_write`，会收到明确拒绝且不落盘。为了让 prompt 缓存不抖动，工具表和系统提示不随开关改动；按钮在插件总开关/`writeTool` 关闭或拿不到工作区时隐藏。卸载插件会清掉监听和按钮，但这条持久化记录留着，重新装回后沿用；要清空暂停记录，删掉 `日志\annals.json` 里的 `muted` 字段（忽略清单会保留，但请避免同时删掉整个文件）。

以上都不会自动跑。插件不会每轮替你检索再塞进上下文，那会把 prompt 缓存命中率打到 0，意图分类判错还等于静默不检索。被动入口只有两处：常驻系统提示里的一句规矩，和 `annals` 技能的触发词。调不调用，模型自己决定。

## 配置

插件带一个 GUI 设置页：**设置面板 → annals设置**，页内分两个 tab：**日志设置**、**人设**。

两个 tab 都读写 Host 的 `annals` 设置命名空间。保存后写进 profile 的 `cordis.patch.yml` config 段，热重载条目，下一次请求生效，不用重启。

> 插件页卡片（「插件」→ dsh-annals）不渲染配置表单。这是 DSH 的既有行为：插件页只显示包信息与运行状态，配置表单由功能包自己注册设置页。

### 十六个字段，六个在 GUI 里

| 字段 | 默认 | 含义 | GUI |
|---|---|---|---|
| `enabled` | `true` | 总开关 | ✅ |
| `supplement` | `false` | 高级补漏：默认关闭，只认 DSH 官方变更清单和 `present` 交付；开启后额外观察命令点名的绝对路径是否真变（补官方看不到的仓库外/被忽略文件），并比较当前实例环境文件快照（profile 配置/插件清单、本地插件源码） | ✅ |
| `probe` | `false` | 检索记录：把每次 AI 调用插件检索工具记到 `日志\annals-probe.jsonl`，默认关闭 | ✅ |
| `persona` | `false` | 小鲸鱼人设总开关；关闭时任何预设都不注入（默认关闭） | ✅ |
| `personaPreset` | `standard` | 人设预设：`standard` / `simple` / `custom:<id>`；`persona: true` 时生效 | ✅ |
| `personaCustoms` | `[]` | 自定义人设数组，每项 `{ id, name, text }`；`text` 最多 2000 字符，列表可放多张 | ✅ |
| `skill` | `true` | 注册 `annals` 技能 | ❌ 只能改 YAML |
| `section` | `true` | 注入常驻日志规矩 | ❌ 只能改 YAML |
| `reminder` | `true` | 轮次收尾提醒（官方变更清单有改动或 `present` 交付但没写今天日志） | ❌ 只能改 YAML |
| `envReminder` | `true` | 环境变更提醒（需同时开启 `supplement`；当前实例环境文件快照真的变了却没写日志） | ❌ 只能改 YAML |
| `initTool` | `true` | 注册 `annals_init` 工具 | ❌ 只能改 YAML |
| `skipSubagents` | `true` | 子代理会话不提醒 | ❌ 只能改 YAML |
| `disabledPresets` | `[]` | 在这些 preset 的会话里不启用本插件（不提醒/不注入/不探针）；按 preset id 前缀匹配，含 `*` 时按 glob，具体预设名在 `cordis.patch.yml` 里配 | ❌ 只能改 YAML |
| `queryTool` | `true` | 注册 `annals_query` 工具 | ❌ 只能改 YAML |
| `linksTool` | `true` | 注册 `annals_links` 工具 | ❌ 只能改 YAML |
| `writeTool` | `true` | 注册 `annals_write` 工具（写一条、算档位、跑生成器校验、失败回滚并提交；独立日志仓提交仓内全部改动，主仓只提交当天文件；`commit:false` 可关） | ❌ 只能改 YAML |

### 人设页

人设页把标准版、精简版和任意多张自定义人设做成卡片。卡片显示名称、1–2 行描述和约 token。每张卡都有「复制」按钮，点了会基于该卡原文新建一张自定义卡，方便改出自己的版本；标准版/精简版另有「查看」按钮，只读打开完整正文。自定义卡额外显示前 3 行预览，并提供「编辑」「删除」；列表末尾的虚线「+ 自定义」卡用来从零新建。

`persona` 是唯一总开关，关掉后不论选哪个预设都不注入。`personaPreset` 只决定 `persona: true` 时用哪份文本（自定义项写成 `custom:<id>`，在 `personaCustoms` 里查）。标准版/精简版是插件自带的静态资源；自定义文本存在 profile 的 `annals` 设置里，纯文本、保留换行、不渲染 Markdown，最多 2000 字符，超过 1000 字符会显示 token 成本提示。卡片选择、复制、编辑、删除都只改本地草稿，点「保存」才写入 profile，点「放弃改动」回滚。

没有 GUI（headless / 非 web profile）时，直接在 `cordis.patch.yml` 里 override `annals` 的 config：

```yaml
- id: annals
  config:
    queryTool: false
```

改 YAML 后需要重启 DSH。

> **实现细节（改代码才会撞上）**：十六个字段在 schema 里都带 `.volatile()`。`dsh-settings` 的表单投影只收 volatile 字段，普通字段不会出现在 `settings.describe()` 里。代价是 Loader 校验后的配置值不再是 boolean/string，而是 cosmokit 的运行时引用对象；插件内部统一用 `readFlag(config, '字段')`、`readString(config, '字段')` 或 `readArray(config, '字段')` 解包，不能直接读 `config.字段`。

## 从 0.8.1 升级到 0.9.0（一键）

装过 0.8.1、升级到 0.9.0 后，老日志是「扁平布局 + v2 三行条目」，可用一个脚本一次迁到「按月布局 + v3 条目」。两段都可选（runtime 双读），一键只跑一次最省心：

```powershell
node scripts/upgrade-0.9.mjs --cwd <工作区>            # dry-run，先看两段计划
node scripts/upgrade-0.9.mjs --cwd <工作区> --apply    # 执行：布局 + 条目一起迁
```

顺序固定：先布局 v1→v2（事务、补 `[id=]`、改锚点、托管生成器），再条目 v2→v3（去「正文：」、标题独立行）。两段各自幂等，跑到一半失败可修好后重跑。也可分开跑：`pnpm migrate:layout`（仅布局）/ `pnpm migrate:v3`（仅条目）。条目段默认不备份（撤销走日志仓 git；非 git 目录加 `--backup` 生成 `<文件>.bak-v2`）。

## 卸载

```powershell
dsh plugin --profile web remove dsh-annals
```

卸载不删数据。`日志\` 里的所有 annals 文件都留着，重装后原样接上。

## 迁移旧日志到 v3（可选）

v3 条目（条目行带 `[fmt=v3]`、标题独立成行、正文自由 Markdown）是 2026-12 起的新格式。runtime **双读** v2/v3，所以旧的两行式（`正文：`）日志照常读、照常进索引，**不迁移也不会坏**。

若想让整个工作区彻底收敛到 v3（以后加字段只碰 v3 一条路径），跑一次性迁移器：

```powershell
node scripts/migrate-v2-to-v3.mjs --cwd <工作区> --dry-run   # 先看要迁多少
node scripts/migrate-v2-to-v3.mjs --cwd <工作区>             # 真跑，默认不备份（--backup 才留 .bak-v2）
```

- 零依赖、正则内冻（不 import 运行时 parser，结果可复现）；幂等，可重复跑。
- 默认不备份；git 仓撤销用 `git -C 日志 checkout .`，非 git 目录加 `--backup` 生成 `.bak-v2`。
- 只改日志文本、不动 `.git`；迁移后跑一次 `node 日志\_生成器\build-index.mjs` 确认索引重建正常。

## 测试

```powershell
pnpm test    # 一条命令跑完全部用例
```

全部离线运行，不需要 DSH 宿主。各套分别测什么、覆盖到哪、跳过了什么，见 [ARCHITECTURE.md](ARCHITECTURE.md#测试策略)。

仓库用 pnpm（`pnpm-lock.yaml` 在库），刚 clone 下来没有 `node_modules`。`pnpm test` 会先自动装依赖再跑（pnpm 11 默认行为），一行命令即可；`npm test` 不会自动装，得先 `npm install`。CI 也用 `pnpm install --frozen-lockfile`。

完整清单在 `package.json` 的 `scripts.test`（显式列出各测试文件；不要用无参数的 `node --test`，它会把 `e2e-sandbox.mjs` 等非测试脚本也执行）。常用入口：

```powershell
node --test test/offline.mjs            # 插件本体
node --test test/build-index.test.mjs   # 索引生成器
node --test test/links.test.mjs         # 双向链接
node --test test/version.test.mjs       # 版本号与打包清单一致性
node --test test/e2e-sandbox.test.mjs   # 真实磁盘端到端
node --test test/docs.test.mjs          # 文档一致性（计数/锚点/口径）
```

## 已知边界

下面这些是你真会撞上的。纯内部实现（为什么这么判、踩过什么坑）在 [LIMITATIONS.md](LIMITATIONS.md)。

- **默认不自动写日志，也不自动跑生成器**。只提醒；该不该记、记什么、什么时候跑生成器，由模型判断。开了 `annals_write` 并由模型调用，它负责写一条、跑生成器校验并提交（独立日志仓库提交仓内全部待提交改动，主仓只提交当天文件；`commit:false` 可关），但仍然不判断该不该记。
- **界面改删只支持 v3 条目**。v2 存量条目可以看、检索、引用，但格式是标题与正文同行的旧写法，界面不提供改删；想改先跑条目迁移或手动改。
- **「本会话」筛选只认 `[session=]` 字段**。升级前写入的旧条目没有会话归属，只在「全部」里出现，不会被猜成某个会话。
- **默认只认 DSH 官方变更清单和 `present` 交付，不再自己拍工作区快照**。官方清单在 git 仓库内覆盖较全（含 shell 写的）；仓库外只覆盖文件工具，纯 shell/脚本写文件默认不提醒。要补这一类，设置里开「高级补漏」（`supplement`，默认关）：命令里点名的绝对路径靠轮尾 stat 才作数，不再用命令关键词猜；另比较当前实例环境文件快照。两者都是补漏而非完整监控，受 LIMITATIONS 的盲点限制。宿主没有官方 `workspaceChanges` 服务时基础文件提醒停用（告警一次），不会悄悄退回旧机制。
- **环境观察只看当前运行实例**。只认 `DSH_HOME` 与当前 profile 的官方配置/清单，以及 profile `package.json` 里 `link:` / `file:` 指向目录的本地插件源码；不扫会话、日志、缓存、`storages`、凭据、其他 profile/home，也不保证手改 profile `node_modules` 内部文件或放在别处的任意插件仓库。目录布局随 DSH 版本；没有 profile 的启动方式只观察 home 配置。`envReminder` 默认 true，但仍需同时开启 `supplement`。
- **不扫历史**。不读已完成会话，不生成摘要。
- **启用状态是工作区级的，暂停开关是按会话的**。启用状态在 `日志\log-system.json` 由同一工作区多个会话共享；忽略清单和会话暂停记录合并在 `日志\annals.json`（`ignoreDirs` + `muted`），暂停只作用于对应 session。损坏时按未暂停 fail-open，但拒绝覆盖损坏文件。
- **工作区自带同名技能会盖过插件版**。DSH 的技能优先级是「工作区 `.dsh\skills`（rank 100）高于插件运行时注册（rank 250）」。想让插件版成为唯一来源，就别在工作区放 `.dsh\skills\annals\SKILL.md`。
- **提醒不进 GUI 对话流**。它走 `agent.steer()`，不会变成对话气泡。想确认提醒发生过，看会话记录里 `source.kind === "annals"` 的消息，或从下一轮行为反推。
- **日志目录名固定为 `日志`（v0.9 起正文按月放 `日志\YYYY-MM\YYYY-MM-DD.md`，系统件在 `日志\_生成器\`）**。插件按 `日志\_生成器\build-index.mjs`、`日志\YYYY-MM\YYYY-MM-DD.md`（及版本戳 `日志\.annals-version.json`）定位，改成 `logs` 会被判「未启用」，得重新初始化。
- **拒绝只停主动询问，不锁死**。拒绝后插件完全静默；反悔时 `annals_init(enabled=true)` 照常初始化。
- **`annals_links` 会截断带空格的 Windows 路径**。`` `D:\Program Files\DSH\DSH.exe` `` 被解析成 `Files\DSH\DSH.exe`。反引号里的路径没有引号可配对，按空格取「最后一个带扩展名的片段」时会把前面的目录丢掉。要精确引用，别让路径带空格。
- **`annals_links` 不校验引用是否还有效**。日志是历史快照，当时确实存在就够了。代价是文件改名或删除后，反查仍会列出那些引用，读的时候自己留意。
- **裸名不猜，上限 8 条**。入链查一个全库重名的文件（如 `说明.md`），只在没有正经命中时逐条列「指向不明」的疑似条目，最多 8 条；有正经命中只报总数。

## 延伸阅读

- [ARCHITECTURE.md](ARCHITECTURE.md)：宿主契约、状态机、官方变更清单与高级补漏提醒引擎、检索算法、双向链接的取舍。
- [LIMITATIONS.md](LIMITATIONS.md)：每一处「为什么不那么做」，18 条内部实现的推演与实测记录。

## 许可证

[MIT](LICENSE)
