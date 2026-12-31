import { join } from 'node:path';
import { loadLogs, renderReadEntries } from '../query.js';
import { LOG_DIR } from '../core/paths.js';
import { ANNALS_TOOL_SECTION_ORDERS, READ_TOOL_DESCRIPTION, READ_TOOL_SECTION } from '../core/prompts.js';

const READ_MAX_IDS = 20;

// annals_read 注册：按条目 id 批量读取完整条目与关系。
export function registerReadTool(ctx, d) {
  const { enabled, wantReadTool, wantSection } = d;
  if (enabled && wantReadTool && wantSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:annals_read',
      order: ANNALS_TOOL_SECTION_ORDERS.read,
      text: READ_TOOL_SECTION,
    }));
  }
  if (enabled && wantReadTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_read',
      description: READ_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: `要读取的条目 id 数组（6–16 位小写十六进制；新条目为 16 位）；一次 1–${READ_MAX_IDS} 个，超过会报错。`,
          },
        },
        required: ['ids'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const rawIds = args?.ids;
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
          throw new Error('ids 必须是非空字符串数组');
        }
        if (rawIds.length > READ_MAX_IDS) {
          throw new Error(`最多一次读 ${READ_MAX_IDS} 个 id`);
        }
        if (rawIds.some((id) => typeof id !== 'string' || id.trim() === '')) {
          throw new Error('ids 里每个元素都必须是非空字符串');
        }
        const ids = rawIds.map((id) => id.trim());

        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_read 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_read 拿不到工作区目录：${String(error)}`);
        }

        const { entries } = loadLogs(join(cwd, LOG_DIR));
        return renderReadEntries(entries, ids);
      },
    }));
  }
}
