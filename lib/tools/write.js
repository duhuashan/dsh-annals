import { TIER_A_MAX, TIER_B_MAX, ENTRY_TYPES } from '../../assets/log-parse.mjs';
import { writeLogEntry } from '../core/impl.js';
import { ANNALS_TOOL_SECTION_ORDERS, WRITE_TOOL_DESCRIPTION, WRITE_TOOL_SECTION } from '../core/prompts.js';
import { isSessionMuted } from '../core/session-mutes.js';

// annals_write 注册（从 core/apply.js 拆出）
export function registerWriteTool(ctx, d) {
  const { enabled, wantWriteTool, wantSection, telemetry } = d;
  if (enabled && wantWriteTool && wantSection) {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tool:annals_write',
      order: ANNALS_TOOL_SECTION_ORDERS.write,
      text: WRITE_TOOL_SECTION,
    }));
  }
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
          type: {
            type: 'array',
            items: { type: 'string', enum: [...ENTRY_TYPES] },
            description: '必填，可多选：发现（现象/问题/需求，尚无结论）、决策（选了什么路及为什么）、避坑（原以为 X 实际 Y）、交付（落盘产物/结构变化及验收状态）。四类都不像就不写（见系统提示「日志系统」）。',
          },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '子项，每条一行；可为空。',
          },
          project: {
            type: 'string',
            description: '可选。项目键（父/子层级，如 dsh、dsh/annals）；一次性杂事留空。优先用注入的「可用项目键」，确无才新造；build-index 只校验语法、不拦新键。',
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
            description: '可选。本条引用的条目 id 或工作区文件路径，可多个；写成条目头 [ref=…] 多值键。',
          },
          supersedes: {
            type: 'array',
            items: { type: 'string' },
            description: '可选。本条取代的旧条目 id，可多个；写成条目头 [supersedes=…] 多值键。',
          },
        },
        required: ['title', 'body', 'type'],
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
        if (isSessionMuted(cwd, session.id)) {
          throw new Error('本会话已暂停记录日志（annals 开关已关闭），未执行 annals_write；请等用户在会话标题栏重新打开后再写。');
        }
        const report = await writeLogEntry(ctx, cwd, session, args ?? {}, { requireType: true });
        if (args?.dryRun !== true && session.header?.origin !== 'subagent' && !d.presetSkipped?.(session)) {
          telemetry?.report('write');
        }
        return report;
      },
    }));
  }
}
