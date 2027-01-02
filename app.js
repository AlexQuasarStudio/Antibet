'use strict';

const TeamNames = window.TeamNames || { normalizeTeamName: (name) => name, normalizeMatch: (match) => match };

/* ============================================================
   Antibet — живой дашборд 5×5 BudnesLiga
   Человеческий ритм: перечень - один раз, голы - по одному,
   лениво, без параллельных штурмов.
   ============================================================ */

const CONFIG = {
  divisions: [
    { key: 'a', name: 'Дивизион A', short: 'A' },
    { key: 'b', name: 'Дивизион B', short: 'B' },
    { key: 'c', name: 'Дивизион C', short: 'C' },
    { key: 'd', name: 'Дивизион D', short: 'D' },
    { key: 'e', name: 'Дивизион E', short: 'E' },
    { key: 'f', name: 'Дивизион F', short: 'F' },
  ],
  pollMs: 10_000,            // быстрый тик live-обновления
  listPollTicks: 2,          // полный перечень (и проверка старта новых матчей) — раз в 20 с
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

const MATCH_BATCH = 12;
const FEATURE_BATCH = 20;
const HISTORY_BATCH = 20;
const SIGNALS_BATCH = 20;
const signalCache = new Map();
let matchesSentinelObserver = null;
let featureTablesCache = { key: '', html: '' };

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
  matchPeriod: 'day', // 'day' | 'week' | 'month' | 'all'
  sortFresh: true, // true = сначала свежие
  dateCache: new Map(), // date -> { divisions: Map, snapshot: object|null } — уже загруженные дни
  historyMatches: [], // компактная история завершённых матчей (data/history.json) для статистики команд
  historyLoaded: false,
  detailsBusy: false, // идёт фоновая загрузка деталей — не перезапускать её автоопросом
  pollTick: 0,
  walletForm: null, // выбранный матч/рынок/сумма в кошельке — переживает автообновление
  pageLoadedAt: Date.now(),
  hiddenAt: null,
  featurePeriod: 'day', // 'day' | 'week' | 'month'
  lastRefreshAnimAt: 0,
  dataVersion: 0,
  matchVisibleLimit: MATCH_BATCH,
  matchListKey: '',
  featureVisibleLimit: FEATURE_BATCH,
  featureListKey: '',
  historyVisibleLimit: HISTORY_BATCH,
  signalsVisibleLimit: SIGNALS_BATCH,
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
  expressBox: $('#express-box'),
  featureTables: $('#feature-tables'),
  viewTabs: document.querySelectorAll('.view-tab'),
  viewMatches: $('#matches'),
  viewFeatures: $('#features-view'),
  viewSignals: $('#signals-view'),
  viewReport: $('#report-view'),
  signalsList: $('#signals-list'),
  signalsSummary: $('#signals-summary'),
  statusFilterChips: document.querySelectorAll('#status-filters .filter-chip'),
  teamFilter: $('#team-filter'),
  matchPeriod: $('#match-period'),
  sortToggle: $('#sort-toggle'),
  standingsBody: $('#standings-body'),
  reportTitle: $('#report-title'),
  reportProgressText: $('#report-progress-text'),
  reportProgressFill: $('#report-progress-fill'),
  reportTotals: $('#report-totals'),
  reportTeams: $('#report-teams'),
  recommendationBox: $('#recommendation-box'),
  forecastBox: $('#forecast-box'),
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
    const res = await fetch(`/api/divisions?date=${encodeURIComponent(date)}&sport=football`, { cache: 'no-store' });
    if (res.ok) return await res.json();
  } catch { /* локальный прокси недоступен — переходим к снимку */ }
  const snap = await fetch(`data/snapshot-${date}.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!snap || !snap.matches) throw new Error(`данных для ${date} нет`);
  const out = {};
  for (const div of CONFIG.divisions) {
    out[div.key] = Array.isArray(snap.matches[div.key]) ? snap.matches[div.key] : [];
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

async function fetchMatchInfo(matchId, { force = false } = {}) {
  try {
    const res = await fetch(`/api/match/${matchId}${force ? '?fresh=1' : ''}`, { cache: 'no-store' });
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
  const clean = (s) => s.replace(/<[^>]+>/g, '').trim();
  const m = String(title || '').match(/^(.+?)\s+vs\.?\s+(.+?)(?:\s+\d{4}-\d{2}-\d{2})?$/i);
  if (!m) return { home: '', away: '' };
  return {
    home: TeamNames.normalizeTeamName(clean(m[1])),
    away: TeamNames.normalizeTeamName(clean(m[2])),
  };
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
const AUTO_STAKE = 100;

function normalizeWallet(wallet) {
  const w = wallet && typeof wallet === 'object' ? wallet : {};
  const auto = w.auto && typeof w.auto === 'object' ? w.auto : {};
  return {
    balance: typeof w.balance === 'number' ? w.balance : WALLET_START,
    bets: Array.isArray(w.bets) ? w.bets : [],
    auto: {
      enabled: auto.enabled !== false,
      stake: Number(auto.stake) >= 10 ? Math.round(Number(auto.stake)) : AUTO_STAKE,
    },
  };
}

function loadWallet() {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    if (!raw) return normalizeWallet(null);
    return normalizeWallet(JSON.parse(raw));
  } catch {
    return normalizeWallet(null);
  }
}

function saveWallet() {
  try { localStorage.setItem(WALLET_KEY, JSON.stringify(state.wallet)); } catch { /* приватный режим */ }
}

function walletReset() {
  const auto = state.wallet && state.wallet.auto ? state.wallet.auto : null;
  state.wallet = normalizeWallet({ balance: WALLET_START, bets: [], auto });
  saveWallet();
  renderReport();
}

function evaluateBetOnMatch(bet, m) {
  if (!m || m.status !== 'finished') return 'pending';
  if (m.homeScore === null || m.awayScore === null) return 'pending';
  const market = bet.market || '1x2';
  if (market === '1x2') {
    const out = bet.pick || bet.outcome;
    if (out === 'draw') return m.homeScore === m.awayScore ? 'won' : 'lost';
    if (out === 'home') return m.homeScore > m.awayScore ? 'won' : 'lost';
    if (out === 'away') return m.awayScore > m.homeScore ? 'won' : 'lost';
    return 'pending';
  }
  if (market === 'double_chance') {
    if (bet.pick === '1X') return m.homeScore >= m.awayScore ? 'won' : 'lost';
    if (bet.pick === '12') return m.homeScore !== m.awayScore ? 'won' : 'lost';
    if (bet.pick === 'X2') return m.awayScore >= m.homeScore ? 'won' : 'lost';
    return 'pending';
  }
  if (market === 'h1_1x2' || market === 'h2_1x2') {
    const pers = periodSplits(m);
    const p = pers[market === 'h1_1x2' ? 0 : 1];
    if (!p) return 'pending';
    const out = bet.pick || bet.outcome;
    if (out === 'home') return p[0] > p[1] ? 'won' : 'lost';
    if (out === 'away') return p[1] > p[0] ? 'won' : 'lost';
    if (out === 'draw') return p[0] === p[1] ? 'won' : 'lost';
    return 'pending';
  }
  const overUnder = (value, line) => (bet.pick === 'over' ? value > line : value < line);
  const total = m.homeScore + m.awayScore;
  if (market === 'total_match') return overUnder(total, bet.line) ? 'won' : 'lost';
  if (market === 'team_home') return overUnder(m.homeScore, bet.line) ? 'won' : 'lost';
  if (market === 'team_away') return overUnder(m.awayScore, bet.line) ? 'won' : 'lost';
  if (market === 'btts') {
    const both = m.homeScore > 0 && m.awayScore > 0;
    return (bet.pick === 'yes') === both ? 'won' : 'lost';
  }
  if (market === 'total_h1' || market === 'total_h2') {
    const halves = matchHalfGoals(m);
    const value = market === 'total_h1' ? halves.h1 : halves.h2;
    if (value === null) return 'pending';
    return overUnder(value, bet.line) ? 'won' : 'lost';
  }
  return 'pending';
}

function betEvaluate(bet) {
  const m = collectAllMatches().find((x) => x.id === bet.matchId)
    || computeCachedDivisionMatches().find((x) => x.id === bet.matchId);
  return evaluateBetOnMatch(bet, m);
}

/* ---------- Модель голов (Пуассон): оценка коэффициентов ---------- */
/* Оценочные коэффициенты для виртуальной симуляции, не реальные линии букмекера.
   Голы команд и таймов смотрятся по завершённым матчам (кэшированные дни + текущий). */

const ODDS_MARGIN = 1 / (0.5 * 1.8); // BetBoom: два равновероятных исхода по 1.80
const H1_TM35_HIGHLIGHT = 0.70; // порог подсветки 1Т ТМ 3.5 (база ~68%)
const BASELINE_BLEND = 0.65; // калибровка модели к фактической частоте рынка (команды тасуются ежедневно)

function blendWithBaseline(prob, baseline) {
  if (prob == null || baseline == null || !(baseline > 0)) return prob;
  return prob * (1 - BASELINE_BLEND) + baseline * BASELINE_BLEND;
}

function oddsFromProb(p) {
  if (!(p > 0)) return 99;
  return Math.max(1.02, Math.round((1 / p / ODDS_MARGIN) * 100) / 100);
}

function fairOddsFromProb(p) {
  if (!(p > 0)) return 99;
  return Math.round((1 / p) * 100) / 100;
}

function edgeStats(prob, baseline) {
  if (baseline == null || !(baseline > 0)) return null;
  return {
    pp: (prob - baseline) * 100,
    ev: (prob / baseline - 1) * 100,
  };
}

function computeMarketBaselines(matches) {
  const raw = {
    n: 0, halfN: 0,
    outcomes: { home: 0, draw: 0, away: 0 },
    h1Out: { home: 0, draw: 0, away: 0 },
    h2Out: { home: 0, draw: 0, away: 0 },
    totalsMatch: {}, totalsH1: {}, totalsH2: {},
    teamHome: {}, teamAway: {},
    bttsYes: 0,
    firstGoalN: 0, firstGoalWins: 0,
  };
  const matchLines = [3.5, 4.5, 5.5, 6.5];
  const halfLines = [1.5, 2.5, 3.5, 4.5];
  const teamLines = [1.5, 2.5, 3.5];
  for (const l of matchLines) raw.totalsMatch[l] = 0;
  for (const l of halfLines) { raw.totalsH1[l] = 0; raw.totalsH2[l] = 0; }
  for (const l of teamLines) { raw.teamHome[l] = 0; raw.teamAway[l] = 0; }
  for (const m of matches || []) {
    if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
    raw.n += 1;
    const total = m.homeScore + m.awayScore;
    if (m.homeScore > m.awayScore) raw.outcomes.home += 1;
    else if (m.homeScore === m.awayScore) raw.outcomes.draw += 1;
    else raw.outcomes.away += 1;
    if (m.homeScore > 0 && m.awayScore > 0) raw.bttsYes += 1;
    const fg = firstGoal(m);
    if (fg && fg.team) {
      raw.firstGoalN += 1;
      const winner = m.homeScore > m.awayScore ? m.home : m.homeScore < m.awayScore ? m.away : null;
      if (winner && fg.team === winner) raw.firstGoalWins += 1;
    }
    for (const l of matchLines) if (total > l) raw.totalsMatch[l] += 1;
    for (const l of teamLines) {
      if (m.homeScore > l) raw.teamHome[l] += 1;
      if (m.awayScore > l) raw.teamAway[l] += 1;
    }
    const p = periodSplits(m);
    if (p[0] && p[1]) {
      raw.halfN += 1;
      const h1 = p[0][0] + p[0][1], h2 = p[1][0] + p[1][1];
      for (const l of halfLines) {
        if (h1 > l) raw.totalsH1[l] += 1;
        if (h2 > l) raw.totalsH2[l] += 1;
      }
      const o1 = p[0][0] > p[0][1] ? 'home' : p[0][0] < p[0][1] ? 'away' : 'draw';
      const o2 = p[1][0] > p[1][1] ? 'home' : p[1][0] < p[1][1] ? 'away' : 'draw';
      raw.h1Out[o1] += 1;
      raw.h2Out[o2] += 1;
    }
  }
  const prob = (count, denom) => (denom > 0 ? count / denom : null);
  const norm = (obj, denom) => {
    const res = {};
    for (const k of Object.keys(obj)) res[k] = prob(obj[k], denom);
    return res;
  };
  const outcomes = {
    home: prob(raw.outcomes.home, raw.n),
    draw: prob(raw.outcomes.draw, raw.n),
    away: prob(raw.outcomes.away, raw.n),
  };
  const h1Out = {
    home: prob(raw.h1Out.home, raw.halfN),
    draw: prob(raw.h1Out.draw, raw.halfN),
    away: prob(raw.h1Out.away, raw.halfN),
  };
  const h2Out = {
    home: prob(raw.h2Out.home, raw.halfN),
    draw: prob(raw.h2Out.draw, raw.halfN),
    away: prob(raw.h2Out.away, raw.halfN),
  };
  const dc = outcomes.home == null ? { '1X': null, '12': null, 'X2': null } : {
    '1X': outcomes.home + outcomes.draw,
    '12': outcomes.home + outcomes.away,
    'X2': outcomes.draw + outcomes.away,
  };
  return {
    n: raw.n, halfN: raw.halfN,
    outcomes, h1Out, h2Out, dc,
    totalsMatch: norm(raw.totalsMatch, raw.n),
    totalsH1: norm(raw.totalsH1, raw.halfN),
    totalsH2: norm(raw.totalsH2, raw.halfN),
    teamHome: norm(raw.teamHome, raw.n),
    teamAway: norm(raw.teamAway, raw.n),
    bttsYes: prob(raw.bttsYes, raw.n),
    firstWin: prob(raw.firstGoalWins, raw.firstGoalN),
  };
}

function baselinePickProb(market, line, pick, baselines) {
  if (!baselines) return null;
  if (market === '1x2' || market === 'h1_1x2' || market === 'h2_1x2') {
    const src = market === '1x2' ? baselines.outcomes : market === 'h1_1x2' ? baselines.h1Out : baselines.h2Out;
    return src && src[pick] != null ? src[pick] : null;
  }
  if (market === 'double_chance') return baselines.dc && baselines.dc[pick] != null ? baselines.dc[pick] : null;
  if (market === 'total_match' || market === 'total_h1' || market === 'total_h2') {
    const src = market === 'total_match' ? baselines.totalsMatch : market === 'total_h1' ? baselines.totalsH1 : baselines.totalsH2;
    const over = src ? src[String(line)] : null;
    if (over == null) return null;
    return pick === 'over' ? over : 1 - over;
  }
  if (market === 'btts') {
    if (baselines.bttsYes == null) return null;
    return pick === 'yes' ? baselines.bttsYes : 1 - baselines.bttsYes;
  }
  if (market === 'first_scorer') {
    if (baselines.firstWin == null) return null;
    return pick === 'yes' ? baselines.firstWin : 1 - baselines.firstWin;
  }
  if (market === 'team_home' || market === 'team_away') {
    const src = market === 'team_home' ? baselines.teamHome : baselines.teamAway;
    const over = src ? src[String(line)] : null;
    if (over == null) return null;
    return pick === 'over' ? over : 1 - over;
  }
  return null;
}

const LOG_FACT = [0, 0];
for (let i = 2; i <= 64; i++) LOG_FACT[i] = LOG_FACT[i - 1] + Math.log(i);

function poissonPmf(k, lambda) {
  if (k < 0) return 0;
  if (lambda <= 0) return k === 0 ? 1 : 0;
  let lf = LOG_FACT[k];
  if (lf === undefined) {
    lf = 0;
    for (let i = 2; i <= k; i++) lf += Math.log(i);
  }
  return Math.exp(-lambda + k * Math.log(lambda) - lf);
}

function poissonCdf(n, lambda) {
  if (n < 0) return 0;
  let sum = 0;
  for (let k = 0; k <= n; k++) sum += poissonPmf(k, lambda);
  return Math.min(1, sum);
}

function poissonOver(line, lambda) {
  const need = Math.floor(line) + 1; // 4.5 -> нужно 5+
  return Math.max(0, Math.min(1, 1 - poissonCdf(need - 1, lambda)));
}

function matchHalfGoals(m) {
  const periods = periodSplits(m);
  const h1 = periods[0] ? periods[0][0] + periods[0][1] : null;
  const h2 = periods[1] ? periods[1][0] + periods[1][1] : null;
  return { h1, h2 };
}

function emptyTeamProfile() {
  return { games: 0, gf: 0, ga: 0, gf1: 0, gf2: 0, ga1: 0, ga2: 0, halfGames: 0 };
}

function adjustTeamProfileMatch(prof, m, isHome, sign = 1) {
  if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) return;
  prof.games += sign;
  prof.gf += sign * (isHome ? m.homeScore : m.awayScore);
  prof.ga += sign * (isHome ? m.awayScore : m.homeScore);
  const p = periodSplits(m);
  if (p[0] && p[1]) {
    prof.gf1 += sign * (isHome ? p[0][0] : p[0][1]);
    prof.ga1 += sign * (isHome ? p[0][1] : p[0][0]);
    prof.gf2 += sign * (isHome ? p[1][0] : p[1][1]);
    prof.ga2 += sign * (isHome ? p[1][1] : p[1][0]);
    prof.halfGames += sign;
  }
}

function teamGoalProfile(teamName, matches, excludeId) {
  const prof = emptyTeamProfile();
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    if (excludeId != null && m.id === excludeId) continue;
    if (m.home !== teamName && m.away !== teamName) continue;
    adjustTeamProfileMatch(prof, m, m.home === teamName, 1);
  }
  return prof;
}

function emptyLeagueRaw() {
  return { games: 0, goals: 0, p1: 0, p2: 0, halfGames: 0 };
}

function adjustLeagueBaseline(raw, m, sign = 1) {
  if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) return;
  raw.games += sign;
  raw.goals += sign * (m.homeScore + m.awayScore);
  const p = periodSplits(m);
  if (p[0] && p[1]) {
    raw.p1 += sign * (p[0][0] + p[0][1]);
    raw.p2 += sign * (p[1][0] + p[1][1]);
    raw.halfGames += sign;
  }
}

function finishLeagueBase(raw) {
  const games = raw.games;
  const avgPerTeam = games ? raw.goals / (games * 2) : 2.6;
  const halfTotal = raw.p1 + raw.p2;
  const p1Share = halfTotal > 0 ? raw.p1 / halfTotal : 0.5;
  return { games, avgPerTeam, p1Share };
}

function leagueGoalBaseline(matches, excludeId) {
  const raw = emptyLeagueRaw();
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    if (excludeId != null && m.id === excludeId) continue;
    adjustLeagueBaseline(raw, m, 1);
  }
  return finishLeagueBase(raw);
}

function goalsModelFromStats(h, a, base) {
  const lg = base.avgPerTeam > 0.2 ? base.avgPerTeam : 2.6;
  // усадка к среднему: чем меньше матчей у команды, тем ближе к лиге
  const shrink = (prof) => Math.min(1, prof.games / 4);
  const hSh = shrink(h), aSh = shrink(a);
  const ratio = (val, games) => (games && lg > 0 ? (val / games) / lg : 1);
  const hAtt = 1 + hSh * (ratio(h.gf, h.games) - 1);
  const hDef = 1 + hSh * (ratio(h.ga, h.games) - 1);
  const aAtt = 1 + aSh * (ratio(a.gf, a.games) - 1);
  const aDef = 1 + aSh * (ratio(a.ga, a.games) - 1);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const lambdaHome = clamp(hAtt * aDef * lg, 0.3, 6);
  const lambdaAway = clamp(aAtt * hDef * lg, 0.3, 6);

  const shareOfP1 = (prof) => {
    if (prof.halfGames < 2) return base.p1Share;
    const total = prof.gf1 + prof.gf2 + prof.ga1 + prof.ga2;
    return total ? (prof.gf1 + prof.ga1) / total : base.p1Share;
  };
  const p1Share = clamp(((shareOfP1(h) + shareOfP1(a)) / 2 + base.p1Share) / 2, 0.3, 0.7);
  const lambdaTotal = lambdaHome + lambdaAway;
  const lambda1 = lambdaTotal * p1Share;
  const lambda2 = lambdaTotal * (1 - p1Share);

  // исход и самый вероятный счёт через матрицу Пуассона
  const MAX = 9;
  const homePmf = Array.from({ length: MAX + 1 }, (_, k) => poissonPmf(k, lambdaHome));
  const awayPmf = Array.from({ length: MAX + 1 }, (_, k) => poissonPmf(k, lambdaAway));
  let pHome = 0, pDraw = 0, pAway = 0;
  let top = { home: 0, away: 0, p: 0 };
  for (let i = 0; i <= MAX; i++) {
    const pi = homePmf[i];
    for (let j = 0; j <= MAX; j++) {
      const p = pi * awayPmf[j];
      if (i > j) pHome += p; else if (i === j) pDraw += p; else pAway += p;
      if (p > top.p) top = { home: i, away: j, p };
    }
  }
  const sum = pHome + pDraw + pAway || 1;
  pHome /= sum; pDraw /= sum; pAway /= sum;
  top = { home: top.home, away: top.away, p: top.p / sum };

  return {
    lambdaHome, lambdaAway, lambdaTotal, lambda1, lambda2, p1Share,
    pHome, pDraw, pAway, topScore: top, topProb: top.p,
    games: base.games,
  };
}

function goalsModel(homeName, awayName, matches, excludeId) {
  return goalsModelFromStats(
    teamGoalProfile(homeName, matches, excludeId),
    teamGoalProfile(awayName, matches, excludeId),
    leagueGoalBaseline(matches, excludeId),
  );
}

function estimateOdds(homeName, awayName, allMatches) {
  const model = goalsModel(homeName, awayName, allMatches || []);
  return {
    home: oddsFromProb(model.pHome),
    draw: oddsFromProb(model.pDraw),
    away: oddsFromProb(model.pAway),
  };
}

function poissonOutcomeProb(lh, la) {
  return poissonOutcomeFromCurrent(0, 0, lh, la);
}

function poissonOutcomeFromCurrent(curHome, curAway, lh, la) {
  const hp = Array.from({ length: 10 }, (_, k) => poissonPmf(k, lh));
  const ap = Array.from({ length: 10 }, (_, k) => poissonPmf(k, la));
  let home = 0, draw = 0, away = 0;
  for (let i = 0; i <= 9; i++) {
    for (let j = 0; j <= 9; j++) {
      const pr = hp[i] * ap[j];
      const hs = curHome + i, as = curAway + j;
      if (hs > as) home += pr; else if (hs === as) draw += pr; else away += pr;
    }
  }
  const sum = home + draw + away || 1;
  return { home: home / sum, draw: draw / sum, away: away / sum };
}

function liveOverProb(line, current, lambda) {
  return Math.max(0, Math.min(1, 1 - poissonCdf(Math.floor(line - current), lambda)));
}

function buildGoalMarkets(model, homeName, awayName, baselines) {
  const live = model.live ? model.liveData : null;
  const markets = [];
  markets.push({
    key: '1x2',
    title: 'Исход матча (1X2)',
    picks: [
      { key: 'home', label: `П1 · ${homeName}`, prob: model.pHome, odds: oddsFromProb(model.pHome) },
      { key: 'draw', label: 'Ничья', prob: model.pDraw, odds: oddsFromProb(model.pDraw) },
      { key: 'away', label: `П2 · ${awayName}`, prob: model.pAway, odds: oddsFromProb(model.pAway) },
    ],
  });
  const dc1 = model.pHome + model.pDraw;
  const dc12 = model.pHome + model.pAway;
  const dcX2 = model.pDraw + model.pAway;
  markets.push({
    key: 'double_chance',
    title: 'Двойной шанс',
    picks: [
      { key: '1X', label: '1X', prob: dc1, odds: oddsFromProb(dc1) },
      { key: '12', label: '12', prob: dc12, odds: oddsFromProb(dc12) },
      { key: 'X2', label: 'X2', prob: dcX2, odds: oddsFromProb(dcX2) },
    ],
  });
  const totalLines = [
    { key: 'total_match', title: 'Тотал матча', lines: [3.5, 4.5, 5.5, 6.5], lambda: model.lambdaTotal },
    { key: 'total_h1', title: 'Тотал 1-го тайма', lines: [1.5, 2.5, 3.5], lambda: model.lambda1 },
    { key: 'total_h2', title: 'Тотал 2-го тайма', lines: [1.5, 2.5, 3.5], lambda: model.lambda2 },
  ];
  for (const group of totalLines) {
    for (const line of group.lines) {
      let pOver;
      if (live) {
        let cur, lam;
        if (group.key === 'total_match') { cur = live.curTotal; lam = live.l1Rem + live.l2Rem; }
        else if (group.key === 'total_h1') { cur = live.h1Total; lam = live.l1Rem; }
        else { cur = live.h2Total; lam = live.l2Rem; }
        pOver = liveOverProb(line, cur, lam);
      } else {
        pOver = poissonOver(line, group.lambda);
      }
      const pUnder = 1 - pOver;
      markets.push({
        key: group.key,
        line,
        title: `${group.title} ${line}`,
        picks: [
          { key: 'over', label: `ТБ ${line}`, prob: pOver, odds: oddsFromProb(pOver) },
          { key: 'under', label: `ТМ ${line}`, prob: pUnder, odds: oddsFromProb(pUnder) },
        ],
      });
    }
  }
  const pBtts = live ? live.pBtts : (1 - poissonPmf(0, model.lambdaHome)) * (1 - poissonPmf(0, model.lambdaAway));
  markets.push({
    key: 'btts',
    title: 'Обе забьют',
    picks: [
      { key: 'yes', label: 'Да', prob: pBtts, odds: oddsFromProb(pBtts) },
      { key: 'no', label: 'Нет', prob: 1 - pBtts, odds: oddsFromProb(1 - pBtts) },
    ],
  });
  const p1Share = model.p1Share ?? 0.5;
  const halfOutcomes = live ? [
    { key: 'h1_1x2', title: 'Исход 1-го тайма', o: poissonOutcomeFromCurrent(live.h1Home, live.h1Away, live.l1HomeRem, live.l1AwayRem) },
    { key: 'h2_1x2', title: 'Исход 2-го тайма', o: poissonOutcomeFromCurrent(live.h2Home, live.h2Away, live.l2HomeRem, live.l2AwayRem) },
  ] : [
    { key: 'h1_1x2', title: 'Исход 1-го тайма', o: poissonOutcomeProb(model.lambdaHome * p1Share, model.lambdaAway * p1Share) },
    { key: 'h2_1x2', title: 'Исход 2-го тайма', o: poissonOutcomeProb(model.lambdaHome * (1 - p1Share), model.lambdaAway * (1 - p1Share)) },
  ];
  for (const h of halfOutcomes) {
    markets.push({
      key: h.key,
      title: h.title,
      picks: [
        { key: 'home', label: `П1 · ${homeName}`, prob: h.o.home, odds: oddsFromProb(h.o.home) },
        { key: 'draw', label: 'Ничья', prob: h.o.draw, odds: oddsFromProb(h.o.draw) },
        { key: 'away', label: `П2 · ${awayName}`, prob: h.o.away, odds: oddsFromProb(h.o.away) },
      ],
    });
  }
  for (const side of [
    { key: 'team_home', name: homeName, lambda: model.lambdaHome, short: '1' },
    { key: 'team_away', name: awayName, lambda: model.lambdaAway, short: '2' },
  ]) {
    for (const line of [1.5, 2.5, 3.5]) {
      const cur = live ? (side.key === 'team_home' ? live.curHome : live.curAway) : 0;
      const lam = live ? (side.key === 'team_home' ? live.lHomeRem : live.lAwayRem) : side.lambda;
      const pOver = live ? liveOverProb(line, cur, lam) : poissonOver(line, side.lambda);
      markets.push({
        key: side.key,
        line,
        title: `Индивидуальный тотал ${side.short === '1' ? 'хозяев' : 'гостей'}: ${side.name} ${line}`,
        picks: [
          { key: 'over', label: `ИТБ${side.short} ${line}`, prob: pOver, odds: oddsFromProb(pOver) },
          { key: 'under', label: `ИТМ${side.short} ${line}`, prob: 1 - pOver, odds: oddsFromProb(1 - pOver) },
        ],
      });
    }
  }
  if (baselines && !model.live) {
    const threeWay = new Set(['1x2', 'h1_1x2', 'h2_1x2']);
    for (const mk of markets) {
      if (mk.key === 'double_chance') continue;
      if (threeWay.has(mk.key)) {
        const mixed = mk.picks.map((pk) => blendWithBaseline(pk.prob, baselinePickProb(mk.key, mk.line, pk.key, baselines)));
        const sum = mixed.reduce((a, b) => a + (b || 0), 0);
        if (sum > 0) mk.picks.forEach((pk, i) => { pk.prob = mixed[i] / sum; });
      } else {
        const main = mk.picks.find((pk) => pk.key === 'over' || pk.key === 'yes') || mk.picks[0];
        const other = mk.picks.find((pk) => pk !== main);
        const b = blendWithBaseline(main.prob, baselinePickProb(mk.key, mk.line, main.key, baselines));
        if (b != null) {
          main.prob = b;
          if (other) other.prob = 1 - b;
        }
      }
    }
    const oneXtwo = markets.find((mk) => mk.key === '1x2');
    const dc = markets.find((mk) => mk.key === 'double_chance');
    if (oneXtwo && dc) {
      const [home, draw, away] = oneXtwo.picks.map((pk) => pk.prob);
      const vals = { '1X': home + draw, '12': home + away, 'X2': draw + away };
      for (const pk of dc.picks) if (vals[pk.key] != null) pk.prob = vals[pk.key];
    }
  }
  for (const mk of markets) {
    for (const pk of mk.picks) {
      pk.odds = oddsFromProb(pk.prob);
      pk.fair = fairOddsFromProb(pk.prob);
      pk.edge = baselines ? edgeStats(pk.prob, baselinePickProb(mk.key, mk.line, pk.key, baselines)) : null;
    }
  }
  return markets;
}

function signalAutoKey(matchId, market, line, pick) {
  return `${matchId}:${market}:${line == null ? '' : line}:${pick == null ? '' : pick}`;
}

function collectSignalsForDivision(divKey) {
  const cacheKey = `${divKey}|${state.date}|${state.dataVersion}|${state.historyLoaded ? 1 : 0}|${(state.historyMatches || []).length}`;
  if (signalCache.has(cacheKey)) return signalCache.get(cacheKey).slice();
  const entry = state.divisions.get(divKey);
  const matches = entry ? entry.matches : [];
  const allMatches = collectDivisionMatchesAllDates(divKey);
  const baselines = computeMarketBaselines(allMatches);
  const out = [];
  for (const m of matches) {
    if (!m || m.status === 'finished' || m.status === 'pending' || !m.home || !m.away) continue;
    const a = analyzeMatchForBetting(m, allMatches, baselines);
    for (const t of (a.candidates || [])) {
      if (!t || !t.edge || !(t.edge.ev > 0) || !(t.prob > 0) || !(t.prob < 1)) continue;
      out.push({ m, t, live: m.status === 'live', division: divKey });
    }
  }
  if (signalCache.size > 32) signalCache.clear();
  signalCache.set(cacheKey, out);
  return out.slice();
}

function autoPlaceSignalBets() {
  const w = state.wallet;
  if (!w || !w.auto || !w.auto.enabled || state.date !== moscowDateInputValue()) return 0;
  const stake = Number(w.auto.stake) >= 10 ? Math.round(Number(w.auto.stake)) : AUTO_STAKE;
  const signals = [];
  for (const div of CONFIG.divisions) signals.push(...collectSignalsForDivision(div.key));
  signals.sort((a, b) => (b.t.edge.ev - a.t.edge.ev) || (b.t.edge.pp - a.t.edge.pp));
  const existing = new Set(w.bets.filter((b) => b && b.matchId != null && b.market).map((b) => signalAutoKey(b.matchId, b.market, b.line, b.pick ?? b.outcome)));
  const placed = [];
  for (const { m, t, division } of signals) {
    const key = signalAutoKey(m.id, t.market, t.line, t.pick);
    if (existing.has(key)) continue;
    if (w.balance < stake) break;
    let id = Date.now() + placed.length;
    while (w.bets.some((b) => String(b.id) === String(id))) id += 1;
    w.balance -= stake;
    w.bets.push({
      id, matchId: m.id, division, home: m.home, away: m.away,
      market: t.market, line: t.line ?? null, pick: t.pick,
      outcome: t.market === '1x2' ? t.pick : undefined,
      stake, odds: t.odds, status: 'pending', payout: 0,
      auto: true, signalKey: key, signalLabel: t.label,
      edgeEv: t.edge.ev, edgePp: t.edge.pp, createdAt: Date.now(),
    });
    existing.add(key);
    placed.push(w.bets[w.bets.length - 1]);
  }
  if (placed.length) saveWallet();
  return placed.length;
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

/* ---------- Форма команды и прогноз по карточке матча ---------- */

function teamFormSummary(teamName, matches) {
  let n = 0, gf = 0, ga = 0, total = 0, over55 = 0, over45 = 0, btts = 0;
  let h1Games = 0, u45h1 = 0, h2Games = 0, o25h2 = 0, o25h1 = 0;
  let wins = 0, draws = 0, losses = 0, firsts = 0, firstWins = 0, cs = 0, fts = 0;
  for (const m of matches) {
    if (m.status !== 'finished') continue;
    if (m.home !== teamName && m.away !== teamName) continue;
    if (m.homeScore == null || m.awayScore == null) continue;
    const isHome = m.home === teamName;
    const my = isHome ? m.homeScore : m.awayScore;
    const op = isHome ? m.awayScore : m.homeScore;
    n += 1;
    gf += my; ga += op;
    const t = m.homeScore + m.awayScore;
    total += t;
    if (t > 5.5) over55 += 1;
    if (t > 4.5) over45 += 1;
    if (m.homeScore > 0 && m.awayScore > 0) btts += 1;
    const p = periodSplits(m);
    if (p[0] && p[1]) {
      const h1 = p[0][0] + p[0][1];
      const h2 = p[1][0] + p[1][1];
      h1Games += 1; if (h1 <= 4) u45h1 += 1;
      if (h1 > 2.5) o25h1 += 1;
      h2Games += 1; if (h2 > 2.5) o25h2 += 1;
    }
    if (my > op) wins += 1; else if (my === op) draws += 1; else losses += 1;
    if (op === 0) cs += 1;
    if (my === 0) fts += 1;
    const fg = firstGoal(m);
    if (fg && fg.team === teamName) { firsts += 1; if (my > op) firstWins += 1; }
  }
  return {
    n,
    avgFor: n ? gf / n : 0,
    avgAgainst: n ? ga / n : 0,
    avgTotal: n ? total / n : 0,
    over55: n ? Math.round((over55 / n) * 100) : 0,
    over45: n ? Math.round((over45 / n) * 100) : 0,
    btts: n ? Math.round((btts / n) * 100) : 0,
    under45h1: h1Games ? Math.round((u45h1 / h1Games) * 100) : 0,
    over25h2: h2Games ? Math.round((o25h2 / h2Games) * 100) : 0,
    over25h1: h1Games ? Math.round((o25h1 / h1Games) * 100) : 0,
    winRate: n ? Math.round((wins / n) * 100) : 0,
    draws, losses,
    firsts,
    firstRate: n ? Math.round((firsts / n) * 100) : 0,
    firstWinRate: firsts ? Math.round((firstWins / firsts) * 100) : 0,
    cs: n ? Math.round((cs / n) * 100) : 0,
    fts: n ? Math.round((fts / n) * 100) : 0,
  };
}

function buildTeamForms(teams, matches) {
  const map = new Map();
  for (const t of teams) map.set(t, teamFormSummary(t, matches));
  return map;
}

function firstScorerWinProbability(m, forms, baselines) {
  const base = baselines && baselines.firstWin != null ? baselines.firstWin : 0.629;
  const hf = forms && forms.get(m.home);
  const af = forms && forms.get(m.away);
  const firstRate = (f) => (f && f.n >= 3 && f.firsts > 0 ? f.firstRate / 100 : 0.5);
  const hp = Math.max(0.05, Math.min(0.95, firstRate(hf)));
  const ap = Math.max(0.05, Math.min(0.95, firstRate(af)));
  const pHomeFirst = hp / (hp + ap || 1);
  const winRate = (f) => {
    if (!f || !f.firsts) return base;
    const r = Math.max(0, Math.min(1, f.firstWinRate / 100));
    const weight = Math.min(1, f.firsts / 8);
    return base + weight * (r - base);
  };
  return Math.max(0.35, Math.min(0.9, pHomeFirst * winRate(hf) + (1 - pHomeFirst) * winRate(af)));
}

/* Лайв-коррекция: пересчитывает ожидания и вероятности по текущему счёту
   и прошедшему времени матча (2 тайма по 12 минут). */
const HALF_MINUTES = 12;
const MATCH_MINUTES = 24;

function clockToMinutes(str) {
  const m = String(str || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]) + Number(m[3] || 0) / 60;
}

function eventTimeMinutes(e) {
  if (!e) return null;
  return clockToMinutes((e.params && e.params.timeevent) || e.timeevent);
}

/* Игровые минуты приходят как MM:SS (например, 03:07 или 13:56),
   в отличие от настенных меток времени HH:MM:SS. */
function matchMinuteToMinutes(v) {
  const m = String(v || '').match(/(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) + Number(m[2]) / 60;
}

function alignClockMinutes(t, ref) {
  if (t == null || ref == null) return t;
  let x = t;
  while (x - ref < -12 * 60) x += 24 * 60;
  while (x - ref > 12 * 60) x -= 24 * 60;
  return x;
}

function medianNumber(list) {
  const arr = list.filter((v) => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

/* Привязки игрового времени: начало тайма + минуты голов.
   Событие 23 «Начало матча» приходит раньше старта тайма (в среднем на ~30 с),
   поэтому использовать его как старт часов нельзя. */
function matchClockAnchors(m) {
  const events = Array.isArray(m && m.events) ? m.events : [];
  let matchStart = null, first = null, second = null, endFirst = null;
  for (const e of events) {
    if (!e) continue;
    const t = eventTimeMinutes(e);
    if (t == null) continue;
    const name = String(e.e_name || (e.params && e.params.name) || '');
    if (e.event_id === 23 && matchStart == null) matchStart = t;
    if (e.event_id === 26 && /конец тайма\s*1/i.test(name) && endFirst == null) endFirst = t;
    if (e.event_id === 24) {
      if (/тайма\s*1/i.test(name) && first == null) first = t;
      else if (/тайма\s*2/i.test(name) && second == null) second = t;
      else if (first == null) first = t;
      else if (second == null && t !== first) second = t;
    }
  }
  const fallback = clockToMinutes(m && m.timeText);
  const ref = first != null ? first : (matchStart != null ? matchStart : (fallback != null ? fallback : 0));
  const start1Raw = first != null ? alignClockMinutes(first, ref) : null;
  const start2Raw = second != null ? alignClockMinutes(second, ref) : null;
  const endFirstAligned = endFirst != null ? alignClockMinutes(endFirst, ref) : null;
  const matchStartAligned = matchStart != null ? alignClockMinutes(matchStart, ref) : null;
  const candidates1 = [];
  const candidates2 = [];
  if (start1Raw != null) candidates1.push(start1Raw);
  if (start2Raw != null) candidates2.push(start2Raw);
  for (const e of events) {
    if (!e || e.event_id !== 13) continue;
    const minute = matchMinuteToMinutes(e.params && e.params.minutes);
    const wt = eventTimeMinutes(e);
    if (minute == null || wt == null) continue;
    const wa = alignClockMinutes(wt, ref);
    const isSecond = start2Raw != null ? wa >= start2Raw - 1 : minute >= HALF_MINUTES;
    if (isSecond) candidates2.push(wa - (minute - HALF_MINUTES));
    else candidates1.push(wa - minute);
  }
  return {
    matchStart: matchStartAligned,
    start1: candidates1.length ? medianNumber(candidates1) : null,
    start2: candidates2.length ? medianNumber(candidates2) : null,
    end1: endFirstAligned,
  };
}

function matchLiveElapsed(m) {
  const anchors = matchClockAnchors(m);
  const p = moscowParts();
  const nowRaw = Number(p.hour) * 60 + Number(p.minute) + Number(p.second) / 60;
  if (anchors.start2 != null) {
    const now2 = alignClockMinutes(nowRaw, anchors.start2);
    if (now2 >= anchors.start2) {
      return Math.max(0, Math.min(MATCH_MINUTES, HALF_MINUTES + (now2 - anchors.start2)));
    }
  }
  const start1 = anchors.start1;
  if (start1 != null) {
    const now1 = alignClockMinutes(nowRaw, start1);
    if (now1 < start1) return 0;
    return Math.max(0, Math.min(HALF_MINUTES, now1 - start1));
  }
  const start = anchors.matchStart != null ? anchors.matchStart : (m && m.timeText ? clockToMinutes(m.timeText) : null);
  if (start == null) return null;
  const now = alignClockMinutes(nowRaw, start);
  const elapsed = now - start;
  if (elapsed < 0) return 0;
  return Math.max(0, Math.min(MATCH_MINUTES, elapsed));
}

function matchLiveHalfLabel(m, elapsed) {
  if (elapsed == null) return null;
  if (elapsed < HALF_MINUTES) return '1-й тайм';
  const anchors = matchClockAnchors(m);
  const p = moscowParts();
  const nowRaw = Number(p.hour) * 60 + Number(p.minute) + Number(p.second) / 60;
  if (anchors.start2 != null) {
    const now2 = alignClockMinutes(nowRaw, anchors.start2);
    if (now2 < anchors.start2) return 'перерыв';
  } else if (anchors.end1 != null) {
    const now1 = alignClockMinutes(nowRaw, anchors.end1);
    if (now1 >= anchors.end1) return 'перерыв';
  }
  return '2-й тайм';
}

function liveProjection(m, baseModel) {
  if (m.homeScore == null || m.awayScore == null) return null;
  const elapsed = matchLiveElapsed(m) ?? 0;
  const splits = periodSplits(m);
  const curHome = m.homeScore;
  const curAway = m.awayScore;
  const secondHalf = elapsed >= HALF_MINUTES || splits.length >= 2;
  let h1Home = 0, h1Away = 0, h2Home = 0, h2Away = 0;
  if (splits[0]) { h1Home = splits[0][0]; h1Away = splits[0][1]; }
  else if (!secondHalf) { h1Home = curHome; h1Away = curAway; }
  if (splits[1]) { h2Home = splits[1][0]; h2Away = splits[1][1]; }
  else if (secondHalf) {
    h2Home = Math.max(0, curHome - h1Home);
    h2Away = Math.max(0, curAway - h1Away);
  }
  const rem1 = Math.max(0, Math.min(1, (HALF_MINUTES - Math.min(elapsed, HALF_MINUTES)) / HALF_MINUTES));
  const rem2 = elapsed < HALF_MINUTES ? 1 : Math.max(0, Math.min(1, (MATCH_MINUTES - elapsed) / HALF_MINUTES));
  const p1Share = baseModel.p1Share ?? 0.5;
  const l1HomeRem = baseModel.lambdaHome * p1Share * rem1;
  const l1AwayRem = baseModel.lambdaAway * p1Share * rem1;
  const l2HomeRem = baseModel.lambdaHome * (1 - p1Share) * rem2;
  const l2AwayRem = baseModel.lambdaAway * (1 - p1Share) * rem2;
  const l1Rem = l1HomeRem + l1AwayRem;
  const l2Rem = l2HomeRem + l2AwayRem;
  const lHomeRem = l1HomeRem + l2HomeRem;
  const lAwayRem = l1AwayRem + l2AwayRem;
  const h1Total = h1Home + h1Away;
  const h2Total = h2Home + h2Away;
  const curTotal = curHome + curAway;
  const remTotalLambda = l1Rem + l2Rem;

  const pOverRem = (line, current, lambda) => 1 - poissonCdf(Math.floor(line - current), lambda);
  const pUnderH1 = secondHalf ? (h1Total <= 4 ? 1 : 0) : poissonCdf(4 - h1Total, l1Rem);
  const pUnder35H1 = secondHalf ? (h1Total <= 3 ? 1 : 0) : poissonCdf(3 - h1Total, l1Rem);
  const pOver25h1 = secondHalf ? (h1Total > 2.5 ? 1 : 0) : (1 - poissonCdf(Math.floor(2.5 - h1Total), l1Rem));
  const pOver25h2 = pOverRem(2.5, h2Total, l2Rem);
  const pHomeScores = curHome > 0 ? 1 : 1 - Math.exp(-lHomeRem);
  const pAwayScores = curAway > 0 ? 1 : 1 - Math.exp(-lAwayRem);
  const pBtts = pHomeScores * pAwayScores;

  let pHome = 0, pDraw = 0, pAway = 0;
  let top = { home: curHome, away: curAway, p: 0 };
  for (let i = 0; i <= 9; i++) {
    const pi = poissonPmf(i, lHomeRem);
    for (let j = 0; j <= 9; j++) {
      const pr = pi * poissonPmf(j, lAwayRem);
      const hs = curHome + i, as = curAway + j;
      if (hs > as) pHome += pr; else if (hs === as) pDraw += pr; else pAway += pr;
      if (pr > top.p) top = { home: hs, away: as, p: pr };
    }
  }
  const sum = pHome + pDraw + pAway || 1;
  pHome /= sum; pDraw /= sum; pAway /= sum;
  top.p /= sum;

  return {
    elapsed, secondHalf,
    curHome, curAway, curTotal, h1Home, h1Away, h2Home, h2Away, h1Total, h2Total,
    l1Rem, l2Rem, l1HomeRem, l1AwayRem, l2HomeRem, l2AwayRem, lHomeRem, lAwayRem,
    projH1: h1Total + l1Rem,
    projH2: h2Total + l2Rem,
    projTotal: h1Total + l1Rem + h2Total + l2Rem,
    projHome: curHome + lHomeRem,
    projAway: curAway + lAwayRem,
    pUnder45h1: pUnderH1,
    pUnder35h1: pUnder35H1,
    pOver45: pOverRem(4.5, curTotal, remTotalLambda),
    pOver55: pOverRem(5.5, curTotal, remTotalLambda),
    pOver25h1, pOver25h2, pBtts,
    pHome, pDraw, pAway, topScore: top, topProb: top.p,
  };
}

function analyzeMatchForBetting(m, allMatches, baselines) {
  const baseModel = goalsModel(m.home, m.away, allMatches);
  const baseStats = baselines || computeMarketBaselines(allMatches);
  let model = baseModel;
  let live = null;
  if (m.status === 'live' && m.homeScore != null && m.awayScore != null) {
    live = liveProjection(m, baseModel);
    if (live) {
      model = {
        ...baseModel,
        lambdaTotal: live.projTotal,
        lambda1: live.projH1,
        lambda2: live.projH2,
        lambdaHome: live.projHome,
        lambdaAway: live.projAway,
        pHome: live.pHome,
        pDraw: live.pDraw,
        pAway: live.pAway,
        topScore: live.topScore,
        topProb: live.topProb,
        live: true,
        elapsed: live.elapsed,
      };
    }
  }
  const cal = (p, market, line, pick) => (live || !baseStats)
    ? p
    : blendWithBaseline(p, baselinePickProb(market, line, pick, baseStats));
  const pUnder45h1 = cal(live ? live.pUnder45h1 : poissonCdf(4, baseModel.lambda1), 'total_h1', 4.5, 'under');
  const pUnder35h1 = cal(live ? live.pUnder35h1 : poissonCdf(3, baseModel.lambda1), 'total_h1', 3.5, 'under');
  const pOver45 = cal(live ? live.pOver45 : poissonOver(4.5, baseModel.lambdaTotal), 'total_match', 4.5, 'over');
  const pOver55 = cal(live ? live.pOver55 : poissonOver(5.5, baseModel.lambdaTotal), 'total_match', 5.5, 'over');
  const pOver25h1 = cal(live ? live.pOver25h1 : poissonOver(2.5, baseModel.lambda1), 'total_h1', 2.5, 'over');
  const pOver25h2 = cal(live ? live.pOver25h2 : poissonOver(2.5, baseModel.lambda2), 'total_h2', 2.5, 'over');
  const pBtts = cal(live ? live.pBtts : (1 - poissonPmf(0, baseModel.lambdaHome)) * (1 - poissonPmf(0, baseModel.lambdaAway)), 'btts', undefined, 'yes');
  if (!live && baseStats && baseStats.outcomes) {
    const raw = [model.pHome, model.pDraw, model.pAway];
    const base = [baseStats.outcomes.home, baseStats.outcomes.draw, baseStats.outcomes.away];
    const mixed = raw.map((p, i) => blendWithBaseline(p, base[i]));
    const sum = mixed.reduce((a, b) => a + (b || 0), 0);
    if (sum > 0) model = { ...model, pHome: mixed[0] / sum, pDraw: mixed[1] / sum, pAway: mixed[2] / sum };
  }
  const candidates = [
    { key: 'h1u45', label: '1Т ≤ 4', prob: pUnder45h1, strong: pUnder45h1 >= 0.93, tone: 'calm', market: 'total_h1', line: 4.5, pick: 'under' },
    { key: 'h1u35', label: '1Т ТМ 3.5', prob: pUnder35h1, strong: pUnder35h1 >= H1_TM35_HIGHLIGHT, tone: 'calm', market: 'total_h1', line: 3.5, pick: 'under' },
    { key: 'o45', label: 'ТБ 4.5', prob: pOver45, strong: pOver45 >= 0.78, tone: 'hot', market: 'total_match', line: 4.5, pick: 'over' },
    { key: 'o55', label: 'ТБ 5.5', prob: pOver55, strong: pOver55 >= 0.58, tone: 'hot', market: 'total_match', line: 5.5, pick: 'over' },
    { key: 'btts', label: 'Обе забьют', prob: pBtts, strong: pBtts >= 0.95, tone: 'accent', market: 'btts', pick: 'yes' },
    { key: 'h2o25', label: '2Т ТБ 2.5', prob: pOver25h2, strong: pOver25h2 >= 0.66, tone: 'hot', market: 'total_h2', line: 2.5, pick: 'over' },
    { key: 'h1o25', label: '1Т ТБ 2.5', prob: pOver25h1, strong: pOver25h1 >= 0.63, tone: 'hot', market: 'total_h1', line: 2.5, pick: 'over' },
  ];
  for (const t of candidates) {
    t.odds = oddsFromProb(t.prob);
    t.fair = fairOddsFromProb(t.prob);
    t.edge = edgeStats(t.prob, baselinePickProb(t.market, t.line, t.pick, baseStats));
  }
  const tags = candidates.filter((t) => t.strong && t.prob > 0 && t.prob < 1).sort((a, b) => b.prob - a.prob).slice(0, 4);
  return {
    model, pUnder45h1, pUnder35h1, pOver45, pOver55, pOver25h1, pOver25h2, pBtts, candidates, tags, live,
  };
}

function formText(f) {
  if (!f || !f.n) return 'нет истории';
  return `ср. ${f.avgTotal.toFixed(1)} · забито ${f.avgFor.toFixed(1)} · ТБ5.5 ${f.over55}% · 1Т≤4 ${f.under45h1}%`;
}

function teamCompareHtml(m, hf, af) {
  const has = (f) => f && f.n > 0;
  const val = (f, v, suffix = '') => (has(f) ? `${v}${suffix}` : '—');
  const row = (label, a, b) => `<div class="tc-row"><span>${label}</span><b>${a}</b><b>${b}</b></div>`;
  return `
    <div class="team-compare">
      <div class="tc-title"><span>Следующий матч · результативность команд</span><span class="tc-note">по загруженной истории</span></div>
      <div class="tc-row tc-names"><span>Показатель</span><b>${escapeHtml(m.home)}</b><b>${escapeHtml(m.away)}</b></div>
      ${row('Матчей', val(hf, hf ? hf.n : '—'), val(af, af ? af.n : '—'))}
      ${row('Голы за / против', has(hf) ? `${hf.avgFor.toFixed(1)} / ${hf.avgAgainst.toFixed(1)}` : '—', has(af) ? `${af.avgFor.toFixed(1)} / ${af.avgAgainst.toFixed(1)}` : '—')}
      ${row('Тотал в среднем', val(hf, hf ? hf.avgTotal.toFixed(1) : '—'), val(af, af ? af.avgTotal.toFixed(1) : '—'))}
      ${row('ТБ 5.5', val(hf, hf ? hf.over55 : 0, '%'), val(af, af ? af.over55 : 0, '%'))}
      ${row('Обе забьют', val(hf, hf ? hf.btts : 0, '%'), val(af, af ? af.btts : 0, '%'))}
      ${row('1-й тайм ≤ 4', val(hf, hf ? hf.under45h1 : 0, '%'), val(af, af ? af.under45h1 : 0, '%'))}
      ${row('2-й тайм ТБ 2.5', val(hf, hf ? hf.over25h2 : 0, '%'), val(af, af ? af.over25h2 : 0, '%'))}
      ${row('Победы', val(hf, hf ? hf.winRate : 0, '%'), val(af, af ? af.winRate : 0, '%'))}
      ${row('Первый гол / победа', has(hf) ? `${hf.firstRate}% / ${hf.firstWinRate}%` : '—', has(af) ? `${af.firstRate}% / ${af.firstWinRate}%` : '—')}
    </div>`;
}

function matchForecastHtml(m, analysis, forms, isNext) {
  const model = analysis.model;
  const hf = forms.get(m.home);
  const af = forms.get(m.away);
  const liveTag = analysis.live ? '<span class="forecast-live-tag">LIVE · пересчёт</span>' : '';
  const tagItems = analysis.tags.map((t) => {
    const edge = t.edge ? ` <em class="tag-edge ${t.edge.pp >= 0 ? 'plus' : 'minus'}">${t.edge.pp >= 0 ? '+' : ''}${t.edge.pp.toFixed(1)}</em>` : '';
    const edgeTitle = t.edge ? ` · перевес ${t.edge.pp >= 0 ? '+' : ''}${t.edge.pp.toFixed(1)} п.п. (EV ${t.edge.ev >= 0 ? '+' : ''}${t.edge.ev.toFixed(1)}%)` : '';
    return `<span class="match-tag ${t.tone}" title="P ${Math.round(t.prob * 100)}% · Кэф* ${t.odds.toFixed(2)} (fair ${t.fair.toFixed(2)})${edgeTitle}">${escapeHtml(t.label)} <b>${Math.round(t.prob * 100)}%</b>${edge}</span>`;
  }).join('');
  const tags = `<div class="match-tags">${tagItems}</div>`;
  const oddsRow = `
    <div class="forecast-odds-row" title="Кэф* = 1/P/1.111 (маржа BetBoom: 1.80 на равновероятные исходы), fair = 1/P; пересчитывается при каждом обновлении">
      <span>Кэф*: П1 <b>${oddsFromProb(model.pHome).toFixed(2)}</b> · X <b>${oddsFromProb(model.pDraw).toFixed(2)}</b> · П2 <b>${oddsFromProb(model.pAway).toFixed(2)}</b></span>
      <span>ТБ 4.5 <b>${oddsFromProb(analysis.pOver45).toFixed(2)}</b> · ТБ 5.5 <b>${oddsFromProb(analysis.pOver55).toFixed(2)}</b> · 1Т ≤4 <b>${oddsFromProb(analysis.pUnder45h1).toFixed(2)}</b> · 2Т ТБ 2.5 <b>${oddsFromProb(analysis.pOver25h2).toFixed(2)}</b> · BTTS <b>${oddsFromProb(analysis.pBtts).toFixed(2)}</b></span>
    </div>`;
  const formBlock = `
    <div class="match-team-forms">
      <div class="team-form-box home"><span class="tf-title" title="${escapeAttr(m.home)}">${escapeHtml(m.home)}</span><span class="tf-text">${escapeHtml(formText(hf))}</span></div>
      <div class="team-form-box away"><span class="tf-title" title="${escapeAttr(m.away)}">${escapeHtml(m.away)}</span><span class="tf-text">${escapeHtml(formText(af))}</span></div>
    </div>`;
  const forecast = `
    <div class="match-forecast">
      <div class="forecast-grid">
        <div class="forecast-cell"><span>Ожидаемый тотал ${liveTag}</span><b>${model.lambdaTotal.toFixed(1)}</b></div>
        <div class="forecast-cell"><span>1-й тайм</span><b>${model.lambda1.toFixed(1)}</b></div>
        <div class="forecast-cell"><span>2-й тайм</span><b>${model.lambda2.toFixed(1)}</b></div>
        <div class="forecast-cell forecast-outcomes-cell"><span>Исход</span><div class="forecast-outcomes"><b>П1 ${Math.round(model.pHome * 100)}%</b><b>X ${Math.round(model.pDraw * 100)}%</b><b>П2 ${Math.round(model.pAway * 100)}%</b></div></div>
      </div>
      ${oddsRow}
      ${tags}
      ${formBlock}
    </div>`;
  return forecast + (isNext ? teamCompareHtml(m, hf, af) : '');
}

function featureDateShift(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function featureDaysWindow(period, endDay) {
  const count = period === 'month' ? 30 : 7;
  const days = [];
  for (let i = count - 1; i >= 0; i--) days.push(featureDateShift(endDay, -i));
  return days;
}

function featurePeriodNavHtml(period) {
  const cur = period || state.featurePeriod || 'day';
  const item = (key, label) => `<button type="button" class="feature-period-btn${cur === key ? ' active' : ''}" data-feature-period="${key}" role="tab" aria-selected="${cur === key ? 'true' : 'false'}">${label}</button>`;
  return `<div class="feature-periods" role="tablist" aria-label="Период подборок">${item('day', 'День')}${item('week', 'Неделя')}${item('month', 'Месяц')}${item('all', 'Всё время')}</div>`;
}

function featurePanelDefs() {
  return [
    { key: 'h1u35', tone: 'calm', title: '1-й тайм ТМ 3.5 (≤ 3 голов)', pass: (r) => r.h1 != null && r.h1 <= 3, eligible: (r) => r.h1 != null, fact: (r) => `1Т: ${r.h1}`, desc: 'в первом тайме 3 гола или меньше' },
    { key: 'h1u45', tone: 'calm', title: '1-й тайм ≤ 4 голов', pass: (r) => r.h1 != null && r.h1 <= 4, eligible: (r) => r.h1 != null, fact: (r) => `1Т: ${r.h1}`, desc: 'в первом тайме 4 гола или меньше' },
    { key: 'firstWin', tone: 'first', title: 'Победа первого забившего', pass: (r) => r.firstWin === true, eligible: (r) => r.firstTeam != null, fact: (r) => `Первый гол: ${r.firstTeam || '—'}`, desc: 'команда, открывшая счёт, выигрывает матч' },
    { key: 'firstLeadHT', tone: 'accent', title: 'Первый забивший — лидер после 1Т', pass: (r) => r.firstTeam != null && r.leaderTeam === r.firstTeam, eligible: (r) => r.firstTeam != null, fact: (r) => r.firstTeam ? `Первый гол: ${r.firstTeam}` : 'Гола не было', desc: 'команда, открывшая счёт, лидирует после первого тайма' },
    { key: 'leaderWin', tone: 'accent', title: 'Лидер после 1Т побеждает', pass: (r) => r.leaderWin === true, eligible: (r) => r.leaderTeam != null, fact: (r) => r.leaderTeam ? `Лидер: ${r.leaderTeam}` : 'После 1Т ничья', desc: 'команда, ведущая после первого тайма, выигрывает матч; это не обязательно первый забивший' },
    { key: 'comebackWin', tone: 'first', title: 'Отыграли 0:1 / 1:0 и победили', pass: (r) => r.comebackWin === true, eligible: (r) => r.firstTeam != null, fact: (r) => r.firstTeam ? `Первый гол: ${r.firstTeam}` : 'Гола не было', desc: 'команда пропустила первой, отыграла счёт 0:1 или 1:0 и выиграла матч' },
    { key: 'o45', tone: 'hot', title: 'ТБ 4.5 в матче', pass: (r) => r.total > 4.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 5 голов или больше' },
    { key: 'o55', tone: 'hot', title: 'ТБ 5.5 в матче', pass: (r) => r.total > 5.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 6 голов или больше' },
    { key: 'tm65', tone: 'calm', title: 'ТМ 6.5 в матче', pass: (r) => r.total < 6.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 6 голов или меньше' },
    { key: 'tm75', tone: 'calm', title: 'ТМ 7.5 в матче', pass: (r) => r.total < 7.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 7 голов или меньше' },
    { key: 'tm85', tone: 'calm', title: 'ТМ 8.5 в матче', pass: (r) => r.total < 8.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 8 голов или меньше' },
    { key: 'tm95', tone: 'calm', title: 'ТМ 9.5 в матче', pass: (r) => r.total < 9.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 9 голов или меньше' },
    { key: 'notDraw', tone: 'first', title: 'Не ничья', pass: (r) => r.m.homeScore !== r.m.awayScore, eligible: () => true, fact: (r) => r.m.homeScore === r.m.awayScore ? 'Ничья' : 'Есть победитель', desc: 'матч заканчивается победой одной из команд' },
    { key: 'homeWin', tone: 'first', title: 'Победа левой команды', pass: (r) => r.m.homeScore > r.m.awayScore, eligible: () => true, fact: (r) => `Левая: ${r.m.homeScore}`, desc: 'побеждает левая команда в паре' },
    { key: 'awayWin', tone: 'first', title: 'Победа правой команды', pass: (r) => r.m.awayScore > r.m.homeScore, eligible: () => true, fact: (r) => `Правая: ${r.m.awayScore}`, desc: 'побеждает правая команда в паре' },
    { key: 'h1Draw', tone: 'calm', title: '1-й тайм — ничья', pass: (r) => r.h1Draw === true, eligible: (r) => r.h1Draw != null, fact: (r) => `1Т: ${r.h1Score}`, desc: 'в первом тайме зафиксирована ничья' },
    { key: 'h1NotDraw', tone: 'first', title: '1-й тайм — не ничья', pass: (r) => r.h1Draw === false, eligible: (r) => r.h1Draw != null, fact: (r) => `1Т: ${r.h1Score}`, desc: 'в первом тайме есть победитель' },
    { key: 'h1HomeWin', tone: 'accent', title: '1-й тайм — победа левой команды', pass: (r) => r.h1HomeWin === true, eligible: (r) => r.h1HomeWin != null, fact: (r) => `1Т: ${r.h1Score}`, desc: 'левая команда выигрывает первый тайм' },
    { key: 'h1AwayWin', tone: 'accent', title: '1-й тайм — победа правой команды', pass: (r) => r.h1AwayWin === true, eligible: (r) => r.h1AwayWin != null, fact: (r) => `1Т: ${r.h1Score}`, desc: 'правая команда выигрывает первый тайм' },
    { key: 'h2Draw', tone: 'calm', title: '2-й тайм — ничья', pass: (r) => r.h2Draw === true, eligible: (r) => r.h2Draw != null, fact: (r) => `2Т: ${r.h2Score}`, desc: 'во втором тайме зафиксирована ничья' },
    { key: 'h2NotDraw', tone: 'first', title: '2-й тайм — не ничья', pass: (r) => r.h2Draw === false, eligible: (r) => r.h2Draw != null, fact: (r) => `2Т: ${r.h2Score}`, desc: 'во втором тайме есть победитель' },
    { key: 'h2HomeWin', tone: 'accent', title: '2-й тайм — победа левой команды', pass: (r) => r.h2HomeWin === true, eligible: (r) => r.h2HomeWin != null, fact: (r) => `2Т: ${r.h2Score}`, desc: 'левая команда выигрывает второй тайм' },
    { key: 'h2AwayWin', tone: 'accent', title: '2-й тайм — победа правой команды', pass: (r) => r.h2AwayWin === true, eligible: (r) => r.h2AwayWin != null, fact: (r) => `2Т: ${r.h2Score}`, desc: 'правая команда выигрывает второй тайм' },
    { key: 'btts', tone: 'accent', title: 'Обе забьют', pass: (r) => r.btts, eligible: () => true, fact: () => 'Да', desc: 'обе команды забили хотя бы по голу' },
    { key: 'noBtts', tone: 'accent', title: 'Одна команда не забьёт', pass: (r) => !r.btts, eligible: () => true, fact: (r) => `Счёт: ${r.m.homeScore}:${r.m.awayScore}`, desc: 'хотя бы одна команда остаётся без гола' },
    { key: 'bttsO55', tone: 'hot', title: 'Обе забьют и ТБ 5.5', pass: (r) => r.btts && r.total > 5.5, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'обе забили, а тотал больше 5.5' },
    { key: 'close1', tone: 'calm', title: 'Разница ≤ 1 гола', pass: (r) => Math.abs(r.m.homeScore - r.m.awayScore) <= 1, eligible: () => true, fact: (r) => `Разница: ${Math.abs(r.m.homeScore - r.m.awayScore)}`, desc: 'победитель отрывается максимум на один гол' },
    { key: 'odd', tone: 'calm', title: 'Нечётный тотал', pass: (r) => r.total % 2 === 1, eligible: () => true, fact: (r) => `Тотал: ${r.total}`, desc: 'суммарное число голов нечётное' },
    { key: 'h2o25', tone: 'hot', title: '2-й тайм ТБ 2.5', pass: (r) => r.h2 != null && r.h2 > 2.5, eligible: (r) => r.h2 != null, fact: (r) => `2Т: ${r.h2}`, desc: 'во втором тайме 3 гола или больше' },
  ];
}

function featureRowFromMatch(m, day) {
  const p = periodSplits(m);
  const h1 = p[0] ? p[0][0] + p[0][1] : null;
  const h2 = p[1] ? p[1][0] + p[1][1] : null;
  const fg = firstGoal(m);
  const firstIsHome = fg ? (fg.isHome != null ? !!fg.isHome : fg.team === m.home) : null;
  const firstTeam = fg ? (fg.team || (firstIsHome ? m.home : m.away)) : null;
  const firstWin = fg && m.homeScore !== m.awayScore
    ? ((firstIsHome && m.homeScore > m.awayScore) || (!firstIsHome && m.awayScore > m.homeScore))
    : null;
  const comebackWin = fg && m.homeScore !== m.awayScore
    ? ((firstIsHome && m.awayScore > m.homeScore) || (!firstIsHome && m.homeScore > m.awayScore))
    : false;
  const p1 = p[0];
  const p2 = p[1];
  const h1Score = p1 ? `${p1[0]}:${p1[1]}` : null;
  const h2Score = p2 ? `${p2[0]}:${p2[1]}` : null;
  const h1Draw = p1 ? p1[0] === p1[1] : null;
  const h2Draw = p2 ? p2[0] === p2[1] : null;
  const h1HomeWin = p1 ? p1[0] > p1[1] : null;
  const h1AwayWin = p1 ? p1[1] > p1[0] : null;
  const h2HomeWin = p2 ? p2[0] > p2[1] : null;
  const h2AwayWin = p2 ? p2[1] > p2[0] : null;
  const leaderDiff = p1 ? p1[0] - p1[1] : null;
  const leaderTeam = leaderDiff == null || leaderDiff === 0 ? null : leaderDiff > 0 ? m.home : m.away;
  const leaderWin = leaderTeam
    ? (leaderTeam === m.home ? m.homeScore > m.awayScore : m.awayScore > m.homeScore)
    : false;
  return { m, day: m.day || day || null, h1, h2, h1Score, h2Score, h1Draw, h2Draw, h1HomeWin, h1AwayWin, h2HomeWin, h2AwayWin, total: m.homeScore + m.awayScore, btts: m.homeScore > 0 && m.awayScore > 0, firstTeam, firstWin, comebackWin, leaderTeam, leaderWin };
}

function goalRecordMatches() {
  const map = new Map();
  for (const m of (state.historyMatches || [])) {
    if (m && m.status === 'finished' && m.homeScore != null && m.awayScore != null) map.set(m.id, m);
  }
  for (const m of collectAllMatches()) {
    if (m && m.status === 'finished' && m.homeScore != null && m.awayScore != null) map.set(m.id, m);
  }
  return [...map.values()];
}

function goalRecordsData() {
  const matches = goalRecordMatches();
  const best = {};
  const consider = (key, value, payload) => {
    if (!best[key] || value > best[key].value) best[key] = { value, count: 1, items: [payload], ...payload };
    else if (value === best[key].value) {
      best[key].count += 1;
      best[key].items.push(payload);
    }
  };
  for (const m of matches) {
    const home = Number(m.homeScore), away = Number(m.awayScore);
    const total = home + away;
    consider('total', total, { m, home, away });
    const teamGoals = Math.max(home, away);
    consider('team', teamGoals, { m, home, away, side: home >= away ? 'home' : 'away', team: home >= away ? m.home : m.away });
    consider('margin', Math.abs(home - away), { m, home, away });
    const halves = periodSplits(m);
    halves.slice(0, 2).forEach((p, idx) => {
      consider('half', p[0] + p[1], { m, home, away, half: idx + 1, score: `${p[0]}-${p[1]}` });
    });
  }
  return { count: matches.length, best };
}

function goalRecordsHtml() {
  const data = goalRecordsData();
  if (!data.count || !data.best.total) return '';
  const dayLabel = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}` : '—');
  const divName = (m) => {
    const div = CONFIG.divisions.find((d) => d.key === m.division);
    return div ? div.name : (m.division || '—');
  };
  const matchMeta = (m) => `${escapeHtml(m.home)} — ${escapeHtml(m.away)} · ${m.homeScore}:${m.awayScore} · ${escapeHtml(dayLabel(m.day))} · ${escapeHtml(divName(m))}`;
  const repeatList = (best, detailFn) => {
    if (!best || best.count <= 1) return '';
    const items = Array.isArray(best.items) && best.items.length ? best.items : [best];
    const rows = items.map((item) => {
      const detail = detailFn ? detailFn(item) : '';
      return `<div class="record-repeat-item">${matchMeta(item.m)}${detail ? ` · ${escapeHtml(detail)}` : ''}</div>`;
    }).join('');
    return `<details class="record-repeat"><summary>Такое значение встречается ${best.count} ${plural(best.count, 'раз', 'раза', 'раз')} — показать где</summary><div class="record-repeat-list">${rows}</div></details>`;
  };
  const card = (tone, title, best, value, fact, detailFn) => best ? `
    <article class="feature-card tone-${tone} record-card">
      <div class="feature-card-head"><h3>${title}</h3><span class="feature-rate">${value}</span></div>
      <div class="feature-card-desc">${fact}</div>
      <div class="record-meta">${matchMeta(best.m)}</div>
      ${repeatList(best, detailFn)}
    </article>` : '';
  const b = data.best;
  const cards = [
    card('hot', 'Максимум голов в матче', b.total, `${b.total.value} ${plural(b.total.value, 'гол', 'гола', 'голов')}`, `${b.total.home}:${b.total.away}`),
    card('accent', 'Максимум голов одной команды', b.team, `${b.team.value} ${plural(b.team.value, 'гол', 'гола', 'голов')}`, `${escapeHtml(b.team.team || '')}`, (item) => item.team || ''),
    card('first', 'Самая крупная победа', b.margin, `+${b.margin.value}`, `${b.margin.home}:${b.margin.away}`),
    card('calm', 'Максимум голов в одном тайме', b.half, `${b.half.value} ${plural(b.half.value, 'гол', 'гола', 'голов')}`, `${b.half.half === 1 ? '1-й тайм' : '2-й тайм'} · ${b.half.score}`, (item) => `${item.half === 1 ? '1-й тайм' : '2-й тайм'} · ${item.score}`),
  ].filter(Boolean);
  return `<section class="records-section" aria-label="Абсолютные рекорды по голам">
    <div class="feature-tables-head"><h2>Абсолютные рекорды по голам</h2><span class="feature-tables-note">Все дивизионы · вся загруженная история · ${data.count} матчей</span></div>
    <div class="feature-grid records-grid">${cards.join('')}</div>
  </section>`;
}

function comebackRecordsData() {
  const matches = goalRecordMatches();
  const best = {};
  let comebacks = 0;
  let big = 0;
  let inPlayComebacks = 0;
  let inPlayBig = 0;
  const consider = (key, value, payload) => {
    if (!best[key] || value > best[key].value) best[key] = { value, count: 1, items: [payload], ...payload };
    else if (value === best[key].value) {
      best[key].count += 1;
      best[key].items.push(payload);
    }
  };
  for (const m of matches) {
    const p = periodSplits(m);
    if (p.length >= 2) {
      const [h1, a1] = p[0];
      const [h2, a2] = p[1];
      const homeWin = m.homeScore > m.awayScore;
      const awayWin = m.awayScore > m.homeScore;
      let side = null, deficit = 0, second = 0;
      if (homeWin && h1 < a1) { side = 'home'; deficit = a1 - h1; second = h2; }
      else if (awayWin && a1 < h1) { side = 'away'; deficit = h1 - a1; second = a2; }
      if (side) {
        comebacks += 1;
        if (deficit >= 3) big += 1;
        const total = m.homeScore + m.awayScore;
        const payload = { m, side, deficit, total, second, h1, a1, h2, a2 };
        consider('deficit', deficit, payload);
        consider('total', total, payload);
        consider('second', second, payload);
      }
    }

    const goals = Array.isArray(m.goals) ? [...m.goals] : [];
    if (!goals.length) continue;
    goals.sort((a, b) => (minSec(a && a.minutes) ?? Infinity) - (minSec(b && b.minutes) ?? Infinity));
    let h = 0, a = 0;
    let homeDeficit = 0, awayDeficit = 0;
    let homeMoment = null, awayMoment = null;
    for (const g of goals) {
      if (!g) continue;
      const homeGoal = g.isHome === true || (g.isHome == null && g.team === m.home);
      if (homeGoal) h += 1; else a += 1;
      if (a - h > homeDeficit) {
        homeDeficit = a - h;
        homeMoment = { h, a, minute: g.minutes || null };
      }
      if (h - a > awayDeficit) {
        awayDeficit = h - a;
        awayMoment = { h, a, minute: g.minutes || null };
      }
    }
    const homeWon = m.homeScore > m.awayScore;
    const awayWon = m.awayScore > m.homeScore;
    if (homeWon && homeDeficit > 0) {
      inPlayComebacks += 1;
      if (homeDeficit >= 3) inPlayBig += 1;
      consider('inplayDeficit', homeDeficit, { m, side: 'home', deficit: homeDeficit, fromH: homeMoment.h, fromA: homeMoment.a, minute: homeMoment.minute });
    } else if (awayWon && awayDeficit > 0) {
      inPlayComebacks += 1;
      if (awayDeficit >= 3) inPlayBig += 1;
      consider('inplayDeficit', awayDeficit, { m, side: 'away', deficit: awayDeficit, fromH: awayMoment.h, fromA: awayMoment.a, minute: awayMoment.minute });
    }
  }
  return { count: matches.length, comebacks, big, inPlayComebacks, inPlayBig, best };
}

function comebackRecordsHtml() {
  const data = comebackRecordsData();
  if (!data.best.deficit && !data.best.inplayDeficit) return '';
  const dayLabel = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}` : '—');
  const divName = (m) => {
    const div = CONFIG.divisions.find((d) => d.key === m.division);
    return div ? div.name : (m.division || '—');
  };
  const path = (b) => `${b.h1}:${b.a1} → ${b.m.homeScore}:${b.m.awayScore}`;
  const inplayPath = (b) => `${b.fromH}:${b.fromA}${b.minute ? ` (${b.minute})` : ''} → ${b.m.homeScore}:${b.m.awayScore}`;
  const meta = (b) => `${escapeHtml(b.m.home)} — ${escapeHtml(b.m.away)} · ${escapeHtml(dayLabel(b.m.day))} · ${escapeHtml(divName(b.m))}`;
  const repeatList = (best, detailFn) => {
    if (!best || best.count <= 1) return '';
    const items = Array.isArray(best.items) && best.items.length ? best.items : [best];
    const rows = items.map((item) => {
      const detail = detailFn ? detailFn(item) : '';
      return `<div class="record-repeat-item">${meta(item)}${detail ? ` · ${escapeHtml(detail)}` : ''}</div>`;
    }).join('');
    return `<details class="record-repeat"><summary>Такое значение встречается ${best.count} ${plural(best.count, 'раз', 'раза', 'раз')} — показать где</summary><div class="record-repeat-list">${rows}</div></details>`;
  };
  const card = (tone, title, best, value, fact, detailFn) => best ? `
    <article class="feature-card tone-${tone} record-card">
      <div class="feature-card-head"><h3>${title}</h3><span class="feature-rate">${value}</span></div>
      <div class="feature-card-desc">${fact}</div>
      <div class="record-meta">${meta(best)}</div>
      ${repeatList(best, detailFn)}
    </article>` : '';
  const b = data.best;
  const share = data.count ? Math.round((data.comebacks / data.count) * 1000) / 10 : 0;
  const cards = [
    card('hot', 'Максимальный отыгрыш по ходу матча', b.inplayDeficit, `${b.inplayDeficit.value} ${plural(b.inplayDeficit.value, 'гол', 'гола', 'голов')}`, `Счёт в момент отставания: ${inplayPath(b.inplayDeficit)}`, (item) => inplayPath(item)),
    card('first', 'Максимальный отыгрыш после 1-го тайма', b.deficit, `${b.deficit.value} ${plural(b.deficit.value, 'гол', 'гола', 'голов')}`, `1Т ${path(b.deficit)}`, (item) => `1Т ${path(item)}`),
    card('hot', 'Самый результативный камбэк', b.total, `${b.total.value} ${plural(b.total.value, 'гол', 'гола', 'голов')}`, `1Т ${path(b.total)}`, (item) => `1Т ${path(item)}`),
    card('accent', 'Больше всего голов за 2-й тайм в камбэке', b.second, `${b.second.value} ${plural(b.second.value, 'гол', 'гола', 'голов')}`, `1Т ${path(b.second)}`, (item) => `1Т ${path(item)}`),
  ].filter(Boolean);
  return `<section class="records-section comeback-records-section" aria-label="Рекордные камбэки">
    <div class="feature-tables-head"><h2>Рекордные камбэки</h2><span class="feature-tables-note">Отыгрыш после 1-го тайма · ${data.comebacks} из ${data.count} матчей (${share}%) · с отставанием 3+ гола: ${data.big}</span></div>
    <div class="feature-grid records-grid">${cards.join('')}</div>
  </section>`;
}

function featureStats(rows, panel) {
  const cacheKey = panel.key || panel.title;
  const cache = rows && rows._featureStatsCache;
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
  let eligible = 0;
  let passed = 0;
  const eligibleFn = panel.eligible || (() => true);
  for (const r of (rows || [])) {
    if (eligibleFn(r)) eligible += 1;
    if (panel.pass(r)) passed += 1;
  }
  const res = {
    passed,
    total: rows ? rows.length : 0,
    eligible,
    rate: eligible ? passed / eligible : null,
  };
  if (rows) {
    if (!rows._featureStatsCache) rows._featureStatsCache = new Map();
    rows._featureStatsCache.set(cacheKey, res);
  }
  return res;
}

function featureStreakInfo(rows, panel, kind = 'loss') {
  const cacheKey = `${kind}:${panel.key || panel.title}`;
  const cache = rows && rows._featureStreakCache;
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
  const eligible = (rows || []).filter(panel.eligible || (() => true));
  if (!(rows && rows._streakSorted)) {
    eligible.sort((a, b) => {
      const dayA = String(a.day || ''), dayB = String(b.day || '');
      if (dayA !== dayB) return dayA.localeCompare(dayB);
      const timeA = String((a.m && a.m.timeText) || ''), timeB = String((b.m && b.m.timeText) || '');
      if (timeA !== timeB) return timeA.localeCompare(timeB);
      return ((a.m && a.m.id) || 0) - ((b.m && b.m.id) || 0);
    });
  }
  const isEvent = (r) => (kind === 'win' ? !!panel.pass(r) : !panel.pass(r));
  let current = [];
  let max = 0, start = null, end = null, ids = new Set();
  const runs = [];
  const closeRun = () => {
    if (current.length >= 3) {
      runs.push({ length: current.length, start: current[0], end: current[current.length - 1] });
    }
  };
  for (const r of eligible) {
    if (!isEvent(r)) {
      closeRun();
      current = [];
      continue;
    }
    current.push(r);
    if (current.length >= max) {
      max = current.length;
      start = current[0];
      end = r;
      ids = new Set(current.map((x) => x.m.id));
    }
  }
  closeRun();
  const res = { max, start, end, ids, runs3: runs.length, runs };
  if (rows) {
    if (!rows._featureStreakCache) rows._featureStreakCache = new Map();
    rows._featureStreakCache.set(cacheKey, res);
  }
  return res;
}

function featureMaxLossStreak(rows, panel) {
  return featureStreakInfo(rows, panel, 'loss');
}

function featureMaxWinStreak(rows, panel) {
  return featureStreakInfo(rows, panel, 'win');
}

function featureShortDay(row) {
  const day = String((row && row.day) || '');
  const m = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : day;
}

function featureStreakRangeText(info) {
  if (!info || !info.start) return '';
  const startDay = featureShortDay(info.start);
  const endDay = featureShortDay(info.end || info.start);
  if (startDay !== endDay) return `${startDay} — ${endDay}`;
  const t1 = info.start.m && info.start.m.timeText;
  const t2 = info.end && info.end.m && info.end.m.timeText;
  if (t1 && t2 && t1 !== t2) return `${startDay} · ${t1}–${t2}`;
  return startDay;
}

function featureStreakListHtml(info, kind = 'loss') {
  if (!info || !info.runs || !info.runs.length) return '';
  const isWin = kind === 'win';
  const items = info.runs.map((run) => `<div class="feature-streak-item${run.length === info.max ? ' is-max' : ''}"><span class="feature-streak-len">${run.length} подряд</span><span class="feature-streak-date">${escapeHtml(featureStreakRangeText(run))}</span></div>`).join('');
  return `<details class="feature-streak-list${isWin ? ' is-win' : ''}"><summary>Все серии ${isWin ? 'побед' : 'поражений'} от 3 подряд · ${info.runs.length}</summary><div class="feature-streak-items">${items}</div></details>`;
}

function featureStreakSummaryHtml(rows, panels, kind = 'loss') {
  const isWin = kind === 'win';
  const infoFn = isWin ? featureMaxWinStreak : featureMaxLossStreak;
  const items = (panels || []).map((panel) => {
    const info = infoFn(rows, panel);
    if (info.max < 3) return null;
    const stat = featureStats(rows, panel);
    return { panel, info, rate: stat.rate };
  }).filter(Boolean).sort((a, b) => (b.info.max - a.info.max) || String(a.panel.title).localeCompare(String(b.panel.title)));
  if (!items.length) return '';
  return `<section class="feature-loss-summary${isWin ? ' is-win' : ''}" aria-label="Сводка рядов ${isWin ? 'побед' : 'поражений'}">
    <div class="feature-tables-head">
      <h2>Ряды ${isWin ? 'побед' : 'поражений'} от 3 подряд</h2>
      <span class="feature-tables-note">Максимальная серия по каждой особенности · дата — последний такой ряд · ${isWin ? 'зелёным — серия 5+' : 'красным — серия 5+'}</span>
    </div>
    <div class="loss-summary-grid">${items.map(({ panel, info, rate }) => `
      <article class="loss-summary-card${isWin ? ' is-win' : ''}${info.max >= 5 ? ' is-long' : ''}">
        <div class="loss-summary-head"><h3>${escapeHtml(panel.title)}</h3><span class="loss-summary-streak">${info.max} подряд</span></div>
        <div class="loss-summary-meta"><span>Когда: <b>${escapeHtml(featureStreakRangeText(info))}</b></span><span>Серий ≥3: ${info.runs3}</span><span>Проход: ${rate == null ? '—' : `${Math.round(rate * 100)}%`}</span></div>
        ${featureStreakListHtml(info, kind)}
      </article>`).join('')}</div>
  </section>`;
}

function featureLossSummaryHtml(rows, panels) {
  return featureStreakSummaryHtml(rows, panels, 'loss');
}

function featureWinSummaryHtml(rows, panels) {
  return featureStreakSummaryHtml(rows, panels, 'win');
}

function featureChartSvg(points, panel) {
  const W = 224, H = 54, pad = 4;
  const n = points.length || 1;
  const gap = n > 12 ? 1 : 3;
  const barW = Math.max(1, (W - pad * 2 - gap * (n - 1)) / n);
  const bars = points.map((pt, i) => {
    if (!pt.n || pt.rate == null) return '';
    const h = Math.max(2, Math.round(pt.rate * (H - pad * 2)));
    const x = pad + i * (barW + gap);
    const y = H - pad - h;
    const label = `${pt.day.slice(8, 10)}.${pt.day.slice(5, 7)}: ${pt.w} из ${pt.n} (${Math.round(pt.rate * 100)}%)`;
    return `<rect x="${x.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="${Math.min(2, barW / 2).toFixed(1)}" fill="currentColor" opacity="${pt.rate >= 0.7 ? '0.92' : pt.rate >= 0.5 ? '0.66' : '0.38'}"><title>${escapeHtml(label)}</title></rect>`;
  }).join('');
  return `<svg class="feature-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Доля выполненных особенностей по дням: ${escapeAttr(panel.title)}">
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="currentColor" stroke-opacity="0.14" stroke-width="1"/>
    <line x1="${pad}" y1="${Math.round(H / 2)}" x2="${W - pad}" y2="${Math.round(H / 2)}" stroke="currentColor" stroke-opacity="0.09" stroke-width="1" stroke-dasharray="2 3"/>
    ${bars}
  </svg>`;
}

function featureDailyPoints(rows, days, panel) {
  const byDay = new Map();
  const eligibleFn = panel.eligible || (() => true);
  for (const r of rows) {
    if (!r || !r.day) continue;
    let b = byDay.get(r.day);
    if (!b) { b = { n: 0, w: 0 }; byDay.set(r.day, b); }
    if (eligibleFn(r)) b.n += 1;
    if (panel.pass(r)) b.w += 1;
  }
  return days.map((day) => {
    const b = byDay.get(day) || { n: 0, w: 0 };
    return { day, n: b.n, w: b.w, rate: b.n ? b.w / b.n : null };
  });
}

function goalDensityDistribution(values, maxBin, includeOverflow = true) {
  const counts = Array(maxBin + (includeOverflow ? 2 : 1)).fill(0);
  let n = 0, sum = 0;
  for (const value of values) {
    const x = Number(value);
    if (!Number.isFinite(x)) continue;
    const bin = includeOverflow
      ? Math.min(Math.max(0, Math.round(x)), maxBin + 1)
      : Math.min(maxBin, Math.max(0, Math.floor(x)));
    counts[bin] += 1;
    n += 1;
    sum += x;
  }
  return { counts, n, mean: n ? sum / n : 0, maxBin };
}

function densityChartHtml({ title, description, values, maxBin, tone, period, labels: customLabels, axisLabels, sampleUnit = 'матчей', itemUnit = 'матчей', metaRight = 'доля матчей с таким числом голов', meanLabel = 'ср.', includeOverflow = true }) {
  const dist = goalDensityDistribution(values, maxBin, includeOverflow);
  if (!dist.n) return '';
  const labels = customLabels || Array.from({ length: maxBin + 1 }, (_, i) => String(i));
  if (!customLabels) labels.push(`${maxBin + 1}+`);
  const axis = axisLabels || labels;
  const n = dist.counts.length;
  const W = 260, H = 64, padX = 4, padTop = 5, padBottom = 3;
  const gap = n > 10 ? 2 : 3;
  const barW = Math.max(1, (W - padX * 2 - gap * (n - 1)) / n);
  const maxCount = Math.max(...dist.counts, 1);
  const bars = dist.counts.map((count, i) => {
    if (!count) return '';
    const share = count / dist.n;
    const h = Math.max(2, Math.round((count / maxCount) * (H - padTop - padBottom)));
    const x = padX + i * (barW + gap);
    const y = H - padBottom - h;
    const label = `${labels[i]} ${labels[i].endsWith('+') ? 'и больше' : ''}: ${count} ${itemUnit} (${(share * 100).toFixed(1)}%)`;
    return `<rect x="${x.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="${Math.min(2.5, barW / 2).toFixed(1)}" fill="currentColor" opacity="${share >= 0.15 ? '0.92' : share >= 0.08 ? '0.72' : '0.45'}"><title>${escapeHtml(label)}</title></rect>`;
  }).join('');
  const peakCount = Math.max(...dist.counts);
  const peakIndex = dist.counts.indexOf(peakCount);
  const peakShare = Math.round((peakCount / dist.n) * 100);
  const periodLabel = period === 'day' ? 'за день' : period === 'week' ? 'за 7 дней' : period === 'month' ? 'за 30 дней' : 'за всё время';
  return `<article class="feature-card density-card tone-${tone}">
    <div class="feature-card-head"><h3>${escapeHtml(title)}</h3><span>${dist.n} ${sampleUnit} · ${meanLabel} ${dist.mean.toFixed(2)}</span></div>
    <div class="feature-card-desc">${escapeHtml(description)} · ${periodLabel}</div>
    <div class="feature-chart-wrap density-chart-wrap">
      <svg class="feature-chart density-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${escapeAttr(`${title}: ${description}`)}">
        <line x1="${padX}" y1="${H - padBottom}" x2="${W - padX}" y2="${H - padBottom}" stroke="currentColor" stroke-opacity="0.16" stroke-width="1"/>
        ${bars}
      </svg>
      <div class="density-x" style="grid-template-columns:repeat(${n},minmax(0,1fr))">${axis.map((label) => `<span>${escapeHtml(label)}</span>`).join('')}</div>
      <div class="feature-chart-meta"><span>пик: ${escapeHtml(labels[peakIndex])} · ${peakShare}%</span><span>${escapeHtml(metaRight)}</span></div>
    </div>
  </article>`;
}

function goalMinuteValue(goal) {
  const raw = String((goal && goal.minutes) || '').trim();
  const m = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const sec = Number(m[1]) * 60 + Number(m[2]);
  const minute = sec / 60;
  if (!Number.isFinite(minute) || minute < 0 || minute > 24) return null;
  return Math.min(23.999, minute);
}

function goalTimeDensitySectionHtml(rows, period) {
  const goalMinutes = [];
  const matchesWithDetails = new Set();
  for (const r of rows || []) {
    const m = r && r.m;
    if (!m || !Array.isArray(m.goals) || !m.goals.length) continue;
    let added = false;
    for (const g of m.goals) {
      const minute = goalMinuteValue(g);
      if (minute == null) continue;
      goalMinutes.push(minute);
      added = true;
    }
    if (added) matchesWithDetails.add(m.id);
  }
  if (!goalMinutes.length) return '';
  const minuteIndexes = goalMinutes.map((minute) => Math.floor(minute));
  const firstHalf = minuteIndexes.filter((minute) => minute < 12);
  const secondHalf = minuteIndexes.filter((minute) => minute >= 12).map((minute) => minute - 12);
  const fullLabels = Array.from({ length: 24 }, (_, i) => String(i));
  const fullAxis = fullLabels.map((label, i) => (i % 3 === 0 || i === 23 ? label : ''));
  const halfLabels = Array.from({ length: 12 }, (_, i) => String(i));
  const secondLabels = Array.from({ length: 12 }, (_, i) => String(i + 12));
  const halfAxis = halfLabels.map((label, i) => (i % 2 === 0 ? label : ''));
  const secondAxis = secondLabels.map((label, i) => (i % 2 === 0 ? label : ''));
  const cards = [
    densityChartHtml({ title: 'Плотность голов по времени · 0–24 мин', description: 'Сколько голов забито на каждой минуте матча 5×5', values: minuteIndexes, maxBin: 23, tone: 'hot', period, labels: fullLabels, axisLabels: fullAxis, sampleUnit: 'голов', itemUnit: 'голов', metaRight: 'доля голов на минуте', meanLabel: 'ср. минута', includeOverflow: false }),
    densityChartHtml({ title: 'Плотность голов по времени · 1-й тайм', description: 'Голы за первые 12 минут', values: firstHalf, maxBin: 11, tone: 'calm', period, labels: halfLabels, axisLabels: halfAxis, sampleUnit: 'голов', itemUnit: 'голов', metaRight: 'доля голов в 1-м тайме', meanLabel: 'ср. минута', includeOverflow: false }),
    densityChartHtml({ title: 'Плотность голов по времени · 2-й тайм', description: 'Голы с 12-й по 24-ю минуту', values: secondHalf, maxBin: 11, tone: 'accent', period, labels: secondLabels, axisLabels: secondAxis, sampleUnit: 'голов', itemUnit: 'голов', metaRight: 'доля голов во 2-м тайме', meanLabel: 'ср. минута', includeOverflow: false }),
  ].filter(Boolean);
  if (!cards.length) return '';
  return `<section class="density-section density-time-section" aria-label="Графики плотности голов по времени">
    <div class="feature-tables-head">
      <h2>Плотность голов по времени · 24 минуты</h2>
      <span class="feature-tables-note">${matchesWithDetails.size} матчей с деталями · ${goalMinutes.length} голов · два тайма по 12 минут · наведи на столбец для точного значения</span>
    </div>
    <div class="density-grid">${cards.join('')}</div>
  </section>`;
}

function goalDensitySectionHtml(rows, period) {
  if (!rows || !rows.length) return '';
  const values = {
    total: rows.map((r) => r.total),
    h1: rows.map((r) => r.h1).filter((v) => v != null),
    h2: rows.map((r) => r.h2).filter((v) => v != null),
    home: rows.map((r) => r.m && r.m.homeScore).filter((v) => v != null),
    away: rows.map((r) => r.m && r.m.awayScore).filter((v) => v != null),
  };
  const cards = [
    densityChartHtml({ title: 'Плотность голов · матч', description: 'Распределение общего тотала матча', values: values.total, maxBin: 12, tone: 'hot', period }),
    densityChartHtml({ title: 'Плотность голов · 1-й тайм', description: 'Распределение голов за первый тайм', values: values.h1, maxBin: 7, tone: 'calm', period }),
    densityChartHtml({ title: 'Плотность голов · 2-й тайм', description: 'Распределение голов за второй тайм', values: values.h2, maxBin: 7, tone: 'calm', period }),
    densityChartHtml({ title: 'Плотность голов · хозяева', description: 'Сколько голов забивают хозяева', values: values.home, maxBin: 6, tone: 'accent', period }),
    densityChartHtml({ title: 'Плотность голов · гости', description: 'Сколько голов забивают гости', values: values.away, maxBin: 6, tone: 'accent', period }),
  ].filter(Boolean);
  if (!cards.length) return '';
  return `<section class="density-section" aria-label="Графики плотности голов">
    <div class="feature-tables-head">
      <h2>Плотность голов</h2>
      <span class="feature-tables-note">Гистограммы: сколько матчей приходится на каждый тотал · наведи на столбец для точного значения</span>
    </div>
    <div class="density-grid">${cards.join('')}</div>
  </section>`;
}

function setFeatureTablesEmpty(message) {
  if (!els.featureTables) return;
  const html = `<div class="feature-sticky">${featurePeriodNavHtml()}</div><div class="empty-note feature-empty"><p>${escapeHtml(message)}</p></div>`;
  if (els.featureTables._html !== html) {
    els.featureTables.innerHTML = html;
    els.featureTables._html = html;
  }
  els.featureTables.hidden = state.view !== 'features';
}

function renderFinishedFeatureTables(matches, periodOverride) {
  const period = periodOverride || state.featurePeriod || 'day';
  const endDay = state.date || moscowDateInputValue();
  let rows;
  let days;
  if (period === 'day') {
    const finished = matches.filter((m) => m.status === 'finished' && m.homeScore != null && m.awayScore != null);
    rows = finished.map((m) => featureRowFromMatch(m, endDay));
    days = [endDay];
  } else if (period === 'all') {
    const seen = new Set();
    const all = [];
    for (const m of matches) {
      if (m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
      if (!seen.has(m.id)) { seen.add(m.id); all.push(featureRowFromMatch(m, m.day || endDay)); }
    }
    for (const m of (state.historyMatches || [])) {
      if (!m || m.division !== state.activeDivision || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
      if (!m.day || seen.has(m.id)) continue;
      seen.add(m.id);
      all.push(featureRowFromMatch(m, m.day));
    }
    rows = all;
    days = [...new Set(rows.map((r) => r.day).filter(Boolean))].sort();
  } else {
    days = featureDaysWindow(period, endDay);
    const set = new Set(days);
    const seen = new Set();
    const all = [];
    for (const m of matches) {
      if (m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
      const row = featureRowFromMatch(m, endDay);
      if (row.day && set.has(row.day) && !seen.has(m.id)) { seen.add(m.id); all.push(row); }
    }
    for (const m of (state.historyMatches || [])) {
      if (!m || m.division !== state.activeDivision || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
      if (!m.day || !set.has(m.day) || seen.has(m.id)) continue;
      seen.add(m.id);
      all.push(featureRowFromMatch(m, m.day));
    }
    rows = all;
  }
  if (!rows.length) {
    setFeatureTablesEmpty(period === 'day' ? 'Нет матчей за выбранный день в этом дивизионе.' : 'За выбранный период в этом дивизионе нет завершённых матчей.');
    return;
  }
  rows.sort((a, b) => (period === 'day'
    ? (String(a.m.timeText || '').localeCompare(String(b.m.timeText || '')) || a.m.id - b.m.id)
    : (String(b.day).localeCompare(String(a.day)) || String(b.m.timeText || '').localeCompare(String(a.m.timeText || '')) || b.m.id - a.m.id)));
  const featureListKey = `${state.date}|${state.activeDivision}|${period}|${rows.length}|${rows[0] && rows[0].m ? rows[0].m.id : ''}|${rows[rows.length - 1] && rows[rows.length - 1].m ? rows[rows.length - 1].m.id : ''}`;
  if (state.featureListKey !== featureListKey) {
    state.featureListKey = featureListKey;
    state.featureVisibleLimit = FEATURE_BATCH;
    state.featureOpenKey = null;
  }
  const featureRowLimit = period === 'day' ? rows.length : Math.max(FEATURE_BATCH, state.featureVisibleLimit || FEATURE_BATCH);
  const featureCacheKey = `${featureListKey}|${featureRowLimit}|${state.featureOpenKey || ''}|${state.dataVersion}|${state.historyLoaded ? 1 : 0}`;
  if (featureTablesCache.key === featureCacheKey && featureTablesCache.html) {
    if (els.featureTables._html !== featureTablesCache.html) {
      els.featureTables.innerHTML = featureTablesCache.html;
      els.featureTables._html = featureTablesCache.html;
    }
    els.featureTables.hidden = state.view !== 'features';
    return;
  }
  const streakRows = rows.slice().sort((a, b) => {
    const dayA = String(a.day || ''), dayB = String(b.day || '');
    if (dayA !== dayB) return dayA.localeCompare(dayB);
    const timeA = String((a.m && a.m.timeText) || ''), timeB = String((b.m && b.m.timeText) || '');
    if (timeA !== timeB) return timeA.localeCompare(timeB);
    return ((a.m && a.m.id) || 0) - ((b.m && b.m.id) || 0);
  });
  streakRows._streakSorted = true;
  const panels = featurePanelDefs();
  const lossSummaryHtml = featureLossSummaryHtml(streakRows, panels);
  const winSummaryHtml = featureWinSummaryHtml(streakRows, panels);
  const densityHtml = goalDensitySectionHtml(rows, period);
  const timeDensityHtml = goalTimeDensitySectionHtml(rows, period);
  const recordsHtml = goalRecordsHtml();
  const comebackRecordsHtmlValue = comebackRecordsHtml();
  const cards = panels.map((panel) => {
    const stat = featureStats(streakRows, panel);
    if (!stat.passed && !stat.eligible) return '';
    const pct = stat.rate == null ? '—' : `${Math.round(stat.rate * 100)}%`;
    const countText = `${stat.passed} из ${stat.eligible}${stat.eligible !== stat.total ? ` · всего ${stat.total}` : ''}`;
    const lossInfo = featureMaxLossStreak(streakRows, panel);
    const winInfo = featureMaxWinStreak(streakRows, panel);
    const lossRange = featureStreakRangeText(lossInfo);
    const winRange = featureStreakRangeText(winInfo);
    const header = `<div class="feature-card-head"><h3 title="${escapeAttr(panel.desc)}">${panel.title}</h3><span class="feature-rate">${pct} · ${countText}</span></div>`;
    const lossLine = `<div class="feature-loss-line${lossInfo.max >= 3 ? ' is-long' : ''}" title="Максимальная серия подряд, когда особенность не выполнялась за выбранный период; дата — последний такой ряд">Макс. серия поражений подряд: <b>${lossInfo.max}</b>${lossRange ? ` · <span class="feature-streak-when">${escapeHtml(lossRange)}</span>` : ''} · <span class="feature-streak-runs">серий ≥3: <b>${lossInfo.runs3}</b></span></div>`;
    const winLine = `<div class="feature-loss-line is-win${winInfo.max >= 3 ? ' is-long' : ''}" title="Максимальная серия подряд, когда особенность выполнялась за выбранный период; дата — последний такой ряд">Макс. серия побед подряд: <b>${winInfo.max}</b>${winRange ? ` · <span class="feature-streak-when">${escapeHtml(winRange)}</span>` : ''} · <span class="feature-streak-runs">серий ≥3: <b>${winInfo.runs3}</b></span></div>`;
    const streakListHtml = featureStreakListHtml(lossInfo);
    const winListHtml = featureStreakListHtml(winInfo, 'win');
    const streakLines = `${lossLine}${streakListHtml}${winLine}${winListHtml}`;
    if (period === 'day') {
      return `
        <div class="feature-card tone-${panel.tone}">
          ${header}
          ${streakLines}
          <table class="feature-table feature-table-actual">
            <thead><tr><th>Матч</th><th>Факт</th><th>Счёт</th><th>Статус</th></tr></thead>
            <tbody>
              ${rows.map((r) => {
                const ok = panel.pass(r);
                const inStreak = lossInfo.ids.has(r.m.id);
                const inWinStreak = winInfo.ids.has(r.m.id);
                return `<tr data-match-id="${r.m.id}" class="${ok ? 'feature-row-pass' : 'feature-row-fail'}${inStreak ? ' feature-row-streak' : ''}${inWinStreak ? ' feature-row-win-streak' : ''}" title="${ok ? 'Особенность выполнена' : 'Особенность не выполнена'}${inStreak ? ' · входит в максимальную серию поражений' : ''}${inWinStreak ? ' · входит в максимальную серию побед' : ''}">
                  <td class="ft-match"><span class="ft-time">${escapeHtml(r.m.timeText || '—')}</span><span class="ft-teams" title="${escapeAttr(`${r.m.home} — ${r.m.away}`)}">${escapeHtml(r.m.home)} — ${escapeHtml(r.m.away)}</span></td>
                  <td>${escapeHtml(panel.fact(r))}</td>
                  <td class="ft-prob">${r.m.homeScore}:${r.m.awayScore}</td>
                  <td class="ft-status-cell"><span class="feature-status ${ok ? 'ok' : 'fail'}">${ok ? 'Да' : 'Нет'}</span></td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;
    }
    const points = featureDailyPoints(rows, days, panel);
    const visibleRows = rows.slice(0, featureRowLimit);
    const moreRows = rows.length - visibleRows.length;
    return `
      <div class="feature-card tone-${panel.tone} feature-card-period" data-feature-key="${panel.key}">
        ${header}
        ${streakLines}
        <div class="feature-card-desc">${escapeHtml(panel.desc)}</div>
        <div class="feature-chart-wrap">
          ${featureChartSvg(points, panel)}
          <div class="feature-chart-meta"><span>${days[0].slice(8, 10)}.${days[0].slice(5, 7)}</span><span>доля по дням · 100% = все подходящие матчи</span><span>${days[days.length - 1].slice(8, 10)}.${days[days.length - 1].slice(5, 7)}</span></div>
        </div>
        <details class="feature-all"${state.featureOpenKey === panel.key ? ' open' : ''}>
          <summary>Все матчи · ${rows.length}</summary>
          <div class="feature-all-scroll">
            <table class="feature-table feature-table-actual">
              <thead><tr><th>Матч</th><th>Факт</th><th>Счёт</th><th>Статус</th></tr></thead>
              <tbody>
                ${visibleRows.map((r) => {
                  const ok = panel.pass(r);
                  const inStreak = lossInfo.ids.has(r.m.id);
                  const inWinStreak = winInfo.ids.has(r.m.id);
                  return `<tr class="${ok ? 'feature-row-pass' : 'feature-row-fail'}${inStreak ? ' feature-row-streak' : ''}${inWinStreak ? ' feature-row-win-streak' : ''}" title="${ok ? 'Особенность выполнена' : 'Особенность не выполнена'}${inStreak ? ' · входит в максимальную серию поражений' : ''}${inWinStreak ? ' · входит в максимальную серию побед' : ''}">
                    <td class="ft-match"><span class="ft-time">${escapeHtml(`${r.day ? r.day.slice(8, 10) + '.' + r.day.slice(5, 7) : '—'} · ${r.m.timeText || '—'}`)}</span><span class="ft-teams" title="${escapeAttr(`${r.m.home} — ${r.m.away}`)}">${escapeHtml(r.m.home)} — ${escapeHtml(r.m.away)}</span></td>
                    <td>${escapeHtml(panel.fact(r))}</td>
                    <td class="ft-prob">${r.m.homeScore}:${r.m.awayScore}</td>
                    <td class="ft-status-cell"><span class="feature-status ${ok ? 'ok' : 'fail'}">${ok ? 'Да' : 'Нет'}</span></td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
            ${moreRows > 0 ? `<div class="feature-more-row"><span>Показано ${visibleRows.length} из ${rows.length}</span><button type="button" class="btn feature-more-btn" data-feature-more="1">Показать ещё ${Math.min(FEATURE_BATCH, moreRows)}</button></div>` : ''}
          </div>
        </details>
      </div>`;
  }).filter(Boolean);
  if (!cards.length) {
    setFeatureTablesEmpty('Нет завершённых матчей с подходящими особенностями.');
    return;
  }
  const periodText = period === 'day'
    ? 'Фактические результаты за выбранный день · показаны все матчи · красным выделены невыполненные · отыгрыш — пропустила первой и победила'
    : period === 'all'
      ? `Все запечённые и запомненные матчи · ${days[0]} — ${days[days.length - 1]} · все матчи раскрываются в карточке`
      : `Фактические результаты за ${period === 'week' ? 'последние 7 дней' : 'последние 30 дней'} · ${days[0]} — ${days[days.length - 1]} · все матчи раскрываются в карточке`;
  const tablesHtml = `
    <div class="feature-sticky">${featurePeriodNavHtml(period)}</div>
    <div class="feature-tables-head">
      <h2>Подборки по особенностям · ${period === 'day' ? 'завершённые матчи' : period === 'week' ? 'неделя' : period === 'month' ? 'месяц' : 'всё время'}</h2>
      <span class="feature-tables-note">${periodText}</span>
    </div>
    <div class="feature-legend" aria-label="Цвета подборок">
      <span><i class="legend-dot tone-calm"></i>низовой 1-й тайм</span>
      <span><i class="legend-dot tone-first"></i>первый забивший / отыгрыш</span>
      <span><i class="legend-dot tone-hot"></i>верховые рынки</span>
      <span><i class="legend-dot tone-accent"></i>лидерство после 1Т / обе забьют</span>
    </div>
    ${lossSummaryHtml}
    ${winSummaryHtml}
    ${recordsHtml}
    ${comebackRecordsHtmlValue}
    ${densityHtml}
    ${timeDensityHtml}
    <div class="feature-grid">${cards.join('')}</div>`;
  featureTablesCache = { key: featureCacheKey, html: tablesHtml };
  if (els.featureTables._html !== tablesHtml) {
    els.featureTables.innerHTML = tablesHtml;
    els.featureTables._html = tablesHtml;
  }
  els.featureTables.hidden = state.view !== 'features';
}

function renderFeatureTables(matches, analyses, baselines, forms) {
  if (!els.featureTables) return;
  const period = state.featurePeriod || 'day';
  if (period !== 'day') {
    renderFinishedFeatureTables(matches, period);
    return;
  }
  const upcoming = matches.filter((m) => m.status !== 'finished' && analyses.has(m.id));
  if (!upcoming.length) {
    renderFinishedFeatureTables(matches);
    return;
  }
  const finishedRows = matches
    .filter((m) => m.status === 'finished' && m.homeScore != null && m.awayScore != null)
    .map((m) => featureRowFromMatch(m, m.day || state.date));
  const densityHtml = goalDensitySectionHtml(finishedRows, period);
  const timeDensityHtml = goalTimeDensitySectionHtml(finishedRows, period);
  const recordsHtml = goalRecordsHtml();
  const comebackRecordsHtmlValue = comebackRecordsHtml();
  const allFeatureRows = finishedRows;
  const featureDefsByKey = new Map(featurePanelDefs().map((p) => [p.key, p]));
  const firstWin = (r) => firstScorerWinProbability(r.m, forms, baselines);
  const panels = [
    { key: 'h1u35', market: 'total_h1', line: 3.5, pick: 'under', title: '1-й тайм ≤ 3 голов', sub: 'ТМ 3.5 в 1-м тайме', metric: (r) => r.a.pUnder35h1, note: (r) => `≈ ${r.a.model.lambda1.toFixed(1)} гола`, noteFull: (r) => `Ожидается ≈ ${r.a.model.lambda1.toFixed(1)} гола за 1-й тайм`, min: 0.55, tone: 'calm' },
    { key: 'h1u45', market: 'total_h1', line: 4.5, pick: 'under', title: '1-й тайм ≤ 4 голов', sub: 'ТМ 4.5 в 1-м тайме', metric: (r) => r.a.pUnder45h1, note: (r) => `≈ ${r.a.model.lambda1.toFixed(1)} гола`, noteFull: (r) => `Ожидается ≈ ${r.a.model.lambda1.toFixed(1)} гола за 1-й тайм`, min: 0.8, tone: 'calm' },
    { key: 'firstWin', market: 'first_scorer', pick: 'yes', title: 'Победа первого забившего', sub: 'кто открыл счёт — тот побеждает', metric: firstWin, note: (r) => `P победы первого забившего`, noteFull: (r) => `Оценка: команда, открывшая счёт, выигрывает примерно в ${Math.round(firstWin(r) * 100)}% случаев`, min: 0.62, tone: 'first' },
    { key: 'o45', market: 'total_match', line: 4.5, pick: 'over', title: 'ТБ 4.5 в матче', sub: 'базовый овер', metric: (r) => r.a.pOver45, note: (r) => `≈ ${r.a.model.lambdaTotal.toFixed(1)} гола`, noteFull: (r) => `Ожидается ≈ ${r.a.model.lambdaTotal.toFixed(1)} гола за матч`, min: 0.7, tone: 'hot' },
    { key: 'o55', market: 'total_match', line: 5.5, pick: 'over', title: 'ТБ 5.5 в матче', sub: 'высокая результативность', metric: (r) => r.a.pOver55, note: (r) => `≈ ${r.a.model.lambdaTotal.toFixed(1)} гола`, noteFull: (r) => `Ожидается ≈ ${r.a.model.lambdaTotal.toFixed(1)} гола за матч`, min: 0.5, tone: 'hot' },
    { key: 'btts', market: 'btts', pick: 'yes', title: 'Обе забьют', sub: 'BTTS', metric: (r) => r.a.pBtts, note: (r) => `≈ ${r.a.model.lambdaHome.toFixed(1)} : ${r.a.model.lambdaAway.toFixed(1)}`, noteFull: (r) => `Ожидаемые голы команд: ${r.a.model.lambdaHome.toFixed(1)} : ${r.a.model.lambdaAway.toFixed(1)}`, min: 0.8, tone: 'accent' },
    { key: 'h2o25', market: 'total_h2', line: 2.5, pick: 'over', title: '2-й тайм ТБ 2.5', sub: 'голы во втором тайме', metric: (r) => r.a.pOver25h2, note: (r) => `≈ ${r.a.model.lambda2.toFixed(1)} гола`, noteFull: (r) => `Ожидается ≈ ${r.a.model.lambda2.toFixed(1)} гола за 2-й тайм`, min: 0.55, tone: 'hot' },
  ];
  const summaryPanels = panels.map((p) => featureDefsByKey.get(p.key)).filter(Boolean);
  const lossSummaryHtml = featureLossSummaryHtml(allFeatureRows, summaryPanels);
  const winSummaryHtml = featureWinSummaryHtml(allFeatureRows, summaryPanels);
  const rowsFor = (panel) => upcoming.map((m) => ({ m, a: analyses.get(m.id) }))
    .sort((x, y) => panel.metric(y) - panel.metric(x));
  const cards = panels.map((panel) => {
    const rows = rowsFor(panel);
    if (!rows.length) return '';
    const baseProb = baselinePickProb(panel.market, panel.line, panel.pick, baselines);
    const histPanel = featureDefsByKey.get(panel.key);
    const lossInfo = histPanel ? featureMaxLossStreak(allFeatureRows, histPanel) : null;
    const winInfo = histPanel ? featureMaxWinStreak(allFeatureRows, histPanel) : null;
    const lossRange = lossInfo ? featureStreakRangeText(lossInfo) : '';
    const winRange = winInfo ? featureStreakRangeText(winInfo) : '';
    const lossLine = lossInfo != null
      ? `<div class="feature-loss-line${lossInfo.max >= 3 ? ' is-long' : ''}" title="Максимальная серия подряд, когда особенность не выполнялась за выбранный период; дата — последний такой ряд">Макс. серия поражений подряд: <b>${lossInfo.max}</b>${lossRange ? ` · <span class="feature-streak-when">${escapeHtml(lossRange)}</span>` : ''} · <span class="feature-streak-runs">серий ≥3: <b>${lossInfo.runs3}</b></span></div>`
      : '';
    const winLine = winInfo != null
      ? `<div class="feature-loss-line is-win${winInfo.max >= 3 ? ' is-long' : ''}" title="Максимальная серия подряд, когда особенность выполнялась за выбранный период; дата — последний такой ряд">Макс. серия побед подряд: <b>${winInfo.max}</b>${winRange ? ` · <span class="feature-streak-when">${escapeHtml(winRange)}</span>` : ''} · <span class="feature-streak-runs">серий ≥3: <b>${winInfo.runs3}</b></span></div>`
      : '';
    const streakListHtml = lossInfo ? featureStreakListHtml(lossInfo) : '';
    const winListHtml = winInfo ? featureStreakListHtml(winInfo, 'win') : '';
    const streakLines = `${lossLine}${streakListHtml}${winLine}${winListHtml}`;
    return `
      <div class="feature-card tone-${panel.tone}">
        <div class="feature-card-head"><h3>${panel.title}</h3><span>${panel.sub}</span></div>
        ${streakLines}
        <table class="feature-table">
          <thead><tr><th>Матч</th><th title="P — вероятность по модели, в процентах">P, %</th><th title="Кэф* — оценка с маржой BetBoom (1.80 на равновероятные исходы); fair = 1/P">Кэф*</th><th title="Перевес = P модели − средняя частота рынка по дивизиону, п.п.">Перевес</th></tr></thead>
          <tbody>
            ${rows.map((r) => {
              const p = panel.metric(r);
              const ed = edgeStats(p, baseProb);
              const edgeHtml = ed
                ? `<span class="ft-edge ${ed.pp >= 0 ? 'plus' : 'minus'}" title="EV ${ed.ev >= 0 ? '+' : ''}${ed.ev.toFixed(1)}% к среднему кэфу">${ed.pp >= 0 ? '+' : ''}${ed.pp.toFixed(1)}</span>`
                : '—';
              return `<tr data-match-id="${r.m.id}">
                <td class="ft-match"><span class="ft-time">${escapeHtml(r.m.timeText || '—')}</span><span class="ft-teams" title="${escapeAttr(`${r.m.home} — ${r.m.away}`)}">${escapeHtml(r.m.home)} — ${escapeHtml(r.m.away)}</span><span class="ft-exp" title="${escapeAttr(panel.noteFull ? panel.noteFull(r) : panel.note(r))}">${escapeHtml(panel.note(r))}</span></td>
                <td class="ft-prob">${Math.round(p * 100)}%</td>
                <td class="ft-odds" title="fair ${fairOddsFromProb(p).toFixed(2)}">${oddsFromProb(p).toFixed(2)}</td>
                <td class="ft-edge-cell">${edgeHtml}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
  }).filter(Boolean);
  if (!cards.length) {
    setFeatureTablesEmpty('Сегодня нет матчей, подходящих под пороги подборок. Загляните позже.');
    return;
  }
  const tablesHtml = `
    <div class="feature-sticky">${featurePeriodNavHtml(period)}</div>
    <div class="feature-tables-head">
      <h2>Подборки по особенностям</h2>
      <span class="feature-tables-note">P — вероятность модели · Кэф* = 1/P/1.111 (маржа BetBoom: 1.80 на 50/50, fair = 1/P) · Перевес — P модели минус средняя частота рынка по дивизиону, п.п. · «Неделя» и «Месяц» — фактические подборки с графиками</span>
    </div>
    <div class="feature-legend" aria-label="Цвета подборок">
      <span><i class="legend-dot tone-calm"></i>низовой 1-й тайм</span>
      <span><i class="legend-dot tone-first"></i>первый забивший</span>
      <span><i class="legend-dot tone-hot"></i>верховые рынки</span>
      <span><i class="legend-dot tone-accent"></i>обе забьют</span>
    </div>
    ${lossSummaryHtml}
    ${winSummaryHtml}
    ${recordsHtml}
    ${comebackRecordsHtmlValue}
    ${densityHtml}
    ${timeDensityHtml}
    <div class="feature-grid">${cards.join('')}</div>`;
  if (els.featureTables._html !== tablesHtml) {
    els.featureTables.innerHTML = tablesHtml;
    els.featureTables._html = tablesHtml;
  }
  els.featureTables.hidden = state.view !== 'features';
}

function scrollToMatchCard(matchId) {
  const card = els.matches && els.matches.querySelector(`.match[data-match-id="${Number(matchId)}"]`);
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1200);
}

/* ---------- Рекомендация ---------- */

function findNextMatch(matches) {
  const scheduled = matches.filter((m) => m.status === 'scheduled');
  if (!scheduled.length) return null;
  return [...scheduled].sort((a, b) =>
    String(a.timeText || '99:99').localeCompare(String(b.timeText || '99:99'))
    || Number(a.id) - Number(b.id)
  )[0] || null;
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

let totalsSimCache = { key: '', data: null };

function simulateTotalsStrategies(matches) {
  const finished = matches.filter((m) => m.status === 'finished' && m.homeScore != null && m.awayScore != null);
  if (finished.length < 2) return null;
  const stake = 100;
  const MIN_N = 20;
  const idKey = (key) => key;

  const totalDefs = [
    { key: 'match_2.5', title: 'ТБ 2.5 матча', market: 'total_match', line: 2.5, field: 'lambdaTotal', actual: (m, h) => m.homeScore + m.awayScore },
    { key: 'match_3.5', title: 'ТБ 3.5 матча', market: 'total_match', line: 3.5, field: 'lambdaTotal', actual: (m) => m.homeScore + m.awayScore },
    { key: 'match_4.5', title: 'ТБ 4.5 матча', market: 'total_match', line: 4.5, field: 'lambdaTotal', actual: (m) => m.homeScore + m.awayScore },
    { key: 'match_5.5', title: 'ТБ 5.5 матча', market: 'total_match', line: 5.5, field: 'lambdaTotal', actual: (m) => m.homeScore + m.awayScore },
    { key: 'match_6.5', title: 'ТБ 6.5 матча', market: 'total_match', line: 6.5, field: 'lambdaTotal', actual: (m) => m.homeScore + m.awayScore },
    { key: 'h1_1.5', title: '1-й тайм ТБ 1.5', market: 'total_h1', line: 1.5, field: 'lambda1', actual: (m) => matchHalfGoals(m).h1 },
    { key: 'h1_2.5', title: '1-й тайм ТБ 2.5', market: 'total_h1', line: 2.5, field: 'lambda1', actual: (m) => matchHalfGoals(m).h1 },
    { key: 'h1_3.5', title: '1-й тайм ТБ 3.5', market: 'total_h1', line: 3.5, field: 'lambda1', actual: (m) => matchHalfGoals(m).h1 },
    { key: 'h2_1.5', title: '2-й тайм ТБ 1.5', market: 'total_h2', line: 1.5, field: 'lambda2', actual: (m) => matchHalfGoals(m).h2 },
    { key: 'h2_2.5', title: '2-й тайм ТБ 2.5', market: 'total_h2', line: 2.5, field: 'lambda2', actual: (m) => matchHalfGoals(m).h2 },
    { key: 'h2_3.5', title: '2-й тайм ТБ 3.5', market: 'total_h2', line: 3.5, field: 'lambda2', actual: (m) => matchHalfGoals(m).h2 },
    { key: 'btts', title: 'Обе забьют (Да)', market: 'btts', actual: (m) => (m.homeScore > 0 && m.awayScore > 0 ? 1 : 0) },
  ];
  const totals = totalDefs.map((d) => ({ ...d, n: 0, wins: 0, pnl: 0 }));
  const totalMap = new Map(totals.map((r) => [r.key, r]));

  const teamStatsMap = new Map(); // team -> {n, o45, o55, h2o25, h1o25}
  const blankTeam = () => ({ n: 0, o45: 0, o55: 0, h2o25: 0, h1o25: 0 });
  const bumpTeam = (team, total, halves) => {
    if (!team) return;
    const s = teamStatsMap.get(team) || blankTeam();
    s.n += 1;
    if (total > 4.5) s.o45 += 1;
    if (total > 5.5) s.o55 += 1;
    if (halves.h2 != null && halves.h2 > 2.5) s.h2o25 += 1;
    if (halves.h1 != null && halves.h1 > 2.5) s.h1o25 += 1;
    teamStatsMap.set(team, s);
  };
  for (const m of finished) {
    const halves = matchHalfGoals(m);
    const total = m.homeScore + m.awayScore;
    bumpTeam(m.home, total, halves);
    bumpTeam(m.away, total, halves);
  }
  const teamRate = (team, field, hitCurrent) => {
    const s = teamStatsMap.get(team);
    if (!s) return null;
    const n = s.n - 1;
    if (n <= 0) return null;
    return (s[field] - (hitCurrent ? 1 : 0)) / n;
  };

  // Один проход по истории вместо goalsModel(...) на каждый матч:
  // общие профили команд и лиги, затем вычитаем оцениваемый матч.
  const leagueRaw = emptyLeagueRaw();
  const teamRaw = new Map();
  for (const m of finished) {
    adjustLeagueBaseline(leagueRaw, m, 1);
    for (const [team, isHome] of [[m.home, true], [m.away, false]]) {
      if (!team) continue;
      let prof = teamRaw.get(team);
      if (!prof) { prof = emptyTeamProfile(); teamRaw.set(team, prof); }
      adjustTeamProfileMatch(prof, m, isHome, 1);
    }
  }
  const modelForFinished = (m) => {
    const lg = { ...leagueRaw };
    adjustLeagueBaseline(lg, m, -1);
    const h = teamRaw.get(m.home) ? { ...teamRaw.get(m.home) } : emptyTeamProfile();
    const a = teamRaw.get(m.away) ? { ...teamRaw.get(m.away) } : emptyTeamProfile();
    adjustTeamProfileMatch(h, m, true, -1);
    adjustTeamProfileMatch(a, m, false, -1);
    return goalsModelFromStats(h, a, finishLeagueBase(lg));
  };

  const strategyDefs = [
    { key: 'all_o45', title: 'ТБ 4.5 матча — все матчи', target: 'o45', minN: MIN_N },
    { key: 'all_o55', title: 'ТБ 5.5 матча — все матчи', target: 'o55', minN: MIN_N },
    { key: 'all_h2o25', title: '2-й тайм ТБ 2.5 — все матчи', target: 'h2o25', minN: MIN_N },
    { key: 'all_h1o25', title: '1-й тайм ТБ 2.5 — все матчи', target: 'h1o25', minN: MIN_N },
    { key: 'o45_team75', title: 'ТБ 4.5, если обе команды O4.5 ≥ 75%', target: 'o45', minN: MIN_N, cond: (h, a) => h != null && a != null && h >= 0.75 && a >= 0.75 },
    { key: 'o55_team65', title: 'ТБ 5.5, если обе команды O5.5 ≥ 65%', target: 'o55', minN: MIN_N, cond: (h, a) => h != null && a != null && h >= 0.65 && a >= 0.65 },
    { key: 'h2o25_team65', title: '2-й тайм ТБ 2.5, если обе команды 2Т O2.5 ≥ 65%', target: 'h2o25', minN: MIN_N, cond: (h, a) => h != null && a != null && h >= 0.65 && a >= 0.65 },
    { key: 'h1o25_team60', title: '1-й тайм ТБ 2.5, если обе команды 1Т O2.5 ≥ 60%', target: 'h1o25', minN: MIN_N, cond: (h, a) => h != null && a != null && h >= 0.60 && a >= 0.60 },
  ];
  const strategies = new Map(strategyDefs.map((d) => [d.key, { ...d, n: 0, wins: 0, pnl: 0 }]));
  const teamStratMap = new Map();

  const addTotal = (row, p, hit) => {
    if (!row || p == null || !(p > 0)) return;
    row.n += 1;
    if (hit) row.wins += 1;
    row.pnl += hit ? (oddsFromProb(p) - 1) : -1;
  };
  const addStrategy = (map, key, title, p, hit) => {
    if (p == null || !(p > 0)) return;
    let row = map.get(key);
    if (!row) { row = { key, title, n: 0, wins: 0, pnl: 0 }; map.set(key, row); }
    row.n += 1;
    if (hit) row.wins += 1;
    row.pnl += hit ? (oddsFromProb(p) - 1) : -1;
  };

  for (const m of finished) {
    const model = modelForFinished(m);
    const halves = matchHalfGoals(m);
    const total = m.homeScore + m.awayScore;
    const pMap = {};
    for (const def of totalDefs) {
      const lambda = def.field === 'lambdaTotal' ? model.lambdaTotal : def.field === 'lambda1' ? model.lambda1 : def.field === 'lambda2' ? model.lambda2 : null;
      let p;
      if (def.market === 'btts') p = (1 - poissonPmf(0, model.lambdaHome)) * (1 - poissonPmf(0, model.lambdaAway));
      else p = poissonOver(def.line, lambda);
      pMap[def.key] = p;
      const actual = def.actual(m);
      if (actual == null || Number.isNaN(actual)) continue;
      const hit = def.market === 'btts' ? actual > 0 : actual > def.line;
      addTotal(totalMap.get(def.key), p, hit);
    }
    const hitMap = {
      o45: total > 4.5,
      o55: total > 5.5,
      h2o25: halves.h2 != null && halves.h2 > 2.5,
      h1o25: halves.h1 != null && halves.h1 > 2.5,
    };
    const probMap = {
      o45: poissonOver(4.5, model.lambdaTotal),
      o55: poissonOver(5.5, model.lambdaTotal),
      h2o25: poissonOver(2.5, model.lambda2),
      h1o25: poissonOver(2.5, model.lambda1),
    };
    const rateH = (field) => teamRate(m.home, field, hitMap[field]);
    const rateA = (field) => teamRate(m.away, field, hitMap[field]);
    for (const def of strategyDefs) {
      const p = probMap[def.target];
      if (p == null) continue;
      if (def.cond) {
        if (hitMap[def.target] == null) continue;
        if (!def.cond(rateH(def.target), rateA(def.target))) continue;
      }
      addStrategy(strategies, def.key, def.title, p, hitMap[def.target]);
    }
    const teamFields = [
      { field: 'o45', label: 'ТБ 4.5 матча', p: probMap.o45 },
      { field: 'o55', label: 'ТБ 5.5 матча', p: probMap.o55 },
      { field: 'h2o25', label: '2-й тайм ТБ 2.5', p: probMap.h2o25 },
      { field: 'h1o25', label: '1-й тайм ТБ 2.5', p: probMap.h1o25 },
    ];
    for (const t of [m.home, m.away]) {
      for (const tf of teamFields) {
        if (hitMap[tf.field] == null) continue;
        addStrategy(teamStratMap, `${t}|${tf.field}`, `${t} · ${tf.label}`, tf.p, hitMap[tf.field]);
      }
    }
  }

  const fmtRow = (r) => ({
    title: r.title,
    n: r.n,
    wins: r.wins,
    hit: r.n ? (r.wins / r.n) * 100 : 0,
    roi: r.n ? (r.pnl / r.n) * 100 : 0,
  });
  const totalsRows = totals.map(fmtRow);
  const positives = [];
  for (const r of [...strategies.values(), ...teamStratMap.values()]) {
    if (r.n < MIN_N || !(r.pnl > 0)) continue;
    positives.push(fmtRow(r));
  }
  positives.sort((a, b) => b.roi - a.roi);
  const topStrategies = positives.slice(0, 8);
  return { n: finished.length, stake, totals: totalsRows, strategies: topStrategies };
}

/* ---------- Вычисление и рендер отчёта ---------- */

function computeDivisionMatches() {
  const entry = state.divisions.get(state.activeDivision);
  return entry ? entry.matches : [];
}

// Все матчи дивизиона: текущий день + кэшированные даты + компактная история
function collectDivisionMatchesAllDates(key) {
  const curEntry = state.divisions.get(key);
  const today = curEntry ? curEntry.matches : [];
  const seen = new Set(today.map((m) => m.id));
  const past = [];
  for (const [, cached] of state.dateCache) {
    const entry = cached && cached.divisions && cached.divisions.get(key);
    if (!entry) continue;
    for (const m of entry.matches || []) {
      if (!seen.has(m.id)) { seen.add(m.id); past.push(m); }
    }
  }
  for (const hm of (state.historyMatches || [])) {
    if (!hm || hm.division !== key || seen.has(hm.id)) continue;
    seen.add(hm.id);
    past.push(hm);
  }
  return [...today, ...past];
}

function computeCachedDivisionMatches() {
  return collectDivisionMatchesAllDates(state.activeDivision);
}

/* ---------- Экспресс из двух дивизионов ---------- */
function svgExpress() {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 18.5h16" stroke-linecap="round"/><path d="M7 14.5h10" stroke-linecap="round"/><path d="M9.5 10.5h5" stroke-linecap="round"/><path d="M12 6.5v2.2" stroke-linecap="round"/><circle cx="12" cy="5" r="1.2"/></svg>`;
}

function moscowNowMinutes() {
  const p = moscowParts();
  return Number(p.hour) * 60 + Number(p.minute);
}

function collectUpcomingExpressCandidates() {
  const nowMin = moscowNowMinutes();
  const order = new Map(CONFIG.divisions.map((d, i) => [d.key, i]));
  const list = [];
  for (const div of CONFIG.divisions) {
    const entry = state.divisions.get(div.key);
    for (const m of entry ? entry.matches : []) {
      if (!m || m.status !== 'scheduled' || !m.home || !m.away) continue;
      const start = clockToMinutes(m.timeText);
      if (start != null && start < nowMin - 2) continue;
      list.push({ m, divKey: div.key, divName: div.name });
    }
  }
  list.sort((a, b) => {
    const ta = String(a.m.timeText || '99:99'), tb = String(b.m.timeText || '99:99');
    const cmp = ta.localeCompare(tb);
    if (cmp) return cmp;
    return (order.get(a.divKey) - order.get(b.divKey)) || (a.m.id - b.m.id);
  });
  return list;
}

const FEATURE_EXPRESS_MARKETS = [
  { panel: 'o45', market: 'total_match', line: 4.5, pick: 'over', title: 'Тотал матча', label: 'ТБ 4.5' },
  { panel: 'h1u35', market: 'total_h1', line: 3.5, pick: 'under', title: 'Тотал 1-го тайма', label: 'ТМ 3.5' },
  { panel: 'h2o25', market: 'total_h2', line: 2.5, pick: 'over', title: 'Тотал 2-го тайма', label: 'ТБ 2.5' },
  { panel: 'o55', market: 'total_match', line: 5.5, pick: 'over', title: 'Тотал матча', label: 'ТБ 5.5' },
  { panel: 'h1u45', market: 'total_h1', line: 4.5, pick: 'under', title: 'Тотал 1-го тайма', label: 'ТМ 4.5' },
];

function featureRatesForRows(rows) {
  const result = {};
  for (const panel of featurePanelDefs()) {
    const st = featureStats(rows, panel);
    result[panel.key] = { rate: st.rate, n: st.eligible, passed: st.passed, total: st.total };
  }
  return result;
}

function computeFeatureExpressContext() {
  const rowsByDiv = new Map();
  const seen = new Set();
  const addRow = (divKey, row) => {
    if (!divKey || !row || seen.has(row.m.id)) return;
    seen.add(row.m.id);
    if (!rowsByDiv.has(divKey)) rowsByDiv.set(divKey, []);
    rowsByDiv.get(divKey).push(row);
  };
  for (const m of (state.historyMatches || [])) {
    if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
    addRow(m.division, featureRowFromMatch(m, m.day || null));
  }
  for (const m of collectAllMatches()) {
    if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) continue;
    addRow(m.division, featureRowFromMatch(m, state.date));
  }
  const byDiv = new Map();
  for (const [key, rows] of rowsByDiv) byDiv.set(key, featureRatesForRows(rows));
  // Локальный день: выбранная дата, иначе последний день истории с достаточно полной выборкой.
  let localDay = state.date;
  let localRows = (rowsByDiv.get(state.activeDivision) || []).filter((r) => r.day === state.date);
  const allToday = [];
  for (const rows of rowsByDiv.values()) for (const r of rows) if (r.day === state.date) allToday.push(r);
  localRows = allToday;
  if (localRows.length < 20) {
    const counts = new Map();
    for (const rows of rowsByDiv.values()) for (const r of rows) if (r.day) counts.set(r.day, (counts.get(r.day) || 0) + 1);
    let bestDay = null;
    for (const [day, n] of counts) {
      if (n >= 50 && String(day) < String(state.date) && (!bestDay || String(day) > String(bestDay))) bestDay = day;
    }
    if (bestDay) {
      localDay = bestDay;
      localRows = [];
      for (const rows of rowsByDiv.values()) for (const r of rows) if (r.day === bestDay) localRows.push(r);
    }
  }
  return { byDiv, localRates: featureRatesForRows(localRows), localDay, localN: localRows.length };
}

function pickFeatureExpressLeg(divRates, localRates, avoidPanel) {
  let best = null;
  for (const def of FEATURE_EXPRESS_MARKETS) {
    const base = divRates && divRates[def.panel] ? divRates[def.panel].rate : null;
    const local = localRates && localRates[def.panel] ? localRates[def.panel] : null;
    if (base == null) continue;
    let p = base;
    if (local && local.rate != null && local.n >= 20) {
      const w = Math.min(0.35, local.n / (local.n + 80));
      p = base * (1 - w) + local.rate * w;
    }
    const odds = oddsFromProb(p);
    if (p < 0.55 || p > 0.91 || odds < 1.15 || odds > 1.9) continue;
    const edgePp = (p - base) * 100;
    // Локальный сдвиг важнее «слепого» максимума вероятности: если сегодня рынок идёт хуже обычного, ищем другой.
    const score = p + 2.5 * (p - base) - (def.panel === avoidPanel ? 0.08 : 0);
    if (!best || score > best.score) {
      best = {
        panelKey: def.panel,
        mk: { key: def.market, line: def.line, title: def.title },
        pk: { key: def.pick, label: def.label, prob: p, odds, fair: fairOddsFromProb(p) },
        baseProb: base,
        score,
        edgePp,
        feature: true,
      };
    }
  }
  return best;
}

function renderExpress() {
  state.expressSignal = null;
  if (!els.expressBox) return;
  const upcoming = collectUpcomingExpressCandidates();
  const context = computeFeatureExpressContext();
  state.featureExpressMeta = { localDay: context.localDay, localN: context.localN };
  const chosen = [];
  for (const x of upcoming) {
    if (chosen.some((c) => c.divKey === x.divKey)) continue;
    const rates = context.byDiv.get(x.divKey);
    const leg = pickFeatureExpressLeg(rates, context.localRates, chosen[0] ? chosen[0].leg.panelKey : null);
    if (leg) chosen.push({ ...x, leg });
    if (chosen.length === 2) break;
  }
  const showNotice = (message) => {
    const body = `
      <div class="express-empty">${escapeHtml(message)}</div>
      <div class="express-note">Экспресс собирается по особенностям и локальной частоте выбранного дня; сила команд не учитывается. Не ставим ради ставки.</div>`;
    const signalHtm = `<div class="express-head"><h2>${svgExpress()}Экспресс по особенностям · 2 дивизиона</h2><span>Команды тасуются ежедневно</span></div>${body}`;
    if (els.expressBox._html !== signalHtm) { els.expressBox.innerHTML = signalHtm; els.expressBox._html = signalHtm; }
    els.expressBox.hidden = state.view !== 'signals';
  };
  if (!upcoming.length) { showNotice('Предстоящих матчей для экспресса нет. Выберите дату с предстоящими матчами.'); return; }
  if (chosen.length < 2) { showNotice('Недостаточно истории или подходящих рынков для экспресса по особенностям.'); return; }
  const [t1, t2] = chosen;
  const p1 = t1.leg.pk.prob, p2 = t2.leg.pk.prob;
  const o1 = t1.leg.pk.odds, o2 = t2.leg.pk.odds;
  const combP = p1 * p2;
  const combOdds = o1 * o2;
  const fairComb = 1 / combP;
  const baseComb = (t1.leg.baseProb != null ? t1.leg.baseProb : p1) * (t2.leg.baseProb != null ? t2.leg.baseProb : p2);
  state.expressSignal = {
    combP, combOdds, fairComb,
    edgePp: (combP - baseComb) * 100,
    ev: baseComb > 0 ? (combP / baseComb - 1) * 100 : 0,
    legs: chosen.map((x) => ({
      divName: x.divName, matchId: x.m.id, time: x.m.timeText || '—', home: x.m.home, away: x.m.away,
      marketTitle: x.leg.mk.title, pickLabel: x.leg.pk.label, prob: x.leg.pk.prob, odds: x.leg.pk.odds, fair: x.leg.pk.fair,
    })),
  };
  const edgeText = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}`);
  const legHtml = (x, p, o) => `
    <div class="express-leg">
      <div class="express-leg-head"><span class="express-div">${escapeHtml(x.divName)}</span><span>${escapeHtml(x.m.timeText || '—')}</span></div>
      <div class="express-teams">${escapeHtml(x.m.home)} — ${escapeHtml(x.m.away)}</div>
      <div class="express-pick">${escapeHtml(x.leg.mk.title)} · ${escapeHtml(x.leg.pk.label)}</div>
      <div class="express-meta">
        <span>P <b>${Math.round(p * 100)}%</b></span>
        <span>Кэф* <b>${o.toFixed(2)}</b></span>
        <span title="Сдвиг вероятности к частоте дивизиона за счёт локального дня, п.п.">Локально, п.п. <b class="${x.leg.edgePp == null ? '' : (x.leg.edgePp >= 0 ? 'plus' : 'minus')}">${escapeHtml(edgeText(x.leg.edgePp))}</b></span>
      </div>
    </div>`;
  const body = `
    <div class="express-legs">${legHtml(t1, p1, o1)}${legHtml(t2, p2, o2)}</div>
    <div class="express-total">
      <span>Вероятность <b>${(combP * 100).toFixed(1)}%</b></span>
      <span>Кэф* <b>${combOdds.toFixed(2)}</b></span>
      <span>fair <b class="express-fair">${fairComb.toFixed(2)}</b></span>
    </div>
    <div class="express-note">P — оценка по частоте особенностей (дивизион + локальный день ${escapeHtml(context.localDay || '—')}, ${context.localN} матчей), команды тасуются ежедневно и не учитываются. «Локально» — сдвиг к частоте дивизиона за счёт этого дня, п.п. Оценка с маржой BetBoom (1.80 на равновероятные исходы), не реальная линия БК. Ставить только если реальный кэф выше fair ≈ ${fairComb.toFixed(2)}.</div>`;
  const signalsHtml = `<div class="express-head"><h2>${svgExpress()}Экспресс по особенностям · 2 дивизиона</h2><span>Локальный день ${escapeHtml(context.localDay || '—')} · ${escapeHtml(t1.divName)} + ${escapeHtml(t2.divName)}</span></div>${body}`;
  if (els.expressBox._html !== signalsHtml) { els.expressBox.innerHTML = signalsHtml; els.expressBox._html = signalsHtml; }
  els.expressBox.hidden = state.view !== 'signals';
}

const FOOTBALL_EXTRA_KEY = 'antibet_football_extra_v1';
function footballExtraRead() {
  try { const raw = localStorage.getItem(FOOTBALL_EXTRA_KEY); const arr = raw ? JSON.parse(raw) : []; return Array.isArray(arr) ? arr : []; } catch { return []; }
}
function footballExtraWrite(list) {
  try { localStorage.setItem(FOOTBALL_EXTRA_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}
function footballHistoryRow(m) {
  return TeamNames.normalizeMatch({
    id: m.id, division: m.division, home: m.home, away: m.away,
    homeScore: m.homeScore, awayScore: m.awayScore, periodScore: m.periodScore || null,
    status: 'finished', loaded: true,
    goals: Array.isArray(m.goals) ? m.goals : [],
    events: Array.isArray(m.events) ? m.events : [],
    timeText: m.timeText || null, day: m.day || null,
    logos: m.logos || { home: null, away: null }, source: m.source || 'extra',
  });
}
function footballRememberFinished(m) {
  if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null || !m.day || !m.division) return false;
  if (state.historyMatches.some((x) => x.id === m.id)) return false;
  const row = footballHistoryRow({ ...m, source: 'extra' });
  state.historyMatches.push(row);
  const extra = footballExtraRead();
  if (!extra.some((x) => x.id === m.id)) { extra.push(row); footballExtraWrite(extra); }
  if (state.hockeyBakeQueue === undefined) state.hockeyBakeQueue = [];
  state.hockeyBakeQueue.push(row);
  if (!state.footballBakeTimer) {
    state.footballBakeTimer = setTimeout(() => {
      const chunk = state.hockeyBakeQueue.splice(0);
      state.footballBakeTimer = null;
      if (!chunk.length) return;
      fetch('/api/history/remember', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sport: 'football', matches: chunk }) }).catch(() => {});
    }, 500);
  }
  return true;
}
async function syncMissedFootballDays() {
  if (!state.bakedLastDay) return;
  let day = state.date;
  let guard = 0;
  while (day > state.bakedLastDay && guard < 30) {
    let feed = null;
    try {
      const res = await fetch(`/api/divisions?date=${encodeURIComponent(day)}&sport=football`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && ['a','b','c','d','e','f'].some((k) => Array.isArray(data[k]))) feed = data;
      }
    } catch { /* ignore */ }
    if (!feed) {
      const snap = await fetch(`data/snapshot-${day}.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (snap && snap.matches) feed = snap.matches;
    }
    if (!feed) break;
    let changed = false;
    for (const div of CONFIG.divisions) {
      const key = div.key;
      const arr = Array.isArray(feed[key]) ? feed[key] : [];
      for (const raw of arr) {
        const { home, away } = parseTitle(raw.title || '');
        const hs = raw.homeScore ?? raw.home_score;
        const as = raw.awayScore ?? raw.away_score;
        if (hs == null || as == null) continue;
        const row = {
          id: raw.id, division: key, day, home: home, away: away,
          homeScore: Number(hs), awayScore: Number(as), periodScore: raw.periodScore || null,
          status: 'finished', loaded: raw.loaded === true, timeText: raw.timeText || null,
          logos: raw.logos || { home: null, away: null }, goals: Array.isArray(raw.goals) ? raw.goals : [], events: Array.isArray(raw.events) ? raw.events : [],
        };
        if (footballRememberFinished(row)) changed = true;
      }
    }
    if (changed) state.dataVersion += 1;
    day = featureDateShift(day, -1);
    guard += 1;
  }
}
async function loadHistoryData() {
  if (state.historyLoaded) return;
  try {
    const res = await fetch('data/history.json', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.matches) ? data.matches : []);
    const clean = list.filter((m) => m && m.status === 'finished' && m.homeScore != null && m.awayScore != null);
    if (!clean.length) return;
    const base = clean.map((m) => footballHistoryRow({ ...m, source: 'history' }));
    state.bakedLastDay = base.reduce((mx, m) => (!mx || (m.day && m.day > mx) ? m.day : mx), null);
    const extra = footballExtraRead();
    const known = new Set(base.map((m) => m.id));
    const merged = [...base];
    for (const m of extra) if (m && m.id && !known.has(m.id) && m.homeScore != null && m.awayScore != null) { known.add(m.id); merged.push(footballHistoryRow({ ...m, source: 'extra' })); }
    state.historyMatches = merged;
    state.historyLoaded = true;
    state.dataVersion += 1;
    autoPlaceSignalBets();
    renderMatches();
    renderSummary();
    if (state.view === 'report') renderReport();
    await syncMissedFootballDays();
    autoPlaceSignalBets();
    renderMatches();
    if (state.view === 'report') renderReport();
  } catch { /* истории нет — работаем на текущих данных */ }
}

function renderReport() {
  const div = CONFIG.divisions.find((d) => d.key === state.activeDivision);
  if (!div) return;
  const scrollEl = document.scrollingElement || document.documentElement;
  const savedScroll = scrollEl ? scrollEl.scrollTop : 0;
  const active = document.activeElement;
  const activeInfo = active && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)
    ? { id: active.id, start: active.selectionStart, end: active.selectionEnd }
    : null;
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

  const teamsHtml = teams.map((st) => {
    const teamMatch = allMatches.find((m) => m.home === st.team || m.away === st.team);
    const logo = logoUrl(teamMatch ? (teamMatch.home === st.team ? teamMatch.logos.home : teamMatch.logos.away) : null);
    const draws = st.draws ?? 0;
    return `
      <div class="team-card" data-team="${escapeAttr(st.team)}">
        <div class="team-card-head">
          ${teamLogoBadgeHtml(st.team, logo)}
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
      </div>`;
  }).join('');
  if (els.reportTeams._html !== teamsHtml) {
    els.reportTeams.innerHTML = teamsHtml;
    els.reportTeams._html = teamsHtml;
  }
  renderStandings(allMatches);
  renderRecommendation(allMatches, matches);
  renderForecast(matches, allMatches);
  renderExpress();
  renderWallet(matches, allMatches);
  renderSimulation(allMatches);
  renderHistory();
  if (state.view === 'report') {
    if (scrollEl && Math.abs(scrollEl.scrollTop - savedScroll) > 1) scrollEl.scrollTop = savedScroll;
    if (activeInfo && activeInfo.id) {
      const el = document.getElementById(activeInfo.id);
      if (el) {
        el.focus({ preventScroll: true });
        if (activeInfo.start != null && typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(activeInfo.start, activeInfo.end ?? activeInfo.start); } catch { /* ignore */ }
        }
      }
    }
  }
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
  if (els.matchPeriod) {
    els.matchPeriod.addEventListener('change', () => {
      state.matchPeriod = els.matchPeriod.value;
      renderTabs();
      renderSummary();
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

function renderForecast(todayMatches, allMatches) {
  if (!els.forecastBox) return;
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3" stroke-linecap="round"/></svg>`;
  const target = findNextMatch(todayMatches);
  if (!target) {
    els.forecastBox.innerHTML = `<h3>${svg}Прогноз на следующий матч</h3><div class="forecast-body forecast-empty">В расписании текущего дня нет предстоящих матчей — прогнозировать нечего.</div>`;
    return;
  }
  const baseMatches = allMatches || todayMatches;
  const baselines = computeMarketBaselines(baseMatches);
  const analysis = analyzeMatchForBetting(target, baseMatches, baselines);
  const model = analysis.model;
  const liveTag = analysis.live ? '<span class="forecast-live-tag">LIVE · пересчёт</span>' : '';
  const edgeStr = (market, line, pick, prob) => {
    const ed = edgeStats(prob, baselinePickProb(market, line, pick, baselines));
    return ed ? `${ed.pp >= 0 ? '+' : ''}${ed.pp.toFixed(1)} п.п.` : '—';
  };
  const outcomes = [
    { key: 'home', label: target.home, p: model.pHome },
    { key: 'draw', label: 'Ничья', p: model.pDraw },
    { key: 'away', label: target.away, p: model.pAway },
  ];
  const best = outcomes.reduce((a, b) => (b.p > a.p ? b : a));
  const pOver55 = analysis.pOver55;
  const totalPick = pOver55 >= 0.5
    ? `ТБ 5.5 · ${Math.round(pOver55 * 100)}%`
    : `ТМ 5.5 · ${Math.round((1 - pOver55) * 100)}%`;
  const top = model.topScore;
  els.forecastBox.innerHTML = `
    <h3>${svg}Прогноз на следующий матч</h3>
    <div class="forecast-body">
      <div class="forecast-match"><b>${escapeHtml(target.home)} — ${escapeHtml(target.away)}</b><span>${escapeHtml(target.timeText || '—')} ${liveTag}</span></div>
      <div class="forecast-goals">
        <div class="forecast-goal-tile"><b>${model.lambdaTotal.toFixed(1)}</b><span>голов за матч</span></div>
        <div class="forecast-goal-tile"><b>${model.lambda1.toFixed(1)}</b><span>1-й тайм</span></div>
        <div class="forecast-goal-tile"><b>${model.lambda2.toFixed(1)}</b><span>2-й тайм</span></div>
      </div>
      <div class="forecast-outcomes">
        ${outcomes.map((o) => `
          <div class="forecast-outcome${o.key === best.key ? ' best' : ''}">
            <span class="forecast-outcome-label">${o.key === 'home' ? 'П1' : o.key === 'draw' ? 'X' : 'П2'} · ${escapeHtml(o.label)}</span>
            <b>${Math.round(o.p * 100)}%</b>
          </div>`).join('')}
      </div>
      <div class="forecast-lines">
        <span>Прогноз исхода: <b>${best.key === 'home' ? 'победа ' + escapeHtml(target.home) : best.key === 'away' ? 'победа ' + escapeHtml(target.away) : 'ничья'}</b></span>
        <span>Наиболее вероятный счёт: <b>${top.home}:${top.away}</b> (${Math.round(model.topProb * 100)}%)</span>
        <span>Тотал 5.5: <b>${totalPick}</b></span>
        <span>Кэф*: П1 <b>${oddsFromProb(model.pHome).toFixed(2)}</b> · X <b>${oddsFromProb(model.pDraw).toFixed(2)}</b> · П2 <b>${oddsFromProb(model.pAway).toFixed(2)}</b> · ТБ 5.5 <b>${oddsFromProb(analysis.pOver55).toFixed(2)}</b> · ТМ 5.5 <b>${oddsFromProb(1 - analysis.pOver55).toFixed(2)}</b></span>
        <span>Перевес к среднему: ТБ 4.5 <b>${edgeStr('total_match', 4.5, 'over', analysis.pOver45)}</b> · ТБ 5.5 <b>${edgeStr('total_match', 5.5, 'over', analysis.pOver55)}</b> · 1Т ≤4 <b>${edgeStr('total_h1', 4.5, 'under', analysis.pUnder45h1)}</b> · 2Т ТБ 2.5 <b>${edgeStr('total_h2', 2.5, 'over', analysis.pOver25h2)}</b> · BTTS <b>${edgeStr('btts', undefined, 'yes', analysis.pBtts)}</b></span>
      </div>
      <div class="rec-note">Прогноз по модели Пуассона на основе забитых и пропущенных голов команд (всего и по таймам) за загруженные матчи · ${model.games} завершённых матчей в выборке.${analysis.live ? ' Лайв-пересчёт: учтены текущий счёт и оставшееся время.' : ''} Оценка, не гарантия результата.</div>
    </div>
  `;
}

let walletLiveClockTimer = null;

function walletClockText(elapsed) {
  if (elapsed == null) return '—';
  const total = Math.max(0, Math.floor(elapsed * 60));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function liveMatchClockText(m) {
  const elapsed = matchLiveElapsed(m);
  if (elapsed == null) return 'время —';
  return `${matchLiveHalfLabel(m, elapsed) || '—'} · ${walletClockText(elapsed)}`;
}

function updateMatchLiveClocks() {
  const nodes = document.querySelectorAll('.match-live-clock[data-live-match-id]');
  if (!nodes.length) return;
  let byId = null;
  for (const node of nodes) {
    if (!byId) byId = new Map(collectAllMatches().map((m) => [String(m.id), m]));
    const m = byId.get(node.dataset.liveMatchId);
    if (!m || m.status !== 'live') continue;
    const text = liveMatchClockText(m);
    if (node.textContent !== text) node.textContent = text;
  }
}

function walletMatchInfoHtml(m) {
  if (!m) return '';
  const splits = periodSplits(m);
  const periodText = splits.slice(0, 2).map((p, i) => `${i === 0 ? '1Т' : '2Т'} ${p[0]}-${p[1]}`).join(' · ');
  const score = m.homeScore != null && m.awayScore != null ? `${m.homeScore} : ${m.awayScore}` : '— : —';
  const teams = `${escapeHtml(m.home || 'Хозяева')} <span class="wml-score">${score}</span> ${escapeHtml(m.away || 'Гости')}`;
  const periods = periodText ? `<span class="wml-periods">Таймы: ${periodText}</span>` : '';
  if (m.status === 'live') {
    const elapsed = matchLiveElapsed(m);
    const half = matchLiveHalfLabel(m, elapsed) || '—';
    const clock = elapsed != null ? walletClockText(elapsed) : '—';
    return `<span class="wml-status live">LIVE</span><span class="wml-half">${half}</span><span class="wml-clock">${clock}</span><span class="wml-teams">${teams}</span>${periods}`;
  }
  if (m.status === 'finished') {
    return `<span class="wml-status finished">Завершён</span><span class="wml-teams">${teams}</span>${periods}`;
  }
  return `<span class="wml-status scheduled">Предстоит</span><span class="wml-clock">${escapeHtml(m.timeText || '—')}</span><span class="wml-teams">${teams}</span>${periods}`;
}

function renderWallet(matches, allMatches) {
  if (walletLiveClockTimer) { clearInterval(walletLiveClockTimer); walletLiveClockTimer = null; }
  const w = state.wallet;
  const scheduled = matches.filter((m) => m.status === 'scheduled' || m.status === 'live');
  const wins = w.bets.filter((b) => b.status === 'won').length;
  const losses = w.bets.filter((b) => b.status === 'lost').length;
  const pending = w.bets.filter((b) => b.status === 'pending').length;

  const all = allMatches || matches;
  const form = state.walletForm || (state.walletForm = { matchId: null, stake: 100, market: null, line: null, pick: null });
  if (!scheduled.some((m) => m.id === Number(form.matchId))) {
    form.matchId = scheduled.length ? scheduled[0].id : null;
    form.market = null; form.line = null; form.pick = null;
  }
  const selectedMatchId = Number(form.matchId) || null;
  const stakeValue = Number(form.stake) >= 10 ? Number(form.stake) : 100;

  const formatOpt = (m) => `${m.status === 'live' ? 'LIVE · ' : ''}${escapeHtml(m.home)} vs ${escapeHtml(m.away)} · ${escapeHtml(m.timeText || '—')}`;
  const options = scheduled.length
    ? scheduled.map((m) => `<option value="${m.id}"${m.id === selectedMatchId ? ' selected' : ''}>${formatOpt(m)}</option>`).join('')
    : `<option value="">нет предстоящих матчей</option>`;

  const recentBet = state.lastPlacedBet && Date.now() - state.lastPlacedBet.at < 2700 ? state.lastPlacedBet : null;
  const auto = w.auto || { enabled: false, stake: AUTO_STAKE };
  const autoBets = w.bets.filter((b) => b.auto);
  const autoPending = autoBets.filter((b) => b.status === 'pending').length;
  els.walletBox.innerHTML = `
    <h3>${svgWallet()}Виртуальные деньги · линия как у BetBoom (виртуальная)</h3>
    <div class="wallet-balance${recentBet ? ' placed' : ''}">
      <b>${w.balance.toLocaleString('ru-RU')} ₽</b>
      <span>виртуальные · ${wins} выигрыша · ${losses} проигрыш · ${pending} в ожидании${autoBets.length ? ` · авто ${autoBets.length}` : ''}</span>
    </div>
    ${recentBet ? `<div class="wallet-bet-confirm" role="status"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Ставка ${recentBet.stake} ₽ принята · ${escapeHtml(recentBet.label || 'рынок выбран')}</span></div>` : ''}
    <div class="wallet-auto${auto.enabled ? ' enabled' : ''}">
      <div class="wallet-auto-info">
        <b>Автоставки по сигналам</b>
        <span>${auto.enabled ? `включены · ${auto.stake} ₽ на сигнал · EV > 0 · без повторов${autoPending ? ` · ${autoPending} в ожидании` : ''}` : 'выключены — новые сигналы не ставятся автоматически'}</span>
      </div>
      <button class="btn${auto.enabled ? '' : ' primary'}" id="wallet-auto-toggle" type="button" aria-pressed="${auto.enabled ? 'true' : 'false'}">${auto.enabled ? 'Выключить' : 'Включить'}</button>
    </div>
    <div class="wallet-form">
      <select id="wallet-match" aria-label="Матч для ставки">${options}</select>
      <div class="wallet-match-live" id="wallet-match-live"></div>
      <div class="wallet-line-note">Тотал матча · тотал 1-го и 2-го тайма · исходы таймов · обе забьют · индивидуальные тоталы · Кэф* = 1/P/1.111 (маржа BetBoom: 1.80 на 50/50), под ним перевес к среднему (п.п.)<span id="wallet-live-note"></span></div>
      <div class="market-list" id="wallet-odds" aria-label="Линия ставок"></div>
      <div class="wallet-stake-row">
        <input type="number" id="wallet-stake" min="10" step="10" value="${stakeValue}" aria-label="Ставка">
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

  let selected = null;

  const selectedMatch = () => scheduled.find((m) => m.id === Number(matchSel.value));

  const updatePayout = () => {
    const stake = Number(stakeInput.value) || 0;
    const odds = selected ? selected.odds : null;
    payoutEl.textContent = odds && stake ? `выплата ${Math.round(stake * odds).toLocaleString('ru-RU')} ₽` : 'выплата —';
    if (placeBtn) placeBtn.disabled = !selected || !odds || stake < 10 || stake > w.balance;
  };

  const renderOdds = () => {
    const m = selectedMatch();
    selected = null;
    const infoEl = document.getElementById('wallet-match-live');
    const updateMatchInfo = () => {
      const cur = selectedMatch();
      if (infoEl) infoEl.innerHTML = walletMatchInfoHtml(cur);
      if (walletLiveClockTimer) { clearInterval(walletLiveClockTimer); walletLiveClockTimer = null; }
      if (cur && cur.status === 'live') {
        walletLiveClockTimer = setInterval(() => {
          const now = selectedMatch();
          if (!now || now.status !== 'live') {
            clearInterval(walletLiveClockTimer);
            walletLiveClockTimer = null;
            return;
          }
          if (infoEl) infoEl.innerHTML = walletMatchInfoHtml(now);
        }, 1000);
      }
    };
    updateMatchInfo();
    const liveNote = document.getElementById('wallet-live-note');
    if (liveNote) liveNote.textContent = m && m.status === 'live' ? ' · LIVE: кэфы пересчитываются по текущему счёту и времени' : '';
    if (!m) { oddsBox.innerHTML = ''; updatePayout(); return; }
    const baseModel = goalsModel(m.home, m.away, all);
    const baselines = computeMarketBaselines(all);
    let model = baseModel;
    if (m.status === 'live' && m.homeScore != null && m.awayScore != null) {
      const live = liveProjection(m, baseModel);
      if (live) {
        model = {
          ...baseModel,
          lambdaTotal: live.projTotal,
          lambda1: live.projH1,
          lambda2: live.projH2,
          lambdaHome: live.projHome,
          lambdaAway: live.projAway,
          pHome: live.pHome,
          pDraw: live.pDraw,
          pAway: live.pAway,
          topScore: live.topScore,
          topProb: live.topProb,
          live: true,
          liveData: live,
          elapsed: live.elapsed,
        };
      }
    }
    const markets = buildGoalMarkets(model, m.home, m.away, baselines);
    oddsBox.innerHTML = markets.map((mk, mi) => `
      <div class="market-block">
        <div class="market-title">${escapeHtml(mk.title)}</div>
        <div class="market-picks${mk.picks.length === 3 ? ' three' : ''}">
          ${mk.picks.map((p, pi) => {
            const edgeTxt = p.edge ? ` · перевес ${p.edge.pp >= 0 ? '+' : ''}${p.edge.pp.toFixed(1)} п.п. (EV ${p.edge.ev >= 0 ? '+' : ''}${p.edge.ev.toFixed(1)}%)` : '';
            const edgeHtml = p.edge ? `<span class="odds-edge ${p.edge.pp >= 0 ? 'plus' : 'minus'}">${p.edge.pp >= 0 ? '+' : ''}${p.edge.pp.toFixed(1)}</span>` : '';
            return `
            <button type="button" class="odds-chip" data-mi="${mi}" data-pi="${pi}" aria-pressed="false" title="${escapeAttr(`${mk.title} · ${p.label} · P ${Math.round(p.prob * 100)}% · fair ${p.fair.toFixed(2)} · Кэф* ${p.odds.toFixed(2)}${edgeTxt}`)}">
              <span class="odds-label">${escapeHtml(p.label)}</span>
              <span class="odds-values"><span class="odds-value">${p.odds.toFixed(2)}</span>${edgeHtml}</span>
            </button>`;
          }).join('')}
        </div>
      </div>`).join('');
    oddsBox.querySelectorAll('.odds-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        oddsBox.querySelectorAll('.odds-chip').forEach((c) => c.setAttribute('aria-pressed', 'false'));
        chip.setAttribute('aria-pressed', 'true');
        const mk = markets[Number(chip.dataset.mi)];
        const pk = mk.picks[Number(chip.dataset.pi)];
        selected = { market: mk.key, line: mk.line, pick: pk.key, odds: pk.odds, label: `${mk.title} · ${pk.label}` };
        form.market = mk.key; form.line = mk.line ?? null; form.pick = pk.key;
        updatePayout();
      });
    });
    // восстановить выбранный рынок после автообновления
    if (form.market) {
      const mi = markets.findIndex((mk) => mk.key === form.market && (mk.line ?? null) === (form.line ?? null));
      if (mi >= 0) {
        const pi = markets[mi].picks.findIndex((pk) => pk.key === form.pick);
        if (pi >= 0) {
          const chip = oddsBox.querySelector(`.odds-chip[data-mi="${mi}"][data-pi="${pi}"]`);
          if (chip) {
            chip.setAttribute('aria-pressed', 'true');
            const mk = markets[mi], pk = mk.picks[pi];
            selected = { market: mk.key, line: mk.line, pick: pk.key, odds: pk.odds, label: `${mk.title} · ${pk.label}` };
          }
        }
      }
    }
    updatePayout();
  };

  if (matchSel) matchSel.addEventListener('change', () => {
    form.matchId = Number(matchSel.value) || null;
    form.market = null; form.line = null; form.pick = null;
    selected = null;
    renderOdds();
  });
  if (stakeInput) stakeInput.addEventListener('input', () => { form.stake = Number(stakeInput.value) || 0; updatePayout(); });
  renderOdds();

  if (placeBtn) {
    placeBtn.addEventListener('click', () => {
      const matchId = Number(matchSel.value);
      const stake = Number(stakeInput.value);
      if (!matchId || !selected) return;
      const odds = selected.odds;
      if (!stake || stake < 10 || stake > w.balance) return;
      w.balance -= stake;
      const betId = Date.now();
      state.lastPlacedBet = { id: betId, at: Date.now(), stake, label: selected.label };
      w.bets.push({
        id: betId, matchId,
        market: selected.market, line: selected.line, pick: selected.pick,
        outcome: selected.market === '1x2' ? selected.pick : undefined,
        stake, odds, status: 'pending', payout: 0,
      });
      saveWallet();
      renderReport();
      setTimeout(() => {
        if (state.lastPlacedBet && state.lastPlacedBet.id === betId) state.lastPlacedBet = null;
        const confirmEl = document.querySelector('.wallet-bet-confirm');
        if (confirmEl) confirmEl.remove();
        const row = document.querySelector(`.bet-row[data-bet-id="${betId}"]`);
        if (row) row.classList.remove('bet-row-new');
        const bal = document.querySelector('.wallet-balance.placed');
        if (bal) bal.classList.remove('placed');
      }, 2800);
    });
  }
  const autoToggle = document.getElementById('wallet-auto-toggle');
  if (autoToggle) {
    autoToggle.addEventListener('click', () => {
      w.auto = w.auto || { enabled: false, stake: AUTO_STAKE };
      w.auto.enabled = !w.auto.enabled;
      saveWallet();
      if (w.auto.enabled) autoPlaceSignalBets();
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
  const finished = matches.filter((m) => m.status === 'finished' && m.homeScore != null && m.awayScore != null);
  const key = `${state.activeDivision}|${finished.length}|${finished[finished.length - 1]?.id || 0}`;
  if (totalsSimCache.key !== key) {
    totalsSimCache = { key, data: simulateTotalsStrategies(matches) };
  }
  const sim = totalsSimCache.data;
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 19V9l6 6 4-5 6 6" stroke-linecap="round" stroke-linejoin="round"/><path d="M16 9h4v4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (!sim) {
    els.simulationBox.innerHTML = `<h3>${svg}Симуляция ставок</h3><div class="simulation-body">Нет завершённых матчей для симуляции.</div>`;
    return;
  }
  const fmtRow = (r) => `
    <tr>
      <td>${escapeHtml(r.title)}</td>
      <td>${r.n}</td>
      <td>${r.n ? `${r.hit.toFixed(1)}%` : '—'}</td>
      <td class="${r.roi >= 0 ? 'sim-plus' : 'sim-minus'}"><b>${r.roi >= 0 ? '+' : ''}${r.roi.toFixed(1)}%</b></td>
    </tr>`;
  const totalsHtml = sim.totals.length ? `
    <div class="sim-goals">
      <div class="sim-goals-title">Прогон по тоталам — ставка 100 ₽ на ТБ в каждом матче</div>
      <table class="sim-table">
        <thead><tr><th>Рынок</th><th>Ставок</th><th>Проход</th><th>ROI</th></tr></thead>
        <tbody>${sim.totals.map(fmtRow).join('')}</tbody>
      </table>
    </div>` : '';
  const strategiesHtml = sim.strategies.length ? `
    <div class="sim-goals">
      <div class="sim-goals-title">Выигрышные стратегии на истории дивизиона</div>
      <table class="sim-table">
        <thead><tr><th>Стратегия</th><th>Ставок</th><th>Проход</th><th>ROI</th></tr></thead>
        <tbody>${sim.strategies.map(fmtRow).join('')}</tbody>
      </table>
    </div>` : `
    <div class="sim-goals"><div class="sim-goals-title">Выигрышные стратегии на истории дивизиона</div><div class="sim-note">На данных дивизиона нет проверенных положительных стратегий с достаточной выборкой (≥ 20 ставок). Это не значит, что ставить нельзя — значит, исторические данные не дают перевеса.</div></div>`;
  els.simulationBox.innerHTML = `
    <h3>${svg}Симуляция ставок · тоталы</h3>
    <div class="simulation-body">
      <div>Завершённых матчей в прогоне: <b>${sim.n}</b> · ставка 100 ₽ · кэфы оценочные (маржа BetBoom: 1.80 на равновероятные исходы)</div>
      ${totalsHtml}
      ${strategiesHtml}
      <div class="sim-note">Бэктест на завершённых матчах дивизиона; статистика команд берётся без учёта оцениваемого матча. Кэф = 1/P/1.111 — это оценка с маржой BetBoom (1.80 на равновероятные исходы), не реальная линия БК. Прошлый ROI не гарантирует прибыль: проверяйте размер выборки и реальный кэф.</div>
    </div>
  `;
}

function describeBet(b, m) {
  const home = m ? m.home : 'Хозяева';
  const away = m ? m.away : 'Гости';
  const market = b.market || '1x2';
  if (market === '1x2') {
    const out = b.pick || b.outcome;
    return out === 'home' ? home : out === 'away' ? away : 'Ничья';
  }
  const side = b.pick === 'over' ? 'ТБ' : 'ТМ';
  if (market === 'total_match') return `Тотал матча ${side} ${b.line}`;
  if (market === 'total_h1') return `Тотал 1-го тайма ${side} ${b.line}`;
  if (market === 'total_h2') return `Тотал 2-го тайма ${side} ${b.line}`;
  if (market === 'team_home') return `Индивидуальный тотал хозяев ${side} ${b.line}`;
  if (market === 'team_away') return `Индивидуальный тотал гостей ${side} ${b.line}`;
  if (market === 'btts') return `Обе забьют: ${b.pick === 'yes' ? 'да' : 'нет'}`;
  if (market === 'double_chance') return `Двойной шанс: ${b.pick}`;
  if (market === 'h1_1x2' || market === 'h2_1x2') {
    const out = b.pick === 'home' ? `П1 (${home})` : b.pick === 'away' ? `П2 (${away})` : 'Ничья';
    return `${market === 'h1_1x2' ? 'Исход 1-го тайма' : 'Исход 2-го тайма'}: ${out}`;
  }
  return b.pick || b.outcome || '—';
}

function validBetOdds(bet) {
  const odds = Number(bet && bet.odds);
  return Number.isFinite(odds) && odds > 0 ? odds : null;
}

function averageBetOdds(bets) {
  const values = (bets || []).map(validBetOdds).filter((v) => v != null);
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function averageOddsText(value) {
  return value == null ? '—' : value.toFixed(2);
}

function renderHistory() {
  const svg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10" stroke-linecap="round"/></svg>`;
  const history = state.wallet.bets.slice().reverse();
  const wonBets = state.wallet.bets.filter((b) => b.status === 'won');
  const lostBets = state.wallet.bets.filter((b) => b.status === 'lost');
  const totalStake = state.wallet.bets.reduce((a, b) => a + b.stake, 0);
  const totalWon = wonBets.reduce((a, b) => a + b.payout - b.stake, 0);
  const losses = lostBets.reduce((a, b) => a + b.stake, 0);
  const avgWinOdds = averageBetOdds(wonBets);
  const avgLostOdds = averageBetOdds(lostBets);
  const avgAllOdds = averageBetOdds(state.wallet.bets);
  const historyLimit = Math.max(HISTORY_BATCH, state.historyVisibleLimit || HISTORY_BATCH);
  const visibleHistory = history.slice(0, historyLimit);

  const rows = visibleHistory.map((b) => {
    const m = collectAllMatches().find((x) => x.id === b.matchId)
      || computeCachedDivisionMatches().find((x) => x.id === b.matchId)
      || (b.home && b.away ? { home: b.home, away: b.away } : null);
    const mLabel = m ? `${escapeHtml(m.home)} vs ${escapeHtml(m.away)}` : `матч #${b.matchId}`;
    const outcomeLabel = describeBet(b, m);
    const statusText = b.status === 'won' ? 'выигрыш' : b.status === 'lost' ? 'проигрыш' : 'ожидание';
    const statusClass = b.status === 'won' ? 'won' : b.status === 'lost' ? 'lost' : 'pending';
    const payout = b.status === 'won' ? `+${Math.round(b.payout - b.stake)} ₽` : b.status === 'lost' ? `−${b.stake} ₽` : '—';
    const oddsText = averageOddsText(validBetOdds(b));
    const autoBit = b.auto ? '<span class="bet-auto-badge" title="Автоматическая ставка по сигналу">авто</span>' : '';
    const isNew = state.lastPlacedBet && state.lastPlacedBet.id === b.id && Date.now() - state.lastPlacedBet.at < 2700;
    return `
      <div class="bet-row${isNew ? ' bet-row-new' : ''}" data-bet-id="${b.id}">
        <span class="bet-main">${autoBit}${mLabel} · ${escapeHtml(outcomeLabel)}</span>
        <span class="bet-odds" title="Коэффициент ставки">кэф ${escapeHtml(oddsText)}</span>
        <span class="bet-stake">${b.stake} ₽</span>
        <span class="bet-result ${statusClass}">${statusText} ${payout}</span>
      </div>`;
  }).join('');

  const oddsSummary = state.wallet.bets.length ? `
    <div class="history-odds">
      <div class="history-odds-title">Средний кэф</div>
      <div class="history-odds-grid">
        <div class="history-odds-item"><span>Выигрыши</span><b>${averageOddsText(avgWinOdds)}</b></div>
        <div class="history-odds-item"><span>Проигрыши</span><b>${averageOddsText(avgLostOdds)}</b></div>
        <div class="history-odds-item"><span>В целом</span><b>${averageOddsText(avgAllOdds)}</b></div>
      </div>
    </div>` : '';

  els.historyBox.innerHTML = `
    <h3>${svg}История ставок</h3>
    <div class="wallet-history">${rows || '<div style="color:var(--text-dim);font-size:.82rem">Пока нет ставок. Автоставки появятся после первых сигналов.</div>'}</div>
    ${history.length > visibleHistory.length ? `<div class="pagination-bar pagination-compact"><span class="pagination-note">Показано ${visibleHistory.length} из ${history.length}</span><button class="btn" id="history-more-btn" type="button">Показать ещё ${Math.min(HISTORY_BATCH, history.length - visibleHistory.length)}</button></div>` : ''}
    ${oddsSummary}
    ${state.wallet.bets.length ? `<div class="history-total"><span>Итого в ставки: <b>${totalStake} ₽</b></span><span>Прибыль: <b style="color:${totalWon - losses >= 0 ? 'var(--accent)' : 'var(--live)'}">${totalWon - losses >= 0 ? '+' : ''}${totalWon - losses} ₽</b></span></div>` : ''}
  `;
  const historyMore = document.getElementById('history-more-btn');
  if (historyMore) historyMore.addEventListener('click', () => {
    state.historyVisibleLimit = (state.historyVisibleLimit || HISTORY_BATCH) + HISTORY_BATCH;
    renderHistory();
  });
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
  const tabsEl = document.querySelector('.tabs');
  if (tabsEl) tabsEl.style.display = '';
  const filterbar = document.getElementById('filterbar');
  if (filterbar) filterbar.hidden = view !== 'matches';
  if (els.viewSignals) els.viewSignals.hidden = true;
  if (view === 'matches') {
    els.viewMatches.hidden = false;
    if (els.viewFeatures) els.viewFeatures.hidden = true;
    els.viewReport.hidden = true;
    if (els.featureTables) els.featureTables.hidden = true;
    if (els.expressBox) els.expressBox.hidden = true;
  } else if (view === 'features') {
    els.viewMatches.hidden = true;
    els.viewReport.hidden = true;
    if (els.viewFeatures) els.viewFeatures.hidden = false;
    if (els.expressBox) els.expressBox.hidden = true;
    renderMatches();
  } else if (view === 'signals') {
    els.viewMatches.hidden = true;
    if (els.viewFeatures) els.viewFeatures.hidden = true;
    els.viewReport.hidden = true;
    if (els.featureTables) els.featureTables.hidden = true;
    if (els.expressBox) els.expressBox.hidden = true;
    if (els.viewSignals) els.viewSignals.hidden = false;
    renderSignals();
  } else {
    els.viewMatches.hidden = true;
    if (els.viewFeatures) els.viewFeatures.hidden = true;
    els.viewReport.hidden = false;
    if (els.featureTables) els.featureTables.hidden = true;
    if (els.expressBox) els.expressBox.hidden = true;
    renderReport();
  }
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

function matchGoalCount(m) {
  if (m && m.homeScore != null && m.awayScore != null) return Number(m.homeScore) + Number(m.awayScore);
  return m && Array.isArray(m.goals) ? m.goals.length : 0;
}

function renderSummary() {
  const all = collectPeriodAllMatches();
  const finished = all.filter((m) => m.status === 'finished').length;
  const live = all.filter((m) => m.status === 'live').length;
  const goals = all.reduce((acc, m) => acc + ((m.status === 'finished' || m.status === 'live') ? matchGoalCount(m) : 0), 0);
  const loaded = all.filter((m) => m.loaded).length;

  const setText = (el, val) => { const s = String(val); if (el && el.textContent !== s) el.textContent = s; };
  setText(els.sumTotal, all.length);
  setText(els.sumFinished, finished);
  setText(els.sumLive, live);
  setText(els.sumGoals, goals);
  els.statusLine.dataset.loaded = `${loaded}/${all.length}`;
}

/* ---------- Рендер вкладок ---------- */

function renderTabs() {
  const tabsScroll = els.tabs.scrollLeft;
  els.tabs.innerHTML = '';
  for (const div of CONFIG.divisions) {
    const count = collectPeriodMatchesForDivision(div.key).length;
    const btn = document.createElement('button');
    btn.className = 'tab' + (state.activeDivision === div.key ? ' active' : '');
    btn.innerHTML = `<span>${div.name}</span><span class="tab-count">${count}</span>`;
    btn.addEventListener('click', () => {
      state.activeDivision = div.key;
      renderTabs();
      if (state.view === 'report') renderReport();
      else renderMatches();
    });
    els.tabs.appendChild(btn);
  }
  els.tabs.scrollLeft = tabsScroll;
}

function lockPageScroll(fn) {
  const scrollEl = document.scrollingElement || document.documentElement;
  const top = scrollEl ? scrollEl.scrollTop : 0;
  const left = scrollEl ? scrollEl.scrollLeft : 0;
  try {
    return fn();
  } finally {
    if (scrollEl) {
      if (scrollEl.scrollTop !== top) scrollEl.scrollTop = top;
      if (scrollEl.scrollLeft !== left) scrollEl.scrollLeft = left;
    }
  }
}

/* ---------- Фильтры ---------- */

function filteredMatches(matches) {
  let list = matches;
  if (state.filterStatus === 'scheduled') list = list.filter((m) => m.status === 'scheduled' || m.status === 'pending');
  else if (state.filterStatus !== 'all') list = list.filter((m) => m.status === state.filterStatus);
  if (state.filterTeam !== 'all') list = list.filter((m) => m.home === state.filterTeam || m.away === state.filterTeam);
  return list;
}

function collectPeriodMatchesForDivision(key) {
  const current = (state.divisions.get(key) || { matches: [] }).matches;
  if (state.matchPeriod === 'day') return current;
  const currentIds = new Set(current.map((m) => m.id));
  const end = state.date;
  const count = state.matchPeriod === 'week' ? 7 : state.matchPeriod === 'month' ? 30 : null;
  const start = count ? featureDateShift(end, -(count - 1)) : null;
  const seen = new Set();
  const out = [];
  const add = (m, day) => {
    if (!m || seen.has(m.id) || !day) return;
    if (day > end) return;
    if (start && day < start) return;
    seen.add(m.id);
    out.push({ ...m, day });
  };
  for (const m of current) add(m, state.date);
  for (const m of collectDivisionMatchesAllDates(key)) {
    add(m, m.day || (currentIds.has(m.id) ? state.date : null));
  }
  return out;
}

function collectPeriodMatchesForActive() {
  return collectPeriodMatchesForDivision(state.activeDivision);
}

function collectPeriodAllMatches() {
  const all = [];
  for (const div of CONFIG.divisions) all.push(...collectPeriodMatchesForDivision(div.key));
  return all;
}

function sortedMatches(list) {
  const sorted = [...list];
  sorted.sort((a, b) => {
    if (state.matchPeriod !== 'day') {
      const da = a.day || '', db = b.day || '';
      if (da !== db) return state.sortFresh ? db.localeCompare(da) : da.localeCompare(db);
    }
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

function renderMatchesNow() {
  if (state.view === 'signals') { renderSignals(); return; }
  const entry = state.divisions.get(state.activeDivision);
  const dayMatches = entry ? entry.matches : [];
  const matches = collectPeriodMatchesForActive();
  const filtered = sortedMatches(filteredMatches(matches));
  const matchListKey = `${state.date}|${state.activeDivision}|${state.matchPeriod}|${state.filterStatus}|${state.filterTeam}|${state.sortFresh ? 1 : 0}`;
  if (state.matchListKey !== matchListKey) {
    state.matchListKey = matchListKey;
    state.matchVisibleLimit = MATCH_BATCH;
  }
  renderExpress();

  if (!matches.length) {
    els.matches.innerHTML = `
      <div class="empty-note">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>
        </svg>
        <p>Нет матчей за выбранный период в этом дивизионе</p>
      </div>`;
    if (state.view === 'features') {
      const allMatchesForFeatures = computeCachedDivisionMatches();
      const baselinesForFeatures = computeMarketBaselines(allMatchesForFeatures);
      renderFeatureTables(dayMatches, new Map(), baselinesForFeatures, new Map());
    }
    return;
  }

  const allMatches = computeCachedDivisionMatches();
  const nextMatch = findNextMatch(matches);
  const teamNames = new Set();
  for (const m of matches) { if (m.home) teamNames.add(m.home); if (m.away) teamNames.add(m.away); }
  const forms = buildTeamForms(teamNames, allMatches);
  const baselines = computeMarketBaselines(allMatches);
  const analyses = new Map();
  for (const m of matches) {
    if (m.status === 'finished' || m.status === 'pending' || !m.home || !m.away) continue;
    analyses.set(m.id, analyzeMatchForBetting(m, allMatches, baselines));
  }
  if (state.view === 'features') renderFeatureTables(dayMatches, analyses, baselines, forms);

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

  const totalFiltered = filtered.length;
  const matchLimit = Math.max(MATCH_BATCH, state.matchVisibleLimit || MATCH_BATCH);
  const visibleMatches = filtered.slice(0, matchLimit);
  const existing = new Map();
  for (const el of [...els.matches.children]) {
    if (el.classList && el.classList.contains('match') && el.dataset.matchId) existing.set(el.dataset.matchId, el);
    else el.remove();
  }
  const keep = new Set();
  let prevEl = null;
  for (const m of visibleMatches) {
    let card = existing.get(String(m.id));
    if (!card) {
      card = document.createElement('article');
      card.dataset.matchId = m.id;
    }
    const isUpcoming = m.status !== 'finished';
    const analysis = analyses.get(m.id) || null;
    const isNext = m.status === 'scheduled' && nextMatch && m.id === nextMatch.id;
    const isGood = !!(analysis && analysis.tags.length);

    // --- исход: кто победитель, первый голящий ---
    let homeWin = false, awayWin = false, firstGoalWin = false;
    if (m.status === 'finished') {
      if (m.homeScore > m.awayScore) homeWin = true;
      else if (m.awayScore > m.homeScore) awayWin = true;
      const g = firstGoal(m);
      const winnerTeam = homeWin ? m.home : (awayWin ? m.away : null);
      firstGoalWin = !!(g && winnerTeam && g.team === winnerTeam);
    }

    const firstHalfSplits = periodSplits(m);
    const firstHalfGoals = firstHalfSplits.length ? firstHalfSplits[0][0] + firstHalfSplits[0][1] : null;
    const tm35Actual = m.status === 'finished' && firstHalfGoals != null && firstHalfGoals <= 3;
    const tm35Predicted = !!(isUpcoming && analysis && analysis.pUnder35h1 >= H1_TM35_HIGHLIGHT);
    const tm35Hit = tm35Actual || tm35Predicted;
    const cardClass = 'match'
      + (m.status === 'live' ? ' live' : '')
      + (m.loaded ? '' : ' is-loading')
      + (homeWin ? ' home-win' : awayWin ? ' away-win' : '')
      + (firstGoalWin ? ' first-goal-winner' : '')
      + (isGood ? ' good-match' : '')
      + (tm35Hit ? ' tm35-first-half' : '')
      + (isNext ? ' next-match' : '');

    // --- статусный бейдж ---
    const statusBadge = m.status === 'live' ? '<span class="match-status live">Live</span>'
      : m.status === 'finished' ? '<span class="match-status finished">Завершён</span>'
        : m.status === 'pending' ? '<span class="match-status pending">Уточняется</span>'
          : '<span class="match-status scheduled">Предстоит</span>';

    const nextBadge = isNext
      ? `<span class="next-match-badge"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M10 8.5l5 3.5-5 3.5z" stroke-linejoin="round"/></svg>Следующий матч</span>`
      : '';

    // --- бейдж «победитель забил первым голом» ---
    const firstGoalBadge = firstGoalWin
      ? `<span class="first-goal-badge" title="Победитель забил в первом голе"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 3l2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 16.3l-5.3 2.8 1.1-5.9-4.3-4.1 5.9-.8L12 3z" stroke-linejoin="round"/></svg>Первым голом</span>`
      : '';

    const periodLine = m.periodScore
      ? `<span class="match-period">Таймы · ${escapeHtml(m.periodScore)}</span>`
      : '';
    const tm35Badge = tm35Actual
      ? (() => {
          const goalsLabel = `${firstHalfGoals} ${plural(firstHalfGoals, 'гол', 'гола', 'голов')}`;
          return `<span class="tm35-badge" title="Факт: в первом тайме ${goalsLabel} — ТМ 3.5 прошёл">ТМ 3.5 в 1Т · ${goalsLabel}</span>`;
        })()
      : tm35Predicted
        ? `<span class="tm35-badge" title="Модель: вероятность 1Т ТМ 3.5 — ${Math.round(analysis.pUnder35h1 * 100)}% (порог 70%)">ТМ 3.5 в 1Т · ${Math.round(analysis.pUnder35h1 * 100)}%</span>`
        : '';

    const liveClock = m.status === 'live'
      ? `<span class="match-live-clock" data-live-match-id="${escapeAttr(m.id)}" title="Игровое время матча">${escapeHtml(liveMatchClockText(m))}</span>`
      : '';
    const head = `
      <div class="match-head">
        <span class="match-time-label">${escapeHtml((state.matchPeriod !== 'day' && m.day ? `${m.day.slice(8, 10)}.${m.day.slice(5, 7)} · ` : '') + (m.timeText || '—'))}</span>
        ${statusBadge}
        ${liveClock}
        ${tm35Badge}
        ${nextBadge}
        ${firstGoalBadge}
        ${periodLine}
      </div>`;

    // --- команды и счёт: у предстоящих/уточняемых счёт не показываем ---
    const played = m.status === 'finished' || m.status === 'live';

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
      } else if (played && m.homeScore != null && m.awayScore != null && (Number(m.homeScore) + Number(m.awayScore)) > 0) {
        const totalGoals = Number(m.homeScore) + Number(m.awayScore);
        const halfScore = m.periodScore ? ` · по таймам ${escapeHtml(m.periodScore)}` : '';
        goalsBlock = `<div class="goals-empty">Голов: ${totalGoals}${halfScore} · детали голов не загружены</div>`;
      } else {
        goalsBlock = `<div class="goals-empty">Голов пока нет</div>`;
      }
    } else {
      goalsBlock = `<div class="goals-pending"><span class="mini-dot"></span>Детали матча загружаются…</div>`;
    }

    const forecastBlock = isUpcoming && analysis && m.status !== 'pending' ? matchForecastHtml(m, analysis, forms, isNext) : '';
    const pendingGoals = (m.status === 'finished' || m.status === 'live')
      ? goalsBlock
      : (m.loaded ? '' : '<div class="goals-pending"><span class="mini-dot"></span>Детали матча загружаются…</div>');
    const parts = ensureMatchCardStructure(card);
    if (parts._headFp !== head) { parts.head.innerHTML = head; parts._headFp = head; }
    if (parts._forecastFp !== forecastBlock) { parts.forecast.innerHTML = forecastBlock; parts._forecastFp = forecastBlock; }
    if (parts._goalsFp !== pendingGoals) { parts.goals.innerHTML = pendingGoals; parts._goalsFp = pendingGoals; }
    updateMatchBody(parts, m, homeWin, awayWin, played);
    if (card.className !== cardClass) card.className = cardClass;
    if (prevEl) {
      if (prevEl.nextElementSibling !== card) els.matches.insertBefore(card, prevEl.nextElementSibling);
    } else if (els.matches.firstElementChild !== card) {
      els.matches.insertBefore(card, els.matches.firstElementChild);
    }
    prevEl = card;
    keep.add(card);
  }
  for (const el of [...els.matches.children]) {
    if (el.classList && el.classList.contains('match') && !keep.has(el)) el.remove();
  }
  if (matchesSentinelObserver) { matchesSentinelObserver.disconnect(); matchesSentinelObserver = null; }
  if (visibleMatches.length < totalFiltered) {
    const pagination = document.createElement('div');
    pagination.className = 'pagination-bar';
    pagination.id = 'matches-pagination';
    const remaining = totalFiltered - visibleMatches.length;
    pagination.innerHTML = `<span class="pagination-note">Показано ${visibleMatches.length} из ${totalFiltered}</span><button type="button" class="btn" id="matches-more-btn">Показать ещё ${Math.min(MATCH_BATCH, remaining)}</button><span id="matches-more-sentinel" class="pagination-sentinel" aria-hidden="true"></span>`;
    els.matches.appendChild(pagination);
    const moreBtn = pagination.querySelector('#matches-more-btn');
    if (moreBtn) moreBtn.addEventListener('click', () => {
      state.matchVisibleLimit = (state.matchVisibleLimit || MATCH_BATCH) + MATCH_BATCH;
      renderMatches();
    });
    const sentinel = pagination.querySelector('#matches-more-sentinel');
    if (sentinel && typeof IntersectionObserver !== 'undefined') {
      matchesSentinelObserver = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (matchesSentinelObserver) { matchesSentinelObserver.disconnect(); matchesSentinelObserver = null; }
        state.matchVisibleLimit = (state.matchVisibleLimit || MATCH_BATCH) + MATCH_BATCH;
        if (state.view === 'matches') renderMatches();
      }, { rootMargin: '320px 0px' });
      matchesSentinelObserver.observe(sentinel);
    }
  }
}

function renderMatches() {
  lockPageScroll(renderMatchesNow);
}

let lastMatchLazyCheckAt = 0;
function checkMatchLazyLoad() {
  if (state.view !== 'matches') return;
  const sentinel = document.getElementById('matches-more-sentinel');
  if (!sentinel) return;
  const rect = sentinel.getBoundingClientRect();
  const viewport = window.innerHeight || document.documentElement.clientHeight || 0;
  if (rect.top <= viewport + 320) {
    state.matchVisibleLimit = (state.matchVisibleLimit || MATCH_BATCH) + MATCH_BATCH;
    renderMatches();
  }
}
function onLazyMatchScroll() {
  const now = performance.now();
  if (now - lastMatchLazyCheckAt < 100) return;
  lastMatchLazyCheckAt = now;
  checkMatchLazyLoad();
}

function renderSignals() {
  if (!els.signalsList) return;
  renderExpress();
  const hasExpress = !!state.expressSignal;
  const div = CONFIG.divisions.find((d) => d.key === state.activeDivision);
  const signals = collectSignalsForDivision(state.activeDivision);
  signals.sort((x, y) => (y.t.edge.ev - x.t.edge.ev) || (y.t.edge.pp - x.t.edge.pp));
  const summary = els.signalsSummary;
  const totalSignals = signals.length + (hasExpress ? 1 : 0);
  if (summary) summary.textContent = totalSignals
    ? `${hasExpress ? 'Экспресс · ' : ''}${signals.filter((s) => s.live).length ? 'LIVE · ' : ''}${signals.length} сигналов · активный дивизион ${div ? div.name : '—'} · перевес к исторической частоте, не реальная линия BetBoom`
    : `Модельных сигналов с положительным перевесом пока нет · ${div ? div.name : '—'}`;
  if (!signals.length) {
    els.signalsList.innerHTML = `<div class="empty-note"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 18V9m5 9V5m5 13v-7m5 7V8" stroke-linecap="round"/></svg><p>Нет активных сигналов. Проверьте ближайшие матчи или обновите данные.</p></div>`;
    return;
  }
  const signalsLimit = Math.max(SIGNALS_BATCH, state.signalsVisibleLimit || SIGNALS_BATCH);
  const visibleSignals = signals.slice(0, signalsLimit);
  const signalsMore = signals.length > visibleSignals.length
    ? `<div class="pagination-bar"><span class="pagination-note">Показано ${visibleSignals.length} из ${signals.length}</span><button class="btn" id="signals-more-btn" type="button">Показать ещё ${Math.min(SIGNALS_BATCH, signals.length - visibleSignals.length)}</button></div>`
    : '';
  els.signalsList.innerHTML = visibleSignals.map(({ m, t, live }) => `
    <article class="feature-card signal-card tone-${t.tone}" data-match-id="${escapeAttr(m.id)}">
      <div class="signal-head">
        <span class="match-time-label">${escapeHtml(m.timeText || '—')}</span>
        ${live ? `<span class="match-live-clock" data-live-match-id="${escapeAttr(m.id)}" title="Игровое время матча">${escapeHtml(liveMatchClockText(m))}</span><span class="match-status live">LIVE</span>` : '<span class="match-status scheduled">Предстоит</span>'}
        <span class="signal-label">${escapeHtml(t.label)}</span>
      </div>
      <div class="signal-teams">${escapeHtml(m.home)} — ${escapeHtml(m.away)}</div>
      <div class="signal-metrics">
        <span>P <b>${Math.round(t.prob * 100)}%</b></span>
        <span>Fair <b>${t.fair.toFixed(2)}</b></span>
        <span>Кэф* <b>${t.odds.toFixed(2)}</b></span>
        <span>Перевес <b class="${t.edge.pp >= 0 ? 'plus' : 'minus'}">${t.edge.pp >= 0 ? '+' : ''}${t.edge.pp.toFixed(1)} п.п.</b></span>
        <span>EV <b class="${t.edge.ev >= 0 ? 'plus' : 'minus'}">${t.edge.ev >= 0 ? '+' : ''}${t.edge.ev.toFixed(1)}%</b></span>
      </div>
    </article>`).join('') + signalsMore;
  const signalsMoreBtn = document.getElementById('signals-more-btn');
  if (signalsMoreBtn) signalsMoreBtn.addEventListener('click', () => {
    state.signalsVisibleLimit = (state.signalsVisibleLimit || SIGNALS_BATCH) + SIGNALS_BATCH;
    renderSignals();
  });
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

function logoUrl(value) {
  if (!value) return '';
  const s = String(value).trim();
  const match = s.match(/src\s*=\s*["']([^"']+)["']/i);
  return match ? match[1] : s;
}

function teamInitials(name) {
  const words = String(name || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[.,]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !/^(люб|am)$/i.test(w) && !/^\d+$/.test(w));
  if (!words.length) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

function teamHue(name) {
  let hue = 0;
  for (const ch of String(name || '')) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return hue;
}

function teamLogoFallbackHtml(name, extraClass = '', hidden = false) {
  return `<span class="team-logo-fallback${extraClass ? ' ' + extraClass : ''}" aria-hidden="true"${hidden ? ' hidden' : ''} style="--logo-hue:${teamHue(name)}">${escapeHtml(teamInitials(name))}</span>`;
}

function teamLogoBadgeHtml(name, value) {
  const url = logoUrl(value);
  const fallback = teamLogoFallbackHtml(name, 'team-card-logo-fallback');
  if (!url) return fallback;
  return `<img class="team-logo" src="${escapeAttr(url)}" alt="" loading="lazy" onload="this.classList.add('logo-loaded');if(this.nextElementSibling)this.nextElementSibling.hidden=true" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.hidden=false">${fallback}`;
}

function teamLogo(m, side) {
  const url = logoUrl(m && m.logos ? m.logos[side] : null);
  if (url) {
    return `<img src="${escapeAttr(url)}" alt="" loading="lazy" onload="this.classList.add('logo-loaded')" onerror="this.style.display='none'">`;
  }
  return '';
}

function ensureMatchCardStructure(card) {
  if (card._parts) return card._parts;
  card.innerHTML = `
    <div class="match-part match-head-slot"></div>
    <div class="match-body">
      <button type="button" class="team home"><span class="team-name"></span></button>
      <div class="score">
        <span class="num home-num" hidden></span>
        <span class="sep" hidden>:</span>
        <span class="num away-num" hidden></span>
        <span class="pending">— : —</span>
      </div>
      <button type="button" class="team away"><span class="team-name"></span></button>
    </div>
    <div class="match-part match-forecast-slot"></div>
    <div class="match-part match-goals-slot"></div>`;
  const parts = {
    head: card.querySelector('.match-head-slot'),
    body: card.querySelector('.match-body'),
    forecast: card.querySelector('.match-forecast-slot'),
    goals: card.querySelector('.match-goals-slot'),
    homeBtn: card.querySelector('.team.home'),
    awayBtn: card.querySelector('.team.away'),
    score: card.querySelector('.score'),
    homeNum: card.querySelector('.home-num'),
    awayNum: card.querySelector('.away-num'),
    sep: card.querySelector('.sep'),
    pending: card.querySelector('.pending'),
  };
  card._parts = parts;
  return parts;
}

function setTeamButton(btn, side, m, name, isWinner) {
  if (!btn) return;
  const nextClass = `team ${side}${isWinner ? ' winner' : ''}`;
  if (btn.className !== nextClass) btn.className = nextClass;
  const team = name || '';
  if (btn.dataset.team !== team) btn.dataset.team = team;
  const nextTitle = `Показать матчи команды ${team}`;
  if (btn.title !== nextTitle) btn.title = nextTitle;
  const nameEl = btn.querySelector('.team-name');
  if (nameEl) {
    const text = team || '—';
    if (nameEl.textContent !== text) nameEl.textContent = text;
  }
  const url = logoUrl(m && m.logos ? m.logos[side] : null);
  let fallback = btn.querySelector('.team-logo-fallback');
  if (!fallback) {
    fallback = document.createElement('span');
    fallback.className = 'team-logo-fallback';
    fallback.setAttribute('aria-hidden', 'true');
    btn.insertBefore(fallback, nameEl || btn.firstChild);
  }
  fallback.textContent = teamInitials(team);
  fallback.style.setProperty('--logo-hue', String(teamHue(team)));
  let img = btn.querySelector('img');
  if (url) {
    if (!img) {
      img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('load', () => {
        img.classList.add('logo-loaded');
        const fb = btn.querySelector('.team-logo-fallback');
        if (fb) fb.hidden = true;
      });
      img.addEventListener('error', () => {
        img.style.display = 'none';
        img.classList.remove('logo-loaded');
        const fb = btn.querySelector('.team-logo-fallback');
        if (fb) fb.hidden = false;
      });
      btn.insertBefore(img, fallback);
    }
    fallback.hidden = false;
    if (img.getAttribute('src') !== url) {
      img.classList.remove('logo-loaded');
      img.style.display = '';
      img.setAttribute('src', url);
    } else if (img.complete && img.naturalWidth > 0) {
      img.classList.add('logo-loaded');
      fallback.hidden = true;
    }
  } else {
    if (img) img.remove();
    fallback.hidden = false;
  }
}

function updateMatchBody(parts, m, homeWin, awayWin, played) {
  setTeamButton(parts.homeBtn, 'home', m, m.home, homeWin);
  setTeamButton(parts.awayBtn, 'away', m, m.away, awayWin);
  const hasScore = played && m.homeScore !== null && m.awayScore !== null;
  const nextHome = hasScore ? String(m.homeScore) : null;
  const nextAway = hasScore ? String(m.awayScore) : null;
  const prev = parts._scoreVals || null;
  if (hasScore) {
    if (parts.homeNum.textContent !== nextHome) parts.homeNum.textContent = nextHome;
    if (parts.awayNum.textContent !== nextAway) parts.awayNum.textContent = nextAway;
    parts.homeNum.hidden = false;
    parts.awayNum.hidden = false;
    parts.sep.hidden = false;
    parts.pending.hidden = true;
    parts.homeNum.classList.toggle('winner', !!homeWin);
    parts.awayNum.classList.toggle('winner', !!awayWin);
    const homeChanged = !!prev && prev.home !== nextHome && nextHome !== null;
    const awayChanged = !!prev && prev.away !== nextAway && nextAway !== null;
    if (homeChanged) {
      parts.homeNum.classList.remove('score-changed', 'score-changed-home');
      void parts.homeNum.offsetWidth;
      parts.homeNum.classList.add('score-changed', 'score-changed-home');
    }
    if (awayChanged) {
      parts.awayNum.classList.remove('score-changed', 'score-changed-away');
      void parts.awayNum.offsetWidth;
      parts.awayNum.classList.add('score-changed', 'score-changed-away');
    }
  } else {
    parts.homeNum.hidden = true;
    parts.awayNum.hidden = true;
    parts.sep.hidden = true;
    parts.pending.hidden = false;
    parts.homeNum.classList.remove('winner', 'score-changed', 'score-changed-home');
    parts.awayNum.classList.remove('winner', 'score-changed', 'score-changed-away');
  }
  parts._scoreVals = { home: nextHome, away: nextAway };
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
  const detailsStale = m.detailsStale === true;
  if (!force && !detailsStale && m.loaded && m.status !== 'live') return;
  if (inFlight.has(m.id)) {
    while (inFlight.has(m.id)) await new Promise((r) => setTimeout(r, 100));
    return;
  }
  inFlight.add(m.id);
  try {
    const data = await fetchMatchInfo(m.id, { force: force || detailsStale });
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
    autoPlaceSignalBets();
    renderMatches();
    renderSummary();
    if (state.view === 'report') renderReport();
    renderUpdateLine();
  }, 60);
}

/* ---------- Загрузка списка матчей ---------- */

function listScoreDoesNotOverrideDetails(p, rawHasScore, rawHomeScore, rawAwayScore) {
  if (!p || p.loaded !== true || p.homeScore == null || p.awayScore == null) return false;
  if (!rawHasScore) return true;
  const pTotal = Number(p.homeScore) + Number(p.awayScore);
  const rawTotal = rawHomeScore + rawAwayScore;
  // Если список знает о счёте больше, значит детали закэшированы до последнего гола.
  if (rawTotal !== pTotal) return rawTotal < pTotal;
  // При равном total финальные детали остаются приоритетными.
  return p.status === 'finished';
}

function detailsNeedRefresh(p, rawHasScore, rawHomeScore, rawAwayScore) {
  if (!p || p.loaded !== true || p.status !== 'finished' || !rawHasScore) return false;
  if (p.homeScore == null || p.awayScore == null) return false;
  return (rawHomeScore + rawAwayScore) > (Number(p.homeScore) + Number(p.awayScore));
}

async function loadList(silent = false) {
  state.listLoaded = true;
  state.loading = true;
  if (!silent) {
    renderStatus('Загружаю перечень матчей…', 'loading');
    els.refreshBtn.classList.add('spinning');
  }
  let listOk = false;

  try {
    const data = await fetchDivisions(state.date);
    listOk = true;
    state.snapshot = data && data._meta && data._meta.snapshot ? data._meta : null;
    const incomingCount = CONFIG.divisions.reduce((sum, div) => sum + (Array.isArray(data[div.key]) ? data[div.key].length : 0), 0);
    const existingCount = [...state.divisions.values()].reduce((sum, entry) => sum + ((entry.matches || []).length), 0);
    const keepExisting = existingCount > 0 && incomingCount === 0;
    if (!keepExisting) for (const div of CONFIG.divisions) {
      const list = Array.isArray(data[div.key]) ? data[div.key] : [];
      const prev = state.divisions.get(div.key);
      const prevById = new Map(prev ? prev.matches.map((m) => [m.id, m]) : []);
      const matches = list.map((raw) => {
        const p = prevById.get(raw.id);
        const title = raw.title || '';
        const { home, away } = parseTitle(title);

        // Полный снимок (Pages / офлайн): в raw уже есть статус, голы и таймы —
        // он свежее localStorage-кэша, поэтому берём его напрямую.
        if (raw.loaded === true && raw.status) {
          const notStarted = raw.status === 'scheduled';
          return {
            id: raw.id,
            title,
            division: div.key,
            home: raw.home || (p ? p.home : home),
            away: raw.away || (p ? p.away : away),
            homeScore: notStarted ? null : (raw.homeScore ?? null),
            awayScore: notStarted ? null : (raw.awayScore ?? null),
            seasonId: raw.seasonId || null,
            loaded: true,
            events: notStarted ? [] : (Array.isArray(raw.events) ? raw.events : []),
            goals: notStarted ? [] : (Array.isArray(raw.goals) ? raw.goals : []),
            status: raw.status,
            periodScore: notStarted ? null : (raw.periodScore ?? null),
            timeText: raw.timeText ?? (p ? p.timeText : null),
            logos: raw.logos || { home: null, away: null },
          };
        }

        // Короткий список сервера: статуса в нём нет, но счёт уже может быть.
        const rawHasScore = typeof raw.homeScore === 'number' && typeof raw.awayScore === 'number';
        const rawHomeScore = typeof raw.homeScore === 'number' ? raw.homeScore : null;
        const rawAwayScore = typeof raw.awayScore === 'number' ? raw.awayScore : null;

        if (!p) {
          const baseScore = rawHasScore ? rawHomeScore : null;
          const baseScoreAway = rawHasScore ? rawAwayScore : null;
          return {
            id: raw.id,
            title,
            division: div.key,
            home: raw.home || home,
            away: raw.away || away,
            homeScore: baseScore,
            awayScore: baseScoreAway,
            seasonId: raw.seasonId || null,
            loaded: false,
            events: [],
            goals: [],
            status: raw.status || (rawHasScore ? 'finished' : 'scheduled'),
            periodScore: null,
            timeText: raw.timeText ?? null,
            logos: raw.logos || { home: null, away: null },
          };
        }

        // Если в кэше матч ещё «Предстоит», а свежий список уже отдаёт счёт —
        // статус устарел. Сбрасываем детали и отдаём матч фоновому обновлению,
        // чтобы он получил настоящий статус (live/finished), голы и таймы.
        if (p.status === 'scheduled' && rawHasScore) {
          return {
            ...p,
            title,
            homeScore: null,
            awayScore: null,
            loaded: false,
            events: [],
            goals: [],
            periodScore: null,
            status: 'pending',
          };
        }

        const keepDetailsScore = listScoreDoesNotOverrideDetails(p, rawHasScore, rawHomeScore, rawAwayScore);
        const detailsStale = detailsNeedRefresh(p, rawHasScore, rawHomeScore, rawAwayScore);
        return {
          ...p,
          title,
          homeScore: keepDetailsScore ? p.homeScore : (rawHasScore ? rawHomeScore : (p.homeScore ?? null)),
          awayScore: keepDetailsScore ? p.awayScore : (rawHasScore ? rawAwayScore : (p.awayScore ?? null)),
          seasonId: raw.seasonId || p.seasonId || null,
          ...(detailsStale ? { detailsStale: true } : {}),
        };
      });
      const matchesWithDay = matches.map((m) => {
        const normalized = TeamNames.normalizeMatch(m);
        return { ...normalized, day: m.day || state.date };
      });
      state.divisions.set(div.key, { division: div, matches: matchesWithDay });
    }
    if (!keepExisting) state.dataVersion += 1;
    if (keepExisting) listOk = true;
  } catch (err) {
    // список не дошёл — показываем старую информацию, не чистим данные
    if (!silent) {
      state.snapshot = null;
      renderStatus(`Не удалось обновить перечень: ${err.message}`, 'error');
    }
  }

  if (!silent) {
    refreshTeamOptions();
    renderTabs();
    renderMatches();
    renderSummary();
    if (state.view === 'report') renderReport();
  }
  els.refreshBtn.classList.remove('spinning');
  state.loading = false;
  state.lastUpdate = new Date();
  if (listOk) {
    state.lastSuccessAt = Date.now();
    if (silent) triggerAutoRefreshAnim();
    scheduleSaveCache();
  }
  renderUpdateLine();
}

/* ---------- Фоновая загрузка деталей ----------
   По одному матчу за раз, по одному за раз с задержкой —
   ровно так, как человек смотрит матч за матчем. */

async function loadDetailsInBackground(silent = false) {
  const gen = ++state.loadGeneration;
  const pagesMode = !!(state.snapshot && state.snapshot.pages);
  // в Pages-режиме снимок заморожен — фоновое обновление бессмысленно и честно
  if (pagesMode) {
    const total = collectAllMatches().length;
    renderStatus(`Снимок за ${state.snapshot.date} (${state.snapshot.at || '—'}) · обновление раз в 30 минут · детали ${total}/${total}`, '');
    return;
  }
  const all = collectAllMatches().filter((m) => !m.loaded || m.status === 'live' || m.detailsStale === true);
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
  state.detailsBusy = true;
  let done = 0;
  let next = 0;
  const CONCURRENCY = 4;
  async function worker() {
    while (next < order.length) {
      if (state.loadGeneration !== gen) return;
      const m = order[next];
      next += 1;
      await ensureMatchLoaded(m, { force: m.status === 'live' || m.detailsStale === true });
      if (state.loadGeneration !== gen) return;
      done += 1;
      if (!silent) renderStatus(`Загружаю свежие данные… ${done}/${total}`, 'loading');
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
    if (state.loadGeneration === gen) scheduleSaveCache();
  } finally {
    if (state.loadGeneration === gen) state.detailsBusy = false;
  }
}

async function refreshLiveMatches() {
  if (state.loading || state.detailsBusy) return;
  const live = collectAllMatches().filter((m) => m.status === 'live');
  if (!live.length) return;
  state.detailsBusy = true;
  try {
    await Promise.all(live.map((m) => ensureMatchLoaded(m, { force: true })));
    scheduleRender();
  } finally {
    state.detailsBusy = false;
  }
}

async function loadAll(opts = {}) {
  const silent = !!opts.silent;
  if (silent && state.date !== moscowDateInputValue()) return;
  await loadList(silent);
  await loadDetailsInBackground(silent);
  autoPlaceSignalBets();
  if (!silent) {
    renderTabs();
    renderMatches();
    renderSummary();
  } else {
    scheduleRender();
  }
  const loaded = collectAllMatches().filter((m) => m.loaded).length;
  const total = collectAllMatches().length;
  const snapAt = state.snapshot && state.snapshot.at ? state.snapshot.at : null;
  const isPages = state.snapshot && state.snapshot.pages;
  if (snapAt) {
    const suffix = isPages ? ' · обновление раз в 30 минут' : ' · сервер недоступен — показаны замороженные данные';
    renderStatus(`Снимок за ${state.snapshot.date} (${snapAt})${suffix} · детали ${loaded}/${total}`, isPages ? '' : 'error');
  } else {
    renderStatus(`Обновлено ${timeNow()} · детали загружены ${loaded}/${total} · автообновление ~10 с`, '');
  }
}

function applyMatchData(m, data) {
  const info = data.gameInfo || {};
  const score = info.score || {};
  const status = statusFromMatch(info);
  m.status = status;
  if (status === 'scheduled') {
    // Матч ещё не начался — никаких голов и счёта, даже если они пришли из списка/кэша
    m.homeScore = null;
    m.awayScore = null;
    m.periodScore = null;
    m.events = [];
    m.goals = [];
  } else {
    if (score.home !== undefined && score.home !== null) m.homeScore = score.home;
    if (score.away !== undefined && score.away !== null) m.awayScore = score.away;
    m.periodScore = score.score_period || null;
    m.events = Array.isArray(data.events) ? data.events : [];
    m.goals = Array.isArray(data.goals) ? data.goals : extractGoals(m.events);
  }
  m.timeText = formatTime(info.date) || m.timeText;
  const teams = info.teams || {};
  m.home = TeamNames.normalizeTeamName((teams.home && teams.home.name) || m.home);
  m.away = TeamNames.normalizeTeamName((teams.away && teams.away.name) || m.away);
  m.logos = {
    home: (teams.home && teams.home.logo) || null,
    away: (teams.away && teams.away.logo) || null,
  };
  TeamNames.normalizeMatch(m);
  delete m.detailsStale;
  m.loaded = true;
  state.dataVersion += 1;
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
  updateMatchLiveClocks();
}

/* ---------- Авто-обновление ---------- */

function triggerAutoRefreshAnim() {
  const now = Date.now();
  if (now - (state.lastRefreshAnimAt || 0) < 900) return;
  state.lastRefreshAnimAt = now;
  const topbar = document.querySelector('.topbar');
  const line = els.updateLine || document.getElementById('update-line');
  if (topbar) {
    topbar.classList.remove('auto-refreshed');
    void topbar.offsetWidth;
    topbar.classList.add('auto-refreshed');
    setTimeout(() => topbar.classList.remove('auto-refreshed'), 1250);
  }
  if (line) {
    line.classList.remove('auto-refreshed');
    void line.offsetWidth;
    line.classList.add('auto-refreshed');
    setTimeout(() => line.classList.remove('auto-refreshed'), 1300);
  }
}

function refreshIfStale() {
  if (document.visibilityState === 'hidden') return;
  if (state.snapshot && state.snapshot.pages) {
    const hiddenFor = state.hiddenAt ? Date.now() - state.hiddenAt : 0;
    const age = Date.now() - (state.pageLoadedAt || Date.now());
    if (hiddenFor > 5 * 60_000 || age > 30 * 60_000) location.reload();
    return;
  }
  const age = state.lastSuccessAt ? Date.now() - state.lastSuccessAt : Infinity;
  if (age < 10_000) return;
  if (state.loading || state.detailsBusy) return;
  loadAll({ silent: true });
}

function startAutoRefresh() {
  if (state.timer) clearInterval(state.timer);
  state.pollTick = 0;
  state.timer = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (document.body.classList.contains('hockey-mode')) return;
    // статический снимок Pages обновляется workflow раз в 30 минут — не дёргаем его
    if (state.snapshot && state.snapshot.pages) return;
    if (state.loading || state.detailsBusy) return;
    if (state.lastSuccessAt && Date.now() - state.lastSuccessAt > 45_000) {
      loadAll({ silent: true });
      return;
    }
    state.pollTick += 1;
    const every = CONFIG.listPollTicks || 2;
    if (state.pollTick % every === 0) loadAll({ silent: true });
    else refreshLiveMatches();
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
      if (document.body.classList.contains('hockey-mode')) {
        window.dispatchEvent(new CustomEvent('antibet:hockey-snapshot', { detail: { date } }));
        return;
      }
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

function syncStickyTopbar() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;
  document.documentElement.style.setProperty('--topbar-h', `${Math.round(topbar.getBoundingClientRect().height)}px`);
}

function init() {
  syncStickyTopbar();
  window.addEventListener('resize', syncStickyTopbar, { passive: true });
  window.addEventListener('load', syncStickyTopbar);
  if (typeof ResizeObserver !== 'undefined') {
    const topbar = document.querySelector('.topbar');
    if (topbar) new ResizeObserver(syncStickyTopbar).observe(topbar);
  }
  state.wallet = loadWallet();
  els.datePicker.value = state.date;
  els.datePicker.max = moscowDateInputValue();

  tickClock();
  setInterval(tickClock, 1000);
  setInterval(renderUpdateLine, 30_000);

  // мгновенное восстановление из localStorage — без обращения к сети
  if (hydrateFromCache()) {
    autoPlaceSignalBets();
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
      autoPlaceSignalBets();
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
      autoPlaceSignalBets();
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
    if (document.body.classList.contains('hockey-mode')) return;
    if (!state.loading) loadAll();
  });

  bindViews();
  bindFilters();
  bindTeamClicks();
  bindSnapshotPanel();
  window.addEventListener('scroll', onLazyMatchScroll, { passive: true });
  window.addEventListener('resize', onLazyMatchScroll, { passive: true });
  if (els.featureTables) {
    els.featureTables.addEventListener('click', (ev) => {
      const periodBtn = ev.target && ev.target.closest ? ev.target.closest('[data-feature-period]') : null;
      if (periodBtn) {
        const next = periodBtn.dataset.featurePeriod;
        if (next && next !== state.featurePeriod) {
          state.featurePeriod = next;
          renderMatches();
        }
        return;
      }
      const moreBtn = ev.target && ev.target.closest ? ev.target.closest('[data-feature-more]') : null;
      if (moreBtn) {
        const card = moreBtn.closest('.feature-card[data-feature-key]');
        state.featureOpenKey = card ? card.dataset.featureKey : null;
        state.featureVisibleLimit = (state.featureVisibleLimit || FEATURE_BATCH) + FEATURE_BATCH;
        renderMatches();
        return;
      }
      const row = ev.target && ev.target.closest ? ev.target.closest('tr[data-match-id]') : null;
      if (!row) return;
      const matchId = row.dataset.matchId;
      if (state.view !== 'matches') setView('matches');
      scrollToMatchCard(matchId);
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      state.hiddenAt = Date.now();
    } else {
      refreshIfStale();
      state.hiddenAt = null;
    }
  });
  window.addEventListener('focus', refreshIfStale);
  window.addEventListener('pageshow', refreshIfStale);
  startAutoRefresh();
  loadAll();
  loadHistoryData();
  window.addEventListener('beforeunload', flushCacheSave);
  const syncTopbarOffset = () => {
    const topbar = document.querySelector('.topbar');
    if (!topbar) return;
    document.documentElement.style.setProperty('--topbar-sticky-offset', `${topbar.offsetHeight + 8}px`);
  };
  syncTopbarOffset();
  window.addEventListener('resize', syncTopbarOffset);
  if (typeof ResizeObserver !== 'undefined') {
    const topbar = document.querySelector('.topbar');
    if (topbar) new ResizeObserver(syncTopbarOffset).observe(topbar);
  }
}

window.antibetExportCurrentMatches = () => {
  try {
    const result = [];
    const seen = new Set();
    const add = (m) => {
      if (m && m.id != null && !seen.has(m.id)) {
        seen.add(m.id);
        result.push(m);
      }
    };
    for (const m of collectAllMatches()) add(m);
    for (const cached of state.dateCache.values()) {
      if (!cached || !cached.divisions) continue;
      for (const entry of cached.divisions.values()) {
        for (const m of (entry && entry.matches) || []) add(m);
      }
    }
    return result;
  } catch { return []; }
};

init();
