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

基础层唯一认的文件变化是 DSH 宿主 `workspaceChanges` 对**本轮**给出的摘要：`summary.total > 0` 就是有改动。annals 不再在轮首/轮尾扫描整个工作区（`snapshotWorkspaceStamp` 等纯函数仅留给离线测试模拟官方摘要和旧纯函数测试，不在提醒热路径上）。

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

### 4. 官方服务缺失只告警一次，不静默退回自建快照

`ctx.get('workspaceChanges')` 拿不到或没有 `summary` 时，基础文件提醒停用；每个插件实例第一次遇到时写一条 `logger.warn`，之后静默。`present` 不依赖它；`supplement` 的 shell 补漏也不依赖它。

**为什么不退回旧快照**：旧快照已被证明覆盖不全且易误报；同时维护两套「改没改」判据会让行为随宿主版本分叉。宁可明确告警、功能降级，也不假装照常工作。

### 5. `present` 是独立的第二条基础事实

`session/event` 收到 `deliverables/presented` 且 `files.length > 0`、轮次匹配，就记本轮 `presented`；轮尾若实时状态没收到（插件在轮中途加载），再从 `session.snapshotEvents()` 查一次当前轮兜底。它不依赖官方文件清单，也不受工作区边界限制，覆盖「只交付已有成品、文件没新改」的情形。空文件列表或别轮事件不算；只有 `presented` 而无文件变化时用单独的文案。

### 6. 忽略清单只对完整的官方文件列表生效

用户通过 `annals_ignore` 把目录加入 `.dsh\annals.json` 的 `ignoreDirs` 后，收尾判定仍会看官方 `files`：只有 `files.length >= total`（列表未截断）且其中**每个**路径都落在忽略目录内，才把 `total > 0` 抵消。`files` 被截断时无法证明所有变化都被忽略，宁可提醒。`files` 为空而 `total > 0` 同样不会抵消。

**代价**：忽略目录里一次改超过 `maxFiles` 个文件，会被按「可能有别处改动」保守提醒；这个场景下用户得再忽略一次或关掉提醒。旧版用自建快照可以精确跳过整棵目录，但新基础层不再扫描工作区，无法补这个精度。

### 7. 高级补漏：不在工具名白名单，在 `tools/pre-execute` 看参数

`supplement: true` 时才挂观察：`ctx.on('tools/pre-execute', (exec, next) => ...)` 是共享 waterfall，顶层调用、PTC 嵌套调用和第三方工具（`ops_bash` 等）都经过；handler 必须在任何情况下 `return next()`，异常只写 debug log，不能挡工具执行。

只采样本机（`exec.host === undefined`）且 `exec.agent?.session` 存在的调用；从 `exec.arguments` 取 `command ?? cmd ?? script`（非空字符串），因此不需要维护 shell 工具名单。路径基准在命令真正执行前拍，关键词判定也在这里做：

- `looksLikeShellWrite(command)` 为真 → `state.shellSuspect = true`；同时 `isEnvMutation(command)` 才置 `state.envWrite = true`。
- `collectShellPaths(command)` 的路径第一次出现时拍 `pathStamps`（同一路径不覆盖）。
- `supplement: false` 时整个观察不采集，路径/关键词/环境分支都不参与。

**盲点**：脚本内部执行的写文件操作，命令串里看不到；参数不是这三个字段的工具也不会被识别。它只是补官方盲区的启发式，不是第二套精确监控。

### 8. 点名路径比对只投赞成票，且只在首次出现时拍基准

`byPaths` 盯的是一组具体路径；`false` 只意味着「盯的那几处没动」，别处一概没看。拿它否决官方摘要或关键词，等于把「我没查」当成「没发生」。因此 `byPaths === false` 直接丢掉，只有 `true` 参与补漏。

同一路径被同一轮多条命令先后点到时，后一条不重拍 —— 否则「第一枪改了、第二枪只是读」会把基准改写成「改过之后」，轮尾比对成了自己跟自己比，改动凭空消失。基准存在 `state.pathStamps`，跨 `tools/pre-execute` 累积到轮尾，轮切清空。

### 9. 点名路径上限、临时目录与宿主常写路径的豁免

`PATH_STAMP_LIMIT = 32`：防 `find C:\ -name x` 这种把整台机器写进命令串的形态。临时根（`D:\Temp`、`os.tmpdir()` 等）里的路径不盯：写临时文件本来就不算改工作区。盘符根（`C:\`）同样丢掉。here-string（`@'…'@`）正文里的路径也剥掉 —— 那是要写进文件的数据，不是命令的操作数。

`.dsh\sessions`、`.dsh\logs`、`.dsh\storages`、`.dsh\attachments` 四棵子树（含目录本身）以及家目录、`.dsh` 本身等过宽目标也被排除：宿主每步都在写会话记录，只要读过它就能把点名比对变成必然的「改过」。代价是：真的通过命令改这些宿主目录里的文件，这条证据看不到（官方摘要或 `present` 仍在）。

### 10. 用户说「这轮不记日志」时用固定词组匹配，不做语义推断

`SKIP_RE` 认这些：`不用记 / 不要记 / 不记 / 不记录 / 不写日志 / 不记日志 / 不碰日志 / 不动日志 / 别记 / 别写 / 别碰 / 别动 / 跳过日志 / 免记 / 无需记录 / 不需要记录`。

三处负向断言是踩出来的：

- `不记(?!得|录)` 挡「不记得」
- `不记录(?!一下)` 挡「不记录一下的话…请写」
- `别[记写碰动](?!不)` 挡「动不动」（否则「别动不动就改我代码」会被误当成不让碰日志）

**取向是宁可漏压也不误压** —— 漏压只多提醒一次，误压是该提醒时不提醒。

**已知认不出**：`别记录这个错误，改用记忆里的方案`（局部否定会被当成整轮）。这属于正则的表达力上限，不是 bug。

### 11. 关键词补漏只在 `supplement` 下生效，而且只是一票

**默认基础层完全不看命令文本**。开启 `supplement` 后，`looksLikeShellWrite(command)` 为真记 `shellSuspect`；它和路径戳共同补官方看不到的 shell 写盘。只要关键词命中就足以提醒（除非是「纯环境变更」——见下一条的专用文案），不要求先有官方/路径证据，否则 `npm install` 这类没写具体路径的补漏就永远轮不到。

这套判定是猜的。历史误报源包括：

- `echo "==== form 枚举定义 ===="` 里的 `form`（含 `rm `）
- `2>&1` 里的 `>`
- here-string 正文里出现的指令词
- 只碰 `D:\Temp` 的命令

均已单独修掉（`SHELL_WRITE_HINTS` 只收长到不会偶然撞上的词，短词根走 `SHELL_WRITE_RE`），但它终究是启发式。0.5.3 补的 `dsh plugin add|remove|…`、`[System.IO.File]::WriteAllText(...)`、`Invoke-WebRequest … -OutFile`、`git clone`、`npm ci` 也只在 `supplement` 下作为这一票生效。

### 12. 环境变更单开一路提醒，归 `supplement` 管

装/卸插件、改 DSH 配置这类命令写入常落在仓库外（`~/.dsh/profiles`、`$env:DSH_PROFILE_DIR`）；官方 git 快照可能看不到（尤其非 git 或 gitignored 部分），旧的自建快照也抓不到。`supplement` 下 `isEnvMutation(command)` 置 `state.envWrite`，轮尾多一条 **6a-env** 分支：写命令里出现 `dsh plugin add|remove|install|uninstall|update|link|unlink`，或写 `$env:DSH_PROFILE_DIR` / `%DSH_HOME%` / `.dsh\profiles` 等家目录路径，就算改过运行环境。

它**不并入 `changedByFiles`**，与文件改动分开计；同一轮两条提醒互斥（通用文件提醒优先，因为它已经覆盖了「文件也改了」的情形）。**纯环境变更**（只命中关键词、没有官方文件变化或点名路径变化）走 6a-env 专用文案，不让通用「改过文件」提醒抢在前面。只在 `supplement && envReminder` 时生效；`envReminder` 默认 true，但 `supplement` 默认 false。为什么裸 `pnpm add` / `install` 不算，见 [ARCHITECTURE.md](ARCHITECTURE.md#环境变更单开一路6a-env)。

---

## 二、初始化与沙箱

### 13. 初始化写入按会话沙箱策略解析

插件直调 `ctx.fs.writeText` 时传 `sandboxPolicy.resolve({session})` 的策略；省略的话 fs-sandbox 后端会退回默认 `workspace-write` + 进程 cwd，在「打开的其他目录工作区」里初始化会被拒（`file access denied under workspace-write mode`）。已实测并修复。

### 14. 初始化不在工作区根创建文件

只写 `日志\` 与 `.dsh\log-system.json`。

生成器 `build-index.mjs` 用**脚本自身位置**当锚点：只认 `<工作区>\日志\_生成器\build-index.mjs`（v0.9 按月布局）、旧扁平 `<工作区>\日志\build-index.mjs`、或放在工作区根，三选一，被挪到别处会明确报错退出，不会把索引写到某个碰巧有 `日志\` 的目录。生成物是 `_日志索引.md`。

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

### 17. GUI 开关页来自 client 半

插件在 `package.json` 声明 `dsh.client.platform: "web"` 并导出 `./client`，宿主把它编进浏览器入口图（`/plugins` 路由，`window.__DSH_BOOT__` 里能看到 `dsh-annals` 条目）。

**非 web profile 没有这一页**，只能改 `cordis.patch.yml`。设置页分「日志设置」「人设」两个 tab，共露 `enabled`、`supplement`、`probe`、`persona`、`personaPreset`、`personaCustoms` 六个控件；其余十个字段走 YAML。

### 18. `annals_write` 只做机械那半

工具算编号、拼骨架、写 CRLF、跑 `node 日志\_生成器\build-index.mjs`，非 0 就回滚这条。它**不判断该不该记**；写完默认只提交当日这一个文件（`commit:false` 可关）；`tier` 传了就必须与实测档位一致，不一致直接抛错、不落盘。前提是日志系统已初始化（`日志\_生成器\build-index.mjs` 存在，旧扁平 `日志\build-index.mjs` 也认），否则报错；宿主没有 `node` 时生成器跑不起来，同样回滚。

---

## 四、自指误报与忽略目录的边界

默认基础层不再由 annals 扫描整个工作区：`workspaceChanges` 的摘要来自宿主的 git / 文件工具记录，`probe` 和 `annals_ignore` 自己用 Node 写状态文件不产生工具调用，也就不会把「调一次工具」算成「改了工作区」。`OWN_STATE_FILES` 仍留在 `snapshotWorkspaceStamp` / `classifyUnattributed` 这些旧的纯函数和测试辅助里（`lib/core/impl.js`），提醒主链不依赖它。

（旧版曾整区拍快照，所以必须把 `STATE_FILE`、`日志/annals-probe.jsonl`、`.dsh/annals.json` 从快照里剔掉；0.11 起不再需要那样做。）

**忽略目录不是沙箱**：`ignoreDirs` 在基础层只作用于官方摘要 —— 仅当 `files` 完整且每个路径都在忽略目录内，才抵消本轮官方 `total > 0`。它不阻止任何进程写入；文件清单被截断、混入其他路径、或者 `supplement` 下 shell 命令点名了忽略目录时，仍可能提醒。它的语义是「不要只因为它在变就催」，不是从所有判断里抹掉。

配置读不懂（JSON 损坏）时按空清单处理并在 `annals_ignore list` 里提示；不阻断提醒。

---

## 五、检索的两处已知局限

### 短语加成够不到「标题里一个词都不含」的条目

`PHRASE_BONUS = 0.5` 虽然给得最高，但两阶段检索先扫标题，标题命中够 `TITLE_HIT_ENOUGH = 3` 条就不再进正文 —— 而短语信号只在打分阶段产出。所以一条标题里一个查询词都不含的日志，即使正文原样抄着整句查询，也拿不到这个加成。

### 日志正文抄了查询原文会反噬检索

那会改写下一次查询里每个 token 的 idf，把失败记录自身顶成第一名。

实测现象：给第 14 条日志写了「重启插件」四个字，这个短语在库里出现 1 次，idf 从 0 跳到满值 1.0。所以覆盖率的分母不能用「词条 idf 之和」，得用查询本身的字符数（详见 [ARCHITECTURE.md](ARCHITECTURE.md#覆盖率分母是查询串的字符数)）。

---

> 出链的两处已知代价（截断带空格路径、不校验失效）**只在 [README.md 的「已知边界」](README.md#已知边界) 里写一次**，这里不重复 —— 它们是使用者会撞上的现象，不是要改代码才会遇到的内部问题。
