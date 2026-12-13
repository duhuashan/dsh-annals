// lib/web/api.js —— annals 只读日志 HTTP 路由（/annals/api/*）
//
// 仅供 Web UI 的「日志」View 拉数据。全部 GET、只读，挂在 webServer 的 prefix 路由上。
// 数据复用 lib/query.js 的 loadLogs（纯函数），不在这里重写解析。
import { join } from 'node:path';
import { existsSync } from 'node:fs';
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
 * 解析当前应读的日志根目录：优先 ?cwd= 显式传参，其次在候选目录里找第一个含「日志」子目录的。
 * @param {URL} url - 请求 URL（可带 ?cwd=）。
 * @param {() => string[]} candidates - 候选工作区绝对路径。
 * @returns {string} 日志目录绝对路径。
 */
function resolveLogDir(url, candidates, workspaceForSession) {
  const explicit = url.searchParams.get('cwd');
  if (explicit) return join(explicit, LOG_DIR);
  const sid = url.searchParams.get('session');
  if (sid && typeof workspaceForSession === 'function') {
    try {
      const p = workspaceForSession(sid);
      if (p && existsSync(join(p, LOG_DIR))) return join(p, LOG_DIR);
    } catch {
      /* 解析失败则继续走候选目录 */
    }
  }
  const list = (candidates() || []).filter((c) => typeof c === 'string' && c.length > 0);
  for (const c of list) {
    if (existsSync(join(c, LOG_DIR))) return join(c, LOG_DIR);
  }
  return join(list[0] || process.cwd(), LOG_DIR);
}

/**
 * 注册 /annals/api 前缀路由。
 * @param {{register: Function}} web - webServer 服务（有 register(route)）。
 * @param {{cwds: () => string[]}} deps - 候选工作区根目录。
 * @returns {() => void} disposer
 */
export function installWebApi(web, deps) {
  const handler = async (req, res) => {
    try {
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const logDir = resolveLogDir(url, deps.cwds, deps.workspaceForSession);

      if (path === '/annals/api/tree') {
        const { entries, fileCount } = loadLogs(logDir);
        const days = new Map();
        for (const e of entries) days.set(e.date, (days.get(e.date) || 0) + 1);
        const list = [...days.entries()]
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .map(([date, count]) => ({ date, count }));
        return send(res, 200, { days: list, totalEntries: entries.length, fileCount, resolvedCwd: logDir });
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
