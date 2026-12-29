// lib/web/api.js —— annals Web HTTP 路由（/annals/api/*）
//
// 日志 View 拉数据走 GET（只读）；/annals/api/mute 还会 POST 切换当前会话的暂停写日志。
// 挂在 webServer 的 prefix 路由上，需要宿主登录态（auth: 'required'）。
// 数据复用 lib/query.js 的 loadLogs（纯函数），不在这里重写解析。
import { join, resolve as resolvePath } from 'node:path';
import { existsSync } from 'node:fs';
import { loadLogs, searchView, buildSupersededBy } from '../query.js';
import { LOG_DIR } from '../core/paths.js';
import { readSessionMutes, setSessionMuted } from '../core/session-mutes.js';
import { writeLogEntry, rootSessionIdOf, normalizeEntryTypes } from '../core/impl.js';
import { updateLogEntry, deleteLogEntry } from '../core/authoring.js';
import { createMemo, updateMemo, deleteMemo, readMemosFromDir } from '../core/memo.js';
import { buildOverview } from './stats.js';

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function validSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && !value.includes('\0');
}

/**
 * 读会话静音请求的 JSON body。
 * @param {any} req
 * @param {number} [limit]
 * @returns {Promise<any>}
 */
async function readJsonBody(req, limit = 4096) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > limit) throw new Error('请求体过大');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  return JSON.parse(raw);
}

function brief(e) {
  return { num: e.num, time: e.time, tier: e.tier, type: e.type || [], project: e.project || '', session: e.session || '', fmt: e.fmt || '', title: e.title, id: e.id || '' };
}

/**
 * 把工作区路径规范化成可比较的键；Windows 盘符大小写与正反斜杠差异不算不同路径。
 * @param {unknown} p
 * @returns {string|undefined}
 */
function pathKey(p) {
  try {
    const normalized = resolvePath(String(p));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  } catch {
    return undefined;
  }
}

/**
 * 解析当前应读的日志根目录：优先 ?cwd= 显式传参（仅限已注册/当前会话/默认候选工作区），
 * 其次当前会话所属工作区，最后候选目录里第一个含「日志」子目录的。
 * @param {URL} url - 请求 URL（可带 ?cwd=）。
 * @param {() => string[]} candidates - 候选工作区绝对路径。
 * @returns {string} 日志目录绝对路径。
 */
function resolveLogDir(url, candidates, workspaceForSession) {
  let list = [];
  try {
    list = (candidates() || []).filter((c) => typeof c === 'string' && c.length > 0);
  } catch {
    list = [];
  }
  const sid = url.searchParams.get('session');
  let sessionWorkspace;
  if (sid && typeof workspaceForSession === 'function') {
    try {
      sessionWorkspace = workspaceForSession(sid);
    } catch {
      sessionWorkspace = undefined;
    }
  }
  const explicit = url.searchParams.get('cwd');
  if (explicit) {
    const allowed = sessionWorkspace ? [...list, sessionWorkspace] : list;
    const wanted = pathKey(explicit);
    const matched = wanted && allowed.some((c) => pathKey(c) === wanted);
    if (matched) {
      try {
        return join(resolvePath(explicit), LOG_DIR);
      } catch {
        /* 解析失败则继续走候选目录 */
      }
    }
  }
  if (sessionWorkspace && existsSync(join(sessionWorkspace, LOG_DIR))) return join(sessionWorkspace, LOG_DIR);
  for (const c of list) {
    if (existsSync(join(c, LOG_DIR))) return join(c, LOG_DIR);
  }
  return join(list[0] || process.cwd(), LOG_DIR);
}

/**
 * 注册 /annals/api 前缀路由。
 * @param {{register: Function}} web - webServer 服务（有 register(route)）。
 * @param {{cwds: () => string[], workspaceForSession?: (sid: string) => string|undefined, writeAvailable?: () => boolean, editAvailable?: () => boolean, memoAvailable?: () => boolean}} deps - 候选工作区根目录与会话解析。
 * @returns {() => void} disposer
 */
export function installWebApi(web, deps) {
  const workspaceForSession = (sid) => {
    try {
      const cwd = typeof deps.workspaceForSession === 'function' ? deps.workspaceForSession(sid) : undefined;
      return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
    } catch {
      return undefined;
    }
  };
  const writeAvailable = () => {
    try {
      return typeof deps.writeAvailable === 'function' && deps.writeAvailable() === true;
    } catch {
      return false;
    }
  };
  const editAvailable = () => {
    try {
      return typeof deps.editAvailable === 'function' && deps.editAvailable() === true;
    } catch {
      return false;
    }
  };
  const memoAvailable = () => {
    try {
      return typeof deps.memoAvailable === 'function' && deps.memoAvailable() === true;
    } catch {
      return false;
    }
  };
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const logDir = resolveLogDir(url, deps.cwds, deps.workspaceForSession);
      const requestSessionId = url.searchParams.get('session') || '';
      let liveRequestSession;
      try {
        liveRequestSession = requestSessionId && typeof deps.sessionForSession === 'function'
          ? deps.sessionForSession(requestSessionId)
          : undefined;
      } catch {
        liveRequestSession = undefined;
      }
      const rootSessionId = liveRequestSession ? rootSessionIdOf(deps.ctx, liveRequestSession) : '';

      // 会话级「暂停写日志」开关。只接受能解析到工作区的 session id，不接受任意 cwd。
      // 只改持久状态与界面；工具仍注册在模型工具表里，annals_write 执行时再拒绝。
      if (path === '/annals/api/mute') {
        if (req.method === 'GET') {
          const sid = url.searchParams.get('session') || '';
          if (!validSessionId(sid)) return send(res, 400, { error: '缺少或无效的 session' });
          const cwd = workspaceForSession(sid);
          if (cwd === undefined) return send(res, 404, { error: 'session 不属于已注册工作区' });
          const doc = readSessionMutes(cwd);
          return send(res, 200, {
            available: writeAvailable(),
            muted: Object.hasOwn(doc.muted, sid),
            corrupt: doc.corrupt,
          });
        }
        if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
        if (!writeAvailable()) return send(res, 409, { error: 'annals_write 当前不可用（插件或写工具已关闭）' });
        let body;
        try {
          body = await readJsonBody(req);
        } catch (error) {
          return send(res, 400, { error: `请求体无效：${String(error?.message ?? error)}` });
        }
        const sid = body?.session;
        if (!validSessionId(sid) || typeof body?.muted !== 'boolean') {
          return send(res, 400, { error: '需要 session（字符串）与 muted（布尔）' });
        }
        const cwd = workspaceForSession(sid);
        if (cwd === undefined) return send(res, 404, { error: 'session 不属于已注册工作区' });
        try {
          const doc = setSessionMuted(cwd, sid, body.muted);
          return send(res, 200, { available: true, muted: Object.hasOwn(doc.muted, sid) });
        } catch (error) {
          return send(res, 500, { error: String(error?.message ?? error) });
        }
      }

      // 用户从界面新建/修改/删除日志。新建走 writeLogEntry（只追加到当天末尾，
      // 历史日期没有文件时可新建）；修改/删除走 authoring。只认能解析到工作区的
      // 会话，cwd 不取请求体；所有字段都在服务端重组校验。
      if (path === '/annals/api/entry' && req.method === 'POST') {
        if (!editAvailable()) return send(res, 409, { error: '界面编辑当前不可用（annals 已关闭）' });
        let body;
        try {
          body = await readJsonBody(req, 256 * 1024);
        } catch (error) {
          return send(res, 400, { error: `请求体无效：${String(error?.message ?? error)}` });
        }
        const sid = body?.session;
        if (!validSessionId(sid)) return send(res, 400, { error: '缺少或无效的 session' });
        const cwd = workspaceForSession(sid);
        if (cwd === undefined) return send(res, 404, { error: 'session 不属于已注册工作区' });
        const session = typeof deps.sessionForSession === 'function' ? deps.sessionForSession(sid) : undefined;
        if (!deps.ctx) return send(res, 500, { error: 'annals 宿主上下文不可用' });
        const action = body?.action;
        const date = body?.date === undefined ? undefined : String(body.date);
        try {
          if (action === 'create') {
            const args = { allowCreateHistorical: true, allowMultilineBody: true };
            if (date !== undefined) args.date = date;
            for (const key of ['title', 'body', 'items', 'project']) {
              if (body[key] !== undefined) args[key] = body[key];
            }
            args.type = normalizeEntryTypes(body?.type, { required: true });
            const report = await writeLogEntry(deps.ctx, cwd, session, args);
            return send(res, 200, { ok: true, report });
          }
          if (action === 'update' || action === 'delete') {
            const num = Number(body?.num);
            const args = { date, num };
            if (body?.expectedId !== undefined) args.expectedId = String(body.expectedId);
            if (action === 'delete' && body?.deleteWholeDay === true) args.deleteWholeDay = true;
            if (action === 'update') {
              for (const key of ['title', 'body', 'items', 'project']) {
                if (body[key] !== undefined) args[key] = body[key];
              }
              if (body?.type !== undefined) args.type = normalizeEntryTypes(body.type, { required: true });
              const result = await updateLogEntry(deps.ctx, cwd, session, args);
              return send(res, 200, { ok: true, ...result });
            }
            const result = await deleteLogEntry(deps.ctx, cwd, session, args);
            return send(res, 200, { ok: true, ...result });
          }
          return send(res, 400, { error: 'action 必须是 create / update / delete' });
        } catch (error) {
          return send(res, 400, { error: String(error?.message ?? error) });
        }
      }

      // 用户从界面记 / 改 / 删备忘。备忘录只看自己的开关；只认能解析到工作区的会话，
      // cwd 不取请求体；文件固定在工作区的 日志\备忘录.md。
      if (path === '/annals/api/memos' && req.method === 'POST') {
        if (!memoAvailable()) return send(res, 409, { error: '备忘录未开启' });
        let body;
        try {
          body = await readJsonBody(req, 256 * 1024);
        } catch (error) {
          return send(res, 400, { error: `请求体无效：${String(error?.message ?? error)}` });
        }
        const sid = body?.session;
        if (!validSessionId(sid)) return send(res, 400, { error: '缺少或无效的 session' });
        const cwd = workspaceForSession(sid);
        if (cwd === undefined) return send(res, 404, { error: 'session 不属于已注册工作区' });
        if (!deps.ctx) return send(res, 500, { error: 'annals 宿主上下文不可用' });
        const session = typeof deps.sessionForSession === 'function' ? deps.sessionForSession(sid) : undefined;
        const action = body?.action;
        try {
          if (action === 'create') {
            const r = await createMemo(deps.ctx, cwd, session, { text: body?.text });
            return send(res, 200, { ok: true, entries: r.entries, commit: r.commit });
          }
          if (action === 'update') {
            const r = await updateMemo(deps.ctx, cwd, session, { time: body?.time, text: body?.text });
            return send(res, 200, { ok: true, entries: r.entries, commit: r.commit });
          }
          if (action === 'delete') {
            const r = await deleteMemo(deps.ctx, cwd, session, { time: body?.time });
            return send(res, 200, { ok: true, entries: r.entries, commit: r.commit });
          }
          return send(res, 400, { error: 'action 必须是 create / update / delete' });
        } catch (error) {
          return send(res, 400, { error: String(error?.message ?? error) });
        }
      }

      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });

      if (path === '/annals/api/memos') {
        if (!memoAvailable()) return send(res, 409, { error: '备忘录未开启' });
        const sid = url.searchParams.get('session') || '';
        if (!validSessionId(sid)) return send(res, 400, { error: '缺少或无效的 session' });
        const cwd = workspaceForSession(sid);
        if (cwd === undefined) return send(res, 404, { error: 'session 不属于已注册工作区' });
        try {
          return send(res, 200, { entries: readMemosFromDir(join(cwd, LOG_DIR)) });
        } catch (error) {
          return send(res, 500, { error: String(error?.message ?? error) });
        }
      }

      if (path === '/annals/api/tree') {
        const { entries, fileCount } = loadLogs(logDir);
        const days = new Map();
        for (const e of entries) days.set(e.date, (days.get(e.date) || 0) + 1);
        const list = [...days.entries()]
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .map(([date, count]) => ({ date, count }));
        const projMap = new Map();
        const tierMap = { A: 0, B: 0, C: 0 };
        for (const e of entries) {
          const pk = e.project || '';
          projMap.set(pk, (projMap.get(pk) || 0) + 1);
          if (tierMap[e.tier] != null) tierMap[e.tier]++;
        }
        const projects = [...projMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([key, count]) => ({ key, count }));
        return send(res, 200, { days: list, totalEntries: entries.length, fileCount, resolvedCwd: logDir, projects, tiers: tierMap });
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

      // 流式视图按天取全量（含逐行源行号）：一次请求带若干天，避免每天一个请求。
      // dates=2026-12-14,2026-12-13 —— 缺哪几天补哪几天，客户端按天缓存。
      if (path === '/annals/api/stream') {
        const { entries, version } = loadLogs(logDir);
        const dates = (url.searchParams.get('dates') || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s))
          .slice(0, 60);
        const wanted = new Set(dates);
        const sup = buildSupersededBy(entries);
        const inRefs = new Map();
        for (const x of entries) {
          if (!Array.isArray(x.ref)) continue;
          for (const id of x.ref) {
            if (!inRefs.has(id)) inRefs.set(id, []);
            inRefs.get(id).push({ date: x.date, num: x.num, title: x.title });
          }
        }
        const byDay = new Map(dates.map((d) => [d, []]));
        for (const e of entries) {
          if (!wanted.has(e.date)) continue;
          const bodySrc = Array.isArray(e.bodySrc) && e.bodySrc.length === (e.body || []).length ? e.bodySrc : null;
          const itemSrc = Array.isArray(e.itemsSrc) && e.itemsSrc.length === (e.items || []).length ? e.itemsSrc : null;
          byDay.get(e.date).push({
            date: e.date,
            file: e.file,
            line: e.line,
            num: e.num,
            time: e.time,
            tier: e.tier,
            type: e.type || [],
            project: e.project || '',
            fmt: e.fmt || '',
            title: e.title,
            id: e.id || '',
            session: e.session || '',
            body: e.body || [],
            items: e.items || [],
            bodyLines: (e.body || []).map((t, i) => ({ n: bodySrc ? bodySrc[i] : 0, text: String(t) })),
            itemLines: (e.items || []).map((t, i) => ({ n: itemSrc ? itemSrc[i] : 0, text: String(t) })),
            ref: e.ref || [],
            supersedes: e.supersedes || [],
            supersededBy: sup.get(e.id) || null,
            inRefs: (inRefs.get(e.id) || []).filter((x) => !(x.date === e.date && x.num === e.num)),
          });
        }
        return send(res, 200, { version, days: dates.map((d) => ({ date: d, entries: byDay.get(d) })) });
      }

      // 一次给全：日期表 + 每天条目标题。Web 视图原先把 /tree + 每天一个 /day
      // 打成 47 个请求，每个请求都 loadLogs 一遍；这里合成一次，并支持
      // ?since=<version> 早返回 —— 数据没变时只回 { unchanged: true }，客户端直接用缓存。
      if (path === '/annals/api/briefs') {
        const { entries, fileCount, charTotal, version } = loadLogs(logDir);
        const since = url.searchParams.get('since') || '';
        if (since && since === version) {
          // 数据没变也要把可用性标志带回去：设置里开/关功能后重进视图能立刻拿到新值。
          return send(res, 200, {
            unchanged: true,
            version,
            editAvailable: editAvailable(),
            writeAvailable: writeAvailable(),
            memoAvailable: memoAvailable(),
          });
        }
        const dayMap = new Map();
        const projMap = new Map();
        const tierMap = { A: 0, B: 0, C: 0 };
        const byDay = new Map();
        for (const e of entries) {
          dayMap.set(e.date, (dayMap.get(e.date) || 0) + 1);
          const pk = e.project || '';
          projMap.set(pk, (projMap.get(pk) || 0) + 1);
          if (tierMap[e.tier] != null) tierMap[e.tier]++;
          if (!byDay.has(e.date)) byDay.set(e.date, []);
          byDay.get(e.date).push(brief(e));
        }
        for (const list of byDay.values()) list.sort((a, b) => a.num - b.num);
        const days = [...dayMap.entries()]
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .map(([date, count]) => ({ date, count }));
        const projects = [...projMap.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([key, count]) => ({ key, count }));
        return send(res, 200, {
          version,
          sessionRoot: rootSessionId,
          days,
          entries: Object.fromEntries(byDay),
          totalEntries: entries.length,
          fileCount,
          charTotal,
          projects,
          tiers: tierMap,
          editAvailable: editAvailable(),
          writeAvailable: writeAvailable(),
          memoAvailable: memoAvailable(),
        });
      }

      if (path === '/annals/api/search') {
        const q = url.searchParams.get('q') || '';
        const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 300);
        const sort = url.searchParams.get('sort') || 'relevance';
        const scope = url.searchParams.get('scope') || '';
        const { entries } = loadLogs(logDir);
        const scoped = scope === 'self'
          ? entries.filter((e) => rootSessionId && e.session === rootSessionId)
          : entries;
        const r = searchView(scoped, q, { sort, limit });
        const hits = r.hits.map((e) => ({
          date: e.date,
          num: e.num,
          tier: e.tier,
          type: e.type || [],
          project: e.project || '',
          fmt: e.fmt || '',
          session: e.session || '',
          time: e.time,
          title: e.title,
          chars: e.chars,
          score: e.score,
          snippet: e.snippet || '',
        }));
        return send(res, 200, {
          query: q,
          sort: r.sort,
          total: r.total,
          truncated: r.truncated,
          hits,
        });
      }

      if (path === '/annals/api/overview') {
        const { entries, fileCount, charTotal, version } = loadLogs(logDir);
        return send(res, 200, {
          version,
          meta: { fileCount, charTotal },
          ...buildOverview(entries, { fileCount, charTotal }),
        });
      }

      if (path === '/annals/api/entry') {
        const date = url.searchParams.get('date');
        const num = Number(url.searchParams.get('num'));
        const { entries } = loadLogs(logDir);
        const e = entries.find((x) => x.date === date && x.num === num);
        if (!e) return send(res, 404, { error: 'entry not found' });
        const sup = buildSupersededBy(entries);
        const inRefs = entries
          .filter((x) => !(x.date === e.date && x.num === e.num) && Array.isArray(x.ref) && x.ref.includes(e.id))
          .map((x) => ({ date: x.date, num: x.num, title: x.title }));
        // 逐行源行号：正文与子项各给出 { n: 源文件行号(1-based), text: 原始行 }，
        // 供 Web UI 把渲染行映射回 `日志\…md:行号`（引用定位用）。老数据没有 src 数组时给 0，客户端跳过。
        const srcOf = (src, len) => (Array.isArray(src) && src.length === len ? src : null);
        const bodySrc = srcOf(e.bodySrc, (e.body || []).length);
        const itemSrc = srcOf(e.itemsSrc, (e.items || []).length);
        return send(res, 200, {
          entry: {
            date: e.date,
            file: e.file,
            line: e.line,
            num: e.num,
            time: e.time,
            tier: e.tier,
            type: e.type || [],
            project: e.project || '',
            fmt: e.fmt || '',
            session: e.session || '',
            title: e.title,
            id: e.id || '',
            body: e.body || '',
            items: e.items || [],
            bodyLines: (e.body || []).map((t, i) => ({ n: bodySrc ? bodySrc[i] : 0, text: String(t) })),
            itemLines: (e.items || []).map((t, i) => ({ n: itemSrc ? itemSrc[i] : 0, text: String(t) })),
            ref: e.ref || [],
            supersedes: e.supersedes || [],
            supersededBy: sup.get(e.id) || null,
            inRefs,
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
