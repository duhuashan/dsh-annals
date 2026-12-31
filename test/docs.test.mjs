// 文档一致性护栏：把「会随代码变的文档事实」变成跑一遍就发现的东西。
//
// 为什么要有它：文档里手写的行数、工具数、字段数、证据条数，本质是代码的
// 一份缓存副本。人改了代码忘了回头改文档，不会报错，只会让读者读到旧值 ——
// 这正是 version.test.mjs 已经在治的那类「沉默地错」，这里把同一个思路扩到
// 三份对外文档（README / ARCHITECTURE / LIMITATIONS）。
//
// 两类策略：
//  1) 派生数字（源码行数、用例数）—— 直接禁写。看一眼 wc -l / pnpm test 就有，
//     写进文档只会过时。见第一个 test。
//  2) 结构计数（工具数、字段数、提醒基础层口径、LIMITATIONS 条数）—— 由 schema/代码
//     决定，值得写死，但必须与代码一致，改了不改就红。见其余 test。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as PROMPTS from '../lib/core/prompts.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const read = (f) => readFileSync(join(ROOT, f), 'utf8');

const A = read('ARCHITECTURE.md');
const L = read('LIMITATIONS.md');
const M = read('README.md');
const DOCS = [
  ['ARCHITECTURE.md', A],
  ['LIMITATIONS.md', L],
  ['README.md', M],
];

test('三份文档里没有手写的源码行数标注（“NNN 行 ·”）', () => {
  for (const [name, txt] of DOCS) {
    const hit = txt.match(/\d+\s*行\s*·/);
    assert.equal(hit, null, `${name} 出现手写行数「${hit}」—— 派生数字会过时，删掉它，改看 wc -l`);
  }
});

test('文档里没有手写的人设/资源字符数（“（NNN 字符）”）', () => {
  for (const [name, txt] of DOCS) {
    const hit = txt.match(/（\s*\d+\s*字符\s*）/);
    assert.equal(hit, null, `${name} 出现手写字符数「${hit}」—— 派生数字会过时，删掉它`);
  }
});

test('工具数与 ctx.tools.register 实际注册数一致', () => {
  const libDir = join(ROOT, 'lib');
  const idx = readdirSync(libDir, { recursive: true })
    .map(String).filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(libDir, f), 'utf8')).join('\n');
  const n = (idx.match(/ctx\.tools\.register\s*\(/g) || []).length;
  assert.equal(n, 6, `lib/ 下各模块实际注册了 ${n} 个工具，文档预期 6 —— 改了工具数要同步文档`);
  const mentioned = DOCS.some(([, t]) => /六(个|种)工具|6\s*(个|种)?\s*工具/.test(t));
  assert.ok(mentioned, '三份文档里找不到「六个工具」的计数表述');
});

test('配置字段数：Config schema 与文档总数一致', () => {
  const idx = read('lib/index.js');
  const start = idx.indexOf('export const Config = z.object({');
  assert.ok(start >= 0, '在 lib/index.js 里找不到 Config 定义');
  const end = idx.indexOf('\n});', start);
  const block = idx.slice(start, end + 4);
  const count = (block.match(/^\s{2}[a-zA-Z][a-zA-Z0-9]*:\s*z\b/gm) || []).length;
  assert.equal(count, 16, `Config 实际有 ${count} 个字段，文档说十六个 —— 改了 schema 要同步`);
  const docTotal = /十六个字段/.test(A + L + M) || /16\s*个字段/.test(A + L + M);
  assert.ok(docTotal, '文档里找不到「十六个字段」的总数表述');
});

test('提醒基础层口径统一：官方变更清单 + present，不再出现旧「三条证据」', () => {
  assert.match(M, /DSH 官方变更清单/, 'README 应说明默认认 DSH 官方变更清单');
  assert.match(M, /present/, 'README 应说明 present 是基础提醒来源');
  assert.ok(!/三条证据/.test(A + L + M), '文档里仍残留旧的「三条证据」口径');
});

test('提醒文案约定：线索 + 基于本轮已有上下文的行动规则', () => {
  const P = read('lib/core/prompts.js');
  const R = read('lib/core/reminder-prompt.js');
  const B = read('lib/events/reminder.js');
  for (const phrase of [
    '不要再调用其他工具查证',
    '该写：如果没有加载过 `annals` 技能，请加载，然后只调用一次 `annals_write` 写日志',
    '不该写：不要写日志，用一句话说明「不记：原因是…」',
    '每个轮次最多一次',
  ]) {
    assert.ok(P.includes(phrase), `prompts.js 缺少约定文案：${phrase}`);
  }
  assert.match(R, /REMINDER_MAX_ITEMS = 12/, '提醒线索每类应有 12 条上限');
  assert.match(R, /buildReminderMessage/, '提醒文案应由 buildReminderMessage 统一组装');
  assert.match(B, /buildReminderMessage\('env'/, '环境提醒应带已有环境路径线索');
  assert.match(B, /buildReminderMessage\('nudge'/, '自查提醒应带本轮工具调用线索');
  assert.match(A, /自查提醒（`nudge`，默认开启）/, 'ARCHITECTURE 应说明自查提醒 nudge');
  assert.match(M, /`nudge` 默认开启/, 'README 应说明 nudge 默认开启');
  assert.match(A, /tool-observer/, 'ARCHITECTURE 应说明工具调用次数线索');
  assert.match(A, /presentedFiles[\s\S]*toolCounts/, 'ARCHITECTURE 状态表应写清提醒线索字段');
  for (const [name, txt] of DOCS) {
    assert.ok(!/请现在处理，不要跳过/.test(txt), `${name} 仍写旧的「请现在处理，不要跳过」`);
  }
  assert.match(M, /不要再调用其他工具查证/, 'README 应写明不要求模型为提醒再调查');
  assert.match(A, /不要再调用其他工具查证/, 'ARCHITECTURE 应写明提醒的行动规则');
});

test('环境文件观察的当前文档：只写环境快照与 envReminder，不残留旧补漏层', () => {
  assert.match(A, /env-surface/, 'ARCHITECTURE 应说明环境文件观察模块');
  assert.match(M, /当前(?: DSH)? 实例的环境文件/, 'README 应说明环境观察的当前实例范围');
  assert.ok(!/looksLikeShellWrite|isEnvMutation|shellSuspect|envWrite/.test(A + M),
    'README/ARCHITECTURE 仍残留旧命令关键词/状态名');
  for (const [name, txt] of [['ARCHITECTURE.md', A], ['LIMITATIONS.md', L], ['README.md', M]]) {
    assert.ok(
      !/supplement|pathStamps|pathStampsChangedPaths|snapshotPathStamps|collectShellPaths|PATH_STAMP_LIMIT|path-observer|高级补漏|补漏候选/.test(txt),
      `${name} 仍残留已删除的补漏层`,
    );
  }
  assert.match(L, /当前实例的白名单，不是全 home 监控/, 'LIMITATIONS 应说明环境观察的范围边界');
});

test('提交范围承诺与实现一致：不再说默认只提交当日文件，且说明独立日志仓全交', () => {
  for (const [name, txt] of DOCS) {
    assert.ok(!/默认(?:会)?(?:只)?提交当日(?:这)?一个文件/.test(txt),
      `${name} 仍说默认只提交当日这一个文件；独立日志仓实际会提交仓内全部待提交改动`);
  }
  assert.match(M, /独立仓时提交仓内全部待提交改动/, 'README 应说明独立日志仓提交仓内全部待提交改动');
  assert.match(A, /提交该仓当前全部待提交改动/, 'ARCHITECTURE 应说明独立日志仓提交范围');
  const P = read('lib/core/prompts.js');
  assert.ok(!/默认提交当日文件|只提交这一个日志文件/.test(P), '工具描述仍写旧的提交范围');
});

test('文档与实现一致：资产刷新有备份、兼容范围与依赖安装说明不漂移', () => {
  assert.match(M, /annals-asset-backups/, 'README 应说明被改过的系统资产备份位置');
  assert.match(A, /annals-asset-backups/, 'ARCHITECTURE 应说明系统资产备份位置');
  assert.ok(!/不会自动更新/.test(A + M), '文档仍说系统资产不会自动更新');
  assert.ok(!/没有 commit lock 文件/.test(M), 'README 仍说没有 lockfile（仓库有 pnpm-lock.yaml）');
  assert.ok(!/六套测试|显式列出六个文件/.test(A), 'ARCHITECTURE 仍写旧的六套测试/六个文件');
  assert.match(M, /engines\.dsh/, 'README 应说明 package.json 的 engines.dsh 兼容范围');
  const wantedRange = '>=0.3.0-alpha.1 <=0.4.0-rc.2 || 0.4.1-alpha.1';
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines?.dsh, wantedRange, 'engines.dsh 应只覆盖已验证的 0.3 到 0.4.0-rc.2 与 0.4.1-alpha.1');
  assert.ok(M.includes('`' + wantedRange + '`'), 'README 的兼容范围应与 package.json 一致');
});

test('忽略清单只写现行语义：没有已删除的 dismiss，也不承诺永久不提醒', () => {
  const P = read('lib/core/prompts.js');
  const I = read('lib/tools/ignore.js');
  const U = read('lib/core/impl.js');
  for (const [name, txt] of [...DOCS, ['prompts.js', P]]) {
    assert.ok(
      !/dismiss|DISMISS_DAYS|暂缓提示/.test(txt),
      `${name} 仍残留已删除的 dismiss / 暂缓提示`,
    );
    assert.ok(
      !/整棵子树不再|不会再触发日志提醒|以后不再为它催日志|7\s*天内不再(?:为这些目录)?提示|以后这些目录的改动不会再/.test(txt),
      `${name} 仍把忽略目录写成永久免提醒`,
    );
  }
  assert.ok(
    !/DISMISS_DAYS|暂缓提示|enum:\s*\[[^\]]*'dismiss'/.test(I),
    'ignore.js 仍残留 dismiss 动作/暂缓提示',
  );
  assert.match(P, /不是沙箱/, '工具描述应说明忽略不是沙箱');
  assert.match(M, /只作用于官方文件变化清单/, 'README 应说明忽略只作用于官方文件变化清单');
  assert.match(A, /四个 action/, 'ARCHITECTURE 应写 annals_ignore 的四个 action');
  assert.ok(
    !/snapshotWorkspaceStamp|OWN_STATE_FILES|updateUnattributedDirs|classifyUnattributed|workspaceChangedPaths/.test(A + L),
    'README/ARCHITECTURE/LIMITATIONS 仍引用已删除的自建快照或自动发现代码',
  );
  assert.ok(
    !/export (?:async )?function (?:snapshotWorkspaceStamp|workspaceChangedPaths|classifyUnattributed|updateUnattributedDirs|isDismissed)\b/.test(U),
    'impl.js 仍导出已删除的旧快照或自动发现函数',
  );
});

test('会话级暂停开关：文档写清按 session 持久化与界面入口，旧固定词组判断已删除', () => {
  for (const [name, txt] of DOCS) {
    assert.ok(!/SKIP_RE/.test(txt), `${name} 仍残留已删除的 SKIP_RE`);
  }
  assert.match(M, /会话标题栏/, 'README 应说明开关放在会话标题栏');
  assert.match(M, /日志\\annals\.json/, 'README 应说明暂停状态在日志目录的合并配置里');
  assert.match(M, /muted/, 'README 应说明会话暂停表字段');
  assert.match(A, /\/annals\/api\/mute/, 'ARCHITECTURE 应说明会话开关 HTTP 路由');
  assert.match(A, /conversation\.session\.header\.utilities/, 'ARCHITECTURE 应说明按钮注册的 slot');
  assert.match(A, /日志\\annals\.json/, 'ARCHITECTURE 应说明暂停状态在日志目录的合并配置里');
  assert.match(A, /muted/, 'ARCHITECTURE 应说明会话暂停表字段');
  const D = read('lib/core/detection.js');
  assert.ok(!/SKIP_RE/.test(D), 'detection.js 仍残留 SKIP_RE');
  assert.match(read('lib/events/reminder.js'), /isSessionMuted/, '提醒入口应检查 session 开关');
  assert.match(read('lib/tools/write.js'), /isSessionMuted/, 'annals_write 入口应检查 session 开关');
});

test('日志目录收纳状态：常量、合并配置与迁移路径在三份文档里一致', () => {
  const P = read('lib/core/paths.js');
  assert.match(P, /export const INDEX_FILE = `\$\{LOG_DIR\}\/_日志索引\.md`/);
  assert.match(P, /export const STATE_FILE = `\$\{LOG_DIR\}\/log-system\.json`/);
  assert.match(P, /export const WORKSPACE_CONFIG_FILE = `\$\{LOG_DIR\}\/annals\.json`/);
  assert.match(P, /export const WORKSPACE_CONFIG_VERSION = 2/);
  for (const [name, txt] of [['README.md', M], ['ARCHITECTURE.md', A], ['LIMITATIONS.md', L]]) {
    assert.match(txt, /日志\\_日志索引\.md/, `${name} 应写索引的新位置`);
    assert.match(txt, /日志\\annals\.json/, `${name} 应写合并配置的新位置`);
    assert.match(txt, /日志\\log-system\.json/, `${name} 应写状态文件的新位置`);
    assert.match(txt, /ensureWorkspaceLayout|旧布局|\.dsh\\annals\.json/, `${name} 应说明旧布局迁移`);
  }
  assert.match(read('lib/core/workspace-config.js'), /LOG_GITIGNORE_LINES[\s\S]*annals-asset-backups\//);
});

test('交叉引用锚点在目标文档都存在（防悬空链接）', () => {
  const slug = (h) => h.toLowerCase().replace(/`/g, '').replace(/[^\w\u4e00-\u9fa5]+/g, '');
  const headings = {};
  for (const [f, t] of DOCS) {
    headings[f] = (t.match(/^#{1,6}\s+.+$/gm) || []).map((h) => slug(h.replace(/^#+\s+/, '')));
  }
  for (const [f, t] of DOCS) {
    for (const m of t.matchAll(/\]\(([\w.-]+\.md)#([^)]+)\)/g)) {
      const target = m[1];
      const anchor = decodeURIComponent(m[2]);
      assert.ok(headings[target], `${f} 链接到未知文档 ${target}`);
      assert.ok(
        headings[target].includes(slug(anchor)),
        `${f} 的链接 ${target}#${anchor} —— 目标文档里没有对应标题（悬空锚点）`,
      );
    }
  }
});

test('LIMITATIONS 编号条目数与 README 的“N 条内部实现”一致', () => {
  const n = (L.match(/^###\s+\d+\./gm) || []).length;
  const m = (A + M).match(/(\d+)\s*条内部实现/);
  if (m) assert.equal(Number(m[1]), n, `README/ARCH 写 ${m[1]} 条内部实现，LIMITATIONS 实际 ${n} 条`);
});

test('文档不写指向本仓库源码的行号（行号必腐，改成符号名）', () => {
  for (const [name, txt] of DOCS) {
    const hit = txt.match(/(?:lib|scripts)\/[A-Za-z0-9_/.-]+\.(?:js|mjs):\d+/);
    assert.equal(hit, null, `${name} 出现源码行号引用「${hit}」—— 行号会随重构失效，改成「模块 + 符号名」`);
  }
});

test('文档引用的本仓库模块文件都真实存在', () => {
  for (const [name, txt] of DOCS) {
    for (const m of txt.matchAll(/(?:lib|scripts)\/[A-Za-z0-9_/.-]+\.(?:js|mjs)/g)) {
      assert.ok(existsSync(join(ROOT, m[0])), `${name} 引用了不存在的模块文件 ${m[0]}`);
    }
  }
});

test('工具描述只写做什么/返回什么/硬限制：不写使用策略，长度有上限', () => {
  const limits = {
    QUERY_TOOL_DESCRIPTION: 250,
    READ_TOOL_DESCRIPTION: 250,
    WRITE_TOOL_DESCRIPTION: 250,
    IGNORE_TOOL_DESCRIPTION: 250,
    INIT_TOOL_DESCRIPTION: 300,
    SKIP_TOOL_DESCRIPTION: 120,
  };
  for (const [name, max] of Object.entries(limits)) {
    assert.ok(PROMPTS[name], `缺少 ${name}`);
    assert.ok(
      PROMPTS[name].length <= max,
      `${name} 过长（${PROMPTS[name].length} > ${max}）—— 使用策略应放系统提示段`,
    );
  }
  const P = read('lib/core/prompts.js');
  for (const phrase of ['**什么时候该用**', '**比 grep 强在哪**', '**不该用它做什么**', '**参数**：']) {
    assert.ok(!P.includes(phrase), `工具描述里仍残留旧文章体小节：${phrase}`);
  }
});

test('措辞与名单口径：query 空结果描述、envReminder 总开关文档、nudge 复用 WRITE_TOOLS', () => {
  assert.doesNotMatch(PROMPTS.QUERY_TOOL_DESCRIPTION, /相关度不足时返回空/);
  assert.match(PROMPTS.QUERY_TOOL_DESCRIPTION, /全库没有任何查询词命中时才返回空/);
  assert.doesNotMatch(M, /不需要其他开关/, 'README 不应把 envReminder 写成不受 reminder 总开关影响');
  assert.match(M, /需总开关 `reminder` 开着/);
  assert.match(read('lib/events/reminder.js'), /\.\.\.WRITE_TOOLS/);
  assert.match(L, /str_replace_editor/);
  assert.match(M, /str_replace_editor/);
});

test('annals_skip 接线：工具描述、系统提示段、提醒抑制与文档都在', () => {
  const P = read('lib/core/prompts.js');
  assert.match(P, /SKIP_TOOL_DESCRIPTION/);
  assert.match(P, /annals_skip/);
  const R = read('lib/events/reminder.js');
  assert.match(R, /state\.skipped/);
  assert.match(R, /annals_skip/);
  for (const [name, txt] of DOCS) {
    assert.match(txt, /annals_skip/, `${name} 应说明 annals_skip`);
  }
  assert.match(M, /\| `annals_skip` \|/);
  assert.match(A, /### `annals_skip`/);
  assert.match(L, /### 17\. `annals_skip`/);
});

test('文案分层：该不该写在常驻系统提示，技能只讲写法与判据', () => {
  const section = PROMPTS.buildSectionText();
  for (const phrase of ['总判据', '四类事件', '每轮结束前先判断该不该写日志', 'annals_write', 'annals_skip', '`type` 必填']) {
    assert.ok(section.includes(phrase), `常驻系统提示缺：${phrase}`);
  }
  const S = read('assets/annals.md');
  for (const phrase of ['总判据', '四类事件', '该不该写']) {
    assert.ok(!S.includes(phrase), `技能正文不应再重复：${phrase}`);
  }
  for (const phrase of ['引用与取代', 'supersedes', '临时代号', '`type`（必填']) {
    assert.ok(S.includes(phrase), `技能正文缺：${phrase}`);
  }
  assert.ok(S.length <= 4000, `技能正文过长（${S.length} > 4000）`);
  assert.ok(S.split('\n').length <= 100, `技能行数过多（${S.split('\n').length} > 100）`);
});

test('过期口径禁用：commit 开关、旧章节号、旧类型码、旧档位与旧检索说法不再出现', () => {
  const P = read('lib/core/prompts.js');
  const S = read('assets/annals.md');
  for (const [name, txt] of [['prompts.js', P], ['assets/annals.md', S], ...DOCS]) {
    assert.ok(!/commit:false|commit: false/.test(txt), `${name} 仍残留 annals_write 的 commit 开关口径`);
    assert.ok(!/技能 §2|§2\.[1-8]/.test(txt), `${name} 仍引用已删除的旧技能章节号`);
    assert.ok(!/E01[–-]E42/.test(txt), `${name} 仍写旧的 E01–E42 范围`);
    assert.ok(!/没说就是 B|没说按 B/.test(txt), `${name} 仍写旧档位口径`);
    assert.ok(!/16 位 hex/.test(txt), `${name} 仍写 16 位 hex 的 id 形态`);
  }
  // 「先扫标题 / 下钻正文」在 ARCHITECTURE 里是「为什么去掉两阶段」的历史说明，允许保留；
  // 模型可见的提示词与技能里不能再说成现行行为。
  for (const [name, txt] of [['prompts.js', P], ['assets/annals.md', S]]) {
    assert.ok(!/先扫标题|下钻正文/.test(txt), `${name} 仍写旧两阶段检索`);
  }
});

test('提醒尾部与技能都要求 type 必填；技能描述只做路由', () => {
  assert.match(PROMPTS.REMINDER_TAIL_TEXT, /`type` 必填/);
  assert.match(read('assets/annals.md'), /`type`（必填/);
  const P = read('lib/core/paths.js');
  assert.ok(!/不含封卷|不含待办/.test(P), 'SKILL_DESCRIPTION 不应再写已取消机制');
  assert.match(P, /annals_query/);
});

// CHANGELOG 的历史版本段必然提到当年还在的东西（`annals_links`、`links.js` …），
// 那些不能改；但「未发布」段是对下一个版本的承诺，写成已删工具就是假承诺。
// 只看这一段：凡提到 `annals_*` 工具名，必须当前真的注册了，或该行本身在讲删除。
test('CHANGELOG 未发布段不把已删工具/模块写成现有能力', () => {
  const C = read('CHANGELOG.md');
  const start = C.indexOf('## [未发布]');
  assert.ok(start >= 0, 'CHANGELOG 缺少「未发布」段');
  const next = C.indexOf('\n## [', start + 1);
  const section = next < 0 ? C.slice(start) : C.slice(start, next);

  const libDir = join(ROOT, 'lib');
  const code = readdirSync(libDir, { recursive: true })
    .map(String).filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(join(libDir, f), 'utf8')).join('\n');
  const registered = new Set(
    [...code.matchAll(/ctx\.tools\.register\s*\(\s*\{\s*name:\s*'([a-z_]+)'/g)].map((m) => m[1]),
  );
  assert.ok(registered.size > 0, '没能从 lib/ 里解析出任何已注册工具名');

  for (const line of section.split('\n')) {
    const deleting = /删掉|删除|移除|不再/.test(line);
    if (!deleting) {
      for (const m of line.matchAll(/\bannals_[a-z_]+\b/g)) {
        assert.ok(registered.has(m[0]), `CHANGELOG 未发布段把 ${m[0]} 写成现有工具，但 lib/ 没有注册它`);
      }
    }
    for (const m of line.matchAll(/(?:lib|scripts)\/[A-Za-z0-9_/.-]+\.(?:js|mjs)/g)) {
      assert.ok(existsSync(join(ROOT, m[0])), `CHANGELOG 未发布段引用了不存在的模块 ${m[0]}`);
    }
  }
});
