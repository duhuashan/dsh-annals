// 高级补漏：在共享的 tools/pre-execute 层收集命令文本里点名的绝对路径。
//
// 不看工具名，也不判断「命令像不像写盘」：任何经过 pre-execute 的本地调用，
// 只要参数里带 command/cmd/script，就把其中的绝对路径作为候选；是否真的改了
// 由轮尾的 pathStamps 比对决定。
//
// 只在 supplement=true 时采集；监听器必须调用 next()，且任何异常都不能影响工具执行。
import { collectShellPaths, snapshotPathStamps } from '../core/impl.js';

/**
 * 从任意工具的参数里找命令文本。不按工具名白名单：ops_bash、pwsh、bash 或
 * 第三方 shell 工具只要参数沿用 command / cmd / script 字段就会被看到；
 * PTC 内嵌调用会作为独立 exec 再次经过 tools/pre-execute。
 * @param {unknown} args - exec.arguments。
 * @returns {string} 命令文本；没有则为空串。
 */
function commandText(args) {
  if (args === null || typeof args !== 'object') return '';
  const raw = args.command ?? args.cmd ?? args.script ?? '';
  return typeof raw === 'string' ? raw : '';
}

/**
 * 记录本轮补漏候选路径的轮内首次基准。只在 supplement 开启时收集。
 * 同一路径只记第一次，轮尾才有可比的「轮首戳」；重复命令覆盖基准会把
 * 当轮已发生的修改抹掉。
 * @param {any} ctx - 宿主上下文。
 * @param {object} d - apply 共享依赖。
 */
export function registerPathObserver(ctx, d) {
  const { enabled, supplement, stateOf } = d;
  ctx.effect(() => ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (enabled && supplement && exec !== null && typeof exec === 'object' && exec.host === undefined) {
        const command = commandText(exec.arguments);
        if (command.length > 0) {
          const session = exec.agent?.session;
          if (session !== undefined && session !== null) {
            const state = stateOf(session);
            const paths = collectShellPaths(command);
            if (paths.length > 0) {
              const fresh = state.pathStamps === undefined
                ? paths
                : paths.filter((path) => !state.pathStamps.has(path));
              if (fresh.length > 0) {
                const stamps = snapshotPathStamps(fresh);
                if (stamps !== undefined) {
                  if (state.pathStamps === undefined) state.pathStamps = new Map();
                  for (const [path, stamp] of stamps) state.pathStamps.set(path, stamp);
                }
              }
            }
          }
        }
      }
    } catch (error) {
      ctx.logger?.debug?.(`annals: 补漏观察失败（忽略）：${String(error)}`);
    }
    return next();
  }));
}
