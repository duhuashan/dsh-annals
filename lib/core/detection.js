// Shell / 环境写入判定 —— core/detection.js
import { tmpdir } from 'node:os';

// ============================================================================

/** 一调用就必然改动文件系统的工具（不需要看参数）。 */
export const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor']);

/** 可能改动文件系统的 shell 工具 —— 命令里出现下列关键词才算数。 */
export const SHELL_TOOLS = new Set(['pwsh', 'bash']);

/**
 * 判定「这条 shell 命令在改文件」的长关键词 —— 用 `includes` 子串匹配。
 *
 * 只收**长到不会在自然语言里偶然撞上**的词（`Set-Content`、`git commit`）。
 * 短词根（`rm `、`mv `、`cp `）**不能放这里**：`includes` 是无锚点子串匹配，
 * `echo "==== form 枚举定义 ===="` 里的 `form ` 就字面包含 `rm `，会被判成删除。
 * 短词根走下面的 `SHELL_WRITE_RE`。
 *
 * 宁可多报也不要漏报：多报的后果只是模型多回一句「这次不用记」，
 * 漏报的后果是改动没进日志 —— 但「多报」不该多到把只读查询也算进来。
 */
export const SHELL_WRITE_HINTS = [
  // PowerShell（动词-名词形式，够长）
  'Set-Content', 'Add-Content', 'Out-File', 'New-Item', 'Remove-Item', 'Move-Item',
  'Copy-Item', 'Rename-Item', 'Clear-Content', 'Set-ItemProperty',
  // 归档 / 整目录复制
  'Expand-Archive', 'Compress-Archive', 'robocopy', 'xcopy',
  // 跨平台 / 项目级
  'git commit', 'git add', 'git mv', 'git rm', 'git checkout --', 'git reset', 'git clone',
  'npm install', 'npm ci', 'npm uninstall', 'pnpm add', 'pnpm install', 'pnpm remove', 'pnpm prune',
  'yarn add', 'yarn install', 'brew install', 'apt-get install',
  'sed -i',
  // POSIX 权限 / 截断
  'chmod', 'chown', 'truncate',
];

/**
 * 短词根的正则版 —— **必须带词边界**，否则 `form ` 会命中 `rm `。
 *
 * 规则：命令名前面必须是「命令串开头」或 shell 分隔符（`;` `&` `|` `(` `{`
 * 换行），或一个空白；命令名后面必须跟空白。
 *
 * - `rm file.txt` → 匹配（开头）
 * - `Get-Content x | rm y` → 匹配（`|` 后）
 * - `echo "form 枚举定义"` → **不匹配**（`rm` 前是 `fo`）
 * - `Select-String -Pattern 'rm '` → **不匹配**（`rm` 前是 `'`，不是分隔符）
 *
 * 已知局限：它不解析引号，所以 `echo "; rm x"` 这种「引号里藏着完整命令」仍会误报。
 * 这个代价可以接受 —— 真正被引号包住且形如命令的字符串，在只读调研里很罕见。
 */
export const SHELL_WRITE_RE =
  /(?:^|[;&|(\n{]|\s)(?:rm|mv|cp|tee|mkdir|rmdir|touch|ln|dd)\s/;

/**
 * `dsh plugin` 的写子命令 —— 装/卸/更新/链接插件会改 profile 的
 * package.json、pnpm-lock 与 node_modules。冷门但确定：`dsh plugin list`、
 * `dsh plugin --help` 不匹配，这条零误报。
 */
export const SHELL_DSH_PLUGIN_WRITE_RE =
  /(?:^|[;&|(\n{]|\s)dsh\s+plugin\b[^\r\n]*?\s(?:add|remove|install|uninstall|update|link|unlink)\b/i;

/**
 * .NET 静态写文件 —— `[System.IO.File]::WriteAllText(...)` 这类。
 * 只认类型限定形式，不认裸函数名，避免 `Select-String -Pattern 'WriteAllText('` 误报。
 */
export const SHELL_DOTNET_WRITE_RE =
  /\[System\.IO\.(?:File|Directory)\]::(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|AppendAllBytes|AppendAllLines|CreateDirectory|Delete)\b/i;

/** `Invoke-WebRequest/-RestMethod ... -OutFile x` —— 下载落盘。左边界避免命中搜索词。 */
export const SHELL_OUTFILE_RE = /(?<![\w-])-OutFile\b/i;

/**
 * DSH 家目录路径形态。和「写命令」一起用（见 isEnvMutation）：
 * 只有**写命令**里出现这些路径，才算在改运行环境。
 */
export const DSH_ENV_DIR_RE =
  /\$env:DSH_HOME|\$env:DSH_PROFILE_DIR|%DSH_HOME%|%DSH_PROFILE_DIR%|[\\/]\.dsh[\\/](?:profiles|storages|config|local-plugins)[\\/]/i;

/**
 * 剥掉引号包住的文本 —— 引号里的 `>` 不可能是重定向。
 *
 * `Select-String -Pattern 'a>b'` 里的 `>` 在引号内，是搜索词的一部分。
 * 长度信息会丢（`'abc'` 变 `''`），但这里只判「有没有重定向」，不关心内容。
 *
 * @param {string} command - 完整命令行。
 * @returns {string} 引号内容被清空的命令。
 */
export function stripQuoted(command) {
  return command.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
}

/**
 * 剥掉 PowerShell here-string 的**正文**，只留会执行的命令。
 *
 * `@'` … `'@` 之间是字面文本，`@"` … `"@` 之间只有 `$` 变量会展开 —— 两者都
 * 不会被当成命令执行，所以里面出现 `New-Item`、`Set-Content` 只是**数据**。
 *
 * 为什么不能直接用 `stripQuoted`：那会把引号里的**命令**也一起抹掉，
 * 于是 `pwsh -Command "Remove-Item x"` 这种真写会漏判。here-string 的正文
 * 是纯数据，剥它没有这个副作用。
 *
 * 真写命令总出现在 here-string **外面**（`@'…'@ | Set-Content $path` 这一截），
 * 不受影响。
 *
 * @param {string} command - 完整命令行。
 * @returns {string} here-string 正文被清空的命令。
 */
export function stripHereString(command) {
  return command
    .replace(/@'[ \t]*\r?\n[\s\S]*?\r?\n'@/g, "@''@")
    .replace(/@"[ \t]*\r?\n[\s\S]*?\r?\n"@/g, '@""@');
}

/**
 * 重定向写入：命令真的把输出引进一个文件。
 *
 * 历史教训 —— 这里曾是 `/>\s*\S/`，即「有 `>` 且有后续字符」就算，结果
 * `2>&1`（几乎每条带 `| Select-Object -Last N` 的命令都有）、`->`、`=>`
 * 全被当成写文件，导致**几乎每轮都误报**。改回逐条排除：
 *
 * - `(?<![-=<>])` —— `>` 前面不能是 `-`/`=`/`<`/`>`：拦住 `->`、`=>`、`>>>`
 * - `(?:[1-6]|\*)?` —— 允许 `2>` 这种流编号，它不改变「是不是重定向」
 * - `(?![&$>])` —— `>` 后面不能是 `&`/`$`/`>`：拦住 `2>&1`、`> $null`、`>>>`
 * - `(?!nul\b)` —— 拦住 `2>nul`
 * - `[^\s&|>]` —— 目标必须是个实打实的词（路径/文件名/变量），不是空白
 *
 * 保留的真阳性（不能一起修掉）：
 * - `echo hi > out.txt`、`echo hi>out.txt`、`echo hi >> out.txt`（实测 PowerShell 无空格也真写文件）
 * - `node build.mjs 2>&1 > log.txt` —— 合流之后另有一个真 `>`，仍然判改
 */
export const SHELL_REDIRECT_RE =
  /(?<![-=<>])(?:[1-6]|\*)?>>?\s*(?![&$>])(?!nul\b)[^\s&|>]/i;

/**
 * 临时目录标记。命令里**只**出现这些路径时，不算改工作区。
 *
 * 依据：官方 `dsh-workspace-changes` 的 `isTemporaryPath()`（`lib\index.js:108-110`）
 * 与 `temporaryRoots(["/tmp", tmpdir()])`（`:75-82`）对临时目录本就豁免；
 * 这里是关键词兜底路径下的等价规则。
 *
 * 分两层，缺一不可：
 * 1. `TEMP_PATH_RE` —— **词形**（`$env:TEMP`、`%TEMP%`、`/tmp/`）。这些是命令里怎么写都一样的写法。
 * 2. `TEMP_ROOT_RE` —— **真实绝对路径**（`os.tmpdir()` 现算）。`New-Item D:\Temp\x` 直接写全路径时，
 *    光靠词形认不出来 —— 而 `os.tmpdir()` 在 Windows 上通常就是 `%TEMP%` 展开后的值。
 *
 * 为什么用 `os.tmpdir()` 而不是写死：写死等于把插件绑到某台机器 / 某个环境变量上。
 * 换台机器、或用户改了 `TEMP` 指向，写死的字符串立刻失效；`tmpdir()` 每次运行时现算。
 *
 * 为什么**不**认工作区自己的 `Temp\`：插件不该知道任何具体工作区的目录习惯。
 * 某个目录算不算"可丢弃"，是那个工作区自己的约定，不是这个插件的判据。
 */
export const TEMP_PATH_RE = /\$env:TEMP|\$env:TMP|%TEMP%|%TMP%|\\AppData\\Local\\Temp\\|\/tmp\/|\/var\/tmp\//i;

/** 把一段字面文本转义成正则片段（`C:\Users` 里的 `\` 必须转义，否则是任意字符）。 */
export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 运行时收集的临时目录绝对路径。
 *
 * - `os.tmpdir()` 放在最前，它才是本机权威答案；
 * - `/tmp`、`/var/tmp` 是 POSIX 惯例，`os.tmpdir()` 在少数容器里可能不覆盖；
 * - **过滤掉根目录**（`C:\`、`/`）：若 `tmpdir()` 意外返回根，豁免会扩到整台机器。
 */
export const TEMP_ROOTS = (() => {
  const roots = [];
  try {
    const fromOs = tmpdir();
    if (typeof fromOs === 'string' && fromOs.length > 0) roots.push(fromOs);
  } catch {
    // 取不到就退回纯词形判定，不影响主流程。
  }
  roots.push('/tmp', '/var/tmp');
  return [...new Set(
    roots
      .map((root) => root.replace(/[\\/]+$/, ''))
      .filter((root) => root.length > 0 && !/^[A-Za-z]:$/.test(root) && root !== '/'),
  )];
})();

/** 动态临时根拼成的正则片段；空集合时给出永不匹配的兜底，避免拼出 `(?:)`。 */
export const TEMP_ROOT_ALT = TEMP_ROOTS.length > 0
  ? TEMP_ROOTS.map(escapeRegExp).join('|')
  : '(?!)';

/**
 * 命令里出现「真实临时目录 + 边界」才算，`D:\Tempest` 不会命中 `D:\Temp`。
 *
 * 边界必须含**空白**：`cd D:\Temp` 后面跟的常常是换行或空格，不是 `\`。
 * 只认 `\` `/` 与结尾时，`cd D:\Temp\n<下一条命令>` 认不出临时目录，
 * 豁免失效 → 临时目录里写文件被当成改工作区（turn 20 十条误判里有九条栽在这）。
 *
 * 分号仍是缺口：`cd D:\Temp; x` 不命中。实测 turn 20 无此形态，暂不扩大。
 */
export const TEMP_ROOT_RE = new RegExp(`(?:${TEMP_ROOT_ALT})(?:[\\\\/\\s]|$)`, 'i');

/** 命令里一段「临时路径」的具体形态，剥掉它之后再看还有没有别的绝对路径。 */
export const TEMP_SEGMENT_RE = new RegExp(
  '(?:\\$env:TEMP|\\$env:TMP|%TEMP%|%TMP%)[^\\s"\';|)]*'
  + '|\\\\AppData\\\\Local\\\\Temp\\\\[^\\s"\';|)]*'
  + `|(?:${TEMP_ROOT_ALT})[^\\s"';|)]*`
  + '|\\/tmp\\/[^\\s"\';|)]*'
  + '|\\/var\\/tmp\\/[^\\s"\';|)]*',
  'gi',
);

/** 绝对路径（盘符形式）。剥掉临时路径后如果还剩，说明命令碰了真东西。 */
export const ABS_PATH_RE = /[A-Za-z]:\\[^\s"';|)]+/g;

/**
 * 这条命令是不是**只**动了临时目录。
 *
 * 判据：先认出「命令里提到了临时目录」，再把临时路径片段整段剥掉，
 * 看剩下的部分还有没有别的绝对路径。没有就认为它没碰工作区。
 *
 * 「提到了临时目录」有两条路：词形（`$env:TEMP`）或真实根路径（`os.tmpdir()` 现算）。
 *
 * - `New-Item $env:TEMP\probe -ItemType Directory` → 词形命中 → 剥掉后剩 `New-Item   -ItemType Directory` → 豁免
 * - `New-Item D:\Temp\probe`（本机 `tmpdir()` 就是 `D:\Temp`）→ 根路径命中 → 剥掉后无残留 → 豁免
 * - `Copy-Item $env:TEMP\a D:\AI\deepseek2\b` → 剥掉后剩 `Copy-Item   D:\AI\deepseek2\b` → **不**豁免
 * - `Copy-Item D:\AI\deepseek2\a $env:TEMP\b` → 剩 `Copy-Item D:\AI\deepseek2\a` → **不**豁免
 *   （这条其实只是把工作区文件复制出去，工作区没变，属于可接受的多报）
 *
 * @param {string} command - 完整命令行。
 * @returns {boolean} 是否只碰了临时目录。
 */
export function onlyTouchesTemp(command) {
  if (typeof command !== 'string' || command.length === 0) return false;
  // here-string 正文里的路径是**要被写进文件的内容**，不是命令的操作数。
  // 不剥它，`@'\nD:\AI\x\n'@ | Set-Content D:\Temp\v.mjs` 会因为正文里那句
  // 工作区路径被判成「碰了工作区」——turn 20 十条误判的主因。
  const executable = stripHereString(command);
  if (!TEMP_PATH_RE.test(executable) && !TEMP_ROOT_RE.test(executable)) return false;
  const stripped = executable.replace(TEMP_SEGMENT_RE, ' ');
  const absolute = stripped.match(ABS_PATH_RE);
  return absolute === null || absolute.length === 0;
}

/**
 * 这条 shell 命令是否值得当成「改了文件」。
 *
 * 三层判定，任一命中即算改：
 * 1. 长关键词子串命中（`Set-Content`、`git commit`）
 * 2. 短词根**带边界**命中（`rm x`、`| mv y`），`form ` 不会命中
 * 3. 重定向写入（`> file`），判前先剥引号，`'a>b'` 与 `2>&1` 不算
 *
 * 命中的命令还要再过一道临时目录豁免 —— 作用于临时目录的写入不计入工作区。
 *
 * @param {string} command - 完整命令行。
 * @returns {boolean} 是否算改了工作区。
 */
export function looksLikeShellWrite(command) {
  if (typeof command !== 'string' || command.length === 0) return false;
  // here-string 的正文是**数据**不是命令：`@'…'@` 里写满 `New-Item` 也不执行它。
  // 只剥正文，不碰其余部分 —— 真写总在 `'@ | Set-Content x` 这一截，剥不到。
  const executable = stripHereString(command);
  // 引号里的内容不当命令看：`Select-String -Pattern 'a>b'` 的 `>` 是搜索词。
  // 只对重定向这一条生效 —— 长关键词（`New-Item`）与短词根（`rm x`）
  // 仍用原串判，否则 `pwsh -Command "Remove-Item x"` 这种带引号的真写会漏。
  const unquoted = stripQuoted(command);
  const wrote =
    SHELL_WRITE_HINTS.some((hint) => executable.includes(hint))
    || SHELL_WRITE_RE.test(executable)
    || SHELL_REDIRECT_RE.test(unquoted)
    || SHELL_DSH_PLUGIN_WRITE_RE.test(executable)
    || SHELL_DOTNET_WRITE_RE.test(executable)
    || SHELL_OUTFILE_RE.test(executable);
  if (!wrote) return false;
  if (onlyTouchesTemp(command)) return false;
  return true;
}

/**
 * 这条 shell 命令是否在改「运行环境」（而非工作区）。
 *
 * 判据比 looksLikeShellWrite 窄得多：先必须是写命令，再看是不是
 * 装/卸插件（`dsh plugin add|remove|...`）或直接写 DSH 家目录
 * （`$env:DSH_PROFILE_DIR`、`%DSH_HOME%`、`.dsh\profiles` 等）。
 *
 * 刻意**不**认 `pnpm add` / `npm install` 本身 —— 它们在临时目录里试跑时
 * 也是写命令，但改的是临时的 node_modules，不是运行环境；把它们算进来
 * 只会制造误报。真正装插件用的是 `dsh plugin`，那一条已经覆盖。
 *
 * @param {string} command - 完整命令行。
 * @returns {boolean} 是否在改运行环境。
 */
export function isEnvMutation(command) {
  if (typeof command !== 'string' || command.length === 0) return false;
  if (!looksLikeShellWrite(command)) return false;
  const executable = stripHereString(command);
  return SHELL_DSH_PLUGIN_WRITE_RE.test(executable) || DSH_ENV_DIR_RE.test(executable);
}

/** 日志文件形状：`日志\2026-10-19.md` 或 `日志/2026-10-19.md`。 */
export const LOG_PATH_RE = /日志[\\/](?:\d{4}-\d{2}[\\/])?\d{4}-\d{2}-\d{2}\.md/;

/**
 * 用户这句话表示本轮不用记 —— 尊重它，别提醒。
 *
 * 取向：宁可漏压（多提醒一次），不可误压（该提醒时不提醒）。
 * 分支说明：
 * - `不[用要]记` 保底覆盖裸的「不用记/不要记」（不带「日志」二字）；
 * - `不记(?!得|录)` 「不记」但挡住「不记得」「不记录」；
 * - `不记录(?!一下)` 挡住「不记录一下的话…请写」；
 * - `不[用要]?[写记碰动]日志` 覆盖「不写日志/不记日志/不碰日志/不动日志」；
 * - `别[记写碰动](?!不)` 「动不动」是固定词（意为「轻易、频繁」），不加 `(?!不)`
 *   会把「别动不动就改我代码」误当成不让碰日志。
 */
export const SKIP_RE =
  /不[用要]记|不记(?!得|录)|不记录(?!一下)|不[用要]?[写记碰动]日志|别[记写碰动](?!不)|无需记录|不需要记录|跳过日志|免记/;
