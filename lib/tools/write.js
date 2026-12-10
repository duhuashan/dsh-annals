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

// annals_write 注册（从 core/apply.js 拆出）
export function registerWriteTool(ctx, d) {
  const { enabled, wantWriteTool } = d;
  if (enabled && wantWriteTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_write',
      description: WRITE_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '条目标题（会加粗，索引里显示的就是它）。一行，不含 `**`。要浓缩。',
          },
          body: {
            type: 'string',
            description: '正文段，**单行**（含换行会被拒）。多段内容拆到 items。',
          },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '子项，每条一行；可为空。',
          },
          project: {
            type: 'string',
            description: '可选。项目键，写「持续项目」时带；一次性杂事留空。优先归到注入的「可用项目键」里已有的键，确无才新造层级键（父/子，如 dsh、dsh/annals）；build-index 只校验语法、不拦新键。',
          },
          tier: {
            type: 'string',
            enum: ['A', 'B', 'C'],
            description: `可选。声明详略档（A≤${TIER_A_MAX}字 / B≤${TIER_B_MAX}字 / C 更多）。不填则工具按实测字数自动定档；填了但实测不符会被拒。`,
          },
          time: {
            type: 'string',
            description: '可选。不填就用工具执行时的本地时间；只有要指定别的时刻才传 HH:MM:SS。',
          },
          date: {
            type: 'string',
            description: '可选。日志日期 YYYY-MM-DD，默认今天。历史日期必须已有日志文件。',
          },
          dryRun: {
            type: 'boolean',
            description: '可选。true = 只校验并预览骨架，不写盘、不跑生成器、不提交。',
          },
          ref: {
            type: 'array',
            items: { type: 'string' },
            description: '可选。本条引用的条目 id / 文档，可多个；写成条目头 [ref=…] 多值键。',
          },
          supersedes: {
            type: 'array',
            items: { type: 'string' },
            description: '可选。本条取代的旧条目 id，可多个；写成条目头 [supersedes=…] 多值键。',
          },
          commit: {
            type: 'boolean',
            description: '可选。默认 true：校验通过后只提交这一个日志文件（`docs: <日期> <标题>`）。传 false 则只写不提交，自己 commit。',
          },
        },
        required: ['title', 'body'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_write 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_write 拿不到工作区目录：${String(error)}`);
        }
        return await writeLogEntry(ctx, cwd, session, args ?? {});
      },
    }));
  }
}
