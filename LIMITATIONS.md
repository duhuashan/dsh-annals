# 内部实现：每一处「为什么不那么做」

这份文档记的是**实现层面的边界与取舍** —— 每条都是踩过坑之后定下来的，改动前请先读完对应那条。

面向使用者的边界（装了会撞上什么）在 [README.md](README.md#已知边界)；整体结构在 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 一、提醒引擎：官方清单为基础，补漏为选项

### 1. 「日志写没写」靠 mtime，不认命令写法

轮首（`turn/start`）给工作区内所有日期日志文件拍一张 `日期 → {mtimeMs, size}` 表（`snapshotLogStamps`，按月与扁平布局都扫），轮尾重拍一次。用 `logWroteInRange` 检查 `[轮首日期, 轮尾当天]` 区间内有没有任一日期新建、改动或被删，有就算写过。这样跨零点后写次日日志也能认出来；只改更早日期旧日志不算（不会冒充本轮写了日志）。

**好处是写法无关**：`Set-Content`、`[System.IO.File]::WriteAllText`、`>>`、Node 的 `appendFileSync` 一视同仁；且能抓住「写了又还原」（内容一致但 mtime 变了）。

**代价是判据是「动过」而非「动了内容」** —— 用编辑器打开再原样保存也算。

**另有一条副作用是想要的行为**：读取日志不改 mtime，所以「命令里提到日志路径但只是 `Get-Content`」不会被误判成写过。

官方摘要 `files` 命中 `LOG_PATH_RE` 也算写过；`tool/call` 看到的结构化文件工具路径仍补记 `wroteLog`。这三路都是「写过」的并集，只影响是否重复催写，不参与文件变化判定。

**索引新鲜度提醒已删除（2026-12-25）**：`annals_write` 写入时总跑生成器校验，手工写日志忘跑索引是边缘场景，不再保留 `isIndexStale` 判定、`logDirty` 粘性状态、`remindedIndex` 与对应提醒文案。手工写日志后请自己运行 `node 日志\_生成器\build-index.mjs`。

### 2. 「改没改文件」交给官方 workspaceChanges，不再自己拍整区快照

基础层唯一认的文件变化是 DSH 宿主 `workspaceChanges` 对**本轮**给出的摘要：`summary.total > 0` 就是有改动。annals 不再在轮首/轮尾扫描整个工作区，自建快照和配套的自动发现纯函数已删除。

**为什么**：官方在 git 工作区用轮首/轮尾快照，仓库内一切来源的改动都能看到（包括 shell、脚本、第三方工具）；仓库外的文件工具写入也经过 `fs/*-intent` 捕获。它比自建目录扫描更全，也不再需要 annals 在大仓库里每轮遍历 2 万文件。

**代价/盲区**：

1. 官方看不到的写入 annals 基础层也看不到：仓库外的纯 shell / 脚本 / 第三方工具直接写文件、gitignored 文件、非 git 工作区的 shell 写。要补这些只能显式打开 `supplement`。
2. 官方摘要的 `files` 最多列配置的 `maxFiles`（默认 500）个，但 `total` 是全量。因此 `total > 0 && files.length === 0` 仍按「改了」处理。
3. 官方的覆盖范围由宿主版本决定，升级 DSH 可能改变行为；annals 不假设其内部实现，只消费其公开 `summary` 与 `workspace/changes` 事件。

### 3. 官方摘要三态：不能在「还没算完」时下结论

`officialChanges` 返回 `{ available, recorded, total, files }`：

- `available: false`：服务缺失或接口不完整。
- `available: true, recorded: false`：服务在但没有本轮 `workspace/changes` 事件，或 summary 还没就绪。
- `available: true, recorded: true`：拿到摘要。

`agent/turn-stopping` 是串行监听，Cordis 按注册顺序逐个 `await`；官方也在自己的监听里追加事件，而且先 append 事件、后 `records.set`。annals 先跑时看不到摘要，不能把「还没算」当作「没改」。因此遇到 `available && !recorded` 会记下 `pendingTurn` / `pendingAgent`；`session/event` 收到同轮 `workspace/changes` 后 `queueMicrotask`，等同步的 append 与 `records.set` 都完成再调 `evaluateReminder` 重判。`turn/end` 或下一轮 `turn/start` 清掉 pending，`reminded` 保证最多一次提醒。

> 没有 `workspace/changes` 事件的轮次（正常零改动）不补偿；不会凭空猜摘要。

### 4. 官方服务缺失或读取异常都只告警一次，不静默退回自建快照

`ctx.get('workspaceChanges')` 拿不到、接口不完整，或 `snapshotEvents` / `summary` 抛错、返回非数组、摘要缺失时，基础文件提醒停用；每个插件实例第一次遇到时写一条 `logger.warn`，之后静默。读取异常不会伪装成「本轮没改」，也不会卡在 pending；本轮仍靠 `present` 与 `supplement`。`present` 不依赖官方服务；`supplement` 的 shell 补漏也不依赖它。

**为什么不退回旧快照**：旧快照已被证明覆盖不全且易误报；同时维护两套「改没改」判据会让行为随宿主版本分叉。宁可明确告警、功能降级，也不假装照常工作。

### 5. `present` 是独立的第二条基础事实

`session/event` 收到 `deliverables/presented` 且 `files.length > 0`、轮次匹配，就记本轮 `presented`；轮尾若实时状态没收到（插件在轮中途加载），再从 `session.snapshotEvents()` 查一次当前轮兜底。它不依赖官方文件清单，也不受工作区边界限制，覆盖「只交付已有成品、文件没新改」的情形。空文件列表或别轮事件不算；只有 `presented` 而无文件变化时用单独的文案。

### 6. 忽略清单只对完整的官方文件列表生效

用户通过 `annals_ignore` 把目录加入 `日志\annals.json` 的 `ignoreDirs` 后，收尾判定仍会看官方 `files`：只有 `files.length >= total`（列表未截断）且其中**每个**路径都落在忽略目录内，才把 `total > 0` 抵消。`files` 被截断时无法证明所有变化都被忽略，宁可提醒。`files` 为空而 `total > 0` 同样不会抵消。

**代价**：忽略目录里一次改超过 `maxFiles` 个文件，会被按「可能有别处改动」保守提醒；这个场景下用户得再忽略一次或关掉提醒。旧版用自建快照可以精确跳过整棵目录，但新基础层不再扫描工作区，无法补这个精度。

### 7. 高级补漏：不在工具名白名单，在 `tools/pre-execute` 收路径候选

`supplement: true` 时才挂观察：`ctx.on('tools/pre-execute', (exec, next) => ...)` 是共享 waterfall，顶层调用、PTC 嵌套调用和第三方工具（`ops_bash` 等）都经过；handler 必须在任何情况下 `return next()`，异常只写 debug log，不能挡工具执行。

只采样本机（`exec.host === undefined`）且 `exec.agent?.session` 存在的调用；从 `exec.arguments` 取 `command ?? cmd ?? script`（非空字符串），因此不需要维护 shell 工具名单。这里只做一件事：对 `collectShellPaths(command)` 抽出的绝对路径在首次出现时拍 `pathStamps`（同一路径不覆盖）。**不再判断命令像不像写盘，也不再从命令文本猜环境变更。**

**盲点**：命令参数里没有目标路径的脚本写（`python gen.py`、只传 `script_path`）看不到；路径放在 shell/脚本变量里不展开；远端 host 不采样。它是补官方盲区的启发式，不是第二套精确监控。

同一个 `tools/pre-execute` 事件上还挂着 `tool-observer`：只要 `enabled && reminder`，就对任意本机工具按 `exec.name` 记本轮调用次数（`host` 非空的不记，按 callId 去重），顶层与 PTC 嵌套调用都过这个入口。它只给提醒文案提供「本轮调用过什么工具」的线索，**不参与要不要提醒的判定，也不把工具和文件改动做归因**；因此这里没有工具名白名单，也不要求 `supplement` 打开。

### 8. 点名路径比对只投赞成票，且只在首次出现时拍基准

`pathStampsChangedPaths` 返回的是一组真正变化的具体路径；空数组只意味着「盯的那几处没动」，别处一概没看。拿它否决官方摘要，等于把「我没查」当成「没发生」。因此空数组直接丢掉，只有非空的变化路径参与补漏，同时作为提醒里的候选路径线索。

同一路径被同一轮多条命令先后点到时，后一条不重拍 —— 否则「第一枪改了、第二枪只是读」会把基准改写成「改过之后」，轮尾比对成了自己跟自己比，改动凭空消失。基准存在 `state.pathStamps`，跨 `tools/pre-execute` 累积到轮尾，轮切清空。只读命令也会拍基准，但没变就没有赞成票，不会催。

### 9. 点名路径上限、临时目录与宿主常写路径的豁免

`PATH_STAMP_LIMIT = 32`：防 `find C:\ -name x` 这种把整台机器写进命令串的形态。`extractAbsolutePaths` 认 Windows 反斜杠/正斜杠盘符（`C:\x`、`C:/x`）、MSYS `/c/...`（归一成 `C:\...`）与 POSIX 绝对路径；不认相对路径和 `~`（要靠 cwd/用户解析，工作区外说不清）。临时根（`D:\Temp`、`os.tmpdir()` 等）按**目录边界**过滤：`D:\Temp\x` 算临时，`D:\Tempest\x` 不算；临时根里的路径不盯，写临时文件本来就不算改工作区。盘符根（`C:\`）和 POSIX 根 `/` 同样丢掉。here-string（`@'…'@`）正文里的路径指数据正文，不是命令操作数，也会剥掉。

`.dsh\sessions`、`.dsh\logs`、`.dsh\storages`、`.dsh\attachments` 四棵子树（含目录本身）以及家目录、`.dsh` 本身等过宽目标也被排除：宿主每步都在写会话记录，只要读过它就能把点名比对变成必然的「改过」。代价是：真的通过命令改这些宿主目录里的文件，这条证据看不到（官方摘要或 `present` 仍在）。

**仍会漏的形状**：带空格的路径会被按空格截断；变量拼接后的路径不展开；命令只写了临时路径而脚本又写别处时看不到。这些不靠加关键词补，宁可漏一票也不制造误报。

### 10. 会话级暂停：不改工具表，只挡写入与提醒

用户点会话标题栏的小本子图标即暂停当前 session。忽略清单和会话暂停表合并在 `日志\annals.json`（version 2）：`{ "version": 2, "ignoreDirs": [...], "muted": { "<sessionId>": "<ISO 时间>" } }`；启用状态仍在 `日志\log-system.json`。两边的写入都保留另一半字段。`evaluateReminder` 开头读 `isSessionMuted`，命中就 return；`annals_write.execute` 在 `writeLogEntry` 前拒绝且不落盘；`annals_query` / `annals_links` / `annals_init` / probe 不受影响。按 session id 隔离：另一个会话、重开 DSH 后同一 session 都按自己的键判断；子代理有自己的 session，不继承父会话静音。

**为什么不从工具表里删掉 `annals_write`**：工具 schema 是请求前缀的一部分，某个会话突然少一个工具会让前缀缓存从该位置失效。所以按钮只改持久状态和界面，工具数、描述、系统提示都不动。代价是模型仍可能看到 `annals_write` 并调用它；此时它拿到明确错误而不是成功。

**状态文件**：文件缺失/损坏按「未暂停」fail-open，避免坏文件把写日志锁死；但写回拒绝覆盖损坏文件，保留现场供修。无 TTL；关闭开关只删这个 session 的键，不碰忽略清单。插件卸载不会监听或挂 UI 残留，文件留在工作区，重新装回后沿用；想全部清掉可删 `日志\annals.json` 的 `muted` 字段（删整个文件会连忽略清单一并删掉）。Web 按钮在 `enabled` / `writeTool` 关闭或 session 解析不到工作区时隐藏；直接 POST 仍由服务端 `writeAvailable` 与会话归属校验兜底。

### 11. 命令关键词猜法已删除（2026-12-25）

旧版在 `supplement` 下用 `looksLikeShellWrite(command)` 把命令文本猜成「疑似写盘」，再叠 `isEnvMutation(command)` 猜「是否改了 DSH 环境」。这两套已整体删除，当前代码里没有 shell 关键词、工具名白名单或环境路径正则分支；不在文档里保留它们的判定表。

**为什么删**：命令关键词永远认不全写法（脚本内部、`script_path`、变量拼接、UI 设置写入都漏），又容易误认只读命令；把「环境」缩成几条 `.dsh` 子路径/命令行字面量也不符合当前实例的真实环境文件布局。现在改由路径戳（第 7–9 条）和环境文件快照（第 12 条）两种文件事实回答，删掉猜词这一票，少一类不可证明的证据。

历史误报（`echo "==== form 枚举定义 ===="` 中的 `form`、`2>&1` 中的 `>`、here-string 正文里的指令词、只碰 `D:\Temp` 的命令等）和对应的关键词例外都不再是运行时行为；新增覆盖应写「某个文件真的变了/没变」的用例，不要恢复关键词例外。

### 12. 环境文件观察：当前实例的白名单，不是全 home 监控

环境变更提醒在 `supplement && envReminder` 时工作：`turn/start` 调 `resolveEnvScope(process.env)` 得到范围并拍 `snapshotEnvSurface`，轮尾提醒判定时重拍，由 `envSurfaceChangedPaths` 给出实际变化路径（`envSurfaceChangedSince` 仍作布尔封装），缓存为 `envChanged` 与 `envChangedPaths`。只有 `!wroteLog`、本轮未提醒且 `envReminder` 开时发一条 **6a-env** 专用文案，变化路径也列在提醒的线索里；同一轮文件提醒优先，发送时同时写入 `reminded` / `envReminded`，官方摘要晚到重判不会发第二条。

**范围怎么定**（`lib/core/env-surface.js`）：

- home：非空 `DSH_HOME`，否则 `homedir()/.dsh`。不读取显式配置覆盖或更多 home 解析优先级；运行时环境没给对，就观察不到那个 home。
- profile：非空 `DSH_PROFILE_DIR`（必须是绝对路径）；否则仅当 `DSH_PROFILE` 是安全单段名时推导 `<home>/profiles/<name>`。没有 profile 的启动方式只观察 home 的 `cordis.patch.yml`。
- 固定文件（`mtimeMs` 或 `size` 变化都算）：当前 profile 的 `cordis.patch.yml`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`compatibility.json`，以及 home 的 `cordis.patch.yml`。
- 本地插件源码：只从 profile `package.json` 的 dependencies 里挑 `link:` / `file:` 指向的本地目录（相对路径按 profile 目录解析），不发现 tarball 或 registry 包；目录清单来自官方 profile 清单，`local-plugins` 不是被写死的目录名。

**明确不看**：`sessions`、`logs`、`cache`、`storages`、`attachments`、`.credentials.yaml`、`.env`、`AGENTS.md`、技能目录、`~/.agents`、`%APPDATA%\DSH`、其他 profile/home、`node_modules`、`.git`；本地源码树递归时整棵跳过 `.git/.hg/.svn/node_modules/.cache`，不跟随符号链接。这样不会因为会话日志、缓存、storages 频写而每轮都催，也不读取凭据内容。

**代价与盲区**：

1. 只观察当前进程解析到的 home/profile，其他隔离 home、其他 profile、另一个 Windows 用户、启动器数据目录都不在范围；`envChanged=true` 只代表当前实例这份白名单里真的变了。
2. 文件布局绑定当前实测的 DSH 0.3 / 0.4 的 profile 清单结构；升级 DSH 若改目录/依赖写法，需要维护 `ENV_PROFILE_FILES` 或发现逻辑，否则会漏。无官方保留的 `local-plugins` 假设。
3. 每棵源码树最多 5000 个文件、最多发现 64 个本地目录；超限或读不了的树整棵标 `unreliable` 并整棵不比较（不会拿半张表说变了），因此大插件仓/超大目录会漏，避免整盘遍历。
4. 只看轮首到轮尾之间的磁盘变化：轮中后才加载插件没有轮首基准；纯内存设置未落盘、外部服务状态、同一 mtime/size 的原样重写不算；`node_modules` 内手改、symlink 指向目标的变化不保证捕获。装/卸插件通常命中 `package.json`/`pnpm-lock.yaml`，改 `link:` 本地源码命中源码树，这两类主场景有专门离线用例。
5. 环境快照与路径戳不并入 `changedByFiles`；同一轮只发一条提醒。若用户只开了 `supplement` 关了 `envReminder`，不拍环境快照也不提示。`enabled` 为假时整条链路不注册。

---

## 二、初始化与沙箱

### 13. 初始化写入按会话沙箱策略解析

插件直调 `ctx.fs.writeText` 时传 `sandboxPolicy.resolve({session})` 的策略；省略的话 fs-sandbox 后端会退回默认 `workspace-write` + 进程 cwd，在「打开的其他目录工作区」里初始化会被拒（`file access denied under workspace-write mode`）。已实测并修复。

### 14. 初始化不在工作区根创建文件

只写 `日志\` 目录：`log-system.json`、`annals.json`、`.gitignore`、生成器、日志与系统资产备份都在里面。旧 `.dsh\annals.json` / `.dsh\annals-sessions.json` / `.dsh\log-system.json` / `.dsh\annals-asset-backups\` 与工作区根 `_日志索引.md` 由 `ensureWorkspaceLayout` 在读取路径时迁入 `日志\`：先写并校验新文件，再删旧文件；新配置已存在时以新文件为准，不合并也不覆盖。

生成器 `build-index.mjs` 用**脚本自身位置**当锚点：只认 `<工作区>\日志\_生成器\build-index.mjs`（v0.9 按月布局）、旧扁平 `<工作区>\日志\build-index.mjs`、或放在工作区根，三选一，被挪到别处会明确报错退出，不会把索引写到某个碰巧有 `日志\` 的目录。生成物是 `日志\_日志索引.md`。

**注意**：位置校验的实际判据是「自己所在目录」或「自己的 `日志\` 子目录」里有 `.md` 文件 —— 若把脚本复制到一个同时也有 `日志\` 子目录的无关路径下，它会把那里当成独立工作区正常生成。后者在语义上是合法的（子目录确实可以是另一个工作区），所以只加了一条「祖先目录下也有 `日志\`」的 WARN 提示，不阻断。

### 15. 初始化里的 `git init` 同样按会话沙箱策略执行

`ctx.shell.resolve` 不传 `sandboxPolicy` 时，`dsh-pwsh-sandbox` 会退回默认 `workspace-write` 并尝试 ACL 沙箱；本机 ACL 后端初始化失败（`windows-acl-run: AclSandbox init failed`），`git init` 被拒。

**修复**：`runShell` 把同一个会话策略传给 `shell.resolve`。

---

## 三、注册与宿主契约

### 16. 技能注册必须带 `source`

`ctx.skills.register()` 的 `validateRuntimeSkill` 不查 `source`，但 skill 工具加载时 `skills.get()` 会 `validateDefinition`，缺 `source` 抛：

```
loaded skill "annals" source must be a string
```

已补 `source: 'dsh-annals'`。

### 17. GUI 开关页与标题栏按钮来自 client 半

插件在 `package.json` 声明 `dsh.client.platform: "web"` 并导出 `./client`，宿主把它编进浏览器入口图（`/plugins` 路由，`window.__DSH_BOOT__` 里能看到 `dsh-annals` 条目）。

**非 web profile 没有这一页**，只能改 `cordis.patch.yml`。设置页分「日志设置」「人设」两个 tab，共露 `enabled`、`supplement`、`probe`、`memo`、`persona`、`personaPreset`、`personaCustoms` 七个控件；其余十个字段走 YAML。Web 端还在 `conversation.session.header.utilities` 注册一个 `annals-mute` 小本子按钮，只做「暂停/恢复当前 session」；它不占配置字段，也不进设置页。会话里的 annals 日志视图另有 **日志 / 检索 / 概览** 三页签，`memo` 开启时顶栏多一个「备忘录」页签（没有范围切换、不显示「＋ 写日志」）；日志和检索可切「本会话 / 全部」；v3 条目可在界面追加、改标题/正文/子项/项目键、删除。改写走 `POST /annals/api/entry`（`create` / `update` / `delete`）并沿用生成器校验与日志仓提交，`/annals/api/mute` 仍是独立的暂停开关。`editAvailable` 由 annals 总开关决定；关掉后界面编辑入口和 `/annals/api/entry` 都返回不可用，其余读路由保留。新建只在所选日期末尾追加；删条只支持 v3，补号与机器引用修复交给生成器，正文手写的「第 N 条」不改；`[session=]` 只对新条目生效，旧条目没有会话归属。

### 18. `annals_write` 只做机械那半

工具算编号、拼骨架、写 CRLF、按需刷新系统资产（用户改过的旧稿先备份），跑 `node 日志\_生成器\build-index.mjs`，非 0 就回滚这条。它**不判断该不该记**；`commit` 默认 true：日志目录是独立 git 仓时提交仓内全部待提交改动（包括生成器自动修复和索引），在主仓里时只提交当天日志文件；`commit:false` 可关。`tier` 传了就必须与实测档位一致，不一致直接抛错、不落盘。前提是日志系统已初始化（`日志\_生成器\build-index.mjs` 存在，旧扁平 `日志\build-index.mjs` 也认），否则报错；宿主没有 `node` 时生成器跑不起来，同样回滚。

---

## 四、自指误报与忽略目录的边界

默认基础层不再由 annals 扫描整个工作区：`workspaceChanges` 的摘要来自宿主的 git / 文件工具记录，`probe` 和 `annals_ignore` 自己用 Node 写状态文件不产生工具调用，也就不会把「调一次工具」算成「改了工作区」。

（旧版曾整区拍快照，所以必须把 `STATE_FILE`、`日志/annals-probe.jsonl`、`日志/annals.json` 从快照里剔掉；0.11 起自建快照、旧自动发现和这些排除表一并删除。离线测试只在 mock 里保留一个最小的树快照夹具来模拟官方摘要。）

**忽略目录不是沙箱**：`ignoreDirs` 在基础层只作用于官方摘要 —— 仅当 `files` 完整且每个路径都在忽略目录内，才抵消本轮官方 `total > 0`。它不阻止任何进程写入；文件清单被截断、混入其他路径、或者 `supplement` 下 shell 命令点名了忽略目录时，仍可能提醒。它的语义是「不要只因为它在变就催」，不是从所有判断里抹掉。

配置读不懂（JSON 损坏）时按空清单处理并在 `annals_ignore list` 里提示；不阻断提醒，但写回拒绝覆盖损坏文件。

---

## 五、检索的两处已知局限

### 短语加成够不到「标题里一个词都不含」的条目

`PHRASE_BONUS = 0.5` 虽然给得最高，但两阶段检索先扫标题，标题命中够 `TITLE_HIT_ENOUGH = 3` 条就不再进正文 —— 而短语信号只在打分阶段产出。所以一条标题里一个查询词都不含的日志，即使正文原样抄着整句查询，也拿不到这个加成。

### 日志正文抄了查询原文会反噬检索

那会改写下一次查询里每个 token 的 idf，把失败记录自身顶成第一名。

实测现象：给第 14 条日志写了「重启插件」四个字，这个短语在库里出现 1 次，idf 从 0 跳到满值 1.0。所以覆盖率的分母不能用「词条 idf 之和」，得用查询本身的字符数（详见 [ARCHITECTURE.md](ARCHITECTURE.md#覆盖率分母是查询串的字符数)）。

---

## 六、备忘录的边界

### 备忘录只给人看，不接任何 AI 入口

备忘录不注册工具、不注入系统提示、不参与提醒，也不进检索、概览、日志索引与 `loadLogs`；一条备忘忘了也就忘了，这是「不承诺提醒、不强制整理」的代价。它与 annals 总开关 `enabled` 互不株连，只受自己的 profile 级开关 `memo` 控制；开关关掉时页签隐藏、`/annals/api/memos` 返回 409，已存在的 `日志\备忘录.md` 不删不改。

### 文件格式与损坏保护

`日志\备忘录.md` 的条目以 `## YYYY-MM-DD HH:mm:ss` 分节，正文是自由文本，CRLF 落盘。写路径对整份文件做严格解析：任何一段不合格式（坏日期、重复时间、空条目、标题前杂物）都会让新建/编辑/删除整次拒绝，不会悄悄覆盖手工改坏的文件；读取时同样报错并返回 500。新建时若当前秒已被占用，时间自动递增一秒（同秒连记不会撞）。单条正文上限 20000 字符；正文里不允许出现外形像条目时间的行（`## 年-月-日 时:分:秒`），否则会破坏分节。编辑保留原时间不变。

### 提交范围与失败

每次增/改/删后尝试 git 提交：独立日志仓（`日志\.git`）里只 `git add -- 备忘录.md` 并 `git commit -- 备忘录.md`，不会带上日志仓里其它未提交改动；主仓模式只提交 `日志/备忘录.md`。没有 git、没有提交身份或 commit 失败时，内容已经落盘，接口返回 `commit.ok:false` 和错误文本，不回滚——与 `annals_write` 的「生成器失败才回滚」不同，备忘录没有生成器校验这一层，git 只是尽力记一笔。文件里同时有多条备忘时，只有改到的那一次提交会随当前文件内容一起提交。

---

> 出链的两处已知代价（截断带空格路径、不校验失效）**只在 [README.md 的「已知边界」](README.md#已知边界) 里写一次**，这里不重复 —— 它们是使用者会撞上的现象，不是要改代码才会遇到的内部问题。
