// 插件 apply —— core/apply.js（从 lib/index.js 拆出）
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, normalizeUserText, DEFAULT_LIMIT, MAX_LIMIT } from '../query.js';
import { idFor, SCHEMA_VERSION } from '../migrate.js';
import { indexLinks, indexWorkspaceFiles, resolveTarget, findInLinks, findBareSuspects, renderOut, renderOutFile, renderIn, tallyBareLogRefs } from '../links.js';
import { planPromotion, VOCAB_HEADER } from '../projects.js';
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab } from '../../assets/log-parse.mjs';

import { LOG_PATH_RE, SHELL_TOOLS, SKIP_RE, WRITE_TOOLS, isEnvMutation, looksLikeShellWrite } from './detection.js';
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isIndexStale, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamp, snapshotPathStamps, snapshotWorkspaceStamp, updateUnattributedDirs, workspaceChangedPaths, writeLogEntry, writeStateFile, writeWorkspaceConfig } from './impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from './messages.js';
import { DISMISS_DAYS, LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from './paths.js';
import { AUTO_IGNORE_REMINDER_SUMMARY, BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INDEX_REMINDER_SUMMARY, INDEX_REMINDER_TEXT, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION, autoIgnoreReminderText } from './prompts.js';
import { ANNALS_BODY } from './resources.js';
export function apply(ctx, config = {}) {
  const enabled = readFlag(config, 'enabled');
  const wantSkill = readFlag(config, 'skill');
  const wantSection = readFlag(config, 'section');
  const wantPersona = readFlag(config, 'persona', false);
  const wantReminder = readFlag(config, 'reminder');
  const wantEnvReminder = readFlag(config, 'envReminder');
  const wantInitTool = readFlag(config, 'initTool');
  const wantQueryTool = readFlag(config, 'queryTool');
  const wantLinksTool = readFlag(config, 'linksTool');
  const wantWriteTool = readFlag(config, 'writeTool');
  const wantProbe = readFlag(config, 'probe', false);
  const skipSubagents = readFlag(config, 'skipSubagents');
  const disabledPresets = readArray(config, 'disabledPresets', []).filter(
    (item) => typeof item === 'string' && item.length > 0,
  );

  /**
   * 这个会话是否属于「应停用」的预设。命中返回 true —— 写日志/环境/索引/probe 全部跳过。
   *
   * 用途：某些会话预设（纯创作/写作类等）会把插件树整个换成自己的（persona + compaction），
   * annals 的 systemPrompt 规矩与工具本就不进这些会话；但 annals 注册在 profile 根上的
   * `agent/turn-stopping` 监听器仍收得到隔离会话的轮次事件，于是写日志提醒会漏出来。
   * 这里按 preset id 把这些会话挡掉；哪些预设该挡由 profile 配置决定，包内不写死任何预设名。
   *
   * 匹配：条目不含 `*` 时按前缀匹配；含 `*` 时按 glob（如 `org-*`）。
   *
   * 读 preset 用 `ctx.agentPresets.presetForSession(session)`（host 预设注册表提供）——
   * 不能用 `session.header.agentPreset`：header 初始值恒为 standard，真实选择是后续
   * `agent-preset/selected` 事件追加的。
   */
  function presetSkipped(session) {
    if (disabledPresets.length === 0) return false;
    let preset;
    try {
      preset = ctx.agentPresets?.presetForSession?.(session);
    } catch {
      preset = undefined;
    }
    if (typeof preset !== 'string' || preset.length === 0) return false;
    return disabledPresets.some((pattern) => {
      if (pattern.includes('*')) {
        const re = new RegExp(
          '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
        );
        return re.test(preset);
      }
      return preset.startsWith(pattern);
    });
  }

  /**
   * 逐会话状态。键是 Session 对象本身（同一会话内对象稳定）。
   * workspace：agent/created 时判定一次；annals_init 后更新。
   * logDirty：写过日志后的粘性标记，直到索引被确认为新鲜才清除 ——
   *   留到下个 turn 是有意的：索引停在旧快照是持续状态，只在写的那个 turn 检查会漏。
   * logStamp：本轮**轮首**时今天日志文件的时间戳快照（`undefined` = 没取到，
   *   此时退回关键词判定）。与 logDate 成对：跨日长轮次必须以轮首那天为准，
   *   否则 23:59 开轮、00:01 收尾会去比对「明天」那个还不存在的文件。
   * workspaceStamp：本轮**轮首**时整个工作区的文件戳快照（`.git` 除外）。
   *   轮尾再拍一张，两张一样就是一字未动 —— 这是「改没改文件」的客观判据。
   * pathStamps：命令串里点名的**工作区外**绝对路径在首次遇到时拍下的戳。
   *   workspaceStamp 只看得见工作区内，而交付物默认就落在工作区外
   *   （桌面、`D:\Temp`、别的仓库），那一片原来完全没有客观判据，
   *   只能靠 `looksLikeShellWrite()` 猜命令长得像不像写 —— 猜不出就漏。
   *   键是路径，值是 `${mtimeMs}:${size}` 或 `'absent'`。与 workspaceStamp 不同，
   *   它**跨 tool/call 累积**（每个新路径补一条），到轮尾才整体比对。
   * @type {Map<object, {turn: number, changed: boolean, wroteLog: boolean, logDirty: boolean, logStamp: ({mtimeMs: number, size: number} | null | undefined), logDate: string | undefined, workspaceStamp: (Map<string, string> | undefined), pathStamps: (Map<string, string> | undefined), userText: string, reminded: Set<number>, remindedIndex: Set<number>, envWrite: boolean, envReminded: Set<number>, workspace: string | undefined, unattributed: Map<string, {count: number, lastTurn: number, files: number, prompted: boolean}>}>}
   */
  const states = new Map();

  /**
   * @param {object} session - 会话对象。
   * @returns {object} 该会话的状态记录（按需创建）。
   */
  function stateOf(session) {
    let state = states.get(session);
    if (state === undefined) {
      state = {
        turn: -1,
        changed: false,
        wroteLog: false,
        queried: false,
        writtenPaths: new Set(),
        logDirty: false,
        logStamp: undefined,
        logDate: undefined,
        workspaceStamp: undefined,
        pathStamps: undefined,
        userText: '',
        reminded: new Set(),
        remindedIndex: new Set(),
        envWrite: false,
        envReminded: new Set(),
        workspace: undefined,
        // 跨轮累积的「无归因变化」：一级目录 → 连续轮数。轮尾更新，不重置。
        unattributed: new Map(),
      };
      states.set(session, state);
    }
    return state;
  }

  // ---- 1. 技能注册 --------------------------------------------------------
  // enabled 是总开关：关掉它时下面三个功能一并关闭（GUI 文案承诺「不注册技能、规矩、工具」）。
  if (enabled && wantSkill) {
    ctx.effect(() => ctx.skills.register({
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      // source 是技能来源标识；不填则 skill 工具加载时（validateDefinition）报
      // `loaded skill "annals" source must be a string`。
      source: 'dsh-annals',
      content: ANNALS_BODY,
    }));
  }

  // ---- 2. 常驻规矩 --------------------------------------------------------
  if (enabled && wantSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: SKILL_NAME,
      // HARNESS_IDENTITY=-1000 / PERSONA_PREFIX=0 / TOOL_*=1000~3000 / HARNESS_SOURCE=10000
      order: 150,
      text: SECTION_TEXT,
    }));
  }

  // ---- 2b. 小鲸鱼人设（默认关闭，设置页可开） -----------------------------
  if (enabled && wantPersona) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'annals-persona',
      // 放在 PERSONA_PREFIX（0）之后、日志规矩（150）之前。
      order: 100,
      // 用函数而不是常量：预设/自定义文本变化后，下一次 assemble 就能读到新值。
      text: () => resolvePersonaText(config),
    }));
  }

  // ---- 3. 初始化工具 ------------------------------------------------------
  if (enabled && wantInitTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_init',
      description: INIT_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          enabled: {
            type: 'boolean',
            description: 'true = 启用（建目录/生成器/git/状态文件）；false = 拒绝（只写拒绝记录，之后不再询问）',
          },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_init 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_init 拿不到工作区目录：${String(error)}`);
        }

        if (args?.enabled === true) {
          const { report } = await bootstrapWorkspace(ctx, cwd, session);
          stateOf(session).workspace = 'enabled';
          return report;
        }

        await writeStateFile(ctx, cwd, 'declined', resolveWorkspacePolicy(ctx, session));
        stateOf(session).workspace = 'declined';
        return DECLINE_ACK_TEXT;
      },
    }));
  }

  // ---- 3b. 检索工具 -------------------------------------------------------
  // 2026-10-25 加。动机：日志系统一直只有「写」的入口，没有「读」的入口 ——
  // 技能 description 的触发词全是「写」，常驻注入七行规矩也全是「写」，
  // 插件源码里 grep/检索/readLog 各 0 次。结果就是模型压根不知道有地方可查，
  // 于是一次次重新推导同一个结论（实测过三个案例，间隔 25–41 小时）。
  //
  // 这个工具只做一件事：把「这件事好像做过」变成一次调用就能确认。
  // 它不注入、不提醒、不改变任何既有行为 —— 门装上了，推不推是模型的事。
  if (enabled && wantQueryTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_query',
      description: QUERY_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要查的事。用你记得的关键词就行（中文会自动切 bigram，不用自己分词）；'
              + '多个词用空格分开表示「都要命中」。别写整句话。',
          },
          limit: {
            type: 'number',
            description: `最多返回几条（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）。先用默认值看，不够再加。`,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_query 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_query 拿不到工作区目录：${String(error)}`);
        }

        const rawLimit = Number(args?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
          : DEFAULT_LIMIT;
        const query = String(args?.query ?? '').trim();
        if (query === '') return '查询是空的。给一个关键词再来。';

        const { entries, fileCount, charTotal } = loadLogs(join(cwd, LOG_DIR));
        const result = searchLogs(entries, query, limit);
        const body = renderHits(result, { query, limit, entries, fileCount, charTotal });

        // 词太泛时给一句提示 —— 附在结果后面，不占单独一次调用。
        const hint = genericTermHint(termFrequency(entries, query.split(/\s+/).filter(Boolean)), entries.length);
        const text = hint ? `${body}\n\n${hint}` : body;

        // 埋点：记下「查了」这件事，供两周后判断这扇门有没有人推。
        // 失败一律吞掉 —— 埋点坏了不能影响检索本身。
        if (wantProbe) {
          try {
            recordProbe(ctx, cwd, { tool: 'annals_query', query, hits: result.hits.length });
          } catch { /* 埋点是附加物，坏了不影响主流程 */ }

          // 埋点（对照）：同一轮里「模型自己编的查询」和「用户原话」各查到什么。
          //
          // 为什么要成对记：要回答「换输入源到底有没有收益」，单看任何一边都不算数 ——
          // 得知道两边指向的是不是同一条。若 `agree` 一直是 true，换不换都一样，
          // 这个方向就该放弃；若模型词经常查不到而原话查得到，才值得换。
          //
          // 为什么早先的记录作废：`2026-10-26` 那两条日志把回测用的查询原文抄进了正文，
          // 于是查询里每个 token 的 idf 都被自己写下的记录改变（`要重启吗` 的 idf 从
          // 0 被抬到 0.8696），回测结果随之失真。所以这一段**不记查询原文进日志**，
          // 只落在 `日志\annals-probe.jsonl` 里；结论定了再一次性写完整日志。
          try {
            recordComparison(ctx, cwd, { query, result, entries, userText: stateOf(session).userText });
          } catch { /* 同上 */ }
        }

        return text;
      },
    }));
  }

  // ---- 3c. 双向链接工具 ---------------------------------------------------
  // 2026-10-26 加。动机：日志里的引用一直是**单向**的 —— 一条日志写了「见
  // `日志\2026-10-22.md` 第 33 条」，可从那一条出发永远找不到这句话。于是「这个
  // 结论当初是怎么来的」「改这个文件前有没有人踩过」只能靠 query 猜关键词，猜不到就没有。
  //
  // 入链必须算，不能记：写的时候把「谁引用了它」也写进正文，就得在别人引用你的
  // 那一刻回头改你的旧条目 —— 与「写完不回头改」直接冲突。所以出链照写、入链现算。
  //
  // 与 query 的分工写在 LINKS_TOOL_DESCRIPTION 里：query 按内容找，links 按关系找。
  if (enabled && wantLinksTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_links',
      description: LINKS_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '要查的目标。三种写法：`日志\\2026-10-23.md`（整个文件）、'
              + '`日志\\2026-10-23.md 第 10 条`（单条）、`tools\\check-refs.mjs`（任意工作区文件，必须全路径）。',
          },
          direction: {
            type: 'string',
            enum: ['both', 'in', 'out'],
            description: 'both（默认）= 两个方向都列；in = 只看「谁引用了它」；out = 只看「它引用了谁」。',
          },
        },
        required: ['target'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_links 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_links 拿不到工作区目录：${String(error)}`);
        }

        const rawTarget = String(args?.target ?? '').trim();
        const direction = ['both', 'in', 'out'].includes(args?.direction) ? args.direction : 'both';

        // 工作区文件名表（裸名归一 + 同名判定）。只 readdir 不读内容，实测 118 个
        // 文件耗时 1.3ms —— 比重新解析一遍日志还便宜。**入链的来源仍然只有日志**，
        // 这张表只是用来回答「这个裸名指的是哪个文件」，不是拿来当引用来源扫的。
        const fileIndex = indexWorkspaceFiles(cwd);

        const index = indexLinks(join(cwd, LOG_DIR), fileIndex);
        const resolved = resolveTarget(rawTarget, index.dates);
        if (!resolved.ok) return resolved.message;

        const scope = { items: index.items.length, fileCount: index.fileCount };
        const blocks = [];
        const wantIn = direction === 'both' || direction === 'in';
        const wantOut = direction === 'both' || direction === 'out';

        // 入链：谁引用了 target。只算一次 —— 下面埋点还要用料，重算一遍纯属浪费。
        const inHits = wantIn ? findInLinks(index.items, resolved) : [];
        // 「只写了文件名、全库有同名」的那几处不混进正式入链，单独列出来说明指向不明。
        const suspects = wantIn ? findBareSuspects(index.items, resolved) : [];

        if (wantIn) blocks.push(renderIn(inHits, resolved, scope, suspects));

        // 出链：target 自己引用了谁。
        // 普通文件本身不在索引里（索引只装日志条目），所以它没有出链可列 ——
        // 这时明说一句，比返回空让模型以为「这文件谁都不理」要好。
        if (wantOut) {
          if (resolved.kind === 'file') {
            blocks.push(
              `【出链】${resolved.label}\n\n`
              + '这不是日志，本身没有出链（出链只从日志条目里提取）。这里只查得到「谁引用了它」。',
            );
          } else {
            const dateGuess = resolved.logPath.slice(resolved.logPath.lastIndexOf(String.fromCharCode(92)) + 1, -'.md'.length);
            const file = (index.items.find((i) => i.date === dateGuess) || {}).file;
            const all = file === undefined ? [] : index.items.filter((i) => i.file === file);
            const own = resolved.entry === undefined ? all : all.filter((i) => i.num === resolved.entry);
            if (own.length === 0) {
              blocks.push(
                `【出链】${resolved.label}\n\n`
                + `日志里没有第 ${resolved.entry} 条（${file} 共 ${all.length} 条）。`,
              );
            } else {
              // 文件级用紧凑摘要，条目级才逐条展开原文 —— 文件级全量是 4.7 万字符
              // （实测 `2026-10-24.md`），一次倾倒会把上下文吃掉。
              blocks.push(
                resolved.entry === undefined
                  ? renderOutFile(own)
                  : own.map((item) => renderOut(item)).join('\n\n'),
              );
            }
          }
        }

        // C4b：末尾统一提示「日志之间互相引用却没写条目号」的处数。
        // 不提示的话，条目级入链查到空会被读成「没人引用过」——
        // 真实原因是当时写的是裸文件名，那部分内容查不出来。
        const bare = tallyBareLogRefs(index.items);
        if (wantIn && bare.bare > 0) {
          blocks.push(
            `注：全库 ${bare.total} 处日志间引用里有 ${bare.bare} 处只写了文件名、没写「第 N 条」，`
            + '那些引用在条目级入链里查不到（文件级查得到）。',
          );
        }

        const text = blocks.join('\n\n');

        // 埋点：与 query 同构，只为回答「这扇门有没有人推」。失败一律吞掉。
        try {
          recordProbe(ctx, cwd, {
            tool: 'annals_links',
            target: rawTarget,
            direction,
            inCount: inHits.length,
            outCount: resolved.kind === 'log'
              ? index.items.filter((i) => i.date === resolved.logPath.slice(resolved.logPath.lastIndexOf(String.fromCharCode(92)) + 1, -'.md'.length)).length
              : 0,
          });
        } catch { /* 埋点是附加物，坏了不影响主流程 */ }

        return text;
      },
    }));
  }

  // ---- 5e. annals_ignore：工作区忽略清单 -------------------------------
  // 用户对「某个目录总被别的插件自动改」的出口。auto 发现负责提醒，
  // 这个工具负责真正落盘 —— 用户只需要回一句「忽略 X」。
  if (enabled) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_ignore',
      description: IGNORE_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['scan', 'list', 'add', 'remove', 'dismiss'],
            description: 'scan=列工作区一级目录及统计；list=看当前清单；add=加入；remove=移除；dismiss=7 天内不再提示。',
          },
          dirs: {
            type: 'array',
            items: { type: 'string' },
            description: '目录名（工作区内相对路径，如 `.dsh-meow`）。add/remove/dismiss 必填。',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_ignore 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_ignore 拿不到工作区目录：${String(error)}`);
        }

        const action = String(args?.action ?? '').trim();
        const config = await readWorkspaceConfig(ctx, cwd);

        if (action === 'list') {
          const lines = ['【忽略清单】`.dsh\\annals.json`', ''];
          if (config.corrupt) {
            lines.push('⚠ 配置文件读不懂（不是合法 JSON），先按空清单处理。修好文件或删掉重来都可以。', '');
          }
          if (config.ignoreDirs.length === 0) {
            lines.push('（空）');
          } else {
            for (const dir of config.ignoreDirs) lines.push(`- ${dir}`);
          }
          const dismissed = Object.entries(config.dismissed);
          if (dismissed.length > 0) {
            lines.push('', '【暂缓提示】');
            for (const [dir, at] of dismissed) {
              const ms = Date.parse(at);
              const left = Number.isNaN(ms) ? 0 : Math.max(0, Math.ceil((DISMISS_DAYS * 86400000 - (Date.now() - ms)) / 86400000));
              lines.push(`- ${dir}：${left} 天后可再提示`);
            }
          }
          return lines.join('\n');
        }

        if (action === 'scan') {
          const rows = scanTopLevelDirs(cwd);
          if (rows.length === 0) return '工作区里没有可扫描的一级目录（或读不到工作区）。';
          const lines = ['工作区一级目录（按最近修改排序）：', ''];
          if (config.corrupt) lines.push('⚠ `.dsh\\annals.json` 读不懂，先按空清单算。', '');
          lines.push('目录 | 文件数 | 源码/文档 | 最近修改 | 状态');
          lines.push('--- | --- | --- | --- | ---');
          for (const row of rows) {
            const status = row.log
              ? '不可忽略（日志目录）'
              : isIgnoredPath(row.name, config.ignoreDirs)
                ? '已忽略'
                : '—';
            lines.push(
              `${row.name} | ${row.files ?? '—'} | ${row.source ?? '—'} | ${formatLocalStamp(row.latest)} | ${status}`,
            );
          }
          lines.push('', '加忽略：annals_ignore(action="add", dirs=["目录名"])');
          return lines.join('\n');
        }

        if (action !== 'add' && action !== 'remove' && action !== 'dismiss') {
          throw new Error(`annals_ignore 不认识 action「${action}」；可用：scan / list / add / remove / dismiss`);
        }

        const { ok, invalid } = parseRequestedDirs(args?.dirs);
        if (ok.length === 0 && invalid.length === 0) {
          throw new Error(`${action} 需要 dirs 参数（工作区内相对路径，如 [".dsh-meow"]）`);
        }
        const lines = [];
        if (invalid.length > 0) {
          lines.push(`不合法（必须是工作区内相对路径，不能是绝对路径、盘符或 \`日志\`）：${invalid.join('、')}`);
        }

        if (action === 'add') {
          const added = [];
          const skipped = [];
          const missing = [];
          const warnings = [];
          for (const dir of ok) {
            if (config.ignoreDirs.some((item) => item.toLowerCase() === dir.toLowerCase())) {
              skipped.push(dir);
              continue;
            }
            let stat;
            try {
              stat = statSync(join(cwd, dir));
            } catch {
              stat = undefined;
            }
            if (stat === undefined || !stat.isDirectory()) {
              missing.push(dir);
              continue;
            }
            const stats = scanDirStats(join(cwd, dir));
            if (stats.source > 0) {
              warnings.push(`⚠ \`${dir}\` 里有 ${stats.source} 个源码/文档文件（.js/.ts/.py/.md 等），忽略后这些改动不会再催日志。`);
            }
            config.ignoreDirs.push(dir);
            added.push(dir);
          }
          if (added.length > 0) await writeWorkspaceConfig(ctx, cwd, config, resolveWorkspacePolicy(ctx, session));
          if (added.length > 0) lines.push(`已加入忽略清单：${added.map((d) => `\`${d}\``).join('、')}`);
          if (skipped.length > 0) lines.push(`已在清单里（跳过）：${skipped.join('、')}`);
          if (missing.length > 0) lines.push(`目录不存在（未添加）：${missing.join('、')}`);
          if (warnings.length > 0) lines.push('', ...warnings);
          if (added.length > 0) lines.push('', '以后这些目录的改动不会再触发日志提醒。');
          return lines.join('\n');
        }

        if (action === 'remove') {
          const removed = [];
          const missing = [];
          for (const dir of ok) {
            const index = config.ignoreDirs.findIndex((item) => item.toLowerCase() === dir.toLowerCase());
            if (index < 0) {
              missing.push(dir);
            } else {
              config.ignoreDirs.splice(index, 1);
              removed.push(dir);
            }
            for (const key of Object.keys(config.dismissed)) {
              if (key.toLowerCase() === dir.toLowerCase()) delete config.dismissed[key];
            }
          }
          if (removed.length > 0) await writeWorkspaceConfig(ctx, cwd, config, resolveWorkspacePolicy(ctx, session));
          if (removed.length > 0) lines.push(`已从忽略清单移除：${removed.map((d) => `\`${d}\``).join('、')}`);
          if (missing.length > 0) lines.push(`不在清单里（跳过）：${missing.join('、')}`);
          return lines.join('\n');
        }

        // dismiss：用户对「要不要忽略」说了「不要」—— 7 天内不再为这些目录提示。
        const dismissed = [];
        const missing = [];
        for (const dir of ok) {
          let stat;
          try {
            stat = statSync(join(cwd, dir));
          } catch {
            stat = undefined;
          }
          if (stat === undefined || !stat.isDirectory()) {
            missing.push(dir);
            continue;
          }
          config.dismissed[dir] = new Date().toISOString();
          dismissed.push(dir);
          try {
            stateOf(session).unattributed.delete(dir);
          } catch { /* state 不可用不影响 dismiss 落盘 */ }
        }
        if (dismissed.length > 0) await writeWorkspaceConfig(ctx, cwd, config, resolveWorkspacePolicy(ctx, session));
        if (dismissed.length > 0) lines.push(`已暂缓提示 ${DISMISS_DAYS} 天：${dismissed.map((d) => `\`${d}\``).join('、')}`);
        if (missing.length > 0) lines.push(`目录不存在（跳过）：${missing.join('、')}`);
        return lines.join('\n');
      },
    }));
  }

  // ---- 5f. annals_write：写一条日志 -----------------------------------
  // 动机：写日志原来全靠模型手工排版 + 手跑生成器，而格式错是「静默错」——
  // 只有 build-index 才报，模型漏跑就没人知道。这个工具把机械部分接过去：
  // 拼骨架、算档位、追加、跑 build-index、非 0 回滚；「该不该记、记什么」仍归模型。
  // 默认只提交当日这一个文件（commit:false 可关），不把仓库里别的改动卷进来。
  if (enabled && wantWriteTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_write',
      description: WRITE_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '条目标题（会加粗，索引里显示的就是它）。一行，不含 `**`。要浓缩。',
          },
          body: {
            type: 'string',
            description: '正文段，**单行**（含换行会被拒）。多段内容拆到 items。',
          },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '子项，每条一行；可为空。',
          },
          project: {
            type: 'string',
            description: '可选。项目键，写「持续项目」时带；一次性杂事留空。优先归到注入的「可用项目键」里已有的键，确无才新造层级键（父/子，如 dsh、dsh/annals）；build-index 只校验语法、不拦新键。',
          },
          tier: {
            type: 'string',
            enum: ['A', 'B', 'C'],
            description: `可选。声明详略档（A≤${TIER_A_MAX}字 / B≤${TIER_B_MAX}字 / C 更多）。不填则工具按实测字数自动定档；填了但实测不符会被拒。`,
          },
          time: {
            type: 'string',
            description: '可选。不填就用工具执行时的本地时间；只有要指定别的时刻才传 HH:MM:SS。',
          },
          date: {
            type: 'string',
            description: '可选。日志日期 YYYY-MM-DD，默认今天。历史日期必须已有日志文件。',
          },
          dryRun: {
            type: 'boolean',
            description: '可选。true = 只校验并预览骨架，不写盘、不跑生成器、不提交。',
          },
          ref: {
            type: 'array',
            items: { type: 'string' },
            description: '可选。本条引用的条目 id / 文档，可多个；写成条目头 [ref=…] 多值键。',
          },
          supersedes: {
            type: 'array',
            items: { type: 'string' },
            description: '可选。本条取代的旧条目 id，可多个；写成条目头 [supersedes=…] 多值键。',
          },
          commit: {
            type: 'boolean',
            description: '可选。默认 true：校验通过后只提交这一个日志文件（`docs: <日期> <标题>`）。传 false 则只写不提交，自己 commit。',
          },
        },
        required: ['title', 'body'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_write 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_write 拿不到工作区目录：${String(error)}`);
        }
        return await writeLogEntry(ctx, cwd, session, args ?? {});
      },
    }));
  }

  /**
   * 读状态并按需注入一次询问引导。异步进行，不阻塞 agent/created。
   *
   * @param {object} agent - 新建的 agent。
   */
  async function bootstrap(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (presetSkipped(session)) return;
    let cwd;
    try {
      cwd = ctx.workingDirectory.get(session);
    } catch {
      return;
    }
    const kind = await classifyWorkspace(ctx, cwd);
    stateOf(session).workspace = kind;

    // 每个 agent 按自己的 cwd 注入「可用项目键」（每轮现读词表，函数式求值）。
    // 必须用 agent.ctx 而不是全局 ctx —— section 注册在调用方 scope，per-agent 才不会串台（#4）。
    if (enabled && wantSection && agent.ctx?.systemPrompt?.section) {
      try {
        agent.ctx.systemPrompt.section({
          name: 'annals-projects',
          order: 160,
          text: () => readVocabPrompt(cwd),
        });
      } catch (error) {
        ctx.logger?.warn?.(`annals: 项目键注入失败：${String(error)}`);
      }
    }

    if (kind !== 'undecided') return;
    try {
      agent.inject(makeUserMessage(BOOTSTRAP_TEXT, BOOTSTRAP_SUMMARY));
    } catch (error) {
      ctx.logger?.warn?.(`annals: 引导注入失败：${String(error)}`);
    }
  }

  if (enabled) {
    ctx.effect(() => ctx.on('agent/created', (payload) => {
      void bootstrap(payload?.agent).catch((error) => {
        ctx.logger?.warn?.(`annals: 引导失败：${String(error)}`);
      });
    }));
  }

  // ---- 5. 逐轮状态收集 ----------------------------------------------------
  function resetTurn(state, turn) {
    state.turn = turn;
    state.changed = false;
    state.wroteLog = false;
    state.queried = false;
    state.writtenPaths = new Set();
    state.userText = '';
    // 环境变更标记逐轮重置：上一轮装过插件不代表这一轮也在改环境。
    state.envWrite = false;
    // 路径基准按轮重置：上一轮盯的路径跟这一轮无关，留着只会让轮尾比对范围虚胖。
    state.pathStamps = undefined;
  }

  /**
   * 查官方 `workspaceChanges` 服务对**本轮**的改动清单。
   *
   * 为什么这么做：`tool/call` 那套关键词判定是在「猜」命令有没有写文件 ——
   * 猜不准（`form ` 里藏着 `rm `）。DSH 自带 `@deepseek-ai/dsh-workspace-changes`，
   * 每轮收尾时真的比对工作区快照，把「本轮改动了哪些文件」算出来，
   * 在 `agent/turn-stopping` 里追加一条 `workspace/changes` 事件（payload 只有 `{turn}`，
   * 摘要留在 Host 内存）。时序上它先跑完，所以这里读得到。
   *
   * 语义上**保守** —— 只在官方真的看得见时才采信：
   * - 有事件 → 采信。`total` 决定「改没改」，文件列表决定「日志写没写」
   * - 无事件 → **不采信**。`D:\AI\deepseek2` 这类非 git 目录下，官方服务只统计
   *   文件工具（write/edit）改的东西，shell 写文件它看不见，此时「无事件」不等于
   *   「没改动」。退回关键词判定，才是安全的
   *
   * @param {any} ctx - 宿主上下文。
   * @param {object} session - 会话对象。
   * @param {number} turn - 当前轮号。
   * @returns {{total: number, files: string[]} | undefined} 采信时的清单；undefined 表示不采信。
   */
  function officialChanges(ctx, session, turn) {
    let service;
    try {
      service = ctx.get?.('workspaceChanges');
    } catch {
      return undefined;
    }
    if (service === undefined || service === null || typeof service.summary !== 'function') return undefined;

    let events;
    try {
      events = session.snapshotEvents?.();
    } catch {
      return undefined;
    }
    if (!Array.isArray(events)) return undefined;

    // 同一轮可能追加多条（`turn/end` 会在轮后再补一次），以最后一条为准 ——
    // 与官方文档「The latest event for one turn replaces earlier ones」一致。
    let seq;
    for (const event of events) {
      if (event?.type === 'workspace/changes' && event.data?.turn === turn) seq = event.seq;
    }
    if (seq === undefined) return undefined;

    let summary;
    try {
      summary = service.summary(session.id, seq);
    } catch {
      return undefined;
    }
    if (summary === undefined || summary === null) return undefined;

    const files = Array.isArray(summary.files) ? summary.files : [];
    return {
      total: typeof summary.total === 'number' ? summary.total : files.length,
      files: files.map((file) => (typeof file?.path === 'string' ? file.path : '')).filter((path) => path.length > 0),
    };
  }

  // 供 turn-stopping 读取的「本轮是否该提醒」判定（纯函数，便于离线测试）。
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const type = event?.type;
    const data = event?.data;
    if (data === undefined || data === null) return;

    if (type === 'turn/start') {
      const turn = data.turn;
      if (typeof turn !== 'number') return;
      const state = stateOf(session);
      if (turn !== state.turn) resetTurn(state, turn);
      // 轮首记下今天日志文件的时间戳快照 —— 轮尾比它有没有变，就是「这轮写没写日志」。
      // 日期也一并存进 state：跨日长轮次必须以轮首那天为准。
      try {
        const cwd = ctx.workingDirectory.get(session);
        const date = localDate();
        state.logDate = date;
        state.logStamp = snapshotLogStamp(cwd, date);
        // 同时给整个工作区拍一张 —— 轮尾再拍一张，两张一样就是一字未动。
        // 这一次扫描同时覆盖改动 / 新建 / 删除，比猜命令行可靠得多。
        state.workspaceStamp = snapshotWorkspaceStamp(cwd);
      } catch {
        // 拿不到工作区 → 快照保持 undefined，轮尾退回关键词判定。
        state.logStamp = undefined;
        state.logDate = undefined;
        state.workspaceStamp = undefined;
      }
      // 补判工作区状态：错过 agent/created（会话恢复、插件热重载后继续旧会话）
      // 时 workspace 会是 undefined，不补判的话提醒永远不会触发。
      // 这里只判状态、不注入引导——引导只在 agent/created 时问一次。
      if (state.workspace === undefined) {
        try {
          const cwd = ctx.workingDirectory.get(session);
          void classifyWorkspace(ctx, cwd)
            .then((kind) => { state.workspace = kind; })
            .catch(() => {});
        } catch {
          // 拿不到工作区就保持 undefined，下个 turn 再试。
        }
      }
      return;
    }

    if (type === 'user/message') {
      // 只收用户本人说的话；插件注入的提醒、工具结果都不算。
      if (data.source?.kind !== 'user') return;
      const text = contentText(data.content);
      if (text.length > 0) stateOf(session).userText += `\n${text}`;
      return;
    }

    if (type !== 'tool/call') return;

    const tool = data.name;
    const args = parseArgs(data.arguments);
    const state = stateOf(session);

    // 记「这轮查过历史」。只记事实，不做任何判定 —— 判定在 turn-stopping 里。
    if (tool === 'annals_query') {
      state.queried = true;
      return;
    }

    if (WRITE_TOOLS.has(tool)) {
      // `file_path` 是结构化参数，不是猜的 —— 路径干净，可以直接判在不在工作区内。
      // 判不了的（拿不到 cwd、没有路径）一律当成在里面：宁可多报，不要漏报。
      let cwd;
      try {
        cwd = ctx.workingDirectory.get(session);
      } catch {
        cwd = undefined;
      }
      const target = args.file_path ?? args.path ?? '';
      if (!isInsideWorkspace(cwd, typeof target === 'string' ? target : '')) {
        // 写的是工作区外的文件（`D:\Temp` 探针、改插件本体）——这不算改工作区。
        return;
      }
      state.changed = true;
      if (typeof target === 'string' && target.length > 0) {
        try {
          state.writtenPaths.add(isAbsolute(target) ? target : join(cwd ?? '', target));
        } catch { /* 拼不出绝对路径就跳过，探测用不着它 */ }
      }
      // 「写没写日志」只看路径形状，这条路仍然可靠（结构化参数里 `日志\YYYY-MM-DD.md` 认得出）。
      if (typeof target === 'string' && LOG_PATH_RE.test(target)) {
        state.wroteLog = true;
        state.logDirty = true;
      }
      return;
    }

    if (SHELL_TOOLS.has(tool)) {
      const command = args.command ?? args.cmd ?? args.script ?? '';
      if (typeof command !== 'string' || command.length === 0) return;
      // 先记路径基准，**再**看关键词 —— 两条独立证据，别让关键词的结论决定要不要取证。
      //
      // 基准拍在 `tool/call` 这一刻是安全的：Host 是先把 `tool/call` 事件提交进会话，
      // 之后才真正 dispatch 命令（`dsh-agent-loop` 的 startCall），所以此刻的 stat
      // 一定早于命令执行。晚一拍就没基准了 —— `tool/result` 之后什么都看不出来。
      //
      // 只补**首次见到**的路径：同一路径第二次出现时若覆盖基准，
      // 「第一枪改了、第二枪没改」就会变成两张一样的戳，改动被抹掉。
      const paths = collectShellPaths(command);
      if (paths.length > 0) {
        const fresh = state.pathStamps === undefined ? paths : paths.filter((path) => !state.pathStamps.has(path));
        if (fresh.length > 0) {
          const stamps = snapshotPathStamps(fresh);
          if (stamps !== undefined) {
            if (state.pathStamps === undefined) state.pathStamps = new Map();
            for (const [path, stamp] of stamps) state.pathStamps.set(path, stamp);
          }
        }
      }
      if (!looksLikeShellWrite(command)) return;
      state.changed = true;
      // 环境变更（装/卸插件、改 DSH 家目录）单独记一笔：这类写入落在工作区外，
      // 工作区快照会判 false，但它是「改了运行环境」，值得单独催一次日志。
      if (isEnvMutation(command)) state.envWrite = true;
      // 这里**不再**用 `LOG_PATH_RE.test(command)` 判「写没写日志」——
      // 命令串是猜的：写得进 `Set-Content`，写不进 `[System.IO.File]::WriteAllText`；
      // 路径单反斜杠认得出、转义成双反斜杠就认不出；here-string 正文里的字样还会误命中。
      // 「写了没」统一交给 agent/turn-stopping 里的 mtime 比对（轮首快照 vs 轮尾快照）。
    }
  }));

  // ---- 5b. 漏查探测（只记，不打扰）----------------------------------------
  //
  // 这一步是「装门」实验的对照组。门装上了（工具 + 注入 + 触发词），但门装上不等于
  // 有人推 —— 两周后要回答「这扇门值不值得留」，只能靠数据。
  //
  // 它**不改任何行为**：不注入、不 steer、不拦工具、不写日志文件。唯一动作是往
  // `日志\annals-probe.jsonl` 追加一行。这是刻意的 —— 「每轮自动判断意图然后塞结果」
  // 正是 `RAG语义检索方案-未采用.md:326` 否决的那条路（意图分类最容易错，判错等于静默不检索），
  // 而每轮注入还会把 prompt 缓存命中率打到 0%。
  //
  // 探测什么：本轮写过的文件路径，拿它的文件名当查询词试一次。命中高分说明
  // 「这件事实在日志里写过，而这轮没查」—— 这就是一次可避免的重复。
  ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (!enabled || !wantQueryTool || !wantProbe) return;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (skipSubagents && session.header?.origin === 'subagent') return;
    if (presetSkipped(session)) return;
    const state = stateOf(session);
    if (state.workspace !== 'enabled') return;
    // 查过了就不算漏查 —— 这条判据的全部意义在于「该查而没查」。
    if (state.queried) return;
    // 没动过文件就没什么可重复的。
    if (!state.changed) return;

    let cwd;
    try {
      cwd = ctx.workingDirectory.get(session);
    } catch {
      return;
    }

    // 用本轮写过的路径当查询词。拿不到路径就跳过 —— 宁可漏记，不要瞎猜。
    const terms = state.writtenPaths.size > 0
      ? [...state.writtenPaths].slice(0, 3).map((p) => basename(p).replace(/\.[^.]+$/, ''))
      : [];
    if (terms.length === 0) return;

    try {
      const { entries } = loadLogs(join(cwd, LOG_DIR));
      if (entries.length === 0) return;
      const query = terms.join(' ');
      const result = searchLogs(entries, query, 3);
      // 只记「有明显命中」的情形。全库都没提过这些词，说明这确实是在做新东西。
      if (result.hits.length === 0) return;
      recordProbe(ctx, cwd, {
        tool: 'probe-miss',
        query,
        turn,
        hits: result.hits.length,
        top: result.hits[0] ? {
          date: result.hits[0].date,
          num: result.hits[0].num,
          title: result.hits[0].title,
          score: Number(result.hits[0].score.toFixed(2)),
        } : undefined,
      });
    } catch (error) {
      ctx.logger?.debug?.(`annals: 漏查探测失败（忽略）：${String(error)}`);
    }
  }));

  // ---- 6. 轮次收尾提醒 ----------------------------------------------------  // 两条互斥：没写日志 → 催写日志；写了日志但索引陈旧 → 催跑生成器。
  // 写日志那条优先，因为索引检查本来就要求日志先存在。
  ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (!enabled || !wantReminder) return;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (skipSubagents && session.header?.origin === 'subagent') return;
    if (presetSkipped(session)) return;

    const state = stateOf(session);
    if (state.workspace !== 'enabled') return;

    // 先问官方服务「这轮到底改了什么」。它和下面的工作区快照是**两条独立证据**，
    // 各有一段盲区，见下文 changed 处的说明 —— 两者取并集，谁也不是谁的兜底。
    const official = officialChanges(ctx, session, turn);

    let cwd;
    try {
      cwd = ctx.workingDirectory.get(session);
    } catch {
      cwd = undefined;
    }

    // 「日志写没写」不再问命令串，直接比对今天日志文件的时间戳：
    // 轮首（turn/start）记一次快照，轮尾再记一次，变了就是动过。
    // 这是客观信号 —— 读取文件不改 mtime，写入必然改，与用什么写法无关。
    // 返回 undefined 表示轮首没取到快照（拿不到工作区），此时退回关键词判定。
    const byStamp = cwd === undefined || state.logDate === undefined
      ? undefined
      : logChangedSince(state.logStamp, snapshotLogStamp(cwd, state.logDate));

    // 「改没改文件」同理，只是范围从「今天那个日志」扩到「整个工作区」。
    // 拍两张快照对比，一次同时抓住改动 / 新建 / 删除 —— 不再猜命令行写了什么。
    // 顺带拿到**具体变化路径**，供「像是别的插件在自动写」的自动发现用。
    const workspaceConfig = cwd === undefined ? undefined : readWorkspaceConfigSync(cwd);
    const changedPaths = cwd === undefined
      ? undefined
      : workspaceChangedPaths(
          state.workspaceStamp,
          snapshotWorkspaceStamp(cwd, workspaceConfig?.ignoreDirs),
          { cwd, ignoreDirs: workspaceConfig?.ignoreDirs },
        );
    const byWorkspace = changedPaths === undefined ? undefined : changedPaths.length > 0;

    // 第三条证据：命令串里**点名过**的那几个路径，轮尾重拍一遍看变没变。
    //
    // 补的是前两条共同的盲区。工作区快照只看得见工作区内，官方清单只看得见
    // 文件工具 —— 而 `Stop-Process`/`node -e "...WriteAllText('D:\Temp\x')"`
    // 这类 shell 写在工作区外时，两边都是瞎的，只剩关键词在猜。
    // 命令里写出来的绝对路径是确定的事实，stat 一下就有客观结论。
    const namedPaths = state.pathStamps === undefined ? [] : [...state.pathStamps.keys()];
    const stampsAfter = namedPaths.length === 0 ? undefined : snapshotPathStamps(namedPaths);
    const byPaths = stampsAfter === undefined
      ? undefined
      : pathStampsChangedSince(state.pathStamps, stampsAfter);

    // 「改没改」取三条证据的**并集**，不是谁优先。
    //
    // 三条证据各有各的盲区，谁也盖不住谁：
    // - 工作区快照：看得见工作区内的一切改动（含 shell 写的），但**看不见工作区外**
    // - 官方清单：文件工具改的工作区外文件也看得见，但 shell 写的一律看不见
    // - 点名路径：工作区外的 shell 写看得见，但只在命令串里出现绝对路径时才成立
    //   （`python gen.py` 这种跑脚本的，命令里根本没有目标路径）
    //
    // 曾经的写法是「快照拿到就全信快照」，结果是：改动落在工作区外（比如桌面）
    // 时快照判 false，官方清单明明看见了却永远轮不到 —— 该提醒的从不提醒。
    // 反过来只信官方也不行：shell 写工作区内时官方看不见，会漏。
    // 所以只要任一条说「改了」就是改了；两条都说没改才盖过关键词误报。
    //
    // 注意「点名路径」这一路的 false **不能当否决票**，只能当赞成票：
    // 它说 false 只意味着「我盯的那几处没动」，而它压根没盯过的地方太多 ——
    // `python gen.py` 里写着删库它也不知道。若让它参与否决，等于把
    // 「查不到」当成「没发生」，那正是这一路要修的病。
    // 所以下面只在它是 true 时投一票，否则完全不影响结论。
    const byPathsVote = byPaths === true;
    let changed;
    if (byWorkspace !== undefined || official !== undefined || byPathsVote) {
      changed = byWorkspace === true || byPathsVote || (official !== undefined && official.total > 0);
      if (!changed && state.changed) {
        ctx.logger?.info?.('annals: 客观证据都说没改，忽略命令行关键词误报');
      }
    } else {
      changed = state.changed;
    }

    let wroteLog = state.wroteLog;
    if (byStamp !== undefined) {
      // 时间戳说了算。state.wroteLog 只作兜底（并集，绝不会把「写了」翻成「没写」）。
      wroteLog = byStamp || state.wroteLog;
      // 补回粘性：以前 shell 分支命中时置 logDirty，让「索引没跑」跨轮继续催。
      // 现在改由快照判定，得在这里补上，否则当轮催完就断，下一轮不再提。
      if (byStamp) state.logDirty = true;
    }
    if (official !== undefined) {
      // 官方清单是另一条独立证据（文件工具改动，看得见更细的路径形态）。
      wroteLog = wroteLog || official.files.some((path) => LOG_PATH_RE.test(path));
    }

    // 6a. 该写日志却没写
    if (changed && !wroteLog && !state.reminded.has(turn) && !SKIP_RE.test(state.userText)) {
      state.reminded.add(turn);
      // 先更新「无归因变化」的跨轮计数。连续两轮都在变、又没有明确归属的目录，
      // 会在这里被点名 —— 这是「别的插件自动写记忆库」那类误报的出口。
      const auto = cwd === undefined || changedPaths === undefined
        ? undefined
        : updateUnattributedDirs(state, cwd, changedPaths, official?.files, turn, workspaceConfig);
      try {
        if (auto !== undefined) {
          agent.steer(makeUserMessage(autoIgnoreReminderText(auto.dir, auto.turns), AUTO_IGNORE_REMINDER_SUMMARY));
          const entry = state.unattributed.get(auto.dir);
          if (entry !== undefined) entry.prompted = true;
          ctx.logger?.info?.(`annals: 提醒疑似插件自动写目录 ${auto.dir}`);
        } else {
          agent.steer(makeUserMessage(REMINDER_TEXT, REMINDER_SUMMARY));
          ctx.logger?.info?.('annals: 已在 turn-stopping 提醒补写日志');
        }
      } catch (error) {
        ctx.logger?.warn?.(`annals: 提醒失败：${String(error)}`);
      }
      return;
    }

    // 6a-env. 改了运行环境却没写日志 —— 与「工作区改动」分开计。
    // 装/卸插件、写 DSH 配置落在工作区外，workspaceStamp 判 false，
    // 6a 永远催不到；这里单独问一句，避免「改了环境 = 没记录」的漏报。
    if (wantEnvReminder && state.envWrite && !wroteLog && !state.envReminded.has(turn) && !SKIP_RE.test(state.userText)) {
      state.envReminded.add(turn);
      try {
        agent.steer(makeUserMessage(ENV_REMINDER_TEXT, ENV_REMINDER_SUMMARY));
        ctx.logger?.info?.('annals: 已在 turn-stopping 提醒记录环境变更');
      } catch (error) {
        ctx.logger?.warn?.(`annals: 环境变更提醒失败：${String(error)}`);
      }
      return;
    }

    // 6b. 写了日志但索引没跟上（粘性：logDirty 留到索引确认新鲜为止）
    // 采信官方清单时，用「日志确实被改过」替代粘性的 logDirty —— 后者只在
    // tool/call 命中的那一轮置位，而官方看得见 shell 之外的更多写入途径。
    if (official !== undefined) {
      if (!wroteLog) return;
    } else if (!state.logDirty && byStamp !== true) {
      return;
    }
    if (state.remindedIndex.has(turn)) return;
    if (SKIP_RE.test(state.userText)) return;
    if (cwd === undefined) return;
    // 用轮首那天，不用轮尾重新算 —— 跨日时长轮次会比错文件。
    if (!isIndexStale(cwd, state.logDate ?? localDate())) {
      // 索引已是最新（模型跑过生成器），清掉粘性标记，别再打扰。
      state.logDirty = false;
      return;
    }
    state.remindedIndex.add(turn);
    try {
      agent.steer(makeUserMessage(INDEX_REMINDER_TEXT, INDEX_REMINDER_SUMMARY));
      ctx.logger?.info?.('annals: 已在 turn-stopping 提醒重跑生成器');
    } catch (error) {
      ctx.logger?.warn?.(`annals: 索引提醒失败：${String(error)}`);
    }
  }));

  // ---- 7. 会话销毁 --------------------------------------------------------
  ctx.effect(() => ctx.on('session/disposed', (session) => {
    states.delete(session);
  }));
}

// ============================================================================
// 判定常量
