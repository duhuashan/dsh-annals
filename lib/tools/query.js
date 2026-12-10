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

// annals_query 注册（从 core/apply.js 拆出）
export function registerQueryTool(ctx, d) {
  const { enabled, wantQueryTool, wantProbe, stateOf } = d;
  if (enabled && wantQueryTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_query',
      description: QUERY_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '要查的事。用你记得的关键词就行（中文会自动切 bigram，不用自己分词）；'
              + '多个词用空格分开表示「都要命中」。别写整句话。',
          },
          limit: {
            type: 'number',
            description: `最多返回几条（默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}）。先用默认值看，不够再加。`,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_query 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_query 拿不到工作区目录：${String(error)}`);
        }

        const rawLimit = Number(args?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
          : DEFAULT_LIMIT;
        const query = String(args?.query ?? '').trim();
        if (query === '') return '查询是空的。给一个关键词再来。';

        const { entries, fileCount, charTotal } = loadLogs(join(cwd, LOG_DIR));
        const result = searchLogs(entries, query, limit);
        const body = renderHits(result, { query, limit, entries, fileCount, charTotal });

        // 词太泛时给一句提示 —— 附在结果后面，不占单独一次调用。
        const hint = genericTermHint(termFrequency(entries, query.split(/\s+/).filter(Boolean)), entries.length);
        const text = hint ? `${body}\n\n${hint}` : body;

        // 埋点：记下「查了」这件事，供两周后判断这扇门有没有人推。
        // 失败一律吞掉 —— 埋点坏了不能影响检索本身。
        if (wantProbe) {
          try {
            recordProbe(ctx, cwd, { tool: 'annals_query', query, hits: result.hits.length });
          } catch { /* 埋点是附加物，坏了不影响主流程 */ }

          // 埋点（对照）：同一轮里「模型自己编的查询」和「用户原话」各查到什么。
          //
          // 为什么要成对记：要回答「换输入源到底有没有收益」，单看任何一边都不算数 ——
          // 得知道两边指向的是不是同一条。若 `agree` 一直是 true，换不换都一样，
          // 这个方向就该放弃；若模型词经常查不到而原话查得到，才值得换。
          //
          // 为什么早先的记录作废：`2026-10-26` 那两条日志把回测用的查询原文抄进了正文，
          // 于是查询里每个 token 的 idf 都被自己写下的记录改变（`要重启吗` 的 idf 从
          // 0 被抬到 0.8696），回测结果随之失真。所以这一段**不记查询原文进日志**，
          // 只落在 `日志\annals-probe.jsonl` 里；结论定了再一次性写完整日志。
          try {
            recordComparison(ctx, cwd, { query, result, entries, userText: stateOf(session).userText });
          } catch { /* 同上 */ }
        }

        return text;
      },
    }));
  }
}
