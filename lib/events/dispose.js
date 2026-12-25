
// session/disposed 清理（从 core/apply.js 拆出）
export function registerDispose(ctx, d) {
  const { states } = d;
  ctx.effect(() => ctx.on('session/disposed', (session) => {
    states.delete(session);
  }));
}
