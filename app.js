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
  loaderDelayMs: 1_200,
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
  timer: null,
  loadGeneration: 0, // инкрементируется при смене даты — старый цикл прекращается
  snapshot: null, // { date, divisions, at } — замороженный снимок, явно помеченный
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
};

/* ---------- Сетевые функции (локальный сервер) ---------- */

async function fetchDivisions(date) {
  const res = await fetch(`/api/divisions?date=${encodeURIComponent(date)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // { a: [match], b: [...], d: [...], e: [...] }
}

async function fetchMatchInfo(matchId) {
  const res = await fetch(`/api/match/${matchId}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json(); // { gameInfo, events, goals } | null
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

/* ---------- Сортировка: свежие снизу/сверху — по времени старта ---------- */

function sortMatchesInPlace(matches) {
  matches.sort((a, b) => {
    const ta = a.timeText || '';
    const tb = b.timeText || '';
    if (ta === '' && tb === '') return 0;
    if (ta === '') return 1; // неизвестные — внизу
    if (tb === '') return -1;
    return tb.localeCompare(ta); // свежие сверху
  });
}

/* ---------- Рендер матчей ---------- */

function renderMatches() {
  const entry = state.divisions.get(state.activeDivision);
  const matches = entry ? entry.matches : [];
  sortMatchesInPlace(matches);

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

  els.matches.innerHTML = '';
  for (const m of matches) {
    const card = document.createElement('article');
    card.className = 'match' + (m.status === 'live' ? ' live' : '') + (m.loaded ? '' : ' is-loading');

    // --- заголовок карточки: время, статус, таймы ---
    const statusBadge = m.status === 'live' ? '<span class="match-status live">Live</span>'
      : m.status === 'finished' ? '<span class="match-status finished">Завершён</span>'
        : '<span class="match-status scheduled">Предстоит</span>';

    const periodLine = m.periodScore
      ? `<span class="match-period">Таймы · ${escapeHtml(m.periodScore)}</span>`
      : '';

    const head = `
      <div class="match-head">
        <span class="match-time-label">${escapeHtml(m.timeText || '—')}</span>
        ${statusBadge}
        ${periodLine}
      </div>`;

    // --- тело: команды и счёт ---
    const score = m.homeScore !== null && m.awayScore !== null
      ? `<div class="score"><span class="num">${m.homeScore}</span><span class="sep">:</span><span class="num">${m.awayScore}</span></div>`
      : `<div class="score"><span class="pending">— : —</span></div>`;

    const body = `
      <div class="match-body">
        <div class="team home">${teamLogo(m, 'home')}<span class="team-name">${escapeHtml(m.home || '—')}</span></div>
        ${score}
        <div class="team away">${teamLogo(m, 'away')}<span class="team-name">${escapeHtml(m.away || '—')}</span></div>
      </div>`;

    // --- голы в раскрытом виде ---
    let goalsBlock = '';
    if (m.loaded) {
      if (m.goals && m.goals.length) {
        goalsBlock = `
          <div class="goals-list">
            <span class="goals-list-label">${m.goals.length} ${plural(m.goals.length, 'гол', 'гола', 'голов')}</span>
            <div class="goals-chips">
              ${m.goals.map((g) => goalChip(g, m)).join('')}
            </div>
          </div>`;
      } else {
        goalsBlock = `<div class="goals-empty">Голов пока нет</div>`;
      }
    } else {
      goalsBlock = `<div class="goals-pending"><span class="mini-dot"></span>Детали матча загружаются…</div>`;
    }

    // --- счёт по таймам / итог ---
    card.innerHTML = `${head}${body}${goalsBlock}`;
    els.matches.appendChild(card);
  }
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
  renderMatches();
  renderSummary();
}

/* ---------- Загрузка списка матчей ---------- */

async function loadList() {
  state.listLoaded = true;
  state.loading = true;
  renderStatus('Загружаю перечень матчей…', 'loading');
  els.refreshBtn.classList.add('spinning');

  try {
    const data = await fetchDivisions(state.date);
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

  renderTabs();
  renderMatches();
  renderSummary();
  els.refreshBtn.classList.remove('spinning');
  state.loading = false;
  state.lastUpdate = new Date();
}

/* ---------- Фоновая загрузка деталей ----------
   По одному матчу за раз, по одному за раз с задержкой —
   ровно так, как человек смотрит матч за матчем. */

async function loadDetailsInBackground() {
  const gen = ++state.loadGeneration;
  const all = collectAllMatches().filter((m) => !m.loaded || m.status === 'live');
  // сначала активный дивизион
  const act = all.filter((m) => m.division === state.activeDivision);
  const others = all.filter((m) => m.division !== state.activeDivision);
  const order = [...act, ...others];

  const total = order.length;
  let done = 0;
  for (const m of order) {
    if (state.loadGeneration !== gen) return;
    await ensureMatchLoaded(m, { force: m.status === 'live' });
    if (state.loadGeneration !== gen) return;
    done += 1;
    renderStatus(`Загружаю свежие данные… ${done}/${total}`, 'loading');
    if (m.loaded) {
      // небольшое паузирование между запросами — как у живого человека
      await new Promise((r) => setTimeout(r, CONFIG.loaderDelayMs));
    }
  }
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
  if (snapAt) {
    renderStatus(`Снимок за ${state.snapshot.date} (${snapAt}) · сервер недоступен — показаны замороженные данные · детали ${loaded}/${total}`, 'error');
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

function init() {
  els.datePicker.value = state.date;
  els.datePicker.max = moscowDateInputValue();

  tickClock();
  setInterval(tickClock, 1000);

  els.datePicker.addEventListener('change', () => {
    state.date = els.datePicker.value || state.date;
    state.divisions.clear();
    state.listLoaded = false;
    state.loadGeneration++;
    loadAll();
  });

  els.refreshBtn.addEventListener('click', () => {
    if (!state.loading) loadAll();
  });

  startAutoRefresh();
  loadList().then(() => loadDetailsInBackground());
}

init();
