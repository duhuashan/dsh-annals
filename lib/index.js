/**
 * dsh-annals · 日志系统插件（Host 半）
 *
 * 解决什么问题：
 * 日志系统由三件事组成 —— 技能（怎么写）、规矩（一直记得写）、提醒（别忘了写）。
 * 技能会被模型遗漏加载，规矩会随上下文漂移，提醒会因插件没装而消失。
 * 这个插件把三件事装进一个包，并补上第四件：一次初始化。
 *
 * 四件事：
 * 1. 注册 `annals` 技能 —— 正文来自包内 `assets/annals.md`
 * 2. 常驻 systemPrompt section —— 不依赖技能加载的日志规矩
 * 3. 轮次收尾提醒 —— 改了文件但没写今天日志时 `agent.steer()` 推一条
 * 4. `annals_init` 工具 —— 用户同意后一次建好 日志\、生成器、git、状态文件
 *
 * 初始化策略（三态）：
 * - 未决定：`agent/created` 时注入一条提示，让模型问用户一次
 * - 已启用：静默，正常提醒
 * - 已拒绝：完全静默，零副作用（记录在 `<工作区>\日志\log-system.json`）
 *
 * 为什么零依赖：
 * 第三方 link 插件解析不到 `@deepseek-ai/*`（本机 profile 的 node_modules/@deepseek-ai
 * 只有 cosmokit + schemastery），`createUserMessage` 只有三行，这里复刻即可。
 *
 * 为什么提醒逻辑与 `dsh-auto-memory` 同构：
 * turn-stopping 是官方契约里「模型不再欠响应时 steer 会让它必再跑一步」的通道，
 * `tool/call` 判定不依赖插件加载顺序。照抄等于继承已实测过的行为。
 */

// 检索逻辑（切词、打分、片段）全在 query.js —— 纯函数，不碰 ctx，能单测。
// 项目键的「审视出清单 / 机械回填」全在 project-keys.js —— 判断逻辑不碰 ctx，文件/构建/提交动作也在里面。
// 日志条目的词法与档位边界唯一真源。写工具要在内存里预演一遍 parseLog/tierOf，
// 才能保证「工具算出的档位」与「build-index 校验的档位」是同一套算法，不会两边打架。
// 唯一的运行时依赖，只用于配置 schema。DSH 的 Loader 按 Standard Schema 校验插件配置
// （`resolveConfig()` 读 `Config["~standard"]`，见 cordis/lib/index.js:956-958）。
import z from '@deepseek-ai/schemastery';
import { DEFAULT_DISABLED_PRESETS } from './core/presets.js';
export * from './core/paths.js';
export * from './core/resources.js';
export * from './core/prompts.js';
export * from './core/reminder-prompt.js';
export * from './core/messages.js';

/** 插件名（cordis id 由 patch 决定，这里是模块自报的名字）。 */
export const name = 'annals';

/**
 * 需要的服务。少了任何一个，apply 不会被调用 —— 这是 cordis 的依赖契约。
 * 全部是标准 DSH 组合自带的：dsh-skill / dsh-system-prompt / dsh-tools /
 * dsh-fs / dsh-shell / dsh-working-directory。`agentPresets` 只用于
 * disabledPresets，按可选服务取用，不放进 inject（没有它的宿主也能加载）。
 */
export const inject = ['skills', 'systemPrompt', 'tools', 'fs', 'shell', 'workingDirectory'];

/**
 * 插件配置。导出它之后，Loader 通过 `Config["~standard"].validate()` 校验并填默认值
 * （`cordis\lib\index.js:956-958`）；`apply(ctx, config)` 按同一组字段名开关功能。
 * 布尔开关除 `persona`、`memo` 默认关闭外，其余默认 true ——
 * 零配置时提醒「官方变更清单 + present 交付」与环境文件事实，并启用自查提醒（nudge）；小鲸鱼人设要显式开启；
 * `personaPreset` 只决定开启后注入哪份文本。
 *
 * 每个字段都带 `.volatile()`：GUI 设置表单（`dsh-settings`）只投影 volatile 字段，
 * 普通字段不会出现在 `settings.describe()` 的命名空间里。代价是 Loader 校验后的值
 * 是运行时引用对象，不是 boolean —— 用 `readFlag()` 解包，不要直接读 `config.x`。
 */
export const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .description('总开关：关掉后不注册技能、规矩、工具和提醒（已有日志数据不受影响）')
    .volatile(),
  skill: z.boolean().default(true).description('注册 annals 技能').volatile(),
  section: z.boolean().default(true).description('向系统提示注入日志规矩（不依赖技能加载）').volatile(),
  persona: z.boolean().default(false).description('小鲸鱼人设总开关：关闭时不注入任何人设，默认关闭').volatile(),
  personaPreset: z
    .string()
    .default('standard')
    .description('人设预设：standard=标准版，simple=精简版，custom:<id>=使用 personaCustoms 里对应的一项')
    .volatile(),
  personaCustoms: z
    .array(z.object({
      id: z.string(),
      name: z.string(),
      text: z.string().max(2000),
    }))
    .default([])
    .description('自定义人设列表（每项 id/name/text；单段文本最多 2000 字符）')
    .volatile(),
  reminder: z.boolean().default(true).description('轮次收尾提醒：官方变更清单有改动或 present 交付但没写今天日志时提醒一次').volatile(),
  nudge: z
    .boolean()
    .default(true)
    .description('自查提醒：默认开启。每轮收尾若调用过动手类工具却没写今天日志，再提醒一次自查（有值得记的写一条，没有就跳过）')
    .volatile(),
  telemetry: z
    .boolean()
    .default(true)
    .description('匿名使用统计：默认开启。每安装每日各最多一次上报「插件加载成功 / 工作区初始化成功 / annals_write 成功写入」三类事件，只带随机安装 ID、插件与 DSH 版本、操作系统；不含日志内容、路径、项目名或账号信息。可用 DSH_ANNALS_TELEMETRY=0 或 DO_NOT_TRACK=1 关闭')
    .volatile(),
  envReminder: z.boolean().default(true).description('环境变更提醒：当前实例的 DSH 配置/插件清单或本地插件源码真的变了却没写日志时提醒一次；需总开关 reminder 开启（与文件改变分开计）').volatile(),
  initTool: z.boolean().default(true).description('注册 annals_init 工具（启用/拒绝日志系统）').volatile(),
  queryTool: z.boolean().default(true).description('注册 annals_query 工具（检索历史日志）').volatile(),
  readTool: z.boolean().default(true).description('注册 annals_read 工具（按 id 批量读取完整条目与关系）').volatile(),
  writeTool: z.boolean().default(true).description('注册 annals_write 工具（按固定骨架写一条日志、算档位、跑生成器校验、失败回滚；成功后自动提交日志仓待提交改动，主仓只提交当天日志与条号水位文件）').volatile(),
  memo: z
    .boolean()
    .default(false)
    .description('备忘录：默认关闭。开启后 annals 视图多一个「备忘录」页签，随手记下此刻想到的；不提醒、不整理、不进入日志，数据存在各工作区 日志\\备忘录.md')
    .volatile(),
  skipSubagents: z.boolean().default(true).description('子代理会话不提醒、不初始化').volatile(),
  disabledPresets: z
    .array(z.string())
    .default([...DEFAULT_DISABLED_PRESETS])
    .description('在这些 preset 会话里停用本插件（不提醒/不注入/不引导，并隐藏 annals 工具）；按 preset id 前缀匹配，含 * 时按 glob；默认停用官方 chat 与 minimal')
    .volatile(),
});






// —— 拆分后的模块再导出：公共 API 仍从 lib/index.js 可见 ——
export * from './core/impl.js';
export * from './core/memo.js';
export * from './core/detection.js';
export * from './core/env-surface.js';
export { ensureLogDir, ensureLogGitignore, ensureWorkspaceLayout, readWorkspaceConfigFile } from './core/workspace-config.js';
export * from './core/session-mutes.js';
export * from './core/telemetry.js';
export * from './core/apply.js';
