import { ANNALS_TOOL_SECTION_ORDERS, SKIP_TOOL_DESCRIPTION, SKIP_TOOL_SECTION } from '../core/prompts.js';

// annals_skip 注册：模型判断本轮不需要写日志时，抑制本轮收尾提醒（提醒只作兜底）。
export function registerSkipTool(ctx, d) {
  const { enabled, wantReminder, wantSection } = d;
  if (enabled && wantReminder && wantSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:annals_skip',
      order: ANNALS_TOOL_SECTION_ORDERS.skip,
      text: SKIP_TOOL_SECTION,
    }));
  }
  if (enabled && wantReminder) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_skip',
      description: SKIP_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: '一句话说明本轮不写日志的原因。',
          },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_skip 需要 live agent（无法确定会话）');
        }
        const reason = String(args?.reason ?? '').trim();
        if (reason === '') throw new Error('reason 必须是非空字符串');
        const state = d.stateOf(session);
        state.skipped = true;
        state.skipReason = reason;
        ctx.logger?.debug?.(`annals: 本轮不写日志：${reason}`);
        return '已记录：本轮不写日志，本轮收尾不再提醒。';
      },
    }));
  }
}
