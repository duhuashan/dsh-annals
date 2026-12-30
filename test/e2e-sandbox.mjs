// dsh-annals 端到端沙箱模拟测试 —— 用真实磁盘复现「新工作区初始化」。
//
// 背景：dsh-fs-sandbox 后端对 writeText 的默认策略是 workspace-write +
// 进程 cwd；插件直调 ctx.fs 时若省略沙箱策略，在别的工作区写入会被拒。
// 本脚本用真实 node:fs 加一层沙箱模拟（拒绝 workspaceRoot 之外的写入），
// 验证：
//   1. 旧行为（不传策略）会被拒 —— 证明 bug 真实存在；
//   2. 修复后的 initWorkspace 会传会话策略，能成功写入；
//   3. 写入后直接跑 build-index.mjs 能 exit 0 并生成 _日志索引.md。
//   4. 初始化不在工作区创建 _文档架构.md 等其他文件。
//
// 运行：node test/e2e-sandbox.mjs
// 目标目录默认 %TEMP%\annals-e2e-<pid>，可用第一个参数指定。

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';

import { initWorkspace, writeLogEntry, localDate } from '../lib/index.js';
import { parseLog } from '../assets/log-parse.mjs';
import { updateLogEntry, deleteLogEntry } from '../lib/core/authoring.js';

const root = process.argv[2] ?? join(tmpdir(), `annals-e2e-${process.pid}`);
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });

/** 模拟 fs-sandbox 的默认策略：workspace-write + 进程 cwd。 */
const DEFAULT_POLICY = { mode: 'workspace-write', workspaceRoot: process.cwd() };

/** 模拟会话的 standing policy：workspace-write + 会话 cwd。 */
const SESSION_POLICY = { mode: 'workspace-write', workspaceRoot: root, sessionId: 'e2e-session' };

/** @param {string} child @param {string} parent */
function isUnder(child, parent) {
  const c = resolvePath(child).toLowerCase();
  const p = resolvePath(parent).toLowerCase();
  return c === p || c.startsWith(p.endsWith('\\') ? p : p + '\\');
}

/** 真实写文件的 fs 服务，带沙箱检查。 */
function makeFs(sink) {
  return {
    async resolve(p, opts = {}) {
      return { path: resolvePath(opts.cwd ?? root, p) };
    },
    processPath(target) {
      return target.path;
    },
    async stat(target) {
      if (!existsSync(target.path)) return undefined;
      return { kind: 'file' };
    },
    async readText(target) {
      return readFileSync(target.path, 'utf8');
    },
    async writeText(target, content, _expected, _signal, policy) {
      const effective = policy ?? DEFAULT_POLICY;
      sink.push({ path: target.path, hasPolicy: policy !== undefined });
      const allowed = effective.mode === 'danger-full-access' || isUnder(target.path, effective.workspaceRoot);
      if (!allowed) {
        throw new Error(`file access denied under ${effective.mode} mode: ${target.path}`);
      }
      mkdirSync(dirname(target.path), { recursive: true });
      writeFileSync(target.path, content, 'utf8');
      return { operation: 'create' };
    },
    async deleteFile(target) {
      if (existsSync(target.path)) unlinkSync(target.path);
    },
  };
}

/** 真实执行 git init 的 shell 服务。 */
const shell = {
  calls: [],
  resolve({ command, workdir, sandboxPolicy, stdin }) {
    const spec = { command, workdir, sandboxPolicy };
    if (stdin !== undefined) spec.stdin = stdin;
    this.calls.push(spec);
    return spec;
  },
  async execute(spec) {
    try {
      const options = {
        cwd: spec.workdir,
        shell: true,
        encoding: 'utf8',
        stdio: spec.stdin !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      };
      if (spec.stdin !== undefined) options.input = spec.stdin;
      const stdout = execFileSync(spec.command, {
        ...options,
      });
      return {
        result: async () => ({ exitCode: 0, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }),
      };
    } catch (error) {
      return {
        result: async () => ({
          exitCode: error.status ?? 1,
          stdout: { text: '', truncated: false },
          stderr: { text: String(error.stderr ?? error.message), truncated: false },
        }),
      };
    }
  },
};

/** @param {object} extra */
function makeCtx(extra = {}) {
  const writes = [];
  return {
    writes,
    fs: makeFs(writes),
    shell,
    get(name) {
      if (name === 'sandboxPolicy') {
        return { resolve: () => SESSION_POLICY };
      }
      return undefined;
    },
    logger: { info() {}, warn() {} },
    ...extra,
  };
}

const checks = [];
/** @param {string} label @param {boolean} ok @param {string} [detail] */
function check(label, ok, detail = '') {
  checks.push({ label, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
}

// ---------------------------------------------------------------------------
// 1. 旧行为：不传策略的裸写入会被沙箱拒绝
// ---------------------------------------------------------------------------
{
  const ctx = makeCtx();
  let denied = false;
  try {
    const target = await ctx.fs.resolve('probe.txt', { cwd: root });
    await ctx.fs.writeText(target, 'x');
  } catch (error) {
    denied = /denied/.test(String(error));
  }
  check('旧行为（不传 policy）在外部工作区被拒', denied);
}

// ---------------------------------------------------------------------------
// 2. 修复后的 initWorkspace：全部写入带上会话策略
// ---------------------------------------------------------------------------
const ctx = makeCtx();
const { created, kept } = await initWorkspace(ctx, root, { id: 'e2e-session' });
const today = localDate();

check('所有写入都带了 sandboxPolicy', ctx.writes.length > 0 && ctx.writes.every((w) => w.hasPolicy), `writes=${ctx.writes.length}`);
check('git init 带了 sandboxPolicy', shell.calls.length > 0 && shell.calls.every((c) => c.sandboxPolicy !== undefined && c.sandboxPolicy.workspaceRoot === root), `calls=${shell.calls.length}`);
check('日志目录已建', existsSync(join(root, '日志')), '');
check('.gitattributes 已建', existsSync(join(root, '日志', '.gitattributes')), '');
check('build-index.mjs 已建', existsSync(join(root, '日志', '_生成器', 'build-index.mjs')), '');
check('当天日志骨架已建', existsSync(join(root, '日志', today.slice(0, 7), `${today}.md`)));
check('不创建 _文档架构.md', !existsSync(join(root, '_文档架构.md')));
check('状态文件 state=enabled', (() => {
  const state = JSON.parse(readFileSync(join(root, '日志', 'log-system.json'), 'utf8'));
  return state.state === 'enabled' && state.version === 1;
})());
check('日志 .git 已初始化', existsSync(join(root, '日志', '.git')));
check('created 清单不含 _文档架构.md', !created.includes('_文档架构.md'));

// ---------------------------------------------------------------------------
// 3. 写入后直接跑生成器（先写一条日志，验证索引真的收录）
// ---------------------------------------------------------------------------
{
  // 夹具必须按当前格式写：0.2.0 起正文段独立成行，条目行还得带 [time=] 与 [tier=]。
  // 用旧写法（标题行程 ` —— ` 带正文）会让生成器判 FAIL，测的就不是初始化而是过期夹具。
  writeFileSync(
    join(root, '日志', today.slice(0, 7), `${today}.md`),
    `# ${today}\n\n1. [time=00:00:00][tier=A] **测试条目**\n\n   正文：端到端验证。\n`,
    'utf8',
  );
  let exitCode = -1;
  let output = '';
  try {
    output = execFileSync(process.execPath, [join(root, '日志', '_生成器', 'build-index.mjs')], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exitCode = 0;
  } catch (error) {
    exitCode = error.status ?? 1;
    output = String(error.stdout ?? '') + String(error.stderr ?? error.message);
  }
  check('build-index.mjs exit 0', exitCode === 0, output.trim().split('\n').slice(-1)[0]);
  check('日志/_日志索引.md 已生成', existsSync(join(root, '日志', '_日志索引.md')));
  const index = existsSync(join(root, '日志', '_日志索引.md')) ? readFileSync(join(root, '日志', '_日志索引.md'), 'utf8') : '';
  check('_日志索引.md 含日期标题', index.includes(today.slice(5)));
}

// ---------------------------------------------------------------------------
// 3b. annals_write：真实追加一条，并真跑 build-index（不是 mock）
// ---------------------------------------------------------------------------
{
  const logPath = join(root, '日志', today.slice(0, 7), `${today}.md`);
  const report = await writeLogEntry(ctx, root, { id: 'e2e-session' }, {
    title: '写入工具条目',
    body: '端到端写入验证。',
    items: ['其一', '其二'],
    time: '01:02:03',
  });
  const text = readFileSync(logPath, 'utf8');
  check('annals_write 报告成功', /已写入/.test(report), report.split('\n')[0]);
  check(
    'annals_write 追加为第 2 条且档位自动算对',
    /2\. \[id=[0-9a-f]{16}\] \[time=01:02:03\]\[tier=A\]\[fmt=v3\]\[session=e2e-session\]\r?\n\r?\n\s+\*\*写入工具条目\*\*/.test(text),
    '',
  );
  check('annals_write 正文段缩进正确', text.includes('   端到端写入验证。'));
  const index2 = existsSync(join(root, '日志', '_日志索引.md')) ? readFileSync(join(root, '日志', '_日志索引.md'), 'utf8') : '';
  check('annals_write 后索引含新标题', index2.includes('写入工具条目'));
}

// ---------------------------------------------------------------------------
// 4. 幂等：再跑一次不覆盖
// ---------------------------------------------------------------------------
{
  const logPath = join(root, '日志', today.slice(0, 7), `${today}.md`);
  await updateLogEntry(ctx, root, { id: 'e2e-session' }, {
    date: today,
    num: 2,
    title: '写入工具条目（界面改过）',
    body: '修改后的第一行\n修改后的第二行',
    items: ['改过的子项'],
    project: '测试项目',
  });
  const text = readFileSync(logPath, 'utf8');
  const parsed = parseLog(text).entries;
  check('updateLogEntry：标题/正文/子项/项目键一起改，v3 校验通过', parsed.length === 2 && parsed[1].title === '写入工具条目（界面改过）' && parsed[1].project === '测试项目' && parsed[1].items.length === 1 && parsed[1].body.length === 2, JSON.stringify(parsed.map((x) => x.title)));
  check('updateLogEntry：保留 session 与 v3 格式', text.includes('[session=e2e-session]') && text.includes('[fmt=v3]'));

  await writeLogEntry(ctx, root, { id: 'e2e-session' }, { title: '第三条待补号', body: '待补号正文', time: '02:00:00' });
  await deleteLogEntry(ctx, root, { id: 'e2e-session' }, { date: today, num: 2 });
  const afterDelete = parseLog(readFileSync(logPath, 'utf8')).entries;
  check('deleteLogEntry：删掉第 2 条后后续条目不补号（保留 1、3），并写入水位', afterDelete.length === 2 && afterDelete[0].num === 1 && afterDelete[1].num === 3 && afterDelete[1].title === '第三条待补号' && JSON.parse(readFileSync(join(root, '日志', '.annals-seq.json'), 'utf8')).days[today].next === 4);

  const report = await writeLogEntry(ctx, root, { id: 'e2e-session' }, {
    date: '2026-11-01',
    time: '12:00:00',
    title: '新建历史日期的一条',
    body: '历史新建第一行\n历史新建第二行',
    allowCreateHistorical: true,
    allowMultilineBody: true,
  });
  const createdPath = join(root, '日志', '2026-11', '2026-11-01.md');
  const createdEntries = parseLog(readFileSync(createdPath, 'utf8')).entries;
  check('writeLogEntry：allowCreateHistorical + allowMultilineBody 能新建历史文件', /已写入/.test(report) && createdEntries.length === 1 && createdEntries[0].body.length === 2);

  let onlyErr = null;
  try {
    await deleteLogEntry(ctx, root, { id: 'e2e-session' }, { date: '2026-11-01', num: 1 });
  } catch (error) {
    onlyErr = error;
  }
  check('deleteLogEntry：当天唯一一条未确认时拒绝，文件仍在', /唯一一条|二次确认/.test(String(onlyErr?.message)) && existsSync(createdPath));
  const deleteReport = await deleteLogEntry(ctx, root, { id: 'e2e-session' }, { date: '2026-11-01', num: 1, deleteWholeDay: true });
  check('deleteLogEntry：二次确认删除唯一一条 → 移除整份当天日志文件', !existsSync(createdPath) && /已删除 2026-11-01 当天唯一一条/.test(deleteReport.report));
  const indexAfterDelete = readFileSync(join(root, '日志', '_日志索引.md'), 'utf8');
  check('deleteLogEntry：整天删除后索引不再含该条', !indexAfterDelete.includes('新建历史日期的一条'));
}

// ---------------------------------------------------------------------------
// 5. 幂等：再跑一次不覆盖
// ---------------------------------------------------------------------------
{
  const ctx2 = makeCtx();
  const second = await initWorkspace(ctx2, root, { id: 'e2e-session' });
  check('二次初始化不覆盖已存在文件', second.kept.includes('日志/_生成器/build-index.mjs'));
  check('二次初始化不重复 git init', second.created.every((p) => p !== '日志/.git'));
}

const failed = checks.filter((c) => !c.ok);
console.log(`\n${failed.length === 0 ? '✓ 全部通过' : `✗ ${failed.length} 项失败`}（${checks.length} 项检查）`);
console.log(`目标目录：${root}`);
process.exitCode = failed.length === 0 ? 0 : 1;
