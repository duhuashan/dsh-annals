// dsh-annals 匿名遥测接收端：Cloudflare Worker + D1（绑定名 DB）。
// POST /v1/ping  { id, event, v, hv, os }
//   id    install 随机 id，32 位小写十六进制
//   event loaded | init | write
//   v     dsh-annals 版本；hv DSH 宿主版本；os 平台
// 服务端按 (install_id, 当日 UTC, event) 去重；不记录 IP、路径、主机名或任何日志内容。

const EVENTS = new Set(['loaded', 'init', 'write']);
const ID_RE = /^[0-9a-f]{32}$/;
const OS_RE = /^[a-z][a-z0-9_-]{0,15}$/;
const MAX_BODY = 512;

function textField(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && /^[\x20-\x7e]+$/.test(value);
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/v1/health') {
      return json(200, { ok: true });
    }
    if (request.method !== 'POST' || url.pathname !== '/v1/ping') {
      return json(404, { error: 'not found' });
    }

    let raw;
    try {
      raw = await request.text();
    } catch {
      return json(400, { error: 'unreadable body' });
    }
    if (raw.length > MAX_BODY) {
      return json(413, { error: 'body too large' });
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(400, { error: 'bad json' });
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return json(400, { error: 'bad body' });
    }

    const { id, event, v, hv, os } = body;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      return json(400, { error: 'bad id' });
    }
    if (typeof event !== 'string' || !EVENTS.has(event)) {
      return json(400, { error: 'bad event' });
    }
    if (!textField(v, 32) || !textField(hv, 32)) {
      return json(400, { error: 'bad version' });
    }
    if (typeof os !== 'string' || !OS_RE.test(os)) {
      return json(400, { error: 'bad os' });
    }

    const day = new Date().toISOString().slice(0, 10);
    try {
      await env.DB.prepare(
        'INSERT OR IGNORE INTO pings (install_id, day, event, plugin_version, host_version, os) VALUES (?, ?, ?, ?, ?, ?)',
      )
        .bind(id, day, event, v, hv, os)
        .run();
    } catch {
      return json(503, { error: 'storage unavailable' });
    }

    return new Response(null, { status: 204 });
  },
};
