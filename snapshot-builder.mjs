/**
 * snapshot-builder.mjs — инкрементальный сборщик снимков дивизионов.
 *
 * buildSnapshot({ date, outDir, concurrency, existing, onProgress }) →
 *   { snapshot, file, newCount, reusedCount, errors, freshCount }
 *
 * ИСПОЛЬЗУЕТ getDivisionMatches/getMatchInfo (server.js) — тот же готовый
 * код, что и веб-сервер. При наличии существующего снимка заново
 * тянет только изменённые/новые матчи (по сравнению id+score+status).
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DIVISIONS, getDivisionMatches, getMatchInfo } from './server.js';
import TeamNames from './team-names.js';

function moscowIso(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = fmt.formatToParts(d);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function moscowStamp(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  return `${fmt.format(d)} Europe/Moscow`;
}
function formatTime(dateStr) {
  if (!dateStr) return null;
  const parts = dateStr.split(' ');
  if (parts.length > 1) return parts[1].slice(0, 5);
  return dateStr.slice(11, 16);
}
function statusFromMatch(gameInfo) {
  const live = gameInfo && gameInfo.livematch;
  if (live === 'Live') return 'live';
  if (live === 'Завершён') return 'finished';
  return 'scheduled';
}
function parseTitle(title) {
  const clean = (s) => String(s).replace(/<[^>]+>/g, '').trim();
  const m = String(title || '').match(/^(.+?)\s+vs\.?\s+(.+?)(?:\s+\d{4}-\d{2}-\d{2})?$/i);
  if (!m) return { home: '', away: '' };
  return {
    home: TeamNames.normalizeTeamName(clean(m[1])),
    away: TeamNames.normalizeTeamName(clean(m[2])),
  };
}
function goalsFromEvents(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((e) => e && e.event_id === 13)
    .map((e) => ({
      minutes: (e.params && e.params.minutes) || null,
      team: (e.params && e.params.team) || null,
      isHome: e.is_home === true,
      icon: (e.params && e.params.outlined && e.params.outlined.icon) || 'goal_f',
      score: (e.params && e.params.outlined && e.params.outlined.score) || null,
      clock: e.timeevent || null,
    }));
}

function reuseExisting(ex, raw) {
  // Переиспользуем существующий снимок, если матч не изменился по id/скору.
  // Статус и время берём из снимка (список без них), но голы проверяем по score.
  if (!ex || !raw) return false;
  if (ex.id !== raw.id) return false;
  if (ex.loaded !== true) return false;
  if ((ex.homeScore ?? null) !== (raw.homeScore ?? null)) return false;
  if ((ex.awayScore ?? null) !== (raw.awayScore ?? null)) return false;
  return true;
}

function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

async function withConcurrency(items, limit, fn) {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
}

async function fetchOne(key, raw, existing, errors) {
  const title = raw.title || '';
  const { home, away } = parseTitle(title);
  const stub = existing && existing.loaded === true
    ? { ...existing }
    : {
        id: raw.id,
        title,
        division: raw.division || key,
        home: raw.home || home,
        away: raw.away || away,
        homeScore: raw.homeScore ?? null,
        awayScore: raw.awayScore ?? null,
        seasonId: raw.seasonId ?? null,
        status: (raw.homeScore !== null && raw.awayScore !== null) ? 'finished' : 'scheduled',
        periodScore: null,
        timeText: null,
        logos: raw.logos || { home: null, away: null },
        goals: [],
        events: [],
        loaded: false,
      };
  if (!stub.title) stub.title = title;
  if (!stub.home) stub.home = home;
  if (!stub.away) stub.away = away;
  if (stub.homeScore === undefined || stub.homeScore === null) stub.homeScore = raw.homeScore ?? stub.homeScore;
  if (stub.awayScore === undefined || stub.awayScore === null) stub.awayScore = raw.awayScore ?? stub.awayScore;

  try {
    const detail = await getMatchInfo(raw.id);
    if (detail && detail.gameInfo) {
      const info = detail.gameInfo;
      const score = info.score || {};
      const teams = info.teams || {};
      stub.homeScore = score.home !== undefined && score.home !== null ? score.home : stub.homeScore;
      stub.awayScore = score.away !== undefined && score.away !== null ? score.away : stub.awayScore;
      stub.periodScore = score.score_period || stub.periodScore;
      stub.status = statusFromMatch(info);
      stub.timeText = formatTime(info.date) || stub.timeText;
      if (teams.home && teams.home.name) stub.home = teams.home.name;
      if (teams.away && teams.away.name) stub.away = teams.away.name;
      if (teams.home || teams.away) {
        stub.logos = {
          home: (teams.home && teams.home.logo) || null,
          away: (teams.away && teams.away.logo) || null,
        };
      }
      stub.events = Array.isArray(detail.events) ? detail.events : [];
      stub.goals = Array.isArray(detail.goals) ? detail.goals : goalsFromEvents(stub.events);
      stub.loaded = true;
    }
  } catch (err) {
    errors.push(`${key}/${raw.id}: детали недоступны (${err.message})`);
  }
  return TeamNames.normalizeMatch(stub);
}

export async function buildSnapshot({
  date,
  outDir = 'data',
  concurrency = 4,
  existing = null,
  onProgress = null,
} = {}) {
  const targetDate = date || moscowIso();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    throw new Error(`Некорректная дата: ${targetDate} (ожидается YYYY-MM-DD)`);
  }

  const errors = [];
  const result = { _date: targetDate, _at: moscowStamp(), matches: {}, _errors: errors };

  // 1. Перечни дивизионов
  const lists = {};
  for (const key of Object.keys(DIVISIONS)) {
    try {
      const { matches } = await getDivisionMatches(key, targetDate);
      lists[key] = Array.isArray(matches) ? matches : [];
    } catch (err) {
      errors.push(`${key}: перечень недоступен (${err.message})`);
      lists[key] = [];
    }
  }

  // 2. Старый снимок → карта id → матч
  const reusedById = new Map();
  if (existing && existing.matches) {
    for (const key of Object.keys(DIVISIONS)) {
      const arr = existing.matches[key];
      if (!Array.isArray(arr)) continue;
      for (const m of arr) {
        if (m && m.id) reusedById.set(`${key}|${m.id}`, m);
      }
    }
  }

  // 3. Решаем, что тянем заново
  const pending = []; // { key, raw, existing }
  for (const key of Object.keys(lists)) {
    result.matches[key] = [];
    for (const raw of lists[key]) {
      const ex = reusedById.get(`${key}|${raw.id}`);
      if (reuseExisting(ex, raw)) {
        result.matches[key].push(TeamNames.normalizeMatch(ex));
      } else {
        pending.push({ key, raw, existing: ex && ex.loaded === true ? ex : null });
      }
    }
  }

  // 4. Параллельная загрузка только свежих матчей (ограниченная параллельность)
  let done = 0;
  const total = pending.length;
  const freshById = new Map();
  await withConcurrency(pending, concurrency, async ({ key, raw, existing }) => {
    const stub = await fetchOne(key, raw, existing, errors);
    freshById.set(`${key}|${raw.id}`, stub);
    done += 1;
    if (onProgress) onProgress(done, total, raw.id);
  });

  // 5. Собираем в списочном порядке (старый снимок + новые на правильные места)
  for (const key of Object.keys(lists)) {
    const current = result.matches[key].slice();
    const currentIds = new Set(current.map((m) => m.id));
    // добавляем свежие в правильные позиции по порядку списка
    const merged = [];
    for (const raw of lists[key]) {
      const ex = reusedById.get(`${key}|${raw.id}`);
      if (reuseExisting(ex, raw)) {
        merged.push(TeamNames.normalizeMatch(ex));
      } else {
        const fresh = freshById.get(`${key}|${raw.id}`);
        if (fresh) merged.push(TeamNames.normalizeMatch(fresh));
      }
    }
    result.matches[key] = merged;
  }

  const totalMatches = Object.values(result.matches).reduce((a, arr) => a + arr.length, 0);
  if (totalMatches === 0) {
    throw new Error('список дивизионов пуст — снимок не создан');
  }

  const file = path.join(outDir, `snapshot-${targetDate}.json`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(file, JSON.stringify(result, null, 2));

  return {
    snapshot: result,
    file,
    newCount: freshById.size,
    reusedCount: totalMatches - freshById.size,
    errors,
  };
}
