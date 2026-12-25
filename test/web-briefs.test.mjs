// /annals/api/briefs：一次给全日期表 + 每天条目标题，并用 ?since= 早返回。
// Web 视图原先 /tree + 每天一个 /day 共 47 个请求、每个请求重解析全库；
// 这条路由就是为「一次拿全 + 没变就别回数据」准备的，两个行为都要钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installWebApi } from '../lib/web/api.js';

const entry = (num, title) =>
  [
    `${num}. [id=abcdef0${num}][time=0${num}:00:00][tier=B][project=annals][fmt=v3]`,
    '',
    `   **${title}**`,
    '',
    `   正文 ${num}。`,
    '',
  ].join('\n');

const day = (titles) => '# 2026-12-06\n\n' + titles.map((t, i) => entry(i + 1, t)).join('\n');

function mountApiWith(deps) {
  let handler;
  const web = {
    register(route) {
      handler = route.handler;
      return () => {};
    },
  };
  installWebApi(web, deps);
  return handler;
}

function mountApi(cwd) {
  return mountApiWith({ cwds: () => [cwd], workspaceForSession: () => cwd });
}

function get(handler, url) {
  return new Promise((resolve) => {
    const res = {
      code: 0,
      body: '',
      writeHead(code) {
        this.code = code;
        return this;
      },
      end(body) {
        this.body = body;
        resolve(this);
      },
    };
    handler({ method: 'GET', url }, res);
  });
}

test('/annals/api/briefs 一次返回日期表与条目，since 命中时早返回', async () => {
  const root = mkdtempSync(join(tmpdir(), 'annals-briefs-'));
  try {
    const dir = join(root, '日志', '2026-12');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, '2026-12-06.md');
    writeFileSync(file, day(['简报甲', '简报乙']));
    const handler = mountApi(root);
    const base = '/annals/api/briefs?cwd=' + encodeURIComponent(root);

    const first = await get(handler, base);
    assert.equal(first.code, 200);
    const payload = JSON.parse(first.body);
    assert.match(payload.version, /^[0-9a-f]{12}$/);
    assert.deepEqual(payload.days, [{ date: '2026-12-06', count: 2 }]);
    assert.equal(payload.entries['2026-12-06'].length, 2);
    assert.equal(payload.entries['2026-12-06'][0].title, '简报甲');
    // brief 只带摘要字段，不带正文
    assert.equal(payload.entries['2026-12-06'][0].body, undefined);
    assert.equal(payload.entries['2026-12-06'][0].tier, 'B');
    assert.equal(payload.entries['2026-12-06'][0].project, 'annals');
    assert.equal(payload.totalEntries, 2);
    assert.equal(payload.tiers.B, 2);
    assert.deepEqual(payload.projects, [{ key: 'annals', count: 2 }]);

    // 数据没变：只回 unchanged + version，不回条目
    const second = await get(handler, base + '&since=' + payload.version);
    const same = JSON.parse(second.body);
    assert.equal(same.unchanged, true);
    assert.equal(same.version, payload.version);
    assert.equal(same.entries, undefined);

    // 内容变了：since 不再命中，返回新版本与合并后的条目
    writeFileSync(file, day(['简报甲', '简报乙', '简报丙']));
    const future = new Date(Date.now() + 3600_000);
    utimesSync(file, future, future);
    const third = await get(handler, base + '&since=' + payload.version);
    const fresh = JSON.parse(third.body);
    assert.notEqual(fresh.version, payload.version);
    assert.equal(fresh.entries['2026-12-06'].length, 3);
    assert.equal(fresh.days[0].count, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('/annals/api：?cwd= 只接受白名单工作区，任意目录被忽略', async () => {
  const allowed = mkdtempSync(join(tmpdir(), 'annals-cwd-allow-'));
  const other = mkdtempSync(join(tmpdir(), 'annals-cwd-other-'));
  try {
    for (const [root, title] of [[allowed, '允许工作区的标题'], [other, '不该被读到的机密标题']]) {
      mkdirSync(join(root, '日志', '2026-12'), { recursive: true });
      writeFileSync(join(root, '日志', '2026-12', '2026-12-06.md'), day([title]));
    }
    const handler = mountApiWith({ cwds: () => [allowed], workspaceForSession: () => allowed });

    const denied = await get(handler, '/annals/api/briefs?cwd=' + encodeURIComponent(other));
    assert.equal(denied.code, 200);
    assert.equal(denied.body.includes('机密标题'), false, '任意目录不能经 ?cwd= 读取');
    const fallback = JSON.parse(denied.body);
    assert.equal(fallback.entries['2026-12-06'][0].title, '允许工作区的标题', '被拒后回退候选工作区');

    const slashVariant = process.platform === 'win32' ? allowed.replace(/\\/g, '/') : allowed;
    const ok = await get(handler, '/annals/api/briefs?cwd=' + encodeURIComponent(slashVariant));
    assert.equal(ok.code, 200);
    assert.equal(JSON.parse(ok.body).entries['2026-12-06'][0].title, '允许工作区的标题', '白名单内的等价路径写法应接受');

    const traversal = join(allowed, '..', '..');
    const deniedTraversal = await get(handler, '/annals/api/briefs?cwd=' + encodeURIComponent(traversal));
    assert.equal(deniedTraversal.body.includes('机密标题'), false);
  } finally {
    rmSync(allowed, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});
