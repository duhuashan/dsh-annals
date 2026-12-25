import { classifyWorkspace, readVocabPrompt } from '../core/impl.js';
import { makeUserMessage } from '../core/messages.js';
import { BOOTSTRAP_SUMMARY, BOOTSTRAP_TEXT } from '../core/prompts.js';

// agent/created 引导（从 core/apply.js 拆出）
export function registerAgentCreated(ctx, d) {
  const { enabled, wantSection, stateOf, presetSkipped } = d;
  /**
   * 读状态并按需注入一次询问引导。异步进行，不阻塞 agent/created。
   *
   * @param {object} agent - 新建的 agent。
   */
  async function bootstrap(agent) {
    const session = agent?.session;
    if (session === undefined || session === null) return;
    if (presetSkipped(session)) return;
    let cwd;
    try {
      cwd = ctx.workingDirectory.get(session);
    } catch {
      return;
    }
    const kind = await classifyWorkspace(ctx, cwd);
    stateOf(session).workspace = kind;

    // 每个 agent 按自己的 cwd 注入「可用项目键」（每轮现读词表，函数式求值）。
    // 必须用 agent.ctx 而不是全局 ctx —— section 注册在调用方 scope，per-agent 才不会串台（#4）。
    if (enabled && wantSection && agent.ctx?.systemPrompt?.section) {
      try {
        agent.ctx.systemPrompt.section({
          name: 'annals-projects',
          order: 160,
          text: () => readVocabPrompt(cwd),
        });
      } catch (error) {
        ctx.logger?.warn?.(`annals: 项目键注入失败：${String(error)}`);
      }
    }

    if (kind !== 'undecided') return;
    try {
      agent.inject(makeUserMessage(BOOTSTRAP_TEXT, BOOTSTRAP_SUMMARY));
    } catch (error) {
      ctx.logger?.warn?.(`annals: 引导注入失败：${String(error)}`);
    }
  }

  if (enabled) {
    ctx.effect(() => ctx.on('agent/created', (payload) => {
      void bootstrap(payload?.agent).catch((error) => {
        ctx.logger?.warn?.(`annals: 引导失败：${String(error)}`);
      });
    }));
  }
}
