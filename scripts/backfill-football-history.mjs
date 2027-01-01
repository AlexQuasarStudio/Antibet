#!/usr/bin/env node
/* Fetch full-time football history for new 5x5 BudnesLiga divisions from mass_media.
   One request at a time with a polite 1.6s gap; writes data/history.json atomically. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HISTORY_FILE = path.join(ROOT, 'data', 'history.json');
const API = 'https://api.bigsports.ru/api/mass_media/';
const API_KEY = 'NXbK9dDSoGlGx2TiNFh6po9evLh2iWk9';
const DIVISIONS = { c: 1556, f: 6999 };
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};
const only = argValue('divisions', 'c,f').split(',').map((x) => x.trim()).filter((x) => DIVISIONS[x]);
const delayMs = Number(argValue('delay', '1600'));

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function toRuDate(day) {
  const [y, m, d] = day.split('-');
  return `${d}.${m}.${y}`;
}
function shiftDay(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}
function datesBetween(from, to) {
  const out = [];
  for (let d = from; d && d <= to; d = shiftDay(d, 1)) out.push(d);
  return out;
}
function cleanTitle(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+\d{4}-\d{2}-\d{2}$/, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
}
function parseTeams(title) {
  const clean = cleanTitle(title);
  const m = clean.match(/^(.+?)\s+vs\.?\s+(.+)$/i);
  return m ? { home: m[1].trim(), away: m[2].trim() } : { home: '', away: '' };
}
function periodScoreFromStages(stages) {
  if (!stages || typeof stages !== 'object') return null;
  const keys = Object.keys(stages)
    .filter((k) => /^\d+$/.test(k))
    .sort((a, b) => Number(a) - Number(b));
  const parts = [];
  for (const key of keys) {
    const val = stages[key];
    if (!Array.isArray(val) || val.length < 2) continue;
    const h = Number(val[0]), a = Number(val[1]);
    if (Number.isFinite(h) && Number.isFinite(a)) parts.push(`${h}-${a}`);
  }
  return parts.length ? parts.join(' ') : null;
}
function makeRow(entry, divKey, day) {
  const obj = entry && entry.object ? entry.object : {};
  const teams = parseTeams(obj.post_title || '');
  const homeScore = entry.home_score !== '' && entry.home_score != null ? Number(entry.home_score) : null;
  const awayScore = entry.away_score !== '' && entry.away_score != null ? Number(entry.away_score) : null;
  if (!entry.id || homeScore == null || awayScore == null) return null;
  return {
    id: Number(entry.id),
    division: divKey,
    day,
    home: teams.home,
    away: teams.away,
    homeScore,
    awayScore,
    periodScore: periodScoreFromStages(entry.stages),
    seasonId: entry.seasonID ?? entry.season_id ?? null,
    status: 'finished',
    loaded: false,
    timeText: entry.separate_time && entry.separate_time !== '00:00' ? String(entry.separate_time).slice(0, 5) : null,
    logos: {
      home: entry.homePartEmblem || null,
      away: entry.awayPartEmblem || null,
    },
    goals: [],
    events: [],
  };
}
async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      Accept: 'application/json, */*',
      Referer: 'https://bigsports.ru/',
      Origin: 'https://bigsports.ru',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
function writeHistory(data) {
  const tmp = `${HISTORY_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, HISTORY_FILE);
}
function progress(done, total, extra = '') {
  if (done === 1 || done === total || done % 20 === 0) console.log(`[${new Date().toISOString()}] ${done}/${total}${extra}`);
}

async function main() {
  const raw = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const data = Array.isArray(raw) ? { matches: raw } : raw;
  const matches = Array.isArray(data.matches) ? data.matches : [];
  const allDays = [...new Set(matches.map((m) => m && m.day).filter(Boolean))].sort();
  const from = argValue('from', allDays[0] || '2026-07-01');
  const to = argValue('to', allDays[allDays.length - 1] || '2027-01-01');
  const days = datesBetween(from, to);
  const tasks = [];
  for (const div of only) for (const day of days) tasks.push({ div, day });
  const byId = new Map(matches.map((m) => [m.id, m]));
  let added = 0, updated = 0, failed = 0, last = 0, done = 0;

  console.log(`Football history: ${only.map((k) => k + '=' + DIVISIONS[k]).join(', ')}, ${from}..${to}, запросов ${tasks.length}`);
  for (const { div, day } of tasks) {
    const wait = Math.max(0, last + delayMs - Date.now());
    if (wait) await sleep(wait);
    last = Date.now();
    done += 1;
    try {
      const url = `${API}?league=${DIVISIONS[div]}&date=${encodeURIComponent(toRuDate(day))}&status=4&apikey=${API_KEY}`;
      const json = await fetchJson(url);
      let dayAdded = 0;
      for (const seasonKey of Object.keys(json || {})) {
        const season = json[seasonKey];
        if (!season || typeof season !== 'object') continue;
        for (const matchId of Object.keys(season)) {
          const entry = season[matchId];
          if (!entry || typeof entry !== 'object') continue;
          const objDay = entry.separate_date || day;
          const row = makeRow(entry, div, objDay);
          if (!row) continue;
          const existing = byId.get(row.id);
          if (existing && existing.loaded === true) continue;
          if (existing) {
            byId.set(row.id, { ...existing, ...row, loaded: false });
            updated += 1;
          } else {
            byId.set(row.id, row);
            added += 1;
          }
          dayAdded += 1;
        }
      }
      progress(done, tasks.length, ` · ${div} ${day}: ${dayAdded}`);
    } catch (err) {
      failed += 1;
      console.error(`[${new Date().toISOString()}] ${div} ${day}: ${err.message || err}`);
      progress(done, tasks.length, ` · ошибок ${failed}`);
    }
    if (done % 20 === 0) writeHistory(data);
  }

  data.matches = [...byId.values()].sort((a, b) => String(a.day || '').localeCompare(String(b.day || '')) || String(a.division || '').localeCompare(String(b.division || '')) || Number(a.id) - Number(b.id));
  data.generatedAt = new Date().toISOString();
  data.days = [...new Set(data.matches.map((m) => m.day).filter(Boolean))].length;
  writeHistory(data);
  console.log(`Готово: добавлено ${added}, обновлено ${updated}, ошибок ${failed}, всего матчей ${data.matches.length}`);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
