'use strict';

/* ============================================================
   Antibet — живой дашборд 5×5 BudnesLiga
   Данные: локальный сервер (прокси Big Sports API)
   ============================================================ */

const CONFIG = {
  divisions: [
    { key: 'a', name: 'Дивизион A', short: 'A' },
    { key: 'b', name: 'Дивизион B', short: 'B' },
    { key: 'd', name: 'Дивизион D', short: 'D' },
    { key: 'e', name: 'Дивизион E', short: 'E' },
  ],
  pollMs: 15000,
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
  lastUpdate: null,
  timer: null,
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
  modal: $('#modal'),
  modalContent: $('#modal-content'),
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

  els.sumTotal.textContent = all.length;
  els.sumFinished.textContent = finished;
  els.sumLive.textContent = live;
  els.sumGoals.textContent = goals;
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

/* ---------- Рендер матчей ---------- */

function renderMatches() {
  const entry = state.divisions.get(state.activeDivision);
  const matches = entry ? entry.matches : [];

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
    card.className = 'match' + (m.status === 'live' ? ' live' : '');
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `${m.home} против ${m.away}`);

    const statusBadge = m.status === 'live' ? '<span class="match-status live">Live</span>'
      : m.status === 'finished' ? '<span class="match-status finished">Завершён</span>'
        : '<span class="match-status scheduled">Предстоит</span>';

    const score = m.homeScore !== null && m.awayScore !== null
      ? `<span class="num">${m.homeScore}</span><span class="sep">:</span><span class="num">${m.awayScore}</span>`
      : `<span class="pending">— : —</span>`;

    card.innerHTML = `
      <div class="match-time">
        <span class="time">${escapeHtml(m.timeText || '—')}</span>
        ${statusBadge}
      </div>
      <div class="match-body">
        <div class="team home">${teamLogo(m, 'home')}<span class="team-name">${escapeHtml(m.home || '—')}</span></div>
        <div class="score">${score}</div>
        <div class="team away">${teamLogo(m, 'away')}<span class="team-name">${escapeHtml(m.away || '—')}</span></div>
      </div>
    `;

    const open = () => openModal(m);
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    els.matches.appendChild(card);
  }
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

/* ---------- Модалка матча ---------- */

function openModal(m) {
  const goalsBlock = m.goals && m.goals.length
    ? `<div class="goals-timeline">${m.goals.map((g) => goalRow(g, m)).join('')}</div>`
    : `<div class="empty-note" style="margin-top:14px">Голов пока нет</div>`;

  const eventsBlock = m.events && m.events.length
    ? `<div class="event-log"><h3>Ход матча</h3>${m.events.map((e) => eventRow(e)).join('')}</div>`
    : '';

  els.modalContent.innerHTML = `
    <div class="modal-kicker">${escapeHtml(divNameOf(m))} · ${escapeHtml(m.timeText || '')} · МСК</div>
    <div class="modal-title-block">
      <div class="team home">${teamLogo(m, 'home')}<span class="team-name">${escapeHtml(m.home || '—')}</span></div>
      <div class="modal-score">
        ${m.homeScore !== null && m.awayScore !== null ? `<span>${m.homeScore}</span><span class="sep"> : </span><span>${m.awayScore}</span>` : '<span class="sep">— : —</span>'}
      </div>
      <div class="team away">${teamLogo(m, 'away')}<span class="team-name">${escapeHtml(m.away || '—')}</span></div>
    </div>
    ${m.periodScore ? `<div class="modal-period">По таймам (1 · 2): ${escapeHtml(m.periodScore)}</div>` : ''}
    <h3 style="font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;color:var(--text-dim);margin:0 0 8px">Голы</h3>
    ${goalsBlock}
    ${eventsBlock}
  `;

  els.modal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function divNameOf(m) {
  const div = CONFIG.divisions.find((d) => d.key === m.division);
  return div ? div.name : '';
}

function goalRow(g, m) {
  const label = g.team || (g.isHome ? m.home : m.away) || '';
  const iconGoal = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 3.4 2.6 5.9 6.4.7-4.7 4.2 1.3 6.3L12 17.9l-5.7 3.3 1.3-6.3-4.7-4.2 6.4-.7L12 5.4z"/></svg>`;
  return `
    <div class="goal-row">
      <span class="goal-min">${escapeHtml(g.minutes || '—')}</span>
      <div class="goal-team">${iconGoal}<span>${escapeHtml(label)}</span></div>
      <span class="goal-score">${escapeHtml(g.score || '—')}</span>
    </div>
  `;
}

function eventRow(e) {
  const name = e.e_name || e.name || '';
  const time = e.timeevent || (e.params && e.params.timeevent) || '';
  const isGoal = e.event_id === 13;
  return `<div class="event-row${isGoal ? ' is-goal' : ''}"><span class="et">${escapeHtml(time || '—')}</span><span class="en">${escapeHtml(name)}</span></div>`;
}

function closeModal() {
  els.modal.hidden = true;
  document.body.style.overflow = '';
}

function initModal() {
  els.modal.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.modal.hidden) closeModal();
  });
}

/* ---------- Загрузка ---------- */

async function loadAll() {
  state.loading = true;
  renderStatus('Загружаю данные Big Sports…', 'loading');
  els.refreshBtn.classList.add('spinning');

  let errors = [];

  try {
    const data = await fetchDivisions(state.date);
    for (const div of CONFIG.divisions) {
      const list = Array.isArray(data[div.key]) ? data[div.key] : [];
      const matches = list.map((raw) => ({
        id: raw.id,
        title: raw.title || '',
        division: div.key,
        ...parseTitle(raw.title || ''),
        homeScore: typeof raw.homeScore === 'number' ? raw.homeScore : null,
        awayScore: typeof raw.awayScore === 'number' ? raw.awayScore : null,
        seasonId: raw.seasonId || null,
        loaded: false,
        events: [],
        goals: [],
        status: 'scheduled',
        periodScore: null,
        timeText: null,
        logos: { home: null, away: null },
      }));
      state.divisions.set(div.key, { division: div, matches });
    }
  } catch (err) {
    errors.push(err.message);
    for (const div of CONFIG.divisions) {
      state.divisions.set(div.key, { division: div, matches: [] });
    }
  }

  const allMatches = collectAllMatches();
  renderTabs();
  renderMatches();
  renderSummary();

  // Загружаем детали матча с ограниченной параллельностью
  const concurrency = 5;
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(allMatches.length, 1)) }, async () => {
    while (i < allMatches.length) {
      const idx = i++;
      const m = allMatches[idx];
      try {
        const data = await fetchMatchInfo(m.id);
        if (data) applyMatchData(m, data);
      } catch (err) {
        // матч без данных оставляем как есть
      }
      renderMatches();
      renderSummary();
      renderTabs();
    }
  });
  await Promise.all(workers);

  state.loading = false;
  state.lastUpdate = new Date();
  els.refreshBtn.classList.remove('spinning');

  const finished = collectAllMatches().filter((m) => m.status === 'finished');
  const live = collectAllMatches().filter((m) => m.status === 'live');

  if (errors.length) {
    renderStatus(`Ошибка загрузки перечня матчей: ${errors.join('; ')}`, 'error');
  } else {
    const parts = [];
    if (live.length) parts.push(`${live.length} в лайве`);
    if (finished.length) parts.push(`${finished.length} завершено`);
    renderStatus(`Обновлено ${timeNow()} · ${parts.join(' · ')}`, '');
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
    loadAll();
  });

  els.refreshBtn.addEventListener('click', () => {
    if (!state.loading) loadAll();
  });

  // сортировка: свежие матчи сверху
  sortMatches();

  initModal();
  startAutoRefresh();
  loadAll();
}

function sortMatches() {
  for (const entry of state.divisions.values()) {
    if (Array.isArray(entry.matches)) {
      entry.matches.sort((a, b) => {
        const ta = (a.timeText || '00:00');
        const tb = (b.timeText || '00:00');
        return tb.localeCompare(ta);
      });
    }
  }
}

init();
