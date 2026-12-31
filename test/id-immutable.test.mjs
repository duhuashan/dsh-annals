// ID 一次分配永不改、条号删除不补、头部悬空关系清理、正文失效标记、迁移冻结合法 id。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { allocateId } from '../lib/core/ids.js';
import { parseLog } from '../assets/log-parse.mjs';
import { deleteDayText, updateDayText } from '../lib/core/authoring.js';
import { planMigration, applyMigration } from '../scripts/migrate-layout.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, '..', 'assets');
const DATE = '2026-12-12';

function setupGenerator() {
  const root = mkdtempSync(join(tmpdir(), 'annals-id-'));
  const gen = join(root, '日志', '_生成器');
  mkdirSync(gen, { recursive: true });
  copyFileSync(join(ASSETS, 'build-index.mjs'), join(gen, 'build-index.mjs'));
  copyFileSync(join(ASSETS, 'log-parse.mjs'), join(gen, 'log-parse.mjs'));
  return { root, gen };
}

function run(gen, args = []) {
  return spawnSync(process.execPath, [join(gen, 'build-index.mjs'), ...args], { encoding: 'utf8', stdio: 'pipe' });
}

function entry(num, id, title, extra = '', body = '正文。') {
  const pad = ' '.repeat(String(num).length + 2);
  return `${num}. [id=${id}] [time=10:00:0${num}][tier=A][fmt=v3]${extra}\n\n${pad}**${title}**\n\n${pad}${body}`;
}

test('allocateId：CSPRNG 64 位 → 16 位小写 hex，避开库内已有 id', () => {
  const bytes = [Buffer.alloc(8, 0), Buffer.from('0000000000000001', 'hex')];
  let i = 0;
  const id = allocateId(new Set(['0000000000000000']), () => bytes[i++]);
  assert.equal(id, '0000000000000001');
  assert.equal(i, 2);
  assert.match(allocateId(), /^[0-9a-f]{16}$/);
});

test('build-index：冻结已有 id、头部路径引用转已存 id、清理头部悬空关系、正文一字不改、水位抬高', () => {
  const { root, gen } = setupGenerator();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const bodyB = '详见 `日志\\2026-12\\2026-12-12.md` 第 1 条。';
    const body = [
      `# ${DATE}`,
      '',
      entry(1, 'aaaaaaaa', '原甲'),
      '',
      entry(2, 'bbbbbbbb', '乙', '[ref=aaaaaaaa][ref=日志\\2026-12\\2026-12-12.md 第 1 条][ref=deadbeef]', bodyB),
      '',
    ].join('\n').replace(/\n/g, '\r\n');
    writeFileSync(file, body, 'utf8');

    const r = run(gen);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /1\. \[id=aaaaaaaa\]/, '已有 8 位 id 不重算');
    assert.match(text, /2\. \[id=bbbbbbbb\]/, '已有 id 不重算');
    assert.doesNotMatch(text, /deadbeef/, '悬空头部 ref 应被清理');
    assert.equal((text.match(/\[ref=aaaaaaaa\]/g) || []).length, 2, 'id 引用保留，路径引用转成已存 id');
    assert.ok(text.includes(bodyB), '正文引用原样保留');
    assert.match(r.stdout, /清理头部悬空引用/);
    assert.doesNotMatch(r.stdout, /WARN .*悬空|W13/);

    const seq = JSON.parse(readFileSync(join(root, '日志', '.annals-seq.json'), 'utf8'));
    assert.equal(seq.days[DATE].next, 3);

    const before = text;
    const r2 = run(gen);
    assert.equal(r2.status, 0, `${r2.stdout}${r2.stderr}`);
    assert.equal(readFileSync(file, 'utf8'), before, '第二次运行幂等');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build-index：重复 id 报 W14，不擅自改任何一条', () => {
  const { root, gen } = setupGenerator();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const body = [`# ${DATE}`, '', entry(1, 'aaaaaaaa', '甲'), '', entry(2, 'aaaaaaaa', '乙'), ''].join('\n');
    writeFileSync(file, body, 'utf8');
    const r = run(gen);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /W14|在本库重复/);
    const text = readFileSync(file, 'utf8');
    assert.equal((text.match(/\[id=aaaaaaaa\]/g) || []).length, 2, '重复的两条 id 都原样保留');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build-index：外部同形路径引用不转本库 id，也不按悬空清理', () => {
  const { root, gen } = setupGenerator();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const extExisting = 'D:\\other\\日志\\2026-12\\2026-12-12.md 第 1 条';
    const extDangling = 'D:\\other\\日志\\2026-12\\2026-12-13.md 第 9 条';
    const body = [
      `# ${DATE}`,
      '',
      entry(1, 'aaaaaaaa', '本库甲'),
      '',
      entry(2, 'bbbbbbbb', '乙', `[ref=${extExisting}][ref=${extDangling}]`),
      '',
    ].join('\n');
    writeFileSync(file, body, 'utf8');

    const r = run(gen);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const text = readFileSync(file, 'utf8');
    const line2 = text.split(/\r?\n/).find((l) => l.startsWith('2. ')) ?? '';
    assert.ok(line2.includes(`[ref=${extExisting}]`), '外部同 date#num 路径不能转成本库 id：' + line2);
    assert.ok(line2.includes(`[ref=${extDangling}]`), '外部悬空路径不能当本库悬空引用删除：' + line2);
    assert.ok(!line2.includes('[ref=aaaaaaaa]'), '外部路径不应被解析成本库第 1 条 id');
    assert.doesNotMatch(r.stdout, /W13|清理头部悬空引用/, '没有本库悬空头部引用时不应清理/告警');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('build-index：全库有 FAIL 时不做头部悬空清理', () => {
  const { root, gen } = setupGenerator();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const body = [
      `# ${DATE}`,
      '',
      entry(1, 'aaaaaaaa', '甲', '[ref=deadbeef]'),
      '',
      '2. [time=10:00:02][tier=A] **没有正文的旧格式条目**',
      '',
    ].join('\n');
    writeFileSync(file, body, 'utf8');
    const r = run(gen);
    assert.notEqual(r.status, 0, '有 FAIL 应非零退出');
    assert.match(readFileSync(file, 'utf8'), /\[ref=deadbeef\]/, '解析未全通过时不自动清理头部引用');
    assert.equal(existsSync(join(root, '日志', '.annals-seq.json')), false, '有 FAIL 时不写水位');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('删除/编辑纯函数：不重编号、不动 id、不补空洞；生成器接受 1、3 跳号并记水位', () => {
  const { root, gen } = setupGenerator();
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${DATE}.md`);
    const body = [
      `# ${DATE}`,
      '',
      entry(1, 'aaaaaaaa', '甲'),
      '',
      entry(3, 'cccccccc', '丙'),
      '',
    ].join('\n').replace(/\n/g, '\r\n');
    writeFileSync(file, body, 'utf8');
    const r = run(gen);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.doesNotMatch(r.stdout, /跳过|W10/);
    assert.equal(JSON.parse(readFileSync(join(root, '日志', '.annals-seq.json'), 'utf8')).days[DATE].next, 4);

    const updated = updateDayText(body, 3, { title: '丙改名' });
    const p1 = parseLog(updated).entries;
    assert.equal(p1[1].id, 'cccccccc', '改标题不改 id');
    assert.equal(p1[1].num, 3);

    const deleted = deleteDayText(body, 1);
    const p2 = parseLog(deleted).entries;
    assert.equal(p2.length, 1);
    assert.equal(p2[0].num, 3, '删除第 1 条后第 3 条仍是第 3 条，不补号');
    assert.equal(p2[0].id, 'cccccccc');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('迁移：保留已有合法 id、缺 id 补 16 位随机、建水位；第二次为 no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-id-mig-'));
  try {
    const logDir = join(root, '日志');
    mkdirSync(logDir);
    const file = join(logDir, '2026-10-24.md');
    writeFileSync(file, [
      '# 2026-10-24',
      '',
      '1. [id=aaaaaaaa] [time=00:00:01][tier=A] **保留**',
      '',
      '   正文：甲。',
      '',
      '2. [time=00:00:02][tier=A] **补号**',
      '',
      '   正文：乙。',
      '',
    ].join('\r\n'), 'utf8');

    const plan = planMigration(root, {});
    const missing = plan.filePlans[0].changes.find((c) => c.type === 'id');
    assert.ok(missing && /\[id=[0-9a-f]{16}\]/.test(missing.after), '缺 id 应补 16 位随机 id');

    const r = applyMigration(root, { commit: false });
    assert.equal(r.ok, true, r.error);
    const moved = join(logDir, '2026-10', '2026-10-24.md');
    const text = readFileSync(moved, 'utf8');
    assert.match(text, /\[id=aaaaaaaa\]/, '已有合法 id 原样保留');
    const ids = [...text.matchAll(/\[id=([0-9a-f]+)\]/g)].map((m) => m[1]);
    assert.equal(ids.length, 2);
    assert.match(ids[1], /^[0-9a-f]{16}$/);
    const seq = JSON.parse(readFileSync(join(logDir, '.annals-seq.json'), 'utf8'));
    assert.equal(seq.days['2026-10-24'].next, 3);

    const plan2 = planMigration(root, {});
    assert.equal(plan2.summary.alreadyV2, true);
    const r2 = applyMigration(root, { commit: false });
    assert.equal(r2.ok, true);
    assert.equal(r2.noop, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
