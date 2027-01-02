'use strict';

/* ============================================================
   Antibet — вкладка «Хоккей RHL».
   История запечена в data/hockey-history.json; новые завершённые
   матчи, пришедшие из API/снимка, запоминаются в localStorage
   и добавляются к истории без перезагрузки прошлого.
   ============================================================ */

(function initHockey() {
  const TeamNames = window.TeamNames || { normalizeTeamName: (name) => name, normalizeMatch: (match) => match };
  const DIVISIONS = [
    { key: 'rhl_c1', name: 'Центр 1', short: 'Ц1' },
    { key: 'rhl_c2', name: 'Центр 2', short: 'Ц2' },
    { key: 'rhl_c3', name: 'Центр 3', short: 'Ц3' },
    { key: 'rhl_w1', name: 'Запад 1', short: 'З1' },
    { key: 'rhl_w2', name: 'Запад 2', short: 'З2' },
    { key: 'rhl_e1', name: 'Восток 1', short: 'В1' },
    { key: 'rhl_e2', name: 'Восток 2', short: 'В2' },
  ];
  const DIV_BY_KEY = new Map(DIVISIONS.map((d) => [d.key, d]));
  const EXTRA_KEY = 'antibet_hockey_extra_v2';
  const HISTORY_URL = 'data/hockey-history.json';
  const ODDS_MARGIN = 1 / (0.5 * 1.8);
  const PERIOD_NAMES = ['1-й период', '2-й период', '3-й период'];

  const $ = (sel) => document.querySelector(sel);
  const el = {
    view: $('#hockey-view'),
    tabs: $('#hk-tabs'),
    matches: $('#hk-matches'),
    featuresView: $('#hk-features-view'),
    featureTables: $('#hk-feature-tables'),
    signalsView: $('#hk-signals-view'),
    signalsList: $('#hk-signals-list'),
    signalsSummary: $('#hk-signals-summary'),
    reportView: $('#hk-report-view'),
    reportTitle: $('#hk-report-title'),
    reportProgress: $('#hk-report-progress-text'),
    reportTotals: $('#hk-report-totals'),
    reportTeams: $('#hk-report-teams'),
    standingsBody: $('#hk-standings-body'),
    recommendation: $('#hk-recommendation-box'),
    featureSummary: $('#hk-feature-summary'),
    historyBox: $('#hk-history-box'),
    summaryTotal: $('#hk-sum-total'),
    summaryFinished: $('#hk-sum-finished'),
    summaryLive: $('#hk-sum-live'),
    summaryGoals: $('#hk-sum-goals'),
    updateText: $('#hk-update-text'),
    datePicker: $('#date-picker'),
    refresh: $('#refresh-btn'),
    loadNote: null,
    intro: $('#hk-intro'),
    statusLine: $('#hk-status-line'),
    teamFilter: $('#hk-team-filter'),
    matchPeriod: $('#hk-match-period'),
    sortToggle: $('#hk-sort-toggle'),
    statusChips: document.querySelectorAll('#hk-status-filters .filter-chip'),
    viewTabs: document.querySelectorAll('.hk-view-tab'),
    sportTabs: document.querySelectorAll('.sport-tab'),
    brandSub: $('#brand-sub'),
  };

  const state = {
    initialized: false,
    historyLoaded: false,
    bakedLastDay: null,
    history: [],
    historyMeta: null,
    bakedIds: new Set(),
    extra: [],
    day: new Map(),
    date: moscowDate(),
    active: 'rhl_c1',
    view: 'matches',
    featurePeriod: 'day',
    matchPeriod: 'day',
    footballDate: null,
    status: 'all',
    team: 'all',
    sortFresh: true,
    snapshot: null,
    apiLive: false,
    detailQueue: [],
    detailQueued: new Set(),
    detailsBusy: false,
    pendingBake: [],
    bakeTimer: null,
    timer: null,
    renderScheduled: false,
    lastUpdate: null,
  };

  /* ---------- даты и утилиты ---------- */

  function moscowDate(d = new Date()) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
      const get = (t) => (parts.find((p) => p.type === t) || {}).value;
      return `${get('year')}-${get('month')}-${get('day')}`;
    } catch { return d.toISOString().slice(0, 10); }
  }
  function shiftDay(day, delta) {
    const d = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return day;
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }
  function clean(s) { return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(); }
  function escapeHtml(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function escapeAttr(s) { return escapeHtml(s); }
  function pct(x) { return `${Math.round(x * 100)}%`; }
  function odds(p) { return p > 0 ? Math.max(1.02, Math.round((1 / p / ODDS_MARGIN) * 100) / 100) : 99; }
  function fair(p) { return p > 0 ? Math.round((1 / p) * 100) / 100 : 99; }
  function parseTitle(title) {
    const m = String(title || '').match(/^(.+?)\s+vs\.?\s+(.+?)(?:\s+\d{4}-\d{2}-\d{2})?$/i);
    return m
      ? { home: TeamNames.normalizeTeamName(m[1].trim()), away: TeamNames.normalizeTeamName(m[2].trim()) }
      : { home: '', away: '' };
  }
  function statusFromInfo(info) {
    const v = info && info.livematch;
    if (v === 'Live') return 'live';
    if (v === 'Завершён') return 'finished';
    return 'scheduled';
  }
  function minToSec(v) {
    const m = String(v || '').match(/(\d+):(\d+)(?::(\d+))?/);
    if (!m) return null;
    return m[3] !== undefined ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
  }

  /* ---------- запечённая история + новые матчи ---------- */

  function loadExtra() {
    try {
      const raw = localStorage.getItem(EXTRA_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  function saveExtra() {
    try { localStorage.setItem(EXTRA_KEY, JSON.stringify(state.extra)); } catch { /* ignore */ }
  }
  function compactForStore(m) {
    const goals = Array.isArray(m.goals) ? m.goals
      .filter((g) => g)
      .map((g) => ({
        minutes: g.minutes || null,
        team: g.team || null,
        isHome: g.isHome === true || g.isHome === false ? g.isHome : null,
        score: g.score || null,
        clock: g.clock || null,
        period: g.period ?? null,
      })) : [];
    const events = Array.isArray(m.events) ? m.events.slice(0, 100) : [];
    return TeamNames.normalizeMatch({
      id: m.id, division: m.division, day: m.day, home: m.home, away: m.away,
      homeScore: m.homeScore, awayScore: m.awayScore, periodScore: m.periodScore || null,
      timeText: m.timeText || null, logos: m.logos || { home: null, away: null },
      status: 'finished', loaded: goals.length > 0 || events.length > 0,
      goals, events, source: 'extra',
    });
  }
  function flushBake() {
    state.bakeTimer = null;
    const chunk = state.pendingBake.splice(0);
    if (!chunk.length) return;
    fetch('/api/history/remember', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sport: 'hockey', matches: chunk }),
    }).catch(() => {});
  }
  function rememberFinished(m) {
    if (!m || m.status !== 'finished' || m.homeScore == null || m.awayScore == null) return false;
    if (state.bakedIds.has(m.id)) return false;
    if (state.extra.some((x) => x.id === m.id)) return false;
    const rec = compactForStore(m);
    state.extra.push(rec);
    const existing = state.history.find((x) => x.id === m.id);
    if (!existing) state.history.push(rec);
    saveExtra();
    state.pendingBake.push(rec);
    if (!state.bakeTimer) state.bakeTimer = setTimeout(flushBake, 500);
    return true;
  }

  async function loadHistory() {
    if (state.historyLoaded) return;
    const fetched = await fetch(HISTORY_URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    let list = [];
    if (fetched) {
      if (Array.isArray(fetched)) list = fetched;
      else if (Array.isArray(fetched.matches)) list = fetched.matches;
      state.historyMeta = { generatedAt: fetched.generatedAt || null, days: fetched.days || null, total: list.length };
    }
    state.history = list.filter((m) => m && m.id && m.homeScore != null && m.awayScore != null && m.division).map((m) => TeamNames.normalizeMatch({
      ...m, status: 'finished',
      loaded: m.loaded === true || !!((Array.isArray(m.goals) && m.goals.length) || (Array.isArray(m.events) && m.events.length)),
      source: 'history',
    }));
    state.bakedIds = new Set(state.history.map((m) => m.id));
    state.bakedLastDay = state.history.reduce((mx, m) => (!mx || (m.day && m.day > mx) ? m.day : mx), null);
    state.extra = loadExtra().filter((m) => m && m.id && m.homeScore != null && m.awayScore != null).map((m) => TeamNames.normalizeMatch(m));
    for (const m of state.extra) {
      if (!state.bakedIds.has(m.id) && !state.history.some((x) => x.id === m.id)) state.history.push({ ...m, source: 'extra', status: 'finished', loaded: false });
    }
    state.historyLoaded = true;
  }

  /* ---------- периоды ---------- */

  function periodsFromScore(m) {
    const out = [];
    for (const t of String(m && m.periodScore || '').trim().split(/\s+/).filter(Boolean)) {
      const p = t.split('-').map(Number);
      if (p.length === 2 && !isNaN(p[0]) && !isNaN(p[1])) out.push(p);
    }
    return out;
  }
  function isGoalEvent(e) {
    return e && (
      e.event_id === 13
      || /^Гол$/i.test(String(e.e_name || '').trim())
      || (e.params && e.params.outlined && /^goal/i.test(String(e.params.outlined.icon || '')))
    );
  }
  function periodsFromEvents(events) {
    const periods = [[0, 0], [0, 0], [0, 0]];
    let cur = 0;
    let sawPeriod = false;
    for (const e of (events || [])) {
      if (!e) continue;
      const name = String(e.e_name || (e.params && (e.params.name || e.params.event)) || '');
      const pm = name.match(/Начало периода\s*(\d+)/i) || name.match(/^(\d+)\s*период/i);
      if (pm) { cur = Number(pm[1]) - 1; if (cur < 3) sawPeriod = true; continue; }
      if (!sawPeriod && Array.isArray(e.params && e.params.score)) {
        const sc = e.params.score;
        if (Array.isArray(sc) && sc.length === 2) { cur = 0; sawPeriod = true; }
      }
      if (isGoalEvent(e)) {
        const idx = Math.max(0, Math.min(2, cur));
        if (e.is_home === true) periods[idx][0] += 1; else periods[idx][1] += 1;
      }
    }
    if (!sawPeriod && periods.every((p) => p[0] + p[1] === 0)) return null;
    return periods.map((p) => `${p[0]}-${p[1]}`).join(' ');
  }
  function ensurePeriodScore(m) {
    if (m.periodScore) return;
    if (Array.isArray(m.events) && m.events.length) {
      const computed = periodsFromEvents(m.events);
      if (computed) m.periodScore = computed;
    }
  }

  /* ---------- загрузка дня ---------- */

  function normalizeFeedMatch(raw, divKey, day) {
    const title = raw.title || '';
    const parsed = parseTitle(title);
    if (raw.loaded === true && raw.status) {
      const m = TeamNames.normalizeMatch({
        id: raw.id, division: divKey, day, title,
        home: clean(raw.home) || parsed.home, away: clean(raw.away) || parsed.away,
        homeScore: raw.status === 'scheduled' ? null : (raw.homeScore ?? null),
        awayScore: raw.status === 'scheduled' ? null : (raw.awayScore ?? null),
        periodScore: raw.status === 'scheduled' ? null : (raw.periodScore || null),
        status: raw.status, loaded: true, timeText: raw.timeText || null,
        logos: raw.logos || { home: null, away: null },
        goals: Array.isArray(raw.goals) ? raw.goals : [],
        events: Array.isArray(raw.events) ? raw.events : [],
        source: 'feed',
      });
      ensurePeriodScore(m);
      return m;
    }
    const hasScore = typeof raw.homeScore === 'number' && typeof raw.awayScore === 'number';
    return TeamNames.normalizeMatch({
      id: raw.id, division: divKey, day, title,
      home: clean(raw.home) || parsed.home, away: clean(raw.away) || parsed.away,
      homeScore: hasScore ? raw.homeScore : null, awayScore: hasScore ? raw.awayScore : null,
      periodScore: null,
      status: raw.status || (hasScore ? 'finished' : 'scheduled'),
      loaded: false, timeText: raw.timeText || null,
      logos: raw.logos || { home: null, away: null }, goals: [], events: [], source: 'feed',
    });
  }

  function normalizedHistoryMatch(m) {
    if (m.division !== state.active && !DIV_BY_KEY.has(m.division)) return null;
    const periods = periodsFromScore(m);
    return TeamNames.normalizeMatch({
      ...m,
      timeText: m.timeText || null,
      periodScore: periods.length ? m.periodScore : (m.periodScore || null),
      loaded: m.loaded === true || !!((Array.isArray(m.goals) && m.goals.length) || (Array.isArray(m.events) && m.events.length)),
      status: 'finished', source: m.source || 'history',
      logos: m.logos || { home: null, away: null },
    });
  }

  async function loadDay(day, opts = {}) {
    const silent = !!opts.silent;
    if (!state.historyLoaded) await loadHistory();
    const historyDay = new Map();
    for (const div of DIVISIONS) {
      const byId = new Map();
      for (const hm of state.history) {
        if (!hm || hm.division !== div.key || hm.day !== day) continue;
        byId.set(hm.id, normalizedHistoryMatch(hm));
      }
      historyDay.set(div.key, [...byId.values()]);
    }
    const historyCount = [...historyDay.values()].reduce((a, b) => a + b.length, 0);
    const covered = !!(state.bakedLastDay && day <= state.bakedLastDay && historyCount > 0);

    if (covered) {
      state.day = historyDay;
      state.apiLive = false;
      state.snapshot = null;
      state.lastUpdate = new Date();
      renderTabs(); refreshTeamOptions(); render();
      renderUpdateLine(); updateIntro();
      // если для этой даты уже есть снимок с деталями — подгружаем его поверх истории
      fetch(`data/snapshot-${day}.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((snap) => {
        if (!snap || !snap.matches) return;
        const map = new Map(historyDay);
        let changed = false;
        for (const div of DIVISIONS) {
          const arr = Array.isArray(snap.matches[div.key]) ? snap.matches[div.key] : [];
          if (!arr.length) continue;
          const byId = new Map((map.get(div.key) || []).map((m) => [m.id, m]));
          for (const raw of arr) {
            const m = normalizeFeedMatch(raw, div.key, day);
            byId.set(m.id, m);
            changed = true;
          }
          map.set(div.key, [...byId.values()]);
        }
        if (changed) {
          state.day = map;
          state.snapshot = { snapshot: true, pages: true, date: snap._date || day, at: snap._at || null };
          state.lastUpdate = new Date();
          renderTabs(); refreshTeamOptions(); render();
          renderUpdateLine();
        }
      }).catch(() => {});
      return;
    }

    if (historyCount > 0) {
      state.day = historyDay;
      if (!silent) { renderTabs(); refreshTeamOptions(); render(); }
      else { renderTabs(); render(); }
    }

    let feed = null;
    let apiWorked = false;
    try {
      const res = await fetch(`/api/divisions?date=${encodeURIComponent(day)}&sport=hockey`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && typeof data === 'object') {
          const hasHockey = DIVISIONS.some((d) => Array.isArray(data[d.key]));
          if (hasHockey || (data._meta && data._meta.divisions && data._meta.divisions.some((k) => DIV_BY_KEY.has(k)))) {
            feed = data; apiWorked = true;
          }
        }
      }
    } catch { /* локальный сервер недоступен */ }
    if (!feed) {
      const snap = await fetch(`data/snapshot-${day}.json`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (snap && snap.matches && DIVISIONS.some((d) => Array.isArray(snap.matches[d.key]))) {
        feed = snap.matches;
        feed._meta = { snapshot: true, pages: true, date: snap._date || day, at: snap._at || null };
      }
    }
    state.apiLive = apiWorked && !(feed && feed._meta && feed._meta.snapshot);
    state.snapshot = feed && feed._meta ? feed._meta : null;
    const map = new Map(historyDay);
    for (const div of DIVISIONS) {
      const byId = new Map((map.get(div.key) || []).map((m) => [m.id, m]));
      const rawList = feed && Array.isArray(feed[div.key]) ? feed[div.key] : [];
      for (const raw of rawList) {
        const m = normalizeFeedMatch(raw, div.key, day);
        byId.set(m.id, m);
        if (m.status === 'finished' && m.homeScore != null && m.awayScore != null) rememberFinished(m);
      }
      map.set(div.key, [...byId.values()]);
    }
    state.day = map;
    state.lastUpdate = new Date();
    if (!opts.silent) {
      renderTabs(); refreshTeamOptions(); render();
      dispatchDetailLoad();
    } else {
      renderTabs(); render();
    }
    renderUpdateLine();
    updateIntro();
  }

  function applyMatchDetail(m, data) {
    if (!data) return;
    const info = data.gameInfo || {};
    const score = info.score || {};
    const status = statusFromInfo(info);
    m.status = status;
    if (status === 'scheduled') {
      m.homeScore = null; m.awayScore = null;
    } else {
      if (score.home !== undefined && score.home !== null) m.homeScore = score.home;
      if (score.away !== undefined && score.away !== null) m.awayScore = score.away;
      m.periodScore = score.score_period || null;
    }
    m.events = Array.isArray(data.events) ? data.events : [];
    const parsedGoals = m.events
      .filter(isGoalEvent)
      .map((e) => ({
        minutes: (e.params && e.params.minutes) || null,
        team: (e.params && e.params.team) || null,
        isHome: e.is_home === true,
        score: (e.params && e.params.outlined && e.params.outlined.score) || null,
        clock: e.timeevent || null,
        period: e.period ?? null,
      }));
    m.goals = Array.isArray(data.goals) && data.goals.length ? data.goals : parsedGoals;
    if (status !== 'scheduled') ensurePeriodScore(m);
    const teams = info.teams || {};
    if (teams.home && teams.home.name) m.home = teams.home.name;
    if (teams.away && teams.away.name) m.away = teams.away.name;
    if (teams.home || teams.away) m.logos = { home: (teams.home && teams.home.logo) || null, away: (teams.away && teams.away.logo) || null };
    if (info.date) { const t = String(info.date).split(' ')[1]; if (t) m.timeText = t.slice(0, 5); }
    TeamNames.normalizeMatch(m);
    m.loaded = true;
    m.source = 'feed';
    if (m.status === 'finished' && m.homeScore != null && m.awayScore != null) rememberFinished(m);
  }

  async function fetchDetail(m) {
    try {
      const res = await fetch(`/api/match/${m.id}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.gameInfo) {
        applyMatchDetail(m, data);
        scheduleRender();
      }
    } catch { /* оставляем как есть */ }
  }

  function dispatchDetailLoad() {
    if (!state.apiLive) return;
    const list = (state.day.get(state.active) || []).filter((m) => m.source !== 'history' && !m.loaded && !state.detailQueued.has(m.id));
    for (const m of list) {
      state.detailQueued.add(m.id);
      state.detailQueue.push(m);
    }
    if (!state.detailsBusy) runDetailQueue();
  }
  async function runDetailQueue() {
    state.detailsBusy = true;
    while (state.detailQueue.length) {
      const m = state.detailQueue.shift();
      await fetchDetail(m);
      state.detailQueued.delete(m.id);
    }
    state.detailsBusy = false;
  }

  async function refreshLiveOnly() {
    if (document.hidden || !state.apiLive || state.date !== moscowDate()) return;
    const live = [...state.day.values()].flat().filter((m) => m.status === 'live' || (state.apiLive && m.source === 'feed' && m.status !== 'finished' && !m.loaded));
    for (const m of live.slice(0, 12)) await fetchDetail(m);
    scheduleRender();
  }

  /* ---------- статистика и модель ---------- */

  function historyForDivision(divKey) {
    return state.history.filter((m) => m.division === divKey && m.status === 'finished' && m.homeScore != null && m.awayScore != null);
  }
  function divisionSummary(divKey) {
    const arr = historyForDivision(divKey);
    const n = arr.length;
    let total = 0, hw = 0, dr = 0, aw = 0, btts = 0, over = {};
    const lines = [5.5, 6.5, 7.5, 8.5, 9.5];
    for (const l of lines) over[l] = 0;
    let homeGoals = 0, awayGoals = 0;
    for (const m of arr) {
      const t = m.homeScore + m.awayScore;
      total += t; homeGoals += m.homeScore; awayGoals += m.awayScore;
      if (m.homeScore > m.awayScore) hw++; else if (m.homeScore === m.awayScore) dr++; else aw++;
      if (m.homeScore > 0 && m.awayScore > 0) btts++;
      for (const l of lines) if (t > l) over[l]++;
    }
    return {
      n, avgTotal: n ? total / n : 0, avgHome: n ? homeGoals / n : 0, avgAway: n ? awayGoals / n : 0,
      hw: n ? hw / n : 0, dr: n ? dr / n : 0, aw: n ? aw / n : 0,
      btts: n ? btts / n : 0,
      over: Object.fromEntries(lines.map((l) => [l, n ? over[l] / n : 0])),
    };
  }
  function teamRowsForDivision(divKey) {
    const map = new Map();
    for (const m of historyForDivision(divKey)) {
      for (const [team, my, op] of [[m.home, m.homeScore, m.awayScore], [m.away, m.awayScore, m.homeScore]]) {
        if (!team) continue;
        if (!map.has(team)) map.set(team, { team, played: 0, wins: 0, draws: 0, losses: 0, gf: 0, ga: 0, total: 0, over75: 0 });
        const s = map.get(team);
        s.played++; s.gf += my; s.ga += op; s.total += my + op;
        if (my + op > 7.5) s.over75++;
        if (my > op) s.wins++; else if (my === op) s.draws++; else s.losses++;
      }
    }
    return [...map.values()].map((s) => ({
      ...s,
      avgTotal: s.played ? s.total / s.played : 0,
      avgFor: s.played ? s.gf / s.played : 0,
      avgAgainst: s.played ? s.ga / s.played : 0,
      winRate: s.played ? Math.round((s.wins / s.played) * 100) : 0,
      over75: s.played ? Math.round((s.over75 / s.played) * 100) : 0,
    }));
  }
  function poissonPmf(k, l) {
    if (k < 0) return 0;
    if (l <= 0) return k === 0 ? 1 : 0;
    let lp = -l + k * Math.log(l);
    for (let i = 2; i <= k; i++) lp -= Math.log(i);
    return Math.exp(lp);
  }
  function poissonCdf(n, l) { if (n < 0) return 0; let s = 0; for (let k = 0; k <= n; k++) s += poissonPmf(k, l); return Math.min(1, s); }
  function poissonOver(line, l) { return Math.max(0, Math.min(1, 1 - poissonCdf(Math.floor(line), l))); }
  function poissonOutcome(lh, la) {
    let h = 0, d = 0, a = 0;
    for (let i = 0; i <= 10; i++) { const pi = poissonPmf(i, lh); for (let j = 0; j <= 10; j++) { const pr = pi * poissonPmf(j, la); if (i > j) h += pr; else if (i === j) d += pr; else a += pr; } }
    const s = h + d + a || 1;
    return { home: h / s, draw: d / s, away: a / s };
  }
  function modelForMatch(m, divKey) {
    const sum = divisionSummary(divKey);
    const teams = teamRowsForDivision(divKey);
    const h = teams.find((t) => t.team === m.home);
    const a = teams.find((t) => t.team === m.away);
    const lg = sum.n ? (sum.avgHome + sum.avgAway) / 2 : 3.9;
    const hAtt = h && h.played >= 2 ? Math.max(0.6, Math.min(1.6, h.avgFor / lg)) : 1;
    const hDef = h && h.played >= 2 ? Math.max(0.6, Math.min(1.6, h.avgAgainst / lg)) : 1;
    const aAtt = a && a.played >= 2 ? Math.max(0.6, Math.min(1.6, a.avgFor / lg)) : 1;
    const aDef = a && a.played >= 2 ? Math.max(0.6, Math.min(1.6, a.avgAgainst / lg)) : 1;
    const lh = Math.max(0.3, Math.min(7, ((hAtt + (a && a.played >= 2 ? a.avgAgainst / lg : 1)) / 2) * lg));
    const la = Math.max(0.3, Math.min(7, ((aAtt + (h && h.played >= 2 ? h.avgAgainst / lg : 1)) / 2) * lg));
    const lam = lh + la;
    const out = poissonOutcome(lh, la);
    const pBtts = (1 - poissonPmf(0, lh)) * (1 - poissonPmf(0, la));
    return { lh, la, lam, pBtts, ...out, pOver: Object.fromEntries([5.5, 6.5, 7.5, 8.5, 9.5].map((l) => [l, poissonOver(l, lam)])) };
  }

  /* ---------- особенности ---------- */

  const FEATURES = [
    { key: 'o55', tone: 'hot', title: 'ТБ 5.5 в матче', pass: (r) => r.total > 5.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 6 голов или больше' },
    { key: 'o65', tone: 'hot', title: 'ТБ 6.5 в матче', pass: (r) => r.total > 6.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 7 голов или больше' },
    { key: 'o75', tone: 'hot', title: 'ТБ 7.5 в матче', pass: (r) => r.total > 7.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 8 голов или больше' },
    { key: 'o85', tone: 'hot', title: 'ТБ 8.5 в матче', pass: (r) => r.total > 8.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 9 голов или больше' },
    { key: 'o95', tone: 'hot', title: 'ТБ 9.5 в матче', pass: (r) => r.total > 9.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 10 голов или больше' },
    { key: 'tm65', tone: 'calm', title: 'ТМ 6.5 в матче', pass: (r) => r.total < 6.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 6 голов или меньше' },
    { key: 'tm75', tone: 'calm', title: 'ТМ 7.5 в матче', pass: (r) => r.total < 7.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 7 голов или меньше' },
    { key: 'tm85', tone: 'calm', title: 'ТМ 8.5 в матче', pass: (r) => r.total < 8.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 8 голов или меньше' },
    { key: 'tm95', tone: 'calm', title: 'ТМ 9.5 в матче', pass: (r) => r.total < 9.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 9 голов или меньше' },
    { key: 'tm105', tone: 'calm', title: 'ТМ 10.5 в матче', pass: (r) => r.total < 10.5, fact: (r) => `Тотал: ${r.total}`, desc: 'в матче 10 голов или меньше' },
    { key: 'notDraw', tone: 'first', title: 'Не ничья', pass: (r) => !r.draw, fact: (r) => r.draw ? 'Ничья' : 'Есть победитель', desc: 'матч заканчивается победой одной из команд' },
    { key: 'homeWin', tone: 'first', title: 'Победа хозяев', pass: (r) => r.homeWin, fact: (r) => `Хозяева: ${r.m.homeScore}`, desc: 'побеждает домашняя команда' },
    { key: 'firstHome', tone: 'first', title: 'Первый гол — хозяева', pass: (r) => !!(r.firstGoal && r.firstGoal.isHome === true), fact: (r) => r.firstGoal ? `${r.firstGoal.minutes || '—'} · ${r.m.home || r.firstGoal.team || '—'}` : '—', desc: 'в первом голе команды хозяина', requires: 'goals' },
    { key: 'firstAway', tone: 'first', title: 'Первый гол — гости', pass: (r) => !!(r.firstGoal && r.firstGoal.isHome === false), fact: (r) => r.firstGoal ? `${r.firstGoal.minutes || '—'} · ${r.m.away || r.firstGoal.team || '—'}` : '—', desc: 'в первом голе гостевой команды', requires: 'goals' },
    { key: 'earlyFirst', tone: 'hot', title: 'Первый гол в первые 5 минут', pass: (r) => !!(r.firstGoal && r.firstGoalMinute != null && r.firstGoalMinute <= 300), fact: (r) => r.firstGoal ? `${r.firstGoal.minutes || '—'}` : '—', desc: 'первый гол в первые 5 минут', requires: 'goals' },
    { key: 'leaderHomeP1', tone: 'accent', title: 'Хозяева лидируют после первого периода', pass: (r) => !!(r.periods && r.periods[0] && r.periods[0][0] > r.periods[0][1]), fact: (r) => r.periods?.[0] ? `${r.periods[0][0]}:${r.periods[0][1]}` : '—', desc: 'после первого периода впереди дома', requires: 'firstPeriod' },
    { key: 'leaderAwayP1', tone: 'accent', title: 'Гости лидируют после первого периода', pass: (r) => !!(r.periods && r.periods[0] && r.periods[0][1] > r.periods[0][0]), fact: (r) => r.periods?.[0] ? `${r.periods[0][0]}:${r.periods[0][1]}` : '—', desc: 'после первого периода впереди в гостях', requires: 'firstPeriod' },
    { key: 'homeComeback', tone: 'hot', title: 'Хозяева отыгрались', pass: (r) => r.homeWin && !!(r.periods && r.periods[0] && r.periods[0][0] < r.periods[0][1]), fact: (r) => r.periods?.[0] ? `${r.periods[0][0]}:${r.periods[0][1]} → ${r.m.homeScore}:${r.m.awayScore}` : '—', desc: 'домашние выигрывают, хотя после первого периода были отстающими', requires: 'firstPeriod' },
    { key: 'awayComeback', tone: 'hot', title: 'Гости отыгрались', pass: (r) => r.awayWin && !!(r.periods && r.periods[0] && r.periods[0][1] > r.periods[0][0]), fact: (r) => r.periods?.[0] ? `${r.periods[0][0]}:${r.periods[0][1]} → ${r.m.homeScore}:${r.m.awayScore}` : '—', desc: 'гостевые выигрывают, хотя после первого периода были отстающими', requires: 'firstPeriod' },
    { key: 'btts', tone: 'accent', title: 'Обе забьют', pass: (r) => r.btts, fact: () => 'Да', desc: 'обе команды забросили хотя бы по шайбе' },
    { key: 'noBtts', tone: 'accent', title: 'Одна команда не забьёт', pass: (r) => !r.btts, fact: (r) => `Счёт: ${r.m.homeScore}:${r.m.awayScore}`, desc: 'хотя бы одна команда остаётся без шайбы' },
    { key: 'bttsO75', tone: 'hot', title: 'Обе забьют и ТБ 7.5', pass: (r) => r.btts && r.total > 7.5, fact: (r) => `Тотал: ${r.total}`, desc: 'обе забросили, а тотал больше 7.5' },
    { key: 'bttsU85', tone: 'calm', title: 'Обе забьют и ТМ 8.5', pass: (r) => r.btts && r.total < 8.5, fact: (r) => `Тотал: ${r.total}`, desc: 'обе забросили, но тотал меньше 8.5' },
    { key: 'awayWin', tone: 'first', title: 'Победа гостей', pass: (r) => r.awayWin, fact: (r) => `Гости: ${r.m.awayScore}`, desc: 'гостевая команда побеждает' },
    { key: 'close', tone: 'calm', title: 'Разница ≤ 2 голов', pass: (r) => r.diff <= 2, fact: (r) => `Разница: ${r.diff}`, desc: 'упорный матч с разницей в 2 шайбы или меньше' },
    { key: 'margin3', tone: 'hot', title: 'Разница ≥ 3 голов', pass: (r) => r.diff >= 3, fact: (r) => `Разница: ${r.diff}`, desc: 'уверенная победа с разницей в 3 шайбы или больше' },
    { key: 'odd', tone: 'calm', title: 'Нечётный тотал', pass: (r) => r.total % 2 === 1, fact: (r) => `Тотал: ${r.total}`, desc: 'суммарно в матче нечётное число голов' },
    { key: 'even', tone: 'calm', title: 'Чётный тотал', pass: (r) => r.total % 2 === 0, fact: (r) => `Тотал: ${r.total}`, desc: 'суммарно в матче чётное число голов' },
  ];

  function featureRow(m, day) {
    const total = m.homeScore + m.awayScore;
    const goals = Array.isArray(m.goals) ? m.goals.filter((g) => g) : [];
    const sortedGoals = [...goals].sort((a, b) => {
      const ta = minToSec(a.clock || a.minutes); const tb = minToSec(b.clock || b.minutes);
      if (ta == null && tb == null) return 0;
      if (ta == null) return 1;
      if (tb == null) return -1;
      return ta - tb;
    });
    const firstGoal = sortedGoals[0] || null;
    const firstGoalMinute = firstGoal ? minToSec(firstGoal.minutes || firstGoal.clock) : null;
    const periods = periodsFromScore(m);
    return {
      m, day: day || m.day,
      total,
      btts: m.homeScore > 0 && m.awayScore > 0,
      homeWin: m.homeScore > m.awayScore,
      awayWin: m.awayScore > m.homeScore,
      draw: m.homeScore === m.awayScore,
      diff: Math.abs(m.homeScore - m.awayScore),
      periods,
      goals: sortedGoals,
      firstGoal,
      firstGoalMinute,
    };
  }
  function featureEligible(r, requires) {
    if (!requires) return true;
    if (requires === 'goals') return !!r.firstGoal;
    if (requires === 'firstPeriod') return !!(r.periods && r.periods[0]);
    return true;
  }
  function featureRate(rows, f) {
    const eligible = rows.filter((r) => featureEligible(r, f.requires));
    const total = eligible.length;
    const passed = eligible.filter(f.pass).length;
    return { passed, total, rate: total ? passed / total : null };
  }
  function historyWithDayForActive() {
    const list = [];
    const seen = new Set();
    for (const m of (state.day.get(state.active) || [])) {
      if (m && m.status === 'finished' && m.homeScore != null && m.awayScore != null) { seen.add(m.id); list.push(featureRow(m, state.date)); }
    }
    for (const m of historyForDivision(state.active)) {
      if (seen.has(m.id)) continue;
      list.push(featureRow(m, m.day));
    }
    return list;
  }
  function periodDays(period, endDay) {
    const count = period === 'month' ? 30 : period === 'week' ? 7 : 1;
    const days = [];
    for (let i = count - 1; i >= 0; i--) days.push(shiftDay(endDay, -i));
    return days;
  }
  function featureRowsForPeriod(period) {
    const all = historyWithDayForActive();
    if (period === 'day') return { rows: all.filter((r) => r.day === state.date), days: [state.date] };
    if (period === 'all') {
      const days = [...new Set(all.map((r) => r.day).filter(Boolean))].sort();
      return { rows: all, days: days.length ? days : [state.date] };
    }
    const days = periodDays(period, state.date);
    const set = new Set(days);
    return { rows: all.filter((r) => set.has(r.day)), days };
  }
  function chartSvg(points, title) {
    const W = 240, H = 54, pad = 4;
    const n = points.length || 1;
    const barW = Math.max(1, (W - pad * 2 - (n - 1)) / n);
    const bars = points.map((pt, i) => {
      if (!pt.n || pt.rate == null) return '';
      const h = Math.max(2, Math.round(pt.rate * (H - pad * 2)));
      const x = pad + i * (barW + 1);
      const y = H - pad - h;
      return `<rect x="${x.toFixed(1)}" y="${y}" width="${Math.max(1, barW - 1).toFixed(1)}" height="${h}" rx="2" fill="currentColor" opacity="${pt.rate >= 0.6 ? '0.92' : pt.rate >= 0.4 ? '0.68' : '0.38'}"><title>${escapeAttr(`${pt.day}: ${pt.w} из ${pt.n} (${Math.round(pt.rate * 100)}%)`)}</title></rect>`;
    }).join('');
    return `<svg class="feature-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Доля выполненных особенностей по дням: ${escapeAttr(title)}"><line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="currentColor" stroke-opacity="0.14" stroke-width="1"/>${bars}</svg>`;
  }

  function renderFeatures() {
    if (!el.featureTables) return;
    const period = state.featurePeriod || 'day';
    const { rows, days } = featureRowsForPeriod(period);
    const periodNav = `<div class="feature-periods" role="tablist" aria-label="Период подборок">
      ${['day', 'week', 'month', 'all'].map((k) => `<button type="button" class="feature-period-btn${period === k ? ' active' : ''}" data-hk-feature-period="${k}" role="tab" aria-selected="${period === k}">${k === 'day' ? 'День' : k === 'week' ? 'Неделя' : k === 'month' ? 'Месяц' : 'Всё время'}</button>`).join('')}
    </div>`;
    if (!rows.length) {
      el.featureTables.innerHTML = `<div class="feature-sticky">${periodNav}</div><div class="empty-note feature-empty"><p>Нет завершённых матчей за выбранный период в этом дивизионе.</p></div>`;
      return;
    }
    const cards = FEATURES.map((f) => {
      const frows = rows.filter((r) => featureEligible(r, f.requires));
      const st = featureRate(frows, f);
      if (!st.total) return '';
      const header = `<div class="feature-card-head"><h3 title="${escapeAttr(f.desc)}">${f.title}</h3><span class="feature-rate">${pct(st.rate)} · ${st.passed} из ${st.total}</span></div>`;
      if (period === 'day') {
        return `<div class="feature-card tone-${f.tone}">${header}
          <table class="feature-table feature-table-actual">
            <thead><tr><th>Матч</th><th>Факт</th><th>Счёт</th><th>Статус</th></tr></thead>
            <tbody>${frows.map((r) => {
              const ok = f.pass(r);
              return `<tr class="${ok ? 'feature-row-pass' : 'feature-row-fail'}" title="${ok ? 'Особенность выполнена' : 'Особенность не выполнена'}">
                <td class="ft-match"><span class="ft-time">${escapeHtml(r.m.timeText || '—')}</span><span class="ft-teams">${escapeHtml(r.m.home)} — ${escapeHtml(r.m.away)}</span></td>
                <td>${escapeHtml(f.fact(r))}</td><td class="ft-prob">${r.m.homeScore}:${r.m.awayScore}</td>
                <td class="ft-status-cell"><span class="feature-status ${ok ? 'ok' : 'fail'}">${ok ? 'Да' : 'Нет'}</span></td></tr>`;
            }).join('')}</tbody>
          </table></div>`;
      }
      const points = days.map((day) => {
        const dr = frows.filter((r) => r.day === day);
        const w = dr.filter(f.pass).length;
        return { day, n: dr.length, w, rate: dr.length ? w / dr.length : null };
      });
      return `<div class="feature-card tone-${f.tone} feature-card-period">${header}
        <div class="feature-card-desc">${escapeHtml(f.desc)}</div>
        <div class="feature-chart-wrap">${chartSvg(points, f.title)}
          <div class="feature-chart-meta"><span>${days[0].slice(8, 10)}.${days[0].slice(5, 7)}</span><span>доля по дням</span><span>${days[days.length - 1].slice(8, 10)}.${days[days.length - 1].slice(5, 7)}</span></div>
        </div>
        <details class="feature-all"><summary>Все матчи · ${frows.length}</summary>
          <div class="feature-all-scroll"><table class="feature-table feature-table-actual">
            <thead><tr><th>Матч</th><th>Факт</th><th>Счёт</th><th>Статус</th></tr></thead>
            <tbody>${frows.slice(0, 400).map((r) => {
              const ok = f.pass(r);
              return `<tr class="${ok ? 'feature-row-pass' : 'feature-row-fail'}">
                <td class="ft-match"><span class="ft-time">${escapeHtml(`${r.day ? r.day.slice(8, 10) + '.' + r.day.slice(5, 7) : '—'} · ${r.m.timeText || '—'}`)}</span><span class="ft-teams">${escapeHtml(r.m.home)} — ${escapeHtml(r.m.away)}</span></td>
                <td>${escapeHtml(f.fact(r))}</td><td class="ft-prob">${r.m.homeScore}:${r.m.awayScore}</td>
                <td class="ft-status-cell"><span class="feature-status ${ok ? 'ok' : 'fail'}">${ok ? 'Да' : 'Нет'}</span></td></tr>`;
            }).join('')}</tbody>
          </table></div>
        </details>
      </div>`;
    }).filter(Boolean);
    const text = period === 'day' ? `Фактические результаты за ${state.date}` : period === 'all' ? `Все запечённые и запомненные матчи · ${days[0]} — ${days[days.length - 1]}` : `Фактические результаты за ${period === 'week' ? '7 дней' : '30 дней'} · ${days[0]} — ${days[days.length - 1]}`;
    el.featureTables.innerHTML = `<div class="feature-sticky">${periodNav}</div>
      <div class="feature-tables-head"><h2>Особенности RHL · ${period === 'day' ? 'завершённые матчи' : period === 'week' ? 'неделя' : period === 'month' ? 'месяц' : 'всё время'}</h2><span class="feature-tables-note">${escapeHtml(text)} · ${escapeHtml(divName(state.active))}</span></div>
      <div class="feature-legend" aria-label="Цвета подборок">
        <span><i class="legend-dot tone-hot"></i>верховые матчи</span>
        <span><i class="legend-dot tone-accent"></i>обе забьют</span>
        <span><i class="legend-dot tone-first"></i>гостевая победа</span>
        <span><i class="legend-dot tone-calm"></i>упорные / нечётные</span>
      </div>
      <div class="feature-grid">${cards.join('')}</div>`;
  }

  /* ---------- матчи ---------- */

  function divName(key) { return (DIV_BY_KEY.get(key) || { name: key }).name; }
  function currentDayMatches(key) { return state.day.get(key) || []; }
  function periodMatchesForDivision(key) {
    const current = currentDayMatches(key);
    if (state.matchPeriod === 'day') return current;
    const end = state.date;
    const count = state.matchPeriod === 'week' ? 7 : state.matchPeriod === 'month' ? 30 : null;
    const start = count ? shiftDay(end, -(count - 1)) : null;
    const map = new Map();
    const add = (m, day) => {
      if (!m || map.has(m.id) || !day) return;
      if (day > end) return;
      if (start && day < start) return;
      map.set(m.id, { ...m, day });
    };
    for (const m of current) add(m, state.date);
    for (const m of historyForDivision(key)) add(m, m.day);
    return [...map.values()];
  }
  function filteredMatches() {
    let list = periodMatchesForDivision(state.active);
    if (state.status === 'scheduled') list = list.filter((m) => m.status === 'scheduled');
    else if (state.status !== 'all') list = list.filter((m) => m.status === state.status);
    if (state.team !== 'all') list = list.filter((m) => m.home === state.team || m.away === state.team);
    return [...list].sort((a, b) => {
      if (state.matchPeriod !== 'day') {
        const da = a.day || '', db = b.day || '';
        if (da !== db) return state.sortFresh ? db.localeCompare(da) : da.localeCompare(db);
      }
      const ta = a.timeText || '', tb = b.timeText || '';
      if (!ta && !tb) return 0;
      if (!ta) return 1;
      if (!tb) return -1;
      return state.sortFresh ? tb.localeCompare(ta) : ta.localeCompare(tb);
    });
  }
  function renderTabs() {
    if (!el.tabs) return;
    el.tabs.innerHTML = '';
    for (const div of DIVISIONS) {
      const count = periodMatchesForDivision(div.key).length;
      const btn = document.createElement('button');
      btn.className = 'tab' + (state.active === div.key ? ' active' : '');
      btn.innerHTML = `<span>${div.name}</span><span class="tab-count">${count}</span>`;
      btn.addEventListener('click', () => {
        state.active = div.key;
        state.team = 'all';
        refreshTeamOptions();
        renderTabs(); render(); dispatchDetailLoad();
      });
      el.tabs.appendChild(btn);
    }
  }
  function refreshTeamOptions() {
    if (!el.teamFilter) return;
    const teams = new Set();
    for (const m of currentDayMatches(state.active)) { if (m.home) teams.add(m.home); if (m.away) teams.add(m.away); }
    for (const t of teamRowsForDivision(state.active)) teams.add(t.team);
    const sorted = [...teams].sort((a, b) => a.localeCompare(b, 'ru'));
    el.teamFilter.innerHTML = `<option value="all">Все команды</option>` + sorted.map((t) => `<option value="${escapeAttr(t)}">${escapeHtml(t)}</option>`).join('');
    if (sorted.includes(state.team)) el.teamFilter.value = state.team; else { state.team = 'all'; el.teamFilter.value = 'all'; }
  }
  function logoUrl(value) {
    if (!value) return '';
    const s = String(value).trim();
    const match = s.match(/src\s*=\s*["']([^"']+)["']/i);
    return match ? match[1] : s;
  }
  function teamInitials(name) {
    const words = String(name || '').replace(/\([^)]*\)/g, ' ').replace(/[.,]/g, ' ').split(/\s+/)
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
  function logoFallback(name, hidden = false) {
    return `<span class="team-logo-fallback" aria-hidden="true"${hidden ? ' hidden' : ''} style="--logo-hue:${teamHue(name)}">${escapeHtml(teamInitials(name))}</span>`;
  }
  function logoHtml(m, side) {
    const name = side === 'home' ? m.home : m.away;
    const src = logoUrl(m && m.logos ? m.logos[side] : null);
    const fallback = logoFallback(name);
    if (!src) return fallback;
    return `<img src="${escapeAttr(src)}" alt="" loading="lazy" onload="this.classList.add('logo-loaded');if(this.nextElementSibling)this.nextElementSibling.hidden=true" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.hidden=false">${fallback}`;
  }
  function goalsHtml(m) {
    const goals = Array.isArray(m.goals) ? m.goals.filter((g) => g) : [];
    if (!goals.length) {
      if (m.source === 'history' || m.source === 'extra') {
        return `<div class="goals-empty">${m.loaded ? 'Без шайб' : 'Детали матча не загружены'}</div>`;
      }
      if (!m.loaded) return `<div class="goals-pending"><span class="mini-dot"></span>Детали матча загружаются…</div>`;
      return `<div class="goals-empty">Без шайб</div>`;
    }
    const sorted = [...goals].sort((a, b) => {
      const ta = minToSec(a.clock || a.minutes); const tb = minToSec(b.clock || b.minutes);
      if (ta == null && tb == null) return 0;
      if (ta == null) return 1;
      if (tb == null) return -1;
      return ta - tb;
    });
    const n = sorted.length;
    const word = n === 1 ? 'шайба' : n < 5 ? 'шайбы' : 'шайб';
    return `<div class="goals-list"><span class="goals-list-label">${n} ${word}</span><div class="goals-chips">${sorted.map((g) => {
      const team = (g.isHome === true ? m.home : g.isHome === false ? m.away : '') || g.team || '';
      return `<span class="goal-chip ${g.isHome === false ? 'away' : ''}"><span class="goal-min">${g.period ? `П${g.period} ` : ''}${escapeHtml(g.minutes || '—')}</span><span class="goal-team">${escapeHtml(team)}</span><span class="goal-score">${escapeHtml(g.score || '')}</span></span>`;
    }).join('')}</div></div>`;
  }
  function forecastHtml(m) {
    if (m.source !== 'feed' && m.status === 'finished') return '';
    const model = modelForMatch(m, state.active);
    const p75 = model.pOver[7.5], p65 = model.pOver[6.5];
    return `<div class="match-forecast">
      <div class="forecast-grid">
        <div class="forecast-cell"><span>Ожидаемый тотал</span><b>${model.lam.toFixed(1)}</b></div>
        <div class="forecast-cell"><span>ТБ 7.5</span><b>${pct(p75)}</b></div>
        <div class="forecast-cell"><span>Обе забьют</span><b>${pct(model.pBtts)}</b></div>
        <div class="forecast-cell forecast-outcomes-cell"><span>Исход</span><div class="forecast-outcomes"><b>П1 ${pct(model.home)}</b><b>X ${pct(model.draw)}</b><b>П2 ${pct(model.away)}</b></div></div>
      </div>
      <div class="forecast-odds-row" title="Оценочные коэффициенты с маржой BetBoom 1.80 на равновероятные исходы"><span>Кэф*: П1 <b>${odds(model.home).toFixed(2)}</b> · X <b>${odds(model.draw).toFixed(2)}</b> · П2 <b>${odds(model.away).toFixed(2)}</b></span><span>ТБ 6.5 <b>${odds(p65).toFixed(2)}</b> · ТБ 7.5 <b>${odds(p75).toFixed(2)}</b> · Обе забьют <b>${odds(model.pBtts).toFixed(2)}</b></span></div>
    </div>`;
  }
  function renderMatches() {
    if (!el.matches) return;
    const list = filteredMatches();
    if (!list.length) {
      el.matches.innerHTML = `<div class="empty-note"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg><p>Нет хоккейных матчей за выбранный период в этом дивизионе</p></div>`;
      return;
    }
    el.matches.innerHTML = list.map((m) => {
      const played = m.status === 'finished' || m.status === 'live';
      const homeWin = played && m.homeScore > m.awayScore;
      const awayWin = played && m.awayScore > m.homeScore;
      const statusBadge = m.status === 'live' ? '<span class="match-status live">Live</span>'
        : m.status === 'finished' ? '<span class="match-status finished">Завершён</span>'
          : m.status === 'pending' ? '<span class="match-status pending">Уточняется</span>' : '<span class="match-status scheduled">Предстоит</span>';
      const periodLine = m.periodScore ? `<span class="match-period">Периоды · ${escapeHtml(m.periodScore)}</span>` : '';
      const score = played && m.homeScore != null && m.awayScore != null
        ? `<div class="score"><span class="num ${homeWin ? 'winner' : ''}">${m.homeScore}</span><span class="sep">:</span><span class="num ${awayWin ? 'winner' : ''}">${m.awayScore}</span></div>`
        : `<div class="score"><span class="pending">— : —</span></div>`;
      return `<article class="match${m.status === 'live' ? ' live' : ''}${homeWin ? ' home-win' : awayWin ? ' away-win' : ''}" data-match-id="${m.id}">
        <div class="match-head"><span class="match-time-label">${escapeHtml((state.matchPeriod !== 'day' && m.day ? `${m.day.slice(8, 10)}.${m.day.slice(5, 7)} · ` : '') + (m.timeText || '—'))}</span>${statusBadge}${periodLine}</div>
        <div class="match-body">
          <button type="button" class="team home ${homeWin ? 'winner' : ''}" disabled>${logoHtml(m, 'home')}<span class="team-name">${escapeHtml(m.home || '—')}</span></button>
          ${score}
          <button type="button" class="team away ${awayWin ? 'winner' : ''}" disabled>${logoHtml(m, 'away')}<span class="team-name">${escapeHtml(m.away || '—')}</span></button>
        </div>
        ${m.status !== 'finished' ? forecastHtml(m) : ''}
        ${goalsHtml(m)}
      </article>`;
    }).join('');
  }
  function renderSummary() {
    const all = periodMatchesForDivision(state.active);
    const finished = all.filter((m) => m.status === 'finished').length;
    const live = all.filter((m) => m.status === 'live').length;
    const goals = all.reduce((s, m) => s + (m.homeScore != null && m.awayScore != null ? m.homeScore + m.awayScore : 0), 0);
    const set = (node, v) => { if (node && node.textContent !== String(v)) node.textContent = String(v); };
    set(el.summaryTotal, all.length); set(el.summaryFinished, finished); set(el.summaryLive, live); set(el.summaryGoals, goals);
  }
  function renderUpdateLine() {
    if (!el.updateText) return;
    const p = state.lastUpdate ? new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(state.lastUpdate) : '—';
    const meta = state.historyMeta;
    el.updateText.textContent = `История RHL: ${state.history.length} матчей${meta && meta.days ? ` · ${meta.days} дн.` : ''} · обновлено ${p} МСК${state.snapshot ? ' · снимок' : state.apiLive ? ' · live' : ' · история'}`;
  }
  function updateIntro() {
    if (!el.intro) return;
    if (!state.historyMeta) { el.intro.textContent = `Хоккей RHL · история: ${state.history.length} матчей`; return; }
    const first = state.history.length ? state.history.reduce((a, m) => (!a || String(m.day) < String(a) ? m.day : a), null) : null;
    const last = state.history.length ? state.history.reduce((a, m) => (!a || String(m.day) > String(a) ? m.day : a), null) : null;
    el.intro.textContent = `Хоккей RHL · запечённая история ${state.history.length} матчей${first ? ` (${first} — ${last})` : ''}. Новые завершённые матчи запоминаются в браузере и добавляются к истории.`;
  }

  /* ---------- отчёт ---------- */

  function renderReport() {
    if (!el.reportView) return;
    const divKey = state.active;
    const s = divisionSummary(divKey);
    const teams = teamRowsForDivision(divKey);
    el.reportTitle.textContent = `Отчёт RHL · ${divName(divKey)}`;
    el.reportProgress.textContent = `${s.n} завершённых матчей в истории · ${teams.length} команд${state.date ? ` · выбранный день ${state.date}` : ''}`;
    el.reportTotals.innerHTML = `
      <div class="report-total-item"><b>${s.n}</b><span>матчей</span></div>
      <div class="report-total-item"><b>${s.avgTotal.toFixed(2)}</b><span>ср. тотал</span></div>
      <div class="report-total-item"><b>${pct(s.over[7.5])}</b><span>ТБ 7.5</span></div>
      <div class="report-total-item"><b>${pct(s.btts)}</b><span>обе забьют</span></div>
      <div class="report-total-item"><b>${pct(s.hw)} / ${pct(s.dr)} / ${pct(s.aw)}</b><span>П1 / X / П2</span></div>`;
    const sorted = [...teams].sort((a, b) => b.winRate - a.winRate || b.avgTotal - a.avgTotal);
    el.reportTeams.innerHTML = sorted.slice(0, 24).map((t) => `
      <div class="team-card">
        <div class="team-card-head"><div><div class="team-name">${escapeHtml(t.team)}</div><div class="team-sub">${t.played} матчей · ${t.wins}В · ${t.draws}Н · ${t.losses}П</div></div></div>
        <div class="team-stats">
          <div class="stat"><b>${t.winRate}%</b><span>победы</span></div>
          <div class="stat"><b>${t.avgFor.toFixed(1)}</b><span>заброшено</span></div>
          <div class="stat"><b>${t.avgAgainst.toFixed(1)}</b><span>пропущено</span></div>
          <div class="stat"><b>${t.avgTotal.toFixed(2)}</b><span>тотал/матч</span></div>
          <div class="stat"><b>${t.over75}%</b><span>ТБ 7.5</span></div>
        </div>
      </div>`).join('') || '<div class="empty-note"><p>Нет команд в истории.</p></div>';
    const rows = [...teams].map((t) => ({ ...t, diff: t.gf - t.ga, points: t.wins * 3 + t.draws })).sort((a, b) => b.points - a.points || b.diff - a.diff || b.gf - a.gf);
    el.standingsBody.innerHTML = rows.map((r, i) => `<tr class="${i === 0 ? 'leader' : ''}"><td class="st-pos">${i + 1}</td><td class="st-team">${escapeHtml(r.team)}</td><td>${r.played}</td><td>${r.wins}</td><td>${r.draws}</td><td>${r.losses}</td><td>${r.gf}</td><td>${r.ga}</td><td>${r.diff > 0 ? '+' : ''}${r.diff}</td><td class="st-points"><b>${r.points}</b></td></tr>`).join('');
    const upcoming = (currentDayMatches(divKey) || []).find((m) => m.status === 'scheduled' || m.status === 'live');
    if (upcoming) {
      const model = modelForMatch(upcoming, divKey);
      el.recommendation.innerHTML = `<h3>Ближайший матч</h3><p><b>${escapeHtml(upcoming.home)} — ${escapeHtml(upcoming.away)}</b>${upcoming.timeText ? ` · ${escapeHtml(upcoming.timeText)}` : ''}</p><p>Модель RHL: ожидаемый тотал <b>${model.lam.toFixed(1)}</b>, ТБ 7.5 — <b>${pct(model.pOver[7.5])}</b>, обе забьют — <b>${pct(model.pBtts)}</b>.</p><p>П1 ${pct(model.home)} · X ${pct(model.draw)} · П2 ${pct(model.away)}. Оценка по истории дивизиона, не гарантия.</p>`;
    } else {
      el.recommendation.innerHTML = `<h3>Ближайший матч</h3><p>На выбранный день ${escapeHtml(state.date)} нет предстоящих матчей в этом дивизионе.</p>`;
    }
    const allRows = historyWithDayForActive();
    el.featureSummary.innerHTML = `<h3>Особенности дивизиона за всё время</h3><table class="sim-table"><thead><tr><th>Особенность</th><th>Доля</th><th>Матчей</th></tr></thead><tbody>${FEATURES.map((f) => { const st = featureRate(allRows, f); return `<tr><td>${f.title}</td><td><b>${st.rate == null ? '—' : pct(st.rate)}</b></td><td>${st.passed}/${st.total}</td></tr>`; }).join('')}</tbody></table>`;
    el.historyBox.innerHTML = `<h3>Запечённая история</h3><p>В файле <code>data/hockey-history.json</code>: <b>${state.bakedIds.size}</b> матчей${state.historyMeta && state.historyMeta.days ? ` · ${state.historyMeta.days} дней` : ''}.</p><p>Новые завершённые матчи сохраняются в этом браузере и добавляются к истории: <b>${state.extra.length}</b>.</p><p class="express-note">RHL — виртуальный хоккей. Тоталы и вероятности — оценка по истории; ставки связаны с риском.</p>`;
  }

  /* ---------- сигналы ---------- */

  function renderHockeySignals() {
    if (!el.signalsList) return;
    const divKey = state.active;
    const sum = divisionSummary(divKey);
    const results = [];
    for (const m of (currentDayMatches(divKey) || [])) {
      if (m.status === 'finished' || m.status === 'pending' || !m.home || !m.away) continue;
      const model = modelForMatch(m, divKey);
      const candidates = [
        ...[5.5, 6.5, 7.5, 8.5, 9.5].map((l) => ({ key: `o${l}`, label: `ТБ ${l}`, prob: model.pOver[l], base: sum.over[l], tone: 'hot' })),
        { key: 'btts', label: 'Обе забьют', prob: model.pBtts, base: sum.btts, tone: 'accent' },
        { key: 'home', label: 'Победа хозяев', prob: model.home, base: sum.hw, tone: 'first' },
        { key: 'away', label: 'Победа гостей', prob: model.away, base: sum.aw, tone: 'first' },
      ];
      for (const c of candidates) {
        if (!(c.prob > 0 && c.prob < 1) || !(c.base > 0)) continue;
        const pp = (c.prob - c.base) * 100;
        const ev = (c.prob / c.base - 1) * 100;
        if (!(ev > 0)) continue;
        results.push({ m, c, pp, ev, fair: 1 / c.prob, odds: 1 / c.prob / ODDS_MARGIN });
      }
    }
    results.sort((a, b) => (b.ev - a.ev) || (b.pp - a.pp));
    const liveCount = results.filter((r) => r.m.status === 'live').length;
    if (el.signalsSummary) el.signalsSummary.textContent = results.length
      ? `${liveCount ? 'LIVE · ' : ''}${results.length} сигналов · ${divName(divKey)} · модель к исторической частоте, не реальная линия BetBoom`
      : `Модельных сигналов с положительным перевесом пока нет · ${divName(divKey)}`;
    if (!results.length) {
      el.signalsList.innerHTML = `<div class="empty-note"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 18V9m5 9V5m5 13v-7m5 7V8" stroke-linecap="round"/></svg><p>Нет активных сигналов. Проверьте ближайшие матчи или обновите данные.</p></div>`;
      return;
    }
    el.signalsList.innerHTML = results.slice(0, 60).map(({ m, c, pp, ev, fair, odds }) => `
      <article class="feature-card signal-card tone-${c.tone}">
        <div class="signal-head">
          <span class="match-time-label">${escapeHtml(m.timeText || '—')}</span>
          ${m.status === 'live' ? '<span class="match-status live">LIVE</span>' : '<span class="match-status scheduled">Предстоит</span>'}
          <span class="signal-label">${escapeHtml(c.label)}</span>
        </div>
        <div class="signal-teams">${escapeHtml(m.home)} — ${escapeHtml(m.away)}</div>
        <div class="signal-metrics">
          <span>P <b>${pct(c.prob)}</b></span>
          <span>Fair <b>${fair.toFixed(2)}</b></span>
          <span>Кэф* <b>${odds.toFixed(2)}</b></span>
          <span>Перевес <b class="${pp >= 0 ? 'plus' : 'minus'}">${pp >= 0 ? '+' : ''}${pp.toFixed(1)} п.п.</b></span>
          <span>EV <b class="${ev >= 0 ? 'plus' : 'minus'}">${ev >= 0 ? '+' : ''}${ev.toFixed(1)}%</b></span>
        </div>
      </article>`).join('');
  }

  /* ---------- общий рендер ---------- */

  function scheduleRender() {
    if (state.renderScheduled) return;
    state.renderScheduled = true;
    setTimeout(() => { state.renderScheduled = false; render(); }, 60);
  }
  function render() {
    if (!state.view) return;
    renderSummary();
    renderTabs();
    if (el.signalsView) el.signalsView.hidden = true;
    if (state.view === 'matches') {
      el.matches.hidden = false; el.featuresView.hidden = true; el.reportView.hidden = true;
      el.matches.style.display = '';
      renderMatches();
    } else if (state.view === 'features') {
      el.matches.hidden = true; el.matches.style.display = 'none';
      el.featuresView.hidden = false; el.reportView.hidden = true;
      renderFeatures();
    } else if (state.view === 'signals') {
      el.matches.hidden = true; el.matches.style.display = 'none';
      el.featuresView.hidden = true; el.reportView.hidden = true;
      if (el.signalsView) el.signalsView.hidden = false;
      renderHockeySignals();
    } else {
      el.matches.hidden = true; el.matches.style.display = 'none';
      el.featuresView.hidden = true; el.reportView.hidden = false;
      renderReport();
    }
    renderUpdateLine();
  }

  /* ---------- вкладки и фильтры ---------- */

  function setView(view) {
    state.view = view;
    el.viewTabs.forEach((b) => { const active = b.dataset.hkView === view; b.classList.toggle('active', active); b.setAttribute('aria-selected', active ? 'true' : 'false'); });
    render();
  }
  function bindControls() {
    el.viewTabs.forEach((b) => b.addEventListener('click', () => setView(b.dataset.hkView)));
    el.statusChips.forEach((b) => b.addEventListener('click', () => { state.status = b.dataset.hkStatus; el.statusChips.forEach((x) => x.classList.toggle('active', x === b)); render(); }));
    el.teamFilter.addEventListener('change', () => { state.team = el.teamFilter.value; render(); });
    if (el.matchPeriod) el.matchPeriod.addEventListener('change', () => { state.matchPeriod = el.matchPeriod.value; render(); });
    el.sortToggle.addEventListener('click', () => { state.sortFresh = !state.sortFresh; el.sortToggle.textContent = state.sortFresh ? 'Сначала свежие' : 'Сначала старые'; render(); });
    if (el.datePicker) el.datePicker.addEventListener('change', () => {
      if (!document.body.classList.contains('hockey-mode')) return;
      state.date = el.datePicker.value || moscowDate();
      loadDay(state.date);
    });
    if (el.refresh) el.refresh.addEventListener('click', () => {
      if (!document.body.classList.contains('hockey-mode')) return;
      loadDay(state.date);
    });
    el.featureTables.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-hk-feature-period]');
      if (!btn) return;
      state.featurePeriod = btn.dataset.hkFeaturePeriod;
      renderFeatures();
    });
  }

  /* ---------- переключение вкладок спорта ---------- */

  function setSport(sport) {
    const hockey = sport === 'hockey';
    const wasHockey = document.body.classList.contains('hockey-mode');
    if (hockey && !wasHockey && el.datePicker) state.footballDate = el.datePicker.value;
    document.body.classList.toggle('hockey-mode', hockey);
    if (hockey) {
      if (el.datePicker) el.datePicker.value = state.date || moscowDate();
    } else if (el.datePicker) {
      if (state.footballDate) el.datePicker.value = state.footballDate;
    }
    document.querySelectorAll('.sport-tab').forEach((b) => { const active = b.dataset.sport === sport; b.classList.toggle('active', active); b.setAttribute('aria-selected', active ? 'true' : 'false'); });
    const footballView = document.getElementById('football-view');
    if (footballView) footballView.hidden = hockey;
    if (el.view) el.view.hidden = !hockey;
    if (el.brandSub) el.brandSub.textContent = hockey ? 'Хоккей RHL · 7 дивизионов' : '5×5 BudnesLiga · A · B · C · D · E · F';
    if (hockey) bootHockey();
  }

  async function fetchHockeyFeed(day) {
    try {
      const res = await fetch(`/api/divisions?date=${encodeURIComponent(day)}&sport=hockey`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data && DIVISIONS.some((d) => Array.isArray(data[d.key]))) return { data, api: true };
      }
    } catch { /* fallback */ }
    const snap = await fetch(`data/snapshot-${day}.json`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (snap && snap.matches && DIVISIONS.some((d) => Array.isArray(snap.matches[d.key]))) return { data: snap.matches, api: false };
    return null;
  }
  async function syncMissedHockeyDays() {
    if (!state.bakedLastDay) return;
    let day = moscowDate();
    let guard = 0;
    while (day > state.bakedLastDay && guard < 30) {
      const feed = await fetchHockeyFeed(day);
      if (!feed) break;
      for (const div of DIVISIONS) {
        const arr = Array.isArray(feed.data[div.key]) ? feed.data[div.key] : [];
        for (const raw of arr) {
          const m = normalizeFeedMatch(raw, div.key, day);
          if (m.status === 'finished' && m.homeScore != null && m.awayScore != null) rememberFinished(m);
        }
      }
      day = shiftDay(day, -1);
      guard += 1;
    }
  }
  async function bootHockey() {
    if (!state.initialized) {
      state.initialized = true;
      state.date = moscowDate();
      if (el.datePicker) el.datePicker.value = state.date;
      bindControls();
      await loadHistory();
      await syncMissedHockeyDays();
      await loadDay(state.date);
      setInterval(() => { if (document.body.classList.contains('hockey-mode') && state.apiLive) refreshLiveOnly(); }, 12000);
    } else {
      render();
    }
  }

  window.addEventListener('antibet:hockey-snapshot', (ev) => {
    const date = ev && ev.detail && ev.detail.date;
    if (!date) return;
    state.date = date;
    if (el.datePicker) el.datePicker.value = date;
    loadDay(date);
  });

  document.addEventListener('DOMContentLoaded', () => {
    el.sportTabs.forEach((b) => b.addEventListener('click', () => setSport(b.dataset.sport)));
  });
  if (document.readyState !== 'loading') {
    el.sportTabs.forEach((b) => b.addEventListener('click', () => setSport(b.dataset.sport)));
  }

  window.antibetExportCurrentHockeyMatches = () => {
    try {
      const result = [];
      const seen = new Set();
      if (state.day) {
        for (const arr of state.day.values()) {
          for (const m of arr || []) {
            if (m && m.id != null && !seen.has(m.id)) {
              seen.add(m.id);
              result.push(m);
            }
          }
        }
      }
      return result;
    } catch { return []; }
  };
})();
