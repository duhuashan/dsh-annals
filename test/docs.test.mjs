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
//  2) 结构计数（工具数、字段数、证据条数、LIMITATIONS 条数）—— 由 schema/代码
//     决定，值得写死，但必须与代码一致，改了不改就红。见其余 test。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  assert.equal(n, 5, `lib/ 下各模块实际注册了 ${n} 个工具，文档预期 5 —— 改了工具数要同步文档`);
  const mentioned = DOCS.some(([, t]) => /五(个|种)工具|5\s*(个|种)?\s*工具/.test(t));
  assert.ok(mentioned, '三份文档里找不到「五个工具」的计数表述');
});

test('配置字段数：Config schema 与文档总数一致', () => {
  const idx = read('lib/index.js');
  const start = idx.indexOf('export const Config = z.object({');
  assert.ok(start >= 0, '在 lib/index.js 里找不到 Config 定义');
  const end = idx.indexOf('\n});', start);
  const block = idx.slice(start, end + 4);
  const count = (block.match(/^\s{2}[a-zA-Z][a-zA-Z0-9]*:\s*z\b/gm) || []).length;
  assert.equal(count, 15, `Config 实际有 ${count} 个字段，文档说十五个 —— 改了 schema 要同步`);
  const docTotal = /十五个字段/.test(A + L + M) || /15\s*个字段/.test(A + L + M);
  assert.ok(docTotal, '文档里找不到「十五个字段」的总数表述');
});

test('「N 条证据」全文只有一个口径', () => {
  const nums = new Set();
  for (const [, t] of DOCS) {
    // 排除「另两条证据仍在」这类合法表述：它指的是三条里剩下的两条，不是把系统口径说成两条
    for (const m of t.matchAll(/(?<!另)([一二三四五六两])\s*条[^\n]{0,6}证据/g)) nums.add(m[1]);
  }
  assert.ok(nums.size <= 1, `证据条数口径分裂：${[...nums].join(' / ')}（应统一为「三条」）`);
  assert.ok(nums.has('三'), '文档里找不到「三条证据」的说法');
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
