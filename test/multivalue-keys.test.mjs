import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFields, unknownFieldKeys, KNOWN_FIELD_KEYS } from '../assets/log-parse.mjs';

test('KNOWN_FIELD_KEYS 含 2026-12 新增的多值元数据键', () => {
  for (const k of ['time', 'tier', 'project', 'id', 'tag', 'attach', 'ref', 'supersedes', 'related']) {
    assert.ok(KNOWN_FIELD_KEYS.has(k), `缺键 ${k}`);
  }
});

test('collectFields：同名键聚合为值列表，核心键也在内', () => {
  const f = collectFields(
    '2. [time=01:02:03][tier=A][tag=infra][tag=monitor][attach=a.mjs][attach=b.log] **t**',
  );
  assert.deepEqual(f.tag, ['infra', 'monitor']);
  assert.deepEqual(f.attach, ['a.mjs', 'b.log']);
  assert.deepEqual(f.time, ['01:02:03']);
  assert.deepEqual(f.tier, ['A']);
});

test('unknownFieldKeys：多值键不再算未知，拼错的仍报', () => {
  assert.deepEqual(unknownFieldKeys('1. [tag=x][attach=y][supersedes=z] **t**'), []);
  assert.deepEqual(unknownFieldKeys('1. [tierr=x] **t**'), ['tierr']);
});
