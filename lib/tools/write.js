import { TIER_A_MAX, TIER_B_MAX, ENTRY_TYPES } from '../../assets/log-parse.mjs';
import { normalizeEntryTypes, writeLogEntry } from '../core/impl.js';
import { WRITE_TOOL_DESCRIPTION } from '../core/prompts.js';
import { isSessionMuted } from '../core/session-mutes.js';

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
          type: {
            type: 'array',
            items: { type: 'string', enum: [...ENTRY_TYPES] },
            minItems: 1,
            description: '必填，可多选。四类事件：发现 = 当时观察到/收到的现象、问题、需求、点子，尚未形成结论（没有「怎么办」、也没有「原以为 X 实际 Y」）；决策 = 当时做了什么决定、选了哪条路/哪个计划、为什么这么做、否掉了什么；避坑 = 当时原以为 X、实际是 Y，别这么做，下次还会撞上；交付 = 当时落盘了什么（成品/文件/目录）、或结构变了（新建/删除/移动目录、顶层文档），写清落在哪和验收状态。写之前必须先归入至少一类；四类都不像就不写（见 annals 技能 §1）。',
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
            description: '可选。默认 true：校验通过后提交日志目录的改动——独立日志仓提交仓内全部待提交改动，主仓只提交当天日志文件（`docs: <日期> <标题>`）。传 false 则只写不提交，自己 commit。',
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
        normalizeEntryTypes(args?.type, { required: true });
        return await writeLogEntry(ctx, cwd, session, args ?? {});
      },
    }));
  }
}
