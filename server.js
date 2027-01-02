'use strict';

/* ============================================================
   Antibet — локальный сервер
   Вежливый прокси Big Sports:
   - один исходящий запрос за раз (очередь), пауза между запросами;
   - давноживущий кэш завершённых матчей (они не меняются);
   - честный откат: при сбое возвращаем stale-кэш, не ждём молча;
   - честный отклик 502 с причиной, если данных нет.
   Без внешних зависимостей.
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');
const TeamNames = require('./team-names.js');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;

const DIVISIONS = {
  a: { id: 143, name: 'Дивизион A' },
  b: { id: 753, name: 'Дивизион B' },
  c: { id: 1556, name: 'Дивизион C' },
  d: { id: 6997, name: 'Дивизион D' },
  e: { id: 6998, name: 'Дивизион E' },
  f: { id: 6999, name: 'Дивизион F' },
  rhl_c1: { id: 106934, name: 'RHL Центр 1' },
  rhl_c2: { id: 106935, name: 'RHL Центр 2' },
  rhl_c3: { id: 106936, name: 'RHL Центр 3' },
  rhl_w1: { id: 106925, name: 'RHL Запад 1' },
  rhl_w2: { id: 106932, name: 'RHL Запад 2' },
  rhl_e1: { id: 106926, name: 'RHL Восток 1' },
  rhl_e2: { id: 106933, name: 'RHL Восток 2' },
};

const API_KEY = 'NXbK9dDSoGlGx2TiNFh6po9evLh2iWk9';
const MASS_MEDIA = 'https://api.bigsports.ru/api/mass_media/';
const MATCH_INFO = 'https://bigsports.ru/matchvnew/assets/api/';

/* ---------- Кэш ---------- */

const cache = new Map();
// завершённые матчи не меняются — держим часами
const CACHE_TTL = {
  list: 15_000,
  finished: 6 * 60 * 60_000,
  live: 8_000,
};

function cacheGet(key, { allowStale = false } = {}) {
  const item = cache.get(key);
  if (!item) return null;
  const age = Date.now() - item.ts;
  if (age < item.ttl) return item.data;
  if (allowStale) return item.data;
  return null;
}

function cacheSet(key, data, ttl) {
  cache.set(key, { data, ts: Date.now(), ttl });
}

/* ---------- Очередь исходящих запросов ----------
   Человеческий ритм: один запрос в момент времени,
   минимум 1.5 секунды между начальными заходами. */

let outboundChain = Promise.resolve();
let lastOutboundAt = 0;
const MIN_GAP_MS = 1500;

function throttle(fn) {
  const task = outboundChain.then(async () => {
    const wait = Math.max(0, lastOutboundAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastOutboundAt = Date.now();
    return fn();
  });
  outboundChain = task.catch(() => {});
  return task;
}

/* ---------- HTTP-утилиты ---------- */

function fetchJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        method: 'GET',
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          'Accept': 'application/json, */*',
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(new Error(`invalid JSON: ${err.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

function outboundFetch(url, headers = {}) {
  // Один исходящий запрос за раз через глобальную очередь
  return throttle(() => fetchJson(url, headers));
}

function sendJson(res, statusCode, obj, { maxAge = 0 } = {}) {
  const body = JSON.stringify(obj);
  const cache = maxAge > 0
    ? `private, max-age=${maxAge}`
    : 'no-store';
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': cache,
  });
  res.end(body);
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  let filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);

  // защита от выхода за пределы корня
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
  };

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    // статику — с no-cache: HTML/JS/CSS должны перезапрашиваться свежими
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    }).end(data);
  });
}

/* ---------- API ---------- */

function moscowDateString(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = fmt.formatToParts(d);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value;
  return `${get('day')}.${get('month')}.${get('year')}`;
}

function toRuDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-');
  return `${d}.${m}.${y}`;
}

function loadSnapshot(key, dateValue) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) return null;
  // снимки лежат в data/; корневой вариант — для обратной совместимости
  const candidates = [
    path.join(ROOT, 'data', `snapshot-${dateValue}.json`),
    path.join(ROOT, `snapshot-${dateValue}.json`),
  ];
  let data = null;
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed._date === dateValue) { data = parsed; break; }
    } catch {}
  }
  if (!data) return null;
  try {
    const matches = data.matches && data.matches[key];
    if (!Array.isArray(matches) || !matches.length) return null;
    return { matches, snapshot: true, at: data._at || null };
  } catch {
    return null;
  }
}

async function getDivisionMatches(key, dateValue) {
  const div = DIVISIONS[key];
  if (!div) throw new Error('unknown division');
  const ruDate = toRuDate(dateValue) || moscowDateString();
  const cacheKey = `matches:${key}:${ruDate}`;
  const fresh = cacheGet(cacheKey);
  if (fresh) return { matches: fresh, snapshot: false, at: null };

  const url = `${MASS_MEDIA}?league=${div.id}&date=${encodeURIComponent(ruDate)}&status=4&apikey=${API_KEY}`;
  let json;
  try {
    json = await outboundFetch(url, {
      Referer: 'https://bigsports.ru/',
      Origin: 'https://bigsports.ru',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    });
  } catch (err) {
    // честно: живые данные недоступны — покажем снимок той же даты с явной меткой
    const stale = cacheGet(cacheKey, { allowStale: true });
    if (stale) return { matches: stale, snapshot: true, at: null };
    const snapshot = loadSnapshot(key, dateValue);
    if (snapshot) return snapshot;
    throw new Error(`перечень ${div.name} недоступен: ${err.message}`);
  }

  const matches = [];
  for (const seasonKey of Object.keys(json)) {
    const season = json[seasonKey];
    for (const matchId of Object.keys(season)) {
      const entry = season[matchId];
      const obj = entry && entry.object ? entry.object : {};
      const title = obj.post_title || '';
      const homeScore = entry && entry.home_score !== '' && entry.home_score !== null ? entry.home_score : null;
      const awayScore = entry && entry.away_score !== '' && entry.away_score !== null ? entry.away_score : null;
      matches.push({
        id: entry && entry.id ? entry.id : Number(matchId),
        title,
        homeScore: homeScore === null ? null : Number(homeScore),
        awayScore: awayScore === null ? null : Number(awayScore),
        seasonId: entry && entry.seasonID ? entry.seasonID : null,
        division: key,
      });
    }
  }

  cacheSet(cacheKey, matches, CACHE_TTL.list);
  return { matches, snapshot: false, at: null };
}

function normalizeMatch(data) {
  const info = data.gameInfo || {};
  const score = info.score || {};
  const events = Array.isArray(data.events) ? data.events : [];
  TeamNames.normalizeEvents(events);
  const isGoal = (e) => e && (
    e.event_id === 13
    || /^Гол$/i.test(String(e.e_name || '').trim())
    || (e.params && e.params.outlined && /^goal/i.test(String(e.params.outlined.icon || '')))
  );
  const goals = events
    .filter(isGoal)
    .map((e) => ({
      minutes: (e.params && e.params.minutes) || null,
      team: (e.params && e.params.team) || null,
      isHome: e.is_home === true,
      icon: (e.params && e.params.outlined && e.params.outlined.icon) || 'goal_f',
      score: (e.params && e.params.outlined && e.params.outlined.score) || null,
      clock: e.timeevent || null,
    }));

  const finished = info.livematch === 'Завершён';
  const ttl = finished ? CACHE_TTL.finished : CACHE_TTL.live;

  return {
    result: {
      gameInfo: {
        division_name: info.division_name || null,
        division_id: info.division_id || null,
        date: info.date || null,
        score_period: score.score_period || null,
        livematch: info.livematch || null,
        sport: info.sport || null,
        score: {
          home: score.home ?? null,
          away: score.away ?? null,
          score_period: score.score_period || null,
        },
        teams: {
          home: { name: TeamNames.normalizeTeamName((info.teams && info.teams.home && info.teams.home.name) || ''), logo: (info.teams && info.teams.home && info.teams.home.logo) || null },
          away: { name: TeamNames.normalizeTeamName((info.teams && info.teams.away && info.teams.away.name) || ''), logo: (info.teams && info.teams.away && info.teams.away.logo) || null },
        },
      },
      events,
      goals,
    },
    ttl,
  };
}

async function getMatchInfo(matchId, { force = false } = {}) {
  const key = `match:${matchId}`;
  if (!force) {
    const fresh = cacheGet(key);
    if (fresh) return fresh;
  }

  const url = `${MATCH_INFO}?endpoint=match/info&match_id=${matchId}&site=b&lang=ru&team_lang=ru`;
  let json;
  try {
    json = await outboundFetch(url);
  } catch (err) {
    const stale = cacheGet(key, { allowStale: true });
    if (stale) return stale;
    throw new Error(`матч недоступен: ${err.message}`);
  }
  if (!json || !json.is_success || !json.data) return null;

  const { result, ttl } = normalizeMatch(json.data);
  cacheSet(key, result, ttl);
  return result;
}

/* ---------- Роутинг ---------- */

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const segments = url.pathname.split('/').filter(Boolean);

  if (segments[0] === 'api') {
    const [, endpoint, param] = segments;

    if (endpoint === 'divisions') {
      const date = url.searchParams.get('date') || moscowDateString();
      const key = url.searchParams.get('division');
      const sport = url.searchParams.get('sport');
      const sportKeys = sport === 'hockey'
        ? Object.keys(DIVISIONS).filter((k) => k.startsWith('rhl_'))
        : sport === 'football'
          ? Object.keys(DIVISIONS).filter((k) => !k.startsWith('rhl_'))
          : null;
      const keys = key && DIVISIONS[key] ? [key] : (sportKeys || Object.keys(DIVISIONS));

      try {
        const response = {};
        const snapshotDivisions = [];
        let snapshotAt = null;
        // честно — по одному дивизиону, без штурма
        for (const k of keys) {
          try {
            const { matches, snapshot, at } = await getDivisionMatches(k, date);
            response[k] = matches;
            if (snapshot) {
              snapshotDivisions.push(k);
              if (at) snapshotAt = at;
            }
          } catch (err) {
            // дивизион недоступен и нет снимка — пропускаем, фронт покажет пустое состояние
            response[k] = [];
          }
        }
        if (snapshotDivisions.length) {
          response._meta = {
            snapshot: true,
            date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
            divisions: snapshotDivisions,
            at: snapshotAt || null,
          };
        }
        sendJson(res, 200, response, { maxAge: 8 });
      } catch (err) {
        sendJson(res, 502, { error: err.message });
      }
      return;
    }

    if (endpoint === 'match' && param) {
      const id = Number(param);
      if (!Number.isInteger(id)) {
        sendJson(res, 400, { error: 'bad match id' });
        return;
      }
      try {
        const force = url.searchParams.get('fresh') === '1';
        const data = await getMatchInfo(id, { force });
        // завершённые матчи не меняются — кэшируем дольше; живые — коротко
        const finished = data && data.gameInfo && data.gameInfo.livematch === 'Завершён';
        const maxAge = finished ? 3600 : 8;
        sendJson(res, 200, data || null, { maxAge });
      } catch (err) {
        sendJson(res, 502, { error: err.message });
      }
      return;
    }

    if (endpoint === 'history' && param === 'remember') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'POST required' });
        return;
      }
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 2_000_000) req.destroy(); });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const sport = payload.sport === 'hockey' ? 'hockey' : 'football';
          const file = path.join(ROOT, 'data', sport === 'hockey' ? 'hockey-history.json' : 'history.json');
          let current = null;
          try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { current = null; }
          if (Array.isArray(current)) current = { matches: current };
          if (!current || !Array.isArray(current.matches)) current = { matches: [] };
          const matches = current.matches;
          const ids = new Set(matches.map((m) => m && m.id));
          let added = 0;
          for (const m of (Array.isArray(payload.matches) ? payload.matches : [])) {
            if (!m || !m.id || !m.division || !m.day || m.homeScore == null || m.awayScore == null) continue;
            if (ids.has(m.id)) continue;
            matches.push({
              id: m.id, division: m.division, day: m.day,
              home: TeamNames.normalizeTeamName(m.home || ''),
              away: TeamNames.normalizeTeamName(m.away || ''),
              homeScore: Number(m.homeScore), awayScore: Number(m.awayScore), periodScore: m.periodScore || null,
              timeText: m.timeText || null, logos: m.logos || { home: null, away: null }, status: 'finished', loaded: false,
            });
            ids.add(m.id); added += 1;
          }
          if (added > 0) {
            current.matches = matches;
            current.days = new Set(matches.map((m) => m && m.day).filter(Boolean)).size;
            current.generatedAt = new Date().toISOString();
            fs.writeFileSync(file, JSON.stringify(current));
          }
          sendJson(res, 200, { ok: true, added, total: matches.length }, { maxAge: 0 });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
      });
      return;
    }

    if (endpoint === 'snapshot') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'POST required' });
        return;
      }
      const date = url.searchParams.get('date');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
        sendJson(res, 400, { error: 'bad date (ожидается YYYY-MM-DD)' });
        return;
      }
      try {
        // динамический импорт — server.js (CJS) не может требовать ESM напрямую
        const { buildSnapshot } = await import('./snapshot-builder.mjs');
        const outDir = path.join(ROOT, 'data');
        let existing = null;
        try {
          existing = JSON.parse(fs.readFileSync(path.join(outDir, `snapshot-${date}.json`), 'utf8'));
        } catch { /* снимка нет — собираем с нуля */ }
        const result = await buildSnapshot({ date, outDir, concurrency: 4, existing });
        const matchedCount = Object.values(result.snapshot.matches).reduce((a, arr) => a + arr.length, 0);
        sendJson(res, 200, {
          ok: true,
          date,
          newCount: result.newCount,
          reusedCount: result.reusedCount,
          matchedCount,
          errors: result.errors,
        }, { maxAge: 0 });
      } catch (err) {
        sendJson(res, 502, { error: err.message });
      }
      return;
    }

    sendJson(res, 404, { error: 'unknown api endpoint' });
    return;
  }

  serveStatic(req, res);
}

if (require.main === module) {
  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
    });
  });

  server.listen(PORT, () => {
    console.log(`Antibet → http://localhost:${PORT}`);
  });
}

module.exports = {
  DIVISIONS,
  CACHE_TTL,
  moscowDateString,
  toRuDate,
  normalizeMatch,
  getDivisionMatches,
  getMatchInfo,
  loadSnapshot,
};
