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

// 漏查探测（从 core/apply.js 拆出）
export function registerProbeMiss(ctx, d) {
  const { enabled, wantQueryTool, wantProbe, skipSubagents, presetSkipped, stateOf } = d;
  ctx.effect(() => ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    if (!enabled || !wantQueryTool || !wantProbe) return;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (skipSubagents && session.header?.origin === 'subagent') return;
    if (presetSkipped(session)) return;
    const state = stateOf(session);
    if (state.workspace !== 'enabled') return;
    // 查过了就不算漏查 —— 这条判据的全部意义在于「该查而没查」。
    if (state.queried) return;
    // 没动过文件就没什么可重复的。
    if (!state.changed) return;

    let cwd;
    try {
      cwd = ctx.workingDirectory.get(session);
    } catch {
      return;
    }

    // 用本轮写过的路径当查询词。拿不到路径就跳过 —— 宁可漏记，不要瞎猜。
    const terms = state.writtenPaths.size > 0
      ? [...state.writtenPaths].slice(0, 3).map((p) => basename(p).replace(/\.[^.]+$/, ''))
      : [];
    if (terms.length === 0) return;

    try {
      const { entries } = loadLogs(join(cwd, LOG_DIR));
      if (entries.length === 0) return;
      const query = terms.join(' ');
      const result = searchLogs(entries, query, 3);
      // 只记「有明显命中」的情形。全库都没提过这些词，说明这确实是在做新东西。
      if (result.hits.length === 0) return;
      recordProbe(ctx, cwd, {
        tool: 'probe-miss',
        query,
        turn,
        hits: result.hits.length,
        top: result.hits[0] ? {
          date: result.hits[0].date,
          num: result.hits[0].num,
          title: result.hits[0].title,
          score: Number(result.hits[0].score.toFixed(2)),
        } : undefined,
      });
    } catch (error) {
      ctx.logger?.debug?.(`annals: 漏查探测失败（忽略）：${String(error)}`);
    }
  }));
}
