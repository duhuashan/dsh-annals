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

// annals_links 注册（从 core/apply.js 拆出）
export function registerLinksTool(ctx, d) {
  const { enabled, wantLinksTool } = d;
  if (enabled && wantLinksTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_links',
      description: LINKS_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '要查的目标。三种写法：`日志\\2026-10-23.md`（整个文件）、'
              + '`日志\\2026-10-23.md 第 10 条`（单条）、`tools\\check-refs.mjs`（任意工作区文件，必须全路径）。',
          },
          direction: {
            type: 'string',
            enum: ['both', 'in', 'out'],
            description: 'both（默认）= 两个方向都列；in = 只看「谁引用了它」；out = 只看「它引用了谁」。',
          },
        },
        required: ['target'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_links 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_links 拿不到工作区目录：${String(error)}`);
        }

        const rawTarget = String(args?.target ?? '').trim();
        const direction = ['both', 'in', 'out'].includes(args?.direction) ? args.direction : 'both';

        // 工作区文件名表（裸名归一 + 同名判定）。只 readdir 不读内容，实测 118 个
        // 文件耗时 1.3ms —— 比重新解析一遍日志还便宜。**入链的来源仍然只有日志**，
        // 这张表只是用来回答「这个裸名指的是哪个文件」，不是拿来当引用来源扫的。
        const fileIndex = indexWorkspaceFiles(cwd);

        const index = indexLinks(join(cwd, LOG_DIR), fileIndex);
        const resolved = resolveTarget(rawTarget, index.dates);
        if (!resolved.ok) return resolved.message;

        // 目标条目若已被更晚的条目取代，标注出来（只标注，不改结果）。
        if (resolved.kind === 'log' && resolved.entry !== undefined) {
          const d = resolved.logPath.slice(resolved.logPath.lastIndexOf(String.fromCharCode(92)) + 1, -'.md'.length);
          const ti = index.items.find((i) => i.date === d && i.num === resolved.entry);
          if (ti && ti.supersededBy) resolved.supersededBy = ti.supersededBy;
        }

        const scope = { items: index.items.length, fileCount: index.fileCount };
        const blocks = [];
        const wantIn = direction === 'both' || direction === 'in';
        const wantOut = direction === 'both' || direction === 'out';

        // 入链：谁引用了 target。只算一次 —— 下面埋点还要用料，重算一遍纯属浪费。
        const inHits = wantIn ? findInLinks(index.items, resolved) : [];
        // 「只写了文件名、全库有同名」的那几处不混进正式入链，单独列出来说明指向不明。
        const suspects = wantIn ? findBareSuspects(index.items, resolved) : [];

        if (wantIn) blocks.push(renderIn(inHits, resolved, scope, suspects));

        // 出链：target 自己引用了谁。
        // 普通文件本身不在索引里（索引只装日志条目），所以它没有出链可列 ——
        // 这时明说一句，比返回空让模型以为「这文件谁都不理」要好。
        if (wantOut) {
          if (resolved.kind === 'file') {
            blocks.push(
              `【出链】${resolved.label}\n\n`
              + '这不是日志，本身没有出链（出链只从日志条目里提取）。这里只查得到「谁引用了它」。',
            );
          } else {
            const dateGuess = resolved.logPath.slice(resolved.logPath.lastIndexOf(String.fromCharCode(92)) + 1, -'.md'.length);
            const file = (index.items.find((i) => i.date === dateGuess) || {}).file;
            const all = file === undefined ? [] : index.items.filter((i) => i.file === file);
            const own = resolved.entry === undefined ? all : all.filter((i) => i.num === resolved.entry);
            if (own.length === 0) {
              blocks.push(
                `【出链】${resolved.label}\n\n`
                + `日志里没有第 ${resolved.entry} 条（${file} 共 ${all.length} 条）。`,
              );
            } else {
              // 文件级用紧凑摘要，条目级才逐条展开原文 —— 文件级全量是 4.7 万字符
              // （实测 `2026-10-24.md`），一次倾倒会把上下文吃掉。
              blocks.push(
                resolved.entry === undefined
                  ? renderOutFile(own)
                  : own.map((item) => renderOut(item)).join('\n\n'),
              );
            }
          }
        }

        // C4b：末尾统一提示「日志之间互相引用却没写条目号」的处数。
        // 不提示的话，条目级入链查到空会被读成「没人引用过」——
        // 真实原因是当时写的是裸文件名，那部分内容查不出来。
        const bare = tallyBareLogRefs(index.items);
        if (wantIn && bare.bare > 0) {
          blocks.push(
            `注：全库 ${bare.total} 处日志间引用里有 ${bare.bare} 处只写了文件名、没写「第 N 条」，`
            + '那些引用在条目级入链里查不到（文件级查得到）。',
          );
        }

        const text = blocks.join('\n\n');

        // 埋点：与 query 同构，只为回答「这扇门有没有人推」。失败一律吞掉。
        try {
          recordProbe(ctx, cwd, {
            tool: 'annals_links',
            target: rawTarget,
            direction,
            inCount: inHits.length,
            outCount: resolved.kind === 'log'
              ? index.items.filter((i) => i.date === resolved.logPath.slice(resolved.logPath.lastIndexOf(String.fromCharCode(92)) + 1, -'.md'.length)).length
              : 0,
          });
        } catch { /* 埋点是附加物，坏了不影响主流程 */ }

        return text;
      },
    }));
  }
}
