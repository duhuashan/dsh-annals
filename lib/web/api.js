// lib/web/api.js —— annals 只读日志 HTTP 路由（/annals/api/*）
//
// 仅供 Web UI 的「日志」View 拉数据。全部 GET、只读，挂在 webServer 的 prefix 路由上。
// 数据复用 lib/query.js 的 loadLogs（纯函数），不在这里重写解析。
import { join } from 'node:path';
import { loadLogs } from '../query.js';
import { LOG_DIR } from '../core/paths.js';

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function brief(e) {
  return { num: e.num, time: e.time, tier: e.tier, project: e.project || '', title: e.title, id: e.id || '' };
}

/**
 * 注册 /annals/api 前缀路由。
 * @param {{register: Function}} web - webServer 服务（有 register(route)）。
 * @param {{cwd: () => string}} deps - 当前工作区根目录取法。
 * @returns {() => void} disposer
 */
export function installWebApi(web, deps) {
  const handler = async (req, res) => {
    try {
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const logDir = join(deps.cwd(), LOG_DIR);

      if (path === '/annals/api/tree') {
        const { entries, fileCount } = loadLogs(logDir);
        const days = new Map();
        for (const e of entries) days.set(e.date, (days.get(e.date) || 0) + 1);
        const list = [...days.entries()]
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .map(([date, count]) => ({ date, count }));
        return send(res, 200, { days: list, totalEntries: entries.length, fileCount });
      }

      if (path === '/annals/api/day') {
        const date = url.searchParams.get('date');
        const { entries } = loadLogs(logDir);
        const list = entries
          .filter((e) => e.date === date)
          .sort((a, b) => a.num - b.num)
          .map(brief);
        return send(res, 200, { date, entries: list });
      }

      if (path === '/annals/api/entry') {
        const date = url.searchParams.get('date');
        const num = Number(url.searchParams.get('num'));
        const { entries } = loadLogs(logDir);
        const e = entries.find((x) => x.date === date && x.num === num);
        if (!e) return send(res, 404, { error: 'entry not found' });
        return send(res, 200, {
          entry: {
            date: e.date,
            num: e.num,
            time: e.time,
            tier: e.tier,
            project: e.project || '',
            title: e.title,
            id: e.id || '',
            body: e.body || '',
            items: e.items || [],
            ref: e.ref || [],
            supersedes: e.supersedes || [],
          },
        });
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 500, { error: String((err && err.message) || err) });
    }
  };

  return web.register({ kind: 'prefix', path: '/annals/api', auth: 'required', handler });
}
