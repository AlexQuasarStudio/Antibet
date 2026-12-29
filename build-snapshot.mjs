#!/usr/bin/env node
/**
 * build-snapshot.mjs — собирает снимок дивизионов на дату.
 *
 * Использование:
 *   node build-snapshot.mjs [--date=YYYY-MM-DD] [--out-dir=data]
 *
 * Получает перечни дивизионов (mass_media) и детали каждого матча (match/info)
 * с той же политикой вежливости, что и локальный сервер (по одному запросу,
 * пауза между запросами). Записывает data/snapshot-<date>.json
 * в той же форме, что использует фронтенд (full matches with goals/events).
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DIVISIONS, getDivisionMatches, getMatchInfo } from './server.js';

/* ---------- аргументы ---------- */
const args = process.argv.slice(2);
let date = null;
let outDir = 'data';
for (const arg of args) {
  if (arg.startsWith('--date=')) date = arg.slice('--date='.length);
  else if (arg.startsWith('--out-dir=')) outDir = arg.slice('--out-dir='.length);
  else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node build-snapshot.mjs [--date=YYYY-MM-DD] [--out-dir=data]');
    process.exit(0);
  }
}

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

if (!date) date = moscowIso();
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`Некорректная дата: ${date} (ожидается YYYY-MM-DD)`);
  process.exit(2);
}

/* ---------- утилиты ---------- */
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
  const clean = (s) => s.replace(/ люб\.| am\.| люб/gi, '').trim();
  const m = String(title || '').match(/^(.+?)\s+vs\.?\s+(.+?)(?:\s+\d{4}-\d{2}-\d{2})?$/i);
  if (!m) return { home: '', away: '' };
  return { home: clean(m[1]), away: clean(m[2]) };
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
function moscowStampStr(date = new Date()) {
  return moscowStamp(date);
}

/* ---------- сборка ---------- */
const targetDate = date;
const at = moscowStampStr();
const result = { _date: targetDate, _at: at, matches: {} };
const errors = [];

for (const key of Object.keys(DIVISIONS)) {
  const div = DIVISIONS[key];
  let list = [];
  try {
    const { matches } = await getDivisionMatches(key, targetDate);
    list = Array.isArray(matches) ? matches : [];
  } catch (err) {
    errors.push(`${key}: перечень недоступен (${err.message})`);
    result.matches[key] = [];
    continue;
  }

  const full = [];
  for (const m of list) {
    const raw = m;
    const title = raw.title || '';
    const { home, away } = parseTitle(title);
    const stub = {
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
      // детали недоступны — оставляем заглушку честно (статус не выдумываем)
      errors.push(`${key}/${raw.id}: детали недоступны (${err.message})`);
    }

    full.push(stub);
  }

  result.matches[key] = full;
}

if (result.matches.a.length === 0 && result.matches.b.length === 0 && result.matches.d.length === 0 && result.matches.e.length === 0) {
  console.error('Ошибка: список дивизионов пуст — снимок не создан');
  if (errors.length) console.error('  ' + errors.join('\n  '));
  process.exit(1);
}

if (errors.length) {
  console.error('Предупреждения при сборке:');
  for (const e of errors) console.error('  ' + e);
}

const out = path.join(outDir, `snapshot-${targetDate}.json`);
mkdirSync(outDir, { recursive: true });
writeFileSync(out, JSON.stringify(result, null, 2));

const counts = Object.entries(result.matches).map(([k, arr]) => `${k}:${arr.length}`).join(' ');
console.log(`Снимок записан: ${out} (${counts})`);
console.log(`  дату: ${result._date} · время сборки: ${result._at}`);
if (errors.length) console.log(`  предупреждения: ${errors.length}`);
