// 停用预设的 per-Agent 工具掩码。
//
// 插件工具注册在 profile 根作用域，会被 Agent 继承；chat / minimal 的 complete
// persona 只挡系统提示，挡不住这些工具。这里在 agent.ctx 上调用 DSH 的
// tools.restrict({ deny })，按 Agent 隐藏它们，并跟随预设切换解除/重装。

const ANNALS_TOOL_NAMES = Object.freeze([
  'annals_init',
  'annals_query',
  'annals_read',
  'annals_ignore',
  'annals_write',
  'annals_skip',
]);

export function registerPresetTools(ctx, d) {
  const { enabled, presetNameSkipped, presetOf } = d;
  /** @type {Map<object, () => void>} agent -> 解除当前工具掩码的函数 */
  const masks = new Map();

  function loggerWarn(message) {
    try {
      ctx.logger?.warn?.(message);
    } catch {
      /* 日志服务失败不影响插件 */
    }
  }

  function releaseMask(agent) {
    const release = masks.get(agent);
    if (release === undefined) return;
    masks.delete(agent);
    try {
      release();
    } catch (error) {
      loggerWarn(`annals: 解除预设工具掩码失败：${String(error)}`);
    }
  }

  function releaseAll() {
    for (const agent of [...masks.keys()]) releaseMask(agent);
  }

  /**
   * 按 agent 当前预设同步工具掩码。
   * @param {object | undefined} agent - Agent 对象。
   * @param {string | undefined} [presetOverride] - 预设切换事件带来的新预设 id。
   */
  function sync(agent, presetOverride) {
    if (!agent || !agent.session) return;
    const preset = presetOverride !== undefined ? presetOverride : presetOf?.(agent.session);
    const skipped = presetNameSkipped?.(preset) === true;
    const active = masks.has(agent);
    if (!skipped) {
      if (active) releaseMask(agent);
      return;
    }
    if (active) return;

    const tools = agent.ctx?.tools;
    if (!tools || typeof tools.restrict !== 'function') {
      loggerWarn('annals: 当前会话停用了日志系统，但宿主没有按 Agent 限制工具的能力；annals 工具仍可能可见');
      return;
    }
    try {
      const release = tools.restrict({ deny: ANNALS_TOOL_NAMES });
      masks.set(agent, typeof release === 'function' ? release : () => {});
    } catch (error) {
      loggerWarn(`annals: 停用预设时隐藏工具失败：${String(error)}`);
    }
  }

  function findAgent(sessionId) {
    try {
      const agents = ctx.get?.('agents') ?? ctx.agents;
      return agents?.get?.(sessionId);
    } catch {
      return undefined;
    }
  }

  if (!enabled) return;
  ctx.effect(
    () => ctx.on('agent/created', ({ agent } = {}) => sync(agent)),
    'annals: preset tools on agent/created',
  );
  ctx.effect(
    () => ctx.on('agent-preset/selected', (sessionId, preset) => {
      const agent = findAgent(sessionId);
      if (agent) sync(agent, preset);
    }),
    'annals: preset tools on selected',
  );
  // 插件热重载/恢复旧会话时可能错过 agent/created；在每轮首个模型步骤前补一次同步。
  ctx.effect(
    () => ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/start') return;
      const agent = findAgent(session?.id);
      if (agent) sync(agent);
    }),
    'annals: preset tools on turn/start',
  );
  ctx.effect(
    () => () => releaseAll(),
    'annals: preset tools cleanup',
  );
}
