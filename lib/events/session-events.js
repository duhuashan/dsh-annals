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
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isIndexStale, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamp, snapshotPathStamps, snapshotWorkspaceStamp, updateUnattributedDirs, workspaceChangedPaths, writeLogEntry, writeStateFile, writeWorkspaceConfig } from '../core/impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from '../core/messages.js';
import { DISMISS_DAYS, LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from '../core/paths.js';
import { AUTO_IGNORE_REMINDER_SUMMARY, BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INDEX_REMINDER_SUMMARY, INDEX_REMINDER_TEXT, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION, autoIgnoreReminderText } from '../core/prompts.js';
import { ANNALS_BODY } from '../core/resources.js';

// session/event 轮次追踪（从 core/apply.js 拆出）
export function registerSessionEvents(ctx, d) {
  const { stateOf, resetTurn } = d;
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
}
