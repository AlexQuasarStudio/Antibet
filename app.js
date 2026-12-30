'use strict';

/* ============================================================
   Antibet — живой дашборд 5×5 BudnesLiga
   Человеческий ритм: перечень - один раз, голы - по одному,
   лениво, без параллельных штурмов.
   ============================================================ */

const CONFIG = {
  divisions: [
    { key: 'a', name: 'Дивизион A', short: 'A' },
    { key: 'b', name: 'Дивизион B', short: 'B' },
    { key: 'd', name: 'Дивизион D', short: 'D' },
    { key: 'e', name: 'Дивизион E', short: 'E' },
  ],
  pollMs: 60_000,
  timezone: 'Europe/Moscow',
};

/* ---------- Утилиты дат ---------- */

function moscowParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: CONFIG.timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value;
  return {
    year: get('year'), month: get('month'), day: get('day'),
    hour: get('hour'), minute: get('minute'), second: get('second'),
  };
}

function moscowDateInputValue(d = new Date()) {
  const p = moscowParts(d);
  return `${p.year}-${p.month}-${p.day}`;
}

/* ---------- Состояние ---------- */

const state = {
  date: moscowDateInputValue(),
  activeDivision: 'a',
  divisions: new Map(), // key -> { division, matches: [match] }
  loading: false,
  listLoaded: false,
  lastUpdate: null,
  lastSuccessAt: null, // ms — время последнего успешного обновления
  timer: null,
  loadGeneration: 0, // инкрементируется при смене даты — старый цикл прекращается
  snapshot: null, // { date, divisions, at } — замороженный снимок, явно помеченный
  view: 'matches', // 'matches' | 'report'
  wallet: null, // { balance, bets: [] }
  filterStatus: 'all', // 'all' | 'finished' | 'live' | 'scheduled'
  filterTeam: 'all',
  sortFresh: true, // true = сначала свежие
  dateCache: new Map(), // date -> { divisions: Map, snapshot: object|null } — уже загруженные дни
};

/* ---------- DOM ---------- */

const $ = (sel) => document.querySelector(sel);
const els = {
  clock: $('#clock'),
  datePicker: $('#date-picker'),
  refreshBtn: $('#refresh-btn'),
  sumTotal: $('#sum-total'),
  sumFinished: $('#sum-finished'),
  sumLive: $('#sum-live'),
  sumGoals: $('#sum-goals'),
  tabs: $('#tabs'),
  statusLine: $('#status-line'),
  matches: $('#matches'),
  viewTabs: document.querySelectorAll('.view-tab'),
  viewMatches: $('#matches'),
  viewReport: $('#report-view'),
  statusFilterChips: document.querySelectorAll('#status-filters .filter-chip'),
  teamFilter: $('#team-filter'),
  sortToggle: $('#sort-toggle'),
  standingsBody: $('#standings-body'),
  reportTitle: $('#report-title'),
  reportProgressText: $('#report-progress-text'),
  reportProgressFill: $('#report-progress-fill'),
  reportTotals: $('#report-totals'),
  reportTeams: $('#report-teams'),
  recommendationBox: $('#recommendation-box'),
  walletBox: $('#wallet-box'),
  simulationBox: $('#simulation-box'),
  historyBox: $('#history-box'),
  snapshotBtn: $('#snapshot-btn'),
  snapshotPanel: $('#snapshot-panel'),
  snapshotDate: $('#snapshot-date'),
  snapshotBuild: $('#snapshot-build'),
  snapshotFeedback: $('#snapshot-feedback'),
  updateLine: $('#update-line'),
  updateLineText: $('#update-line-text'),
  updateLineWarn: $('#update-line-warn'),
};

/* ---------- Локальный кэш (переживает перезагрузку страницы) ----------
   Загруженные матчи (счёт, голы, события) храним в localStorage по дате.
   При перезагрузке показываем их мгновенно и повторно НЕ загружаем. */

const CACHE_PREFIX = 'antibet_cache_v1:';

function cacheKeyFor(date) {
  return CACHE_PREFIX + date;
}

function saveCacheNow() {
  try {
    if (!state.divisions || !state.divisions.size) return;
    const matches = {};
    for (const [key, entry] of state.divisions) matches[key] = entry.matches;
    const payload = {
      savedAt: Date.now(),
      snapshot: state.snapshot || null,
      lastSuccessAt: state.lastSuccessAt || null,
      matches,
    };
    const json = JSON.stringify(payload);
    try {
      localStorage.setItem(cacheKeyFor(state.date), json);
    } catch {
      // квота — удаляем кэши других дат и пробуем снова
      const others = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(CACHE_PREFIX) && k !== cacheKeyFor(state.date)) others.push(k);
      }
      for (const k of others) localStorage.removeItem(k);
      localStorage.setItem(cacheKeyFor(state.date), json);
    }
  } catch { /* приватный режим / нет места — не страшно */ }
}

let saveCacheTimer = null;
function scheduleSaveCache() {
  if (saveCacheTimer) return;
  saveCacheTimer = setTimeout(() => { saveCacheTimer = null; saveCacheNow(); }, 500);
}

function flushCacheSave() {
  if (saveCacheTimer) { clearTimeout(saveCacheTimer); saveCacheTimer = null; }
  saveCacheNow();
}

function hydrateFromCache() {
  try {
    const raw = localStorage.getItem(cacheKeyFor(state.date));
    if (!raw) return false;
    const data = JSON.parse(raw);
    if (!data || !data.matches || typeof data.matches !== 'object') return false;
    const map = new Map();
    let any = false;
    for (const div of CONFIG.divisions) {
      const arr = Array.isArray(data.matches[div.key]) ? data.matches[div.key] : [];
      if (arr.length) any = true;
      map.set(div.key, { division: div, matches: arr });
    }
    if (!any) return false;
    state.divisions = map;
    state.snapshot = data.snapshot || null;
    state.lastSuccessAt = typeof data.lastSuccessAt === 'number' ? data.lastSuccessAt : (data.savedAt || null);
    state.listLoaded = true;
    return true;
  } catch { return false; }
}

/* ---------- Метка последнего успешного обновления ---------- */

const STALE_AFTER_MS = 30 * 60 * 1000;

function parseMoscowStamp(stamp) {
  // "30.12.2026, 11:50:16 Europe/Moscow"
  const m = String(stamp || '').match(/(\d{2})\.(\d{2})\.(\d{4})[,\s]+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [, dd, mm, yyyy, hh, mi, ss] = m;
  // Москва — UTC+3 круглый год
  const t = Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh) - 3, Number(mi), Number(ss || 0));
  return Number.isFinite(t) ? t : null;
}

function renderUpdateLine() {
  if (!els.updateLine || !els.updateLineText) return;
  const snapTs = state.snapshot && state.snapshot.at ? parseMoscowStamp(state.snapshot.at) : null;
  const ts = snapTs || state.lastSuccessAt || null;
  const warn = els.updateLineWarn;
  if (!ts) {
    els.updateLine.classList.remove('stale');
    els.updateLineText.textContent = 'Последнее успешное обновление: —';
    if (warn) warn.hidden = true;
    return;
  }
  const p = moscowParts(new Date(ts));
  const time = `${p.hour}:${p.minute}:${p.second}`;
  const date = `${p.day}.${p.month}.${p.year}`;
  els.updateLineText.textContent = `Последнее успешное обновление: ${time} МСК (${date})`;
  const stale = Date.now() - ts > STALE_AFTER_MS;
  els.updateLine.classList.toggle('stale', stale);
  if (warn) {
    warn.hidden = !stale;
    if (stale) warn.textContent = 'Снимок старше 30 минут — данные могли устареть';
  }
}

/* ---------- Сетевые функции ----------
   Локальный прокси (/api/*) → полный live-режим.
   Если /api недоступен (статический хостинг, напр. GitHub Pages),
   откатываемся на снимок, собранный в CI — данные заморозка. */

async function fetchDivisions(date) {
  try {
    const res = await fetch(`/api/divisions?date=${encodeURIComponent(date)}`);
    if (res.ok) return await res.json();
  } catch { /* локальный прокси недоступен — переходим к снимку */ }
  const snap = await fetch(`/data/snapshot-${date}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!snap || !snap.matches) throw new Error(`данных для ${date} нет`);
  const out = {};
  for (const key of ['a', 'b', 'd', 'e']) {
    out[key] = Array.isArray(snap.matches[key]) ? snap.matches[key] : [];
  }
  out._meta = {
    snapshot: true,
    pages: true,
    date: snap._date || date,
    divisions: Object.keys(snap.matches).filter((k) => snap.matches[k] && snap.matches[k].length),
    at: snap._at || null,
  };
  return out;
}

async function fetchMatchInfo(matchId) {
  try {
    const res = await fetch(`/api/match/${matchId}`);
    if (res.ok) {
      const data = await res.json();
      if (data) return data;
    }
  } catch { /* локальный прокси недоступен — детали уже в снимке */ }
  return null; // статус/голы заморожены в снимке — ничего не выдумываем
}

/* ---------- Парсинг ---------- */

function parseTitle(title) {
  // "Герта люб. vs Айнтрахт люб. 2026-12-29"
  const clean = (s) => s.replace(/ люб\.| am\.| люб/gi, '').trim();
  const m = title.match(/^(.+?)\s+vs\.?\s+(.+?)(?:\s+\d{4}-\d{2}-\d{2})?$/i);
  if (!m) return { home: '', away: '' };
  return { home: clean(m[1]), away: clean(m[2]) };
}

function extractGoals(events) {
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

function statusFromMatch(gameInfo) {
  const live = gameInfo && gameInfo.livematch;
  if (live === 'Live') return 'live';
  if (live === 'Завершён') return 'finished';
  return 'scheduled';
}

function formatTime(dateStr) {
  // "29.12.2026 07:30" -> "07:30"
  if (!dateStr) return null;
  const parts = dateStr.split(' ');
  if (parts.length > 1) return parts[1].slice(0, 5);
  return dateStr.slice(11, 16);
}

/* ---------- Виртуальные деньги ---------- */

const WALLET_KEY = 'antibet_wallet_v1';
const WALLET_START = 10_000;

function loadWallet() {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    if (!raw) return { balance: WALLET_START, bets: [] };
    const parsed = JSON.parse(raw);
    if (typeof parsed.balance !== 'number' || !Array.isArray(parsed.bets)) return { balance: WALLET_START, bets: [] };
    return parsed;
  } catch {
    return { balance: WALLET_START, bets: [] };
  }
}

function saveWallet() {
  try { localStorage.setItem(WALLET_KEY, JSON.stringify(state.wallet)); } catch { /* приватный режим */ }
}

function walletReset() {
  state.wallet = { balance: WALLET_START, bets: [] };
  saveWallet();
  renderReport();
}

function betEvaluate(bet) {
  const m = collectAllMatches().find((x) => x.id === bet.matchId)
    || computeCachedDivisionMatches().find((x) => x.id === bet.matchId);
  if (!m) return 'pending';
  if (m.status !== 'finished') return 'pending';
  if (bet.outcome === 'draw') return m.homeScore === m.awayScore ? 'won' : 'lost';
  if (bet.outcome === 'home') return m.homeScore > m.awayScore ? 'won' : 'lost';
  if (bet.outcome === 'away') return m.awayScore > m.homeScore ? 'won' : 'lost';
  return 'pending';
}

/* ---------- Оценка коэффициентов (виртуальная, не реальные ставки) ---------- */
/* 1X2 из win-rate команд + нормализация и букмекерский маклер 8%.
   Это оценочные коэффициенты для симуляции, не реальные объявления букмекера. */

function estimateOdds(homeName, awayName, allMatches) {
  const h = teamStats(homeName, allMatches);
  const a = teamStats(awayName, allMatches);
  let finished = 0, draws = 0;
  for (const m of allMatches) {
    if (m.status !== 'finished') continue;
    if (m.homeScore === null || m.awayScore === null) continue;
    finished += 1;
    if (m.homeScore === m.awayScore) draws += 1;
  }
  const hBase = h.finished > 0 ? h.wins / h.finished : 0.30;
  const aBase = a.finished > 0 ? a.wins / a.finished : 0.30;
  // нижний порог 10% — без честных наблюдаемых ничьих ставим реалистичный минимум
  const pDrawRaw = Math.max(0.10, finished > 0 ? draws / finished : 0.28);
  const total = hBase + aBase + pDrawRaw;
  const pHome = hBase / total;
  const pAway = aBase / total;
  const pDraw = pDrawRaw / total;
  const margin = 1.08; // 8% букмекерского макляра
  const odds = (p) => Math.max(1.10, Math.round((1 / p / margin) * 100) / 100);
  return { home: odds(pHome), draw: odds(pDraw), away: odds(pAway) };
}

function evaluateWallet() {
  let changed = false;
  for (const bet of state.wallet.bets) {
    if (bet.status === 'pending') {
      const result = betEvaluate(bet);
      if (result !== 'pending') {
        bet.status = result === 'won' ? 'won' : 'lost';
        const odds = bet.odds || 1.5;
        bet.odds = odds;
        bet.payout = result === 'won' ? Math.round(bet.stake * odds) : 0;
        if (result === 'won') state.wallet.balance += bet.payout;
        changed = true;
      }
    }
  }
  if (changed) { saveWallet(); }
}

/* ---------- Статистика матча ---------- */

function minSec(s) {
  const parts = String(s || '').split(':').map((x) => Number(x));
  if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) return parts[0] * 60 + parts[1];
  return null;
}

function firstGoal(m) {
  if (!m.goals || !m.goals.length) return null;
  return [...m.goals].sort((a, b) => (minSec(a.minutes) ?? Infinity) - (minSec(b.minutes) ?? Infinity))[0] || null;
}

function periodSplits(m) {
  const tokens = String(m.periodScore || '').trim().split(/\s+/).filter(Boolean);
  const periods = [];
  for (const t of tokens) {
    const parts = t.split('-').map((x) => Number(x));
    if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) periods.push([parts[0], parts[1]]);
  }
  return periods;
}

function cardCounts(m) {
  const res = new Map(); // teamName -> { yellow: 0, red: 0 }
  for (const e of (m.events || [])) {
    if (!e) continue;
    const id = e.event_id;
    if (id !== 36 && id !== 37) continue;
    const team = (e.params && e.params.team) || (e.is_home === true ? m.home : m.away);
    if (!team) continue;
    const entry = res.get(team) || { yellow: 0, red: 0 };
    if (id === 36) entry.yellow += 1;
    if (id === 37) entry.red += 1;
    res.set(team, entry);
  }
  return res;
}

function teamCardTotals(teamName, matches) {
  let yellow = 0, red = 0;
  for (const m of matches) {
    if (m.status !== 'finished' && m.status !== 'live') continue;
    const cards = cardCounts(m);
    const c = cards.get(teamName);
    if (c) { yellow += c.yellow; red += c.red; }
  }
  return { yellow, red };
}

function teamStats(teamName, matches) {
  const st = {
    team: teamName,
    played: 0, finished: 0, wins: 0, draws: 0, losses: 0,
    goalsFor: 0, goalsAgainst: 0,
    firstGoalMatches: 0, firstGoalWins: 0,
    cards: 0, yellow: 0, red: 0,
    p1Goals: 0, p2Goals: 0, avgGoals: 0, avgConceded: 0, winRate: 0,
  };
  for (const m of matches) {
    if (m.status !== 'finished' && m.status !== 'live') continue;
    const isHome = m.home === teamName;
    const isAway = m.away === teamName;
    if (!isHome && !isAway) continue;
    const my = isHome ? m.homeScore : m.awayScore;
    const their = isHome ? m.awayScore : m.homeScore;
    if (my === null || their === null) continue;
    st.played += 1;

    const g = firstGoal(m);
    const myFirst = g && g.team === teamName;
    if (myFirst) st.firstGoalMatches += 1;

    const finished = m.status === 'finished';
    const p1 = periodSplits(m)[0];
    const p2 = periodSplits(m)[1];
    if (p1) st.p1Goals += isHome ? p1[0] : p1[1];
    if (p2) st.p2Goals += isHome ? p2[0] : p2[1];

    const cards = cardCounts(m).get(teamName);
    if (cards) { st.yellow += cards.yellow; st.red += cards.red; st.cards += cards.yellow + cards.red; }

    if (finished) {
      st.finished += 1;
      st.goalsFor += my;
      st.goalsAgainst += their;
      if (my > their) { st.wins += 1; if (myFirst) st.firstGoalWins += 1; }
      else if (my < their) st.losses += 1;
      else st.draws += 1;
    }
  }
  if (st.finished > 0) {
    st.winRate = Math.round((st.wins / st.finished) * 100);
    st.avgGoals = st.goalsFor / st.finished;
    st.avgConceded = st.goalsAgainst / st.finished;
  }
  if (st.played > 0) st.p1Goals = Number(st.p1Goals); // уже число
  return st;
}

/* ---------- Рекомендация ---------- */

function findNextMatch(matches) {
  const scheduled = matches.filter((m) => m.status !== 'finished');
  if (!scheduled.length) return null;
  return [...scheduled].sort((a, b) => String(a.timeText || '99:99').localeCompare(String(b.timeText || '99:99')))[0] || null;
}

function recommendation(divisionKey, matches) {
  const target = findNextMatch(matches);
  if (!target) return { status: 'none', text: 'Все матчи дивизиона завершены — рекомендация не требуется.' };
  const teams = [target.home, target.away];
  const stats = teams.map((t) => teamStats(t, matches));
  const [h, a] = stats;
  const diff = h.winRate - a.winRate;
  const totalGoals = (h.avgGoals || 0) + (a.avgGoals || 0);
  const perTeamStr = `${h.team}: ${h.winRate}% выигрышей (${h.wins}/${h.finished}), в среднем ${h.avgGoals.toFixed(1)} гола`;
  const perTeamStr2 = `${a.team}: ${a.winRate}% выигрышей (${a.wins}/${a.finished}), в среднем ${a.avgGoals.toFixed(1)} гола`;
  if (Math.abs(diff) < 10) {
    return {
      status: 'neutral',
      outcome: 'Нет явного фаворита',
      text: `${perTeamStr}. ${perTeamStr2}. Впереди матч ${target.timeText || '—'} — ставка на исход не рекомендуется статистически; лучше не ставить.`,
      match: target,
    };
  }
  const favored = diff > 0 ? h : a;
  const favoredSide = diff > 0 ? 'хозяева' : 'гости';
  const favoredTeam = diff > 0 ? target.home : target.away;
  return {
    status: 'pick',
    outcome: favoredTeam,
    text: `Впереди матч ${target.home} vs ${target.away} (${target.timeText || '—'}). ${perTeamStr}. ${perTeamStr2}. По статистике побеждает ${favoredSide} — рекомендуется ставка на ${favoredSide}.`,
    match: target,
    betOutcome: diff > 0 ? 'home' : 'away',
  };
}

/* ---------- Симуляция на исторических данных ---------- */

function simulateHistory(divisionKey, matches) {
  const finished = matches.filter((m) => m.status === 'finished');
  if (!finished.length) return null;
  // сводка команд по всему дивизиону
  const teamNames = new Set();
  for (const m of matches) { if (m.home) teamNames.add(m.home); if (m.away) teamNames.add(m.away); }
  const winRates = new Map();
  for (const t of teamNames) {
    const st = teamStats(t, matches);
    winRates.set(t, st.finished > 0 ? st.winRate : 0);
  }
  let bets = 0, wins = 0, pl = 0;
  const stake = 100;
  for (const m of finished) {
    const hRate = winRates.get(m.home) || 0;
    const aRate = winRates.get(m.away) || 0;
    if (hRate === aRate) {
      // пропустить ничьи-равные
      continue;
    }
    const outcome = hRate > aRate ? 'home' : 'away';
    const home = m.homeScore > m.awayScore;
    const away = m.awayScore > m.homeScore;
    const won = (outcome === 'home' && home) || (outcome === 'away' && away);
    bets += 1;
    if (won) { wins += 1; pl += stake * 0.5; } // прибыль = 0.5 × ставки при 1.5x выплате
    else { pl -= stake; }
  }
  return {
    matches: finished.length,
    bets, wins,
    pl,
    roi: bets > 0 ? Math.round(((pl / (bets * stake)) || 0) * 100) : 0,
  };
}

/* ---------- Вычисление и рендер отчёта ---------- */

function computeDivisionMatches() {
  const entry = state.divisions.get(state.activeDivision);
  return entry ? entry.matches : [];
}

// Все матчи активного дивизиона по всем кэшированным датам (включая текущую)
function computeCachedDivisionMatches() {
  const today = computeDivisionMatches();
  const key = state.activeDivision;
  const seen = new Set(today.map((m) => m.id));
  const past = [];
  for (const [, cached] of state.dateCache) {
    const entry = cached && cached.divisions && cached.divisions.get(key);
    if (!entry) continue;
    for (const m of entry.matches || []) {
      if (!seen.has(m.id)) { seen.add(m.id); past.push(m); }
    }
  }
  return [...today, ...past];
}

function renderReport() {
  const div = CONFIG.divisions.find((d) => d.key === state.activeDivision);
  if (!div) return;
  const matches = computeDivisionMatches();
  const allMatches = computeCachedDivisionMatches();
  const divisionName = div.name;
  const loaded = matches.filter((m) => m.loaded).length;
  const finished = allMatches.filter((m) => m.status === 'finished');
  const live = matches.filter((m) => m.status === 'live');

  els.reportTitle.textContent = `Отчёт · ${divisionName}`;
  els.reportProgressText.textContent = `Загружено ${loaded} из ${matches.length} матчей · ${finished.length} завершённых · ${live.length} в лайве`;
  els.reportProgressFill.style.width = matches.length ? `${Math.round((loaded / matches.length) * 100)}%` : '0%';

  // --- сводные показатели по разделу ---
  let totalGoals = 0, p1Goals = 0, p2Goals = 0, yellow = 0, red = 0;
  for (const m of finished) {
    totalGoals += (m.homeScore ?? 0) + (m.awayScore ?? 0);
    const periods = periodSplits(m);
    if (periods[0]) p1Goals += periods[0][0] + periods[0][1];
    if (periods[1]) p2Goals += periods[1][0] + periods[1][1];
    const cards = cardCounts(m);
    for (const c of cards.values()) { yellow += c.yellow; red += c.red; }
  }
  els.reportTotals.innerHTML = `
    <div class="report-total-item"><b>${finished.length}</b><span>завершён</span></div>
    <div class="report-total-item"><b>${totalGoals}</b><span>голов</span></div>
    <div class="report-total-item"><b>${p1Goals || '—'}</b><span>Т1</span></div>
    <div class="report-total-item"><b>${p2Goals || '—'}</b><span>Т2</span></div>
    <div class="report-total-item"><b>${yellow}</b><span>жёлтые</span></div>
    <div class="report-total-item"><b>${red}</b><span>красные</span></div>
  `;

  // --- команды в дивизионе (учитываются матчи по всем кэшированным датам) ---
  const teamNames = new Set();
  for (const m of allMatches) { if (m.home) teamNames.add(m.home); if (m.away) teamNames.add(m.away); }
  const teams = [...teamNames].map((t) => teamStats(t, allMatches)).sort((a, b) => (b.winRate - a.winRate) || (b.goalsFor - a.goalsFor));

  els.reportTeams.innerHTML = '';
  for (const st of teams) {
    const teamMatch = allMatches.find((m) => m.home === st.team || m.away === st.team);
    const logo = teamMatch ? (teamMatch.home === st.team ? teamMatch.logos.home : teamMatch.logos.away) : null;
    const draws = st.draws ?? 0;
    const card = document.createElement('div');
    card.className = 'team-card';
    card.dataset.team = st.team;
    card.innerHTML = `
      <div class="team-card-head">
        ${logo ? `<img class="team-logo" src="${escapeAttr(logo)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
        <div>
          <div class="team-name">${escapeHtml(st.team)}</div>
          <div class="team-sub">${st.finished} матчей · ${st.wins} побед · ${draws} ничьих · ${st.losses} поражений</div>
        </div>
      </div>
      <div class="team-stats">
        <div class="stat"><b>${st.winRate}%</b><span>победы</span></div>
        <div class="stat"><b>${st.goalsFor}</b><span>забито</span></div>
        <div class="stat"><b>${st.goalsAgainst}</b><span>пропущено</span></div>
        <div class="stat"><b>${st.avgGoals.toFixed(1)}</b><span>гола/матч</span></div>
        <div class="stat"><b>${st.firstGoalMatches}</b><span>первым голом</span></div>
        <div class="stat"><b>${st.firstGoalWins}</b><span>+1 гол → победа</span></div>
        <div class="stat"><b>${st.yellow}/${st.red}</b><span>ж/к карточки</span></div>
        <div class="stat"><b>${st.p1Goals}/${st.p2Goals}</b><span>Т1/Т2</span></div>
      </div>
      <div class="team-goals-bar">
        <span>${st.goalsFor}:${st.goalsAgainst}</span>
        <div class="bar"><i style="width:${st.goalsFor + st.goalsAgainst > 0 ? Math.round((st.goalsFor / (st.goalsFor + st.goalsAgainst)) * 100) : 50}%"></i></div>
        <span>${st.winRate}%</span>
      </div>
    `;
    els.reportTeams.appendChild(card);
  }

  renderStandings(allMatches);
  renderRecommendation(allMatches, matches);
  renderWallet(matches, allMatches);
  renderSimulation(allMatches);
  renderHistory();
}

function standingsRows(matches) {
  const teams = new Set();
  for (const m of matches) { if (m.home) teams.add(m.home); if (m.away) teams.add(m.away); }
  const rows = [...teams].map((t) => {
    const st = teamStats(t, matches);
    return {
      team: t,
      played: st.finished,
      wins: st.wins,
      draws: st.draws,
      losses: st.losses,
      gf: st.goalsFor,
      ga: st.goalsAgainst,
      diff: st.goalsFor - st.goalsAgainst,
      points: st.wins * 3 + st.draws,
    };
  });
  rows.sort((a, b) => b.points - a.points || b.diff - a.diff || b.gf - a.gf);
  return rows;
}

function renderStandings(matches) {
  if (!els.standingsBody) return;
  const rows = standingsRows(matches);
  if (!rows.length) {
    els.standingsBody.innerHTML = '';
    return;
  }
  const totalRows = rows.length;
  els.standingsBody.innerHTML = rows.map((r, i) => `
    <tr class="${i === 0 ? 'leader' : ''}">
      <td class="st-pos">${i === 0 ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.3l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8L12 3z" stroke-linejoin="round"/></svg>' : i + 1}</td>
      <td class="st-team"><button type="button" class="team-link" data-team="${escapeAttr(r.team)}">${escapeHtml(r.team)}</button></td>
      <td>${r.played}</td>
      <td>${r.wins}</td>
      <td>${r.draws}</td>
      <td>${r.losses}</td>
      <td>${r.gf}</td>
      <td>${r.ga}</td>
      <td>${r.diff > 0 ? '+' : ''}${r.diff}</td>
      <td class="st-points"><b>${r.points}</b></td>
    </tr>
  `).join('');
  document.querySelectorAll('#standings-table .st-pos svg').forEach((el) => {});
}

function applyTeamFilter(team) {
  if (!team) return;
  state.filterTeam = state.filterTeam === team ? 'all' : team;
  if (els.teamFilter) {
    // если опции ещё нет — добавим, чтобы select отражал состояние
    if (state.filterTeam !== 'all' && ![...els.teamFilter.options].some((o) => o.value === state.filterTeam)) {
      const opt = document.createElement('option');
      opt.value = state.filterTeam;
      opt.textContent = state.filterTeam;
      els.teamFilter.appendChild(opt);
    }
    els.teamFilter.value = state.filterTeam;
  }
  if (state.view !== 'matches') setView('matches');
  renderMatches();
}

function bindTeamClicks() {
  const handle = (ev) => {
    const el = ev.target && ev.target.closest ? ev.target.closest('[data-team]') : null;
    if (!el) return;
    const team = el.dataset.team;
    if (!team) return;
    if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return;
    if (ev.type === 'keydown') ev.preventDefault();
    applyTeamFilter(team);
  };
  els.matches.addEventListener('click', handle);
  els.matches.addEventListener('keydown', handle);
  if (els.standingsBody) {
    els.standingsBody.addEventListener('click', handle);
  }
  if (els.reportTeams) {
    els.reportTeams.addEventListener('click', (ev) => {
      const card = ev.target && ev.target.closest ? ev.target.closest('.team-card[data-team]') : null;
      if (!card) return;
      applyTeamFilter(card.dataset.team);
    });
  }
}

function bindFilters() {
  els.statusFilterChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      state.filterStatus = chip.dataset.status;
      els.statusFilterChips.forEach((c) => c.classList.toggle('active', c === chip));
      renderMatches();
    });
  });
  if (els.teamFilter) {
    els.teamFilter.addEventListener('change', () => {
      state.filterTeam = els.teamFilter.value;
      renderMatches();
    });
  }
  if (els.sortToggle) {
    els.sortToggle.addEventListener('click', () => {
      state.sortFresh = !state.sortFresh;
      const span = els.sortToggle.querySelector('span');
      if (span) span.textContent = state.sortFresh ? 'Сначала свежие' : 'Сначала старые';
      renderMatches();
    });
  }
}

function refreshFiltersAfterLoad() {
  refreshTeamOptions();
}

function renderRecommendation(matches) {
  const rec = recommendation(state.activeDivision, matches);
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 19V8l4.5 4.5L12 9l6.5 5L20 10" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (rec.status === 'none') {
    els.recommendationBox.innerHTML = `<h3>${svg}Рекомендация</h3><div class="recommendation-body">${escapeHtml(rec.text)}</div>`;
    return;
  }
  const outcomeLine = rec.status === 'pick' ? `Ставка на ${rec.outcome}` : rec.outcome;
  els.recommendationBox.innerHTML = `
    <h3>${svg}Рекомендация</h3>
    <div class="recommendation-body">
      <div class="rec-outcome">${escapeHtml(outcomeLine)}</div>
      ${escapeHtml(rec.text)}
      <div class="rec-note">Эвристика по данным дивизиона за день — не гарантия и не реальный совет по ставкам.</div>
    </div>
  `;
}

function renderWallet(matches, allMatches) {
  const w = state.wallet;
  const scheduled = matches.filter((m) => m.status !== 'finished');
  const wins = w.bets.filter((b) => b.status === 'won').length;
  const losses = w.bets.filter((b) => b.status === 'lost').length;
  const pending = w.bets.filter((b) => b.status === 'pending').length;

  const all = allMatches || matches;

  const options = scheduled.length
    ? scheduled.map((m) => `<option value="${m.id}">${escapeHtml(m.home)} vs ${escapeHtml(m.away)} · ${escapeHtml(m.timeText || '—')}</option>`).join('')
    : `<option value="">нет предстоящих матчей</option>`;

  els.walletBox.innerHTML = `
    <h3>${svgWallet()}Виртуальные деньги · ставки как у букмекера</h3>
    <div class="wallet-balance">
      <b>${w.balance.toLocaleString('ru-RU')} ₽</b>
      <span>виртуальные · ${wins} выигрыша · ${losses} проигрыш · ${pending} в ожидании</span>
    </div>
    <div class="wallet-form">
      <select id="wallet-match" aria-label="Матч для ставки">${options}</select>
      <div class="wallet-odds" id="wallet-odds"></div>
      <div class="wallet-stake-row">
        <input type="number" id="wallet-stake" min="10" step="10" value="100" aria-label="Ставка">
        <span class="wallet-payout" id="wallet-payout">выплата —</span>
      </div>
      <button class="btn primary" id="wallet-place" type="button">Ставка</button>
    </div>
    <div class="wallet-actions">
      <button class="btn danger" id="wallet-reset" type="button">Сбросить кошелёк</button>
      <span style="font-size:.72rem;color:var(--text-dim);align-self:center">виртуальные деньги · оценочные коэффициенты, не реальные ставки</span>
    </div>
  `;

  const matchSel = document.getElementById('wallet-match');
  const oddsBox = document.getElementById('wallet-odds');
  const stakeInput = document.getElementById('wallet-stake');
  const payoutEl = document.getElementById('wallet-payout');
  const placeBtn = document.getElementById('wallet-place');

  let selectedOutcome = null;
  let currentOdds = null;

  const selectedMatch = () => scheduled.find((m) => m.id === Number(matchSel.value));

  const updatePayout = () => {
    const stake = Number(stakeInput.value) || 0;
    const odds = currentOdds && selectedOutcome ? currentOdds[selectedOutcome] : null;
    payoutEl.textContent = odds && stake ? `выплата ${Math.round(stake * odds).toLocaleString('ru-RU')} ₽` : 'выплата —';
    if (placeBtn) placeBtn.disabled = !selectedOutcome || !odds || stake < 10 || stake > w.balance;
  };

  const renderOdds = () => {
    const m = selectedMatch();
    if (!m) { oddsBox.innerHTML = ''; payoutEl.textContent = 'выплата —'; return; }
    currentOdds = estimateOdds(m.home, m.away, all);
    const opts = [
      { key: 'home', label: m.home, odds: currentOdds.home, isHome: true },
      { key: 'draw', label: 'Ничья', odds: currentOdds.draw },
      { key: 'away', label: m.away, odds: currentOdds.away, isHome: false },
    ];
    oddsBox.innerHTML = opts.map((o) => `
      <button type="button" class="odds-chip" data-outcome="${o.key}" aria-pressed="false">
        <span class="odds-label">${escapeHtml(o.label)}</span>
        <span class="odds-value">${o.odds.toFixed(2)}</span>
      </button>`).join('');
    oddsBox.querySelectorAll('.odds-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        oddsBox.querySelectorAll('.odds-chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
        chip.setAttribute('aria-pressed', 'true');
        selectedOutcome = chip.dataset.outcome;
        updatePayout();
      });
    });
    updatePayout();
  };

  if (matchSel) matchSel.addEventListener('change', () => { selectedOutcome = null; renderOdds(); });
  if (stakeInput) stakeInput.addEventListener('input', updatePayout);
  renderOdds();

  if (placeBtn) {
    placeBtn.addEventListener('click', () => {
      const matchId = Number(matchSel.value);
      const stake = Number(stakeInput.value);
      const odds = currentOdds ? currentOdds[selectedOutcome] : null;
      if (!matchId || !selectedOutcome || !odds) return;
      if (!stake || stake < 10 || stake > w.balance) return;
      w.balance -= stake;
      w.bets.push({ id: Date.now(), matchId, outcome: selectedOutcome, stake, odds, status: 'pending', payout: 0 });
      saveWallet();
      renderReport();
    });
  }
  const resetBtn = document.getElementById('wallet-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (confirm('Сбросить виртуальный кошелёк и историю ставок?')) walletReset();
    });
  }
}

function renderSimulation(matches) {
  const sim = simulateHistory(state.activeDivision, matches);
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 19V9l6 6 4-5 6 6" stroke-linecap="round" stroke-linejoin="round"/><path d="M16 9h4v4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (!sim) {
    els.simulationBox.innerHTML = `<h3>${svg}Симуляция истории</h3><div class="simulation-body">Нет завершённых матчей для симуляции.</div>`;
    return;
  }
  const svgPayout = sim.pl >= 0 ? 'var(--accent)' : 'var(--live)';
  els.simulationBox.innerHTML = `
    <h3>${svg}Симуляция истории</h3>
    <div class="simulation-body">
      <div>Симуляция завершенных матчей: <b>${sim.matches}</b></div>
      <div>Сделок: <b>${sim.bets}</b> · выигрыш: <b>${sim.wins}</b> (${sim.bets ? Math.round((sim.wins / sim.bets) * 100) : 0}%)</div>
      <div class="sim-outcome" style="color:${svgPayout}">Итоговый результат: ${sim.pl >= 0 ? '+' : ''}${sim.pl} ₽</div>
      <div class="sim-note">Иллюстративный прогон включений, если ставить 100 ₽ на фаворита, вычисленного по итогам дивизиона. С учётом итогов — не прогноз. Исторических данных за прошлые дни нет.</div>
    </div>
  `;
}

function renderHistory() {
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10" stroke-linecap="round"/></svg>`;
  const history = state.wallet.bets.slice().reverse();
  const totalStake = state.wallet.bets.reduce((a, b) => a + b.stake, 0);
  const totalWon = state.wallet.bets.filter((b) => b.status === 'won').reduce((a, b) => a + b.payout - b.stake, 0);
  const losses = state.wallet.bets.filter((b) => b.status === 'lost').reduce((a, b) => a + b.stake, 0);
  const wins = state.wallet.bets.filter((b) => b.status === 'won').length;

  const rows = history.map((b) => {
    const m = collectAllMatches().find((x) => x.id === b.matchId)
      || computeCachedDivisionMatches().find((x) => x.id === b.matchId);
    const mLabel = m ? `${escapeHtml(m.home)} vs ${escapeHtml(m.away)}` : `матч #${b.matchId}`;
    const outcomeLabel = b.outcome === 'home' ? (m ? m.home : 'Хозяева') : b.outcome === 'away' ? (m ? m.away : 'Гости') : 'Ничья';
    const statusText = b.status === 'won' ? 'выигрыш' : b.status === 'lost' ? 'проигрыш' : 'ожидание';
    const statusClass = b.status === 'won' ? 'won' : b.status === 'lost' ? 'lost' : 'pending';
    const payout = b.status === 'won' ? `+${Math.round(b.payout - b.stake)} ₽` : b.status === 'lost' ? `−${b.stake} ₽` : '—';
    const oddsBit = b.odds ? ` · ${b.odds.toFixed(2)}` : '';
    return `
      <div class="bet-row">
        <span class="bet-main">${mLabel} · ${escapeHtml(outcomeLabel)}${oddsBit}</span>
        <span class="bet-stake">${b.stake} ₽</span>
        <span class="bet-result ${statusClass}">${statusText} ${payout}</span>
      </div>`;
  }).join('');

  els.historyBox.innerHTML = `
    <h3>${svg}История ставок</h3>
    <div class="wallet-history">${rows || '<div style="color:var(--text-dim);font-size:.82rem">Пока нет ставок. Сделайте первую ставку на предстоящий матч.</div>'}</div>
    ${state.wallet.bets.length ? `<div class="history-total"><span>Итого в ставки: <b>${totalStake} ₽</b></span><span>Прибыль: <b style="color:${totalWon - losses >= 0 ? 'var(--accent)' : 'var(--live)'}">${totalWon - losses >= 0 ? '+' : ''}${totalWon - losses} ₽</b></span></div>` : ''}
  `;
}

function svgWallet() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M16 12h.01" stroke-linecap="round" stroke-width="2.4"/><path d="M3 9h18"/></svg>`;
}

/* ---------- Переключатель видов ---------- */

function setView(view) {
  state.view = view;
  els.viewTabs.forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  if (view === 'matches') {
    els.viewMatches.hidden = false;
    els.viewReport.hidden = true;
    document.querySelector('.tabs').style.display = '';
  } else {
    els.viewMatches.hidden = true;
    els.viewReport.hidden = false;
    document.querySelector('.tabs').style.display = '';
  }
  if (view === 'report') renderReport();
}

function bindViews() {
  els.viewTabs.forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });
}

/* ---------- Сводка ---------- */

function collectAllMatches() {
  const all = [];
  for (const div of CONFIG.divisions) {
    const entry = state.divisions.get(div.key);
    if (entry) all.push(...entry.matches);
  }
  return all;
}

function renderSummary() {
  const all = collectAllMatches();
  const finished = all.filter((m) => m.status === 'finished').length;
  const live = all.filter((m) => m.status === 'live').length;
  const goals = all.reduce((acc, m) => acc + (m.goals ? m.goals.length : 0), 0);
  const loaded = all.filter((m) => m.loaded).length;

  els.sumTotal.textContent = all.length;
  els.sumFinished.textContent = finished;
  els.sumLive.textContent = live;
  els.sumGoals.textContent = goals;
  els.statusLine.dataset.loaded = `${loaded}/${all.length}`;
}

/* ---------- Рендер вкладок ---------- */

function renderTabs() {
  els.tabs.innerHTML = '';
  for (const div of CONFIG.divisions) {
    const entry = state.divisions.get(div.key);
    const count = entry ? entry.matches.length : 0;
    const btn = document.createElement('button');
    btn.className = 'tab' + (state.activeDivision === div.key ? ' active' : '');
    btn.innerHTML = `<span>${div.name}</span><span class="tab-count">${count}</span>`;
    btn.addEventListener('click', () => {
      state.activeDivision = div.key;
      renderTabs();
      renderMatches();
    });
    els.tabs.appendChild(btn);
  }
}

/* ---------- Фильтры ---------- */

function filteredMatches(matches) {
  let list = matches;
  if (state.filterStatus !== 'all') list = list.filter((m) => m.status === state.filterStatus);
  if (state.filterTeam !== 'all') list = list.filter((m) => m.home === state.filterTeam || m.away === state.filterTeam);
  return list;
}

function sortedMatches(list) {
  const sorted = [...list];
  sorted.sort((a, b) => {
    const ta = a.timeText || '';
    const tb = b.timeText || '';
    // время неизвестно у не загруженных матчей — честно держим исходный порядок
    if (!ta && !tb) return 0;
    if (!ta) return 1;   // timed выше untimed (свежее сверху: времени нет → в конец)
    if (!tb) return -1;
    return state.sortFresh ? tb.localeCompare(ta) : ta.localeCompare(tb);
  });
  return sorted;
}

function refreshTeamOptions() {
  const matches = collectAllMatches();
  const teams = new Set();
  for (const m of matches) { if (m.home) teams.add(m.home); if (m.away) teams.add(m.away); }
  const selected = state.filterTeam;
  const sorted = [...teams].sort((a, b) => a.localeCompare(b, 'ru'));
  els.teamFilter.innerHTML = `<option value="all">Все команды</option>` +
    sorted.map((t) => `<option value="${escapeAttr(t)}">${escapeHtml(t)}</option>`).join('');
  if (sorted.includes(selected)) els.teamFilter.value = selected;
  else { state.filterTeam = 'all'; els.teamFilter.value = 'all'; }
}

/* ---------- Сортировка ---------- */

/* ---------- Сортировка: свежие снизу/сверху — по времени старта ---------- */

function sortMatchesInPlace(matches) {
  // оставляем только заглушку — сортировка теперь через sortedMatches (с учётом filterFresh)
  return matches;
}

function renderMatches() {
  const entry = state.divisions.get(state.activeDivision);
  const matches = entry ? entry.matches : [];
  const filtered = sortedMatches(filteredMatches(matches));

  if (!matches.length) {
    els.matches.innerHTML = `
      <div class="empty-note">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>
        </svg>
        <p>Нет матчей за выбранный день в этом дивизионе</p>
      </div>`;
    return;
  }

  if (!filtered.length) {
    els.matches.innerHTML = `
      <div class="empty-note">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M4 6h16l-6.2 7.2V17l-3.4 2.4V14.4L4 7.8V6z" stroke-linejoin="round"/>
          <path d="M6 4l12 16" stroke-linecap="round" opacity="0.5"/>
        </svg>
        <p>Нет матчей по выбранным фильтрам</p>
      </div>`;
    return;
  }

  els.matches.innerHTML = '';
  for (const m of filtered) {
    const card = document.createElement('article');

    // --- исход: кто победитель, первый голящий ---
    let homeWin = false, awayWin = false, firstGoalWin = false;
    if (m.status === 'finished') {
      if (m.homeScore > m.awayScore) homeWin = true;
      else if (m.awayScore > m.homeScore) awayWin = true;
      const g = firstGoal(m);
      const winnerTeam = homeWin ? m.home : (awayWin ? m.away : null);
      firstGoalWin = !!(g && winnerTeam && g.team === winnerTeam);
    }

    card.className = 'match'
      + (m.status === 'live' ? ' live' : '')
      + (m.loaded ? '' : ' is-loading')
      + (homeWin ? ' home-win' : awayWin ? ' away-win' : '')
      + (firstGoalWin ? ' first-goal-winner' : '');

    // --- статусный бейдж ---
    const statusBadge = m.status === 'live' ? '<span class="match-status live">Live</span>'
      : m.status === 'finished' ? '<span class="match-status finished">Завершён</span>'
        : '<span class="match-status scheduled">Предстоит</span>';

    // --- бейдж «победитель забил первым голом» ---
    const firstGoalBadge = firstGoalWin
      ? `<span class="first-goal-badge" title="Победитель забил в первом голе"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.3l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8L12 3z" stroke-linejoin="round"/></svg>Первым голом</span>`
      : '';

    const periodLine = m.periodScore
      ? `<span class="match-period">Таймы · ${escapeHtml(m.periodScore)}</span>`
      : '';

    const head = `
      <div class="match-head">
        <span class="match-time-label">${escapeHtml(m.timeText || '—')}</span>
        ${statusBadge}
        ${firstGoalBadge}
        ${periodLine}
      </div>`;

    // --- команды и счёт ---
    const scoreHtml = (m.homeScore !== null && m.awayScore !== null)
      ? `<div class="score"><span class="num ${homeWin ? 'winner' : ''}">${m.homeScore}</span><span class="sep">:</span><span class="num ${awayWin ? 'winner' : ''}">${m.awayScore}</span></div>`
      : `<div class="score"><span class="pending">— : —</span></div>`;

    const body = `
      <div class="match-body">
        <button type="button" class="team home ${homeWin ? 'winner' : ''}" data-team="${escapeAttr(m.home || '')}" title="Показать матчи команды ${escapeAttr(m.home || '')}">${teamLogo(m, 'home')}<span class="team-name">${escapeHtml(m.home || '—')}</span></button>
        ${scoreHtml}
        <button type="button" class="team away ${awayWin ? 'winner' : ''}" data-team="${escapeAttr(m.away || '')}" title="Показать матчи команды ${escapeAttr(m.away || '')}">${teamLogo(m, 'away')}<span class="team-name">${escapeHtml(m.away || '—')}</span></button>
      </div>`;

    // --- голы ---
    let goalsBlock = '';
    if (m.loaded) {
      if (m.goals && m.goals.length) {
        goalsBlock = `
          <div class="goals-list">
            <span class="goals-list-label">${m.goals.length} ${plural(m.goals.length, 'гол', 'гола', 'голов')}</span>
            <div class="goals-chips">
              ${goalsChipsHtml(m)}
            </div>
          </div>`;
      } else {
        goalsBlock = `<div class="goals-empty">Голов пока нет</div>`;
      }
    } else {
      goalsBlock = `<div class="goals-pending"><span class="mini-dot"></span>Детали матча загружаются…</div>`;
    }

    card.innerHTML = `${head}${body}${goalsBlock}`;
    els.matches.appendChild(card);
  }
}

/* Граница голов первого тайма: сколько первых чипов — это 1-й тайм.
   Основа — счёт таймов (periodScore: "1-1 2-0"), запасной путь — события. */
function firstHalfBoundary(m) {
  const goals = m.goals || [];
  if (goals.length < 2) return 0;
  const tokens = String(m.periodScore || '').trim().split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const parts = tokens[0].split('-').map(Number);
    if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
      const boundary = parts[0] + parts[1];
      if (boundary > 0 && boundary < goals.length) {
        const g = goals[boundary - 1];
        if (!g || !g.score || g.score === tokens[0]) return boundary;
      }
    }
  }
  if (Array.isArray(m.events) && m.events.length) {
    let count = 0;
    for (const e of m.events) {
      if (!e) continue;
      if (e.event_id === 13) { count += 1; continue; }
      const name = String(e.e_name || (e.params && e.params.name) || '');
      if (/конец тайма 1|начало тайма 2/i.test(name)) {
        if (count > 0 && count < goals.length) return count;
      }
    }
  }
  return 0;
}

function goalsChipsHtml(m) {
  const goals = m.goals || [];
  if (!goals.length) return '';
  const boundary = firstHalfBoundary(m);
  if (!boundary) return goals.map((g) => goalChip(g, m)).join('');
  const first = goals.slice(0, boundary).map((g) => goalChip(g, m)).join('');
  const second = goals.slice(boundary).map((g) => goalChip(g, m)).join('');
  return `<span class="goals-half">${first}</span><span class="goals-half-sep" role="separator" aria-label="2-й тайм" title="2-й тайм"></span><span class="goals-half">${second}</span>`;
}

function goalChip(g, m) {
  const label = g.team || (g.isHome ? m.home : m.away) || '';
  const home = g.isHome === true;
  const away = g.isHome === false;
  const side = home ? 'home' : away ? 'away' : null;
  return `
    <span class="goal-chip ${side === 'away' ? 'away' : ''}">
      <span class="goal-min">${escapeHtml(g.minutes || '—')}</span>
      <span class="goal-team">${escapeHtml(label)}</span>
      <span class="goal-score">${escapeHtml(g.score || '')}</span>
    </span>
  `;
}

function plural(n, one, few, many) {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

function teamLogo(m, side) {
  const logos = m && m.logos ? m.logos[side] : null;
  if (logos) {
    return `<img src="${escapeAttr(logos)}" alt="" loading="lazy" onerror="this.style.display='none'">`;
  }
  return '';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function escapeAttr(s) {
  return String(s).replace(/["&'<>]/g, (c) => ({ '"': '&quot;', '&': '&amp;', "'": '&#39;', '<': '&lt;', '>': '&gt;' }[c]));
}

/* ---------- Ленивая загрузка деталей матча (как живой человек — по одному) ---------- */

const inFlight = new Set();

async function ensureMatchLoaded(m, { force = false } = {}) {
  if (!force && m.loaded && m.status !== 'live') return;
  if (inFlight.has(m.id)) {
    while (inFlight.has(m.id)) await new Promise((r) => setTimeout(r, 100));
    return;
  }
  inFlight.add(m.id);
  try {
    const data = await fetchMatchInfo(m.id);
    if (data) applyMatchData(m, data);
  } catch (err) {
    // оставляем со старыми данными
  } finally {
    inFlight.delete(m.id);
  }
  scheduleSaveCache();
  scheduleRender();
}

let renderScheduled = false;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  setTimeout(() => {
    renderScheduled = false;
    renderMatches();
    renderSummary();
    if (state.view === 'report') renderReport();
    renderUpdateLine();
  }, 60);
}

/* ---------- Загрузка списка матчей ---------- */

async function loadList() {
  state.listLoaded = true;
  state.loading = true;
  renderStatus('Загружаю перечень матчей…', 'loading');
  els.refreshBtn.classList.add('spinning');
  let listOk = false;

  try {
    const data = await fetchDivisions(state.date);
    listOk = true;
    state.snapshot = data && data._meta && data._meta.snapshot ? data._meta : null;
    for (const div of CONFIG.divisions) {
      const list = Array.isArray(data[div.key]) ? data[div.key] : [];
      const prev = state.divisions.get(div.key);
      const prevById = new Map(prev ? prev.matches.map((m) => [m.id, m]) : []);
      const matches = list.map((raw) => {
        const p = prevById.get(raw.id);
        const title = raw.title || '';
        const { home, away } = parseTitle(title);
        const homeScore = typeof raw.homeScore === 'number' ? raw.homeScore : (p ? p.homeScore : null);
        const awayScore = typeof raw.awayScore === 'number' ? raw.awayScore : (p ? p.awayScore : null);
        return {
          id: raw.id,
          title,
          division: div.key,
          home: p ? p.home : (raw.home || home),
          away: p ? p.away : (raw.away || away),
          homeScore,
          awayScore,
          seasonId: raw.seasonId || null,
          loaded: p ? p.loaded : raw.loaded === true,
          events: p ? p.events : (raw.events || []),
          goals: p ? p.goals : (raw.goals || []),
          status: p ? p.status : (raw.status || (homeScore !== null && awayScore !== null ? 'finished' : 'scheduled')),
          periodScore: p ? p.periodScore : (raw.periodScore ?? null),
          timeText: p ? p.timeText : (raw.timeText ?? null),
          logos: p ? p.logos : (raw.logos || { home: null, away: null }),
        };
      });
      state.divisions.set(div.key, { division: div, matches });
    }
  } catch (err) {
    // список не дошёл — показываем старую информацию, не чистим данные
    state.snapshot = null;
    renderStatus(`Не удалось обновить перечень: ${err.message}`, 'error');
  }

  refreshTeamOptions();
  renderTabs();
  renderMatches();
  renderSummary();
  if (state.view === 'report') renderReport();
  els.refreshBtn.classList.remove('spinning');
  state.loading = false;
  state.lastUpdate = new Date();
  if (listOk) {
    state.lastSuccessAt = Date.now();
    scheduleSaveCache();
  }
  renderUpdateLine();
}

/* ---------- Фоновая загрузка деталей ----------
   По одному матчу за раз, по одному за раз с задержкой —
   ровно так, как человек смотрит матч за матчем. */

async function loadDetailsInBackground() {
  const gen = ++state.loadGeneration;
  const pagesMode = !!(state.snapshot && state.snapshot.pages);
  // в Pages-режиме снимок заморожен — фоновое обновление бессмысленно и честно
  if (pagesMode) {
    const total = collectAllMatches().length;
    renderStatus(`Снимок за ${state.snapshot.date} (${state.snapshot.at || '—'}) · обновление раз в 30 минут · детали ${total}/${total}`, '');
    return;
  }
  const all = collectAllMatches().filter((m) => !m.loaded || m.status === 'live');
  // видимый дивизион — первым, дальше — остальные; внутри группы: свежее → старое
  const byTimeDesc = (a, b) => {
    const ta = a.timeText || '';
    const tb = b.timeText || '';
    if (!ta && !tb) return 0;
    if (!ta) return 1;
    if (!tb) return -1;
    return tb.localeCompare(ta);
  };
  const order = [...all].sort((a, b) => {
    const da = a.division === state.activeDivision ? 0 : 1;
    const db = b.division === state.activeDivision ? 0 : 1;
    if (da !== db) return da - db;
    return byTimeDesc(a, b);
  });

  const total = order.length;
  if (!total) return;
  let done = 0;
  let next = 0;
  const CONCURRENCY = 4;
  async function worker() {
    while (next < order.length) {
      if (state.loadGeneration !== gen) return;
      const m = order[next];
      next += 1;
      await ensureMatchLoaded(m, { force: m.status === 'live' });
      if (state.loadGeneration !== gen) return;
      done += 1;
      renderStatus(`Загружаю свежие данные… ${done}/${total}`, 'loading');
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
  if (state.loadGeneration === gen) scheduleSaveCache();
}

async function loadAll() {
  await loadList();
  await loadDetailsInBackground();
  renderTabs();
  renderMatches();
  renderSummary();
  const loaded = collectAllMatches().filter((m) => m.loaded).length;
  const total = collectAllMatches().length;
  const snapAt = state.snapshot && state.snapshot.at ? state.snapshot.at : null;
  const isPages = state.snapshot && state.snapshot.pages;
  if (snapAt) {
    const suffix = isPages ? ' · обновление раз в 30 минут' : ' · сервер недоступен — показаны замороженные данные';
    renderStatus(`Снимок за ${state.snapshot.date} (${snapAt})${suffix} · детали ${loaded}/${total}`, isPages ? '' : 'error');
  } else {
    renderStatus(`Обновлено ${timeNow()} · детали загружены ${loaded}/${total}`, '');
  }
}

function applyMatchData(m, data) {
  const info = data.gameInfo || {};
  const score = info.score || {};
  m.homeScore = score.home !== undefined && score.home !== null ? score.home : m.homeScore;
  m.awayScore = score.away !== undefined && score.away !== null ? score.away : m.awayScore;
  m.periodScore = score.score_period || null;
  m.status = statusFromMatch(info);
  m.timeText = formatTime(info.date) || m.timeText;
  const teams = info.teams || {};
  m.home = (teams.home && teams.home.name) || m.home;
  m.away = (teams.away && teams.away.name) || m.away;
  m.logos = {
    home: (teams.home && teams.home.logo) || null,
    away: (teams.away && teams.away.logo) || null,
  };
  m.events = Array.isArray(data.events) ? data.events : [];
  m.goals = Array.isArray(data.goals) ? data.goals : extractGoals(m.events);
  m.loaded = true;
  evaluateWallet();
}

function renderStatus(text, kind) {
  els.statusLine.className = 'status-line' + (kind ? ' ' + kind : '');
  const dotClass = kind === 'error' ? 'dot live' : kind === 'loading' ? 'dot loading' : 'dot';
  els.statusLine.innerHTML = `<span class="${dotClass}"></span><span>${escapeHtml(text)}</span>`;
}

function timeNow() {
  const p = moscowParts();
  return `${p.hour}:${p.minute}:${p.second}`;
}

/* ---------- Часы ---------- */

function tickClock() {
  const p = moscowParts();
  els.clock.textContent = `${p.hour}:${p.minute}:${p.second}`;
}

/* ---------- Авто-обновление ---------- */

function startAutoRefresh() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (!state.loading) loadAll();
  }, CONFIG.pollMs);
}

/* ---------- События ---------- */

/* ---------- Панель «Снимок прошлых дней» ---------- */

function bindSnapshotPanel() {
  const btn = els.snapshotBtn;
  const panel = els.snapshotPanel;
  const dateInput = els.snapshotDate;
  const buildBtn = els.snapshotBuild;
  const feedback = els.snapshotFeedback;
  if (!btn || !panel || !dateInput || !buildBtn || !feedback) return;

  // дату по умолчанию — вчерашняя дата (прошлый день)
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  dateInput.value = yesterday.toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
  dateInput.max = moscowDateInputValue();

  const setFeedback = (msg, kind) => {
    feedback.textContent = msg;
    feedback.classList.toggle('ok', kind === 'ok');
    feedback.classList.toggle('error', kind === 'error');
  };

  btn.addEventListener('click', () => {
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open && !feedback.textContent) {
      setFeedback('Предложите дату прошлого дня — и соберите снимок.', '');
    }
  });

  buildBtn.addEventListener('click', async () => {
    const date = dateInput.value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
      setFeedback('Выберите дату в формате ГГГГ-ММ-ДД.', 'error');
      return;
    }
    if (date > moscowDateInputValue()) {
      setFeedback('Будущие даты собирать нельзя.', 'error');
      return;
    }
    setFeedback('Собираю снимок…', '');
    buildBtn.disabled = true;
    try {
      const res = await fetch(`/api/snapshot?date=${encodeURIComponent(date)}`, { method: 'POST' });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        if (res.status >= 500 || res.status === 502) {
          // Pages / статика без сервера — honest-сообщение
          setFeedback('Сборка снимка возможна только локально (через сервер Antibet).', 'error');
        } else {
          setFeedback(`Ошибка сборки: ${errBody.error || res.status}`, 'error');
        }
        return;
      }
      const data = await res.json();
      if (!data || !data.ok) throw new Error(data && data.error ? data.error : 'сборка не удалась');
      setFeedback(`Снимок ${data.matchedCount} матчей собран: +${data.newCount} новых/изменённых, ${data.reusedCount} в кэше.`, 'ok');
      // переключаемся на собранную дату и загружаем данные (в фоне — ленивая загрузка длится)
      flushCacheSave();
      state.dateCache.delete(date);
      try { localStorage.removeItem(cacheKeyFor(date)); } catch { /* ignore */ }
      els.datePicker.value = date;
      state.date = date;
      state.divisions = new Map();
      state.snapshot = null;
      state.lastSuccessAt = null;
      state.listLoaded = false;
      loadAll();
    } catch (err) {
      setFeedback(`Не удалось собрать снимок: ${err.message}`, 'error');
    } finally {
      buildBtn.disabled = false;
    }
  });
}

function init() {
  state.wallet = loadWallet();
  els.datePicker.value = state.date;
  els.datePicker.max = moscowDateInputValue();

  tickClock();
  setInterval(tickClock, 1000);
  setInterval(renderUpdateLine, 30_000);

  // мгновенное восстановление из localStorage — без обращения к сети
  if (hydrateFromCache()) {
    renderTabs();
    renderMatches();
    renderSummary();
    refreshTeamOptions();
    renderUpdateLine();
    if (state.view === 'report') renderReport();
  }

  els.datePicker.addEventListener('change', () => {
    const newDate = els.datePicker.value || state.date;
    if (newDate === state.date) return;
    flushCacheSave(); // сохранить текущую дату в localStorage перед уходом
    // сохраняем текущую дату в кэш (включая загруженные матчи и снимок)
    state.dateCache.set(state.date, {
      divisions: state.divisions,
      snapshot: state.snapshot,
      lastSuccessAt: state.lastSuccessAt,
    });
    state.date = newDate;
    state.loadGeneration++; // старый цикл прекращается

    const cached = state.dateCache.get(newDate);
    if (cached) {
      // instant-restore из кэша — без запросов к серверу
      state.divisions = cached.divisions;
      state.snapshot = cached.snapshot;
      state.lastSuccessAt = cached.lastSuccessAt || null;
      state.listLoaded = true;
      state.loading = false;
      state.lastUpdate = new Date();
      renderTabs();
      renderMatches();
      renderSummary();
      refreshTeamOptions();
      renderUpdateLine();
      if (state.view === 'report') renderReport();
      renderStatus('Данные загружены из кэша. Live-матчи обновляются в фоне.', '');
      loadDetailsInBackground();
      return;
    }

    if (hydrateFromCache()) {
      state.listLoaded = true;
      state.loading = false;
      state.lastUpdate = new Date();
      renderTabs();
      renderMatches();
      renderSummary();
      refreshTeamOptions();
      renderUpdateLine();
      if (state.view === 'report') renderReport();
      renderStatus('Данные загружены из кэша. Live-матчи обновляются в фоне.', '');
      loadDetailsInBackground();
      return;
    }

    state.divisions = new Map();
    state.snapshot = null;
    state.lastSuccessAt = null;
    state.listLoaded = false;
    loadAll();
  });

  els.refreshBtn.addEventListener('click', () => {
    if (!state.loading) loadAll();
  });

  bindViews();
  bindFilters();
  bindTeamClicks();
  bindSnapshotPanel();
  startAutoRefresh();
  loadAll();
  window.addEventListener('beforeunload', flushCacheSave);
}

init();
