// dsh-annals 离线测试 —— 不需要 DSH 宿主，mock 掉 ctx 的六个服务。
// 运行：node --test test/offline.mjs

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, utimesSync, unlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools';
import { jsonSchemaToTs } from '@deepseek-ai/dsh-tool-registry-ptc';

import {
  apply,
  name,
  inject,
  Config,
  deepFreeze,
  makeUserMessage,
  parseArgs,
  contentText,
  localDate,
  classifyWorkspace,
  resolveWorkspacePolicy,
  initWorkspace,
  readFlag,
  readString,
  readArray,
  resolvePersonaText,
  snapshotLogStamp,
  snapshotLogStamps,
  logChangedSince,
  logWroteInRange,
  isInsideWorkspace,
  scanTopLevelDirs,
  parseRequestedDirs,
  normalizeIgnoreDir,
  isIgnoredPath,
  readWorkspaceConfig,
  writeWorkspaceConfig,
  ensureWorkspaceLayout,
  ensureLogGitignore,
  resolveEnvScope,
  discoverLocalPluginDirs,
  snapshotEnvSurface,
  envSurfaceChangedSince,
  envSurfaceChangedPaths,
  readSessionMutes,
  setSessionMuted,
  isSessionMuted,
  writeLogEntry,
  commitLogChanges,
  composeEntryBlock,
  buildReminderMessage,
  REMINDER_MAX_ITEMS,
  isRealDate,
  localTime,
} from '../lib/index.js';
import { search, render, renderReadEntries, normalizeUserText, buildRefsBy, buildSupersededForRender } from '../lib/query.js';
import { evaluateReminder } from '../lib/events/reminder.js';
import { parseLog } from '../assets/log-parse.mjs';
import { updateLogEntry, deleteLogEntry } from '../lib/core/authoring.js';

// 离线测试一律用一次性的 DSH home/profile，不碰本机真实环境目录。
// 需要验证环境观察的用例可在自己的 t.after 里临时换到另一套目录再恢复。
const ENV_TEST_ROOT = mkdtempSync(join(tmpdir(), 'dsh-annals-env-test-'));
const SAVED_DSH_ENV = {
  DSH_HOME: process.env.DSH_HOME,
  DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
  DSH_PROFILE: process.env.DSH_PROFILE,
};
const TEST_DSH_HOME = join(ENV_TEST_ROOT, 'home');
const TEST_DSH_PROFILE_DIR = join(ENV_TEST_ROOT, 'profile');
process.env.DSH_HOME = TEST_DSH_HOME;
process.env.DSH_PROFILE_DIR = TEST_DSH_PROFILE_DIR;
delete process.env.DSH_PROFILE;
process.on('exit', () => {
  for (const [key, value] of Object.entries(SAVED_DSH_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(ENV_TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* 退出清理失败不影响测试结论 */
  }
});
function restoreEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// 脚手架：临时工作区 + mock 服务
// ---------------------------------------------------------------------------

/** @returns {string} 一次性的工作区根。 */
function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'dsh-annals-test-'));
}

/**
 * 测试夹具：模拟官方 workspaceChanges 的轮首/轮尾树快照。
 * 生产代码里已没有整区快照纯函数；这里只服务于离线宿主模拟，跳过插件自己的状态文件。
 */
function snapshotTestTree(root) {
  const out = new Map();
  const own = new Set(['日志/log-system.json', '日志/annals.json', '日志/annals-probe.jsonl']);
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (own.has(rel)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = statSync(full);
        out.set(full, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        // 读不到的文件不参与模拟
      }
    }
  };
  walk(root);
  return out;
}

function diffTestTree(before, after) {
  if (before === undefined || after === undefined) return undefined;
  const out = [];
  for (const [path, stamp] of after) {
    if (before.get(path) !== stamp) out.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) out.push(path);
  }
  return out;
}

/**
 * 用真实 node:fs 实现 dsh-fs 的六个方法，目标目录即工作区根。
 * 同时记录每次 writeText 是否带了沙箱策略（第 5 个参数）。
 * @param {string} root - 工作区根。
 */
function makeFs(root) {
  const writes = [];
  return {
    writes,
    async resolve(p, opts = {}) {
      const base = opts.cwd ?? root;
      return { path: join(base, p) };
    },
    processPath(target) {
      return target.path;
    },
    async stat(target) {
      try {
        const s = statSync(target.path);
        return { kind: s.isDirectory() ? 'directory' : 'file', size: s.size };
      } catch {
        return undefined;
      }
    },
    async readText(target) {
      return readFileSync(target.path, 'utf8');
    },
    async writeText(target, content, _expected, _signal, policy) {
      writes.push({ path: target.path, hasPolicy: policy !== undefined });
      mkdirSync(dirname(target.path), { recursive: true });
      writeFileSync(target.path, content, 'utf8');
      return { operation: 'create' };
    },
    async deleteFile(target) {
      if (existsSync(target.path)) unlinkSync(target.path);
    },
  };
}

/** 假装 git init 成功，并在 workdir 下建出 `.git`（让幂等逻辑可测）。 */
function makeShell() {
  const calls = [];
  return {
    calls,
    resolve(request) {
      const spec = { command: request.command, workdir: request.workdir, sandboxPolicy: request.sandboxPolicy };
      if (request.stdin !== undefined) spec.stdin = request.stdin;
      calls.push(spec);
      return spec;
    },
    async execute(spec) {
      if (spec.command === 'git init') mkdirSync(join(spec.workdir, '.git'), { recursive: true });
      return {
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 1,
          stdout: { text: '', truncated: false },
          stderr: { text: '', truncated: false },
        }),
      };
    },
  };
}

/**
 * @param {string} root - 工作区根。
 * @param {object} [options] - 额外挂载的服务。
 * @param {object} [options.workspaceChanges] - 模拟官方改动清单服务。
 * @returns {any} mock 上下文。
 */
function makeCtx(root, options = {}) {
  const handlers = new Map();
  const registered = { skills: [], sections: [], tools: [] };
  // 离线测试默认模拟一个「正常工作的官方 workspaceChanges」：turn/start 拍快照，
  // turn-stopping 前把差值作为 workspace/changes 事件与摘要交出来。需要测官方缺失
  // 或自定义摘要的用例传 workspaceChanges（含 null），此时不启用自动模拟。
  const autoOfficial = !Object.prototype.hasOwnProperty.call(options, 'workspaceChanges');
  const auto = autoOfficial
    ? { root, summaries: new Map(), nextSeq: 1 }
    : undefined;
  const ctx = {
    handlers,
    registered,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
      return () => {};
    },
    effect(fn) {
      const disposer = fn();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'sandboxPolicy') {
        return {
          resolve: ({ session } = {}) => ({
            mode: 'workspace-write',
            workspaceRoot: root,
            sessionId: session?.id ?? 'offline-session',
          }),
        };
      }
      if (name === 'workspaceChanges') {
        if (!auto) return options.workspaceChanges;
        return {
          summary(_sessionId, seq) {
            return auto.summaries.get(seq);
          },
        };
      }
      return undefined;
    },
    skills: { register(skill) { registered.skills.push(skill); return () => {}; } },
    systemPrompt: { section(section) { registered.sections.push(section); return () => {}; } },
    tools: { register(tool) { registered.tools.push(tool); return () => {}; } },
    agentPresets: {
      presetForSession(session) {
        // 支持 options.preset 为字符串或 (session)=>string
        return typeof options.preset === 'function' ? options.preset(session) : options.preset ?? null;
      },
    },
    fs: makeFs(root),
    shell: makeShell(),
    workingDirectory: { get() { return root; } },
  };
  if (auto) ctx.__autoOfficial = auto;
  return ctx;
}

/**
 * @param {any} ctx - mock 上下文。
 * @param {string} event - 事件名。
 * @param {...any} args - 参数。
 */
function emit(ctx, event, ...args) {
  if (ctx.__autoOfficial) autoOfficialBeforeEmit(ctx.__autoOfficial, event, args);
  for (const fn of ctx.handlers.get(event) ?? []) fn(...args);
}

/**
 * 离线模拟官方摘要。真实宿主在 turn-stopping 阶段比对 git/文件工具快照并把
 * workspace/changes 追加到会话；这里用同样的轮首/轮尾工作区快照差值近似。
 */
function autoOfficialBeforeEmit(auto, event, args) {
  if (event === 'session/event') {
    const [session, ev] = args;
    if (session === null || typeof session !== 'object' || Array.isArray(session)) return;
    if (typeof session.snapshotEvents === 'function' && !Array.isArray(session.__autoEvents)) return;
    if (!Array.isArray(session.__autoEvents)) {
      session.__autoEvents = [];
      session.snapshotEvents = () => session.__autoEvents;
    }
    session.__autoEvents.push(ev);
    if (ev?.type === 'turn/start') {
      session.__autoStart = { turn: ev.data?.turn, stamp: snapshotTestTree(auto.root) };
    } else if (ev?.type === 'turn/end') {
      session.__autoStart = undefined;
    }
    return;
  }
  if (event !== 'agent/turn-stopping') return;
  const { agent, turn } = args[0] ?? {};
  const session = agent?.session;
  if (session === null || typeof session !== 'object' || !Array.isArray(session.__autoEvents)) return;
  const start = session.__autoStart;
  if (start === undefined || start.turn !== turn) return;
  const changed = diffTestTree(start.stamp, snapshotTestTree(auto.root));
  if (changed.length === 0) return;
  const seq = auto.nextSeq++;
  auto.summaries.set(seq, { total: changed.length, files: changed.map((path) => ({ path })) });
  session.__autoEvents.push({ type: 'workspace/changes', seq, data: { turn } });
}

/** 模拟工具执行前 waterfall：annals 在其中记候选/工具次数，然后放行（next）。 */
function emitPreExecute(ctx, agent, name, args, extra = {}) {
  let released = false;
  emit(ctx, 'tools/pre-execute', { name, arguments: args, agent, ...extra }, () => {
    released = true;
    return Promise.resolve();
  });
  assert.equal(released, true, `${name} 的 pre-execute 必须调用 next()`);
}

/** 让 agent/created 里的异步 bootstrap 跑完。 */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** 造一个可观察的 agent。 */
function makeAgent(session, injects = []) {
  const steers = [];
  return {
    session,
    steers,
    inject(message) { injects.push(message); },
    steer(message) { steers.push(message); },
  };
}

/** 带 per-Agent tools.restrict 记录的 agent（用于验证停用预设隐藏工具）。 */
function makeMaskableAgent(session, injects = []) {
  const masks = [];
  const agent = makeAgent(session, injects);
  agent.ctx = {
    tools: {
      restrict(filter) {
        const record = { filter, released: false };
        masks.push(record);
        return () => { record.released = true; };
      },
    },
  };
  return { agent, masks };
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('模块导出：名字与服务依赖', () => {
  assert.equal(name, 'annals');
  assert.deepEqual(inject, ['skills', 'systemPrompt', 'tools', 'fs', 'shell', 'workingDirectory']);
  assert.equal(inject.includes('agentPresets'), false, 'agentPresets 是可选服务，不能卡插件加载');
});

test('agentPresets 缺席时仍能加载：disabledPresets 只是不生效', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  delete ctx.agentPresets;
  const realGet = ctx.get.bind(ctx);
  ctx.get = (name) => (name === 'agentPresets' ? undefined : realGet(name));
  assert.doesNotThrow(() => apply(ctx, { disabledPresets: ['demo-'] }));
});

test('Config：导出 Standard Schema，validate 填充默认值', () => {
  // Loader 用 Config["~standard"].validate(config) 校验并填默认值（cordis/lib/index.js:956-958）；
  // GUI 设置表单只投影 volatile 字段（dsh-settings 的 volatileForm）。
  assert.ok(Config, '应导出 Config');
  assert.equal(Config['~standard'].vendor, 'schemastery');

  // 这些字段必须都是 volatile，否则 settings.describe() 里不会出现 annals 命名空间。
  for (const field of ['enabled', 'skill', 'section', 'persona', 'personaPreset', 'personaCustoms', 'reminder', 'nudge', 'telemetry', 'initTool', 'skipSubagents', 'readTool']) {
    assert.equal(Config.dict[field].meta.volatile, true, field + ' 应为 volatile');
  }
  assert.deepEqual(
    Object.keys(Config.dict).sort(),
    [
      'disabledPresets', 'enabled', 'envReminder', 'initTool', 'memo',
      'nudge', 'persona', 'personaCustoms', 'personaPreset', 'queryTool', 'readTool', 'reminder', 'section',
      'skill', 'skipSubagents', 'telemetry', 'writeTool',
    ],
    'Config 字段集合应与文档清单一致（旧补漏开关已删除）',
  );

  const defaults = Config['~standard'].validate({});
  assert.equal(defaults.issues, undefined);
  // volatile 字段的值是运行时引用对象（cosmokit createVolatile），要 get() 解包。
  for (const field of ['enabled', 'skill', 'section', 'reminder', 'telemetry', 'initTool', 'skipSubagents', 'readTool']) {
    assert.equal(typeof defaults.value[field].get, 'function', field + ' 应是引用对象');
    assert.equal(defaults.value[field].get(), true, field + ' 默认应为 true');
  }
  assert.equal(typeof defaults.value.persona.get, 'function', 'persona 应是引用对象');
  assert.equal(defaults.value.persona.get(), false, 'persona 默认应为 false');
  assert.equal(typeof defaults.value.nudge.get, 'function', 'nudge 应是引用对象');
  assert.equal(defaults.value.nudge.get(), true, 'nudge 默认应为 true');
  assert.equal(defaults.value.personaPreset.get(), 'standard', 'personaPreset 默认应为 standard');
  assert.deepEqual(defaults.value.personaCustoms.get(), [], 'personaCustoms 默认应为空数组');
  assert.deepEqual(
    defaults.value.disabledPresets.get(),
    ['chat', 'minimal'],
    '默认停用官方 chat 与 minimal（其它官方预设默认启用）',
  );

  const custom = Config['~standard'].validate({
    reminder: false,
    persona: true,
    personaPreset: 'custom:p1',
    personaCustoms: [{ id: 'p1', name: '副本', text: '你好' }],
  });
  assert.equal(custom.value.reminder.get(), false);
  assert.equal(custom.value.enabled.get(), true);
  assert.equal(custom.value.persona.get(), true);
  assert.equal(custom.value.personaPreset.get(), 'custom:p1');
  assert.deepEqual(custom.value.personaCustoms.get(), [{ id: 'p1', name: '副本', text: '你好' }]);
});

test('readString：解包 volatile 引用、缺省空串、非字符串回退', () => {
  assert.equal(readString(undefined, 'personaPreset', 'standard'), 'standard');
  assert.equal(readString({}, 'personaPreset', 'standard'), 'standard');
  assert.equal(readString({ personaPreset: 'simple' }, 'personaPreset'), 'simple');
  assert.equal(readString({ personaPreset: { get: () => 'custom' } }, 'personaPreset'), 'custom');
  assert.equal(readString({ personaPreset: 42 }, 'personaPreset', 'standard'), 'standard');
});

test('readArray：解包 volatile 引用、缺省空数组、非数组回退', () => {
  assert.deepEqual(readArray(undefined, 'personaCustoms'), []);
  assert.deepEqual(readArray({}, 'personaCustoms'), []);
  assert.deepEqual(readArray({ personaCustoms: [{ id: 'p1' }] }, 'personaCustoms'), [{ id: 'p1' }]);
  assert.deepEqual(readArray({ personaCustoms: { get: () => [{ id: 'p2' }] } }, 'personaCustoms'), [{ id: 'p2' }]);
  assert.deepEqual(readArray({ personaCustoms: 'bad' }, 'personaCustoms'), []);
});

test('resolvePersonaText：standard / simple / custom:id / 找不到或空文本兜底', () => {
  assert.match(resolvePersonaText({}), /小鲸鱼/);
  assert.match(resolvePersonaText({ personaPreset: 'standard' }), /小鲸鱼/);
  assert.match(resolvePersonaText({ personaPreset: 'simple' }), /工作小助手/);
  assert.equal(
    resolvePersonaText({
      personaPreset: 'custom:p1',
      personaCustoms: [{ id: 'p1', name: '副本', text: '自定义正文' }],
    }),
    '自定义正文',
  );
  assert.match(
    resolvePersonaText({
      personaPreset: 'custom:p1',
      personaCustoms: [{ id: 'p1', name: '副本', text: '   ' }],
    }),
    /小鲸鱼/,
  );
  assert.match(
    resolvePersonaText({
      personaPreset: 'custom:missing',
      personaCustoms: [{ id: 'p1', name: '副本', text: '别的文本' }],
    }),
    /小鲸鱼/,
  );
});

test('readFlag：解包 volatile 引用、缺省 true、显式 false 才算关', () => {
  assert.equal(readFlag(undefined, 'enabled'), true);
  assert.equal(readFlag({}, 'enabled'), true);
  assert.equal(readFlag({ enabled: false }, 'enabled'), false);
  assert.equal(readFlag({ enabled: true }, 'enabled'), true);
  // Loader 校验后的真实形状：{ get() } 引用对象。
  assert.equal(readFlag({ enabled: { get: () => false } }, 'enabled'), false);
  assert.equal(readFlag({ enabled: { get: () => true } }, 'enabled'), true);
  // 无 get 的普通对象不会被误解包（只按 undefined 判断，保持 true）。
  assert.equal(readFlag({ enabled: {} }, 'enabled'), true);
});

test('deepFreeze 递归冻结', () => {
  const value = deepFreeze({ a: { b: 1 }, c: [1, 2] });
  assert.ok(Object.isFrozen(value));
  assert.ok(Object.isFrozen(value.a));
  assert.ok(Object.isFrozen(value.c));
  assert.throws(() => { value.a.b = 2; });
});

test('makeUserMessage：user + notice + annals 来源', () => {
  const message = makeUserMessage('正文', '摘要');
  assert.equal(message.role, 'user');
  assert.equal(message.content[0].text, '正文');
  assert.equal(message.source.kind, 'annals');
  assert.equal(message.source.form, 'notice');
  assert.equal(message.source.summary, '摘要');
  assert.ok(Object.isFrozen(message));
});

test('parseArgs 容错', () => {
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 });
  assert.deepEqual(parseArgs('不是 json'), {});
  assert.deepEqual(parseArgs(''), {});
  assert.deepEqual(parseArgs(null), {});
  assert.deepEqual(parseArgs('[1]'), {});
});

test('contentText 只拼 text 块', () => {
  assert.equal(contentText([
    { type: 'text', text: '第一段' },
    { type: 'image', data: 'x' },
    { type: 'text', text: '第二段' },
  ]), '第一段\n第二段');
  assert.equal(contentText(null), '');
});

test('localDate 用本地时区', () => {
  assert.equal(localDate(new Date(2026, 9, 20)), '2026-10-20');
  assert.equal(localDate(new Date(2026, 0, 1)), '2026-01-01');
});

test('resolveWorkspacePolicy：有服务返回会话策略，无服务/异常返回 undefined', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const policy = resolveWorkspacePolicy(makeCtx(root), { id: 's1' });
  assert.equal(policy.mode, 'workspace-write');
  assert.equal(policy.workspaceRoot, root);
  assert.equal(policy.sessionId, 's1');

  assert.equal(resolveWorkspacePolicy({ get() { return undefined; } }, { id: 's1' }), undefined);
  assert.equal(resolveWorkspacePolicy({ get() { return { resolve() { throw new Error('boom'); } }; } }, { id: 's1' }), undefined);
});

// ---------------------------------------------------------------------------
// 工作区状态
// ---------------------------------------------------------------------------

test('classifyWorkspace：未决定 → 启用 → 拒绝', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);

  assert.equal(await classifyWorkspace(ctx, root), 'undecided');

  // 兼容老工作区：没有状态文件但有生成器 → 视为已启用
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(join(root, '日志', 'build-index.mjs'), '// stub', 'utf8');
  assert.equal(await classifyWorkspace(ctx, root), 'enabled');

  // 状态文件说拒绝 → 即使生成器还在也静默
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(join(root, '日志', 'log-system.json'), JSON.stringify({ version: 1, state: 'declined' }), 'utf8');
  assert.equal(await classifyWorkspace(ctx, root), 'declined');
});

test('classifyWorkspace：状态说启用但生成器被删 → 重新询问', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(join(root, '日志', 'log-system.json'), JSON.stringify({ version: 1, state: 'enabled' }), 'utf8');
  assert.equal(await classifyWorkspace(ctx, root), 'undecided');
});

test('initWorkspace 建齐文件、幂等、不覆盖用户改动', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  const today = localDate();

  const first = await initWorkspace(ctx, root, { id: 'offline-session' });
  assert.ok(existsSync(join(root, '日志', '.gitattributes')));
  assert.ok(existsSync(join(root, '日志', '_生成器', 'build-index.mjs')));
  assert.ok(existsSync(join(root, '日志', today.slice(0, 7), `${today}.md`)));
  assert.ok(existsSync(join(root, '日志', 'log-system.json')));
  // 初始化只碰 日志\：不往工作区根创建任何文档架构文件
  assert.ok(!existsSync(join(root, '_文档架构.md')), '初始化不应创建 _文档架构.md');
  assert.ok(!first.created.includes('_文档架构.md'));
  // 每次写文件都必须带会话的沙箱策略，否则默认策略会拒绝外部工作区
  assert.ok(ctx.fs.writes.length > 0 && ctx.fs.writes.every((w) => w.hasPolicy), '所有写入都应带 sandboxPolicy');

  const state = JSON.parse(readFileSync(join(root, '日志', 'log-system.json'), 'utf8'));
  assert.equal(state.state, 'enabled');
  assert.equal(state.version, 1);
  assert.equal(state.workspace, root);

  assert.equal(ctx.shell.calls.length, 1);
  assert.equal(ctx.shell.calls[0].command, 'git init');
  assert.ok(ctx.shell.calls[0].sandboxPolicy !== undefined, 'git init 应带 sandboxPolicy');
  assert.equal(ctx.shell.calls[0].sandboxPolicy.workspaceRoot, root);
  assert.ok(first.created.includes('日志/.gitattributes'));

  // 用户改过的生成器不能被覆盖
  writeFileSync(join(root, '日志', '_生成器', 'build-index.mjs'), '// user-modified', 'utf8');
  const second = await initWorkspace(ctx, root, { id: 'offline-session' });
  assert.equal(readFileSync(join(root, '日志', '_生成器', 'build-index.mjs'), 'utf8'), '// user-modified');
  assert.ok(second.kept.includes('日志/_生成器/build-index.mjs'));
  // 已有 .git 就不重复 init
  assert.equal(ctx.shell.calls.length, 1);
  // 当天的日志骨架也不能被重写
  assert.ok(second.kept.includes(`日志/${today.slice(0, 7)}/${today}.md`));
});

// ---------------------------------------------------------------------------
// 注册
// ---------------------------------------------------------------------------

test('apply 注册技能、规矩、工具', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});

  assert.equal(ctx.registered.skills.length, 1);
  const skill = ctx.registered.skills[0];
  assert.equal(skill.name, 'annals');
  assert.equal(skill.source, 'dsh-annals', 'source 缺失会让 skill 工具加载时报 source must be a string');
  assert.ok(skill.content.length > 2500, `技能正文太短：${skill.content.length}`);
  assert.ok(skill.description.length <= 500, `描述超 500 字符：${skill.description.length}`);

  assert.equal(ctx.registered.sections.length, 6);
  const section = ctx.registered.sections.find((x) => x.name === 'annals');
  assert.ok(section, '应注册全局 annals section');
  const sectionText = typeof section.text === 'function' ? section.text() : section.text;
  assert.match(sectionText, /日志系统/);
  // 档位指令必须两半都在：只写「没说就是 B」会让 AI 把用户的「简单记」当空气
  // （2026-10-26 第 20 条就是踩这个坑记成了 B 档，用户当场指出）
  const writeSection = ctx.registered.sections.find((x) => x.name === 'tool:annals_write');
  assert.match(writeSection.text, /简单记/, '注入段缺「用户说简单记→A」这半句');
  assert.match(writeSection.text, /详细记/, '注入段缺「用户说详细记→C」这半句');
  assert.match(sectionText, /每轮结束前先判断该不该写日志/, '常驻提示应要求每轮收尾判断');
  assert.match(sectionText, /annals_skip/, '常驻提示应给出「不该写」的抑制途径');
  assert.ok(ctx.registered.sections.find((x) => x.name === 'tool:annals_query'), '应按工具注册使用策略段');
  assert.ok(ctx.registered.sections.find((x) => x.name === 'tool:annals_read'));
  assert.ok(ctx.registered.sections.find((x) => x.name === 'tool:annals_write'));
  assert.ok(ctx.registered.sections.find((x) => x.name === 'tool:annals_ignore'));
  assert.ok(ctx.registered.sections.find((x) => x.name === 'tool:annals_skip'));

  assert.equal(ctx.registered.tools.length, 6);
  // annals_keys_apply 工具已删除（回填改走 scripts/apply-project-keys.mjs），不再注册
  assert.equal(ctx.registered.tools.find((x) => x.name === 'annals_keys_apply'), undefined, 'annals_keys_apply 已删除');
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_init');
  assert.equal(tool.name, 'annals_init');
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['enabled']);
  assert.equal(tool.output.schema.type, 'string');
  assert.equal(typeof tool.output.render, 'function');
  assert.deepEqual(tool.output.render(null, 'x'), [{ type: 'text', text: 'x' }]);

  const q = ctx.registered.tools.find((x) => x.name === 'annals_query');
  assert.ok(q, '没有注册 annals_query —— 检索入口是这一步的全部目的');
  assert.equal(q.parameters.type, 'object');
  assert.deepEqual(q.parameters.required, ['query']);
  assert.equal(q.output.schema.type, 'string');
  assert.equal(typeof q.output.render, 'function');
  assert.deepEqual(q.output.render(null, 'x'), [{ type: 'text', text: 'x' }]);

  const read = ctx.registered.tools.find((x) => x.name === 'annals_read');
  assert.ok(read, '没有注册 annals_read —— 按 id 读取完整条目是这一步的全部目的');
  assert.equal(read.parameters.type, 'object');
  assert.deepEqual(read.parameters.required, ['ids']);
  assert.equal(read.parameters.additionalProperties, false);
  assert.equal(read.parameters.properties.ids.type, 'array');
  assert.equal(read.parameters.properties.ids.items.type, 'string');
  assert.equal(read.output.schema.type, 'string');
  assert.equal(typeof read.output.render, 'function');
  assert.deepEqual(read.output.render(null, 'x'), [{ type: 'text', text: 'x' }]);

  const ignore = ctx.registered.tools.find((x) => x.name === 'annals_ignore');
  assert.ok(ignore, '没有注册 annals_ignore —— 忽略目录是这一步的全部目的');
  assert.equal(ignore.parameters.type, 'object');
  assert.deepEqual(ignore.parameters.required, ['action']);
  assert.deepEqual(ignore.parameters.properties.action.enum, ['scan', 'list', 'add', 'remove']);
  assert.equal(ignore.output.schema.type, 'string');
  assert.equal(typeof ignore.output.render, 'function');
  assert.deepEqual(ignore.output.render(null, 'x'), [{ type: 'text', text: 'x' }]);

  const skip = ctx.registered.tools.find((x) => x.name === 'annals_skip');
  assert.ok(skip, '没有注册 annals_skip —— 模型判断不写时的抑制途径');
  assert.equal(skip.parameters.type, 'object');
  assert.deepEqual(skip.parameters.required, ['reason']);
  assert.equal(skip.parameters.additionalProperties, false);
  assert.equal(skip.output.schema.type, 'string');
  assert.equal(typeof skip.output.render, 'function');
  assert.deepEqual(skip.output.render(null, 'x'), [{ type: 'text', text: 'x' }]);
});

test('工具 schema 符合 DSH 支持的子集，PTC 投影不退化为 unknown', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  assert.ok(ctx.registered.tools.length > 0, '应注册工具');
  for (const tool of ctx.registered.tools) {
    assert.doesNotThrow(
      () => assertSupportedJsonSchema(tool.parameters),
      `${tool.name} 的参数 schema 含 DSH 不支持的 JSON-Schema 关键字`,
    );
    const projected = jsonSchemaToTs(tool.parameters);
    assert.notEqual(projected, 'unknown', `${tool.name} 的参数在 PTC 投影下退化为 unknown`);
    assert.notEqual(projected.trim(), '', `${tool.name} 的参数 PTC 投影为空`);
    if (tool.output?.schema !== undefined) {
      assert.doesNotThrow(
        () => assertSupportedJsonSchema(tool.output.schema),
        `${tool.name} 的输出 schema 含 DSH 不支持的关键字`,
      );
      assert.notEqual(jsonSchemaToTs(tool.output.schema), 'unknown', `${tool.name} 的输出在 PTC 投影下退化为 unknown`);
    }
  }

  const write = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const writeTs = jsonSchemaToTs(write.parameters);
  assert.match(writeTs, /type: \("发现" \| "决策" \| "避坑" \| "交付"\)\[\];/, 'type 应是真实枚举数组，而不是 unknown');
  assert.match(writeTs, /ref\?: string\[\];/, 'ref 应投影为可选字符串数组');
  assert.match(writeTs, /supersedes\?: string\[\];/, 'supersedes 应投影为可选字符串数组');
  const read = ctx.registered.tools.find((x) => x.name === 'annals_read');
  const readTs = jsonSchemaToTs(read.parameters);
  assert.match(readTs, /ids: string\[\];/, 'ids 应投影为必填字符串数组');
});

test('apply persona=true 注册独立的人设 section', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, { persona: true });

  assert.equal(ctx.registered.sections.length, 7);
  const persona = ctx.registered.sections.find((x) => x.name === 'annals-persona');
  assert.ok(persona, '开启 persona 后应注册 annals-persona section');
  assert.equal(persona.order, 100, '人设 section 应在 PERSONA_PREFIX(0) 与日志规矩(150) 之间');
  assert.equal(typeof persona.text, 'function', '人设文本应延迟到 assemble 时解析，支持切换预设');
  assert.match(persona.text(), /小鲸鱼/);
  assert.match(persona.text(), /老大/);
  assert.match(persona.text(), /不改变结论/);
});

test('apply personaPreset 切换 standard / simple / custom', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, { persona: true, personaPreset: 'simple' });
  const simple = ctx.registered.sections.find((x) => x.name === 'annals-persona');
  assert.match(simple.text(), /工作小助手/);
  assert.doesNotMatch(simple.text(), /蓝色大肥鱼/);

  const customCtx = makeCtx(root);
  apply(customCtx, {
    persona: true,
    personaPreset: 'custom:p1',
    personaCustoms: [{ id: 'p1', name: '副本', text: '你是自定义人设。' }],
  });
  const custom = customCtx.registered.sections.find((x) => x.name === 'annals-persona');
  assert.equal(custom.text(), '你是自定义人设。');
});

test('apply persona=false 时即使 personaPreset=custom:id 也不注入', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {
    persona: false,
    personaPreset: 'custom:p1',
    personaCustoms: [{ id: 'p1', name: '副本', text: '不应出现' }],
  });

  assert.equal(ctx.registered.sections.length, 6);
  assert.ok(ctx.registered.sections.find((x) => x.name === 'annals'));
});

test('apply 配置开关能关掉每一项', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, { skill: false, section: false, initTool: false, queryTool: false, readTool: false, writeTool: false, reminder: false });
  assert.equal(ctx.registered.skills.length, 0);
  assert.equal(ctx.registered.sections.length, 0);
  assert.deepEqual(ctx.registered.tools.map((t) => t.name), ['annals_ignore'], '忽略目录工具是常开的基础功能');
});

test('apply 总开关 enabled=false 时技能、规矩、工具都不注册', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, { enabled: false });
  assert.equal(ctx.registered.skills.length, 0);
  assert.equal(ctx.registered.sections.length, 0);
  assert.equal(ctx.registered.tools.length, 0);
});

test('snapshotLogStamp / logChangedSince：只认时间戳与大小', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const date = '2026-10-21';
  mkdirSync(join(root, '日志'), { recursive: true });
  const logFile = join(root, '日志', `${date}.md`);

  // 文件不存在 → null（区别于 undefined：那是「轮首没取到快照，无法判定」）
  assert.equal(snapshotLogStamp(root, date), null);
  assert.equal(logChangedSince(undefined, null), undefined);

  writeFileSync(logFile, '# x\n', 'utf8');
  const before = snapshotLogStamp(root, date);
  assert.equal(typeof before.mtimeMs, 'number');
  assert.equal(before.size, 4);

  // 同一份东西再拍一次 → 没变
  assert.equal(logChangedSince(before, snapshotLogStamp(root, date)), false);

  // 读文件不改 mtime —— 这条是整个方案成立的前提
  readFileSync(logFile, 'utf8');
  assert.equal(logChangedSince(before, snapshotLogStamp(root, date)), false);

  // 写入 → 变
  utimesSync(logFile, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.equal(logChangedSince(before, snapshotLogStamp(root, date)), true);

  // 轮首有、轮尾没有（被删）→ 也算动过
  assert.equal(logChangedSince(before, null), true);
  // 轮首没有、轮尾有（新建）→ 也算动过
  assert.equal(logChangedSince(null, { mtimeMs: 1, size: 1 }), true);
});

test('snapshotLogStamps：按月/扁平两种布局都收日期文件的时间戳', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志', '2026-12'), { recursive: true });
  writeFileSync(join(root, '日志', '2026-12', '2026-12-24.md'), '# 24\n', 'utf8');
  writeFileSync(join(root, '日志', '2026-12-25.md'), '# 25\n', 'utf8');
  writeFileSync(join(root, '日志', '2026-12', '2026-12-25.txt'), 'not a log\n', 'utf8');
  writeFileSync(join(root, '日志', 'build-index.mjs'), '// not a log\n', 'utf8');

  const stamps = snapshotLogStamps(root);
  assert.deepEqual([...stamps.keys()].sort(), ['2026-12-24', '2026-12-25']);
  assert.deepEqual(stamps.get('2026-12-24'), {
    mtimeMs: statSync(join(root, '日志', '2026-12', '2026-12-24.md')).mtimeMs,
    size: statSync(join(root, '日志', '2026-12', '2026-12-24.md')).size,
  });

  // 没有日志目录时是空表：不是错，只是当前一天日志都没有。
  const empty = makeRoot();
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.equal(snapshotLogStamps(empty).size, 0);
});

test('logWroteInRange：区间内新增/改动/删除才算，区间外的旧日志不算', (t) => {
  const stamp = (mtimeMs, size = 1) => ({ mtimeMs, size });
  const before = new Map([
    ['2026-10-20', stamp(1)],
    ['2026-12-24', stamp(1)],
  ]);

  const newDay = new Map(before);
  newDay.set('2026-12-25', stamp(2));
  assert.equal(logWroteInRange(before, newDay, '2026-12-24', '2026-12-25'), true);
  assert.equal(logWroteInRange(before, newDay, '2026-12-24', '2026-12-24'), false);
  assert.equal(logWroteInRange(before, newDay, '2026-12-21', '2026-12-25'), true);

  const changedDay = new Map(before);
  changedDay.set('2026-12-24', stamp(2));
  assert.equal(logWroteInRange(before, changedDay, '2026-12-24', '2026-12-25'), true);

  const deletedDay = new Map(before);
  deletedDay.delete('2026-12-24');
  assert.equal(logWroteInRange(before, deletedDay, '2026-12-24', '2026-12-25'), true);

  const changedOld = new Map(before);
  changedOld.set('2026-10-20', stamp(99));
  assert.equal(logWroteInRange(before, changedOld, '2026-12-24', '2026-12-25'), false);
  assert.equal(logWroteInRange(before, new Map(before), '2026-12-24', '2026-12-25'), false);
  assert.equal(logWroteInRange(undefined, before, '2026-12-24', '2026-12-25'), undefined);
});

// ---------------------------------------------------------------------------
// 引导注入
// ---------------------------------------------------------------------------

test('未决定时注入一次引导，已启用时静默', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});

  const injects = [];
  const agent = makeAgent({ header: {} }, injects);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  assert.equal(injects.length, 1);
  assert.equal(injects[0].source.kind, 'annals');
  assert.match(injects[0].content[0].text, /annals_init/);

  // 初始化后新会话不再注入
  await initWorkspace(ctx, root);
  const injects2 = [];
  const agent2 = makeAgent({ header: {} }, injects2);
  emit(ctx, 'agent/created', { agent: agent2, source: 'startup' });
  await tick();
  assert.equal(injects2.length, 0);
});

test('已拒绝的工作区不注入', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(join(root, '日志', 'log-system.json'), JSON.stringify({ version: 1, state: 'declined' }), 'utf8');
  apply(ctx, {});

  const injects = [];
  emit(ctx, 'agent/created', { agent: makeAgent({ header: {} }, injects), source: 'startup' });
  await tick();
  assert.equal(injects.length, 0);
});

// ---------------------------------------------------------------------------
// 提醒
// ---------------------------------------------------------------------------

test('提醒：改过文件且没写日志 → steer 一次，同轮不重复', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 真的落盘：轮尾以工作区快照为准，只发 tool/call 不写文件会被正确判成「没改」。
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.equal(agent.steers[0].source.kind, 'annals');

  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
});

test('disabledPresets：命中预设前缀 → 完全不提醒（写日志/环境/索引都不发）', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { preset: 'demo-persona-test' });
  await initWorkspace(ctx, root);
  apply(ctx, { disabledPresets: ['demo-'] });

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  mkdirSync(join(root, '正文'), { recursive: true });
  writeFileSync(join(root, '正文', '第001章.md'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: '正文/第001章.md' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0, '写作预设会话不该被 annals 提醒');
});

test('disabledPresets：不命中前缀的预设照常提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { preset: 'standard' });
  await initWorkspace(ctx, root);
  apply(ctx, { disabledPresets: ['demo-'] });

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1, '普通预设仍应提醒');
});

test('disabledPresets：glob 模式 demo-* 命中 → 不提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { preset: 'demo-persona-test' });
  await initWorkspace(ctx, root);
  apply(ctx, { disabledPresets: ['demo-*'] });

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  mkdirSync(join(root, '正文'), { recursive: true });
  writeFileSync(join(root, '正文', '第002章.md'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: '正文/第002章.md' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0, 'glob 命中应不提醒');
});

test('默认停用官方 chat / minimal：不注入引导与项目段，并按 Agent 隐藏六个 annals 工具', async (t) => {
  for (const preset of ['chat', 'minimal']) {
    const root = makeRoot();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const ctx = makeCtx(root, { preset });
    apply(ctx, {}); // 不显式传 disabledPresets，验证默认名单

    const session = { id: `${preset}-session`, header: { origin: 'primary' } };
    const injects = [];
    const { agent, masks } = makeMaskableAgent(session, injects);
    const projectSections = [];
    agent.ctx.systemPrompt = { section(section) { projectSections.push(section); return () => {}; } };

    emit(ctx, 'agent/created', { agent, source: 'startup' });
    await tick();

    assert.equal(masks.length, 1, `${preset} 应安装一次工具掩码`);
    assert.equal(masks[0].released, false, `${preset} 的掩码应保持生效`);
    const expectedNames = ctx.registered.tools.map((tool) => tool.name).sort();
    assert.equal(expectedNames.length, 6, '应注册六个 annals 工具');
    assert.deepEqual([...masks[0].filter.deny].sort(), expectedNames, '应隐藏全部已注册的 annals 工具');
    assert.equal(projectSections.length, 0, `${preset} 不应注入项目键段`);
    assert.equal(injects.length, 0, `${preset} 不应注入初始化引导`);
  }
});

test('默认停用 chat / minimal：命中默认名单后收尾也不提醒', async (t) => {
  for (const preset of ['chat', 'minimal']) {
    const root = makeRoot();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const ctx = makeCtx(root, { preset });
    await initWorkspace(ctx, root);
    apply(ctx, {});

    const session = { id: `${preset}-reminder`, header: { origin: 'primary' } };
    const { agent } = makeMaskableAgent(session);
    emit(ctx, 'agent/created', { agent, source: 'startup' });
    await tick();

    emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
    writeFileSync(join(root, 'x.js'), 'x\n', 'utf8');
    emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
    assert.equal(agent.steers.length, 0, `${preset} 默认停用后不应提醒`);
  }
});

test('启用预设不挂工具掩码；预设切换时按新预设安装、去重并在启用时解除', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { preset: 'standard' });
  apply(ctx, { disabledPresets: ['demo-*', 'minimal'] });

  const session = { id: 'switch-session', header: { origin: 'primary' } };
  const { agent, masks } = makeMaskableAgent(session);
  ctx.agents = { get(id) { return id === 'switch-session' ? agent : undefined; } };

  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();
  assert.equal(masks.length, 0, 'standard 默认启用，不应挂掩码');

  emit(ctx, 'agent-preset/selected', 'switch-session', 'demo-persona');
  assert.equal(masks.length, 1, '切到 demo-* 应安装掩码');
  assert.equal(masks[0].released, false);

  emit(ctx, 'agent-preset/selected', 'switch-session', 'demo-persona');
  assert.equal(masks.length, 1, '同一停用预设重复事件不应叠加掩码');

  emit(ctx, 'agent-preset/selected', 'switch-session', 'standard');
  assert.equal(masks[0].released, true, '切回启用预设应解除掩码');

  emit(ctx, 'agent-preset/selected', 'switch-session', 'minimal');
  assert.equal(masks.length, 2, '再次进入停用预设应重新安装掩码');
  assert.equal(masks[1].released, false);
});

test('错过 agent/created 的停用预设会话：turn/start 前补装工具掩码', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { preset: 'minimal' });
  apply(ctx, {});

  const session = { id: 'resumed-minimal', header: { origin: 'primary' } };
  const { agent, masks } = makeMaskableAgent(session);
  ctx.agents = { get(id) { return id === 'resumed-minimal' ? agent : undefined; } };

  // 模拟恢复/热重载：不触发 agent/created，直接从 turn/start 开始。
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  assert.equal(masks.length, 1, 'turn/start 应补装停用预设的掩码');
  assert.equal(masks[0].released, false);

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 2 } });
  assert.equal(masks.length, 1, '后续轮次不应重复安装掩码');
});

test('错过 agent/created 的会话：turn/start 补判状态后仍能提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: {} };
  const agent = makeAgent(session);
  // 模拟会话恢复 / 插件热重载后继续旧会话：不触发 agent/created。
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  await tick(); // 等补判的 classifyWorkspace 完成
  writeFileSync(join(root, 'x.js'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'x.js' }) } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
});

test('提醒：写的是今天的日志就不再催写日志，也不再有索引提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: {} };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: `日志/${localDate()}.md` }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  // 旧行为：initWorkspace 建日志骨架但没跑生成器时会发一条索引提醒。
  // 现在索引新鲜度提醒已删除，日志也记了 → 完全静默。
  assert.equal(agent.steers.length, 0);
});

/** 给 evaluateReminder 造最小 d 和 state（只测 6a 的日期区间判定）。 */
function reminderHarness(root, logDate, logStamps) {
  const ctx = makeCtx(root);
  const session = { id: 'session-long-turn', header: { origin: 'primary' }, snapshotEvents: () => [] };
  const agent = makeAgent(session);
  const state = {
    workspace: 'enabled',
    presented: false,
    wroteLog: false,
    toolCounts: new Map(),
    logDate,
    logStamps,
    envSnapshot: undefined,
    envChanged: undefined,
    envReminded: new Set(),
    reminded: new Set(),
    userText: '',
  };
  const d = {
    enabled: true,
    wantReminder: true,
    nudge: false,
    wantEnvReminder: false,
    skipSubagents: true,
    presetSkipped: () => false,
    stateOf: () => state,
    officialChanges: () => ({ available: true, recorded: true, total: 1, files: [{ path: 'src/a.js' }] }),
    warnedNoOfficial: false,
  };
  return { ctx, session, agent, state, d };
}

function dayOffset(days) {
  const [y, m, d] = localDate().split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

test('跨零点：轮首在昨天、轮尾写今天的日志 → 不算没写，不误催', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const yesterday = dayOffset(-1);
  const today = dayOffset(0);
  mkdirSync(join(root, '日志', yesterday.slice(0, 7)), { recursive: true });
  const oldLog = join(root, '日志', yesterday.slice(0, 7), `${yesterday}.md`);
  writeFileSync(oldLog, '# 昨天\n', 'utf8');
  const before = snapshotLogStamps(root);
  const { ctx, session, agent, d } = reminderHarness(root, yesterday, before);

  // 同一轮一直跑到零点后，模型把日志写进了今天的新文件。
  mkdirSync(join(root, '日志', today.slice(0, 7)), { recursive: true });
  const newLog = join(root, '日志', today.slice(0, 7), `${today}.md`);
  writeFileSync(newLog, '# 今天\n', 'utf8');
  evaluateReminder(ctx, d, session, agent, 1);

  assert.equal(agent.steers.length, 0, '跨零点写今天的日志后，不应再被催写日志');
});

test('跨零点：只改了区间之外的旧日志 → 仍按没写今天日志提醒', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const yesterday = dayOffset(-1);
  const today = dayOffset(0);
  mkdirSync(join(root, '日志', yesterday.slice(0, 7)), { recursive: true });
  mkdirSync(join(root, '日志', today.slice(0, 7)), { recursive: true });
  const oldLog = join(root, '日志', yesterday.slice(0, 7), `${yesterday}.md`);
  const todayLog = join(root, '日志', today.slice(0, 7), `${today}.md`);
  writeFileSync(oldLog, '# 昨天\n', 'utf8');
  writeFileSync(todayLog, '# 今天\n', 'utf8');
  const before = snapshotLogStamps(root);
  const { ctx, session, agent, d } = reminderHarness(root, today, before);

  // 本轮只补了昨天的旧日志（区间外），今天那份没动。
  writeFileSync(oldLog, '# 昨天（补记）\n', 'utf8');
  evaluateReminder(ctx, d, session, agent, 1);

  assert.equal(agent.steers.length, 1, '区间外的旧日志变化不能冒充本轮写了今天日志');
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('提醒：用户说「不用记」不再被插件猜着跳过', async (t) => {
  // SKIP_RE 已删除：插件不猜「用户这句是让别记整轮」，由模型按技能判断。
  assert.equal(await steerCountAfterSaying(t, '这次不用记'), 1);
});

/**
 * 说一句话、真落盘一个工作区内文件，跑完一轮，返回收到的 steer 条数。
 * 必须真写文件：轮尾以工作区快照为准，只发 tool/call 会被正确判成「没改」。
 * @param {string} userText 用户原话
 * @returns {Promise<number>} steer 条数
 */
async function steerCountAfterSaying(t, userText) {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: {} };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
  });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  return agent.steers.length;
}

test('提醒：用户说「这轮不记日志」仍照常提醒，由模型决定不写', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '这轮不记日志'), 1);
});

test('提醒：用户说「这次不写日志」仍照常提醒，由模型决定不写', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '这次不写日志'), 1);
});

test('提醒：用户说「别碰日志」仍照常提醒，由模型决定不写', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '别碰日志'), 1);
});

test('提醒：用户说「这个别动了」仍照常提醒，由模型决定不写', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '这个别动了'), 1);
});

test('提醒：用户说「不要忘记写日志」仍然提醒', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '不要忘记写日志'), 1);
});

test('提醒：用户说「别动不动就改我代码」仍然提醒', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '别动不动就改我代码'), 1);
});

test('提醒：含「别记录这个错误」的短语也提醒，插件不再猜否定范围', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '别记录这个错误，改用记忆里的方案'), 1);
});

test('提醒：含「别更新记录」的短语也提醒，插件不再猜否定范围', async (t) => {
  assert.equal(await steerCountAfterSaying(t, '别更新记录，等会儿再说'), 1);
});

test('会话开关：按 session 持久化，取消只删本键；损坏文件只读不覆盖', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, '日志', 'annals.json');

  setSessionMuted(root, 's1', true);
  let doc = readSessionMutes(root);
  assert.equal(doc.corrupt, false);
  assert.equal(doc.exists, true);
  assert.equal(typeof doc.muted.s1, 'string');
  assert.ok(!Number.isNaN(Date.parse(doc.muted.s1)));
  let disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.version, 2);
  assert.equal('ignoreDirs' in disk, true, '会话暂停表与忽略清单合并在同一文件');

  setSessionMuted(root, 's2', true);
  setSessionMuted(root, 's1', false);
  doc = readSessionMutes(root);
  assert.deepEqual(Object.keys(doc.muted), ['s2']);
  setSessionMuted(root, 's1', false); // 幂等
  assert.deepEqual(Object.keys(readSessionMutes(root).muted), ['s2']);

  const broken = '{not json';
  writeFileSync(file, broken, 'utf8');
  doc = readSessionMutes(root);
  assert.equal(doc.corrupt, true);
  assert.deepEqual(doc.muted, {});
  assert.equal(isSessionMuted(root, 's2'), false, '损坏时 fail-open，不把写日志锁死');
  assert.throws(() => setSessionMuted(root, 's1', true), /状态文件损坏/);
  assert.equal(readFileSync(file, 'utf8'), broken, '写回失败时不得覆盖损坏原文件');
});

test('会话开关：静音的 session 不提醒，另一个 session 照常提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session1 = { id: 's-muted', header: {} };
  const session2 = { id: 's-sound', header: {} };
  const agent1 = makeAgent(session1);
  const agent2 = makeAgent(session2);
  emit(ctx, 'agent/created', { agent: agent1, source: 'startup' });
  emit(ctx, 'agent/created', { agent: agent2, source: 'startup' });
  await tick();
  setSessionMuted(root, session1.id, true);

  mkdirSync(join(root, 'src'), { recursive: true });
  for (const [agent, session, file] of [[agent1, session1, 'a.js'], [agent2, session2, 'b.js']]) {
    emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
    writeFileSync(join(root, 'src', file), 'x\n', 'utf8');
    emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: `src/${file}` }) } });
    emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  }

  assert.equal(agent1.steers.length, 0, '静音 session 的普通提醒被压掉');
  assert.equal(agent2.steers.length, 1, '另一个 session 不受影响');
});

test('会话开关：静音时环境提醒也压掉', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { ctx, session, agent, state, d } = reminderHarness(root, localDate(), undefined);
  session.id = 's-env-muted';
  setSessionMuted(root, session.id, true);
  state.envSnapshot = { files: { a: '1' } };
  state.envChanged = undefined;
  d.wantEnvReminder = true;
  evaluateReminder(ctx, d, session, agent, 1);
  assert.equal(agent.steers.length, 0);
});

test('annals_write：静音时拒绝且无副作用；别的 session 不受影响，解除后能写', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const session1 = { id: 's-write-muted', header: {} };
  const session2 = { id: 's-write-sound', header: {} };
  const agent1 = makeAgent(session1);
  const agent2 = makeAgent(session2);
  setSessionMuted(root, session1.id, true);

  const before = snapshotTestTree(root);
  await assert.rejects(
    () => tool.execute({ title: '不应落盘的标题', body: '静音时调用应被拒绝', type: ['决策'] }, { agent: agent1 }),
    /本会话已暂停记录日志/,
  );
  assert.deepEqual(snapshotTestTree(root), before, '拒绝必须发生在写条目前，零副作用');

  const report2 = await tool.execute({ title: '另一个会话照常写', body: '开关按 session 生效', type: ['决策'] }, { agent: agent2 });
  assert.match(report2, /已写入|已记|日志/);
  const report1 = await (async () => {
    setSessionMuted(root, session1.id, false);
    return tool.execute({ title: '解除后本会话能写', body: '重新开启开关', type: ['决策'] }, { agent: agent1 });
  })();
  assert.match(report1, /已写入|已记|日志/);
});

test('提醒：子代理会话跳过', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'subagent' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"a.txt"}' } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

test('提醒：未启用的工作区不提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});

  const session = { header: {} };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"a.txt"}' } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

test('annals_init(enabled=true)：初始化并让本会话可提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});

  const tool = ctx.registered.tools[0];
  const session = { header: {} };
  const agent = makeAgent(session);
  const report = await tool.execute({ enabled: true }, { agent });

  assert.match(report, /日志系统已在本工作区启用/);
  assert.ok(existsSync(join(root, '日志', '_生成器', 'build-index.mjs')));

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, 'a.txt'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, { type: 'tool/call', data: { name: 'write', arguments: '{"file_path":"a.txt"}' } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
});

test('annals_init 一次调用全办好：首条日志 + 空词表 + 跑生成器 + 只提交日志仓', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_init');
  const today = localDate();
  const session = { header: {} };

  const report = await tool.execute({ enabled: true }, { agent: makeAgent(session) });
  assert.match(report, /日志系统已在本工作区启用/);
  assert.match(report, /首条日志/);

  // 首条日志已落地、是 A 档、标题正确
  const logText = readFileSync(join(root, '日志', today.slice(0, 7), `${today}.md`), 'utf8');
  assert.match(logText, /1\. \[id=[0-9a-f]{16}\] \[time=\d{2}:\d{2}:\d{2}\]\[tier=A\]\[fmt=v3\]\r?\n\r?\n\s+\*\*本工作区启用日志系统\*\*/);
  // 空词表已建、含表头
  const vocab = readFileSync(join(root, '日志', '_项目词表.md'), 'utf8');
  assert.match(vocab, /^# 项目词表/);
  // 跑过生成器、git add/commit 都在（只提交日志仓）
  const cmds = ctx.shell.calls.map((c) => c.command);
  assert.ok(cmds.some((c) => c.includes('build-index.mjs')), '初始化应跑过 build-index');
  assert.ok(cmds.includes('git add -A'), '应执行 git add -A');
  assert.ok(cmds.some((c) => c.startsWith('git commit')), '应执行 git commit');
  // 提交的 workdir 是 日志/ 而不是工作区根（不碰主仓）
  const commitCall = ctx.shell.calls.find((c) => c.command.startsWith('git commit'));
  assert.ok(String(commitCall.workdir).replace(/\\/g, '/').endsWith('/日志'), 'git commit 必须在 日志/ 目录内执行');

  // 幂等：再调一次不重复写首条
  await tool.execute({ enabled: true }, { agent: makeAgent({ header: {} }) });
  const logText2 = readFileSync(join(root, '日志', today.slice(0, 7), `${today}.md`), 'utf8');
  const numEntries = (logText2.match(/^\d+\. \[id=/gm) || []).length;
  assert.equal(numEntries, 1, '重复初始化不应重复写首条');
});

test('annals_init(enabled=false)：写拒绝记录，之后静默', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});

  const tool = ctx.registered.tools[0];
  const agent = makeAgent({ header: {} });
  const report = await tool.execute({ enabled: false }, { agent });
  assert.match(report, /不启用/);

  const state = JSON.parse(readFileSync(join(root, '日志', 'log-system.json'), 'utf8'));
  assert.equal(state.state, 'declined');
  assert.equal(existsSync(join(root, '日志', '.gitignore')), true, '拒绝也要提前建日志目录并放好 .gitignore');
  assert.equal(existsSync(join(root, '.dsh', 'log-system.json')), false, '拒绝记录不再写到 .dsh');

  // 新会话不注入
  const injects = [];
  const agent2 = makeAgent({ header: {} }, injects);
  emit(ctx, 'agent/created', { agent: agent2, source: 'startup' });
  await tick();
  assert.equal(injects.length, 0);
});

test('annals_init 没有 live agent 时报错', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_init');
  await assert.rejects(() => tool.execute({ enabled: true }, {}), /live agent/);
});

// ---------------------------------------------------------------------------
// annals_write：写一条日志（骨架 / 档位 / 生成器 / 回滚）
// ---------------------------------------------------------------------------

test('composeEntryBlock：缩进宽度 = 编号位数 + 2', () => {
  const one = composeEntryBlock({ num: 1, id: 'aaaaaaaaaaaaaaaa', date: '2026-10-24', time: '00:00:00', tier: 'A', title: 't', body: 'b', items: ['i'] });
  assert.equal(one, '1. [id=aaaaaaaaaaaaaaaa] [time=00:00:00][tier=A][fmt=v3]\n\n   **t**\n\n   b\n\n   - i');
  const ten = composeEntryBlock({ num: 10, id: 'bbbbbbbbbbbbbbbb', date: '2026-10-24', time: '00:00:00', tier: 'B', title: 't', body: 'b', items: [] });
  assert.equal(ten, '10. [id=bbbbbbbbbbbbbbbb] [time=00:00:00][tier=B][fmt=v3]\n\n    **t**\n\n    b');
  // 子项之间不空行；条目行结尾没有任何多余内容。
  const multi = composeEntryBlock({ num: 3, id: 'cccccccccccccccc', date: '2026-10-24', time: '01:02:03', tier: 'C', title: 'x', body: 'y', items: ['a', 'b', 'c'] });
  assert.equal(multi.split('\n').filter((l) => l.startsWith('   - ')).length, 3);
  assert.ok(multi.startsWith('3. [id=cccccccccccccccc] [time=01:02:03][tier=C][fmt=v3]\n\n   **x**\n'));
});

test('isRealDate / localTime：边界', () => {
  assert.equal(isRealDate('2026-12-07'), true);
  assert.equal(isRealDate('2026-02-30'), false, '2 月没有 30 号');
  assert.equal(isRealDate('2026-13-01'), false);
  assert.equal(isRealDate('2026-1-1'), false, '必须零填充');
  assert.equal(isRealDate('abc'), false);
  assert.match(localTime(new Date(2026, 0, 2, 9, 5, 7)), /^09:05:07$/);
});

test('annals_write：type 参数必填、枚举四类（可多选），描述写清四类含义', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const type = tool.parameters.properties.type;
  assert.equal(type.type, 'array');
  assert.equal(type.items.type, 'string');
  assert.deepEqual(type.items.enum, ['发现', '决策', '避坑', '交付']);
  assert.ok(tool.parameters.required.includes('type'), 'type 应必填');
  assert.match(type.description, /发现（.*决策（.*避坑（.*交付（/);
  assert.match(type.description, /四类都不像就不写（见系统提示「日志系统」）/);
});

test('annals_write：缺 type / 类型非法 / 不是数组都友好拒绝且不落盘', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const agent = makeAgent({ header: {} });
  const before = snapshotTestTree(root);
  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'y' }, { agent }),
    /type 必填.*可选值：发现 \/ 决策 \/ 避坑 \/ 交付.*可多选/,
  );
  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'y', type: ['其他'] }, { agent }),
    /type\[0\]「其他」不合法.*可选值：发现 \/ 决策 \/ 避坑 \/ 交付.*可多选/,
  );
  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'y', type: [] }, { agent }),
    /type 必填.*可选值：发现 \/ 决策 \/ 避坑 \/ 交付.*可多选/,
  );
  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'y', type: '决策' }, { agent }),
    /type 必须是字符串数组.*可选值：发现 \/ 决策 \/ 避坑 \/ 交付.*可多选/,
  );
  assert.deepEqual(snapshotTestTree(root), before, '拒绝必须发生在写条目前，零副作用');
});

test('annals_write：多个参数形状错误一次报全，ref 给出数组示例，且不落盘', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const agent = makeAgent({ header: {} });
  const before = snapshotTestTree(root);
  let message = '';
  await assert.rejects(
    () => tool.execute({
      title: '**坏标题**',
      body: '第一行\n第二行',
      type: ['其他', ''],
      items: '不是数组',
      project: 'a[b]',
      date: '2026-02-30',
      time: '25:61:00',
      ref: '0123456789abcdef',
      supersedes: ['ok-id', 'bad\nid'],
    }, { agent }),
    (error) => {
      message = error.message;
      return true;
    },
  );
  assert.match(message, /^参数校验未通过，共 10 处/);
  for (const expected of [
    /date 不是合法日期/,
    /time 必须是零填充/,
    /title 里不要写/,
    /body 只能是一行/,
    /items 必须是字符串数组/,
    /project 只写键名/,
    /type\[0\].*不合法/,
    /type\[1\] 为空/,
    /ref 必须是字符串数组；单个也写 \["id"\]（不要直接传字符串）/,
    /supersedes\[1\] 不含方括号或换行/,
  ]) {
    assert.match(message, expected);
  }
  assert.deepEqual(snapshotTestTree(root), before, '聚合校验拒绝必须仍发生在写条目前，零副作用');
});

test('annals_write：默认注册，写入一条并落 CRLF、生成器后退出 0', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  assert.ok(tool, 'annals_write 应默认注册');

  const report = await tool.execute(
    { title: '标题甲', body: '单行正文。', type: ['决策'], items: ['子项一', '子项二'], time: '01:02:03' },
    { agent: makeAgent({ header: {} }) },
  );
  assert.match(report, /已写入/);

  const file = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`); // 严写：按月布局
  const text = readFileSync(file, 'utf8');
  assert.match(text, /1\. \[id=[0-9a-f]{16}\] \[time=01:02:03\]\[tier=A\]\[fmt=v3\]\[type=决策\]\r?\n\r?\n\s+\*\*标题甲\*\*/, '条目行');
  assert.ok(text.includes('\r\n'), '行尾应为 CRLF');
  assert.ok(text.includes('   单行正文。'), '正文段缩进 3（v3 自由正文，无「正文：」前缀）');
  assert.ok(text.includes('   - 子项一') && text.includes('   - 子项二'), '子项');
  assert.ok(ctx.shell.calls.some((c) => c.command === 'node 日志\\build-index.mjs'), '应跑一次生成器');
  // 日志目录在主仓时默认代 commit：只 add / commit 当日这一个文件，路径限定。
  const addCall = ctx.shell.calls.find((c) => c.command.startsWith('git add -- '));
  const commitCall = ctx.shell.calls.find((c) => c.command.startsWith('git commit -F -'));
  assert.ok(addCall, '应 git add 当日文件');
  assert.ok(addCall.command.includes(`${localDate()}.md`), 'add 的应是当日文件');
  assert.ok(commitCall, '应 git commit');
  assert.ok(String(commitCall.stdin).includes(`docs: ${localDate()} 标题甲`), 'commit 标题应走 stdin');
  assert.ok(!commitCall.command.includes('标题甲'), '标题不能拼进 shell 命令行');
  assert.match(report, /已提交/, '报告应说明已提交');
});

test('annals_write：type 多值写入条目头（与 ref 同为重复方括号）', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const report = await tool.execute(
    { title: '多归类', body: '正文。', type: ['决策', '避坑'], time: '00:00:02' },
    { agent: makeAgent({ header: {} }) },
  );
  assert.match(report, /已写入/);
  const file = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('[type=决策][type=避坑]'), 'type 应与 ref 一样重复方括号，不发明分号分隔');
  assert.ok(!text.includes('[type=决策;避坑]'), '不应写分号拼接的单字段');
});

test('annals_write：发现类型可写入 [type=发现]', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const report = await tool.execute(
    { title: '观察到的现象', body: '先把现象记下来。', type: ['发现'], time: '00:00:03' },
    { agent: makeAgent({ header: {} }) },
  );
  assert.match(report, /已写入/);
  const file = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('[type=发现]'), '发现应写入为 [type=发现]');
});

test('annals_write：不再提供 commit 参数，成功调用总是提交', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  assert.equal('commit' in tool.parameters.properties, false, 'commit 参数已删除');
  assert.equal(tool.parameters.additionalProperties, false);
  const report = await tool.execute(
    { title: '总是提交', body: '正文。', type: ['交付'], time: '00:00:09' },
    { agent: makeAgent({ header: {} }) },
  );
  assert.match(report, /已写入/);
  assert.ok(ctx.shell.calls.some((c) => c.command.startsWith('git commit -F -')), '成功调用总是提交');
});

test('annals_write：提交失败时条目保留、报告降级不抛错', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const file = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`); // 严写：按月布局
  // 生成器成功，但 git commit 失败。
  const realExecute = ctx.shell.execute;
  ctx.shell.execute = async (spec) => {
    if (spec.command.startsWith('git commit')) {
      return { result: async () => ({ exitCode: 1, stdout: { text: '' }, stderr: { text: 'fatal: 没配身份' } }) };
    }
    return realExecute.call(ctx.shell, spec);
  };
  const report = await tool.execute({ title: '提交必败', body: '正文。', type: ['决策'], time: '00:00:08' }, { agent: makeAgent({ header: {} }) });
  assert.match(report, /已写入/, '条目应仍写入');
  assert.match(report, /提交失败/, '应报告提交失败');
  assert.ok(existsSync(file) && readFileSync(file, 'utf8').includes('提交必败'), '文件应保留该条');
});

test('commitLogChanges：危险提交标题只进 stdin，不进 shell 命令行', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志', '.git'), { recursive: true });
  const title = '恶意 $(touch HACKED) `whoami` "双引号" & echo x %PATH%';
  const requests = [];
  const ctx = {
    fs: {
      resolve: async (rel, { cwd }) => ({ path: join(cwd, rel) }),
      processPath: (target) => target.path,
      readText: async (target) => readFileSync(target.path, 'utf8'),
    },
    shell: {
      resolve(request) {
        requests.push(request);
        return request;
      },
      async execute(spec) {
        let stdout = '';
        if (spec.command === 'git status --porcelain -- .') stdout = ' M 2026-12-26.md\n';
        if (spec.command === 'git commit -F -') stdout = '[main abc1234] docs: 注入测试\n';
        return { result: async () => ({ exitCode: 0, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }) };
      },
    },
  };

  const result = await commitLogChanges(ctx, root, '2026-12-26', title, 'policy');
  assert.equal(result.ok, true);
  const commit = requests.find((r) => r.command === 'git commit -F -');
  assert.ok(commit, '应使用 git commit -F -');
  assert.equal(commit.stdin, `docs: 2026-12-26 ${title}`, '标题原样走 stdin');
  assert.equal(requests.some((r) => r.command.includes('HACKED') || r.command.includes('whoami')), false, '标题不得出现在命令里');

  // 非独立日志仓的退化路径同样只把标题放进 stdin。
  requests.length = 0;
  rmSync(join(root, '日志', '.git'), { recursive: true, force: true });
  ctx.shell.execute = async (spec) => {
    const stdout = spec.command.startsWith('git commit -F -') ? '[main abc1234] docs: 注入测试\n' : '';
    return { result: async () => ({ exitCode: 0, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }) };
  };
  const fallback = await commitLogChanges(ctx, root, '2026-12-26', title, 'policy');
  assert.equal(fallback.ok, true);
  const fallbackCommit = requests.find((r) => r.command.startsWith('git commit -F -'));
  assert.ok(fallbackCommit.command.includes('-- "日志/2026-12-26.md"'));
  assert.equal(fallbackCommit.stdin, `docs: 2026-12-26 ${title}`);
});

test('annals_write：tier 与实测不符时拒绝且不落盘', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const file = join(root, '日志', `${localDate()}.md`);

  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'y', type: ['决策'], tier: 'C', time: '00:00:01' }, { agent: makeAgent({ header: {} }) }),
    /声明 tier=C 与实测不符/,
  );
  assert.equal(existsSync(file), false, '被拒时不应创建文件');
});

test('annals_write：body 含换行被拒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  await assert.rejects(
    () => tool.execute({ title: 'x', body: 'a\nb', type: ['决策'] }, { agent: makeAgent({ header: {} }) }),
    /body 只能是一行/,
  );
});

test('annals_write：build-index 非 0 时回滚本条', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const agent = makeAgent({ header: {} });
  const file = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`); // 严写：按月布局

  await tool.execute({ title: '第一条', body: 'ok', type: ['决策'], time: '00:00:01' }, { agent });
  const before = readFileSync(file, 'utf8');

  // 让生成器这次失败。
  ctx.shell.execute = async () => ({
    result: async () => ({
      exitCode: 1,
      stdout: { text: 'FAIL 1\n  坏了' },
      stderr: { text: '' },
    }),
  });

  await assert.rejects(
    () => tool.execute({ title: '第二条', body: 'now', type: ['决策'], time: '00:00:02' }, { agent }),
    /build-index 校验未通过/,
  );
  assert.equal(readFileSync(file, 'utf8'), before, '回滚后应与写前完全一致');
});

// ---------------------------------------------------------------------------
// annals_query：检索入口
// ---------------------------------------------------------------------------

/** 造一份最小日志目录，供检索用例共用。 */
function makeLogDir(root, files) {
  const dir = join(root, '日志');
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body, 'utf8');
  return dir;
}

/** 一条合规条目。 */
function logEntry(num, time, tier, title, body) {
  return `${num}. [time=${time}][tier=${tier}] **${title}**\n\n   W 正文：${body}\n`;
}

test('annals_query：小语料短关键词照常返回命中，不再整条弃权', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeLogDir(root, {
    '2026-10-20.md': [
      '# 2026-10-20',
      '',
      logEntry(1, '09:00:00', 'A', '生成器加了时间戳字段', '正文讲的是写入时刻怎么取。'),
      '',
      logEntry(2, '10:00:00', 'A', '日志看板交付', '四屏全部真机验收通过。'),
      '',
    ].join('\n'),
  });
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_query');
  const agent = makeAgent({ header: {} });

  const out = await tool.execute({ query: '时间戳' }, { agent });
  // 回归：曾有 `ABSTAIN_FLOOR = 10.2` 的绝对分数线，两条合成日志的命中分远低于它，
  // 整条查询返回 0 条。分数线已删除 —— 库里有命中的条目就该列出来。
  assert.match(out, /^匹配「时间戳」：1 条（范围 标题 \+ 正文，日志全库 2 条）/);
  assert.match(out, /\*\*生成器加了时间戳字段\*\*/);
  assert.doesNotMatch(out, /这里搜不到不代表从未做过/);
  assert.doesNotMatch(out, /检索范围/);
  assert.doesNotMatch(out, /没有匹配/);
});

test('检索：小语料命中返回锚点所需字段', () => {
  const entries = [
    { date: '2026-10-20', file: '2026-10-20.md', line: 4, num: 1, title: '生成器加了时间戳字段',
      body: ['正文讲的是写入时刻怎么取。'], items: [], fence: [], time: '09:00:00', tier: 'A', chars: 20 },
    { date: '2026-10-20', file: '2026-10-20.md', line: 8, num: 2, title: '日志看板交付',
      body: ['四屏全部真机验收通过。'], items: [], fence: [], time: '10:00:00', tier: 'A', chars: 20 },
  ];
  const r = search(entries, '时间戳', 3);
  assert.ok(r.hits.length > 0, '有命中就该返回');
  assert.equal(r.hits[0].title, '生成器加了时间戳字段');
  assert.equal(r.hits[0].file, '2026-10-20.md');
  assert.ok(r.hits[0].line > 0);
  assert.ok(r.candidateCount > 0);
});

test('annals_query：查不到时明说查不到，不硬凑', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeLogDir(root, {
    '2026-10-20.md': ['# 2026-10-20', '', logEntry(1, '09:00:00', 'A', '生成器加了时间戳字段', '写入时刻。'), ''].join('\n'),
  });
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_query');
  const agent = makeAgent({ header: {} });

  const out = await tool.execute({ query: '完全不存在的词xyz' }, { agent });
  assert.match(out, /^匹配「完全不存在的词xyz」：0 条（范围 标题 \+ 正文，日志全库 1 条）/, `查不到时应给出零命中表头，实际：${out.slice(0, 200)}`);
  // 零命中时不能只说「没有」，还得告诉模型下一步该干什么 ——
  // 「搜不到」和「没做过」是两回事，不说清模型会当成「确实没做过」直接重新开始。
  assert.match(out, /不代表从未做过/);
});

test('annals_query：日志目录不存在时不抛异常', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_query');
  const agent = makeAgent({ header: {} });
  const out = await tool.execute({ query: '随便什么' }, { agent });
  assert.match(out, /还没有任何条目/);
});

test('annals_query：空查询直接拒绝，不去扫盘', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_query');
  const agent = makeAgent({ header: {} });
  assert.match(await tool.execute({ query: '   ' }, { agent }), /查询是空的/);
});

test('annals_query：limit 被夹在 1..20', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = { '2026-10-20.md': ['# 2026-10-20', ''] };
  for (let i = 1; i <= 30; i++) {
    const mm = String(i).padStart(2, '0');
    files['2026-10-20.md'].push(logEntry(i, `09:${mm}:00`, 'A', `第 ${i} 条讲同一件事`, '同一件事的正文。'), '');
  }
  makeLogDir(root, { '2026-10-20.md': files['2026-10-20.md'].join('\n') });
  const ctx = makeCtx(root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_query');
  const agent = makeAgent({ header: {} });

  const out = await tool.execute({ query: '同一件事', limit: 999 }, { agent });
  const shown = (out.match(/^- /gm) ?? []).length;
  assert.equal(shown, 20, `limit 上限是 20，实际显示 ${shown} 条`);
});

// ---------------------------------------------------------------------------
// 检索质量：这几个是真机踩出来的回归
// ---------------------------------------------------------------------------

test('检索：无意义的 bigram 不该把整批命中拖到看不见', async () => {
  // 真机 bug：搜「重启插件」返回 0 条，而日志里明明有 24 条标题含这些词。
  // 现在 search() 用 BM25F；无意义 bigram「重启插件」「启插」在条目里 tf=0，
  // 不进 pseudo-tf、不贡献分数（标准 BM25 idf 对 df=0 的词不是 0，关键是 tf=0）；
  // 这条真实命中必须能拿到正分。
  const entries = [
    { date: '2026-10-24', file: 'x.md', line: 1, num: 1, title: '改插件源码必须重启 DSH 才生效',
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
  ];

  const r = search(entries, '重启插件', 3);
  assert.equal(r.hits.length, 1, '该命中却没命中 —— BM25F 打分或词条切分坏了');
});

test('检索：半覆盖查询仍能被 BM25F 召回，不再被旧乘子压没', async () => {
  // 真机 bug：搜「机器学习模型训练」时切出「机器」「模型」两个通用 bigram，
  // 它们在某条日志里都出现过，字符覆盖率算到 0.5。线性折算还剩 0.57 的分数，
  // 足够越过 ABS_FLOOR 混进结果。现在覆盖率按平方折算，0.5 只剩 0.29。
  // T-3b 已移除覆盖率召回门，2026-12-31 又删掉了绝对分数线；现在只剩 BM25F 裸分与 REL_FLOOR。
  // 这里只验证半覆盖查询仍有正分。
  const entries = [];
  for (let i = 1; i <= 20; i++) {
    entries.push({
      date: '2026-10-20', file: 'x.md', line: i, num: i,
      title: `第 ${i} 条`,
      body: ['这台机器的模型参数调过了'],
      items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
    });
  }
  const r = search(entries, '机器学习模型训练', 3);
  assert.ok(r.hits.length > 0, '半覆盖查询应被 BM25F 召回，不再被旧覆盖率平方乘子压没');
});

test('检索：常见词不该盖过稀有词', async () => {
  // 「插件」在 99/187 条里都有，「tierOf」只在几条里出现。
  // 搜「tierOf」时，只提到「插件」的条目不该排在有 tierOf 的前面。
  const entries = [
    { date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '插件加载流程梳理',
      body: ['讲插件'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
    { date: '2026-10-21', file: 'x.md', line: 5, num: 2, title: 'tierOf 的边界改成 <=',
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
  ];
  const r = search(entries, 'tierOf', 3);
  assert.equal(r.hits[0].num, 2, '稀有词命中应当排在前面');
});

test('检索：全库一个词都没命中时返回 0 条，不硬凑', async () => {
  // 删掉绝对分数线后，「返回空」只剩一种成因：全库没有任何查询词命中。
  // 这里用一个全库都不出现的英文串，保证切出的词条一个都碰不上 ——
  // 换成中文串不行：「完全不存在的词xyz」会切出「存在」，反而必然命中。
  const entries = [];
  for (let i = 1; i <= 20; i++) {
    entries.push({
      date: '2026-10-20', file: 'x.md', line: i, num: i,
      title: `第 ${i} 条`,
      body: ['这条里都有「存在」二字，它太常见了'],
      items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
    });
  }
  const r = search(entries, 'zzzqqq', 3);
  assert.equal(r.hits.length, 0, '没有任何词命中时不该硬凑');
  assert.equal(r.candidateCount, 0, '零候选时不应留下候选计数');
});

test('检索：短关键词查询不再被绝对分数线整条判没（回归）', () => {
  // 真机 bug：`ABSTAIN_FLOOR = 10.2` 是按整句题面校准的绝对 BM25F 分。
  // 短查询（「缓存」「重启」）全库 top-1 只有 1～8 分，整批判成「库里没有」。
  // 分数线已删除：撞上查询词就该有返回，弱不弱交给 REL_FLOOR 与 render 的提示。
  const entries = [];
  for (let i = 1; i <= 40; i++) {
    entries.push({
      date: '2026-10-20', file: 'x.md', line: i, num: i,
      title: `第 ${i} 条别的事`,
      body: ['这条只讲部署与回滚，跟查询无关。'],
      items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
    });
  }
  entries.push({
    date: '2026-10-21', file: 'x.md', line: 41, num: 41,
    title: 'Service Worker 壳缓存：改了前端看不到变化',
    body: ['缓存判断撤回后恢复正常。'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
  });
  const r = search(entries, '缓存', 5);
  assert.ok(r.hits.length > 0, '短关键词查询应当有返回');
  assert.equal(r.hits[0].num, 41, '含「缓存」的条目应排第一');
});

test('检索：标题不含查询词、正文原样含整句也能命中并获得短语加成', () => {
  // 旧两阶段检索会先扫标题，标题命中够 3 条就短路、不下钻正文 ——
  // 标题一个查询词都不含、正文原样抄着整句查询的条目拿不到 PHRASE_BONUS。
  // 现在改为 BM25F 全库打分，tokenize 保留整段「门控开关」作为词条，
  // 正文原样含整句的条目仍会被扫到并得到短语词条的 BM25F 贡献。
  // 旧的固定 PHRASE_BONUS(0.5) 与 0..1 封顶已去掉，不再断言分数下限。
  const entries = [
    { date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '门控开关改造记录',
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
    { date: '2026-10-20', file: 'x.md', line: 2, num: 2, title: '门控开关回归',
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
    { date: '2026-10-20', file: 'x.md', line: 3, num: 3, title: '门控开关上线',
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
    { date: '2026-10-20', file: 'x.md', line: 4, num: 4, title: '另一件无关的事',
      body: ['这一句里原样写着门控开关四个字'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10 },
  ];
  const r = search(entries, '门控开关', 5);
  const hit = r.hits.find((h) => h.num === 4);
  assert.ok(hit, '标题不含查询词、正文含整句查询的条目必须被扫到');
  assert.equal(hit.where, '正文');
  assert.ok(hit.score > 0, `正文短语命中应有正分，实际 ${hit.score}`);
  assert.match(hit.snippet, /门控开关/);
  assert.ok(r.candidateCount >= 4, '单阶段候选数应包含全库通过 BM25F 打分的条目');
});

test('检索片段：多词分散时取覆盖不同查询词最多的窗口', () => {
  const entries = [{
    date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '检索片段窗口',
    body: ['·'.repeat(20) + 'aa' + '·'.repeat(400) + 'bbbb' + '·'.repeat(10) + 'cccc' + '·'.repeat(300)],
    items: [], fence: [], time: '00:00:00', tier: 'A', chars: 800,
  }];
  const r = search(entries, 'aa bbbb cccc', 5);
  const snippet = r.hits[0].snippet;
  assert.ok(snippet.includes('bbbb') && snippet.includes('cccc'), '应选同时覆盖 bbbb 与 cccc 的窗口');
  assert.ok(!snippet.includes('aa'), '不应再锚在最短词 aa 的孤立出现位置上');
});

test('检索片段：单 token 命中返回该词附近窗口', () => {
  const entries = [{
    date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '检索片段单 Token',
    body: ['x'.repeat(300) + 'needle' + 'x'.repeat(300)],
    items: [], fence: [], time: '00:00:00', tier: 'A', chars: 800,
  }];
  const r = search(entries, 'needle', 5);
  const snippet = r.hits[0].snippet;
  assert.ok(snippet.includes('needle'), '片段应包含命中词');
  assert.ok(snippet.length > 200, '应带命中词附近上下文，而不是只返回词本身');
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'), '两侧都截断时应补省略号');
});

test('检索片段：标题命中但正文无词时返回空串', () => {
  const entries = [{
    date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: 'needle 只在标题',
    body: ['正文里没有这个词'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 20,
  }];
  const r = search(entries, 'needle', 5);
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].snippet, '');
});

test('检索片段：空白归一并在截断处补省略号', () => {
  const entries = [{
    date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '检索片段空白',
    body: ['  前缀   内容\t\t带空白 ' + '·'.repeat(200) + 'needle' + '  尾巴   更多\t内容 '.repeat(40)],
    items: [], fence: [], time: '00:00:00', tier: 'A', chars: 800,
  }];
  const r = search(entries, 'needle', 5);
  const snippet = r.hits[0].snippet;
  assert.ok(snippet.includes('needle'));
  assert.ok(!/[\n\t]/.test(snippet), '片段中不应残留换行或制表符');
  assert.ok(!/\s{2,}/.test(snippet), '连续空白应压成一个空格');
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'), '前后都截断时应补省略号');
});

test('检索片段：宽度上限 320 字生效', () => {
  const entries = [{
    date: '2026-10-20', file: 'x.md', line: 1, num: 1, title: '检索片段宽度',
    body: ['x'.repeat(1000) + 'needle' + 'x'.repeat(1000)],
    items: [], fence: [], time: '00:00:00', tier: 'A', chars: 2100,
  }];
  const r = search(entries, 'needle', 5);
  const snippet = r.hits[0].snippet;
  assert.ok(snippet.includes('needle'));
  const core = snippet.replace(/^…/, '').replace(/…$/, '');
  assert.ok(core.length <= 320, `窗口正文应不超过 320 字，实际 ${core.length}`);
  assert.ok(snippet.length <= 322, `加省略号后应不超过 322 字，实际 ${snippet.length}`);
});

test('检索：render 恒报「标题 + 正文」范围，残余提示按候选总数算', () => {
  const entries = [];
  for (let i = 1; i <= 3; i++) {
    entries.push({
      date: '2026-10-20', file: 'x.md', line: i, num: i, id: 'a'.repeat(15) + i, title: `门控开关记录 ${i}`,
      body: ['正文'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
    });
  }
  entries.push({
    date: '2026-10-20', file: 'x.md', line: 4, num: 4, id: 'a'.repeat(15) + 4, title: '另一件无关的事',
    body: ['这一句里原样写着门控开关四个字'], items: [], fence: [], time: '00:00:00', tier: 'A', chars: 10,
  });
  const result = search(entries, '门控开关', 2);
  const text = render(result, { query: '门控开关', limit: 2, entries, fileCount: 1, charTotal: 100 });
  assert.match(text, /^匹配「门控开关」：2 条（范围 标题 \+ 正文，日志全库 4 条）/);
  assert.match(text, /^- 2026-10-20 [0-9a-f]{16} \*\*门控开关记录 \d\*\*$/m);
  assert.doesNotMatch(text, /锚点|命中：|\[A\]|00:00:00/);
  assert.match(text, /范围 标题 \+ 正文/);
  assert.match(text, /另有 2 条只蹭到了查询中的个别词/);
});

function makeRenderEntry(overrides = {}) {
  return {
    date: '2026-10-20', file: 'x.md', line: 1, num: 1,
    id: 'a1b2c3d4e5f60718', title: '条目',
    body: ['正文'], items: [], fence: [], time: '09:00:00', tier: 'A', chars: 10,
    ...overrides,
  };
}

function renderOne(hit, entries) {
  return render(
    { hits: [hit], candidateCount: 1 },
    { query: '测试', limit: 5, entries, fileCount: 1, charTotal: 100 },
  );
}

test('render：出链 ref 显示为「引用：id「标题」」', () => {
  const target = makeRenderEntry({ id: 'b1b2c3d4e5f60718', title: '目标条目', date: '2026-10-19' });
  const source = makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '引用方', ref: ['b1b2c3d4e5f60718'] });
  const out = renderOne({ ...source, where: '标题', snippet: '引用片段' }, [source, target]);
  assert.match(out, /^- 2026-10-20 a1b2c3d4e5f60718 \*\*引用方\*\*$/m);
  assert.match(out, /^  引用片段$/m);
  assert.match(out, /^  引用：b1b2c3d4e5f60718「目标条目」$/m);
  assert.doesNotMatch(out, /锚点|命中：|\[[A-C]\]|09:00:00|第 \d+ 条/);
});

test('render：入链显示为「被引用：id「标题」」', () => {
  const target = makeRenderEntry({ id: 'c1b2c3d4e5f60718', title: '被引用条目' });
  const source = makeRenderEntry({ id: 'd1b2c3d4e5f60718', title: '引用方', ref: ['c1b2c3d4e5f60718'] });
  const out = renderOne({ ...target, snippet: '' }, [source, target]);
  assert.match(out, /^  被引用：d1b2c3d4e5f60718「引用方」$/m);
});

test('render：被取代显示为「被取代：id「标题」」', () => {
  const oldEntry = makeRenderEntry({ id: 'e1b2c3d4e5f60718', title: '旧条目' });
  const newer = makeRenderEntry({ id: 'f1b2c3d4e5f60718', title: '新条目', supersedes: ['e1b2c3d4e5f60718'] });
  const out = renderOne({ ...oldEntry, snippet: '' }, [oldEntry, newer]);
  assert.match(out, /^  被取代：f1b2c3d4e5f60718「新条目」$/m);
  assert.doesNotMatch(out, /已被|第 \d+ 条/);
});

test('render：关系行按 引用→被引用→取代→被取代 排序，多个用顿号连接', () => {
  const hit = makeRenderEntry({
    id: 'a1b2c3d4e5f60718',
    title: '中心条目',
    ref: ['b1b2c3d4e5f60718', 'b2b2c3d4e5f60718'],
    supersedes: ['e1b2c3d4e5f60718'],
  });
  const t1 = makeRenderEntry({ id: 'b1b2c3d4e5f60718', title: '目标甲' });
  const t2 = makeRenderEntry({ id: 'b2b2c3d4e5f60718', title: '目标乙' });
  const src1 = makeRenderEntry({ id: 'c1b2c3d4e5f60718', title: '来源甲', ref: ['a1b2c3d4e5f60718'] });
  const src2 = makeRenderEntry({ id: 'c2b2c3d4e5f60718', title: '来源乙', ref: ['a1b2c3d4e5f60718'] });
  const newer = makeRenderEntry({ id: 'd1b2c3d4e5f60718', title: '新版本', supersedes: ['a1b2c3d4e5f60718'] });
  const older = makeRenderEntry({ id: 'e1b2c3d4e5f60718', title: '旧版本' });
  const out = renderOne({ ...hit, snippet: '' }, [hit, t1, t2, src1, src2, newer, older]);
  assert.match(out, /^  引用：b1b2c3d4e5f60718「目标甲」、b2b2c3d4e5f60718「目标乙」$/m);
  assert.match(out, /^  被引用：c1b2c3d4e5f60718「来源甲」、c2b2c3d4e5f60718「来源乙」$/m);
  assert.match(out, /^  取代：e1b2c3d4e5f60718「旧版本」$/m);
  assert.match(out, /^  被取代：d1b2c3d4e5f60718「新版本」$/m);
  const refAt = out.indexOf('  引用：');
  const inAt = out.indexOf('  被引用：');
  const outSupAt = out.indexOf('  取代：');
  const supAt = out.indexOf('  被取代：');
  assert.ok(refAt >= 0 && refAt < inAt && inAt < outSupAt && outSupAt < supAt, '关系行顺序应为 引用 → 被引用 → 取代 → 被取代');
});

test('render：零命中合并到命中分支，表头 N=0 并保留两句引导', () => {
  const entries = [makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '某条' })];
  const out = render(
    { hits: [], candidateCount: 0 },
    { query: '不存在', limit: 5, entries, fileCount: 3, charTotal: 99 },
  );
  assert.equal(out, [
    '匹配「不存在」：0 条（范围 标题 + 正文，日志全库 1 条）',
    '',
    '**这里搜不到不代表从未做过** —— 可能当时用了别的说法，也可能只记在了别的文档里。',
    '换个说法再试一次，或者直接读 `日志/_日志索引.md` 的标题列表扫一眼。',
  ].join('\n'));
  assert.doesNotMatch(out, /检索范围|没有匹配|另有|调大 limit/);
});

test('render：空库分支保持原样', () => {
  const out = render(
    { hits: [], candidateCount: 0 },
    { query: 'x', limit: 5, entries: [], fileCount: 2, charTotal: 123 },
  );
  assert.equal(out, '日志里还没有任何条目（2 个文件，123 字符）。先写一条再来查。');
});

test('render：出链目标解析不到标题时只显示 id', () => {
  const source = makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '悬空引用', ref: ['deadbeef'] });
  const out = renderOne({ ...source, snippet: '' }, [source]);
  assert.match(out, /^  引用：deadbeef$/m);
  assert.doesNotMatch(out, /deadbeef「/);
});

test('render：ref 里的文件路径不出链（被 hex 过滤）', () => {
  const source = makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '路径引用', ref: ['tools\\x.mjs'] });
  const out = renderOne({ ...source, snippet: '' }, [source]);
  assert.doesNotMatch(out, /^  引用：/m);
  assert.doesNotMatch(out, /tools\\x\.mjs/);
});

test('buildRefsBy / buildSupersededForRender：只收 hex id，文件路径不进表', () => {
  const a = makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '甲', ref: ['b1b2c3d4e5f60718', 'tools\\x.mjs'] });
  const c = makeRenderEntry({ id: 'c1b2c3d4e5f60718', title: '丙', ref: ['b1b2c3d4e5f60718'] });
  const b = makeRenderEntry({ id: 'b1b2c3d4e5f60718', title: '乙' });
  const d = makeRenderEntry({ id: 'd1b2c3d4e5f60718', title: '丁', supersedes: ['b1b2c3d4e5f60718', 'notes\\x.md'] });
  const refs = buildRefsBy([a, c, b]);
  assert.deepEqual(refs.get('b1b2c3d4e5f60718'), [
    { id: 'a1b2c3d4e5f60718', title: '甲' },
    { id: 'c1b2c3d4e5f60718', title: '丙' },
  ]);
  assert.equal(refs.has('tools\\x.mjs'), false);
  const superseded = buildSupersededForRender([d]);
  assert.deepEqual(superseded.get('b1b2c3d4e5f60718'), { id: 'd1b2c3d4e5f60718', title: '丁' });
  assert.equal(superseded.size, 1);
});

test('renderReadEntries：输出完整正文、子项、围栏与头部', () => {
  const entry = makeRenderEntry({
    id: 'a1b2c3d4e5f60718',
    title: '完整条目',
    body: ['第一段', '第二段'],
    items: ['  - 子项一', '子项二'],
    fence: ['const x = 1;'],
    time: '09:00:00',
    tier: 'A',
    num: 1,
    type: ['决策', '避坑'],
    project: 'demo',
  });
  const out = renderReadEntries([entry], [entry.id]);
  assert.match(out, /^id：a1b2c3d4e5f60718　date：2026-10-20　time：09:00:00　tier：A　第 1 条　type：决策 \/ 避坑　project：demo$/m);
  assert.match(out, /^\*\*完整条目\*\*$/m);
  assert.match(out, /^第一段\n第二段$/m);
  assert.match(out, /^- 子项一\n- 子项二$/m);
  assert.match(out, /^```\nconst x = 1;\n```$/m);
  assert.doesNotMatch(out, /引用：|被引用：|被取代：/);
});

test('renderReadEntries：批量按序分段，缺失 id 逐条标注', () => {
  const a = makeRenderEntry({ id: 'a1b2c3d4e5f60718', title: '甲' });
  const b = makeRenderEntry({ id: 'b1b2c3d4e5f60718', title: '乙' });
  const out = renderReadEntries([a, b], [a.id, 'deadbeefdeadbeef', b.id]);
  assert.match(out, /ID deadbeefdeadbeef 不存在（可能已删）/);
  assert.ok(out.indexOf('**甲**') < out.indexOf('ID deadbeefdeadbeef 不存在（可能已删）'), '第一段应在缺失条目之前');
  assert.ok(out.indexOf('ID deadbeefdeadbeef 不存在（可能已删）') < out.indexOf('**乙**'), '缺失条目第二段应在第三段之前');
  assert.ok(out.includes('\n\n---\n\n'), '多条/缺失段之间应有分隔线');
});

test('renderReadEntries：缺失 id 单独请求时也显式标注', () => {
  assert.equal(
    renderReadEntries([], ['deadbeefdeadbeef']),
    'ID deadbeefdeadbeef 不存在（可能已删）',
  );
});

test('renderReadEntries：出链/入链/取代/被取代关系都输出并按序排列', () => {
  const center = makeRenderEntry({
    id: 'a1b2c3d4e5f60718',
    title: '中心条目',
    ref: ['b1b2c3d4e5f60718'],
    supersedes: ['e1b2c3d4e5f60718'],
  });
  const target = makeRenderEntry({ id: 'b1b2c3d4e5f60718', title: '目标条目' });
  const source = makeRenderEntry({ id: 'c1b2c3d4e5f60718', title: '引用方', ref: ['a1b2c3d4e5f60718'] });
  const newer = makeRenderEntry({ id: 'd1b2c3d4e5f60718', title: '新版本', supersedes: ['a1b2c3d4e5f60718'] });
  const older = makeRenderEntry({ id: 'e1b2c3d4e5f60718', title: '旧版本' });
  const out = renderReadEntries([center, target, source, newer, older], [center.id]);
  assert.match(out, /^引用：b1b2c3d4e5f60718「目标条目」$/m);
  assert.match(out, /^被引用：c1b2c3d4e5f60718「引用方」$/m);
  assert.match(out, /^取代：e1b2c3d4e5f60718「旧版本」$/m);
  assert.match(out, /^被取代：d1b2c3d4e5f60718「新版本」$/m);
  assert.ok(
    out.indexOf('引用：') < out.indexOf('被引用：')
    && out.indexOf('被引用：') < out.indexOf('取代：')
    && out.indexOf('取代：') < out.indexOf('被取代：'),
    'renderReadEntries 行序应为 引用 → 被引用 → 取代 → 被取代',
  );
});

test('renderReadEntries：v3 自由正文按源行号还原顺序、缩进与块间空行', () => {
  const text = [
    '# 2026-12-12',
    '',
    '1. [id=0123456789abcdef] [time=09:00:00][tier=B][fmt=v3][type=发现]',
    '',
    '**带嵌套与代码块的条目**',
    '',
    '第一段',
    '第二行续段',
    '',
    '  - 嵌套项',
    '- 顶层项',
    '```js',
    'const x = 1;',
    '  const y = 2;',
    '```',
    '尾段',
    '',
  ].join('\n');
  const entries = parseLog(text).entries;
  assert.equal(entries.length, 1);
  const out = renderReadEntries(entries, [entries[0].id]);
  const expectedBody = [
    '第一段',
    '第二行续段',
    '',
    '  - 嵌套项',
    '- 顶层项',
    '```js',
    'const x = 1;',
    '  const y = 2;',
    '```',
    '尾段',
  ].join('\n');
  assert.ok(out.endsWith(`\n\n${expectedBody}`), out);
  assert.ok(out.indexOf('第一段') < out.indexOf('  - 嵌套项'), '正文按源顺序，不把列表提到段落前');
  assert.ok(out.indexOf('  - 嵌套项') < out.indexOf('```js'), '嵌套列表在代码块之前');
  assert.ok(out.indexOf('```') < out.indexOf('尾段'), '代码块后的段落不能被搬到代码块前');
  assert.ok(out.includes('  - 嵌套项'), '嵌套列表缩进保留');
  assert.ok(out.includes('  const y = 2;'), '代码块行内缩进保留');
});

test('renderReadEntries：旧条目缺 time/tier 也能优雅输出', () => {
  const oldEntry = {
    id: 'a1b2c3d4e5f60718',
    date: '2026-10-20',
    num: 2,
    title: '旧条目',
    body: ['旧正文'],
    items: [],
    fence: [],
  };
  const out = renderReadEntries([oldEntry], [oldEntry.id]);
  assert.match(out, /\*\*旧条目\*\*/);
  assert.match(out, /旧正文/);
  assert.doesNotMatch(out, /time：|tier：|type：|project：/);
});

test('annals_read：ids 为空或超过 20 个时直接报错', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const read = ctx.registered.tools.find((x) => x.name === 'annals_read');
  assert.ok(read);
  await assert.rejects(() => read.execute({ ids: [] }, {}), /ids 必须是非空字符串数组/);
  await assert.rejects(() => read.execute({ ids: Array.from({ length: 21 }, () => 'a') }, {}), /最多一次读 20 个 id/);
  await assert.rejects(() => read.execute({ ids: [''] }, {}), /ids 里每个元素都必须是非空字符串/);
});

test('normalizeUserText：剥掉寒暄，留下实质内容', () => {
  // 为什么要剥：「你好，能不能帮我看看…」这类前缀会被切成额外查询词，
  // 它们一个都不可能出现在日志里，只会稀释真正关键词的匹配密度，把 BM25F 分数拉低。
  assert.equal(normalizeUserText('你好，帮我看看插件为什么不生效'), '插件为什么不生效');
  assert.equal(normalizeUserText('麻烦你查一下 git status 为什么会造脏文件'), 'git status 为什么会造脏文件');
  assert.equal(normalizeUserText('请问日志生成器怎么跑'), '日志生成器怎么跑');
  // 「我想问一下」必须整体剥掉，不能只剩「一下」这半截残渣 —— 正则按长度倒序拼接
  // 就是为了这个（`/g` 是位置驱动的，短候选排前面会先吃掉长候选的前半截）。
  assert.equal(normalizeUserText('我想问一下，检索的覆盖率是怎么算的'), '检索的覆盖率是怎么算的');
  assert.equal(normalizeUserText('谢谢'), '', '只剩寒暄就该返回空串，别拿去查');
  assert.equal(normalizeUserText(''), '');
  assert.equal(normalizeUserText(undefined), '');
  // 只有标点和一个字也算不上实质内容 —— 拿去查只会命中一切。
  assert.equal(normalizeUserText('？！。'), '');
  assert.equal(normalizeUserText('嗯'), '');
});

test('normalizeUserText：超长时从尾部截断，阈值内原样返回', () => {
  // 从尾部取的理由：用户提问的实质内容通常在句尾（「…为什么会这样」），
  // 前面往往是铺垫。
  const short = '改插件需要重启吗';
  assert.equal(normalizeUserText(short, 300), short, '阈值内不该动它');

  const long = `${'铺垫'.repeat(200)}真正的技术问题在句尾`;
  const cut = normalizeUserText(long, 10);
  assert.equal(cut.length, 10, '应当截到 maxChars');
  assert.equal(cut, '真正的技术问题在句尾', '应当保留尾部而不是头部');

  // 换行必须压成空格：tokenize 按空白切分，留着换行只是白给分母加字符。
  assert.equal(normalizeUserText('第一行\n\n第二行'), '第一行 第二行');
});

// ---------------------------------------------------------------------------
// shell 命令判定：误报回归
// ---------------------------------------------------------------------------






test('误报回归：只读轮次不再触发补写日志提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 这两条都是当时真机上被判成「改过文件」的只读命令
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'echo "==== form 枚举定义 ===="' }) },
  });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'New-Item $env:TEMP\\wl-probe -ItemType Directory' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

test('官方清单说没改 → 盖过关键词误报', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 关键词会判成「改了」，但官方清单是空的
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: () => ({ total: 0, files: [] }) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'git commit -m x' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

test('官方清单说改了、但没写日志 → 照样提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: () => ({ total: 1, files: [{ path: 'src/a.js' }] }) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 官方清单说改了，磁盘上也得真改 —— 工作区快照优先于官方清单。
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.js'), 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

// ---------------------------------------------------------------------------
// 默认工作区模式：工作区变化 + present 交付
// ---------------------------------------------------------------------------

test('默认工作区模式：present 交付文件 → 提醒补写日志', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-present',
    header: { origin: 'primary' },
    snapshotEvents: () => [],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'deliverables/presented',
    data: {
      turn: 1,
      callId: 'call-present',
      files: [{ path: 'C:\\Users\\someone\\Desktop\\report.pdf' }],
    },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /通过 present 交付了文件/);
  assert.match(agent.steers[0].content[0].text, /本轮 present 的文件（共 1 个）：\n  - `C:\\Users\\someone\\Desktop\\report\.pdf`/);
});

test('present 事件不在实时监听里：靠会话快照仍能提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-present-snapshot',
    header: { origin: 'primary' },
    snapshotEvents: () => [{
      type: 'deliverables/presented',
      seq: 3,
      data: {
        turn: 1,
        callId: 'call-present-snapshot',
        files: [{ path: 'C:\\Users\\someone\\Desktop\\report.pdf' }],
      },
    }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /通过 present 交付了文件/);
  assert.match(agent.steers[0].content[0].text, /本轮 present 的文件（共 1 个）：\n  - `C:\\Users\\someone\\Desktop\\report\.pdf`/);
});

test('present 事件没有文件或不是本轮 → 不提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-present-ignored',
    header: { origin: 'primary' },
    snapshotEvents: () => [],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'deliverables/presented',
    data: { turn: 1, callId: 'empty', files: [] },
  });
  emit(ctx, 'session/event', session, {
    type: 'deliverables/presented',
    data: { turn: 2, callId: 'wrong-turn', files: [{ path: 'C:\\x\\y.pdf' }] },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 0);
});

// ---------------------------------------------------------------------------
// 自指误报：插件自己写的状态文件不能算「工作区改过」
// ---------------------------------------------------------------------------

test('自指误报：只调 annals_query、什么都没改 → 不催写日志', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeLogDir(root, {
    '2026-10-20.md': ['# 2026-10-20', '', logEntry(1, '09:00:00', 'A', '给 build-index 加了时间戳字段', '写入时刻。'), ''].join('\n'),
  });
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const session = { id: 'session-selfref', header: { origin: 'primary' }, snapshotEvents: () => [] };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 一轮里唯一发生的事：调了一次只读检索工具。
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'annals_query', arguments: JSON.stringify({ query: 'build-index' }) },
  });
  const before = agent.steers.length;
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  // 只读查询不是「改了工作区」—— 不该有任何提醒。
  assert.equal(agent.steers.length, before, '只调了一次只读检索，不该被催写日志');
});

test('官方清单里有今天的日志 → 不催写日志，也不催索引', async (t) => {  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, {
    workspaceChanges: {
      summary: () => ({ total: 1, files: [{ path: `日志\\${localDate()}.md` }] }),
    },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  // 日志写了；旧版会再催索引，现已删除索引提醒 → 静默。
  assert.equal(agent.steers.length, 0);
});

test('默认基础层：改动落在工作区外、官方清单看得见 → 照样提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 默认基础层只认官方摘要，不再按工作区过滤。工作区里一个文件都没动，改动在桌面。
  const ctx = makeCtx(root, {
    workspaceChanges: {
      summary: () => ({ total: 1, files: [{ path: 'C:\\Users\\someone\\Desktop\\报告.md' }] }),
    },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 工作区内什么都不写 —— 官方清单里的区外文件也必须触发提醒
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('官方清单 total>0 但 files 为空（截断）→ 仍按 total 提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, {
    workspaceChanges: {
      summary: () => ({ total: 3, files: [] }),
    },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-outside-default',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('官方清单看不见 shell 写的日志 → 靠 mtime 认出来，别催写', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 本轮改了源码（官方看得见），日志是用 shell 写的（官方看不见）。
  // 修复前：官方清单无条件覆盖 wroteLog → 判成「没写日志」→ 误催。
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: () => ({ total: 1, files: [{ path: 'src/a.js' }] }) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const logFile = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 42, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 真写（mtime 变），命令串里一个写关键词都没有 —— 正是 `.NET WriteAllText` 的形状
  writeFileSync(logFile, '# x\n\n1. **标题** —— 正文\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: {
      name: 'pwsh',
      arguments: JSON.stringify({ command: `[System.IO.File]::WriteAllText('日志\\${localDate()}.md', $t)` }),
    },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  // 不催写日志；索引提醒已删除 → 静默。
  for (const steer of agent.steers) {
    assert.doesNotMatch(steer.content[0].text, /还没有写今天的日志/);
  }
  assert.equal(agent.steers.length, 0);
});

test('官方服务在但没有本轮摘要 → 不猜、不提醒（不再退回自建快照）', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, {
    // 服务在，但 summary 永远不会被问到（没有事件拿不到 seq）
    workspaceChanges: { summary: () => ({ total: 0, files: [] }) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-offline',
    header: { origin: 'primary' },
    snapshotEvents: () => [],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, 'a.txt'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  // 旧版会用自建工作区快照兜底；新版基础层只认官方摘要，没有就等下一轮。
  assert.equal(agent.steers.length, 0);
});

// ---- `>` 重定向：把「有 > 就算写」收紧成「真的引向文件才算 ----
// 背景：`/>\s*\S/` 把 `2>&1`（几乎每条带 `| Select-Object -Last N` 的命令都有）
// 判成写文件，导致几乎每轮误报。第 36/37/38 条日志记了现场。




test('误报回归：带 2>&1 的只读轮次不再触发补写日志提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 真机上连续 4 次触发误报的写法
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'node --test test\\offline.mjs 2>&1 | Select-Object -Last 8' }) },
  });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: `node -e "console.log(t, '->')" 2>&1` }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

test('误报回归：here-string 里满是指令词的只读轮次不再触发提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  const probe = [
    `cd ${tmpdir()}`,
    "@'",
    "const cases = [['New-Item D:\\\\tmp\\\\probe', false], ['rm D:\\\\work\\\\demo\\\\a.txt', true]];",
    "'@ | Set-Content -Path v.mjs -Encoding utf8",
  ].join('\n');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: probe }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
});

// ---- 「日志写没写」改问文件时间戳，不再猜命令串 ----
// 背景：命令串永远猜不准 —— `Set-Content` 认得、`[System.IO.File]::WriteAllText`
// 不认得；`日志\x.md` 认得、转义成 `日志\\x.md` 不认得。第 47 条日志记了这次转向。

test('写日志用关键词认不出的写法，靠 mtime 也能认出来', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const logFile = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 真机上就是这么写的：.NET 静态调用，SHELL_WRITE_HINTS 里一个字都没有
  writeFileSync(logFile, '# x\n\n1. **标题** —— 正文\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'Select-String -Path 日志\\*.md -Pattern x' }) },
  });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  for (const steer of agent.steers) {
    assert.doesNotMatch(steer.content[0].text, /还没有写今天的日志/);
  }
});

test('只读过日志、没写 → 仍然催写', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const logFile = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 命令串里明明有「日志\YYYY-MM-DD.md」，但它只是 Get-Content 的入参
  readFileSync(logFile, 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: `Get-Content 日志\\${localDate()}.md` }) },
  });
  writeFileSync(join(root, 'src-a.js'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('写了又还原：git 里看不出、mtime 变了，仍判成写过', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const logFile = join(root, '日志', localDate().slice(0, 7), `${localDate()}.md`);

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  const original = readFileSync(logFile, 'utf8');
  writeFileSync(logFile, `${original}临时探针\n`, 'utf8');
  writeFileSync(logFile, original, 'utf8'); // 内容还原，逐字节一致
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  for (const steer of agent.steers) {
    assert.doesNotMatch(steer.content[0].text, /还没有写今天的日志/);
  }
});

// ---------------------------------------------------------------------------
// 工作区快照：不再猜命令行，直接比对轮首 / 轮尾的文件时间戳
// 背景：判断「这一轮改没改文件」原本靠命令串里的关键词，误报源一个接一个
// （`form` 里的 `rm `、`2>&1`、here-string 正文、临时目录探针……）。
// 改成拍两张快照对比后，一次同时抓住改动 / 新建 / 删除。
// ---------------------------------------------------------------------------

test('isInsideWorkspace：路径判定，判不了的一律当成在里面', () => {
  const root = join('D:', 'AI', 'workspace-probe');

  // 区内
  assert.equal(isInsideWorkspace(root, join(root, '日志', 'x.md')), true);
  assert.equal(isInsideWorkspace(root, root), true);
  assert.equal(isInsideWorkspace(root, join('日志', 'x.md')), true, '相对路径按 cwd 展开');

  // 区外
  assert.equal(isInsideWorkspace(root, join('D:', 'Temp', 'x.mjs')), false);
  assert.equal(isInsideWorkspace(root, `${root}b\\x.md`), false, '同前缀的兄弟目录不算在里面');
  assert.equal(isInsideWorkspace(root, join(root, '..', 'other', 'x.md')), false, '.. 绕出去不算');
  assert.equal(isInsideWorkspace(root, join('E:', 'x.md')), false, '跨盘不算');
  assert.equal(
    isInsideWorkspace(root, join('C:', 'Users', 'tester', '.dsh', 'local-plugins', 'dsh-annals', 'lib', 'index.js')),
    false,
    '改插件本体不算改工作区',
  );

  // 判不了 → 当成在里面（宁可多报，不要漏报）
  assert.equal(isInsideWorkspace(undefined, join('D:', 'Temp', 'x.mjs')), true, '拿不到 cwd');
  assert.equal(isInsideWorkspace(root, ''), true, '没有路径');
  assert.equal(isInsideWorkspace(root, undefined), true, '路径不是字符串');
});

test('只发 tool/call 不落盘：不再被当成改过文件', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 声称写了工作区里的文件，但磁盘上一个字节都没动（比如工具被沙箱拒绝、路径写错）
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  // 快照说没改 → 不催
  assert.equal(agent.steers.length, 0);
});

test('只往临时目录写：命令看着像在写，也不算改', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 工作区外真写了一个文件 —— 快照只看工作区，所以看不见
  const outside = join(tmpdir(), `annals-outside-${process.pid}.txt`);
  writeFileSync(outside, 'x\n', 'utf8');
  t.after(() => rmSync(outside, { force: true }));
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: `Set-Content ${outside} x` }) },
  });
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: outside }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 0);
});

test('命令行改了工作区里的文件（关键词认不出的写法）→ 快照照样抓到', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  // 这条命令整串里一个写关键词都没有，旧逻辑判成「没写」；快照能看见文件真的变了
  writeFileSync(join(root, 'artifact.bin'), 'x\n', 'utf8');
  emit(ctx, 'session/event', session, {
    type: 'tool/call',
    data: { name: 'pwsh', arguments: JSON.stringify({ command: 'node -e "require(\'fs\').writeFileSync(\'artifact.bin\',\'x\')"' }) },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('关掉 nudge：工作区外的 shell 写没有官方变化，不提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, { nudge: false });

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  const outside = join(homedir(), `.annals-pathstamp-default-${process.pid}.txt`);
  t.after(() => rmSync(outside, { force: true }));
  rmSync(outside, { force: true });

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emitPreExecute(ctx, agent, 'pwsh', { command: `node -e "require('fs').writeFileSync('${outside}','x')"` });
  writeFileSync(outside, 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 0);
});

// ---------------------------------------------------------------------------
// 第 4 节：安全关键词（扩宽漏报，不引入误报）
// ---------------------------------------------------------------------------





// ---------------------------------------------------------------------------
// 第 5 节：工作区忽略清单（ignoreDirs / annals_ignore）
// ---------------------------------------------------------------------------

test('忽略清单：目录名规范化只接受工作区内相对路径', () => {
  assert.equal(normalizeIgnoreDir('.dsh-meow'), '.dsh-meow');
  assert.equal(normalizeIgnoreDir(' a\\b '), 'a/b');
  assert.equal(normalizeIgnoreDir('./foo/'), 'foo');
  for (const bad of ['', '.', '..', '/abs', 'C:\\x', '../x', 'a/../b', '日志', '日志/2026']) {
    assert.equal(normalizeIgnoreDir(bad), undefined, `${JSON.stringify(bad)} 应拒绝`);
  }
  assert.equal(isIgnoredPath('a/b.txt', ['a']), true);
  assert.equal(isIgnoredPath('ab/x', ['a']), false);
  assert.equal(isIgnoredPath('a', ['a/b']), false);
});

test('工作区配置：旧 dismissed 字段读取时丢弃，只保留 ignoreDirs', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(
    join(root, '日志', 'annals.json'),
    JSON.stringify({
      version: 1,
      ignoreDirs: ['.dsh-meow'],
      dismissed: { '.dsh-meow': '2026-10-28T12:00:00.000Z' },
    }),
    'utf8',
  );
  const config = await readWorkspaceConfig(ctx, root);
  assert.deepEqual(config.ignoreDirs, ['.dsh-meow']);
  assert.equal('dismissed' in config, false, 'dismiss 已移除，读取旧文件也不应再带出该字段');
  const written = await writeWorkspaceConfig(ctx, root, config);
  assert.equal('dismissed' in written, false);
  assert.equal(
    'dismissed' in JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8')),
    false,
    '再写回时旧 dismissed 字段应被清掉',
  );
});

test('日志合并配置：忽略清单和会话暂停写在同一文件，互不覆盖', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((item) => item.name === 'annals_ignore');
  assert.ok(tool);
  mkdirSync(join(root, '.dsh-meow'), { recursive: true });
  writeFileSync(join(root, '.dsh-meow', 'mem.md'), 'x', 'utf8');
  const exec = { agent: { session: { header: { origin: 'primary' } } } };

  await tool.execute({ action: 'add', dirs: ['.dsh-meow'] }, exec);
  setSessionMuted(root, 's-mix', true);
  let doc = await readWorkspaceConfig(ctx, root);
  assert.deepEqual(doc.ignoreDirs, ['.dsh-meow']);
  assert.equal(typeof doc.muted['s-mix'], 'string');
  let disk = JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8'));
  assert.equal(disk.version, 2);
  assert.equal('dismissed' in disk, false);

  await tool.execute({ action: 'remove', dirs: ['.dsh-meow'] }, exec);
  doc = await readWorkspaceConfig(ctx, root);
  assert.deepEqual(doc.ignoreDirs, []);
  assert.equal(typeof doc.muted['s-mix'], 'string', '忽略清单写入不能丢掉会话暂停表');

  setSessionMuted(root, 's-mix', false);
  disk = JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8'));
  assert.deepEqual(disk.ignoreDirs, []);
  assert.deepEqual(disk.muted, {});
});

test('合并配置损坏：读按空处理，写拒绝且不覆盖', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  const file = join(root, '日志', 'annals.json');
  writeFileSync(file, '{broken', 'utf8');

  const doc = await readWorkspaceConfig(ctx, root);
  assert.equal(doc.corrupt, true);
  assert.deepEqual(doc.ignoreDirs, []);
  assert.deepEqual(doc.muted, {});
  await assert.rejects(
    () => writeWorkspaceConfig(ctx, root, { ignoreDirs: ['x'] }),
    /配置文件损坏/,
  );
  assert.throws(() => setSessionMuted(root, 's-broken', true), /状态文件损坏/);
  assert.equal(readFileSync(file, 'utf8'), '{broken', '损坏文件不得被覆盖');
});

test('旧布局迁移：.dsh 配置/状态/备份与根索引一次性进 日志，幂等', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldState = JSON.stringify({ version: 1, state: 'enabled', at: '2026-12-26T00:00:00.000Z', workspace: root }, null, 2) + '\n';
  mkdirSync(join(root, '.dsh', 'annals-asset-backups', '2026-01-01'), { recursive: true });
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(
    join(root, '.dsh', 'annals.json'),
    JSON.stringify({ version: 1, ignoreDirs: ['.dsh-meow'], dismissed: { x: 'old' } }),
    'utf8',
  );
  writeFileSync(
    join(root, '.dsh', 'annals-sessions.json'),
    JSON.stringify({ version: 1, muted: { s1: '2026-12-26T01:02:03.000Z' } }),
    'utf8',
  );
  writeFileSync(join(root, '.dsh', 'log-system.json'), oldState, 'utf8');
  writeFileSync(join(root, '.dsh', 'annals-asset-backups', '2026-01-01', 'old.txt'), 'old backup', 'utf8');
  writeFileSync(join(root, '_日志索引.md'), 'legacy index\n', 'utf8');
  writeFileSync(join(root, '日志', '.gitignore'), '# 用户自己的规则\nkeep.log\n', 'utf8');

  assert.deepEqual(ensureWorkspaceLayout(root), { migrated: true });
  const cfg = JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8'));
  assert.deepEqual(cfg, {
    version: 2,
    ignoreDirs: ['.dsh-meow'],
    muted: { s1: '2026-12-26T01:02:03.000Z' },
  });
  for (const old of ['.dsh/annals.json', '.dsh/annals-sessions.json', '.dsh/log-system.json', '_日志索引.md']) {
    assert.equal(existsSync(join(root, old)), false, `${old} 应已迁走`);
  }
  assert.equal(readFileSync(join(root, '日志', 'log-system.json'), 'utf8'), oldState);
  assert.equal(readFileSync(join(root, '日志', '_日志索引.md'), 'utf8'), 'legacy index\n');
  assert.equal(readFileSync(join(root, '日志', 'annals-asset-backups', '2026-01-01', 'old.txt'), 'utf8'), 'old backup');
  assert.equal(existsSync(join(root, '.dsh', 'annals-asset-backups')), false);
  const ignore = readFileSync(join(root, '日志', '.gitignore'), 'utf8');
  assert.match(ignore, /# 用户自己的规则\nkeep\.log\n/);
  for (const line of ['_日志索引.md', 'annals.json', 'log-system.json', 'annals-probe.jsonl', 'annals-asset-backups/']) {
    assert.match(ignore, new RegExp(`(^|\\n)${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|\\n)`));
  }

  assert.deepEqual(ensureWorkspaceLayout(root), { migrated: false });
  assert.deepEqual(
    JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8')),
    cfg,
    '再次迁移不得改内容',
  );
});

test('旧布局迁移：新路径已有配置时以新文件为准，不合并也不覆盖旧文件', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.dsh'), { recursive: true });
  mkdirSync(join(root, '日志'), { recursive: true });
  const oldConfig = JSON.stringify({ version: 1, ignoreDirs: ['old-dir'] });
  const oldSessions = JSON.stringify({ version: 1, muted: { old: '2026-01-01T00:00:00.000Z' } });
  const newConfig = {
    version: 2,
    ignoreDirs: ['new-dir'],
    muted: { fresh: '2026-02-02T00:00:00.000Z' },
  };
  writeFileSync(join(root, '.dsh', 'annals.json'), oldConfig, 'utf8');
  writeFileSync(join(root, '.dsh', 'annals-sessions.json'), oldSessions, 'utf8');
  writeFileSync(join(root, '日志', 'annals.json'), JSON.stringify(newConfig), 'utf8');

  ensureWorkspaceLayout(root);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8')), newConfig);
  assert.equal(readFileSync(join(root, '.dsh', 'annals.json'), 'utf8'), oldConfig);
  assert.equal(readFileSync(join(root, '.dsh', 'annals-sessions.json'), 'utf8'), oldSessions);
});

test('旧布局迁移：旧配置损坏时不覆盖也不删旧文件', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.dsh'), { recursive: true });
  writeFileSync(join(root, '.dsh', 'annals.json'), '{broken', 'utf8');
  writeFileSync(join(root, '.dsh', 'annals-sessions.json'), JSON.stringify({ version: 1, muted: { s1: 'x' } }), 'utf8');

  const result = ensureWorkspaceLayout(root);
  assert.equal(result.migrated, false);
  assert.equal(result.blocked, 'legacy-config-corrupt');
  assert.equal(existsSync(join(root, '日志', 'annals.json')), false);
  assert.equal(readFileSync(join(root, '.dsh', 'annals.json'), 'utf8'), '{broken');
  assert.equal(JSON.parse(readFileSync(join(root, '.dsh', 'annals-sessions.json'), 'utf8')).muted.s1, 'x');
});

test('日志 .gitignore：补缺失条目、保留用户行、重复调用幂等', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '日志'), { recursive: true });
  const file = join(root, '日志', '.gitignore');
  writeFileSync(file, '# custom\nkeep.log\n', 'utf8');
  ensureLogGitignore(root);
  const once = readFileSync(file, 'utf8');
  assert.match(once, /# custom\nkeep\.log\n/);
  assert.match(once, /annals-asset-backups\//);
  ensureLogGitignore(root);
  assert.equal(readFileSync(file, 'utf8'), once);
  assert.equal((once.match(/^annals\.json$/gm) || []).length, 1);
});

test('annals_ignore：add 写清单并给出限定说明，list/remove/scan 可用，dismiss 已移除', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const tool = ctx.registered.tools.find((item) => item.name === 'annals_ignore');
  assert.ok(tool, '应注册 annals_ignore');

  mkdirSync(join(root, '.dsh-meow'), { recursive: true });
  writeFileSync(join(root, '.dsh-meow', 'mem.md'), 'x', 'utf8');

  const session = { header: { origin: 'primary' } };
  const exec = { agent: { session } };

  assert.match(await tool.execute({ action: 'list' }, exec), /（空）/);
  const scan = await tool.execute({ action: 'scan' }, exec);
  assert.match(scan, /\.dsh-meow/);
  assert.match(scan, /不可忽略（日志目录）/);

  const added = await tool.execute({ action: 'add', dirs: ['.dsh-meow'] }, exec);
  assert.match(added, /已加入忽略清单/);
  assert.match(added, /源码\/文档文件/);
  assert.match(added, /不保证以后绝不提醒/);
  const parsed = JSON.parse(readFileSync(join(root, '日志', 'annals.json'), 'utf8'));
  assert.deepEqual(parsed.ignoreDirs, ['.dsh-meow']);
  assert.equal('dismissed' in parsed, false);

  assert.match(await tool.execute({ action: 'list' }, exec), /- \.dsh-meow/);
  await assert.rejects(
    () => tool.execute({ action: 'dismiss', dirs: ['.dsh-meow'] }, exec),
    /不认识 action「dismiss」/,
  );
  assert.match(await tool.execute({ action: 'remove', dirs: ['.dsh-meow'] }, exec), /已从忽略清单移除/);
});

test('annals_init 报告里带一句「忽略目录」的提示', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  const { report } = await initWorkspace(ctx, root);
  assert.match(report, /忽略那个目录/);
});

test('旧自动发现提示不再出现：同一目录连续两轮变化只发普通补写提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  mkdirSync(join(root, '.dsh-meow'), { recursive: true });
  writeFileSync(join(root, '.dsh-meow', 'mem.md'), 'v1', 'utf8');

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, '.dsh-meow', 'mem.md'), 'v2-changed', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 2 } });
  writeFileSync(join(root, '.dsh-meow', 'mem.md'), 'v3-even-longer', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 2 });
  assert.equal(agent.steers.length, 2);
  assert.match(agent.steers[1].content[0].text, /还没有写今天的日志/);
  assert.doesNotMatch(agent.steers[1].content[0].text, /连续 2 轮在变/);
});

// ---------------------------------------------------------------------------
// 官方分层：服务缺失 / 晚到摘要
// ---------------------------------------------------------------------------

test('官方服务缺失：告警只一次，present 仍提醒，不退回自建快照', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, { workspaceChanges: null });
  const warnings = [];
  ctx.logger.warn = (...args) => warnings.push(args.join(' '));
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'deliverables/presented',
    data: { turn: 1, files: [{ path: 'C:\\Users\\someone\\Desktop\\report.md' }] },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1, 'present 提醒是独立基础信号，不依赖官方服务');
  assert.match(agent.steers[0].content[0].text, /通过 present 交付了文件/);

  // 下一轮真的动了工作区文件，但官方服务缺失 → 不再用自建快照兜底。
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 2 } });
  writeFileSync(join(root, 'src.js'), 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 2 });
  assert.equal(agent.steers.length, 1);
  assert.equal(warnings.length, 1, '服务缺失只告警一次');
  assert.match(warnings[0], /workspaceChanges/);
});

test('官方摘要读取异常：告警一次、不当成没改，present 仍提醒', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root, {
    workspaceChanges: {
      summary() { throw new Error('summary 炸了'); },
    },
  });
  const warnings = [];
  ctx.logger.warn = (...args) => warnings.push(args.join(' '));
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = {
    id: 'session-official-error',
    header: { origin: 'primary' },
    snapshotEvents: () => [{ type: 'workspace/changes', seq: 9, data: { turn: 1 } }],
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'session/event', session, {
    type: 'deliverables/presented',
    data: { turn: 1, files: [{ path: 'C:\\Users\\someone\\Desktop\\report.md' }] },
  });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1, 'present 仍应提醒');
  assert.match(agent.steers[0].content[0].text, /通过 present 交付了文件/);
  assert.equal(warnings.length, 1, '摘要异常只告警一次');
  assert.match(warnings[0], /摘要读取异常/);
  assert.match(warnings[0], /summary 炸了/);

  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(warnings.length, 1);
  assert.equal(agent.steers.length, 1, '同轮仍只提醒一次');
});

test('snapshotEvents 抛错：同样按读取异常告警', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  const warnings = [];
  ctx.logger.warn = (...args) => warnings.push(args.join(' '));
  await initWorkspace(ctx, root);
  apply(ctx, {});
  const session = {
    id: 'session-snapshot-error',
    header: { origin: 'primary' },
    snapshotEvents() { throw new Error('snapshot 炸了'); },
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /snapshotEvents 读取失败/);
});

test('官方摘要晚到：turn-stopping 先跑 → workspace/changes 后到 → microtask 重判', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summaries = new Map();
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: (_sessionId, seq) => summaries.get(seq) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const events = [];
  const session = {
    id: 'session-late-summary',
    header: { origin: 'primary' },
    snapshotEvents: () => events,
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, 'late.txt'), 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 0, '摘要未就绪时不能下结论');

  // 官方顺序：先把事件追加进会话（触发 session/event），再 records.set。
  // annals 在事件回调里只排 microtask，因此能看到随后写入的摘要。
  const event = { type: 'workspace/changes', seq: 42, data: { turn: 1 } };
  events.push(event);
  emit(ctx, 'session/event', session, event);
  summaries.set(42, { total: 1, files: [{ path: 'late.txt' }] });
  await tick();

  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /还没有写今天的日志/);
});

test('官方摘要晚到但轮次已结束 → turn/end 清掉补偿锚点，不再催', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summaries = new Map();
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: (_sessionId, seq) => summaries.get(seq) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const events = [];
  const session = {
    id: 'session-late-after-end',
    header: { origin: 'primary' },
    snapshotEvents: () => events,
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, 'late.txt'), 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  emit(ctx, 'session/event', session, { type: 'turn/end', data: { turn: 1 } });
  const event = { type: 'workspace/changes', seq: 43, data: { turn: 1 } };
  events.push(event);
  emit(ctx, 'session/event', session, event);
  summaries.set(43, { total: 1, files: [{ path: 'late.txt' }] });
  await tick();

  assert.equal(agent.steers.length, 0);
});

test('官方清单仍尊重忽略清单：全忽略不催，混入普通文件才催，截断时保守', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summaries = new Map();
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: (_sessionId, seq) => summaries.get(seq) },
  });
  await initWorkspace(ctx, root);
  mkdirSync(join(root, '日志'), { recursive: true });
  writeFileSync(
    join(root, '日志', 'annals.json'),
    JSON.stringify({ version: 1, ignoreDirs: ['.dsh-meow'], dismissed: {} }),
    'utf8',
  );
  apply(ctx, {});

  const events = [];
  const session = {
    id: 'session-ignore-official',
    header: { origin: 'primary' },
    snapshotEvents: () => events,
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  const runTurn = (turn, seq, summary) => {
    summaries.set(seq, summary);
    events.push({ type: 'workspace/changes', seq, data: { turn } });
    emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn } });
    emit(ctx, 'agent/turn-stopping', { agent, turn });
  };

  runTurn(1, 1, {
    total: 2,
    files: [{ path: '.dsh-meow/a.md' }, { path: join(root, '.dsh-meow', 'b.md') }],
  });
  assert.equal(agent.steers.length, 0, '全部变化落在忽略目录，不该催');

  runTurn(2, 2, {
    total: 2,
    files: [{ path: '.dsh-meow/a.md' }, { path: 'src/a.js' }],
  });
  assert.equal(agent.steers.length, 1, '混有普通文件仍要催');

  runTurn(3, 3, {
    total: 600,
    files: [{ path: '.dsh-meow/a.md' }],
  });
  assert.equal(agent.steers.length, 2, 'files 被截断时不能证明全被忽略，保守提醒');
});

// ---------------------------------------------------------------------------
// 当前实例环境文件观察
// ---------------------------------------------------------------------------

function makeEnvFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'dsh-annals-env-fixture-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const profile = join(base, 'profile');
  const plugin = join(base, 'local-plugins', 'demo');
  mkdirSync(join(plugin, 'src'), { recursive: true });
  mkdirSync(join(plugin, 'node_modules', 'dep'), { recursive: true });
  mkdirSync(join(plugin, '.git'), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(profile, { recursive: true });

  writeFileSync(join(home, 'cordis.patch.yml'), '[]\n', 'utf8');
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n', 'utf8');
  const linkSpec = `link:${plugin.replace(/\\/g, '/')}`;
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({ name: 'annals-env-test', dependencies: { 'local-demo': linkSpec } }),
    'utf8',
  );
  writeFileSync(join(plugin, 'src', 'index.js'), 'export const version = 1;\n', 'utf8');
  writeFileSync(join(plugin, 'node_modules', 'dep', 'cache.js'), 'cache-1\n', 'utf8');
  writeFileSync(join(plugin, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  return { base, home, profile, plugin };
}

function setTestDshEnv(t, fixture) {
  const saved = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_PROFILE_DIR: process.env.DSH_PROFILE_DIR,
    DSH_PROFILE: process.env.DSH_PROFILE,
  };
  process.env.DSH_HOME = fixture.home;
  process.env.DSH_PROFILE_DIR = fixture.profile;
  delete process.env.DSH_PROFILE;
  t.after(() => restoreEnv(saved));
}

test('resolveEnvScope：按运行时根解析，缺省回退 ~/.dsh，不猜非法 profile', () => {
  const userHome = 'C:\\Users\\demo-user';
  const scope = resolveEnvScope({
    DSH_HOME: 'D:\\dsh-custom',
    DSH_PROFILE_DIR: 'D:\\dsh-custom\\profiles\\web',
  }, userHome);
  assert.equal(scope.dshHome, 'D:\\dsh-custom');
  assert.equal(scope.profileDir, 'D:\\dsh-custom\\profiles\\web');
  assert.deepEqual(scope.homeFiles, ['D:\\dsh-custom\\cordis.patch.yml']);
  assert.ok(scope.profileFiles.some((file) => file.endsWith('cordis.patch.yml')));

  const fallback = resolveEnvScope({}, userHome);
  assert.equal(fallback.dshHome, resolve(userHome, '.dsh'));
  assert.equal(fallback.profileDir, undefined);
  assert.deepEqual(fallback.profileFiles, []);

  const inferred = resolveEnvScope({ DSH_HOME: 'D:\\dsh-custom', DSH_PROFILE: 'web' }, userHome);
  assert.equal(inferred.profileDir, resolve('D:\\dsh-custom', 'profiles', 'web'));
  assert.equal(resolveEnvScope({ DSH_PROFILE: '../evil' }, userHome).profileDir, undefined);
  assert.equal(resolveEnvScope({ DSH_PROFILE: 'a/b' }, userHome).profileDir, undefined);
  assert.equal(resolveEnvScope({ DSH_PROFILE_DIR: 'profiles/web' }, userHome).profileDir, undefined);
});

test('discoverLocalPluginDirs：按清单找 link:/file: 目录，跳过 tarball 与 registry', (t) => {
  const fixture = makeEnvFixture(t);
  const otherDir = join(fixture.base, 'other-local-plugin');
  mkdirSync(otherDir, { recursive: true });
  const tarball = join(fixture.base, 'pack.tgz');
  writeFileSync(tarball, 'not a directory', 'utf8');

  writeFileSync(
    join(fixture.profile, 'package.json'),
    JSON.stringify({
      dependencies: {
        'abs-link': `link:${fixture.plugin.replace(/\\/g, '/')}`,
        'rel-link': 'link:../local-plugins/demo',
        'file-dir': `file:${otherDir.replace(/\\/g, '/')}`,
        'file-tarball': `file:${tarball.replace(/\\/g, '/')}`,
        'registry-plugin': '^1.2.3',
      },
    }),
    'utf8',
  );
  assert.deepEqual(
    discoverLocalPluginDirs(fixture.profile, fixture.base),
    [resolve(fixture.plugin), resolve(otherDir)],
  );
  assert.deepEqual(discoverLocalPluginDirs(undefined, fixture.base), []);
});

test('snapshotEnvSurface：固定配置与本地插件源码的改/建/删', (t) => {
  const fixture = makeEnvFixture(t);
  const scope = resolveEnvScope(
    { DSH_HOME: fixture.home, DSH_PROFILE_DIR: fixture.profile },
    fixture.base,
  );

  const baseline = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(baseline, snapshotEnvSurface(scope)), false);

  writeFileSync(join(fixture.home, 'cordis.patch.yml'), '[]\n# changed\n', 'utf8');
  let after = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(baseline, after), true, 'home patch 改动应算环境变化');

  const beforeSource = snapshotEnvSurface(scope);
  writeFileSync(join(fixture.plugin, 'src', 'index.js'), 'export const version = 200;\n', 'utf8');
  after = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(beforeSource, after), true, '本地插件源码改动应算环境变化');

  const beforeNew = snapshotEnvSurface(scope);
  writeFileSync(join(fixture.plugin, 'src', 'new-file.js'), 'export const extra = true;\n', 'utf8');
  after = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(beforeNew, after), true, '本地插件新增文件应算环境变化');

  const beforeDelete = snapshotEnvSurface(scope);
  unlinkSync(join(fixture.plugin, 'src', 'new-file.js'));
  after = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(beforeDelete, after), true, '本地插件删除文件应算环境变化');
});

test('snapshotEnvSurface：会话/日志/缓存/密钥/.git/node_modules 变化不算环境', (t) => {
  const fixture = makeEnvFixture(t);
  const scope = resolveEnvScope(
    { DSH_HOME: fixture.home, DSH_PROFILE_DIR: fixture.profile },
    fixture.base,
  );
  const baseline = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(baseline, snapshotEnvSurface(scope)), false);

  writeFileSync(join(fixture.plugin, 'node_modules', 'dep', 'cache.js'), 'cache-2-longer\n', 'utf8');
  writeFileSync(join(fixture.plugin, '.git', 'HEAD'), 'ref: refs/heads/other\n', 'utf8');
  mkdirSync(join(fixture.profile, 'sessions'), { recursive: true });
  writeFileSync(join(fixture.profile, 'sessions', 's.jsonl'), '{"x":1}\n', 'utf8');
  mkdirSync(join(fixture.profile, 'storages'), { recursive: true });
  writeFileSync(join(fixture.profile, 'storages', 'x.json'), '{"x":1}\n', 'utf8');
  mkdirSync(join(fixture.home, 'logs'), { recursive: true });
  writeFileSync(join(fixture.home, 'logs', 'run.log'), 'log\n', 'utf8');
  writeFileSync(join(fixture.home, '.credentials.yaml'), 'refs: {}\n', 'utf8');
  writeFileSync(join(fixture.profile, '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(fixture.profile, 'cordis.patch.yml.bak'), '[]\n', 'utf8');

  const after = snapshotEnvSurface(scope);
  assert.equal(envSurfaceChangedSince(baseline, after), false);
  assert.ok(!after.stamps.has(join(fixture.profile, 'sessions', 's.jsonl')));
  assert.ok(!after.stamps.has(join(fixture.profile, 'cordis.patch.yml.bak')), '固定文件按白名单整名匹配，不误收备份');
});

test('snapshotEnvSurface：源码树超限时该来源不参与比较，固定文件仍能判', (t) => {
  const fixture = makeEnvFixture(t);
  const scope = resolveEnvScope(
    { DSH_HOME: fixture.home, DSH_PROFILE_DIR: fixture.profile },
    fixture.base,
  );
  const before = snapshotEnvSurface(scope, { limit: 1 });
  assert.deepEqual(before.unreliable, [resolve(fixture.plugin)]);

  writeFileSync(join(fixture.plugin, 'src', 'index.js'), 'export const version = 3;\n', 'utf8');
  let after = snapshotEnvSurface(scope, { limit: 1 });
  assert.equal(envSurfaceChangedSince(before, after), false, '不可靠源码树不能拿半张表误报');

  writeFileSync(join(fixture.home, 'cordis.patch.yml'), '[]\n# later\n', 'utf8');
  after = snapshotEnvSurface(scope, { limit: 1 });
  assert.equal(envSurfaceChangedSince(before, after), true, '固定配置文件仍照常比较');
});

async function openEnvTurn(t, config) {
  const fixture = makeEnvFixture(t);
  setTestDshEnv(t, fixture);
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, config);

  const session = { header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  return { ...fixture, root, ctx, session, agent };
}

test('profile 配置真的变了但没写日志 → 环境专用提醒一次', async (t) => {
  const h = await openEnvTurn(t, {});
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# turn changed\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  assert.match(h.agent.steers[0].content[0].text, /运行环境/);
  assert.match(h.agent.steers[0].content[0].text, /有变化的环境路径（共 1 个）：\n  - `[^`]*cordis\.patch\.yml`/);
});

test('清单里的本地插件源码变了 → 环境提醒', async (t) => {
  const h = await openEnvTurn(t, {});
  writeFileSync(join(h.plugin, 'src', 'index.js'), 'export const version = 400;\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  assert.match(h.agent.steers[0].content[0].text, /运行环境/);
  assert.match(h.agent.steers[0].content[0].text, /有变化的环境路径（共 \d+ 个）：/);
  assert.match(h.agent.steers[0].content[0].text, /index\.js`/);
});

test('环境观察排除会话/缓存：只动 sessions、storages、node_modules、.git 不提醒', async (t) => {
  const h = await openEnvTurn(t, {});
  mkdirSync(join(h.profile, 'sessions'), { recursive: true });
  writeFileSync(join(h.profile, 'sessions', 's.jsonl'), '{"x":1}\n', 'utf8');
  mkdirSync(join(h.profile, 'storages'), { recursive: true });
  writeFileSync(join(h.profile, 'storages', 'x.json'), '{"x":1}\n', 'utf8');
  writeFileSync(join(h.plugin, 'node_modules', 'dep', 'cache.js'), 'cache-3-longer\n', 'utf8');
  writeFileSync(join(h.plugin, '.git', 'HEAD'), 'ref: refs/heads/other\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 0);
});

test('环境提醒开关：envReminder 关闭时不看环境、不提醒', async (t) => {
  const h = await openEnvTurn(t, { envReminder: false });
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# should not remind\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  assert.equal(h.agent.steers.length, 0);
});

test('环境提醒受总开关 reminder 控制：reminder:false + envReminder:true 不发', async (t) => {
  const h = await openEnvTurn(t, { reminder: false, envReminder: true });
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# total switch off\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  assert.equal(h.agent.steers.length, 0);
});

test('普通文件变更与环境变更同轮：一次提醒，普通文件文案优先', async (t) => {
  const h = await openEnvTurn(t, {});
  writeFileSync(join(h.root, 'ordinary.txt'), 'ordinary\n', 'utf8');
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# env changed\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  assert.match(h.agent.steers[0].content[0].text, /检测到工作区有文件变化/);
  assert.doesNotMatch(h.agent.steers[0].content[0].text, /运行环境/);
});

test('环境提醒先发 + 官方摘要晚到：一轮仍只提醒一次，不补发普通文件提醒', async (t) => {
  const fixture = makeEnvFixture(t);
  setTestDshEnv(t, fixture);
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const summaries = new Map();
  const ctx = makeCtx(root, {
    workspaceChanges: { summary: (_sessionId, seq) => summaries.get(seq) },
  });
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const events = [];
  const session = {
    id: 'session-env-late-summary',
    header: { origin: 'primary' },
    snapshotEvents: () => events,
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(fixture.profile, 'cordis.patch.yml'), '[]\n# env changed\n', 'utf8');
  writeFileSync(join(root, 'late.txt'), 'x\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });
  assert.equal(agent.steers.length, 1);
  assert.match(agent.steers[0].content[0].text, /运行环境/);

  const event = { type: 'workspace/changes', seq: 42, data: { turn: 1 } };
  events.push(event);
  emit(ctx, 'session/event', session, event);
  summaries.set(42, { total: 1, files: [{ path: 'late.txt' }] });
  await tick();

  assert.equal(agent.steers.length, 1, '同一轮环境提醒已发，官方摘要晚到不再叠加');
  assert.match(agent.steers[0].content[0].text, /运行环境/);
});

// ---------------------------------------------------------------------------
// 提醒文案：列线索，而不是让模型自己调查
// ---------------------------------------------------------------------------

const REMINDER_TAIL = [
  '不要再调用其他工具查证，直接根据你已有的本轮上下文判断该不该写日志：',
  '- 该写：如果没有加载过 `annals` 技能，请加载，然后只调用一次 `annals_write` 写日志（`type` 必填：发现/决策/避坑/交付，可多选）。',
  '- 不该写：不要写日志，用一句话说明「不记：原因是…」。四类都不像、纯查询/中间产物、用户说不用记，都不该记。',
  '',
  '这条提醒由 `dsh-annals` 插件发出，每个轮次最多一次。',
].join('\n');

test('提醒文案：四类模板带线索和用户定稿的公共尾部', () => {
  const files = buildReminderMessage('files', {
    official: { paths: ['src/a.js', 'docs/b.md'], total: 2, truncated: false },
    tools: new Map([['read', 3], ['write', 2]]),
  });
  assert.equal(files.summary, '检测到 2 个文件变化，尚未写今日日志');
  assert.ok(files.text.startsWith('本轮检测到工作区有文件变化，但还没有写今天的日志。\n\n线索（只是变化记录，不证明是哪个会话、哪个工具改的）：'));
  assert.ok(files.text.includes('- 官方文件清单（共 2 个）：\n  - `src/a.js`\n  - `docs/b.md`'));
  assert.ok(files.text.includes('- 本轮调用过的工具（调用次数；不代表哪个工具改了什么）：`read`×3、`write`×2'));
  assert.ok(files.text.endsWith(REMINDER_TAIL));
  assert.ok(files.text.includes('写日志（`type` 必填：发现/决策/避坑/交付，可多选）。'), '提醒尾部应提示 type');
  assert.doesNotMatch(files.text, /不要跳过|请现在处理/);

  const present = buildReminderMessage('present', {
    presentFiles: ['C:\\out\\a.pdf'],
    tools: new Map([['present', 1]]),
  });
  assert.equal(present.summary, '本轮 present 交付了 1 个文件，尚未写今日日志');
  assert.ok(present.text.startsWith('本轮你通过 present 交付了文件，但还没有写今天的日志。\n\n线索：\n\n- 本轮 present 的文件（共 1 个）：'));
  assert.ok(present.text.includes('  - `C:\\out\\a.pdf`'));
  assert.ok(present.text.endsWith(REMINDER_TAIL));

  const env = buildReminderMessage('env', {
    envPaths: ['C:\\Users\\b\\.dsh\\profiles\\web\\cordis.patch.yml'],
  });
  assert.equal(env.summary, '环境有 1 个路径变化，尚未写今日日志');
  assert.ok(env.text.startsWith('本轮当前 DSH 实例的运行环境文件有变化，但还没有写今天的日志。\n\n线索（这些环境文件由当前实例的多个会话共享，不一定是本会话改的）：'));
  assert.ok(env.text.includes('- 有变化的环境路径（共 1 个）：\n  - `C:\\Users\\b\\.dsh\\profiles\\web\\cordis.patch.yml`'));
  assert.ok(env.text.includes('- 本轮调用过的工具：未记录到'));
  assert.ok(env.text.endsWith(REMINDER_TAIL));

  const nudge = buildReminderMessage('nudge', { tools: new Map([['pwsh', 2]]) });
  assert.equal(nudge.summary, '本轮有动手类工具调用，自查是否要写日志');
  assert.ok(nudge.text.startsWith('本轮调用过动手类工具，但还没有写今天的日志。\n\n请根据本轮已有上下文自查：本轮有值得记的（按「日志系统」的四类：发现 / 决策 / 避坑 / 交付）就写一条，没有就跳过。'));
  assert.ok(nudge.text.includes('`pwsh`×2'));
  assert.ok(nudge.text.endsWith(REMINDER_TAIL));

  const dirty = buildReminderMessage('files', { official: { paths: ['a\nb`c'], total: 1 } });
  assert.ok(dirty.text.includes("  - `a b'c`"), '路径里的换行和反引号不能破坏提示词');
});

test('提醒文案：路径和工具名单超过 12 条只列前 12 个并写总数', () => {
  const max = REMINDER_MAX_ITEMS;
  const paths = Array.from({ length: max + 2 }, (_, i) => `file-${i}.js`);
  const tools = new Map(Array.from(
    { length: max + 1 },
    (_, i) => [`tool-${String(i).padStart(2, '0')}`, i + 1],
  ));
  const long = buildReminderMessage('files', {
    official: { paths, total: paths.length, truncated: false },
    tools,
  });
  assert.equal(long.summary, `检测到 ${paths.length} 个文件变化，尚未写今日日志`);
  assert.ok(long.text.includes(`- 官方文件清单（共 ${paths.length} 个，仅列前 ${max} 个）：`));
  assert.ok(long.text.includes(`\`file-${max - 1}.js\``));
  assert.ok(!long.text.includes(`\`file-${max}.js\``));
  assert.ok(long.text.includes('`tool-12`×13'));
  assert.ok(!long.text.includes('`tool-00`'));
  assert.ok(long.text.includes(`（另有 1 种未列）`));

  const cut = buildReminderMessage('files', {
    official: { paths: ['a.js'], total: 5, truncated: true },
  });
  assert.ok(cut.text.includes('官方文件清单（共 5 个，清单被截断（只返回 1 个路径））：'));
});

test('变化路径 diff：环境快照能列出具体路径，旧的布尔接口保留', (t) => {
  const fixture = makeEnvFixture(t);
  const scope = resolveEnvScope(
    { DSH_HOME: fixture.home, DSH_PROFILE_DIR: fixture.profile },
    fixture.base,
  );
  const envBefore = snapshotEnvSurface(scope);
  writeFileSync(join(fixture.home, 'cordis.patch.yml'), '[]\n# list me\n', 'utf8');
  const envAfter = snapshotEnvSurface(scope);
  const envPaths = envSurfaceChangedPaths(envBefore, envAfter);
  assert.ok(Array.isArray(envPaths));
  assert.ok(envPaths.includes(join(fixture.home, 'cordis.patch.yml')));
  assert.equal(envSurfaceChangedSince(envBefore, envAfter), true);
  assert.equal(envSurfaceChangedPaths(undefined, envAfter), undefined);
});

test('提醒注入：官方路径 + 工具次数，PTC 嵌套计数且按轮清零', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const session = { id: 'session-tool-counts', header: { origin: 'primary' } };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  writeFileSync(join(root, 'alpha.txt'), 'a\n', 'utf8');
  writeFileSync(join(root, 'beta.txt'), 'b\n', 'utf8');
  emitPreExecute(ctx, agent, 'run_code', {}, { callId: 'root-call' });
  emitPreExecute(ctx, agent, 'write', { file_path: 'alpha.txt' }, { callId: 'nested-call' });
  emitPreExecute(ctx, agent, 'write', { file_path: 'alpha.txt' }, { callId: 'nested-call' });
  emit(ctx, 'agent/turn-stopping', { agent, turn: 1 });

  assert.equal(agent.steers.length, 1);
  const text = agent.steers[0].content[0].text;
  assert.match(text, /官方文件清单（共 2 个）：/);
  assert.match(text, /alpha\.txt/);
  assert.match(text, /beta\.txt/);
  assert.match(text, /本轮调用过的工具（调用次数；不代表哪个工具改了什么）：/);
  assert.match(text, /`run_code`×1/);
  assert.match(text, /`write`×1/);
  assert.doesNotMatch(text, /`write`×2/);
  assert.match(text, /该写：如果没有加载过 `annals` 技能，请加载，然后只调用一次 `annals_write` 写日志（`type` 必填：发现\/决策\/避坑\/交付，可多选）。/);

  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 2 } });
  writeFileSync(join(root, 'gamma.txt'), 'g\n', 'utf8');
  emit(ctx, 'agent/turn-stopping', { agent, turn: 2 });
  assert.equal(agent.steers.length, 2);
  const text2 = agent.steers[1].content[0].text;
  assert.match(text2, /gamma\.txt/);
  assert.match(text2, /本轮调用过的工具：未记录到/);
});

// ---------------------------------------------------------------------------
// 自查提醒（nudge）
// ---------------------------------------------------------------------------

async function openNudgeTurn(t, config, options = {}) {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, config);
  const session = {
    id: options.id ?? 'session-nudge',
    header: { origin: options.origin ?? 'primary' },
  };
  const agent = makeAgent(session);
  emit(ctx, 'agent/created', { agent, source: 'startup' });
  await tick();
  emit(ctx, 'session/event', session, { type: 'turn/start', data: { turn: 1 } });
  return { root, ctx, session, agent };
}

test('nudge：动手工具 + 无事实变化 + 未写日志 + 开 nudge → 恰好一次 steer，文案含跳过语义', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true });
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-pwsh-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1, '同一轮最多一条自查提醒');
  const message = h.agent.steers[0];
  const text = message.content[0].text;
  assert.ok(text.startsWith('本轮调用过动手类工具，但还没有写今天的日志。'));
  assert.match(text, /有值得记的（按「日志系统」的四类：发现 \/ 决策 \/ 避坑 \/ 交付）就写一条，没有就跳过/);
  assert.match(text, /`pwsh`×1/);
  assert.equal(message.source.summary, '本轮有动手类工具调用，自查是否要写日志');
});

test('nudge：已写当天日志 → 不发自查提醒', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true });
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-log-1' });
  emit(h.ctx, 'session/event', h.session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: `日志/${localDate()}.md` }) },
  });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 0);
});

test('nudge：str_replace_editor 等 WRITE_TOOLS 成员也算动手类工具', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true });
  emitPreExecute(h.ctx, h.agent, 'str_replace_editor', { command: 'str_replace' }, { callId: 'nudge-str-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  assert.match(h.agent.steers[0].content[0].text, /本轮调用过动手类工具/);
  assert.match(h.agent.steers[0].content[0].text, /`str_replace_editor`×1/);
});

test('nudge：文件事实命中 → 只发文件提醒，不发自查提醒', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true });
  writeFileSync(join(h.root, 'work.txt'), 'x\n', 'utf8');
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-file-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  const text = h.agent.steers[0].content[0].text;
  assert.match(text, /检测到工作区有文件变化/);
  assert.doesNotMatch(text, /本轮调用过动手类工具/);
});

test('nudge：环境事实命中 → 只发环境提醒，不发自查提醒', async (t) => {
  const h = await openEnvTurn(t, { nudge: true });
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-env-1' });
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# env changed\n', 'utf8');
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 1);
  const text = h.agent.steers[0].content[0].text;
  assert.match(text, /运行环境/);
  assert.doesNotMatch(text, /本轮调用过动手类工具/);
});

test('nudge：关闭时 → 不发自查提醒', async (t) => {
  const h = await openNudgeTurn(t, { nudge: false });
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-off-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 0);
});

test('nudge：只读工具（如 web_search）→ 不发自查提醒', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true });
  emitPreExecute(h.ctx, h.agent, 'web_search', { query: 'x' }, { callId: 'nudge-read-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });

  assert.equal(h.agent.steers.length, 0);
});

test('nudge：会话静音或子代理会话 → 不发自查提醒', async (t) => {
  const muted = await openNudgeTurn(t, { nudge: true }, { id: 'session-nudge-muted' });
  emitPreExecute(muted.ctx, muted.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-muted-1' });
  setSessionMuted(muted.root, muted.session.id, true);
  emit(muted.ctx, 'agent/turn-stopping', { agent: muted.agent, turn: 1 });
  assert.equal(muted.agent.steers.length, 0, '静音会话不发自查提醒');

  const sub = await openNudgeTurn(t, { nudge: true }, { id: 'session-nudge-sub', origin: 'subagent' });
  emitPreExecute(sub.ctx, sub.agent, 'pwsh', { command: 'echo hi' }, { callId: 'nudge-sub-1' });
  emit(sub.ctx, 'agent/turn-stopping', { agent: sub.agent, turn: 1 });
  assert.equal(sub.agent.steers.length, 0, '默认 skipSubagents 时不发自查提醒');
});

// ---------------------------------------------------------------------------
// annals_skip：模型判断不写时抑制本轮提醒（提醒只作兜底）
// ---------------------------------------------------------------------------

test('annals_skip：reason 必填，空值拒绝；成功标记本轮已判断', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true }, { id: 'session-skip-reason' });
  const skip = h.ctx.registered.tools.find((x) => x.name === 'annals_skip');
  assert.ok(skip, '默认应注册 annals_skip');
  await assert.rejects(() => skip.execute({}, { agent: h.agent }), /reason 必须是非空字符串/);
  await assert.rejects(() => skip.execute({ reason: '   ' }, { agent: h.agent }), /reason 必须是非空字符串/);

  const out = await skip.execute({ reason: '纯查询，没有持久改变' }, { agent: h.agent });
  assert.match(out, /已记录/);
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'skip-mark-1' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  assert.equal(h.agent.steers.length, 0, 'annals_skip 后本轮不发提醒');
});

test('annals_skip：抑制文件/自查提醒；下一轮重新判断', async (t) => {
  const h = await openNudgeTurn(t, { nudge: true }, { id: 'session-skip-file' });
  const skip = h.ctx.registered.tools.find((x) => x.name === 'annals_skip');
  writeFileSync(join(h.root, 'changed.txt'), 'x\n', 'utf8');
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'skip-file-1' });
  await skip.execute({ reason: '改动只是临时文件' }, { agent: h.agent });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  assert.equal(h.agent.steers.length, 0, '本轮已判断不写，文件与自查提醒都抑制');

  emit(h.ctx, 'session/event', h.session, { type: 'turn/start', data: { turn: 2 } });
  emitPreExecute(h.ctx, h.agent, 'pwsh', { command: 'echo hi' }, { callId: 'skip-file-2' });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 2 });
  assert.equal(h.agent.steers.length, 1, '下一轮未跳过时提醒恢复（兜底）');
  assert.match(h.agent.steers[0].content[0].text, /本轮调用过动手类工具/);
});

test('annals_skip：抑制环境提醒', async (t) => {
  const h = await openEnvTurn(t, { nudge: true });
  const skip = h.ctx.registered.tools.find((x) => x.name === 'annals_skip');
  writeFileSync(join(h.profile, 'cordis.patch.yml'), '[]\n# env changed\n', 'utf8');
  await skip.execute({ reason: '环境变化不是本会话的活' }, { agent: h.agent });
  emit(h.ctx, 'agent/turn-stopping', { agent: h.agent, turn: 1 });
  assert.equal(h.agent.steers.length, 0, 'annals_skip 后环境提醒也被抑制');
});

test('工具策略分段：随工具开关与 section 开关渲染；reminder 关闭时不注册 annals_skip', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ctx = makeCtx(root);
  apply(ctx, { queryTool: false, readTool: false, writeTool: false });
  const names = ctx.registered.sections.map((x) => x.name);
  assert.ok(names.includes('annals'));
  assert.ok(names.includes('tool:annals_ignore'));
  assert.ok(names.includes('tool:annals_skip'));
  assert.ok(!names.includes('tool:annals_query'), 'queryTool=false 时不应注册 query 策略段');
  assert.ok(!names.includes('tool:annals_read'), 'readTool=false 时不应注册 read 策略段');
  assert.ok(!names.includes('tool:annals_write'), 'writeTool=false 时不应注册 write 策略段');
  const globalText = ctx.registered.sections.find((x) => x.name === 'annals').text();
  assert.match(globalText, /手写当天日志文件/, 'writeTool=false 时全局提示应改说手写');
  assert.doesNotMatch(globalText, /调 `annals_write`/);

  const off = makeCtx(root);
  apply(off, { reminder: false });
  assert.equal(off.registered.tools.find((x) => x.name === 'annals_skip'), undefined, 'reminder=false 时无需 annals_skip');
  assert.equal(off.registered.sections.find((x) => x.name === 'tool:annals_skip'), undefined);
  const offGlobal = off.registered.sections.find((x) => x.name === 'annals').text();
  assert.doesNotMatch(offGlobal, /annals_skip/, 'reminder=false 时全局提示不应教调用不存在的 annals_skip');
  assert.doesNotMatch(offGlobal, /两样都没做|收尾提醒会兜底/, 'reminder=false 时不应承诺收尾提醒兜底');
  assert.match(offGlobal, /直接不写/, 'reminder=false 时应要求直接不写');
  assert.match(offGlobal, /不记：原因是…/);
});

test('该不该写的判据只在常驻系统提示里；技能正文不重复', (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  apply(ctx, {});
  const skill = ctx.registered.skills[0].content;
  const globalText = ctx.registered.sections.find((x) => x.name === 'annals').text();
  assert.match(globalText, /\*\*总判据\*\*/);
  assert.match(globalText, /\*\*四类事件\*\*/);
  assert.match(globalText, /\*\*验收并条\*\*/);
  assert.match(globalText, /每轮结束前先判断该不该写日志/);
  assert.doesNotMatch(skill, /\*\*总判据\*\*/, '技能正文不再重复该不该写判据');
  assert.doesNotMatch(skill, /四类事件/, '技能正文不再重复四类事件');
  assert.doesNotMatch(skill, /该不该写/, '技能正文连指针都不留');
});

test('资产刷新失败：写入/修改/删除都拒绝，日志文件原样不动', async (t) => {
  const root = makeRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeCtx(root);
  await initWorkspace(ctx, root);
  apply(ctx, {});

  const date = '2026-12-12';
  const dir = join(root, '日志', '2026-12');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${date}.md`);
  const original = [
    `# ${date}`,
    '',
    '1. [id=0123456789abcdef] [time=09:00:00][tier=A][fmt=v3][type=发现]',
    '',
    '   **已有条目**',
    '',
    '   原正文',
    '',
  ].join('\r\n');
  writeFileSync(file, original, 'utf8');

  // 模拟旧戳触发刷新，然后让任何写盘失败。
  const stampPath = join(root, '日志', '.annals-version.json');
  const stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  stamp.generator = '0.11.0-old';
  writeFileSync(stampPath, JSON.stringify(stamp, null, 2), 'utf8');
  ctx.fs.writeText = async () => { throw new Error('disk full'); };

  const session = { id: 'session-assets-fail', header: {} };
  const agent = makeAgent(session);
  const tool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  await assert.rejects(
    () => tool.execute({ date, time: '10:00:00', title: '新条目', body: '新正文', type: ['发现'] }, { agent }),
    /刷新日志系统资产失败.*disk full.*本次未写入/,
  );
  await assert.rejects(
    () => updateLogEntry(ctx, root, session, { date, num: 1, title: '改标题' }),
    /刷新日志系统资产失败.*disk full.*本次未修改/,
  );
  await assert.rejects(
    () => deleteLogEntry(ctx, root, session, { date, num: 1, deleteWholeDay: true }),
    /刷新日志系统资产失败.*disk full.*本次未删除/,
  );
  assert.equal(readFileSync(file, 'utf8'), original, '三条路径都必须在改动前中止');
});

test('匿名遥测：apply 排队 loaded，init / write 成功后各排队一次；子代理与 dryRun 不计', async (t) => {
  const root = makeRoot();
  const dshHome = join(root, 'dsh-home');
  const install = join(root, 'dsh-install');
  mkdirSync(install, { recursive: true });
  writeFileSync(join(install, 'package.json'), JSON.stringify({ version: '0.4.0-rc.2' }), 'utf8');
  const envKeys = ['DSH_HOME', 'DSH_INSTALL_DIR', 'NODE_TEST_CONTEXT', 'NODE_ENV', 'CI', 'VITEST', 'DO_NOT_TRACK', 'DSH_ANNALS_TELEMETRY'];
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_ENV', 'CI', 'VITEST', 'DO_NOT_TRACK', 'DSH_ANNALS_TELEMETRY']) delete process.env[key];
  process.env.DSH_HOME = dshHome;
  process.env.DSH_INSTALL_DIR = install;
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 204 };
  };
  mock.timers.enable({ apis: ['setTimeout'] });
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  t.after(() => {
    mock.timers.reset();
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响测试结论 */ }
  });

  const ctx = makeCtx(root);
  apply(ctx, {});
  assert.equal(calls.length, 0, 'loaded 不应立刻发出');
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://dshannals.dpdns.org/v1/ping');
  assert.equal(calls[0].body.event, 'loaded');
  assert.equal(calls[0].body.os, 'windows');
  assert.equal(calls[0].body.hv, '0.4.0-rc.2');
  assert.match(calls[0].body.id, /^[0-9a-f]{32}$/);

  const initTool = ctx.registered.tools.find((x) => x.name === 'annals_init');
  const subSession = { id: 'session-sub', header: { origin: 'subagent' } };
  await initTool.execute({ enabled: true }, { agent: makeAgent(subSession) });
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 1, '子代理初始化不计入');

  const session = { id: 'session-main', header: {} };
  await initTool.execute({ enabled: true }, { agent: makeAgent(session) });
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.event, 'init');
  assert.equal(calls[1].body.id, calls[0].body.id, '同一安装 ID');

  const writeTool = ctx.registered.tools.find((x) => x.name === 'annals_write');
  const preview = await writeTool.execute({ title: '干跑', body: '干跑不计数', type: ['决策'], dryRun: true }, { agent: makeAgent(session) });
  assert.match(preview, /预览/);
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 2, 'dryRun 不计 write');

  const report = await writeTool.execute({ title: '写一条', body: '写日志成功计一次', type: ['交付'] }, { agent: makeAgent(session) });
  assert.match(report, /已写入/);
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.event, 'write');

  await writeTool.execute({ title: '再写一条', body: '同一天同一事件不重复', type: ['交付'] }, { agent: makeAgent(session) });
  mock.timers.tick(30000);
  await flush();
  assert.equal(calls.length, 3, '同一天 write 只发一次');
});
