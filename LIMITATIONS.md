# 内部实现：每一处「为什么不那么做」

这份文档记的是**实现层面的边界与取舍** —— 每条都是踩过坑之后定下来的，改动前请先读完对应那条。

面向使用者的边界（装了会撞上什么）在 [README.md](README.md#已知边界)；整体结构在 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 一、提醒引擎：判「改没改文件」

### 1. 「日志写没写」靠 mtime，不认命令写法

轮首（`turn/start`）给今天的日志文件拍一次 `{mtimeMs, size}` 快照，轮尾再拍一次，变了就算写过。

**好处是写法无关**：`Set-Content`、`[System.IO.File]::WriteAllText`、`>>`、Node 的 `appendFileSync` 一视同仁；且能抓住「写了又还原」（内容一致但 mtime 变了）。

**代价是判据是「动过」而非「动了内容」** —— 用编辑器打开再原样保存也算。

**另有一条副作用是想要的行为**：读取日志不改 mtime，所以「命令里提到日志路径但只是 `Get-Content`」不会被误判成写过。

### 2. 「改没改文件」靠工作区快照，不再猜命令行

轮首扫一遍工作区，记下每个文件的 `mtimeMs:size`；轮尾再扫一遍，两张不一样就是改过 —— 一次同时覆盖**改动 / 新建 / 删除**，与命令怎么写完全无关（`echo`、`Set-Content`、`node -e`、here-string 一视同仁）。

**代价**：

1. 「动过」即算改，用编辑器打开再原样保存也算；
2. 大目录（`node_modules` 那种）每次要扫全量，超过 **20000 个文件**会放弃本次判定（`SCAN_FILE_LIMIT`）；`trackOutside` 打开时退回旧关键词逻辑，默认模式只退回结构化文件工具写过的 `state.writtenPaths`，不采信命令关键词；
3. `.git` 目录必须跳过 —— `git status` / `git add` 本身会重写 `.git\index`，不跳会把自己扫成「改过」。

### 3. 文件工具这条路上还有一层路径过滤

`write` / `edit` / `str_replace_editor` 的 `file_path` 是**结构化参数**，可以直接判在不在工作区内；判不了（拿不到 cwd、参数里没路径）一律当成在里面，**宁可多报不要漏报**。

判据细节（`isInsideWorkspace`）：`..` 逃出工作区 → false（比的是 `..` + 分隔符，`.foo` 这种点开头的目录名不会被误伤）；跨盘符 → false。

### 4. 三条独立证据取并集（`trackOutside` 模式）

默认工作区模式（`trackOutside: false`）只取**工作区快照**、**官方清单中经 `isInsideWorkspace` 过滤的工作区内文件**，以及 **`present` 成功交付**；工作区外的官方清单、点名路径、命令关键词都不参与。开启 `trackOutside` 后才回到三条证据（工作区快照 / 官方清单含区外 / 点名路径）取并集。各自看得见什么、看不见什么，以及为什么「取并集不是谁优先」，**只在 [ARCHITECTURE.md](ARCHITECTURE.md#三条证据与日志-mtime) 里写一次**，这里不重抄那张表。

**0.1.3 及以前是「快照拿到就全信快照」**，导致工作区外的改动（如桌面）快照判 false、官方看见了也轮不到 —— 该提醒的从不提醒。见 issue #1。

### 5. 点名路径比对只投赞成票，永不投否决票

它盯的是一组具体路径，说 false 只意味着「我盯的那几处没动」，别处一概没看 —— 拿它否决别的证据，就等于把「我没查」当成「没发生」，正是要修的那个病。

所以它的 `false` 被直接丢掉，只有 `true` 参与并集。这也是它敢只 stat 几十个路径、不扫目录的原因。

### 6. 点名路径只在 `tool/call` 首次出现时拍基准

同一路径被同一轮的多条命令先后点到时，后一条不重拍 —— 否则「第一枪改了、第二枪只是读」会把基准改写成「改过之后」，轮尾比对就成了自己跟自己比，改动凭空消失。

基准存在 `state.pathStamps` 里跨 `tool/call` 累积到轮尾，轮切时清空。

`tool/call` 事件由宿主在**命令真正执行之前**提交，所以拍下来的一定是执行前的状态（`dsh-agent-loop` 的 `appendToolCall` 先于 `dispatch`）。

### 7. 点名路径有上限（32 个/条命令），且豁免临时目录与盘符根

`PATH_STAMP_LIMIT = 32`。防的是 `find C:\ -name x` 这种把整台机器写进命令串的形态 —— 不设上限就从「几十次 stat」退化成「一次全盘扫描」。

**临时目录**（`D:\Temp`、`os.tmpdir()` 等）里的路径不盯：写临时文件本来就不算改工作区，盯它只是白 stat 一遍。

**盘符根**（`C:\`）同样丢掉，盯它等于盯整块盘。

**here-string**（`@'…'@`）正文里的路径也剥掉 —— 那是要写进文件的**数据**，不是命令的操作数。

### 8. 宿主自己持续写的路径不进点名集合

`.dsh\sessions`、`.dsh\logs`、`.dsh\storages`、`.dsh\attachments` 这四棵子树（含目录本身）被排除。

**为什么**：会话记录 `session.v4.jsonl.zstd` 是宿主每一步都在追加的，只要某个回合用 `pwsh` 读过或解压过它，那轮的点名比对**必然**报「改过」。

同理排除「宽得没意义」的目标：盘符根、家目录本身、家目录下的 `.dsh`。

这是 0.1.5 修的。**代价**：真的去改 `.dsh\sessions` 里的文件不会被这条证据发现（另两条证据仍在）。

### 9. 用户说「这轮不记日志」时用固定词组匹配，不做语义推断

`SKIP_RE` 认这些：`不用记 / 不要记 / 不记 / 不记录 / 不写日志 / 不记日志 / 不碰日志 / 不动日志 / 别记 / 别写 / 别碰 / 别动 / 跳过日志 / 免记 / 无需记录 / 不需要记录`。

三处负向断言是踩出来的：

- `不记(?!得|录)` 挡「不记得」
- `不记录(?!一下)` 挡「不记录一下的话…请写」
- `别[记写碰动](?!不)` 挡「动不动」（否则「别动不动就改我代码」会被误当成不让碰日志）

**取向是宁可漏压也不误压** —— 漏压只多提醒一次，误压是该提醒时不提醒。

**已知认不出**：`别记录这个错误，改用记忆里的方案`（局部否定会被当成整轮）。这属于正则的表达力上限，不是 bug。

### 10. 保留下来的关键词判定只在 `trackOutside` 下、三种情况下生效

1. 轮首 / 轮尾拍不到快照
2. 工作区文件数超过上限
3. 三条客观证据全都拿不到

默认工作区模式不使用命令关键词（只认工作区快照、官方清单的工作区内文件、`present`；两路客观证据都拿不到时退回结构化文件工具的 `writtenPaths`）。打开 `trackOutside` 后，这套关键词判定才会在以下情况生效：

这套判定是猜的。历史误报源包括：

- `echo "==== form 枚举定义 ===="` 里的 `form`（含 `rm `）
- `2>&1` 里的 `>`
- here-string 正文里出现的指令词
- 只碰 `D:\Temp` 的命令

均已单独修掉（`SHELL_WRITE_HINTS` 只收长到不会偶然撞上的词，短词根走 `SHELL_WRITE_RE`），但它终究是启发式。

0.5.3 又补了几种确定会写的形态（都当关键词/正则，不是新证据）：`dsh plugin add|remove|…`、`[System.IO.File]::WriteAllText(...)`、`Invoke-WebRequest … -OutFile`、`git clone`、`npm ci`。它们仍然只在上面那三种情况下生效。

### 11. 环境变更（装/卸插件、改 DSH 配置）单开一路提醒，且归 `trackOutside` 管

这些写入落在**工作区外**（`~/.dsh/profiles`、`$env:DSH_PROFILE_DIR`），工作区快照判 `false`，「改了工作区文件」那条永远催不到 —— 2026-10-28 装 `dsh-archive-manager` 那次就是这么漏的。

为什么单开一路（6a-env）、`isEnvMutation()` 怎么判、为什么裸 `pnpm add` / `install` 不算，见 [ARCHITECTURE.md](ARCHITECTURE.md#环境变更单开一路6a-env)。这条只记清：拆成独立提醒，不并入 `changed`；默认 `trackOutside: false` 时不生效，开启且 `envReminder` 为真才发。

---

## 二、初始化与沙箱

### 12. 初始化写入按会话沙箱策略解析

插件直调 `ctx.fs.writeText` 时传 `sandboxPolicy.resolve({session})` 的策略；省略的话 fs-sandbox 后端会退回默认 `workspace-write` + 进程 cwd，在「打开的其他目录工作区」里初始化会被拒（`file access denied under workspace-write mode`）。已实测并修复。

### 13. 初始化不在工作区根创建文件

只写 `日志\` 与 `.dsh\log-system.json`。

生成器 `build-index.mjs` 用**脚本自身位置**当锚点：只认 `<工作区>\日志\_生成器\build-index.mjs`（v0.9 按月布局）、旧扁平 `<工作区>\日志\build-index.mjs`、或放在工作区根，三选一，被挪到别处会明确报错退出，不会把索引写到某个碰巧有 `日志\` 的目录。生成物是 `_日志索引.md`。

**注意**：位置校验的实际判据是「自己所在目录」或「自己的 `日志\` 子目录」里有 `.md` 文件 —— 若把脚本复制到一个同时也有 `日志\` 子目录的无关路径下，它会把那里当成独立工作区正常生成。后者在语义上是合法的（子目录确实可以是另一个工作区），所以只加了一条「祖先目录下也有 `日志\`」的 WARN 提示，不阻断。

### 14. 初始化里的 `git init` 同样按会话沙箱策略执行

`ctx.shell.resolve` 不传 `sandboxPolicy` 时，`dsh-pwsh-sandbox` 会退回默认 `workspace-write` 并尝试 ACL 沙箱；本机 ACL 后端初始化失败（`windows-acl-run: AclSandbox init failed`），`git init` 被拒。

**修复**：`runShell` 把同一个会话策略传给 `shell.resolve`。

---

## 三、注册与宿主契约

### 15. 技能注册必须带 `source`

`ctx.skills.register()` 的 `validateRuntimeSkill` 不查 `source`，但 skill 工具加载时 `skills.get()` 会 `validateDefinition`，缺 `source` 抛：

```
loaded skill "annals" source must be a string
```

已补 `source: 'dsh-annals'`。

### 16. GUI 开关页来自 client 半

插件在 `package.json` 声明 `dsh.client.platform: "web"` 并导出 `./client`，宿主把它编进浏览器入口图（`/plugins` 路由，`window.__DSH_BOOT__` 里能看到 `dsh-annals` 条目）。

**非 web profile 没有这一页**，只能改 `cordis.patch.yml`。设置页分「日志设置」「人设」两个 tab，共露 `enabled`、`trackOutside`、`probe`、`persona`、`personaPreset`、`personaCustoms` 六个控件；其余十个字段走 YAML。

### 17. `annals_write` 只做机械那半

工具算编号、拼骨架、写 CRLF、跑 `node 日志\_生成器\build-index.mjs`，非 0 就回滚这条。它**不判断该不该记**；写完默认只提交当日这一个文件（`commit:false` 可关）；`tier` 传了就必须与实测档位一致，不一致直接抛错、不落盘。前提是日志系统已初始化（`日志\_生成器\build-index.mjs` 存在，旧扁平 `日志\build-index.mjs` 也认），否则报错；宿主没有 `node` 时生成器跑不起来，同样回滚。

---

## 四、自指误报：插件自己的写入不算「工作区改过」

`OWN_STATE_FILES = new Set([STATE_FILE, '日志/annals-probe.jsonl', '.dsh/annals.json'])` 被排除在整区快照之外（为什么排除、不整个跳过 `.dsh\` 或 `日志\` 的理由，见 [ARCHITECTURE.md](ARCHITECTURE.md#快照要跳过什么)）。

**不排除会怎样**（实测 2026-10-25 18:46）：调一次 `annals_query` 会往 `日志\annals-probe.jsonl` 追加一行，轮尾快照因此判「工作区改过」，于是当场催「你改过文件但还没写今天的日志」—— 而那一轮只做了一次只读检索，什么都没改。

危害不只是多一条提醒：它把「用这个工具」和「被催写日志」绑在了一起 —— **查得越多，被催得越勤**。这正好打在本工具要治的病上（检索意愿本来就低）。

### 忽略目录不是沙箱

`ignoreDirs` 只让整区快照跳过该目录，**不阻止**任何进程写它，也不影响 `tool/call` 关键词、点名路径等其他证据。如果这一轮命令明确点到了忽略目录里的绝对路径，或官方变更清单报了它，仍可能被算成改动 —— 忽略清单的语义是「不要只因为它在变就催」，不是「把它从所有判断里抹掉」。

配置读不懂（JSON 损坏）时按空清单处理，并在 `annals_ignore list` 里提示；不阻断提醒。

---

## 五、检索的两处已知局限

### 短语加成够不到「标题里一个词都不含」的条目

`PHRASE_BONUS = 0.5` 虽然给得最高，但两阶段检索先扫标题，标题命中够 `TITLE_HIT_ENOUGH = 3` 条就不再进正文 —— 而短语信号只在打分阶段产出。所以一条标题里一个查询词都不含的日志，即使正文原样抄着整句查询，也拿不到这个加成。

### 日志正文抄了查询原文会反噬检索

那会改写下一次查询里每个 token 的 idf，把失败记录自身顶成第一名。

实测现象：给第 14 条日志写了「重启插件」四个字，这个短语在库里出现 1 次，idf 从 0 跳到满值 1.0。所以覆盖率的分母不能用「词条 idf 之和」，得用查询本身的字符数（详见 [ARCHITECTURE.md](ARCHITECTURE.md#覆盖率分母是查询串的字符数)）。

---

> 出链的两处已知代价（截断带空格路径、不校验失效）**只在 [README.md 的「已知边界」](README.md#已知边界) 里写一次**，这里不重复 —— 它们是使用者会撞上的现象，不是要改代码才会遇到的内部问题。
