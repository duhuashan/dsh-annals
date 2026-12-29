import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFields, unknownFieldKeys, KNOWN_FIELD_KEYS } from '../assets/log-parse.mjs';

test('KNOWN_FIELD_KEYS 含 2026-12 新增的多值元数据键', () => {
  for (const k of ['time', 'tier', 'project', 'id', 'fmt', 'ref', 'supersedes', 'type']) {
    assert.ok(KNOWN_FIELD_KEYS.has(k), `缺键 ${k}`);
  }
});

test('collectFields：同名键聚合为值列表，核心键也在内', () => {
  const f = collectFields(
    '2. [time=01:02:03][tier=A][ref=x][ref=y][supersedes=p][supersedes=q][type=决策][type=避坑] **t**',
  );
  assert.deepEqual(f.ref, ['x', 'y']);
  assert.deepEqual(f.supersedes, ['p', 'q']);
  assert.deepEqual(f.type, ['决策', '避坑']);
  assert.deepEqual(f.time, ['01:02:03']);
  assert.deepEqual(f.tier, ['A']);
});

test('unknownFieldKeys：多值键不再算未知，拼错的仍报', () => {
  assert.deepEqual(unknownFieldKeys('1. [ref=x][supersedes=y] **t**'), []);
  assert.deepEqual(unknownFieldKeys('1. [tag=x] **t**'), ['tag']);
  assert.deepEqual(unknownFieldKeys('1. [tierr=x] **t**'), ['tierr']);
});
