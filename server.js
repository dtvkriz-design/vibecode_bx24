/**
 * Дашборд воронки продаж — backend для Bitrix24 VibeCode.
 *
 * Модель доступа: приложение работает ОТ ЛИЦА СОТРУДНИКА.
 *   X-Api-Key        — ключ приложения (vibe_app_…), только из окружения сервера;
 *   Authorization    — сессия сотрудника (X-Vibe-Authorization от шлюза платформы).
 * Входящий X-Api-Key от клиента ИГНОРИРУЕТСЯ — иначе любой посетитель мог бы
 * подставить свой ключ и читать данные чужими правами.
 *
 * Без сессии сотрудника приложение не отдаёт данные: сервисного (headless) режима нет.
 *
 * Все агрегаты считаются на стороне Bitrix24 через POST /v1/deals/aggregate;
 * в память попадают только сгруппированные числа и 20 последних сделок для таблицы.
 */

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const API_BASE = process.env.VIBE_API_BASE || 'https://vibecode.bitrix24.tech/v1';

/** Ключ приложения. Не читается из запроса ни при каких условиях. */
const APP_KEY = process.env.VIBE_APP_KEY || '';

/** Максимум сделок для таблицы «Последние сделки» — не для расчётов. */
const RECENT_LIMIT = 20;

/** Предел периода, дней. Защита от абсурдных значений. */
const MAX_DAYS = 3650;

/* ──────────────────────────── VibeCode API client ──────────────────────────── */

/** Ошибка платформы с кодом — чтобы отличить «нет сессии» от прочих сбоев. */
class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Заголовки для обращения к VibeCode API.
 *
 * Ключ приложения берётся ТОЛЬКО из окружения. Сессия сотрудника — только из
 * заголовка, проставленного шлюзом платформы. Клиент не может повлиять ни на то,
 * ни на другое.
 */
function apiHeaders(employeeSession) {
  const headers = { Accept: 'application/json' };
  if (APP_KEY) headers['X-Api-Key'] = APP_KEY;
  if (employeeSession) headers.Authorization = employeeSession;
  return headers;
}

/** Сессия сотрудника, проставленная шлюзом. Пустая строка, если её нет. */
function employeeSession(req) {
  return req.headers['x-vibe-authorization'] || '';
}

/** ID сотрудника от шлюза. По нему определяется, опознан ли посетитель. */
function employeeId(req) {
  const raw = req.headers['x-vibe-user-id'];
  return raw && /^\d+$/.test(String(raw)) ? Number(raw) : null;
}

async function apiGet(session, path, params = {}) {
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  let res;
  try {
    res = await fetch(url, { headers: apiHeaders(session) });
  } catch (err) {
    throw new ApiError('Платформа VibeCode недоступна', 502, 'UPSTREAM_UNREACHABLE');
  }

  const body = await res.json().catch(() => null);

  if (!res.ok || (body && body.success === false)) {
    const e = (body && body.error) || {};
    throw new ApiError(e.message || `VibeCode API ${res.status}`, res.status, e.code || null);
  }
  return body || {};
}

async function apiPost(session, path, payload) {
  let res;
  try {
    res = await fetch(API_BASE + path, {
      method: 'POST',
      headers: { ...apiHeaders(session), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new ApiError('Платформа VibeCode недоступна', 502, 'UPSTREAM_UNREACHABLE');
  }

  const body = await res.json().catch(() => null);

  if (!res.ok || (body && body.success === false)) {
    const e = (body && body.error) || {};
    throw new ApiError(e.message || `VibeCode API ${res.status}`, res.status, e.code || null);
  }
  return body || {};
}

/* ──────────────────────────────── Доменные утилиты ─────────────────────────── */

/** Семантика стадии: process / success / failure. */
function stageSemantics(stage) {
  const sem = (stage.extra && stage.extra.SEMANTICS) || stage.semantics || null;
  if (sem) return String(sem).toLowerCase();
  if (stage.statusId === 'WON') return 'success';
  if (stage.statusId === 'LOSE') return 'failure';
  return 'process';
}

/**
 * Границы периода для фильтра createdAt.
 *
 * Платформа принимает в фильтре агрегации даты только в формате «YYYY-MM-DD»:
 * полный ISO с временем даёт пустую выборку, а date-only в $lte трактуется как
 * начало дня — «сегодня» отсекло бы сделки, созданные сегодня. Поэтому обе
 * границы — date-only, а верхняя — «завтра»: весь «сегодняшний» день входит
 * в период. Полные ISO-метки отдаём отдельно — для отображения в ответе.
 */
function periodRange(days) {
  const now = new Date();
  const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const to = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const dateOnly = (d) => d.toISOString().slice(0, 10);
  return {
    from: dateOnly(from),
    to: dateOnly(to),
    fromIso: from.toISOString(),
    toIso: now.toISOString(),
  };
}

/* ────────────────────────────────── Кэш ────────────────────────────────────── */

const cache = new Map();
const CACHE_TTL = 60_000;

async function cached(key, produce) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;
  const value = await produce();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/* ──────────────────────────────── Данные портала ───────────────────────────── */

/** Воронки. Пустой ответ -> основная воронка с id 0. */
async function getPipelines(session) {
  const res = await apiGet(session, '/deal-categories', { limit: 50 });
  const items = (res.data || []).map((c) => ({
    id: Number(c.id),
    name: c.name || `Воронка ${c.id}`,
  }));
  if (!items.some((p) => p.id === 0)) {
    items.unshift({ id: 0, name: 'Основная воронка' });
  }
  return items.sort((a, b) => a.id - b.id);
}

/** Стадии воронки. Для основной entityId = DEAL_STAGE, иначе DEAL_STAGE_<id>. */
async function getStages(session, categoryId) {
  const entityId = categoryId === 0 ? 'DEAL_STAGE' : `DEAL_STAGE_${categoryId}`;
  const res = await apiGet(session, '/statuses', { 'filter[entityId]': entityId, limit: 100 });

  let items = res.data || [];
  if (items.length === 0) {
    const all = await apiGet(session, '/statuses', { limit: 200 });
    items = (all.data || []).filter((s) => s.entityId === entityId);
  }

  return items
    .map((s) => ({
      id: s.statusId,
      name: s.name || s.statusId,
      sort: s.sort ?? 0,
      color: s.color || null,
      semantics: stageSemantics(s),
    }))
    .sort((a, b) => a.sort - b.sort);
}

/** Сотрудники портала для фильтра «Ответственный». Без подразделений. */
async function getUsers(session) {
  const res = await apiGet(session, '/users', { limit: 200 });
  return (res.data || [])
    .filter((u) => u.active !== false)
    .map((u) => ({
      id: Number(u.id),
      name: [u.name, u.lastName].filter(Boolean).join(' ') || `Пользователь ${u.id}`,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/**
 * Сводка по стадиям через серверную агрегацию.
 *
 * Один вызов POST /v1/deals/aggregate с groupBy=stageId возвращает и количество,
 * и сумму по каждой стадии — без выгрузки сделок в память.
 */
async function aggregateByStage(session, filter) {
  const res = await apiPost(session, '/deals/aggregate', {
    filter,
    aggregate: [
      { field: '*', function: 'count' },
      { field: 'amount', function: 'sum' },
    ],
    groupBy: 'stageId',
  });

  const data = res.data || {};
  const groups = data.groups || [];
  const meta = data.meta || {};

  const mapped = groups.map((g) => ({
    stageId: g.stageId,
    count: Number(g.count || 0),
    sum: Number((g.aggregates && g.aggregates.amount && g.aggregates.amount.sum) || 0),
  }));

  // data.truncated — про неудачный обход счётчика; meta.truncated — про частичный
  // агрегат и потолок 5000 строк. Для честной плашки нужен любой из них.
  return {
    groups: mapped,
    truncated: Boolean(data.truncated || meta.truncated),
    // Путь агрегации: "fanout" = точные счётчики по стадиям без чтения строк.
    aggregatePath: meta.aggregatePath || null,
    warnings: meta.warnings || [],
  };
}

/** Итоги по всей выборке: количество и сумма, без разбивки. */
async function aggregateTotals(session, filter) {
  const res = await apiPost(session, '/deals/aggregate', {
    filter,
    aggregate: [
      { field: '*', function: 'count' },
      { field: 'amount', function: 'sum' },
    ],
  });

  const data = res.data || {};
  const agg = data.aggregates || {};
  return {
    count: Number(data.count || 0),
    sum: Number((agg.amount && agg.amount.sum) || 0),
    truncated: Boolean(data.truncated),
    warnings: (data.meta && data.meta.warnings) || [],
  };
}

/** Последние сделки для таблицы. Проекция — только нужные поля. */
async function getRecentDeals(session, filter, limit = RECENT_LIMIT) {
  // Сложные фильтры (даты с операторами) платформа принимает только в теле
  // POST /v1/deals/search — query-string фильтры их не поддерживают.
  const res = await apiPost(session, '/deals/search', {
    filter,
    select: 'id,title,amount,currency,stageId,assignedById,createdAt',
    sort: '-createdAt',
    limit,
  });
  return res.data || [];
}

/* ──────────────────────────────── HTTP-ответы ──────────────────────────────── */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** Единый ответ на отсутствие сессии сотрудника. */
function sendNoSession(res) {
  sendJson(res, 401, {
    success: false,
    code: 'NO_EMPLOYEE_SESSION',
    error: 'Нет сессии сотрудника. Откройте приложение из интерфейса Битрикс24.',
  });
}

/* ──────────────────────────────── Роуты API ───────────────────────────────── */

/** Ключ приложения обязателен: без него ни один запрос к платформе не пройдёт. */
function requireAppKey(res) {
  if (APP_KEY) return false;
  sendJson(res, 503, {
    success: false,
    code: 'APP_KEY_MISSING',
    error: 'Не задан ключ приложения (VIBE_APP_KEY). Обратитесь к администратору развёртывания.',
  });
  return true;
}

async function handleBootstrap(req, res) {
  if (requireAppKey(res)) return;
  const session = employeeSession(req);
  if (!session) return sendNoSession(res);

  const [me, pipelines, users] = await Promise.all([
    apiGet(session, '/users/me'),
    getPipelines(session),
    getUsers(session).catch(() => []),
  ]);

  const user = me.data || {};
  // В шапку попадает тот, от чьего имени читаются данные, — сам сотрудник.
  sendJson(res, 200, {
    success: true,
    data: {
      user: {
        id: user.id ?? employeeId(req),
        name: [user.name, user.lastName].filter(Boolean).join(' '),
        email: user.email || null,
      },
      pipelines,
      users,
    },
  });
}

async function handleDashboard(req, res, query) {
  if (requireAppKey(res)) return;

  const session = employeeSession(req);
  if (!session) return sendNoSession(res);

  const categoryId = Number(query.get('categoryId') || 0);
  const daysRaw = Number(query.get('days') || 30);
  const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(daysRaw, MAX_DAYS) : 30;
  const assignedById = query.get('assignedById') ? Number(query.get('assignedById')) : null;

  const { from, to, fromIso, toIso } = periodRange(days);

  // Фильтр строится один раз и уходит на сервер Bitrix24 целиком:
  // воронка + период + ответственный. Границы периода — date-only (так платформа
  // их принимает), отображение в ответе — полные ISO-метки.
  const filter = {
    categoryId,
    createdAt: { $gte: from, $lte: to },
  };
  if (assignedById) filter.assignedById = assignedById;

  // Ключ кэша включает ВСЕ параметры запроса, включая период и ответственного,
  // иначе смена фильтра отдавала бы данные предыдущего запроса.
  const cacheKey = [
    employeeId(req) ?? 'anon',
    categoryId,
    days,
    assignedById ?? 'all',
  ].join('|');

  const result = await cached(cacheKey, async () => {
    const [stages, byStage, totals, recent] = await Promise.all([
      getStages(session, categoryId),
      aggregateByStage(session, filter),
      aggregateTotals(session, filter),
      getRecentDeals(session, filter),
    ]);
    return { stages, byStage, totals, recent };
  });

  const { stages, byStage, totals, recent } = result;

  const stageById = new Map(stages.map((s) => [s.id, s]));

  // Сводка по стадиям: к каждой стадии из справочника подставляем агрегат.
  const stageMap = new Map(byStage.groups.map((g) => [g.stageId, g]));

  const stagesOut = stages.map((s) => {
    const agg = stageMap.get(s.id);
    return {
      stageId: s.id,
      stageName: s.name,
      color: s.color,
      semantics: s.semantics,
      count: agg ? agg.count : 0,
      sum: agg ? agg.sum : 0,
    };
  });

  // Стадии, которых нет в справочнике, но они есть в данных.
  for (const g of byStage.groups) {
    if (!stageById.has(g.stageId)) {
      stagesOut.push({
        stageId: g.stageId,
        stageName: g.stageId || '—',
        color: null,
        semantics: g.stageId === 'WON' ? 'success' : g.stageId === 'LOSE' ? 'failure' : 'process',
        count: g.count,
        sum: g.sum,
      });
    }
  }

  const openSum = stagesOut
    .filter((s) => s.semantics !== 'success' && s.semantics !== 'failure')
    .reduce((acc, s) => acc + s.sum, 0);

  const wonCount = stagesOut
    .filter((s) => s.semantics === 'success')
    .reduce((acc, s) => acc + s.count, 0);

  const kpi = {
    openSum,
    wonCount,
    avgCheck: totals.count ? totals.sum / totals.count : 0,
    totalCount: totals.count,
  };

  // Имена ответственных для таблицы.
  const userMap = new Map();
  try {
    for (const u of await getUsers(session)) userMap.set(u.id, u.name);
  } catch {
    /* имена необязательны */
  }

  const recentOut = recent.map((d) => ({
    id: d.id,
    title: d.title || `Сделка №${d.id}`,
    sum: Number(d.amount || 0),
    currency: d.currency || 'RUB',
    stageId: d.stageId,
    stageName: (stageById.get(d.stageId) || {}).name || d.stageId || '—',
    assignedById: d.assignedById,
    assignedName: userMap.get(Number(d.assignedById)) || `ID ${d.assignedById ?? '—'}`,
    createdAt: d.createdAt || null,
  }));

  sendJson(res, 200, {
    success: true,
    data: {
      categoryId,
      days,
      period: { from: fromIso, to: toIso },
      currency: recentOut.length ? recentOut[0].currency : 'RUB',
      kpi,
      stages: stagesOut,
      recent: recentOut,
      // Признак неполноты приходит от самой агрегации, а не от локального лимита.
      truncated: byStage.truncated || totals.truncated || false,
      aggregateWarnings: [...new Set([...byStage.warnings, ...totals.warnings])],
      generatedAt: new Date().toISOString(),
    },
  });
}

/* ───────────────────────────── Статика и роутинг ───────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const root = join(__dirname, 'public');
  const filePath = join(root, rel);

  // Защита от выхода за пределы каталога public.
  if (filePath !== root && !filePath.startsWith(root + '/')) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    await stat(filePath);
    const data = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    try {
      const html = await readFile(join(root, 'index.html'));
      res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(html);
    } catch {
      res.writeHead(404).end('Not found');
    }
  }
}

const server = http.createServer(async (req, res) => {
  // Разбор URL ВНУТРИ try: кривой или враждебный URL не должен ронять процесс.
  let url = null;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: false, code: 'BAD_REQUEST', error: 'Неверный URL' }));
    return;
  }

  try {
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', app: 'sales-funnel-dashboard' });
    }
    if (url.pathname === '/api/bootstrap') {
      return await handleBootstrap(req, res);
    }
    if (url.pathname === '/api/dashboard') {
      return await handleDashboard(req, res, url.searchParams);
    }
    if (url.pathname.startsWith('/api/')) {
      return sendJson(res, 404, { success: false, code: 'NOT_FOUND', error: 'Unknown endpoint' });
    }
    return await serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[error]', req.method, url.pathname, err.code || '', err.message);
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    sendJson(res, status, {
      success: false,
      code: err.code || 'INTERNAL_ERROR',
      error: err.message,
    });
  }
});

// Ни один необработанный сбой не должен убивать процесс.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.message);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.message);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Sales Funnel Dashboard → http://0.0.0.0:${PORT}`);
  console.log(`VibeCode API: ${API_BASE}`);
  console.log(`App key: ${APP_KEY ? 'из окружения' : 'НЕ ЗАДАН — приложение не сможет работать'}`);
});
