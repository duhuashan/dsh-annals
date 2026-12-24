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
import { LOG_PATH_RE, SKIP_RE, WRITE_TOOLS } from '../core/detection.js';
import { resolveEnvScope, snapshotEnvSurface } from '../core/env-surface.js';
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamps, snapshotPathStamps, snapshotWorkspaceStamp, updateUnattributedDirs, workspaceChangedPaths, writeLogEntry, writeStateFile, writeWorkspaceConfig } from '../core/impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from '../core/messages.js';
import { DISMISS_DAYS, LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from '../core/paths.js';
import { AUTO_IGNORE_REMINDER_SUMMARY, BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION, autoIgnoreReminderText } from '../core/prompts.js';
import { ANNALS_BODY } from '../core/resources.js';
import { evaluateReminder } from './reminder.js';

// session/event 轮次追踪（从 core/apply.js 拆出）
export function registerSessionEvents(ctx, d) {
  const { enabled, stateOf, resetTurn, supplement, wantEnvReminder } = d;
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const type = event?.type;
    const data = event?.data;
    if (data === undefined || data === null) return;

    // present 成功后的持久事件：交付文件可能在工作区外，也可能由 PTC 嵌套调用产生。
    // 这是宿主给的结构化事实，不再从工具名或命令串猜。
    if (type === 'deliverables/presented') {
      const files = Array.isArray(data.files) ? data.files : [];
      if (files.length === 0) return;
      const state = stateOf(session);
      if (typeof data.turn === 'number' && state.turn !== -1 && data.turn !== state.turn) return;
      state.presented = true;
      return;
    }

    if (type === 'turn/start') {
      const turn = data.turn;
      if (typeof turn !== 'number') return;
      const state = stateOf(session);
      if (turn !== state.turn) resetTurn(state, turn);
      // 轮首记下所有日期日志文件的时间戳表 —— 轮尾比区间内有没有文件变，就是
      // 「这轮写没写日志」。所有日期一起记，跨零点后写次日日志也能认出来。
      try {
        const cwd = ctx.workingDirectory.get(session);
        const date = localDate();
        state.logDate = date;
        state.logStamps = snapshotLogStamps(cwd);
      } catch {
        // 拿不到工作区 → 日志戳判不了，只保留官方摘要与其他结构化事实。
        state.logStamps = undefined;
        state.logDate = undefined;
      }
      // 环境观察轮首基线：只比对当前实例的环境配置文件/本地插件源码。
      // 只在高级补漏与环境提醒都打开时采集；错过 turn/start 的轮次没有基线，不判。
      state.envChanged = undefined;
      if (enabled && supplement && wantEnvReminder) {
        try {
          state.envSnapshot = snapshotEnvSurface(resolveEnvScope(process.env));
        } catch {
          state.envSnapshot = undefined;
        }
      } else {
        state.envSnapshot = undefined;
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

    if (type === 'turn/end') {
      const state = stateOf(session);
      if (state.pendingTurn === data.turn) {
        state.pendingTurn = undefined;
        state.pendingAgent = undefined;
      }
      return;
    }

    // 官方摘要在 agent/turn-stopping 的监听器之后才 append 时，annals 已在
    // turn-stopping 里记下 pendingTurn/pendingAgent。收到 workspace/changes 后
    // 抛到 microtask 再判：官方是「先 append 事件、再 records.set」，同步读不到摘要。
    if (type === 'workspace/changes') {
      const state = stateOf(session);
      const turn = data.turn;
      if (state.pendingTurn !== turn || state.pendingAgent === undefined) return;
      const agent = state.pendingAgent;
      queueMicrotask(() => {
        if (state.pendingTurn !== turn || state.pendingAgent !== agent) return;
        state.pendingTurn = undefined;
        state.pendingAgent = undefined;
        evaluateReminder(ctx, d, session, agent, turn);
      });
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
      if (typeof target === 'string' && target.length > 0) {
        try {
          state.writtenPaths.add(isAbsolute(target) ? target : join(cwd ?? '', target));
        } catch { /* 拼不出绝对路径就跳过，探测用不着它 */ }
      }
      // 「写没写日志」只看路径形状，这条路仍然可靠（结构化参数里 `日志\YYYY-MM-DD.md` 认得出）。
      if (typeof target === 'string' && LOG_PATH_RE.test(target)) {
        state.wroteLog = true;
      }
      return;
    }
  }));
}
