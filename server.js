'use strict';

/* ============================================================
   Antibet — локальный сервер
   Проксирует Big Sports (их API недоступен напрямую с localhost)
   и отдаёт статический дашборд. Без внешних зависимостей.
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;

const DIVISIONS = {
  a: { id: 143, name: 'Дивизион A' },
  b: { id: 753, name: 'Дивизион B' },
  d: { id: 6997, name: 'Дивизион D' },
  e: { id: 6998, name: 'Дивизион E' },
};

const API_KEY = 'NXbK9dDSoGlGx2TiNFh6po9evLh2iWk9';
const MASS_MEDIA = 'https://api.bigsports.ru/api/mass_media/';
const MATCH_INFO = 'https://bigsports.ru/matchvnew/assets/api/';

/* ---------- Кэш ---------- */

const cache = new Map();
const CACHE_TTL = { matches: 10_000, match: 8_000 };

function cacheGet(key) {
  const item = cache.get(key);
  if (item && Date.now() - item.ts < item.ttl) return item.data;
  cache.delete(key);
  return null;
}

function cacheSet(key, data, ttl) {
  cache.set(key, { data, ts: Date.now(), ttl });
}

const https = require('https');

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
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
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
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' }).end(data);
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
  // input: "YYYY-MM-DD" (MSK) → "DD.MM.YYYY" для API
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-');
  return `${d}.${m}.${y}`;
}

async function getDivisionMatches(key, dateValue) {
  const div = DIVISIONS[key];
  if (!div) throw new Error('unknown division');
  const ruDate = toRuDate(dateValue) || moscowDateString();
  const cacheKey = `matches:${key}:${ruDate}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;

  const url = `${MASS_MEDIA}?league=${div.id}&date=${encodeURIComponent(ruDate)}&status=4&apikey=${API_KEY}`;
  const json = await fetchJson(url, {
    Referer: 'https://bigsports.ru/',
    Origin: 'https://bigsports.ru',
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  });

  const matches = [];
  for (const seasonKey of Object.keys(json)) {
    const season = json[seasonKey];
    for (const matchId of Object.keys(season)) {
      const entry = season[matchId];
      const obj = entry && entry.object ? entry.object : {};
      const title = obj.post_title || '';
      const homeScore = entry && entry.home_score !== '' ? entry.home_score : null;
      const awayScore = entry && entry.away_score !== '' ? entry.away_score : null;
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

  cacheSet(cacheKey, matches, CACHE_TTL.matches);
  return matches;
}

async function getMatchInfo(matchId) {
  const key = `match:${matchId}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const url = `${MATCH_INFO}?endpoint=match/info&match_id=${matchId}&site=b&lang=ru&team_lang=en`;
  const json = await fetchJson(url);
  if (!json || !json.is_success || !json.data) return null;

  const data = json.data;
  const info = data.gameInfo || {};
  const score = info.score || {};
  const events = Array.isArray(data.events) ? data.events : [];
  const goals = events
    .filter((e) => e && e.event_id === 13)
    .map((e) => ({
      minutes: (e.params && e.params.minutes) || null,
      team: (e.params && e.params.team) || null,
      isHome: e.is_home === true,
      icon: (e.params && e.params.outlined && e.params.outlined.icon) || 'goal_f',
      score: (e.params && e.params.outlined && e.params.outlined.score) || null,
      clock: e.timeevent || null,
    }));

  const result = {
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
        home: { name: (info.teams && info.teams.home && info.teams.home.name) || '', logo: (info.teams && info.teams.home && info.teams.home.logo) || null },
        away: { name: (info.teams && info.teams.away && info.teams.away.name) || '', logo: (info.teams && info.teams.away && info.teams.away.logo) || null },
      },
    },
    events,
    goals,
  };

  cacheSet(key, result, CACHE_TTL.match);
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
      const keys = key && DIVISIONS[key] ? [key] : Object.keys(DIVISIONS);

      Promise.all(keys.map((k) => getDivisionMatches(k, date)))
        .then((results) => {
          const response = {};
          keys.forEach((k, idx) => {
            response[k] = results[idx];
          });
          sendJson(res, 200, response);
        })
        .catch((err) => sendJson(res, 502, { error: err.message }));
      return;
    }

    if (endpoint === 'match' && param) {
      const id = Number(param);
      if (!Number.isInteger(id)) {
        sendJson(res, 400, { error: 'bad match id' });
        return;
      }
      getMatchInfo(id)
        .then((data) => sendJson(res, 200, data || null))
        .catch((err) => sendJson(res, 502, { error: err.message }));
      return;
    }

    sendJson(res, 404, { error: 'unknown api endpoint' });
    return;
  }

  serveStatic(req, res);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
  });
});

server.listen(PORT, () => {
  console.log(`Antibet → http://localhost:${PORT}`);
});
