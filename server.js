/**
 * Дашборд воронки продаж — backend для Bitrix24 VibeCode.
 *
 * Ноль зависимостей: Node 20 (глобальный fetch + http).
 * Авторизация в VibeCode API:
 *   1) заголовок X-Api-Key входящего запроса (per-user сценарий платформы);
 *   2) заголовок X-Vibe-Authorization -> Authorization (per-user сессия);
 *   3) переменная окружения VIBE_API_KEY (headless-режим).
 */

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const API_BASE = process.env.VIBE_API_BASE || 'https://vibecode.bitrix24.tech/v1';
const ENV_KEY = process.env.VIBE_API_KEY || '';

/* ─────────────────────────── VibeCode API client ─────────────────────────── */

function authHeaders(req) {
  const headers = { Accept: 'application/json' };
  const key = req.headers['x-api-key'] || ENV_KEY;
  if (key) headers['X-Api-Key'] = key;

  // Платформа передаёт per-user сессию в X-Vibe-Authorization
  const vibeAuth = req.headers['x-vibe-authorization'];
  if (vibeAuth) headers['Authorization'] = vibeAuth;

  return headers;
}

async function vibe(req, path, params = {}) {
  const url = new URL(API_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const res = await fetch(url, { headers: authHeaders(req) });
  const body = await res.json().catch(() => null);

  if (!res.ok || (body && body.success === false)) {
    const err = new Error(
      (body && body.error && body.error.message) || `VibeCode API ${res.status}`
    );
    err.status = res.status;
    err.code = body && body.error && body.error.code;
    throw err;
  }
  return body || {};
}

/* ─────────────────────────────── Доменные утилиты ───────────────────────── */

/** Сумма сделки приходит в формате money: "150000|RUB" либо числом. */
function money(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  const raw = String(value).split('|')[0].replace(/\s|\u00a0/g, '').replace(',', '.');
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

function currencyOf(deal) {
  if (deal.currency) return deal.currency;
  if (typeof deal.amount === 'string' && deal.amount.includes('|')) {
    return deal.amount.split('|')[1];
  }
  return 'RUB';
}

/** Стадия выиграна / проиграна / в процессе. */
function stageSemantics(stage) {
  const sem = (stage.extra && stage.extra.SEMANTICS) || stage.semantics || null;
  if (sem) return String(sem).toLowerCase();
  if (stage.statusId === 'WON') return 'success';
  if (stage.statusId === 'LOSE') return 'failure';
  return 'process';
}

/* ──────────────────────────────── Саммари данных ─────────────────────────── */

const cache = new Map();
const CACHE_TTL = 60_000;

async function cached(key, produce) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.value;
  const value = await produce();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Воронки сделок. Пустой ответ -> основная воронка с id 0. */
async function getPipelines(req) {
  const res = await vibe(req, '/deal-categories', { limit: 50 });
  const items = (res.data || []).map((c) => ({
    id: Number(c.id),
    name: c.name || `Воронка ${c.id}`,
  }));
  if (!items.some((p) => p.id === 0)) {
    items.unshift({ id: 0, name: 'Основная воронка' });
  }
  return items.sort((a, b) => a.id - b.id);
}

/** Стадии конкретной воронки. Для основной воронки entityId = DEAL_STAGE. */
async function getStages(req, categoryId) {
  const entityId = categoryId === 0 ? 'DEAL_STAGE' : `DEAL_STAGE_${categoryId}`;
  const res = await vibe(req, '/statuses', { 'filter[entityId]': entityId, limit: 100 });

  let items = res.data || [];
  if (items.length === 0) {
    // Фолбэк: забираем все статусы и отбираем нужное семейство сами
    const all = await vibe(req, '/statuses', { limit: 200 });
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

/** Все сделки воронки, постранично. */
async function getDeals(req, categoryId, maxDeals = 600) {
  const out = [];
  const limit = 50;

  for (let offset = 0; offset < maxDeals; offset += limit) {
    const res = await vibe(req, '/deals', {
      'filter[categoryId]': categoryId,
      'order[createdAt]': 'desc',
      limit,
      offset,
      withTotal: 'true',
    });

    const page = res.data || [];
    out.push(...page);

    if (!res.meta || !res.meta.hasMore) break;
    if (page.length === 0) break;
  }
  return out;
}

/* ──────────────────────────────── HTTP-хендлеры ──────────────────────────── */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleBootstrap(req, res) {
  const me = await vibe(req, '/users/me');
  const user = me.data || {};

  const [pipelines, usersRes] = await Promise.all([
    getPipelines(req),
    vibe(req, '/users', { limit: 200 }).catch(() => ({ data: [] })),
  ]);

  const users = (usersRes.data || [])
    .filter((u) => u.active !== false)
    .map((u) => ({
      id: Number(u.id),
      name: [u.name, u.lastName].filter(Boolean).join(' ') || `Пользователь ${u.id}`,
    }));

  sendJson(res, 200, {
    success: true,
    data: { user, pipelines, users },
  });
}

async function handleDashboard(req, res, query) {
  const categoryId = Number(query.get('categoryId') || 0);
  const days = Number(query.get('days') || 30);
  const assignedById = query.get('assignedById')
    ? Number(query.get('assignedById'))
    : null;

  // Кэш строго per-user: иначе сотрудники увидели бы данные друг друга.
  const identity =
    req.headers['x-vibe-user-id'] ||
    req.headers['x-api-key'] ||
    'env';
  const cacheKey = `${identity}|${categoryId}|${assignedById ?? 'all'}`;
  const deals = await cached(cacheKey, () => getDeals(req, categoryId));

  const stages = await getStages(req, categoryId);

  // Сделки, созданные за выбранный период
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);

  const periodDeals = deals.filter((d) => {
    if (!d.createdAt) return true;
    return new Date(d.createdAt) >= cutoff;
  });

  // Ответственный: текущий пользователь или конкретный сотрудник
  const scoped = assignedById
    ? periodDeals.filter((d) => Number(d.assignedById) === assignedById)
    : periodDeals;

  // Сводка по стадиям
  const byStage = stages.map((stage) => {
    const list = scoped.filter((d) => d.stageId === stage.id);
    return {
      stageId: stage.id,
      stageName: stage.name,
      color: stage.color,
      semantics: stage.semantics,
      count: list.length,
      sum: list.reduce((acc, d) => acc + money(d.amount), 0),
    };
  });

  // Стадии, которых нет в справочнике, но они есть в данных
  const known = new Set(stages.map((s) => s.id));
  const orphanStages = new Map();
  for (const d of scoped) {
    if (d.stageId && !known.has(d.stageId)) {
      const entry = orphanStages.get(d.stageId) || { count: 0, sum: 0 };
      entry.count += 1;
      entry.sum += money(d.amount);
      orphanStages.set(d.stageId, entry);
    }
  }
  for (const [stageId, entry] of orphanStages) {
    byStage.push({
      stageId,
      stageName: stageId,
      color: null,
      semantics: stageId === 'WON' ? 'success' : stageId === 'LOSE' ? 'failure' : 'process',
      count: entry.count,
      sum: entry.sum,
    });
  }

  const stageById = new Map(byStage.map((s) => [s.stageId, s]));

  const totalSum = scoped.reduce((acc, d) => acc + money(d.amount), 0);
  const openSum = byStage
    .filter((s) => s.semantics !== 'success' && s.semantics !== 'failure')
    .reduce((acc, s) => acc + s.sum, 0);
  const wonCount = byStage
    .filter((s) => s.semantics === 'success')
    .reduce((acc, s) => acc + s.count, 0);

  const kpi = {
    openSum,
    wonCount,
    avgCheck: scoped.length ? totalSum / scoped.length : 0,
    totalCount: scoped.length,
    periodDealsCount: periodDeals.length,
  };

  const userMap = new Map();
  try {
    const usersRes = await vibe(req, '/users', { limit: 200 });
    for (const u of usersRes.data || []) {
      userMap.set(Number(u.id), [u.name, u.lastName].filter(Boolean).join(' '));
    }
  } catch {
    /* имена необязательны */
  }

  const recent = [...scoped]
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, 20)
    .map((d) => ({
      id: d.id,
      title: d.title || `Сделка №${d.id}`,
      sum: money(d.amount),
      currency: currencyOf(d),
      stageId: d.stageId,
      stageName: (stageById.get(d.stageId) || {}).stageName || d.stageId || '—',
      assignedById: d.assignedById,
      assignedName: userMap.get(Number(d.assignedById)) || `ID ${d.assignedById ?? '—'}`,
      createdAt: d.createdAt || null,
    }));

  // Валюта — из первой сделки с известной валютой; иначе базовая валюта портала.
  const totalCurrency = scoped.length ? currencyOf(scoped[0]) : 'RUB';

  sendJson(res, 200, {
    success: true,
    data: {
      categoryId,
      days,
      currency: totalCurrency || 'RUB',
      kpi,
      stages: byStage,
      recent,
      truncated: deals.length >= 600,
      generatedAt: new Date().toISOString(),
    },
  });
}

/* ─────────────────────────────── Статика + роутинг ───────────────────────── */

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
  const filePath = join(__dirname, 'public', rel);

  if (!filePath.startsWith(join(__dirname, 'public'))) {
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
    // SPA-фолбэк
    try {
      const html = await readFile(join(__dirname, 'public', 'index.html'));
      res.writeHead(200, { 'Content-Type': MIME['.html'] }).end(html);
    } catch {
      res.writeHead(404).end('Not found');
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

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
      return sendJson(res, 404, { success: false, error: 'Unknown endpoint' });
    }
    return await serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[error]', req.method, url.pathname, err.code || '', err.message);
    sendJson(res, err.status && err.status >= 400 ? err.status : 500, {
      success: false,
      error: err.message,
      code: err.code || null,
    });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Sales Funnel Dashboard → http://0.0.0.0:${PORT}`);
  console.log(`VibeCode API: ${API_BASE}`);
  console.log(`API key: ${ENV_KEY ? 'из окружения' : 'только из запроса'}`);
});
