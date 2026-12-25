// 词表解析的基础测试：只需要 assets/log-parse.mjs，不碰 ctx。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseLog, parseVocab, normVocabKey } from '../assets/log-parse.mjs';

test('parseLog 抽出 project 字段；缺省为空串', () => {
  const text = [
    '# 2026-12-09',
    '',
    '1. [time=09:00:00][tier=A][project=annals] **带键**',
    '',
    '   正文：x',
    '',
    '2. [time=09:01:00][tier=A] **不带键**',
    '',
    '   正文：y',
  ].join('\n');
  const { entries } = parseLog(text);
  assert.equal(entries[0].project, 'annals');
  assert.equal(entries[1].project, '');
});

test('parseVocab：跳过表头/分隔行，别名也进 normalized', () => {
  const text = [
    '| 键 | 别名 | 一句话 |',
    '| --- | --- | --- |',
    '| annals | 日志系统,日志 | 日志体系 |',
    '| 插件 | plugin | 插件开发 |',
  ].join('\n');
  const { rows, normalized } = parseVocab(text);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].aliases, ['日志系统', '日志']);
  assert.ok(normalized.has(normVocabKey('annals')));
  assert.ok(normalized.has(normVocabKey('plugin')));
  assert.ok(normalized.has(normVocabKey('日志')));
});
