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
import { AUTO_IGNORE_REMINDER_SUMMARY, BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INDEX_REMINDER_SUMMARY, INDEX_REMINDER_TEXT, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, PRESENT_REMINDER_SUMMARY, PRESENT_REMINDER_TEXT, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION, autoIgnoreReminderText } from '../core/prompts.js';
import { ANNALS_BODY } from '../core/resources.js';

// turn-stopping 提醒（从 core/apply.js 拆出）
export function registerReminder(ctx, d) {
  const { enabled, wantReminder, trackOutside, wantEnvReminder, skipSubagents, presetSkipped, stateOf, officialChanges } = d;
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
    // 官方摘要可能包含工作区外、甚至仓库外的文件；默认模式只认工作区边界内的。
    // files 为空但 total>0 只会在 maxFiles=0 之类的配置下出现，仍按 total 采信。
    const officialInsideFiles = official === undefined
      ? []
      : official.files.filter((path) => isInsideWorkspace(cwd, path));
    const officialInsideChanged = official !== undefined
      && official.total > 0
      && (official.files.length === 0 || officialInsideFiles.length > 0);
    // 本轮是否成功 present 过文件。正常走 session/event 实时标记；若插件在轮中途
    // 加载（错过事件），再查一次会话快照兜底 —— 与 officialChanges 同一思路。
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

    // 第三条证据：命令串里**点名过**的那几个路径，轮尾重拍一遍看变没变。
    //
    // 补的是前两条共同的盲区。工作区快照只看得见工作区内，官方清单只看得见
    // 文件工具 —— 而 `Stop-Process`/`node -e "...WriteAllText('D:\Temp\x')"`
    // 这类 shell 写在工作区外时，两边都是瞎的，只剩关键词在猜。
    // 命令里写出来的绝对路径是确定的事实，stat 一下就有客观结论。
    const namedPaths = !trackOutside || state.pathStamps === undefined ? [] : [...state.pathStamps.keys()];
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
    let changedByFiles;
    if (!trackOutside) {
      // 默认工作区模式：只采信工作区快照（含 shell 写的）和官方清单里的工作区内文件。
      // byPaths、命令关键词、环境变更都只在 trackOutside 打开后参与。
      // 两条客观证据都拿不到（例如快照超过文件上限）时，退回结构化文件工具写过的路径；
      // writtenPaths 只收 write/edit 等工具在**工作区内**的目标，不猜命令串。
      changedByFiles = byWorkspace === true || officialInsideChanged;
      if (byWorkspace === undefined && official === undefined) {
        changedByFiles = state.writtenPaths.size > 0;
      }
    } else if (byWorkspace !== undefined || official !== undefined || byPathsVote) {
      // 旧版全量模式：三条证据（工作区快照、官方清单含区外、点名路径）取并集。
      changedByFiles = byWorkspace === true || byPathsVote || (official !== undefined && official.total > 0);
      if (!changedByFiles && state.changed) {
        ctx.logger?.info?.('annals: 客观证据都说没改，忽略命令行关键词误报');
      }
    } else {
      changedByFiles = state.changed;
    }
    const changed = changedByFiles || presented;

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
      wroteLog = wroteLog || officialInsideFiles.some((path) => LOG_PATH_RE.test(path));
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
          const text = changedByFiles ? REMINDER_TEXT : PRESENT_REMINDER_TEXT;
          const summary = changedByFiles ? REMINDER_SUMMARY : PRESENT_REMINDER_SUMMARY;
          agent.steer(makeUserMessage(text, summary));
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
    if (trackOutside && wantEnvReminder && state.envWrite && !wroteLog && !state.envReminded.has(turn) && !SKIP_RE.test(state.userText)) {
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
}
