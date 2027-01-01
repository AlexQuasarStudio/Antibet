#!/usr/bin/env node
/* Backfill detailed goals for baked RHL history through the local Antibet server.
   Uses the server's single-request 1.5s throttle; do not raise concurrency. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HISTORY_FILE = path.join(ROOT, 'data', 'hockey-history.json');
const BASE_URL = process.env.ANTIBET_URL || 'http://127.0.0.1:3000';

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}
const days = Number(argValue('days', '30'));
const limit = Number(argValue('limit', '0'));
const startArg = argValue('start', '');
const endArg = argValue('end', '');
const delayMs = Number(argValue('delay', '1600'));
const dryRun = process.argv.includes('--dry-run');

function shiftDay(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function progressLog(done, total, extra = '') {
  if (done === 1 || done === total || done % 25 === 0) {
    console.log(`[${new Date().toISOString()}] ${done}/${total}${extra}`);
  }
}

function isGoalEvent(e) {
  return e && (
    e.event_id === 13
    || /^Гол$/i.test(String(e.e_name || '').trim())
    || (e.params && e.params.outlined && /^goal/i.test(String(e.params.outlined.icon || '')))
  );
}
function extractGoals(events) {
  const periods = [[0, 0], [0, 0], [0, 0]];
  const goals = [];
  let currentPeriod = 1;
  for (const e of (Array.isArray(events) ? events : [])) {
    if (!e) continue;
    const name = String(e.e_name || (e.params && (e.params.name || e.params.event)) || '');
    const pm = name.match(/Начало периода\s*(\d+)/i) || name.match(/^(\d+)\s*период/i);
    if (pm) {
      const n = Number(pm[1]);
      if (n >= 1 && n <= 3) currentPeriod = n;
      continue;
    }
    if (!isGoalEvent(e)) continue;
    const p = Math.max(1, Math.min(3, currentPeriod));
    if (e.is_home === true) periods[p - 1][0] += 1;
    else periods[p - 1][1] += 1;
    const params = e.params || {};
    goals.push({
      minutes: params.minutes || null,
      team: params.team || null,
      isHome: e.is_home === true,
      score: (params.outlined && params.outlined.score) || null,
      clock: e.timeevent || null,
      period: p,
    });
  }
  const periodScore = periods.some((p) => p[0] + p[1] > 0)
    ? periods.map((p) => `${p[0]}-${p[1]}`).join(' ')
    : null;
  return { goals, periodScore };
}

function writeHistory(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

async function fetchMatch(id) {
  const res = await fetch(`${BASE_URL}/api/match/${id}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function main() {
  await sleep(0);
  const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const data = Array.isArray(raw) ? { matches: raw } : raw;
  const matches = Array.isArray(data.matches) ? data.matches : [];
  const maxDay = matches.reduce((mx, m) => (m && m.day && m.day > mx ? m.day : mx), '');
  if (!maxDay) throw new Error('В hockey-history.json нет дат');
  const startDay = startArg || shiftDay(maxDay, -(days - 1));
  const endDay = endArg || maxDay;
  const candidates = matches
    .filter((m) => m && m.id && m.day >= startDay && m.day <= endDay)
    .filter((m) => {
      const goals = Array.isArray(m.goals) ? m.goals.length : 0;
      const total = Number(m.homeScore || 0) + Number(m.awayScore || 0);
      return !goals && (m.loaded !== true || total > 0);
    })
    .sort((a, b) => String(a.day).localeCompare(String(b.day)) || Number(a.id) - Number(b.id));
  const todo = limit > 0 ? candidates.slice(0, limit) : candidates;

  console.log(`RHL backfill: ${startDay}..${endDay}, к загрузке ${todo.length} из ${candidates.length} (всего в файле ${matches.length})`);
  if (dryRun || !todo.length) return;

  const byId = new Map(matches.map((m) => [m.id, m]));
  let done = 0, ok = 0, goalsCount = 0, failed = 0;
  let lastStart = 0;

  for (const item of todo) {
    const wait = Math.max(0, lastStart + delayMs - Date.now());
    if (wait) await sleep(wait);
    lastStart = Date.now();
    done += 1;
    try {
      const payload = await fetchMatch(item.id);
      const info = (payload && payload.gameInfo) || {};
      const status = info.livematch === 'Завершён' ? 'finished' : null;
      if (!status || !info.score || info.score.home == null || info.score.away == null) {
        failed += 1;
        progressLog(done, todo.length, ` · ${item.id} пропущен`);
        continue;
      }
      const events = Array.isArray(payload.events) ? payload.events : [];
      const extracted = extractGoals(events);
      const goals = extracted.goals.length
        ? extracted.goals.map((g) => ({ ...g, team: g.isHome ? item.home : item.away }))
        : (Array.isArray(payload.goals) ? payload.goals : []);
      const periodScore = (info.score && info.score.score_period) || extracted.periodScore || item.periodScore || null;

      const updated = {
        ...item,
        homeScore: Number(info.score.home),
        awayScore: Number(info.score.away),
        periodScore,
        loaded: true,
        status: 'finished',
        goals,
        source: 'history',
      };
      const idx = matches.findIndex((m) => m && m.id === item.id);
      if (idx >= 0) matches[idx] = updated;
      byId.set(item.id, updated);
      ok += 1;
      goalsCount += goals.length;
    } catch (err) {
      failed += 1;
      console.error(`[${new Date().toISOString()}] ${item.id}: ${err.message || err}`);
    }
    progressLog(done, todo.length, ` · ok=${ok} · шайб=${goalsCount} · ошибок=${failed}`);
    if (!dryRun && done % 25 === 0) writeHistory(HISTORY_FILE, data);
  }

  if (!dryRun) {
    data.matches = matches;
    data._backfilledAt = new Date().toISOString();
    writeHistory(HISTORY_FILE, data);
  }
  console.log(`Готово: обработано ${done}, с деталями ${ok}, шайб ${goalsCount}, ошибок ${failed}`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
