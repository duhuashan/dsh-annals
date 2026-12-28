// 插件 apply —— core/apply.js（薄编排：skill/section/persona + 共享 deps，其余拆到 tools/ 与 events/）
import { readArray, readFlag, resolvePersonaText } from './impl.js';
import { SKILL_DESCRIPTION, SKILL_NAME } from './paths.js';
import { SECTION_TEXT } from './prompts.js';
import { ANNALS_BODY } from './resources.js';
import { registerInitTool } from '../tools/init.js';
import { registerQueryTool } from '../tools/query.js';
import { registerLinksTool } from '../tools/links.js';
import { registerIgnoreTool } from '../tools/ignore.js';
import { registerWriteTool } from '../tools/write.js';
import { registerAgentCreated } from '../events/agent-created.js';
import { registerSessionEvents } from '../events/session-events.js';
import { registerPathObserver } from '../events/path-observer.js';
import { registerToolObserver } from '../events/tool-observer.js';
import { registerProbeMiss } from '../events/probe-miss.js';
import { registerReminder } from '../events/reminder.js';
import { registerDispose } from '../events/dispose.js';
import { installWebApi } from '../web/api.js';

/** Read a host service without requiring it to exist (older or partial hosts). */
function serviceOf(ctx, name) {
  try {
    const got = ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    if (got) return got;
  } catch {
    /* 再试直接属性 */
  }
  try {
    return ctx ? ctx[name] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 取一个注册工作区的主目录。
 *
 * DSH 0.4 移除了 `Workspace.path`：workspace 通过 defaultEnvironmentId 拥有
 * 默认环境，主目录由 `ctx.workspaceRegistry.environments.mainDirectory(id)` 给出。
 * 0.3 没有 `environments`，继续走旧的 `w.path`。读取失败只返回空串，不让上层中断。
 */
export function workspaceMainDirectory(reg, w) {
  if (!w) return '';
  try {
    const envs = reg && reg.environments;
    if (
      envs &&
      typeof envs.mainDirectory === 'function' &&
      typeof w.defaultEnvironmentId === 'string' &&
      w.defaultEnvironmentId
    ) {
      const dir = envs.mainDirectory(w.defaultEnvironmentId);
      if (typeof dir === 'string' && dir.length > 0) return dir;
    }
  } catch {
    /* 0.4 环境读取失败时再试旧字段 */
  }
  return typeof w.path === 'string' ? w.path : '';
}

/**
 * 把 session id 解析到工作区。先问 live agent（刚恢复/新建的会话未必已进
 * workspaceRegistry 的 sessionIds），再查注册表；解析不到就返回 undefined，
 * 让 /annals/api/mute 返回 404，绝不拿客户端传来的 cwd。
 */
export function resolveWorkspaceForSession(ctx, sid) {
  try {
    const agents = serviceOf(ctx, 'agents');
    const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : undefined;
    if (agent && agent.session) {
      try {
        const cwd = ctx.workingDirectory.get(agent.session);
        if (typeof cwd === 'string' && cwd.length > 0) return cwd;
      } catch {
        /* 继续查注册表 */
      }
    }
  } catch {
    /* 服务不可用则继续查注册表 */
  }
  try {
    const reg = serviceOf(ctx, 'workspaceRegistry');
    if (reg && typeof reg.list === 'function') {
      for (const w of reg.list()) {
        if (w && Array.isArray(w.sessionIds) && w.sessionIds.includes(sid)) {
          const cwd = workspaceMainDirectory(reg, w);
          if (cwd) return cwd;
        }
      }
    }
  } catch {
    /* 忽略 */
  }
  return undefined;
}

/** All candidate workspace roots for the read API: registry workspaces first, then fallbacks. */
export function collectWorkspaceDirectories(ctx, cwdService, fallbackCwd = process.cwd()) {
  const out = [];
  try {
    const reg = serviceOf(ctx, 'workspaceRegistry');
    if (reg && typeof reg.list === 'function') {
      for (const w of reg.list()) {
        const dir = workspaceMainDirectory(reg, w);
        if (dir) out.push(dir);
      }
    }
  } catch {
    /* 工作区注册表不可用时降级到默认目录 */
  }
  const dd = cwdService && cwdService.defaultDirectory;
  if (dd) out.push(dd);
  out.push(fallbackCwd);
  return out;
}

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
   * 读 preset 用可选服务 `agentPresets.presetForSession(session)`（host 预设注册表提供）——
   * 该服务不在必需 inject 里；没有它时 disabledPresets 只是不生效，插件照常加载。
   * 不能用 `session.header.agentPreset`：header 初始值恒为 standard，真实选择是后续
   * `agent-preset/selected` 事件追加的。
   */
  function presetSkipped(session) {
    if (disabledPresets.length === 0) return false;
    let preset;
    try {
      const presets = ctx.get?.('agentPresets') ?? ctx.agentPresets;
      preset = presets?.presetForSession?.(session);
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
   * logStamps：本轮轮首给所有日期日志文件拍的时间戳表（`undefined` = 没取到）。
   *   轮尾重拍，比对落在 `[logDate, 轮尾当天]` 内的变化：跨零点后写次日日志
   *   也算写过；只改更早日期的旧日志不算。
   * pathStamps：高级补漏开启时，命令串里点名的绝对路径在首次遇到时拍下的戳。
   *   键是路径，值是 `${mtimeMs}:${size}` 或 `'absent'`。
   * envSnapshot：高级补漏开启时，本轮轮首的当前实例环境文件快照。
   * envChanged：轮尾首次比对后的缓存结果；本轮未比对前为 undefined。
   * envChangedPaths：与 envChanged 同一次比对得到的实际变化路径。
   * presentedFiles：本轮 present 交付事件里的文件路径。
   * toolCounts / toolCallIds：本轮进入本地 tools/pre-execute 的工具名次数（按 callId 去重）。
   * pendingTurn / pendingAgent：本轮在 `agent/turn-stopping` 时官方摘要还没写入的补偿锚点。
   *   官方 `workspace/changes` 事件到达后由 session-events 重新执行提醒判定。
   * @type {Map<object, {turn: number, presented: boolean, presentedFiles: string[], wroteLog: boolean, toolCounts: Map<string, number>, toolCallIds: Set<string>, logStamps: (Map<string, {mtimeMs: number, size: number}> | undefined), logDate: string | undefined, pathStamps: (Map<string, string> | undefined), envSnapshot: (object | undefined), envChanged: (boolean | undefined), envChangedPaths: (string[] | undefined), pendingTurn: (number | undefined), pendingAgent: (object | undefined), userText: string, reminded: Set<number>, envReminded: Set<number>, workspace: string | undefined}>}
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
        presentedFiles: [],
        wroteLog: false,
        toolCounts: new Map(),
        toolCallIds: new Set(),
        queried: false,
        writtenPaths: new Set(),
        logStamps: undefined,
        logDate: undefined,
        pathStamps: undefined,
        envSnapshot: undefined,
        envChanged: undefined,
        envChangedPaths: undefined,
        pendingTurn: undefined,
        pendingAgent: undefined,
        userText: '',
        reminded: new Set(),
        envReminded: new Set(),
        workspace: undefined,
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
    state.presentedFiles = [];
    state.wroteLog = false;
    state.toolCounts = new Map();
    state.toolCallIds = new Set();
    state.queried = false;
    state.writtenPaths = new Set();
    state.pendingTurn = undefined;
    state.pendingAgent = undefined;
    state.userText = '';
    // 环境快照/结论逐轮重置：上一轮改过环境不代表这一轮也在改。
    // envSnapshot 由 session-events 在 turn/start 拍；错过则保持 undefined，本轮不判。
    state.envSnapshot = undefined;
    state.envChanged = undefined;
    state.envChangedPaths = undefined;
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
   * @returns {{available: boolean, recorded: boolean, total: number, files: string[], error?: string}}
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

    const readFailed = (error) => ({
      available: true,
      recorded: false,
      total: 0,
      files: [],
      error: String(error?.message ?? error),
    });
    if (typeof session.snapshotEvents !== 'function') {
      return readFailed('snapshotEvents 不可用');
    }

    let events;
    try {
      events = session.snapshotEvents();
    } catch (error) {
      return readFailed(`snapshotEvents 读取失败：${String(error?.message ?? error)}`);
    }
    if (!Array.isArray(events)) return readFailed('snapshotEvents 返回值不是数组');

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
    } catch (error) {
      return readFailed(`summary 读取失败：${String(error?.message ?? error)}`);
    }
    if (summary === undefined || summary === null) return readFailed(`summary(${seq}) 缺失`);

    const files = Array.isArray(summary.files) ? summary.files : [];
    return {
      available: true,
      recorded: true,
      total: typeof summary.total === 'number' ? summary.total : files.length,
      files: files.map((file) => (typeof file?.path === 'string' ? file.path : '')).filter((path) => path.length > 0),
    };
  }

  const d = { ctx, enabled, wantSkill, wantSection, wantPersona, wantReminder, supplement, wantEnvReminder, wantInitTool, wantQueryTool, wantLinksTool, wantWriteTool, wantProbe, skipSubagents, disabledPresets, presetSkipped, states, stateOf, resetTurn, officialChanges, warnedNoOfficial: false, warnedOfficialReadError: false };
  registerInitTool(ctx, d);
  registerQueryTool(ctx, d);
  registerLinksTool(ctx, d);
  registerIgnoreTool(ctx, d);
  registerWriteTool(ctx, d);
  registerAgentCreated(ctx, d);
  registerSessionEvents(ctx, d);
  registerPathObserver(ctx, d);
  registerToolObserver(ctx, d);
  registerProbeMiss(ctx, d);
  registerReminder(ctx, d);
  registerDispose(ctx, d);

  // ---- 8. Web UI 路由：日志只读 API + 会话级暂停开关（有 webServer 才挂） --------
  // 用 ctx.inject 可选注入：webServer 可能在 apply 之后才激活，直接 ctx.get 会拿到 undefined；
  // 可选注入在依赖缺席时（CLI）回调不跑，也不阻断插件加载。
  // 日志 View 不依赖 enabled；会话开关的 available 由 writeAvailable 动态返回 enabled && writeTool。
  // 路由本身不随 enabled 摘除，否则关掉总开关后 /annals/api 不注册，客户端会报 JSON 解析失败。
  /** 取当前会话对象（用于工具策略、子代理归属）；只认宿主活着的会话。 */
  function resolveLiveSession(sid) {
    if (typeof sid !== 'string' || sid.length === 0) return undefined;
    try {
      const agents = (ctx.get && ctx.get('agents')) ?? ctx.agents;
      const agent = agents && typeof agents.get === 'function' ? agents.get(sid) : undefined;
      if (agent && agent.session) return agent.session;
    } catch {
      /* 继续查 session store */
    }
    try {
      const sessions = (ctx.get && ctx.get('sessions')) ?? ctx.sessions;
      if (sessions && typeof sessions.get === 'function') return sessions.get(sid);
    } catch {
      /* 忽略 */
    }
    return undefined;
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (c) => {
      c.effect(
        () =>
          installWebApi(c.webServer, {
            cwds: () => collectWorkspaceDirectories(ctx, c.workingDirectory),
            workspaceForSession: (sid) => resolveWorkspaceForSession(ctx, sid),
            writeAvailable: () => enabled && wantWriteTool,
            editAvailable: () => enabled,
            // 备忘录只看自己的开关，不叠总开关：关掉日志提醒时仍可单独用它。
            memoAvailable: () => readFlag(config, 'memo', false),
            ctx,
            sessionForSession: resolveLiveSession,
          }),
        'annals: web api',
      );
    });
  }
}
