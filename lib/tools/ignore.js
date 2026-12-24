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
import { bootstrapWorkspace, classifyWorkspace, collectShellPaths, formatLocalStamp, isIgnoredPath, isInsideWorkspace, logChangedSince, parseRequestedDirs, pathStampsChangedSince, readArray, readFlag, readVocabPrompt, readWorkspaceConfig, readWorkspaceConfigSync, recordComparison, recordProbe, resolvePersonaText, resolveWorkspacePolicy, scanDirStats, scanTopLevelDirs, snapshotLogStamp, snapshotPathStamps, writeLogEntry, writeStateFile, writeWorkspaceConfig } from '../core/impl.js';
import { contentText, localDate, makeUserMessage, parseArgs } from '../core/messages.js';
import { LOG_DIR, SKILL_DESCRIPTION, SKILL_NAME } from '../core/paths.js';
import { BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT, DECLINE_ACK_TEXT, ENV_REMINDER_SUMMARY, ENV_REMINDER_TEXT, IGNORE_TOOL_DESCRIPTION, INIT_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, REMINDER_SUMMARY, REMINDER_TEXT, SECTION_TEXT, WRITE_TOOL_DESCRIPTION } from '../core/prompts.js';
import { ANNALS_BODY } from '../core/resources.js';

// annals_ignore 注册（从 core/apply.js 拆出）
export function registerIgnoreTool(ctx, d) {
  const { enabled } = d;
  if (enabled) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_ignore',
      description: IGNORE_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['scan', 'list', 'add', 'remove'],
            description: 'scan=列工作区一级目录及统计；list=看当前清单；add=加入；remove=移除。',
          },
          dirs: {
            type: 'array',
            items: { type: 'string' },
            description: '目录名（工作区内相对路径，如 `.dsh-meow`）。add/remove 必填。',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_ignore 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_ignore 拿不到工作区目录：${String(error)}`);
        }

        const action = String(args?.action ?? '').trim();
        const config = await readWorkspaceConfig(ctx, cwd);

        if (action === 'list') {
          const lines = ['【忽略清单】`.dsh\\annals.json`', ''];
          if (config.corrupt) {
            lines.push('⚠ 配置文件读不懂（不是合法 JSON），先按空清单处理。修好文件或删掉重来都可以。', '');
          }
          if (config.ignoreDirs.length === 0) {
            lines.push('（空）');
          } else {
            for (const dir of config.ignoreDirs) lines.push(`- ${dir}`);
          }
          return lines.join('\n');
        }

        if (action === 'scan') {
          const rows = scanTopLevelDirs(cwd);
          if (rows.length === 0) return '工作区里没有可扫描的一级目录（或读不到工作区）。';
          const lines = ['工作区一级目录（按最近修改排序）：', ''];
          if (config.corrupt) lines.push('⚠ `.dsh\\annals.json` 读不懂，先按空清单算。', '');
          lines.push('目录 | 文件数 | 源码/文档 | 最近修改 | 状态');
          lines.push('--- | --- | --- | --- | ---');
          for (const row of rows) {
            const status = row.log
              ? '不可忽略（日志目录）'
              : isIgnoredPath(row.name, config.ignoreDirs)
                ? '已忽略'
                : '—';
            lines.push(
              `${row.name} | ${row.files ?? '—'} | ${row.source ?? '—'} | ${formatLocalStamp(row.latest)} | ${status}`,
            );
          }
          lines.push('', '加忽略：annals_ignore(action="add", dirs=["目录名"])');
          return lines.join('\n');
        }

        if (action !== 'add' && action !== 'remove') {
          throw new Error(`annals_ignore 不认识 action「${action}」；可用：scan / list / add / remove`);
        }

        const { ok, invalid } = parseRequestedDirs(args?.dirs);
        if (ok.length === 0 && invalid.length === 0) {
          throw new Error(`${action} 需要 dirs 参数（工作区内相对路径，如 [".dsh-meow"]）`);
        }
        const lines = [];
        if (invalid.length > 0) {
          lines.push(`不合法（必须是工作区内相对路径，不能是绝对路径、盘符或 \`日志\`）：${invalid.join('、')}`);
        }

        if (action === 'add') {
          const added = [];
          const skipped = [];
          const missing = [];
          const warnings = [];
          for (const dir of ok) {
            if (config.ignoreDirs.some((item) => item.toLowerCase() === dir.toLowerCase())) {
              skipped.push(dir);
              continue;
            }
            let stat;
            try {
              stat = statSync(join(cwd, dir));
            } catch {
              stat = undefined;
            }
            if (stat === undefined || !stat.isDirectory()) {
              missing.push(dir);
              continue;
            }
            const stats = scanDirStats(join(cwd, dir));
            if (stats.source > 0) {
              warnings.push(`⚠ \`${dir}\` 里有 ${stats.source} 个源码/文档文件（.js/.ts/.py/.md 等），忽略只过滤官方文件清单里的这些变化，不阻止插件写，补漏点名的路径或环境变化仍可能提醒。`);
            }
            config.ignoreDirs.push(dir);
            added.push(dir);
          }
          if (added.length > 0) await writeWorkspaceConfig(ctx, cwd, config, resolveWorkspacePolicy(ctx, session));
          if (added.length > 0) lines.push(`已加入忽略清单：${added.map((d) => `\`${d}\``).join('、')}`);
          if (skipped.length > 0) lines.push(`已在清单里（跳过）：${skipped.join('、')}`);
          if (missing.length > 0) lines.push(`目录不存在（未添加）：${missing.join('、')}`);
          if (warnings.length > 0) lines.push('', ...warnings);
          if (added.length > 0) lines.push('', '已生效范围：只在 DSH 官方文件清单完整且变化全部落在忽略目录时抵消，不保证以后绝不提醒。');
          return lines.join('\n');
        }

        if (action === 'remove') {
          const removed = [];
          const missing = [];
          for (const dir of ok) {
            const index = config.ignoreDirs.findIndex((item) => item.toLowerCase() === dir.toLowerCase());
            if (index < 0) {
              missing.push(dir);
            } else {
              config.ignoreDirs.splice(index, 1);
              removed.push(dir);
            }
          }
          if (removed.length > 0) await writeWorkspaceConfig(ctx, cwd, config, resolveWorkspacePolicy(ctx, session));
          if (removed.length > 0) lines.push(`已从忽略清单移除：${removed.map((d) => `\`${d}\``).join('、')}`);
          if (missing.length > 0) lines.push(`不在清单里（跳过）：${missing.join('、')}`);
          return lines.join('\n');
        }

      },
    }));
  }
}
