# 架构与实现

这份文档回答「它为什么这么工作」。想知道**怎么用**看 [README.md](README.md)；想知道**为什么没采用另一种做法**看 [LIMITATIONS.md](LIMITATIONS.md)。

## 目录结构

```
dsh-annals/
├── lib/
│   ├── index.js        · 薄入口 + barrel：inject/name/Config，re-export core/*
│   ├── core/           · 叶子：paths/resources/prompts/messages/ids/presets；机制与编排：impl（状态/写日志/工作区配置/忽略清单）、authoring（界面改删日志）、memo（备忘录文件读写与单文件提交）、detection（文件工具/日志路径识别）、env-surface（当前实例环境文件快照）、telemetry（匿名使用统计）、apply（薄编排）
│   ├── tools/          · 六个工具各一文件：init/query/read/write/ignore/skip
│   ├── events/         · 每个事件监听一文件：agent-created/preset-tools/session-events/tool-observer/reminder/dispose
│   ├── query.js        · 检索算法，纯函数、不碰 ctx、可单测
│   └── web/            · api.js（/annals/api 路由）、stats.js（概览统计）
├── scripts/            · 一次性/维护 CLI（不参与 runtime）
│   ├── upgrade-0.9.mjs        · 0.8.1→0.9.0 一键：先布局迁移再条目迁移，默认 dry-run
│   ├── migrate-layout.js      · 布局 v1→v2 迁移引擎（原在 lib/ 下，2026-12 移出）
│   ├── migrate-v2-to-v3.mjs   · 条目 v2→v3 迁移（零依赖、默认不备份、幂等）
│   ├── annals-migrate.mjs     · 布局迁移的 CLI 包装
│   └── apply-project-keys.mjs · 项目键一次性回填
├── client/
│   └── client.js       · 设置面板的「annals设置」页（日志设置/人设两个 tab）+ 会话里的 annals 日志视图（日志/检索/概览，开启后多一个备忘录）
├── assets/
│   ├── annals.md       · annals 技能的正文，运行时注册进技能系统
│   ├── persona.md      小鲸鱼人设（标准版），`persona: true` 时作为独立 section 注入
│   ├── persona-simple.md  小鲸鱼人设（精简版），同上
│   ├── build-index.mjs  索引生成器，初始化时**复制**进用户工作区
│   ├── log-parse.mjs    生成器的解析模块，同样复制进工作区
│   └── gitattributes    复制成 日志\.gitattributes
├── telemetry-worker/   · 匿名使用统计接收端（Cloudflare Worker + D1，不随 npm 包发布）
├── test/
│   ├── offline.mjs      · 离线用例套件（数量以 pnpm test 为准）
│   ├── build-index.test.mjs  · 生成器端到端用例
│   ├── version.test.mjs      · 版本号与打包清单一致性用例
│   ├── e2e-sandbox.mjs       · 真实磁盘端到端脚本（自己 console.log、自己设退出码）
│   └── e2e-sandbox.test.mjs  · 上者的 node:test 包装器（断言退出码 + 清理临时目录）
├── cordis.patch.yml    让插件进入 DSH 配置树的 patch
└── package.json
```

`lib/index.js` 原先是一个大单文件（技能注册、常驻规矩、小鲸鱼人设、六个工具、引导注入、提醒引擎全挤在里面）。现在按职能拆开：`lib/index.js` 只留 `inject`/`name`/`Config` 等宿主契约并 `export *` 再导出，外部 import 的路径与符号名保持不变；实现沉到 `core/`（叶子：paths/resources/prompts/messages；机制：impl/detection；编排：apply）、`tools/`（每个工具一个文件）、`events/`（每个事件监听一个文件）。收益是「加/删一个工具或事件只碰一个文件」；代价是 import 变多，所以各文件头部导入不追求精简。历史上曾有意保持单文件（拆了要在 import 间跳来跳去），2026-12 重构改判：职责已多到单文件的维护成本反过来超过跳转成本。

> 注：2026-12 重构后，本文一律用**模块 + 符号名**定位，不再标行号（行号随改动必腐）。`docs.test` 会拦住再写出「文件路径:行号」这类引用。

**core/ 各文件职责速查**
- `paths.js` 路径 / 常量 / 版本戳（`isV2Workspace`、`logFileRel`、`generatorRelF` 等）
- `resources.js` 包内资源读取；`messages.js` 消息构造；`prompts.js` 注入文本与工具描述
- `impl.js` 工作区状态、写日志、目录扫描、工作区配置与忽略清单（`classifyWorkspace` / `initWorkspace` / `bootstrapWorkspace` / `writeLogEntry` 等）
- `memo.js` 备忘录（`日志\备忘录.md`）：`parseMemoText` / `serializeMemoText` 纯函数读写同一格式，坏时间/重复时间/空条目/标题前杂物都抛 `备忘录文件格式错误` 整份拒绝；`createMemo` / `updateMemo` / `deleteMemo` 走 `ctx.fs`（写文件带 `replaceIfVersion`，遇到 `FS_STALE_VERSION` 提示刷新），`commitMemoFile` 只 `git add -- 备忘录.md` + `git commit -F - -- 备忘录.md`（独立日志仓工作目录为 `日志/`，主仓模式为工作区根、路径 `日志/备忘录.md`），提交失败不回滚已落盘内容；不跑索引生成器
- `detection.js` 文件工具与日志路径识别；`session-mutes.js` 会话级暂停状态；`env-surface.js` 当前实例环境文件观察范围、快照与比较；`telemetry.js` 匿名使用统计（安装 ID、事件队列、退避与状态文件）；`authoring.js` 界面改删的当天文本重建与生成器校验；`presets.js` 默认停用名单与 preset id 前缀/glob 匹配；`apply.js` 薄编排（skill / section / persona / Web API + 共享 deps）
- `ids.js` 稳定条目 id 分配器（`allocateId`：64 位 CSPRNG → 16 位小写 hex）与 schema 版本（`SCHEMA_VERSION`）；`seq.js` 是条号水位 `.annals-seq.json` 的纯数据工具（只增不减，不是墓碑）

`tools/` 每个工具一个文件（init / query / read / write / ignore / skip，各导出一个 `register*`）；`events/` 每个监听一个文件（agent-created / preset-tools / session-events / tool-observer / reminder / dispose）。

---

## 宿主契约

`lib/index.js` 的 `inject` 声明依赖：

```js
export const inject = ['skills', 'systemPrompt', 'tools', 'fs', 'shell', 'workingDirectory'];
```

`agentPresets` 是可选服务，不写进 `inject`：`apply()` 用 `ctx.get?.('agentPresets') ?? ctx.agentPresets` 探测；服务缺席时插件照常加载，只是 `disabledPresets` 不生效。默认停用官方 `chat` / `minimal`，因为它们的 complete persona 取代了系统提示且不装配 annals 的引导语义；`standard` / `cordis` / `ptc` 默认启用。

| 服务 / 钩子 | 用途 | 关键约束 |
|---|---|---|
| `ctx.skills.register()` | 注册 `annals` 技能 | **必须带 `source`**，否则加载时抛 `loaded skill "annals" source must be a string` |
| `ctx.systemPrompt.section()` | 常驻规矩 `annals`（order 150，文本由 `buildSectionText({ writeTool, skipTool, reminder })` 生成）；`persona: true` 时另注入 `annals-persona`（order 100）；`agent/created` 注入 `annals-projects`（order 160）；各工具模块在工具可见且 `section` 开启时注册 `tool:annals_query/read/write/ignore/skip`（order 2600–2640） | 不依赖技能加载；每轮都在系统提示里；工具关闭时对应 `tool:annals_*` 段不注册；`reminder: false` 时不提 `annals_skip` 与收尾兜底，改为直接不写并说明理由 |
| `ctx.tools.register()` | 注册 `annals_init` / `annals_query` / `annals_read` / `annals_ignore` / `annals_write` / `annals_skip`；项目键一次性回填改走 `scripts/apply-project-keys.mjs`（不再是工具） | 工具描述只写「做什么 + 返回什么 + 硬限制」；何时用、和别的工具的分工放 `tool:annals_*` 系统提示段 |
| `agent.ctx.tools.restrict({ deny })` | 在停用预设（默认聊天/极简或 profile 自定义名单）的单个 Agent 作用域隐藏六个 annals 工具（含 PTC 程序绑定） | 必须从 `agent.ctx` 调用；掩码跟随 `agent-preset/selected` 解除/重装，并在 `turn/start` 补同步；宿主没有该接口时告警一次，无法隐藏工具 |
| `ctx.fs.*` | 读写文件、判存在 | 直调时**必须传沙箱策略**，否则退回 `workspace-write` + 进程 cwd |
| `ctx.shell.resolve()/execute()` | 跑 `git init` | 同样必须传会话策略 |
| `ctx.workingDirectory.get(session)` | 拿工作区根 | 拿不到时抛错，所有调用点都包了 try |

宿主事件：

| 事件 | 什么时候 | 用来做什么 |
|---|---|---|
| `agent/created` | 新会话建立 | 判定工作区状态，`undecided` 时注入一次询问引导；停用预设不注入项目键段，并安装该 Agent 的工具掩码 |
| `agent-preset/selected` | 会话切换 preset（重新装配 Agent） | 停用时安装工具掩码，切回启用预设时解除；同一预设重复事件不叠加 |
| `session/event` → `turn/start` | 每轮开始 | 拍轮首所有日期日志的 mtime 快照表；`envReminder` 时另拍当前实例环境文件快照；重置逐轮状态；停用预设补装工具掩码（覆盖热重载/恢复会话错过 `agent/created` 的情况） |
| `session/event` → `deliverables/presented` | `present` 成功交付后 | 记本轮有交付与去重后的文件路径（含 PTC 嵌套）；基础触发依据和提醒线索 |
| `session/event` → `tool/call` | 工具**执行前** | 文件工具（write/edit 等）按路径形状记 `wroteLog`；不再观察 shell |
| `session/event` → `workspace/changes` | 官方摘要追加到会话时 | 若本轮 turn-stopping 先跑且 pending 匹配，`queueMicrotask` 后重判提醒 |
| `session/event` → `turn/end` | 轮次结束 | 清掉未触发的 pending 补偿锚点 |
| `tools/pre-execute` | 工具调用准备阶段（waterfall） | `tool-observer` 在 `enabled && reminder` 时记本轮本机工具名次数与 callId，给提醒文案提供线索；`nudge` 开启时这些工具名也用来判断有没有动手类工具调用。必须 `return next()` |
| `agent/turn-stopping` | 轮次即将收尾 | 先查会话静音与 `state.skipped`（`annals_skip`），命中直接返回；否则依次判文件事实（官方摘要 + present）→ 环境事实（`envReminder`）→ 自查（`nudge`），是则 `agent.steer()` 插一条消息，每轮至多一次 |
| `session/disposed` | 会话销毁 | 清掉该会话的逐会话状态 |

### 注入给模型的文案分层

| 层 | 内容 | 何时进上下文 |
|---|---|---|
| 工具 description + 参数 schema | 只写「做什么 + 返回什么 + 硬限制」；参数格式、默认值、上限放参数描述 | 每轮（工具可见时） |
| `tool:annals_*` 系统提示段 | 单工具使用策略：何时用、和别的工具的分工、用户说法（如忽略目录） | 每轮（工具可见且 `section: true`） |
| 全局 `annals` 段（order 150） | 总判据、四类事件、每轮收尾判断；该写调 `annals_write`、不该写调 `annals_skip`（`reminder: false` 时改为直接不写并说明理由，不提 `annals_skip`/兜底） | 每轮（`section: true`） |
| `annals` 技能 | 决定要写后的写法与判据：引用/取代、标题、正文、档位、校验与提交 | 模型调用 `skill` 加载时 |

### 为什么 `agent.steer()` 能当场生效

官方契约：turns 即将关闭时 `steer` 必定再跑一步。所以模型收到提醒后还有机会当场补写，不用等下一轮。

代价是提醒**不出现在 GUI 对话流里** —— 它是注入给模型的 user 侧消息，不是对话气泡。想确认它发生过，看会话记录里 `source.kind === "annals"` 的消息。

---

## 状态机：三态

状态存在 `<工作区>\日志\log-system.json`，判定逻辑在 `lib/core/impl.js` 的 `classifyWorkspace`：

```js
const state = await readStateFile(ctx, cwd);
if (state?.state === 'declined') return 'declined';
const hasGen = (await pathExists(ctx, cwd, `${LOG_DIR}/${GENERATOR_DIR}/${INDEX_SCRIPT}`))
  || (await pathExists(ctx, cwd, `${LOG_DIR}/${INDEX_SCRIPT}`))
  || (await pathExists(ctx, cwd, `${LOG_DIR}/${VERSION_FILE}`));
return hasGen ? 'enabled' : 'undecided';
```

| 返回值 | 条件 | 行为 |
|---|---|---|
| `'declined'` | 状态文件说拒绝 | 完全静默：不询问、不提醒 |
| `'enabled'` | 状态文件允许，且按月生成器、旧扁平生成器或版本戳至少有一个在 | 正常提醒 |
| `'enabled'` | **没有**状态文件，但按月生成器、旧扁平生成器或版本戳至少有一个在（兼容老工作区） | 正常提醒，不重复询问 |
| `'undecided'` | 其它 | `agent/created` 时注入询问引导 |

**注意 `'enabled'` 的那道 `&&`**：状态文件说启用但生成器被删了，会退回 `'undecided'` 重新询问 —— 否则插件会一直催一个永远跑不起来的生成器。

### 逐会话状态

`apply()` 里有一个 `states = new Map()`，键是 **Session 对象本身**（同一会话内对象稳定）。`session/disposed` 时清掉，防内存泄漏。

单会话状态里最要紧的几个：

| 字段 | 含义 | 为什么存在 |
|---|---|---|
| `logDate` | 轮首那天的日期 | 和 `logStamps` 一起圈出本轮经过的日期区间（轮首日到轮尾当天） |
| `logStamps` | 轮首时所有日期日志 `日期 → {mtimeMs, size}` | 判「这轮写没写日志」的客观依据；跨零点后写次日日志也能认出来 |
| `presented` | 本轮是否收到成功的 `present` 交付 | 基础触发依据；空文件列表或别的轮次不算 |
| `presentedFiles` | 本轮 `present` 事件里的文件路径（去重） | 提醒线索；实时事件与轮尾快照兜底共用 |
| `toolCounts` / `toolCallIds` | 本轮经过本机 `tools/pre-execute` 的工具名计数 / 已计数的 callId | 作提醒线索；nudge 开启时键名还用于判断本轮有没有动手类工具调用（白名单精确匹配）。含 PTC 嵌套，轮切清零 |
| `skipped` / `skipReason` | 本轮是否已调 `annals_skip` 判断不写 / 它给的理由 | `evaluateReminder` 据此抑制本轮全部提醒；`resetTurn` 每轮清零，不持久化 |
| `envSnapshot` / `envChanged` / `envChangedPaths` | 轮首当前实例环境文件快照 / 轮尾比对布尔缓存 / 同一次比对的变化路径 | 仅 `envReminder`；路径列表用作提醒线索，范围见 LIMITATIONS |
| `pendingTurn` / `pendingAgent` | 本轮 turn-stopping 时官方摘要尚未就绪 | 等 `workspace/changes` 到达后 microtask 重判；`turn/end`、下一轮或事件到达后清掉 |
| `reminded` / `envReminded` | 已发过提醒（文件/环境/自查）的轮次号 | 每轮最多一次；顺序文件 → 环境 → 自查，先到先发不留叠加 |

`turn/start` 时如果发现 `state.workspace === undefined`（会话恢复、插件热重载后继续旧会话），会补判一次状态 —— 但**只判状态、不注入引导**，引导只在 `agent/created` 时问一次。

### 会话级暂停写日志

忽略清单和会话暂停表合并在 `<工作区>\日志\annals.json`（version 2）：`{ "version": 2, "ignoreDirs": [...], "muted": { "<sessionId>": "<ISO 时间>" } }`；启用状态仍在 `<工作区>\日志\log-system.json`，互不覆盖。`setSessionMuted` 写临时文件再 rename，只增删当前 session 的键，保留 `ignoreDirs`；读取 `annals_ignore` 写回时保留 `muted`。文件缺失或损坏时 `readSessionMutes` 返回空状态（提醒与写入 fail-open），但 `setSessionMuted` / `writeWorkspaceConfig` 拒绝覆盖损坏文件。

两个入口在读取真实状态：

- `evaluateReminder` 开头解析出 cwd 后先查 `isSessionMuted(cwd, session.id)`，再查 `state.skipped`（`annals_skip`），任一命中即返回：文件提醒、`present`、环境提醒和自查提醒都不再往下走。
- `annals_write.execute` 在拿 cwd 后、`writeLogEntry` 前检查；命中则抛错，不写文件、不跑生成器。`annals_query` / `annals_read` / `annals_init` 以及提醒里的只读工作都不受它影响。

工具表与系统提示不按开关动态增删，避免 `annals_write` 从 schema 里消失导致前缀缓存失效；`skipSubagents` 仍按原逻辑先跳过子代理。按钮和 HTTP 路由见下面的 Web API 段。

---

## 提醒引擎：两臂——事实提醒与自查提醒

它回答两个问题：这轮有没有该提醒的文件变化？这轮写日志了吗？

0.11 起不再自己拍整区快照。事实提醒（默认）认宿主的两条结构化事实：官方 `workspaceChanges` 摘要本轮 `total > 0`，以及本轮成功的 `present`；环境事实由 `envReminder`（默认开启）比较当前实例的环境文件快照，并入事实臂但与文件事实分开计。自查提醒（`nudge`，默认开启）只在本轮调用过动手类工具时，于收尾再请模型自查一次。三段顺序固定：文件 → 环境 → 自查，每轮至多一条 steer。

系统提示要求模型每轮收尾前先判断：该写调 `annals_write`，不该写调 `annals_skip`；**只有两样都没做，提醒才兜底**。`evaluateReminder` 在会话静音检查之后、任何事实/自查判定之前检查 `state.skipped`，命中直接返回。

### 文件事实（默认）

- **官方变更清单**：`officialChanges(ctx, session, turn)` 返回三态：
  - `available: false`：`ctx.get('workspaceChanges')` 不可用或没有 `summary`。基础文件提醒停用，`logger.warn` 每个插件实例只告警一次；不退回 annals 自建快照。
  - `available: true, recorded: false`：服务在但本轮还没有 `workspace/changes` 事件（或 summary 尚未就绪）。正常零变化是这个状态；若因为监听顺序晚到，记 `pendingTurn` / `pendingAgent` 等事件补偿。
  - `available: true, recorded: true`：采信 `summary.total`（`files` 只作路径明细，不按工作区内外过滤）。`total > 0` 即本轮有改动；`total > 0 && files.length === 0`（例如 `maxFiles` 截断）仍算改了。

  官方的覆盖范围：git 工作区用临时 index 做轮首/轮尾快照，**仓库内**的改动无论来自文件工具、shell 还是第三方工具都看得到；**仓库外**只统计文件工具（`write` / `edit` / `apply_patch` / `str_replace_editor` 等）经过 `fs/*-intent` 的写入。纯 shell / 脚本在仓库外或 gitignored 文件上的写入通常看不到，这是已知盲区。官方摘要的字段与限制以 DSH 自身源码/文档为准。

- **`present` 交付**：`session/event` 收到 `deliverables/presented` 且 `files.length > 0`、轮次匹配就记 `presented` 和 `presentedFiles`；`present` 是 PTC 嵌套也会产生的持久事件。轮尾若实时状态没收到（插件在轮中途加载），再从 `session.snapshotEvents()` 查一次当前轮兜底并补记文件路径。
- **忽略清单**：收尾时读 `<工作区>\日志\annals.json` 的 `ignoreDirs`。只有官方 `files` 完整（`files.length >= total`）且其中每个路径都在忽略目录里，才抵消 `total > 0`；`files` 被截断时证明不了全被忽略，仍提醒。这是 `annals_ignore` 在官方清单时代的实现方式。
- **改了但没写日志 → 6a**：`changedByFiles || presented` 且今天日志没写时 `steer` 提醒一次。`changedByFiles` 为假时用 present 文案，否则用文件文案；文案统一由 `buildReminderMessage()` 组装（见下节）。

### 提醒文案：已有线索 + 行动规则

`lib/core/reminder-prompt.js` 的 `buildReminderMessage(kind, facts)` 统一生成 `files` / `present` / `env` / `nudge` 四类提醒的 `text` 和 `summary`（给 `makeUserMessage` 的结构化摘要）。事实类开头固定说明触发的变化事实，并强调线索不能证明是本会话或某个工具改的（环境文件由当前实例多个会话共享）；`nudge` 开头简短说明本轮调用过动手类工具，请模型自查有值得记的就写一条、没有就跳过。

线索小节只输出已经拿到的数据：官方文件清单（含 `total`、截断说明）、本轮 `present` 的文件、有变化的环境路径、本轮调用过的工具次数；每类最多列 12 条，工具最多 12 种（按次数降序），没有记录时写「未记录到」。线索不会触发额外扫描，也不做「哪个工具改了哪个文件」的归因。

行动规则不再要求「现在处理，不要跳过」，而是明确「不要再调用其他工具查证，直接根据本轮已有上下文判断」：该记时，如果还没加载过 `annals` 技能才加载，然后只调用一次 `annals_write`（`type` 必填：发现/决策/避坑/交付，可多选）；不该记时用一句话说明「不记：原因是…」。结尾固定声明由 `dsh-annals` 插件发出、每个轮次最多一次。这段尾部只在模型既没写日志也没调 `annals_skip` 时才会发出。

### 官方摘要晚到：不用自己重造时序

`agent/turn-stopping` 是串行监听，Cordis 按注册顺序逐个 `await`。官方 `dsh-workspace-changes` 也在监听里把自己的 `workspace/changes` 事件追加到会话，而它的 `records.set` 发生在 append 之后。annals 可能先被调用，也可能先收到事件却还读不到摘要。

处理方式：

1. annals 的 `agent/turn-stopping` 发现 `available && !recorded` → 记 `state.pendingTurn = turn`、`state.pendingAgent = agent`，本轮先按「官方没有变化」处理（present 仍可提醒），不把「还没算完」当最终零变化。
2. `session/event` 收到同轮 `workspace/changes` 时，若 pending 匹配就 `queueMicrotask`：同步的事件 append 与 `records.set` 都结束后，再调同一个 `evaluateReminder()` 重判。
3. 同一轮的 `turn/end` 或下一轮 `turn/start` 会清掉 pending；`state.reminded` 保证提醒最多一次。

> 当前实现需要 `workspace/changes` 事件存在才能拿 seq；没有事件时按零变化处理（`recorded: false`），不凭 cwd 猜测。

### 「写没写日志」：日志 mtime 的日期区间

轮首（`turn/start`）给工作区内所有日期日志文件（按月与扁平两种布局，非日期文件忽略）拍 `日期 → {mtimeMs, size}` 表（`snapshotLogStamps`），轮尾重拍，用 `logWroteInRange(before, after, logDate, localDate())` 判断**落在 `[轮首日期, 轮尾当天]` 内的任一日期**有没有新建、改动或被删：有就算本轮写过。跨零点后写次日日志也能认出来；只改更早日期旧日志不算，不会冒充本轮写了日志。官方摘要的 `files` 里命中 `LOG_PATH_RE` 也算写过；`tool/call` 看到的 `write` 等结构化路径仍作 `state.wroteLog` 的补充，现在不作为「改没改文件」的证据。读取不改 mtime；写了又还原算动过。

### 用户说「不用记」不再由插件猜

2026-12-26 起删除了用户原话的固定词组匹配：用户原话不再参与提醒开关的机械判断。插件照常按文件事实评估并提醒，由每轮注入的系统提示「日志系统」判断写不写（决定要写时才加载 `annals` 技能）；不该写时按提醒里的要求说明理由。想明确暂停一个会话，用会话标题栏的开关（见上）。

### 索引提醒已删除

2026-12-25 起不再有「日志写了但 `_日志索引.md` 没重新生成」的提醒。`annals_write` 写日志时总会跑生成器校验；只有手工写日志才可能忘，不再值得为这个边缘场景保留一套 mtime 判定、粘性状态和文案。现在没有索引状态字段、索引提醒分支或对应测试；手工写日志后自己跑生成器。补写日志提醒（6a）与环境变更提醒（6a-env）仍各自每轮最多一次、互不叠加。

### 环境事实（`envReminder`，默认开启）

「装/卸插件、改 DSH 配置」这类写入常落在官方清单之外（`~/.dsh/profiles`、`$env:DSH_PROFILE_DIR`），2026-10-28 装 `dsh-archive-manager` 那次就漏过。旧版靠关键词猜 shell 命令；2026-12-25 起改为比较**当前运行实例的环境文件快照**。

只在 `envReminder` 时生效（默认开启）。`turn/start` 用 `resolveEnvScope(process.env)`：

- DSH home 取非空 `DSH_HOME`，缺省 `~/.dsh`；profile 目录取 `DSH_PROFILE_DIR`，或由安全的单段 `DSH_PROFILE` 推导 `<home>/profiles/<name>`；没有 profile 的启动方式只观察 home 配置。
- 固定文件：当前 profile 的 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`compatibility.json`，以及 DSH home 下的 `cordis.patch.yml`。
- 本地插件源码：从 profile `package.json` 的 dependencies 里只挑 `link:` / `file:` 指向的现存目录（相对路径按 profile 解析；不碰 tarball、registry 依赖），递归拍树快照；每棵最多 5000 个文件、总发现上限 64 个目录，超限/读不了的树整棵不参与比较，不拿半张表说「变了」。
- 不观察：会话、日志、缓存、`storages`、`attachments`、凭据、其他 profile/home、`node_modules`、`.git` 等。具体排除与边界见 LIMITATIONS。

轮尾重拍并只比变化：`envSurfaceChangedPaths()` 返回固定文件自身或有关来源新增/删除/`mtimeMs`/`size` 改变的路径数组，存成 `envChanged` 与 `envChangedPaths`（缓存）。**不并入 `changedByFiles`**；同一轮文件提醒优先，环境提醒只在 `!wroteLog`、未提醒且 `envReminder` 开时发一次，专用文案并列出变化路径。发送时同时在 `reminded` 与 `envReminded` 记本轮，避免官方摘要晚到重判时叠加第二条。纯环境变更（文件提醒条件不成立）也能单独提醒。

### 自查提醒（`nudge`，默认开启）

`nudge` 开启（默认）时，轮尾在文件与环境事实之后再看一眼本轮工具调用：`sawAction` 为真（`state.toolCounts` 的键里至少有一个在动手类工具白名单里）、`!wroteLog`、且 `state.reminded` 没记过本轮，就用 `buildReminderMessage('nudge', { tools: state.toolCounts })` 发一条简短的自查提醒并记 `reminded`。白名单按实际工具名精确匹配：`...WRITE_TOOLS`（含 `write`、`edit`、`str_replace_editor`、`apply_patch` 等）、`bash`、`shell`、`pwsh`、`exec`、`run`、`terminal`、`terminal_send`、`cua`、`cua_run_code`、`present`、`subagent`、`subagent_fork`、`send_message`；取不到 `toolCounts` 时 `sawAction=false`。它不依据文件事实，也不判断工具改了什么，只给「动了手却没落进官方清单」的轮次一次自查机会。可在设置页关闭，不做退避；每轮至多一条 steer，前面任一段发过提醒就不再发。

---

## 检索算法

全在 `lib/query.js`，纯函数、不碰 `ctx`、可单测。

### 一次检索的流程

```
查询串 → tokenize → 对全库条目算 BM25F 四字段分 → 收集 BM25F > 0 的候选
                                                              ↓
                                          排序 → REL_FLOOR 相对最高分过滤 → 取片段
```

### `tokenize`：空格分词 + 中文 bigram

```js
for (const part of raw.split(/[\s,，、;；|]+/)) {
  out.add(part);                                    // 整段原样留一份（精确短语）
  for (const seg of part.match(/[\u4e00-\u9fff]+|[^\u4e00-\u9fff]+/g)) {
    if (中文段 && seg.length > 1) for (i…) out.add(seg.slice(i, i+2));  // bigram
  }
}
```

**为什么要拆中英混排**：`非git` 整体当一个词时，中文只剩单字「非」，而「非」几乎每条都有，等于凭空塞进一个万能词。拆成 `非` + `git` 后，`git` 才是那个真正有区分度的词。

**为什么要 bigram**：中文没有词边界，「重启插件」不切就搜不到「重启」。切成 `重启 / 启插 / 插件` 后能命中，代价是产生「启插」这种无意义片段 —— 但它们几乎不会单独出现在日志里。

**单字只在整段就一个字时才留**（搜「坑」这种），不作为 bigram 的副产品。

### `scoreEntry`：BM25F 四字段打分

| 字段 | 权重 |
|---|---|
| 标题 `title` | `3` |
| 正文 `body` | `1` |
| 子项 `items` | `1` |
| 代码围栏 `fence` | `0.3` |

`k1 = 1.2`，`b = 0.75`。词频 `tf` 是该查询词在字段里的**出现次数**（允许重叠，和 bigram 滑动窗口一致），不是 `includes` 的布尔命中；字段长度按中文 bigram / 非中文词块计。每字段贡献 `w_f * tf_f / (1 - b + b * len_f / avgdl_f)` 汇成 pseudo-tf，再按 BM25 饱和：`idf * pseudo * (k1 + 1) / (pseudo + k1)`。

文档频率 `n` 取该词在标题/正文/子项/围栏任一字段出现的条目数，`N` 是本次快照的条目数。`idf = log((N - n + 0.5) / (n + 0.5) + 1)`（标准 BM25 idf，不再归一化到 0..1）。查询词条直接使用 `tokenize()` 的输出（整段原样词条 + 中文 bigram），不是评测 runner 的 `terms()`。

### 没有绝对弃权线（2026-12-31 删除）

`coverageOf` / `RECALL_FLOOR`（T-3b 移除）与 `ABSTAIN_FLOOR`（2026-12-31 移除）都不在了。`search()` 收集全库 `BM25F > 0` 的候选、排序后直接按 `REL_FLOOR` 相对过滤；返回空只剩一种成因 —— **全库没有任何查询词命中**。

**为什么绝对分数线不可用**：BM25F 裸分随查询词条数一起增长，且跨查询不可比（Lucene `BM25Similarity` 无上界，OpenSearch 的检索置信度文档明写 BM25 分不跨查询可比）。实测语料 1055 条：「日志」「插件」「重启」「缓存」「检索」「门控」「避坑」这 7 个短查询的全库 top-1 只有 `1.45`～`8.29` 分，而 `ABSTAIN_FLOOR = 10.2` 把它们整批判成「库里没有」；换成整句提问，同一批条目随便二三十 分。这条线还与 `annals_query` 自己的描述（「用你记得的关键词就行，别写整句话」）直接冲突。

**为什么换覆盖率也不行**：`coverageOf`（被命中的查询字符数 / 查询总字符数）实测同样分不开 —— 65 题评测集里 63 道正题的 top-1 覆盖率最低 `0.077`，两道无答案负题反而是 `0.273`（`p003`）与 `0.444`（`ar004`）；要挡住这两道负题，门槛得提到 `0.55`，代价是 63 道正题里 36 道被误杀。正负两类在覆盖率上同样重叠。

**代价与兜底**：库里真没这事时也会返回 5 条低分结果。兜底不靠阈值，靠 `render()` 末尾「另有 N 条只蹭到了查询中的个别词」让模型知道结果可能很弱；「这里搜不到不代表从未做过」只在真正零命中时出现。

### 相对阈值与短语信号

| 常量 | 值 | 作用 |
|---|---|---|
| `REL_FLOOR` | `0.25` | **相对**最低分：低于最高分这个比例的丢掉 |

`REL_FLOOR` 只解决「噪声排在有价值的结果旁边」：没有它，只在子项里蹭到一次「插件」的条目也会挤进结果。它不负责回答「库里到底有没有」—— 那是全库尺度的问题，任何单一查询内的相对量都答不了。`ABS_FLOOR` 是更早的归一化分数下限，已随 BM25F 移除。

整串短语仍是强信号：`tokenize()` 保留整段查询词条（如「门控开关」），它在字段内的出现次数会作为 BM25F 词条计入。已没有固定 `PHRASE_BONUS = 0.5` 或 0..1 封顶，也没有「整串出现可跳过覆盖率门」的特殊通道。

### 单阶段检索（2026-12-29 去掉标题门控；T-2 换 BM25F）

每次查询都对全部条目跑 `scoreEntry`（BM25F），收集 `BM25F > 0` 的候选，按 `REL_FLOOR` 过滤并取前 `limit` 条。返回里的 `candidateCount` 是相对阈值过滤前的候选总数，`render()` 用它算「另有 N 条」。

**为什么去掉两阶段**：旧实现先只扫标题，标题命中够 3 条就不再下钻正文；标题一个查询词都不含、正文却原样抄着整句查询的条目拿不到短语信号。千条规模下全库扫描也只是毫秒级，省下的时间抵不上漏掉最强信号。

**另一条反噬**：日志正文抄了查询原文会改写下一次查询里每个 token 的 idf，把失败记录自身顶成第一名。

### 片段取用

`WINDOW_AHEAD = 120` / `WINDOW_BEHIND = 200`，窗口总宽 320 字符。

在正文、子项、代码围栏拼接文本里收集所有查询 token 的出现位置，用覆盖最大化滑动窗口选出一段不超过 320 字符的跨度：优先覆盖更多不同的查询 token，并列时取跨度更小、起点更早的；再以命中跨度为锚向前后扩展到窗口宽度，优先保留前 120 / 后 200 的上下文，最后压空白并加省略号。

### `normalizeUserText`

剥掉「你好/帮我看看/我想问一下/谢谢」这类没有区分度的前缀。

**为什么必须做**：寒暄会被切成额外查询词（含 bigram），它们一个都不可能出现在日志里，只会稀释真正关键词的匹配密度，把有效词的 BM25F 得分拉低，让泛词盖过真正要找的关键词。

实现细节：中文候选项**必须按长度倒序拼接正则**。`/g` 是位置驱动的，若「我想问」排在「我想问一下」前面，「我想问一下检索…」会在位置 0 被吃掉，留下「一下，检索…」这半截残渣。

### 覆盖率：分母是查询串的字符数

这是 T-2 及之前的历史口径，已在 T-3b 移除；保留标题只为不破坏旧文档链接。当前检索按上文「没有绝对弃权线」执行。

---

## 检索与读取

### `annals_query` 与 `annals_read` 的分工

| | 按什么找 | 用在什么时候 |
|---|---|---|
| `annals_query` | **内容** —— 忘了一件事在哪 | 做一件「感觉做过」的事之前 |
| `annals_read` | **id 展开** —— 命中后的完整正文、子项、代码块与关系 | `annals_query` 拿到 id 后 |

两者不重叠：`annals_query` 的结果已折叠 引用 / 被引用 / 取代 / 被取代 关系，`annals_read` 用 id 拉完整条目与全部关系。旧的文件级双向链接反查已移除。

---

## 初始化

`initWorkspace` 在 `lib/core/impl.js`：日志骨架、词表、状态和 `.git` 幂等跳过，系统资产按版本戳的哈希刷新：

```js
await ensureFile(ctx, cwd, `${LOG_DIR}/${VERSION_FILE}`, annalsVersionStampJson(), created, kept, policy);
for (const a of SYSTEM_ASSETS) await ensureFile(ctx, cwd, a.dest(cwd), a.source, created, kept, policy);
await ensureAssetsFresh(ctx, cwd, policy);
await ensureFile(ctx, cwd, `${logFileRel(cwd, today)}`, `# ${today}\n`, created, kept, policy);
// git init（已存在 .git 就跳过）
await writeStateFile(ctx, cwd, 'enabled', policy);
```

`ensureFile` 先 `ctx.fs.stat`，存在就塞进 `kept` 跳过。`ensureAssetsFresh` 读取 `.annals-version.json`：`generator` / `schema` / 整包 `assetsHash` 对上就不动；对不上就把三个系统资产写到新版本。每个旧资产若内容与新资产不同，且旧内容哈希不等于上一版 `assetFiles[路径]`（用户改过，或旧戳无逐文件哈希），先备份到 `日志/annals-asset-backups/<时间>/` 再覆盖；写戳时记录 `assetFiles`。

### 系统资产是**复制**不是引用

`assets/build-index.mjs`、`log-parse.mjs`、`gitattributes` 会被复制进用户工作区（v0.9 起生成器在 `日志\_生成器\`）。这是刻意的：生成器必须在用户工作区里独立运行（`node 日志\_生成器\build-index.mjs`），不依赖插件是否还装着。

插件升级后不用手动覆盖：`annals_init` 和 `annals_write` 都会调用 `ensureAssetsFresh` 自动刷新；用户改过的旧稿有备份，不会无声丢失。

### 生成器怎么认工作区

`build-index.mjs` 用**脚本自身位置**当锚点，不依赖 `_文档架构.md` 之类的锚点文件：

- 主路径认 `<工作区>\日志\_生成器\build-index.mjs`；也兼容旧扁平 `<工作区>\日志\build-index.mjs` 和放在工作区根的旧副本
- 被挪到别处会明确报错退出，不会把索引写到某个碰巧有 `日志\` 的目录

实际判据是「自己所在目录」或「自己的 `日志\` 子目录」里有 `.md` 文件。若把脚本复制到一个同时也有 `日志\` 子目录的无关路径下，它会把那里当成独立工作区正常生成 —— 语义上合法（子目录确实可以是另一个工作区），所以只加了一条「祖先目录下也有 `日志\`」的 WARN，不阻断。

### 沙箱策略必须透传

`git init` 走 `runShell`，`ensureFile` 走 `ctx.fs.writeText` —— 两者都显式传会话的 `sandboxPolicy`。

**省略会出什么事**：`ctx.shell.resolve` 不传策略时，`dsh-pwsh-sandbox` 会退回默认 `workspace-write` 并尝试 ACL 沙箱；`ctx.fs.writeText` 省略时后端退到 `workspace-write` + **进程 cwd** —— 于是在「打开的其他目录工作区」里初始化会被拒。

`resolveWorkspacePolicy` 取的是 `ctx.get('sandboxPolicy').resolve({ session })`，服务缺失时返回 `undefined`（退回默认）。

---

## 工作区忽略清单

### 存储

`<工作区>\日志\annals.json`，每个工作区一份，忽略清单与会话暂停表合并：

```json
{ "version": 2, "ignoreDirs": [".dsh-meow"], "muted": { "<sessionId>": "<ISO 时间>" } }
```

配置损坏时按空清单处理，不阻断；但写回（`writeWorkspaceConfig` / `setSessionMuted`）拒绝覆盖损坏文件。旧字段会被忽略，下次写入时丢弃。读取时若发现旧 `.dsh\annals.json`、`.dsh\annals-sessions.json`、`.dsh\log-system.json`、`.dsh\annals-asset-backups\` 或工作区根 `_日志索引.md`，`ensureWorkspaceLayout` 会一次性迁到 `日志\`：先写并校验新文件再删旧文件，新配置已存在时以新文件为准。`日志\.gitignore` 自动忽略 `_日志索引.md`、`annals.json`、`log-system.json`、`annals-probe.jsonl`、`annals-asset-backups/`。

### 官方摘要与忽略清单

提醒主链不再由 annals 自己扫工作区。轮尾读 `日志/annals.json` 的 `ignoreDirs`：只有官方 `workspaceChanges.files` 完整（`files.length >= total`）且每个路径都落在忽略目录里，才不计本轮文件变化；`files` 被截断或列表为空时仍按 `total > 0` 提醒。`ignoreDirs` 不作用于环境文件观察。

### `annals_ignore`

四个 action：`scan`（一级目录 + 文件数 + 是否像源码 + 是否已忽略）、`list`、`add`、`remove`。`add` 校验工作区内相对路径、拒绝 `..` / 盘符根 / `日志` 根；目录内有 `.js` / `.ts` / `.py` / `.md` 等源码或文档时警告但允许保存。工具的说明与返回都明确：忽略只过滤官方文件变化，不是沙箱，也不承诺未来绝不提醒。

### `annals_write`

工具负责「机械那半」：读当天日志现有条目算出下一个编号 → 用 `composeEntryBlock` 拼六行骨架（`W` = 编号位数 + 2）→ 用 `assets/log-parse.mjs` 的 `parseLog` / `tierOf` 算实测档位（与 `build-index.mjs` 同一套算法，两边不会打架）→ 转 CRLF 写入 → `runShell` 跑生成器，**exit 非 0 就把这条回滚**（存在则写回原文、不存在则删文件）。

它**不判断该不该记**；写入成功并过生成器后自动提交：日志目录是独立 git 仓时，提交该仓当前全部待提交改动（`commitLogChanges`，含生成器自动修复的历史文件与索引）；日志目录在主仓里时退回只提交当天日志与条号水位文件（`commitLogFile`）。没有 `commit` 参数——成功即提交，模型不能选择只写不提交。`tier` 由调用方给时必须与实测一致，不一致直接抛错、不落盘，避免「事后随手填个档位」。

### `annals_skip`

`annals_skip` 是模型判断「本轮不写」时的显式出口：参数 `reason` 必填非空；`execute` 只把当前会话状态置为 `skipped = true`、`skipReason = reason`，不落盘、不持久化，`turn/start` 的 `resetTurn` 每轮清零。`evaluateReminder` 在会话静音检查之后、任何事实/自查判定之前检查 `state.skipped`，命中直接返回，因此文件、环境、自查三类提醒全部抑制。

它只在 `enabled && wantReminder` 时注册（`reminder: false` 不注册，也不注册 `tool:annals_skip` 段），不在 `NUDGE_ACTION_TOOLS` 白名单里——调用它本身不会触发 nudge。写入路径不受影响：调用 `annals_skip` 后仍可 `annals_write`。

---

## 配置系统

### 十七个字段与 `.volatile()`

```js
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  // … 其余 16 个
});
```

**为什么全带 `.volatile()`**：`dsh-settings` 的表单投影只收 volatile 字段（`volatileForm`，`dsh-settings\lib\index.js:122-131`），普通字段不会出现在 `settings.describe()` 的命名空间里 —— 那样 GUI 页就拿不到它们。

**代价**：Loader 校验后的配置值不是 boolean，而是 cosmokit 的**运行时引用对象**（`{ get(), [cosmokit.volatile.write] }`，`cosmokit\lib\index.js:102-110`）。所以插件内部必须统一用 `readFlag()` / `readString()` / `readArray()` 解包：

```js
export function readFlag(config, field, fallback = true) {
  const raw = config?.[field];
  if (raw === undefined) return fallback;
  const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function' ? raw.get() : raw;
  return value !== false;      // 只有显式 false 才算关
}
```

**不能直接读 `config.字段`** —— 那拿到的是对象，永远真值。

### GUI 只渲染 7 个

`client/client.js` 的 `FIELDS` 有 `enabled`、`memo`、`nudge`、`telemetry`、`persona`、`personaPreset`、`personaCustoms`。其余十个字段（`skill` / `section` / `reminder` / `envReminder` / `initTool` / `skipSubagents` / `disabledPresets` / `queryTool` / `readTool` / `writeTool`）只能改 `cordis.patch.yml`。

这是有意的：日志设置页的开关与两个人设选择已经是日常会调的部分；`queryTool` / `readTool` 等工具注册开关属于基础能力，补齐要靠 YAML。GUI 上摆太多开关，只会制造「关了也能用」的错觉。

### 设置页：单入口 + 页内 tab

设置导航只注册一个 `settings.section`（id `annals-settings`、label `annals设置`、order 55）。`settings.section` 本身是 list slot，多条目会变成多个侧栏入口；这里刻意不拆成两个入口，而是在 `AnnalsPage` 内用本地 `tab` state 切「日志设置 / 人设」，避免同一个插件在侧栏出现两次。人设 tab 内再用 `personaView` state 在卡片列表、只读查看与自定义编辑视图之间切换，没有引入嵌套路由。

`persona` 开关放在人设 tab 顶部而不是日志 tab；关闭时仍允许编辑，只显示「当前不会注入」横幅。`personaPreset` 与 `personaCustoms` 仍走同一个 `annals` 命名空间，保存时统一 `api.mutate`。

## 匿名使用统计（`telemetry`）

`lib/core/telemetry.js` 把遥测做成不依赖 `ctx` 的发送器：`createTelemetry({ config, env, statePath, fetchImpl, schedule, now, ... })` 返回 `{ report(event), statePath }`；默认用 `globalThis.fetch`、30 秒延迟（`setTimeout().unref()`）、10 秒 `AbortController` 超时。`apply.js` 在装配末尾调用 `telemetry.report('loaded')`；`annals_init` 在 `bootstrapWorkspace` 成功后报 `init`；`annals_write` 在 `writeLogEntry` 成功且不是 `dryRun` 后报 `write`。后两处先排除 `session.header?.origin === 'subagent'` 与 `presetSkipped(session)`；`loaded` 是插件级事件，不按会话区分。

`report(event)` 每次先检查 `telemetryEnabled(config, env)` —— `readFlag(config, 'telemetry', true)` 为真，且不属于 `DSH_ANNALS_TELEMETRY=0`、`DO_NOT_TRACK=1`、CI / VITEST / NODE_ENV=test / NODE_TEST_CONTEXT —— 再读状态文件按 `UTC 日期|事件` 去重；同进程还有 `pending` Set 挡住定时器发出前的重复调度。只有 `response.ok` 才把事件写进 `sent[UTC日期]` 并裁掉 8 天前的记录；非 2xx、网络异常、超时一律静默，不标记已发送，也不自动重试。

安装 ID 首次调用 `report` 时用 `randomBytes(16).toString('hex')` 生成，状态文件在 `resolveTelemetryStatePath(env)`：`$DSH_HOME/annals/telemetry.json`，没有 `DSH_HOME` 时是 `~/.dsh/annals/telemetry.json`。写入先 mkdir，临时文件写完再 rename（Windows 目标已存在时删旧再改）。`resolveHostVersion(env)` 读 `$DSH_INSTALL_DIR/package.json` 的 `version`，读不到发 `unknown`。

接收端在仓库 `telemetry-worker/`（不随 npm 包发布）：`src/worker.js` 校验 id / event / v / hv / os 与 512 字节体积上限，用 `INSERT OR IGNORE` 写 D1 表 `pings`（主键 `install_id, day, event`，`day` 由服务端取 UTC 当日）；`GET /v1/health` 返回 `{"ok":true}`。Worker 代码不记录日志，也不读取/保存 IP 或请求头（Cloudflare 平台自身的流量指标不受此代码控制）。`schema.sql` 与 `wrangler.toml` 同目录；当前绑定域名 `dshannals.dpdns.org`。

### GUI 的写路径

`api.mutate(state.row.ns, ops, state.row.revision)`：

- 改**回默认值**时发 `{ op: 'unset', path: [field] }`，不是 `set: true` —— 这样 patch 里不会留下冗余项
- 成功回 `response.ok === true`
- 冲突回 `settings-conflict` 并重载

### 插件页不渲染配置表单

「插件」→ dsh-annals 那张卡片只显示包信息与运行状态。这是 DSH 的既有行为：配置表单由功能包自己注册设置页。

---

## 日志视图的 Web 边界

会话里的 annals View 默认有三个页签：**日志 / 检索 / 概览**；设置里打开 `memo` 后顶栏多一个 **备忘录** 页签（没有范围切换、不显示「＋ 写日志」；`tab` 状态在开关关掉后派生回落为 `log`）。日志和检索共用顶部的「本会话 / 全部」范围切换，默认「全部」；概览始终统计全库。日志页与检索页左栏共用同一宽度（`sideWidth`，默认 360，范围 260–640；容器宽 < `sideWidth` + 420 时切抽屉；宽度存 `localStorage['dsh-annals.sideWidth']`，可拖动分界调整、双击复位）。左栏按天虚拟化（只渲染视口附近的天，高度先估算、渲染后实测缓存）；拖动分界时每帧只直接写两页左列与分界线的样式，不触发 React 渲染，松手才提交 `sideWidth`。日志左栏与检索命中行的标题前是 24px 四段类型圆环（`typeRing`，四段弧 `ANNALS_RING_SEGMENTS`，颜色 `ANNALS_TYPE_RING` 深/浅两套四角色环配色，圆心为 `num`，无 type 时四段全暗）；检索命中行条号进圆环后 meta 只留日期与会话标记，不再重复写「第 N 条」。右栏条目头与检索详情头仍用 `typeBadges` 文字徽标，颜色共用 `ringColors[value]`（与左栏圆环同一套四色）。数据走 `/annals/api/*`，其中日志、树、摘要、搜索、概览、单条正文都是 GET；会改状态的有 `/annals/api/mute`（暂停开关）、`POST /annals/api/entry`（界面新建 / 编辑 / 删除日志）和 `POST /annals/api/memos`（备忘录新增 / 修改 / 删除）。

- `GET /annals/api/tree`、`day`、`stream`、`briefs`：日期表、单日条目、逐行正文流与日程摘要；条目带 `session` 和 `fmt`。`briefs` 另带 `sessionRoot`、`editAvailable`、`writeAvailable`、`memoAvailable`（`since` 命中的 unchanged 分支也带后三个可用性标志，开关热切换后不刷新日志也能拿到新值），客户端据此显示「本会话」、编辑按钮、「＋ 写日志」和备忘录页签。
- `GET /annals/api/search?q=&sort=&limit=&scope=`：调用 `query.js` 的 `searchView`（给界面用的解析式全文检索）。布尔匹配由 `parseViewQuery` / `matchViewEntry` 决定；`relevance` 排序复用全库 BM25F 裸分（`buildBm25Stats` + `scoreEntry`，不套 `REL_FLOOR`、不截断命中），`date` / `length` 排序逻辑不变；`scope=self` 只保留根会话及其子代理的条目。每个命中带规范化 `snippet`：固定 120 字窗口，正文有查询词围绕最早出现位置开窗，只在标题命中时取正文开头，窗口外补省略号；空正文返回空串由客户端显示占位。
- `GET /annals/api/overview`：调用 `stats.js` 的 `buildOverview`，统计条数 / 字数、最近 7 天、趋势、长度分布与标记统计。
- `POST /annals/api/entry`（JSON `{ action, session, ... }`）：`create` 走 `writeLogEntry`（允许历史缺文件日期与多行正文），`update` / `delete` 走 `authoring.js`；删除当天唯一一条时还需 `deleteWholeDay: true`。路由不接受客户端传 cwd，仍按 session 解析工作区；`editAvailable` 为假时返回 409。
- `GET /annals/api/memos?session=` 返回 `{ entries }`（倒序），`POST /annals/api/memos`（JSON `{ action: create|update|delete, session, text|time, text }`）走 `core/memo.js`。它固定读写工作区的 `日志\备忘录.md`，只认能解析到工作区的 session，不接受 cwd 参数；`memoAvailable` 为假时 GET/POST 都返回 409 且不碰文件；文件不存在时 GET 返回空列表且不创建。文件格式：`# 备忘录` 标题、每条 `## YYYY-MM-DD HH:mm:ss` + 空行 + 正文，条目间空行，CRLF。同秒撞时间用 `nextMemoTime` 递增。内容长度上限 20000 字符；body 里出现 `## YYYY-MM-DD HH:mm:ss` 形状的行会被拒绝写入，以免破坏文件分隔。备忘录不注册工具、不注入提示、不进日志解析/索引/检索/概览，也不受 `enabled` 总开关之外的任何 AI 侧能力影响；与 `enabled` 互不株连。

界面新建只在所选日期末尾追加，不中插；新建与编辑都要选至少一个 `type`（发现/决策/避坑/交付，可多选）。更新/删除只支持 v3 条目，只能改**标题、正文、子项、项目键、事件类型（`type`）**；写入时刻、档位、ref/supersedes 归系统；**id 在创建时一次性分配，编辑/删除永不改**。`updateDayText` / `deleteDayText` 重建当天文本时保留其余条目的编号、缩进、id 原样（删除不补号、不重编号）。`updateLogEntry` / `deleteLogEntry` 开头先刷新系统资产（避免旧版 0.11.0 生成器把 id 重算回公式值）；删除前把该日水位抬到 `max(现有最大号, 被删号)+1` 并落盘，再删正文；生成器只清理头部指向已删条目的 `ref` / `supersedes`，不再重算 id 或改正文。正文中手写的「第 N 条」不动，旧引用保留原文、不做失效标记。普通条目不弹确认框。**删除当天最后一条**会连续确认两次，确认后 `deleteLogEntry` 以 `deleteWholeDay: true` 调 `ctx.fs.deleteFile` 移除整份当天日志文件（不会留下空文件）；水位不回退；生成器非 0 时把原文写回；成功后走 `commitLogChanges`，可撤销历史在日志仓 git 里。

会话归属：新条目的 `[session=]` 由 `impl.js` 的 `rootSessionIdOf` 生成；它沿 `header.origin === 'subagent'` 的 `parentSession` 追到根会话。子代理写日志时记在根会话名下；升级前的旧条目没有该字段，界面显示为未归属，只在「全部」里出现。

---

## 会话开关的 Web 边界

`installWebApi(web, deps)` 在 `/annals/api/mute` 上提供两个方法：

- `GET /annals/api/mute?session=<id>` 返回 `{ available, muted, corrupt }`；`available` 表示插件与 `annals_write` 当前启用。
- `POST /annals/api/mute`（JSON `{ session, muted }`）只接受 `workspaceForSession(sid)` 能解析到已注册工作区的 session id，不接受客户端传 cwd；布尔和请求体校验失败一律 4xx，损坏状态文件返回 500 且不改原文件。`writeAvailable` 为假时返回 409。

解析 session 归属时先问 live `agents` 服务，再回查 `workspaceRegistry` 的 `sessionIds`。Web 客户端在 `conversation.session.header.utilities` 注册一个小本子图标：GET 到 `available:false` 就隐藏；点击发 POST，失败保持旧状态并短暂标「保存失败」。这不改工具注册和系统提示，因此不会改变请求前缀。

---

## 测试策略

测试文件以 `package.json` 的 `scripts.test` 为准（脚本逐项列出，不用 glob；当前 30 个），全部离线，不需要 DSH 宿主。`pnpm test` 一条命令跑完（具体 pass / skip 数以输出为准）。CI 只在 Windows 上跑（测试夹具含盘符/反斜杠路径与 PowerShell 形态）。

下面是主要入口（不是完整清单）：

| 文件 | 覆盖 |
|---|---|
| `test/offline.mjs` | 插件本体（分节见下） |
| `test/build-index.test.mjs` | 生成器端到端（真实临时目录 + 真实子进程） |
| `test/version.test.mjs` | 版本号一致性与打包清单（见下） |
| `test/e2e-sandbox.test.mjs` | 包装 `e2e-sandbox.mjs`：真实磁盘初始化全流程 |
| `test/docs.test.mjs` | 文档一致性：工具数、字段数、交叉引用锚点、证据口径、提醒文案约定、提交范围与资产备份承诺、工具描述纯度、文案分层、技能长度与旧口径禁用 |
| `test/web-mute.test.mjs` | `/annals/api/mute` 的 GET/POST、校验、损坏文件、409 与持久化 |
| `test/web-search.test.mjs` | 界面检索语法与排序、全库概览统计、搜索/摘要的会话范围与编辑可用性 |
| `test/memo.test.mjs` | 备忘录解析/序列化往返与格式错误、时间生成、增改删及只提交 `备忘录.md`、提交失败不回滚、生成器/日志扫描忽略它 |
| `test/web-memo.test.mjs` | `/annals/api/memos` 的开关 409、session/请求校验、增改删、损坏保护；`briefs` 的 `memoAvailable`（含 unchanged 分支） |
| `test/telemetry.test.mjs` | 匿名遥测：状态路径、环境变量退出、OS/宿主版本解析、30 秒延迟与载荷字段、本地/跨日去重、非 2xx 与超时静默不记已发、损坏状态重建 |

`pnpm test` 的 `scripts.test` 是**显式列出各测试文件**（当前 30 个），不是 glob。原因有两个：`offline.mjs` 不带 `.test` 后缀，`test/*.test.mjs` 匹配不到它，那些用例会**静默地一条都不跑**；而 `node --test` 无参数时的默认发现规则又会把 `test/` 下所有 `.mjs` 都当测试文件执行，包括 `e2e-sandbox.mjs` —— 它是个独立脚本，被直接执行时目标目录是 `%TEMP%\annals-e2e-<pid>` 且不自删，每跑一次留一个垃圾目录。两个坑都只在「换个跑法」时才暴露，所以这里写死文件名。

### version.test.mjs：为什么需要它

这类不一致靠测试钉住，比人事先记着可靠。`version` 这个数字同时存在于三处字面量里 —— `package.json:3`、`README.md:7` 的横幅、`README.md:45` 那条安装命令里的 `dsh-annals-X.Y.Z.tgz`。升版本时漏改任何一处**都不会报错**：

- README 横幅留着旧版本号 → 读者以为自己在装旧版
- 安装命令里的 tgz 名对不上 → 用户照着抄一个不存在的文件名

同理 `files` 白名单：列了不存在的文件，打包静默缺内容；漏列新文档，从 tgz 安装的人点 README 里的链接会 404。这两类都属于「沉默地错」，最该用测试钉住。

断言覆盖：版本形状合法 / README 横幅与 `package.json` 一致 / 安装命令里的 tgz 名一致 / `files` 每一项真实存在 / `files` 覆盖三个对外文档 / 白名单里的 `.md` 不是空文件。

这三条版本相关断言都做过反向验证：分别把 README 横幅改回 `0.4.0`、把 tgz 名改回 `0.4.0`、从 `files` 里删掉 `ARCHITECTURE.md`，每次都**精确命中对应的那一条**并给出说明性报错，而不是笼统失败。永远通过的测试等于没写。

`offline.mjs` 的分节（对应文件中带横线的小标题）：

- **脚手架**：临时工作区 + mock 服务
- **纯函数**：`localDate`、`parseArgs`、`contentText`、路径归一化
- **工作区状态**：三态判定、老工作区兼容
- **注册**：技能 / 规矩 / 工具注册形态、Config schema 形状
- **引导注入**：`undecided` 时注入、已启用时不注入
- **提醒**：官方摘要三态、服务缺失告警、摘要晚到（microtask 重判 / turn-end 清理）、忽略清单、`present` 实时/快照；四类提醒文案开头与逐字公共尾部、每类 12 条上限与截断、路径/环境/工具线索、PTC 工具计数与轮切清零；`nudge` 的各类门控（动手工具无事实变化、已写日志、文件事实命中、环境事实命中、关闭、只读工具、静音/子代理）与三段顺序；旧「不用记」短语不再静音、按 session 的暂停开关（提醒/写入/隔离/损坏）；`annals_skip` 的 reason 校验、抑制文件/环境/自查提醒、下一轮恢复；`tool:annals_*` 分段按工具与 section 开关渲染、`writeTool:false` 全局提示改手写、技能正文不重复判据
- **日志日期快照与区间判定**：`snapshotLogStamps` 两种布局、`logWroteInRange` 新增/改动/删除、区间外旧日志不算、跨零点写次日日志不误催、只改旧日志仍提醒
- **工具**：`annals_init` 两个分支、`annals_query` 检索入口
- **匿名遥测接线**：`apply` 的 `loaded` 排队；`annals_init` / `annals_write` 成功后各排队一次，子代理与 `dryRun` 不计，同一天同一事件只发一次
- **检索质量**：真机踩出来的回归
- **环境快照**：`envSurfaceChangedPaths` 的变化数组；环境范围解析与 profile 缺失、`link:`/`file:` 插件目录发现、固定文件与源码树变化、噪声排除/超限、`envReminder` 开关、同轮文件与环境只提醒一次；`tools/pre-execute` 工具计数与远端 host 的处理
- **自指误报**：只读工具调用不能算「工作区改过」
- **工作区忽略清单**：目录名规范化、官方清单完整且全部落入忽略目录才抵消、清单截断或混入普通文件时保守提醒、`annals_ignore` 四个 action（`scan` / `list` / `add` / `remove`）、已移除动作报错、旧字段清理、初始化报告提示

`build-index.test.mjs` 覆盖：代码围栏屏蔽（含未闭合）、编号写法不规范（全角数字/顿号/缺空格）的 FAIL、编号重复/倒序/跳号的文案（删除留下的跳号允许，不再告警）、BOM 剥离、日期不存在、非 UTF-8 WARN、同名目录与只读文件的友好报错、概览加粗变体、行尾 `\r\r\n` 收敛、幂等、默认 100 条窗口与 `--max-entries`/`--all` 的边界，以及 A/B 两种脚本位置。`id-immutable.test.mjs` 覆盖：id 冻结、头部路径引用转已存 id、头部悬空清理与正文不改、W14 重复 id、FAIL 时跳过清理、水位只增、删除不补号、失效正文链接与迁移保留 id。`e2e-sandbox.test.mjs` 另覆盖界面编辑路径：`updateLogEntry` / `deleteLogEntry` 重建当天文本、删除后不补号且保留 id、水位与头部引用清理、历史缺文件日期新建和失败回滚。

---

## 日志格式的机械定义在哪

**在 `日志\_生成器\build-index.mjs`（旧扁平 `日志\build-index.mjs` 也认），不在这份文档里**。

它是执行者：跑一遍就知道对不对，不用在文档里抄一遍正则。`log-parse.mjs` 里那些正则是唯一真源：

```js
export const DATE_TITLE = /^\s*#\s+(\d{4}-\d{2}-\d{2})\s*$/;
export const ENTRY = /^(\d+)\.\s+(?:\[[a-z][a-z0-9-]*=[^\]]*\]\s*)*\*\*(.+?)\*\*\s*$/;
export const TIER_A_MAX = 600;
export const TIER_B_MAX = 1500;
export const BLANK_OK = new Set(['date→entry', 'entry→body', 'body→item', 'body→entry', 'item→entry']);
```

`BLANK_OK` 那五个就是「空行只允许在这 5 处」的机器可读版本 —— **既查「只允许」也查「必须有」**，两件事都查。

写作规矩本身在 `assets/annals.md`（技能正文）里，运行时注册成 `annals` 技能。


---

## 0.9 v2 布局与迁移

### 版本谱系：v1 / v2 / v3 是「三代」，不是两条平行轴

按发布版本切「三代」，每代的「文件布局 + 条目写法」一起定（不拆成两条平行轴）：

| 代 | 对应版本 | 文件布局 | 条目写法 |
|---|---|---|---|
| **v1**（早期） | 0.8.1 之前 | 扁平 `日志\YYYY-MM-DD.md` | 内联 `N. **标题** —— 正文`：正文用破折号黏在标题同一行，无独立正文段、无 `正文：`、不管缩进/空行 |
| **v2** | **0.8.1** | 扁平 `日志\YYYY-MM-DD.md`（生成器在 `日志\build-index.mjs`） | 三行：`N. [time=][tier=] **标题**` / 空行 / `正文：…`，严格缩进与空行校验 |
| **v3** | **0.9.0 起** | 按月 `日志\YYYY-MM\YYYY-MM-DD.md` + `.annals-version.json`，生成器在 `日志\_生成器\` | `[fmt=v3]` + 标题独立成行 + 自由 Markdown 正文（不要求 `正文：`、不校验缩进/空行） |

三点容易混的地方：

- **v2→v3 布局和条目都变了**：布局从扁平换到按月（`scripts/migrate-layout.js`），条目从三行换成自由正文（`scripts/migrate-v2-to-v3.mjs`）。0.8.1→0.9.0 一键 `scripts/upgrade-0.9.mjs` 就是顺序做这两段，各自幂等。
- **`scripts/migrate-layout.js` 只搬布局 + 补/冻 id + 建水位 + 改锚点，不改条目写法**；条目改写是 `scripts/migrate-v2-to-v3.mjs`。
- **v1 条目今天读不了**：`log-parse.mjs` 只有 v2/v3 两个分支，没有 v1；旧内联正文会被判「标题后又写内容」。没有 v1→v2 条目的自动迁移器——改条目写法是重排文本、答案不唯一。

> 命名提示：代码/脚本内部把「按月布局」记作 **v2 布局**（`SCHEMA_VERSION=2`、`.annals-version.json` 的 `schema: 2`）——那是历史命名，指的是本文的 **v3** 布局。下文实现细节里出现的「v2 布局 / 存在即 v2」都按这个对应关系读。



- 正文：`日志\YYYY-MM\YYYY-MM-DD.md`（按月子目录）；解析与索引双读扁平 `日志\YYYY-MM-DD.md` 与按月两种。
- 写入侧（`annals_write`/`annals_init`）一律写按月布局（**严写**）；仅当同一日期的旧扁平文件已存在时沿用该文件，避免同一天拆成两份。读取/检索侧继续双读扁平与按月（**宽查**）。
- 系统件：`日志\_生成器\build-index.mjs`、`日志\_生成器\log-parse.mjs`；导航件 `日志\_日志索引.md`、`日志\_项目词表.md` 留在日志目录根。生成器自识别：SELF_DIR 名为 `_生成器` 且父目录为 `日志` 时 LOG_DIR 取其父。
- 版本戳 `日志\.annals-version.json`（存在即 v2）。`isV2Workspace/logFileRel/logFileAbs/generatorRelF/generatorRelB`（`lib/core/paths.js`）据此切换读写；`loadLogs`（lib/query.js）递归双读，兼容扁平与按月两种日志路径。
- 迁移：`scripts/migrate-layout.js`（planMigration 只读 / applyMigration 事务回滚）+ `scripts/annals-migrate.mjs`（默认 dry-run，`--apply` 落盘；路径变长致档位超限时最小档位调和，其余 FAIL 整体回滚）。
- v2→v3 条目迁移（2026-12 结构层收尾）：`scripts/migrate-v2-to-v3.mjs`，零依赖、正则内冻、默认 dry-run、默认不备份（`--backup` 才备份；git 仓靠 git 撤销）、幂等。把 v2 条目改成 `[fmt=v3]`+标题独立行+去「正文：」前缀，按 v3 口径重算档位（只降不升）。runtime 仍双读，本脚本是「想彻底收敛到 v3」的可选工具，不跑也照常读 v2。
- 0.8.1→0.9.0 一键：`scripts/upgrade-0.9.mjs` 顺序调 `scripts/migrate-layout.js`（布局）再 spawn `scripts/migrate-v2-to-v3.mjs`（条目），默认 dry-run、`--apply` 落盘，两段各自幂等。`package.json` 的 `files` 已含 `scripts`，迁移脚本随包发布，`pnpm migrate:0.9` 即可。
- 字段：`[id=]` 创建时一次性随机分配的稳定标识（64 位 CSPRNG → 16 位小写十六进制；存量 6–16 位合法 id 全部冻结；旧条目可缺省），位置固定在编号之后、`[time=]` 之前（`N. [id=…] [time=…][tier=…][project=…][fmt=v3][type=…][session=…]`；v3 的 `**标题**` 另起下一行，v2 存量标题与字段同行）。生成器绝不重算 id、不连坐改引用；非法形状 W06 只 WARN、重复 id W14 只 WARN 且两条都原样保留。方括号字段注册表 `{time,tier,project,id,fmt,session,type}` + 多值键 `{type,ref,supersedes}`（同名聚合为列表），未知字段 WARN 不再静默。`session` 只写根会话 id，旧条目缺省为空；界面「本会话」按它筛选。`type` 取 `发现`/`决策`/`避坑`/`交付`（可多选，重复方括号 `[type=发现][type=决策]`，定义见系统提示「日志系统」一节）；`annals_write` 工具层必填、界面新建必填，`build-index` 只校验写了 `type` 的条目（非法值 E45），缺 `type` 的老条目放行。
- v3 条目（2026-12 结构层改造，新建默认）：条目行带 `[fmt=v3]`，标题独立成行（条目行与 `**标题**` 之间空一行），其后到下一个条目之间是自由 Markdown 正文 —— 不要求 `正文：` 前缀、不校验子项缩进/空行位置/行种类。存量 v2（有 `正文：`）仍严格校验；两套按条目是否带 `[fmt=v3]` 自动识别、双读，`chars` 同口径。实现点：build-index 的 v3 分支、log-parse `parseLog` 的 v3 兜底、`query.loadLogs` 的 v3 body。
- ref/supersedes 关系消费（2026-12-09）：`log-parse.parseLog`/`query.loadLogs`/build-index 均用 `collectFields` 收进 entry 的 `ref[]`/`supersedes[]`；`annals_query` 的渲染按 hex id 折叠出 `引用`/`被引用`/`取代`/`被取代` 关系，`annals_read` 按 id 展开完整条目并显示全部关系；build-index 索引条目行尾加 `↪n`/`⟲n`。头部路径引用只认指向本工作区 `日志\` 目录的路径写法，解析为目标**已存** id（目标无 id 保留路径，外部路径与其它写法不转 id、不参与悬空清理）；全库解析无错误且默认语义修复时，自动清理头部指向已删条目的 `ref`/`supersedes`（`--no-fix` / `--no-fix-semantic` / `--explain` 只发 W13 不写）。W14 报重复 id、不自动修。
- 条号与水位（2026-12-31）：删除后不补号、不重编号，`日志\.annals-seq.json` 记录 `{version:1, days:{'YYYY-MM-DD':{next:N}}}`，只增不减；`writeLogEntry` 取 `max(水位.next, 现有最后号+1)`，删除前必须先把水位抬到被删号之后，生成器默认修复成功时同步。它是号码水位，不是墓碑，不存删掉的条目内容，也不参与任何引用解析。
