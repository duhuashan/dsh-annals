import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, normalizeUserText, DEFAULT_LIMIT, MAX_LIMIT } from '../query.js';
import { idFor, SCHEMA_VERSION } from '../core/ids.js';
import { indexLinks, indexWorkspaceFiles, resolveTarget, findInLinks, findBareSuspects, renderOut, renderOutFile, renderIn, tallyBareLogRefs } from '../links.js';
import { planPromotion, VOCAB_HEADER } from '../projects.js';
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab } from '../../assets/log-parse.mjs';
import { LOG_PATH_RE, SHELL_TOOLS, SKIP_RE, WRITE_TOOLS, isEnvMutation, looksLikeShellWrite } from '../core/detection.js';
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isIndexStale, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamp, snapshotPathStamps, snapshotWorkspaceStamp, writeLogEntry, writeStateFile, writeWorkspaceConfig } from '../core/impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from '../core/messages.js';
import { DISMISS_DAYS, LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from '../core/paths.js';
import { BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INDEX_REMINDER_SUMMARY, INDEX_REMINDER_TEXT, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, PRESENT_REMINDER_SUMMARY, PRESENT_REMINDER_TEXT, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION } from '../core/prompts.js';
import { ANNALS_BODY } from '../core/resources.js';

// turn-stopping 提醒（从 core/apply.js 拆出）
//
// 判定分两层：
// - 基础层：DSH 官方 workspaceChanges 摘要 total>0（官方看得到的工作区外文件也算），
//   或本轮成功 present 了文件。annals 不再自己扫描工作区主导「改没改」。
// - 补漏层：supplement=true 时，用 shell 命令点名的绝对路径和关键词疑似写盘，补官方
//   看不到的仓库外/被忽略文件写入；DSH 环境变更提醒也归这一层。
//
// 这个函数既在 agent/turn-stopping 里跑，也在官方 workspace/changes 事件晚到时由
// session-events 用 microtask 再跑一次；state.reminded 保证一轮最多一次。
export function evaluateReminder(ctx, d, session, agent, turn) {
  const { enabled, wantReminder, supplement, wantEnvReminder, skipSubagents, presetSkipped, stateOf, officialChanges } = d;
  if (!enabled || !wantReminder) return;
  if (session === undefined || session === null || agent === null || agent === undefined) return;
  if (skipSubagents && session.header?.origin === 'subagent') return;
  if (presetSkipped(session)) return;

  const state = stateOf(session);
  if (state.workspace !== 'enabled') return;

  const official = officialChanges(ctx, session, turn);
  if (!official.available) {
    if (!d.warnedNoOfficial) {
      d.warnedNoOfficial = true;
      ctx.logger?.warn?.('annals: workspaceChanges 服务不可用；基础变更提醒停用，只保留 present 与高级补漏');
    }
  } else if (!official.recorded) {
    // 服务存在但本轮尚无摘要：正常轮次是没变化；若官方监听排在 annals 后面，
    // 记下锚点，等 workspace/changes 事件到达后补偿重判（见 session-events.js）。
    state.pendingTurn = turn;
    state.pendingAgent = agent;
  }

  let cwd;
  try {
    cwd = ctx.workingDirectory.get(session);
  } catch {
    cwd = undefined;
  }

  // 「日志写没写」：轮首轮尾比对今天日志文件的 mtime+size；读写都算过这一趟，
  // 只在写日志的轮次判写过。它只是防重复提醒的记账，不是第二套变更监控。
  const byStamp = cwd === undefined || state.logDate === undefined
    ? undefined
    : logChangedSince(state.logStamp, snapshotLogStamp(cwd, state.logDate));

  // 本轮是否成功 present 过文件。正常走 session/event 实时标记；若插件在轮中途
  // 加载（错过事件），再查一次会话快照兜底。
  let presented = state.presented === true;
  if (!presented) {
    try {
      const events = session.snapshotEvents?.();
      if (Array.isArray(events)) {
        presented = events.some((event) => event?.type === 'deliverables/presented'
          && event.data?.turn === turn
          && Array.isArray(event.data.files)
          && event.data.files.length > 0);
      }
    } catch {
      /* 快照拿不到就只认实时事件 */
    }
  }

  // 高级补漏：只补官方看不到的 shell 写盘。点名路径的 false 不否决；关键词只作
  // 疑似写盘的一票，因为官方对仓库外 shell 报 0 正是需要补漏的常态。
  const namedPaths = !supplement || state.pathStamps === undefined ? [] : [...state.pathStamps.keys()];
  const stampsAfter = namedPaths.length === 0 ? undefined : snapshotPathStamps(namedPaths);
  const byPaths = stampsAfter === undefined
    ? undefined
    : pathStampsChangedSince(state.pathStamps, stampsAfter);
  const byPathsVote = byPaths === true;
  const workspaceConfig = cwd === undefined ? undefined : readWorkspaceConfigSync(cwd);
  const ignoreDirs = workspaceConfig?.ignoreDirs ?? [];
  let officialChanged = official.recorded && official.total > 0;
  if (officialChanged && cwd !== undefined && ignoreDirs.length > 0 && official.files.length >= official.total) {
    // 忽略清单仍然有效：官方 files 是完整列表（未截断）且全部落在忽略目录里时，
    // 才把「官方 total>0」抵消。files 被 maxFiles 截断时证明不了全被忽略，宁可提醒。
    officialChanged = official.files.some((path) => {
      try {
        const abs = isAbsolute(path) ? path : join(cwd, path);
        if (!isInsideWorkspace(cwd, abs)) return true;
        return !isIgnoredPath(relative(cwd, abs), ignoreDirs);
      } catch {
        return true;
      }
    });
  }
  let changedByFiles = officialChanged;
  // 纯环境变更只命中关键词（如 dsh plugin add）：留给 6a-env 用专门文案提醒，
  // 不让通用「改过文件」的提醒抢在前面。真正观察到文件变化（官方 total 或路径戳）
  // 时仍按文件变化处理。
  const envOnlyShell = supplement && wantEnvReminder && state.envWrite && state.shellSuspect;
  if (!changedByFiles && supplement) {
    changedByFiles = byPathsVote || state.shellSuspect;
    if (!byPathsVote && envOnlyShell) changedByFiles = false;
  }
  const changed = changedByFiles || presented;

  let wroteLog = state.wroteLog;
  if (byStamp !== undefined) {
    wroteLog = byStamp || state.wroteLog;
    if (byStamp) state.logDirty = true;
  }
  if (official.recorded) {
    // 官方文件清单不再按工作区过滤：日志也可能出现在工作区外形态的路径里。
    wroteLog = wroteLog || official.files.some((path) => LOG_PATH_RE.test(path));
  }

  // 6a. 该写日志却没写
  if (changed && !wroteLog && !state.reminded.has(turn) && !SKIP_RE.test(state.userText)) {
    state.reminded.add(turn);
    try {
      // 自动忽略候选跟着自建整区快照一起退出提醒主链：官方清单不告诉 annals
      // 「这次改动是谁做的」，把其中文件都当成「疑似别的插件自动写」会误伤
      // 正常的 shell 改动。忽略目录仍可手动用 annals_ignore 管理。
      const text = changedByFiles ? REMINDER_TEXT : PRESENT_REMINDER_TEXT;
      const summary = changedByFiles ? REMINDER_SUMMARY : PRESENT_REMINDER_SUMMARY;
      agent.steer(makeUserMessage(text, summary));
      ctx.logger?.info?.('annals: 已在 turn-stopping 提醒补写日志');
    } catch (error) {
      ctx.logger?.warn?.(`annals: 提醒失败：${String(error)}`);
    }
    return;
  }

  // 6a-env. 改了运行环境却没写日志 —— 与文件改变分开计，只属高级补漏。
  if (supplement && wantEnvReminder && state.envWrite && !wroteLog && !state.envReminded.has(turn) && !SKIP_RE.test(state.userText)) {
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
  if (official.recorded) {
    if (!wroteLog) return;
  } else if (!state.logDirty && byStamp !== true) {
    return;
  }
  if (state.remindedIndex.has(turn)) return;
  if (SKIP_RE.test(state.userText)) return;
  if (cwd === undefined) return;
  // 用轮首那天，不用轮尾重新算 —— 跨日长轮次会比错文件。
  if (!isIndexStale(cwd, state.logDate ?? localDate())) {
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
}

export function registerReminder(ctx, d) {
  ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    evaluateReminder(ctx, d, agent?.session, agent, turn);
  }));
}
