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
 * - 已拒绝：完全静默，零副作用（记录在 `<工作区>\.dsh\log-system.json`）
 *
 * 为什么零依赖：
 * 第三方 link 插件解析不到 `@deepseek-ai/*`（本机 profile 的 node_modules/@deepseek-ai
 * 只有 cosmokit + schemastery），`createUserMessage` 只有三行，这里复刻即可。
 *
 * 为什么提醒逻辑与 `dsh-auto-memory` 同构：
 * turn-stopping 是官方契约里「模型不再欠响应时 steer 会让它必再跑一步」的通道，
 * `tool/call` 判定不依赖插件加载顺序。照抄等于继承已实测过的行为。
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
// 检索逻辑（切词、打分、片段）全在 query.js —— 纯函数，不碰 ctx，能单测。
import { loadLogs, search as searchLogs, render as renderHits, termFrequency, genericTermHint, normalizeUserText, DEFAULT_LIMIT, MAX_LIMIT } from './query.js';
import { idFor, SCHEMA_VERSION } from './core/ids.js';
// 双向链接（出链提取 / 入链反查 / 渲染）全在 links.js —— 同样纯函数，不碰 ctx。
import { indexLinks, indexWorkspaceFiles, resolveTarget, findInLinks, findBareSuspects, renderOut, renderOutFile, renderIn, tallyBareLogRefs } from './links.js';
// 项目键晋升（标题挖词 → 阈值/去重/上限）全在 projects.js —— 纯函数，不碰 ctx。
import { planPromotion, VOCAB_HEADER } from './projects.js';
// 项目键的「审视出清单 / 机械回填」全在 project-keys.js —— 判断逻辑不碰 ctx，文件/构建/提交动作也在里面。
// 日志条目的词法与档位边界唯一真源。写工具要在内存里预演一遍 parseLog/tierOf，
// 才能保证「工具算出的档位」与「build-index 校验的档位」是同一套算法，不会两边打架。
import { parseLog, tierOf, TIER_A_MAX, TIER_B_MAX, TIME_SHAPE, parseVocab } from '../assets/log-parse.mjs';
// 唯一的运行时依赖，只用于配置 schema。DSH 的 Loader 按 Standard Schema 校验插件配置
// （`resolveConfig()` 读 `Config["~standard"]`，见 cordis/lib/index.js:956-958）。
import z from '@deepseek-ai/schemastery';
import { PKG_ROOT, readPkgVersion, annalsVersionStampJson, SKILL_NAME, SKILL_DESCRIPTION, LOG_DIR, INDEX_SCRIPT, INDEX_FILE, STATE_FILE, WORKSPACE_CONFIG_FILE, WORKSPACE_CONFIG_VERSION, VERSION_FILE, GENERATOR_DIR, isV2Workspace, writeLogRel, flatLogRel, logFileRel, logFileAbs, generatorRelF, generatorRelB, DISMISS_DAYS, DATE_FILE_RE } from './core/paths.js';
export * from './core/paths.js';
import { readAsset, ANNALS_BODY, PERSONA_TEXT, PERSONA_SIMPLE_TEXT, BUILD_INDEX_SOURCE, LOG_PARSE_SOURCE, GITATTRIBUTES_SOURCE } from './core/resources.js';
export * from './core/resources.js';
import { BOOTSTRAP_TEXT, BOOTSTRAP_SUMMARY, SECTION_TEXT, REMINDER_TEXT, REMINDER_SUMMARY, ENV_REMINDER_TEXT, ENV_REMINDER_SUMMARY, autoIgnoreReminderText, AUTO_IGNORE_REMINDER_SUMMARY, IGNORE_TOOL_DESCRIPTION, WRITE_TOOL_DESCRIPTION, DECLINE_ACK_TEXT, INIT_TOOL_DESCRIPTION, QUERY_TOOL_DESCRIPTION, LINKS_TOOL_DESCRIPTION } from './core/prompts.js';
export * from './core/prompts.js';
import { deepFreeze, makeUserMessage, parseArgs, contentText, localDate } from './core/messages.js';
export * from './core/messages.js';

/** 插件名（cordis id 由 patch 决定，这里是模块自报的名字）。 */
export const name = 'annals';

/**
 * 需要的服务。少了任何一个，apply 不会被调用 —— 这是 cordis 的依赖契约。
 * 全部是标准 DSH 组合自带的：dsh-skill / dsh-system-prompt / dsh-tools /
 * dsh-fs / dsh-shell / dsh-working-directory。
 */
export const inject = ['skills', 'systemPrompt', 'tools', 'fs', 'shell', 'workingDirectory', 'agentPresets'];

/**
 * 插件配置。导出它之后，Loader 通过 `Config["~standard"].validate()` 校验并填默认值
 * （`cordis\lib\index.js:956-958`）；`apply(ctx, config)` 按同一组字段名开关功能。
 * 除 `probe` / `persona` / `supplement` 默认关闭外，其余默认 true ——
 * 零配置时只提醒「官方变更清单 + present 交付」；小鲸鱼人设与高级补漏都要显式开启；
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
  supplement: z
    .boolean()
    .default(false)
    .description('高级补漏：默认关闭。基础层用 DSH 官方变更清单与 present；开启后额外观察两类文件事实：命令点名的绝对路径是否真变（补仓库外/被忽略文件），以及当前实例的环境文件快照（profile 配置/插件清单与本地插件源码）')
    .volatile(),
  envReminder: z.boolean().default(true).description('环境变更提醒（需同时开启 supplement）：当前实例的 DSH 配置/插件清单或本地插件源码真的变了却没写日志时提醒一次（与文件改变分开计）').volatile(),
  initTool: z.boolean().default(true).description('注册 annals_init 工具（启用/拒绝日志系统）').volatile(),
  queryTool: z.boolean().default(true).description('注册 annals_query 工具（检索历史日志）').volatile(),
  linksTool: z.boolean().default(true).description('注册 annals_links 工具（日志条目的双向链接：这条引用了谁 / 谁引用了它）').volatile(),
  writeTool: z.boolean().default(true).description('注册 annals_write 工具（按固定骨架写一条日志、算档位、跑生成器校验、失败回滚、默认只提交当日文件；commit:false 可关）').volatile(),
  probe: z.boolean().default(false).description('检索记录：开启后把每次 AI 调用插件检索工具记到 日志\\annals-probe.jsonl，默认关闭').volatile(),
  skipSubagents: z.boolean().default(true).description('子代理会话不提醒、不初始化').volatile(),
  disabledPresets: z
    .array(z.string())
    .default([])
    .description('在这些 preset 会话里本插件不启用（不提醒/不注入/不探针）；按 preset id 前缀匹配，含 * 时按 glob，具体预设名在 profile 的 cordis.patch.yml 里配')
    .volatile(),
});






// —— 拆分后的模块再导出：公共 API 仍从 lib/index.js 可见 ——
export * from './core/impl.js';
export * from './core/detection.js';
export * from './core/env-surface.js';
export * from './core/apply.js';
