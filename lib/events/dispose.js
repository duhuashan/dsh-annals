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

// session/disposed 清理（从 core/apply.js 拆出）
export function registerDispose(ctx, d) {
  const { states } = d;
  ctx.effect(() => ctx.on('session/disposed', (session) => {
    states.delete(session);
  }));
}
