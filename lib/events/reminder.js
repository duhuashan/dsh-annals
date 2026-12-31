import { isAbsolute, join, relative } from 'node:path';
import { LOG_PATH_RE, WRITE_TOOLS } from '../core/detection.js';
import { envSurfaceChangedPaths, resolveEnvScope, snapshotEnvSurface } from '../core/env-surface.js';
import { isIgnoredPath, isInsideWorkspace, logWroteInRange, readWorkspaceConfigSync, snapshotLogStamps } from '../core/impl.js';
import { localDate, makeUserMessage } from '../core/messages.js';
import { buildReminderMessage } from '../core/reminder-prompt.js';
import { isSessionMuted } from '../core/session-mutes.js';

// turn-stopping 提醒（从 core/apply.js 拆出）
//
// 判定分三段，顺序：文件事实 → 环境事实 → 自查提醒（nudge）；每轮至多一条 steer：
// - 文件事实：DSH 官方 workspaceChanges 摘要 total>0（官方看得到的工作区外文件也算），
//   或本轮成功 present 了文件。annals 不再自己扫描工作区主导「改没改」。
// - 环境事实：envReminder=true 时，轮首/轮尾快照相比真的变了的当前 DSH 实例环境文件。
// - 自查提醒：nudge=true 时，本轮调用过动手类工具、没写日志且前面两段都没发过提醒。
//
// 这个函数既在 agent/turn-stopping 里跑，也在官方 workspace/changes 事件晚到时由
// session-events 用 microtask 再跑一次；state.reminded 保证一轮最多一次。
const NUDGE_ACTION_TOOLS = new Set([
  ...WRITE_TOOLS,
  'bash', 'shell', 'pwsh', 'exec', 'run', 'terminal', 'terminal_send',
  'cua', 'cua_run_code', 'apply_patch', 'present',
  'subagent', 'subagent_fork', 'send_message',
]);

function sawActionIn(state) {
  if (!(state.toolCounts instanceof Map)) return false;
  for (const name of state.toolCounts.keys()) {
    if (NUDGE_ACTION_TOOLS.has(name)) return true;
  }
  return false;
}

export function evaluateReminder(ctx, d, session, agent, turn) {
  const { enabled, wantReminder, nudge, wantEnvReminder, skipSubagents, presetSkipped, stateOf, officialChanges } = d;
  if (!enabled || !wantReminder) return;
  if (session === undefined || session === null || agent === null || agent === undefined) return;
  if (skipSubagents && session.header?.origin === 'subagent') return;
  if (presetSkipped(session)) return;

  const state = stateOf(session);
  if (state.workspace !== 'enabled') return;

  let cwd;
  try {
    cwd = ctx.workingDirectory.get(session);
  } catch {
    cwd = undefined;
  }
  // 会话级显式开关：关掉后普通文件提醒和环境提醒都静音。
  // 每次判定现读磁盘，UI 切换立即生效；文件读不到按未静音处理。
  if (isSessionMuted(cwd, session.id)) return;

  // 本轮模型已显式判断「不需要写日志」（annals_skip）：抑制本轮所有收尾提醒。
  // 提醒只作兜底 —— 模型没判断也没写时才会发。
  if (state.skipped === true) return;

  const official = officialChanges(ctx, session, turn);
  if (official.error) {
    if (!d.warnedOfficialReadError) {
      d.warnedOfficialReadError = true;
      ctx.logger?.warn?.(`annals: workspaceChanges 摘要读取异常；本轮基础文件提醒不可用：${official.error}`);
    }
  } else if (!official.available) {
    if (!d.warnedNoOfficial) {
      d.warnedNoOfficial = true;
      ctx.logger?.warn?.('annals: workspaceChanges 服务不可用；基础变更提醒停用，只保留 present 与环境提醒');
    }
  } else if (!official.recorded) {
    // 服务存在但本轮尚无摘要：正常轮次是没变化；若官方监听排在 annals 后面，
    // 记下锚点，等 workspace/changes 事件到达后补偿重判（见 session-events.js）。
    state.pendingTurn = turn;
    state.pendingAgent = agent;
  }

  // 「日志写没写」：轮首轮尾比对所有日期日志文件的 mtime+size，只看落在本轮经过的
  // 日期区间（轮首日到轮尾当天）内的变化。跨零点后写次日日志也能认出来；
  // 读写都算过这一趟。它只是防重复提醒的记账，不是第二套变更监控。
  const byStamp = cwd === undefined || state.logDate === undefined || state.logStamps === undefined
    ? undefined
    : logWroteInRange(state.logStamps, snapshotLogStamps(cwd), state.logDate, localDate());

  // 本轮是否成功 present 过文件。正常走 session/event 实时标记；若插件在轮中途
  // 加载（错过事件），再查一次会话快照兜底。
  let presented = state.presented === true;
  let presentedFiles = Array.isArray(state.presentedFiles) ? [...state.presentedFiles] : [];
  if (!presented) {
    try {
      const events = session.snapshotEvents?.();
      if (Array.isArray(events)) {
        for (const event of events) {
          if (event?.type !== 'deliverables/presented'
            || event.data?.turn !== turn
            || !Array.isArray(event.data.files)
            || event.data.files.length === 0) continue;
          presented = true;
          for (const file of event.data.files) {
            const path = typeof file === 'string' ? file : (typeof file?.path === 'string' ? file.path : '');
            if (path.length > 0 && !presentedFiles.includes(path)) presentedFiles.push(path);
          }
        }
      }
      if (presented) {
        state.presented = true;
        state.presentedFiles = [...presentedFiles];
      }
    } catch {
      /* 快照拿不到就只认实时事件 */
    }
  }

  const workspaceConfig = cwd === undefined ? undefined : readWorkspaceConfigSync(cwd);
  const ignoreDirs = workspaceConfig?.ignoreDirs ?? [];
  let officialChanged = official.recorded && official.total > 0;
  let officialPathsForMessage = official.files;
  let officialTotalForMessage = official.total;
  let officialListTruncated = official.files.length < official.total;
  if (officialChanged && cwd !== undefined && ignoreDirs.length > 0 && official.files.length >= official.total) {
    // 忽略清单仍然有效：官方 files 是完整列表（未截断）且全部落在忽略目录里时，
    // 才把「官方 total>0」抵消。files 被 maxFiles 截断时证明不了全被忽略，宁可提醒。
    const kept = official.files.filter((path) => {
      try {
        const abs = isAbsolute(path) ? path : join(cwd, path);
        if (!isInsideWorkspace(cwd, abs)) return true;
        return !isIgnoredPath(relative(cwd, abs), ignoreDirs);
      } catch {
        return true;
      }
    });
    officialChanged = kept.length > 0;
    officialPathsForMessage = kept;
    officialTotalForMessage = kept.length;
    officialListTruncated = false;
  }
  const changedByFiles = officialChanged;
  const changed = changedByFiles || presented;

  let wroteLog = state.wroteLog;
  if (byStamp !== undefined) {
    wroteLog = byStamp || state.wroteLog;
  }
  if (official.recorded) {
    // 官方文件清单不再按工作区过滤：日志也可能出现在工作区外形态的路径里。
    wroteLog = wroteLog || official.files.some((path) => LOG_PATH_RE.test(path));
  }

  // 6a. 该写日志却没写
  if (changed && !wroteLog && !state.reminded.has(turn)) {
    state.reminded.add(turn);
    try {
      // 自动忽略候选跟着自建整区快照一起退出提醒主链：官方清单不告诉 annals
      // 「这次改动是谁做的」，把其中文件都当成「疑似别的插件自动写」会误伤
      // 正常的 shell 改动。忽略目录仍可手动用 annals_ignore 管理。
      const { text, summary } = buildReminderMessage(changedByFiles ? 'files' : 'present', {
        official: officialChanged
          ? { paths: officialPathsForMessage, total: officialTotalForMessage, truncated: officialListTruncated }
          : undefined,
        presentFiles: presented ? presentedFiles : [],
        tools: state.toolCounts,
      });
      agent.steer(makeUserMessage(text, summary));
      ctx.logger?.info?.('annals: 已在 turn-stopping 提醒补写日志');
    } catch (error) {
      ctx.logger?.warn?.(`annals: 提醒失败：${String(error)}`);
    }
    return;
  }

  // 6a-env. 当前 DSH 实例的环境文件（当前实例 scope）真的变了却没写日志。
  // 只在环境提醒开启、且本轮还没有普通文件提醒时触发；轮尾比对一次并缓存，残留轮内快照不变。
  let envChanged = false;
  let envPaths = [];
  if (wantEnvReminder && state.envSnapshot !== undefined) {
    if (state.envChanged === undefined) {
      try {
        const changedPaths = envSurfaceChangedPaths(
          state.envSnapshot,
          snapshotEnvSurface(resolveEnvScope(process.env)),
        );
        state.envChanged = Array.isArray(changedPaths) && changedPaths.length > 0;
        state.envChangedPaths = Array.isArray(changedPaths) ? changedPaths : [];
      } catch {
        state.envChanged = false;
        state.envChangedPaths = [];
      }
    }
    envChanged = state.envChanged === true;
    envPaths = Array.isArray(state.envChangedPaths) ? state.envChangedPaths : [];
  }
  if (
    wantEnvReminder
    && envChanged
    && !wroteLog
    && !state.reminded.has(turn)
    && !state.envReminded.has(turn)
  ) {
    state.reminded.add(turn);
    state.envReminded.add(turn);
    try {
      const { text, summary } = buildReminderMessage('env', {
        envPaths,
        tools: state.toolCounts,
      });
      agent.steer(makeUserMessage(text, summary));
      ctx.logger?.info?.('annals: 已在 turn-stopping 提醒记录环境变更');
    } catch (error) {
      ctx.logger?.warn?.(`annals: 环境变更提醒失败：${String(error)}`);
    }
    return;
  }

  // 6b. 自查提醒（nudge）：本轮调用过动手类工具却没写日志；不依据文件事实，
  // 只请模型凭本轮已有上下文自查，有值得记的写一条，没有就跳过。
  if (
    nudge
    && sawActionIn(state)
    && !wroteLog
    && !state.reminded.has(turn)
  ) {
    state.reminded.add(turn);
    try {
      const { text, summary } = buildReminderMessage('nudge', { tools: state.toolCounts });
      agent.steer(makeUserMessage(text, summary));
      ctx.logger?.info?.('annals: 已在 turn-stopping 发出自查提醒');
    } catch (error) {
      ctx.logger?.warn?.(`annals: 自查提醒失败：${String(error)}`);
    }
  }
}

export function registerReminder(ctx, d) {
  ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    evaluateReminder(ctx, d, agent?.session, agent, turn);
  }));
}
