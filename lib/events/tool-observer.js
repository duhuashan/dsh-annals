// 本轮工具调用次数 —— events/tool-observer.js
//
// 给提醒文案补充「本轮调用过哪些工具、各几次」的事实；nudge 开启时，这些工具名
// 也用来判断本轮是否调用过动手类工具（仍不把工具和文件改动做归因）。
// 挂在共享 tools/pre-execute 上，能覆盖经过执行管线的顶层调用和 PTC 嵌套调用；
// 不记参数、不判断成功失败，也不把工具和文件做对应。
export function registerToolObserver(ctx, d) {
  const { enabled, wantReminder, stateOf } = d;
  ctx.effect(() => ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (
        enabled
        && wantReminder
        && exec !== null
        && typeof exec === 'object'
        && exec.host === undefined
      ) {
        const session = exec.agent?.session;
        const name = typeof exec.name === 'string' ? exec.name.replace(/[\r\n]+/g, ' ').trim() : '';
        if (session !== undefined && session !== null && name.length > 0) {
          const state = stateOf(session);
          const callId = exec.callId === undefined || exec.callId === null ? undefined : String(exec.callId);
          if (callId === undefined || !state.toolCallIds.has(callId)) {
            if (callId !== undefined) state.toolCallIds.add(callId);
            state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1);
          }
        }
      }
    } catch (error) {
      ctx.logger?.debug?.(`annals: 工具调用观察失败（忽略）：${String(error)}`);
    }
    return next();
  }));
}
