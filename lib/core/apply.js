// 插件 apply —— core/apply.js（薄编排：skill/section/persona + 共享 deps，其余拆到 tools/ 与 events/）
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, normalizeUserText, DEFAULT_LIMIT, MAX_LIMIT } from '../query.js';
import { idFor, SCHEMA_VERSION } from './ids.js';
import { indexLinks, indexWorkspaceFiles, resolveTarget, findInLinks, findBareSuspects, renderOut, renderOutFile, renderIn, tallyBareLogRefs } from '../links.js';
import { planPromotion, VOCAB_HEADER } from '../projects.js';
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab } from '../../assets/log-parse.mjs';
import { LOG_PATH_RE, SHELL_TOOLS, SKIP_RE, WRITE_TOOLS, isEnvMutation, looksLikeShellWrite } from './detection.js';
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isIndexStale, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamp, snapshotPathStamps, snapshotWorkspaceStamp, updateUnattributedDirs, workspaceChangedPaths, writeLogEntry, writeStateFile, writeWorkspaceConfig } from './impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from './messages.js';
import { DISMISS_DAYS, LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from './paths.js';
import { AUTO_IGNORE_REMINDER_SUMMARY, BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INDEX_REMINDER_SUMMARY, INDEX_REMINDER_TEXT, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION, autoIgnoreReminderText } from './prompts.js';
import { ANNALS_BODY } from './resources.js';
import { registerInitTool } from '../tools/init.js';
import { registerQueryTool } from '../tools/query.js';
import { registerLinksTool } from '../tools/links.js';
import { registerIgnoreTool } from '../tools/ignore.js';
import { registerWriteTool } from '../tools/write.js';
import { registerAgentCreated } from '../events/agent-created.js';
import { registerSessionEvents } from '../events/session-events.js';
import { registerShellObserver } from '../events/shell-observer.js';
import { registerProbeMiss } from '../events/probe-miss.js';
import { registerReminder } from '../events/reminder.js';
import { registerDispose } from '../events/dispose.js';
import { installWebApi } from '../web/api.js';

export function apply(ctx, config = {}) {
  const enabled = readFlag(config, 'enabled');
  const wantSkill = readFlag(config, 'skill');
  const wantSection = readFlag(config, 'section');
  const wantPersona = readFlag(config, 'persona', false);
  const wantReminder = readFlag(config, 'reminder');
  const supplement = readFlag(config, 'supplement', false);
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
   * pathStamps：高级补漏开启时，命令串里点名的绝对路径在首次遇到时拍下的戳。
   *   键是路径，值是 `${mtimeMs}:${size}` 或 `'absent'`。
   * shellSuspect：本轮见过疑似写盘的 shell 命令（只给高级补漏用，不参与基础判定）。
   * pendingTurn / pendingAgent：本轮在 `agent/turn-stopping` 时官方摘要还没写入的补偿锚点。
   *   官方 `workspace/changes` 事件到达后由 session-events 重新执行提醒判定。
   * @type {Map<object, {turn: number, presented: boolean, wroteLog: boolean, logDirty: boolean, logStamp: ({mtimeMs: number, size: number} | null | undefined), logDate: string | undefined, pathStamps: (Map<string, string> | undefined), shellSuspect: boolean, pendingTurn: (number | undefined), pendingAgent: (object | undefined), userText: string, reminded: Set<number>, remindedIndex: Set<number>, envWrite: boolean, envReminded: Set<number>, workspace: string | undefined, unattributed: Map<string, {count: number, lastTurn: number, files: number, prompted: boolean}>}>}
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
        presented: false,
        wroteLog: false,
        queried: false,
        writtenPaths: new Set(),
        logDirty: false,
        logStamp: undefined,
        logDate: undefined,
        pathStamps: undefined,
        shellSuspect: false,
        pendingTurn: undefined,
        pendingAgent: undefined,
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

  // ---- 5. 逐轮状态收集 ----------------------------------------------------
  function resetTurn(state, turn) {
    state.turn = turn;
    state.presented = false;
    state.wroteLog = false;
    state.queried = false;
    state.writtenPaths = new Set();
    state.shellSuspect = false;
    state.pendingTurn = undefined;
    state.pendingAgent = undefined;
    state.userText = '';
    // 环境变更标记逐轮重置：上一轮装过插件不代表这一轮也在改环境。
    state.envWrite = false;
    // 路径基准按轮重置：上一轮盯的路径跟这一轮无关，留着只会让轮尾比对范围虚胖。
    state.pathStamps = undefined;
  }

  /**
   * 查官方 `workspaceChanges` 服务对**本轮**的改动清单。
   *
   * 官方摘要是基础层唯一的文件变化证据：`total > 0` 即本轮变过，不再按工作区过滤。
   * 返回三态，不能把「服务缺失」和「本轮无记录」都压成一个 undefined：
   * - available=false：服务不存在／接口不完整。基础层停用，调用方负责告警一次。
   * - available=true, recorded=false：本轮尚无摘要。正常是没变化；也可能是官方的
   *   `agent/turn-stopping` 晚于 annals 执行，annals 会在 `workspace/changes` 事件到达后补偿重判。
   * - available=true, recorded=true：`total` 决定改没改，`files` 供日志判定与自动忽略使用。
   *
   * @param {any} ctx - 宿主上下文。
   * @param {object} session - 会话对象。
   * @param {number} turn - 当前轮号。
   * @returns {{available: boolean, recorded: boolean, total: number, files: string[]}}
   */
  function officialChanges(ctx, session, turn) {
    const unavailable = { available: false, recorded: false, total: 0, files: [] };
    let service;
    try {
      service = ctx.get?.('workspaceChanges');
    } catch {
      return unavailable;
    }
    if (service === undefined || service === null || typeof service.summary !== 'function') return unavailable;
    const noRecord = { available: true, recorded: false, total: 0, files: [] };

    let events;
    try {
      events = session.snapshotEvents?.();
    } catch {
      return noRecord;
    }
    if (!Array.isArray(events)) return noRecord;

    // 同一轮可能追加多条（`turn/end` 会在轮后再补一次），以最后一条为准 ——
    // 与官方文档「The latest event for one turn replaces earlier ones」一致。
    let seq;
    for (const event of events) {
      if (event?.type === 'workspace/changes' && event.data?.turn === turn) seq = event.seq;
    }
    if (seq === undefined) return noRecord;

    let summary;
    try {
      summary = service.summary(session.id, seq);
    } catch {
      return noRecord;
    }
    if (summary === undefined || summary === null) return noRecord;

    const files = Array.isArray(summary.files) ? summary.files : [];
    return {
      available: true,
      recorded: true,
      total: typeof summary.total === 'number' ? summary.total : files.length,
      files: files.map((file) => (typeof file?.path === 'string' ? file.path : '')).filter((path) => path.length > 0),
    };
  }

  const d = { ctx, enabled, wantSkill, wantSection, wantPersona, wantReminder, supplement, wantEnvReminder, wantInitTool, wantQueryTool, wantLinksTool, wantWriteTool, wantProbe, skipSubagents, disabledPresets, presetSkipped, states, stateOf, resetTurn, officialChanges, warnedNoOfficial: false };
  registerInitTool(ctx, d);
  registerQueryTool(ctx, d);
  registerLinksTool(ctx, d);
  registerIgnoreTool(ctx, d);
  registerWriteTool(ctx, d);
  registerAgentCreated(ctx, d);
  registerSessionEvents(ctx, d);
  registerShellObserver(ctx, d);
  registerProbeMiss(ctx, d);
  registerReminder(ctx, d);
  registerDispose(ctx, d);

  // ---- 8. Web UI 只读日志路由（有 webServer 才挂，CLI/无 web 场景零影响） ----------
  // 用 ctx.inject 可选注入：webServer 可能在 apply 之后才激活，直接 ctx.get 会拿到 undefined；
  // 可选注入在依赖缺席时（CLI）回调不跑，也不阻断插件加载。
  // 日志 View 是只读浏览，不依赖 enabled（总开关只管技能、规矩、工具和提醒）；
  // 否则关掉总开关后 /annals/api 不注册，客户端会报 JSON 解析失败。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (c) => {
      c.effect(
        () =>
          installWebApi(c.webServer, {
            cwds: () => {
              const out = [];
              try {
                const reg = ctx.get && ctx.get('workspaceRegistry');
                if (reg && typeof reg.list === 'function') {
                  for (const w of reg.list()) {
                    if (w && typeof w.path === 'string' && w.path) out.push(w.path);
                  }
                }
              } catch {
                /* 工作区注册表不可用时降级到默认目录 */
              }
              const dd = c.workingDirectory && c.workingDirectory.defaultDirectory;
              if (dd) out.push(dd);
              out.push(process.cwd());
              return out;
            },
            workspaceForSession: (sid) => {
              try {
                const reg = ctx.get && ctx.get('workspaceRegistry');
                if (reg && typeof reg.list === 'function') {
                  for (const w of reg.list()) {
                    if (w && Array.isArray(w.sessionIds) && w.sessionIds.includes(sid)) return w.path;
                  }
                }
              } catch {
                /* 忽略 */
              }
              return undefined;
            },
          }),
        'annals: web api',
      );
    });
  }
}
