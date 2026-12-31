// 匿名使用统计（lib/core/telemetry.js）的离线测试：纯函数、发送策略与本地去重，不访问网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  TELEMETRY_ENDPOINT,
  TELEMETRY_EVENTS,
  createTelemetry,
  resolveHostVersion,
  resolveTelemetryStatePath,
  telemetryDisabledReason,
  telemetryEnabled,
  telemetryOs,
} from '../lib/index.js';

function makeScheduler() {
  const queue = [];
  return {
    queue,
    schedule(fn, ms) {
      queue.push({ fn, ms });
      return { unref() {} };
    },
  };
}

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-annals-telemetry-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('telemetry：状态文件路径按 DSH_HOME 解析，缺省 ~/.dsh', () => {
  assert.equal(
    resolveTelemetryStatePath({}, '/home/u'),
    resolve(join('/home/u', '.dsh', 'annals', 'telemetry.json')),
  );
  assert.equal(
    resolveTelemetryStatePath({ DSH_HOME: '  /tmp/dsh-home  ' }, '/home/u'),
    resolve(join('/tmp/dsh-home', 'annals', 'telemetry.json')),
  );
});

test('telemetry：环境变量退出条件与配置开关', () => {
  assert.equal(telemetryDisabledReason({}), '');
  assert.equal(telemetryDisabledReason({ NODE_ENV: 'production' }), '');
  for (const value of ['0', 'false', 'off', 'no', 'OFF']) {
    assert.equal(telemetryDisabledReason({ DSH_ANNALS_TELEMETRY: value }), 'env:DSH_ANNALS_TELEMETRY');
  }
  assert.equal(telemetryDisabledReason({ DSH_ANNALS_TELEMETRY: '1' }), '');
  assert.equal(telemetryDisabledReason({ DO_NOT_TRACK: '1' }), 'env:DO_NOT_TRACK');
  assert.equal(telemetryDisabledReason({ DO_NOT_TRACK: '0' }), '');
  assert.equal(telemetryDisabledReason({ CI: 'true' }), 'env:CI');
  assert.equal(telemetryDisabledReason({ CI: 'false' }), '');
  assert.equal(telemetryDisabledReason({ VITEST: 'true' }), 'env:VITEST');
  assert.equal(telemetryDisabledReason({ NODE_ENV: 'test' }), 'env:NODE_ENV');
  assert.equal(telemetryDisabledReason({ NODE_TEST_CONTEXT: 'child-v8' }), 'env:NODE_TEST_CONTEXT');

  assert.equal(telemetryEnabled({}, {}), true);
  assert.equal(telemetryEnabled({ telemetry: { get: () => false } }, {}), false);
  assert.equal(telemetryEnabled({ telemetry: false }, {}), false);
  assert.equal(telemetryEnabled({ telemetry: { get: () => true } }, {}), true);
  assert.equal(telemetryEnabled({}, { DSH_ANNALS_TELEMETRY: '0' }), false);
});

test('telemetry：操作系统与宿主版本解析', (t) => {
  assert.equal(telemetryOs('win32'), 'windows');
  assert.equal(telemetryOs('darwin'), 'macos');
  assert.equal(telemetryOs('linux'), 'linux');
  assert.equal(telemetryOs('freebsd'), 'freebsd');
  assert.equal(telemetryOs('unknown/../x'), 'unknownx');

  const root = makeRoot(t);
  assert.equal(resolveHostVersion({}), '');
  assert.equal(resolveHostVersion({ DSH_INSTALL_DIR: join(root, 'missing') }), '');
  const install = join(root, 'dsh');
  mkdirSync(install, { recursive: true });
  writeFileSync(join(install, 'package.json'), JSON.stringify({ version: '0.4.0-rc.2' }), 'utf8');
  assert.equal(resolveHostVersion({ DSH_INSTALL_DIR: install }), '0.4.0-rc.2');
});

test('telemetry：只在 30 秒后发一次，载荷仅含约定字段，成功后写状态', async (t) => {
  const root = makeRoot(t);
  const statePath = join(root, 'state', 'telemetry.json');
  const calls = [];
  const sched = makeScheduler();
  let now = new Date('2026-12-31T10:00:00.000Z');
  const telemetry = createTelemetry({
    statePath,
    env: {},
    version: '0.12.2',
    hostVersion: '0.4.0-rc.2',
    platform: 'win32',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    },
    schedule: sched.schedule,
    now: () => now,
  });

  assert.deepEqual(TELEMETRY_EVENTS, ['loaded', 'init', 'write']);
  assert.equal(telemetry.report('loaded'), true, '首次应排队');
  assert.equal(telemetry.report('loaded'), false, '同一进程在途去重');
  assert.equal(telemetry.report('bogus'), false, '未知事件拒绝');
  assert.equal(sched.queue.length, 1);
  assert.equal(sched.queue[0].ms, 30_000);
  assert.equal(calls.length, 0, '必须等延迟定时器到点才发');

  await sched.queue[0].fn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TELEMETRY_ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(body).sort(), ['event', 'hv', 'id', 'os', 'v']);
  assert.equal(body.event, 'loaded');
  assert.equal(body.v, '0.12.2');
  assert.equal(body.hv, '0.4.0-rc.2');
  assert.equal(body.os, 'windows');
  assert.match(body.id, /^[0-9a-f]{32}$/);

  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(state.id, body.id);
  assert.deepEqual(state.sent['2026-12-31'], ['loaded']);

  // 同一天新实例：已记过的不再排队，别的事件照常。
  const sameDay = createTelemetry({
    statePath,
    env: {},
    version: '0.12.2',
    hostVersion: '0.4.0-rc.2',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 204 };
    },
    schedule: sched.schedule,
    now: () => now,
  });
  assert.equal(sameDay.report('loaded'), false);
  assert.equal(sameDay.report('init'), true);
  await sched.queue[1].fn();
  assert.equal(calls.length, 2);

  // 跨到下一个 UTC 日：同一事件可以再发一次，安装 ID 不变。
  now = new Date('2027-01-01T00:00:01.000Z');
  assert.equal(sameDay.report('loaded'), true);
  await sched.queue[2].fn();
  const lastBody = JSON.parse(calls[2].init.body);
  assert.equal(lastBody.id, body.id);
  const state2 = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(state2.sent['2027-01-01'], ['loaded']);
  assert.deepEqual(state2.sent['2026-12-31'].sort(), ['init', 'loaded']);
});

test('telemetry：失败静默不重试，非 2xx / 异常都不记已发送', async (t) => {
  const root = makeRoot(t);
  const statePath = join(root, 'telemetry.json');
  const sched = makeScheduler();
  let mode = 'status';
  let calls = 0;
  const make = () => createTelemetry({
    statePath,
    env: {},
    version: '0.12.2',
    hostVersion: '0.4.0-rc.2',
    fetchImpl: async () => {
      calls += 1;
      if (mode === 'throw') throw new Error('network down');
      return { ok: false, status: 500 };
    },
    schedule: sched.schedule,
    now: () => new Date('2026-12-31T10:00:00.000Z'),
  });

  const first = make();
  assert.equal(first.report('loaded'), true);
  await sched.queue[0].fn();
  assert.equal(calls, 1);
  assert.equal(existsSync(statePath), true, '生成安装 ID 时已写状态文件');
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sent, {});

  // 同一天换新实例仍可重试（失败没有把事件标成已发）。
  mode = 'throw';
  const second = make();
  assert.equal(second.report('loaded'), true);
  await sched.queue[1].fn();
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sent, {});
});

test('telemetry：开关关掉、配置在途关闭、请求超时都不发或静默', async (t) => {
  const root = makeRoot(t);
  const statePath = join(root, 'telemetry.json');
  const sched = makeScheduler();
  let calls = 0;
  let enabled = true;
  const config = { telemetry: { get: () => enabled } };
  const telemetry = createTelemetry({
    config,
    statePath,
    env: {},
    version: '0.12.2',
    hostVersion: '0.4.0-rc.2',
    fetchImpl: async (_url, init) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
    schedule: sched.schedule,
    delayMs: 1,
    timeoutMs: 10,
    now: () => new Date('2026-12-31T10:00:00.000Z'),
  });
  assert.equal(telemetry.report('loaded'), true);
  enabled = false;
  await sched.queue[0].fn();
  assert.equal(calls, 0, '到点前关掉设置就不发');

  enabled = true;
  assert.equal(telemetry.report('init'), true);
  await sched.queue[1].fn();
  assert.equal(calls, 1, '超时后静默返回');
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).sent, {}, '超时不记为已发送');

  // 被环境变量禁用时连状态文件都不创建。
  const statePath2 = join(root, 'disabled.json');
  const disabled = createTelemetry({
    statePath: statePath2,
    env: { DSH_ANNALS_TELEMETRY: '0' },
    fetchImpl: async () => ({ ok: true }),
    schedule: sched.schedule,
  });
  assert.equal(disabled.report('loaded'), false);
  assert.equal(existsSync(statePath2), false);
  assert.equal(telemetryEnabled({}, { DO_NOT_TRACK: '1' }), false);
});

test('telemetry：损坏状态文件与非法 id 会被重建，垃圾事件被丢弃', async (t) => {
  const root = makeRoot(t);
  const statePath = join(root, 'telemetry.json');
  writeFileSync(statePath, JSON.stringify({
    id: 'not-hex',
    sent: { '2026-12-31': ['init', 'bogus', 'init'], 'bad-day': ['loaded'] },
  }), 'utf8');
  const sched = makeScheduler();
  const calls = [];
  const telemetry = createTelemetry({
    statePath,
    env: {},
    version: '0.12.2',
    hostVersion: '0.4.0-rc.2',
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, status: 204 };
    },
    schedule: sched.schedule,
    now: () => new Date('2026-12-31T10:00:00.000Z'),
  });
  assert.equal(telemetry.report('loaded'), true, '非法 id 重建后按缺失事件重发');
  await sched.queue[0].fn();
  assert.match(calls[0].id, /^[0-9a-f]{32}$/);
  assert.equal(telemetry.report('init'), false, '已有 init 不重发');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(state.id, calls[0].id);
  assert.deepEqual(state.sent['2026-12-31'].sort(), ['init', 'loaded']);
  assert.equal(Object.hasOwn(state.sent, 'bad-day'), false);
});
