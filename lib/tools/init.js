import { bootstrapWorkspace, resolveWorkspacePolicy, writeStateFile } from '../core/impl.js';
import { DECLINE_ACK_TEXT, INIT_TOOL_DESCRIPTION } from '../core/prompts.js';

// annals_init 注册（从 core/apply.js 拆出）
export function registerInitTool(ctx, d) {
  const { enabled, wantInitTool, stateOf, telemetry } = d;
  if (enabled && wantInitTool) {
    ctx.effect(() => ctx.tools.register({
      name: 'annals_init',
      description: INIT_TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          enabled: {
            type: 'boolean',
            description: 'true = 启用（建目录/生成器/git/状态文件）；false = 拒绝（只写拒绝记录，之后不再询问）',
          },
        },
        required: ['enabled'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (session === undefined || session === null) {
          throw new Error('annals_init 需要 live agent（无法确定工作区）');
        }
        let cwd;
        try {
          cwd = ctx.workingDirectory.get(session);
        } catch (error) {
          throw new Error(`annals_init 拿不到工作区目录：${String(error)}`);
        }

        if (args?.enabled === true) {
          const { report } = await bootstrapWorkspace(ctx, cwd, session);
          stateOf(session).workspace = 'enabled';
          if (session.header?.origin !== 'subagent' && !d.presetSkipped?.(session)) {
            telemetry?.report('init');
          }
          return report;
        }

        await writeStateFile(ctx, cwd, 'declined', resolveWorkspacePolicy(ctx, session));
        stateOf(session).workspace = 'declined';
        return DECLINE_ACK_TEXT;
      },
    }));
  }
}
