import { join } from 'node:path';
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, DEFAULT_LIMIT, MAX_LIMIT } from '../query.js';
import { LOG_DIR } from '../core/paths.js';
import { ANNALS_TOOL_SECTION_ORDERS, QUERY_TOOL_DESCRIPTION, QUERY_TOOL_SECTION } from '../core/prompts.js';

// annals_query 注册（从 core/apply.js 拆出）
export function registerQueryTool(ctx, d) {
  const { enabled, wantQueryTool, wantSection } = d;
  if (enabled && wantQueryTool && wantSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:annals_query',
      order: ANNALS_TOOL_SECTION_ORDERS.query,
      text: QUERY_TOOL_SECTION,
    }));
  }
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
              + '多个词用空格分开、一起参与检索，命中越多、覆盖越全的条目排得越前，不必每个词都命中。别写整句话。',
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

        return text;
      },
    }));
  }
}
