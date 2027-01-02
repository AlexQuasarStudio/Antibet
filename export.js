'use strict';

/* ============================================================
   Antibet — экспорт всех данных для анализа LLM (GPT-6.3 Astra).
   Собирает запечённые истории футбола и хоккея + локальные
   добранные матчи + сводки + заготовку под модель линии BetBoom.
   ============================================================ */

(function initExport() {
  const TeamNames = window.TeamNames || { normalizeMatch: (match) => match };
  const FOOTBALL_HISTORY = 'data/history.json';
  const HOCKEY_HISTORY = 'data/hockey-history.json';
  const BETBOOM_MODEL = 'data/betboom-model.json';
  const FOOTBALL_DIVISIONS = ['a', 'b', 'c', 'd', 'e', 'f'];
  const HOCKEY_DIVISIONS = ['rhl_c1', 'rhl_c2', 'rhl_c3', 'rhl_w1', 'rhl_w2', 'rhl_e1', 'rhl_e2'];
  const FOOTBALL_EXTRA_KEY = 'antibet_football_extra_v1';
  const HOCKEY_EXTRA_KEY = 'antibet_hockey_extra_v2';
  const btn = document.getElementById('export-btn');
  const toast = document.getElementById('export-toast');
  if (!btn) return;

  function activeSport() {
    try {
      return document.body && document.body.classList && document.body.classList.contains('hockey-mode') ? 'hockey' : 'football';
    } catch { return 'football'; }
  }

  function selectedSport(override) {
    return override === 'hockey' || override === 'football' ? override : activeSport();
  }

  function readExtra(key) {
    try {
      const raw = localStorage.getItem(key);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  function matchDetailScore(m) {
    if (!m) return -1;
    const goals = Array.isArray(m.goals) ? m.goals.length : 0;
    const events = Array.isArray(m.events) ? m.events.length : 0;
    return (m.loaded === true ? 1000000 : 0) + goals * 1000 + events;
  }

  function mergeMatches(base, extra) {
    const map = new Map();
    for (const m of (Array.isArray(base) ? base : [])) {
      if (m && m.id != null) map.set(m.id, m);
    }
    let extraCount = 0;
    for (const m of (Array.isArray(extra) ? extra : [])) {
      if (!m || m.id == null) continue;
      const cur = map.get(m.id);
      if (!cur) {
        map.set(m.id, m);
        extraCount += 1;
      } else if (matchDetailScore(m) > matchDetailScore(cur)) {
        // Локально догруженные детали важнее старой записи истории без голов/событий.
        map.set(m.id, { ...cur, ...m });
        extraCount += 1;
      }
    }
    return { matches: [...map.values()], extraCount };
  }

  function detailCoverage(matches) {
    const list = (Array.isArray(matches) ? matches : []).filter(Boolean);
    const goals = list.reduce((sum, m) => sum + (Array.isArray(m.goals) ? m.goals.length : 0), 0);
    const events = list.reduce((sum, m) => sum + (Array.isArray(m.events) ? m.events.length : 0), 0);
    const detailed = list.filter((m) => m.loaded === true || (Array.isArray(m.goals) && m.goals.length) || (Array.isArray(m.events) && m.events.length)).length;
    const withGoals = list.filter((m) => Array.isArray(m.goals) && m.goals.length).length;
    const withEvents = list.filter((m) => Array.isArray(m.events) && m.events.length).length;
    return {
      matches: list.length,
      detailed_matches: detailed,
      matches_with_goals: withGoals,
      matches_with_events: withEvents,
      goals_total: goals,
      events_total: events,
      detailed_pct: list.length ? ratioPct(detailed, list.length) : null,
    };
  }

  function pct(v) { return Math.round(v * 1000) / 10; }
  function ratioPct(part, total) { return total ? pct(part / total) : null; }

  function periodScoresOf(m) {
    const out = [];
    const text = String(m && m.periodScore || '').trim();
    if (!text) return out;
    for (const token of text.split(/\s+/)) {
      const match = token.match(/^(\d+)-(\d+)$/);
      if (match) out.push([Number(match[1]), Number(match[2])]);
    }
    return out;
  }
  function clockSeconds(v) {
    const m = String(v || '').match(/(\d+):(\d+)(?::(\d+))?/);
    if (!m) return null;
    return m[3] !== undefined ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : (+m[1]) * 60 + (+m[2]);
  }
  function firstGoalOf(m) {
    const goals = Array.isArray(m && m.goals) ? m.goals.filter((g) => g) : [];
    if (!goals.length) return null;
    return [...goals].sort((a, b) => {
      const ta = clockSeconds(a.clock || a.minutes);
      const tb = clockSeconds(b.clock || b.minutes);
      if (ta == null && tb == null) return 0;
      if (ta == null) return 1;
      if (tb == null) return -1;
      return ta - tb;
    })[0];
  }
  function hockeyGoalStats(matches) {
    const list = (matches || []).filter((m) => m && m.homeScore != null && m.awayScore != null);
    const detailed = list.filter((m) => m.loaded === true || (Array.isArray(m.goals) && m.goals.length));
    const withGoal = detailed.filter((m) => firstGoalOf(m));
    const withPeriods = detailed.filter((m) => periodScoresOf(m).length >= 1);
    let firstHome = 0, firstAway = 0, early5 = 0, firstSecSum = 0, firstSecN = 0;
    for (const m of withGoal) {
      const g = firstGoalOf(m);
      if (g.isHome === true) firstHome += 1; else if (g.isHome === false) firstAway += 1;
      const sec = clockSeconds(g.minutes);
      if (sec != null) { firstSecSum += sec; firstSecN += 1; if (sec <= 300) early5 += 1; }
    }
    let homeLead = 0, awayLead = 0, drawLead = 0, homeComeback = 0, awayComeback = 0;
    const periodTotals = [0, 0, 0];
    for (const m of withPeriods) {
      const p1 = periodScoresOf(m)[0];
      if (!p1) continue;
      if (p1[0] > p1[1]) homeLead += 1; else if (p1[1] > p1[0]) awayLead += 1; else drawLead += 1;
      if (m.homeScore > m.awayScore && p1[0] < p1[1]) homeComeback += 1;
      if (m.awayScore > m.homeScore && p1[0] > p1[1]) awayComeback += 1;
      periodScoresOf(m).slice(0, 3).forEach((p, i) => { periodTotals[i] += p[0] + p[1]; });
    }
    const pTotal = periodTotals.reduce((a, b) => a + b, 0);
    return {
      coverage: {
        detailed_matches: detailed.length,
        total_matches: list.length,
        detailed_pct: ratioPct(detailed.length, list.length),
      },
      first_goal: {
        sample: withGoal.length,
        home_first_pct: ratioPct(firstHome, withGoal.length),
        away_first_pct: ratioPct(firstAway, withGoal.length),
        avg_minute: firstSecN ? Math.round((firstSecSum / firstSecN / 60) * 100) / 100 : null,
        first_5min_pct: ratioPct(early5, firstSecN),
      },
      first_period: {
        sample: withPeriods.length,
        home_lead_pct: ratioPct(homeLead, withPeriods.length),
        away_lead_pct: ratioPct(awayLead, withPeriods.length),
        draw_pct: ratioPct(drawLead, withPeriods.length),
      },
      comeback_after_first_period: {
        sample: withPeriods.length,
        home_comeback_wins_pct: ratioPct(homeComeback, withPeriods.length),
        away_comeback_wins_pct: ratioPct(awayComeback, withPeriods.length),
        total_comeback_wins_pct: ratioPct(homeComeback + awayComeback, withPeriods.length),
      },
      goals_by_period: {
        sample: withPeriods.length,
        p1_avg: withPeriods.length ? Math.round((periodTotals[0] / withPeriods.length) * 100) / 100 : null,
        p2_avg: withPeriods.length ? Math.round((periodTotals[1] / withPeriods.length) * 100) / 100 : null,
        p3_avg: withPeriods.length ? Math.round((periodTotals[2] / withPeriods.length) * 100) / 100 : null,
        p1_share_pct: ratioPct(periodTotals[0], pTotal),
        p2_share_pct: ratioPct(periodTotals[1], pTotal),
        p3_share_pct: ratioPct(periodTotals[2], pTotal),
      },
    };
  }

  function summarize(matches, sport) {
    const list = matches.filter((m) => m && m.homeScore != null && m.awayScore != null);
    const n = list.length;
    const days = [...new Set(list.map((m) => m.day).filter(Boolean))].sort();
    const lines = [4.5, 5.5, 6.5, 7.5, 8.5, 9.5, 10.5];
    const over = Object.fromEntries(lines.map((l) => [String(l), 0]));
    const sum = { goals: 0, homeWins: 0, draws: 0, awayWins: 0, btts: 0, homeGoals: 0, awayGoals: 0 };
    const byDivision = {};
    for (const m of list) {
      const d = byDivision[m.division || 'unknown'] || (byDivision[m.division || 'unknown'] = { n: 0, goals: 0, over: Object.fromEntries(lines.map((l) => [String(l), 0])), homeWins: 0, draws: 0, awayWins: 0, btts: 0 });
      const total = m.homeScore + m.awayScore;
      sum.goals += total; sum.homeGoals += m.homeScore; sum.awayGoals += m.awayScore;
      d.n++; d.goals += total;
      const homeWin = m.homeScore > m.awayScore, draw = m.homeScore === m.awayScore, awayWin = m.awayScore > m.homeScore;
      if (homeWin) { sum.homeWins++; d.homeWins++; } else if (draw) { sum.draws++; d.draws++; } else { sum.awayWins++; d.awayWins++; }
      if (m.homeScore > 0 && m.awayScore > 0) { sum.btts++; d.btts++; }
      for (const l of lines) if (total > l) { over[String(l)]++; d.over[String(l)]++; }
    }
    const rate = (x) => n ? pct(x / n) : 0;
    const divOut = Object.fromEntries(Object.entries(byDivision).map(([k, d]) => [k, {
      matches: d.n,
      avg_total: d.n ? Math.round((d.goals / d.n) * 100) / 100 : 0,
      outcomes_pct: { home: rate(d.homeWins), draw: rate(d.draws), away: rate(d.awayWins) },
      btts_pct: pct(d.n ? d.btts / d.n : 0),
      over_pct: Object.fromEntries(lines.map((l) => [String(l), pct(d.n ? d.over[String(l)] / d.n : 0)])),
    }]));
    return {
      sport,
      matches: n,
      days: days.length,
      date_range: days.length ? [days[0], days[days.length - 1]] : null,
      avg_total: n ? Math.round((sum.goals / n) * 100) / 100 : 0,
      avg_home_goals: n ? Math.round((sum.homeGoals / n) * 100) / 100 : 0,
      avg_away_goals: n ? Math.round((sum.awayGoals / n) * 100) / 100 : 0,
      outcomes_pct: { home: rate(sum.homeWins), draw: rate(sum.draws), away: rate(sum.awayWins), no_draw: rate(sum.homeWins + sum.awayWins) },
      btts_pct: rate(sum.btts),
      over_pct: Object.fromEntries(lines.map((l) => [String(l), rate(over[String(l)])])),
      under_pct: Object.fromEntries(lines.map((l) => [String(l), n ? pct(1 - over[String(l)] / n) : 0])),
      ...(sport === 'hockey' ? { goal_stats: hockeyGoalStats(list) } : {}),
      by_division: divOut,
    };
  }


  function shiftIsoDay(day, delta) {
    const d = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return day;
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }

  function aggregatePeriods(matches, sport) {
    const list = (matches || []).filter((m) => m && m.homeScore != null && m.awayScore != null && m.day);
    const days = [...new Set(list.map((m) => m.day))].sort();
    const asOf = days.length ? days[days.length - 1] : null;
    const windows = {
      day: { label: 'День', start: asOf, end: asOf },
      week: { label: 'Неделя', start: asOf ? shiftIsoDay(asOf, -6) : null, end: asOf },
      month: { label: 'Месяц', start: asOf ? shiftIsoDay(asOf, -29) : null, end: asOf },
      all_time: { label: 'Всё время', start: null, end: asOf },
    };
    const periods = {};
    for (const [key, w] of Object.entries(windows)) {
      const sub = !asOf ? [] : list.filter((m) => m.day <= w.end && (!w.start || m.day >= w.start));
      periods[key] = { label: w.label, start_day: w.start, end_day: w.end, ...summarize(sub, sport) };
    }
    return {
      as_of_day: asOf,
      timezone: 'Europe/Moscow',
      definitions: {
        day: 'последний игровой день в данных (as_of_day)',
        week: '7 дней включая as_of_day',
        month: '30 дней включая as_of_day',
        all_time: 'вся запечённая и локально добранная история',
      },
      periods,
    };
  }

  function buildAggregates(matches, sport, divisions) {
    const all = aggregatePeriods(matches, sport);
    const byDivision = {};
    for (const div of divisions) {
      const sub = (matches || []).filter((m) => m && m.division === div);
      const agg = aggregatePeriods(sub, sport);
      byDivision[div] = { division: div, periods: agg.periods };
    }
    return {
      sport,
      as_of_day: all.as_of_day,
      timezone: all.timezone,
      definitions: all.definitions,
      periods: all.periods,
      by_division: byDivision,
    };
  }

  function describeMatch(m) {
    TeamNames.normalizeMatch(m);
    const out = {
      id: m.id, division: m.division, day: m.day, home: m.home, away: m.away,
      home_score: m.homeScore, away_score: m.awayScore,
      period_score: m.periodScore || null,
      time: m.timeText || null, status: m.status || 'finished',
      goal_count: Array.isArray(m.goals) ? m.goals.length : 0,
      details_loaded: m.loaded === true || (Array.isArray(m.goals) && m.goals.length > 0) || (Array.isArray(m.events) && m.events.length > 0),
    };
    if (Array.isArray(m.goals) && m.goals.length) {
      out.goals = m.goals.map((g) => ({
        minute: g.minutes || null, period: g.period ?? null, team: g.team || null,
        is_home: g.isHome === true || g.isHome === false ? g.isHome : null,
        score: g.score || null, clock: g.clock || null,
      }));
    }
    if (Array.isArray(m.events) && m.events.length) {
      out.events = m.events.map((e) => ({
        id: e.id ?? null, event_id: e.event_id ?? null, name: e.e_name || null,
        is_home: e.is_home === true, time: e.timeevent || null,
        params: e.params && typeof e.params === 'object' ? e.params : null,
      }));
    }
    return out;
  }


  function buildAstraPrompt(ctx) {
    const lines = [
      'Ты — аналитик виртуальных спортивных лиг и количественных ставок. Твоя задача — извлечь из экспорта Antibet максимум статистически обоснованных особенностей, аномалий и потенциально выигрышных стратегий.',
      'Целевая модель: GPT-6.3 Astra.',
      '',
      'КОНТЕКСТ ДАННЫХ:',
      ctx.sport === 'hockey'
        ? `- В экспорте только хоккей RHL (7 дивизионов; ${ctx.matches} матчей).`
        : `- В экспорте только футбол 5×5 BudnesLiga (6 дивизионов A–F; ${ctx.matches} матчей).`,
      ctx.sport === 'hockey'
        ? '- ИСТОЧНИК ДАННЫХ: BigSports.ru — API api.bigsports.ru (mass_media и match/info), страницы матчей bigsports.ru. Данные собраны Antibet и запечены в data/hockey-history.json; свежие завершённые матчи могут быть добавлены клиентом в блок extra.'
        : '- ИСТОЧНИК ДАННЫХ: BigSports.ru — API api.bigsports.ru (mass_media и match/info), страницы матчей bigsports.ru. Данные собраны Antibet и запечены в data/history.json; свежие завершённые матчи могут быть добавлены клиентом в блок extra.',
      ctx.sport === 'football'
        ? `- 5×5 BudnesLiga — это виртуальный футбол 5×5 (не реальный большой футбол): 6 дивизионов A, B, C, D, E, F; два тайма; команды и составы виртуальные/любительские. В экспорте есть история за доступный сезон 2026-07-01 — 2027-01-01 (${ctx.matches} матчей); январь–июнь 2026 в источнике отсутствуют. У части матчей загружены goals/events, у остальных — только счёт и разбивка по таймам.`
        : '',
      ctx.sport === 'hockey'
        ? '- RHL — это виртуальный хоккей (не реальный КХЛ/НХЛ): 7 дивизионов — Центр 1/2/3, Запад 1/2, Восток 1/2; три периода. История за 2026-01-02 — 2026-12-31. Счёт в источнике итоговый; в RHL встречаются серии буллитов — не путай буллиты с голами основного времени; period_score есть там, где он доступен.'
        : '',
      ctx.sport === 'hockey'
        ? '- Для хоккея у матчей с загруженными деталями есть goals[] с минутой, номером периода, командой и счётом после шайбы. В aggregates/summaries есть goal_stats: coverage загруженных деталей, первый гол (доля хозяев/гостей, средняя минута, доля первых голов в первые 5 минут), лидерство после 1-го периода, отыгрыши после 1-го периода и распределение шайб по периодам. Если данных по шайбам нет, не выдумывай их и учитывай coverage как ограничение.'
        : '',
      '- Это виртуальные турниры BigSports с виртуальными командами и расписанием. Не переноси закономерности из этих лиг на реальный спорт и реальные чемпионаты.',
      ctx.sport === 'hockey'
        ? '- Основная история лежит в data.hockey.matches: id, division, day, home, away, home_score, away_score, period_score, time, status, goals[] и events[] (если загружены).'
        : '- Основная история лежит в data.football.matches: id, division, day, home, away, home_score, away_score, period_score, time, status, goals[] и events[] (если загружены).',
      ctx.sport === 'hockey'
        ? '- Для хоккея period_score может содержать три периода; если поле пустое или события отсутствуют, не выдумывай значения.'
        : '- Для футбола period_score может содержать два тайма; если поле пустое или события отсутствуют, не выдумывай значения.',
      ctx.sport === 'football'
        ? '- Лимиты БК на одну ставку в 5×5 BudnesLiga: A/B/C — около 20 000 ₽, D/E/F — около 10 000 ₽; учитывай их при оценке исполнимого объёма, прибыли и EV.'
        : '',
      '- Готовые агрегаты уже посчитаны в aggregates: по периодам day/week/month/all_time и по дивизионам, включая средние тоталы, исходы, no_draw, btts и over/under проценты. Используй их для быстрой проверки, но проверяй и по сырым матчам.',
      '- blocks summaries — общие сводки; coverage — сколько матчей запечено и сколько добавлено клиентом.',
      '- В Antibet есть отдельная вкладка «Сигналы» (блок signals в экспорте): она показывает модельные сигналы по предстоящим и live-матчам, сравнивает вероятность модели с исторической частотой и сортирует по EV. Экспресс по особенностям из двух дивизионов тоже является отдельным сигналом в этой ленте (две ноги, суммарные P/fair/кэф/перевес/EV). Ставки автоматически не ставятся.',
      '',
      'ЗАДАЧА:',
      '1. Найди максимально много особенностей и аномалий: тоталы (ТБ/ТМ 4.5–10.5), исходы и не-ничьи, обе забьют, индивидуальные тоталы, разница голов, чёт/нечет, поведение по таймам/периодам, лидерство после первого тайма/периода, отыгрыши, первый гол, поздние голы, корреляции периодов, домашнее/гостевое преимущество, различия дивизионов и команд, устойчивость во времени и редкие события.',
      '2. Найди выигрышные стратегии: конкретные фильтры (спорт, дивизион, период, рынок, порог вероятности/коэффициента), размер выборки, hit rate, fair odds, EV и ROI при явно указанных допущениях по коэффициентам. Учитывай маржу BetBoom и не выдавай estimate за реальную линию.',
      '3. Проверяй устойчивость: раздели историю на первую/вторую половины, по дивизионам и последним неделям; отмечай переобучение, малые выборки, множественные сравнения и просадку. Разделяй «подтверждённые закономерности», «гипотезы» и «шум».',
      '4. Сформируй итоговый набор стратегий с приоритетом: устойчивость + запас по EV + приемлемая просадка. Для каждой стратегии дай правило в виде, готовом к программной реализации.',
      '5. ОТДЕЛЬНО И ПОДРОБНО разбери вкладку «Сигналы»: оцени текущие правила сигналов (модельная вероятность, historical baseline, EV>0), включи в анализ экспресс по особенностям как отдельный сигнал, предложи пороги, дедупликацию, приоритизацию, частоту пересчёта и формат сигналов для live-ленты. Учти, что после появления реальной линии BetBoom сигналы должны считаться от её коэффициентов, маржи и fair odds, а не только от исторической частоты.',
      '',
      'ПРО БЛОК BETBOOM:',
      '- Блок betboom_odds_model заполнен: статус empirical_model_reconstructed_v1, source_snapshots, extracted_lines, live_1x2_observations, derived_formulas и calibration.',
      '- Модель цены: raw_i = 1/odds_i; overround = sum(raw_i)-1; normalized p_i = raw_i/sum(raw_j); fair_i = 1/p_i; odds_i = 1/(p_i*S_market). Маржа мультипликативная и зависит от семейства рынка: 1X2 ~11.45%, тоталы ~12.72%, 2-й тайм 1X2 ~13.95%, чёт/нечёт ~11.73%, double chance ~13.97%.',
      '- Есть согласованность с пуассоновской моделью голов: pre-match fit lambda home 3.066 / away 3.252; live 1:1 remaining lambda 2.661 / 2.828; RMSE ~0.012. Это эмпирическая реконструкция ценообразования по снимкам, а не исходный код BetBoom; для повышения confidence нужна серия снимков.',
      '- Используй extracted_lines/derived_formulas/calibration для пересчёта fair odds, overround, EV и проверки value/арбитражных стратегий; не подменяй реальные коэффициенты оценкой из приложения.',
      '',
      'ФОРМАТ ОТВЕТА:',
      'Верни структурированный JSON: summary, features[], anomalies[], strategies[], signals_analysis, signal_rules[], betboom_model_analysis, next_experiments[], caveats[].',
      'Для features указывай sport, division, period_window, name, definition, sample, hit_rate_pct, fair_odds_estimate, edge_or_bias, stability_notes.',
      'Для стратегий указывай name, sport, filter_rule, market, odds_assumption, bets, hit_rate_pct, roi_pct, max_drawdown_pct, split_validation, evidence_strength, risk_notes.',
      'Для сигналов указывай rule, sport, market, ev_threshold_pct, min_sample, cooldown_sec, priority, fields, updated_engine.',
      'Не выдумывай коэффициенты и матчи; если данных недостаточно — верни null и пояснение.',
    ];
    return {
      version: '1.0',
      target_model: 'GPT-6.3 Astra',
      language: 'ru',
      context: ctx.sport === 'hockey'
        ? 'Antibet: данные BigSports.ru по виртуальному хоккею RHL (7 дивизионов); запечённая история, агрегаты по периодам и дивизионам.'
        : 'Antibet: данные BigSports.ru по виртуальному футболу 5×5 BudnesLiga (6 дивизионов A–F); запечённая история, агрегаты по периодам и дивизионам.',
      task: 'Найти максимум особенностей, аномалий и выигрышных стратегий; отдельно проанализировать вкладку «Сигналы»; проверить устойчивость и подготовить правила для реализации.',
      betboom_status: ctx.sport === 'hockey' ? 'not_included_for_hockey' : 'filled: empirical_model_reconstructed_v1 (data/betboom-model.json)',
      full_prompt: lines.join('\n'),
    };
  }

  async function buildExport(options = {}) {
    const sport = selectedSport(options && options.sport);
    const isHockey = sport === 'hockey';
    const activeHistory = isHockey ? HOCKEY_HISTORY : FOOTBALL_HISTORY;
    const activeExtraKey = isHockey ? HOCKEY_EXTRA_KEY : FOOTBALL_EXTRA_KEY;
    const activeHook = isHockey ? 'antibetExportCurrentHockeyMatches' : 'antibetExportCurrentMatches';

    const [rawHistory, betboomModel] = await Promise.all([
      fetch(activeHistory, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      isHockey ? Promise.resolve(null) : fetch(BETBOOM_MODEL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    const base = Array.isArray(rawHistory) ? rawHistory : (rawHistory && Array.isArray(rawHistory.matches) ? rawHistory.matches : []);
    const current = typeof window[activeHook] === 'function' ? (window[activeHook]() || []) : [];
    const extraMerged = mergeMatches(base, readExtra(activeExtraKey));
    const currentMerged = mergeMatches(extraMerged.matches, current);
    const active = { matches: currentMerged.matches, extraCount: extraMerged.extraCount, currentCount: currentMerged.extraCount };

    const fbBase = isHockey ? [] : base;
    const hkBase = isHockey ? base : [];
    const empty = { matches: [], extraCount: 0, currentCount: 0 };
    const fb = isHockey ? empty : active;
    const hk = isHockey ? active : empty;
    const generatedAt = new Date().toISOString();
    return {
      schema: 'antibet-llm-export/v1',
      selected_sport: sport,
      generated_at: generatedAt,
      target_model: 'GPT-6.3 Astra',
      purpose: isHockey
        ? 'Полный экспорт хоккея RHL: матчей, счетов, периодов, шайб/событий и сводок Antibet для анализа и построения моделей ставок.'
        : 'Полный экспорт футбола 5×5 BudnesLiga: матчей, счетов, таймов, голов/событий и сводок Antibet для анализа и построения моделей ставок.',
      source: {
        site: 'https://alexquasarstudio.github.io/Antibet/',
        data_source: 'bigsports.ru',
        api: 'https://api.bigsports.ru/api/mass_media/ и https://bigsports.ru/matchvnew/assets/api/',
        note: isHockey
          ? 'Виртуальный хоккей RHL (7 дивизионов, 3 периода). Это не реальная спортивная лига; данные — история завершённых матчей.'
          : 'Виртуальный футбол 5×5 BudnesLiga (6 дивизионов A–F, 2 тайма). Это не реальная спортивная лига; данные — история завершённых матчей.',
        coverage: isHockey ? { hockey: '2026-01-02 — 2026-12-31' } : { football: '2026-07-01 — 2027-01-01' },
      },
      data_schema: {
        matches: 'id, division, day (YYYY-MM-DD), home, away, home_score, away_score, period_score, time, status, details_loaded, goal_count, goals[], events[] (если загружены)',
        ...(isHockey
          ? { hockey_divisions: { rhl_c1: 'RHL Центр 1', rhl_c2: 'RHL Центр 2', rhl_c3: 'RHL Центр 3', rhl_w1: 'RHL Запад 1', rhl_w2: 'RHL Запад 2', rhl_e1: 'RHL Восток 1', rhl_e2: 'RHL Восток 2' } }
          : { football_divisions: { a: '5×5 Дивизион A', b: '5×5 Дивизион B', c: '5×5 Дивизион C', d: '5×5 Дивизион D', e: '5×5 Дивизион E', f: '5×5 Дивизион F' } }),
      },
      coverage: isHockey ? {
        hockey: {
          baked_matches: hkBase.length,
          extra_client_matches: hk.extraCount,
          current_client_matches: hk.currentCount,
          total_matches: hk.matches.length,
          details: detailCoverage(hk.matches),
          note: 'История RHL за 2026 год; включает запечённую историю, локально добранные матчи и текущий день, если он открыт.',
        },
      } : {
        football: {
          baked_matches: fbBase.length,
          extra_client_matches: fb.extraCount,
          current_client_matches: fb.currentCount,
          total_matches: fb.matches.length,
          details: detailCoverage(fb.matches),
          note: 'Доступный сезон: 01.07.2026–01.01.2027; дивизионы A–F. Включает запечённую историю, локально добранные детали и текущие матчи, если они есть в интерфейсе.',
        },
      },
      ...(isHockey ? {} : {
        bookmaker_limits: {
          football_divisions: { a: 20000, b: 20000, c: 20000, d: 10000, e: 10000, f: 10000 },
          currency: 'RUB',
          note: 'Ориентировочный максимум ставки на одну ставку: A/B/C ~20 000 ₽, D/E/F ~10 000 ₽.',
        },
        betboom_odds_model: betboomModel || {
          status: 'model_file_unavailable',
          updated_at: null,
          description: 'Файл data/betboom-model.json не загружен; проверь деплой или путь.',
          extracted_lines: [],
          derived_formulas: null,
          calibration: null,
        },
      }),
      astra_prompt: buildAstraPrompt({ sport, matches: active.matches.length }),
      signals: {
        feature: 'отдельная вкладка «Сигналы» в Antibet',
        purpose: 'Отображение модельных сигналов по предстоящим и live-матчам в реальном времени; ставки не ставятся автоматически — только сигнал для ручного решения.',
        current_engine: isHockey ? {
          hockey: {
            engine: 'modelForMatch + historical division frequencies',
            candidates: 'ТБ 5.5, 6.5, 7.5, 8.5, 9.5, обе забьют, победа хозяев, победа гостей',
            filter: 'положительный EV к исторической частоте; сортировка по EV; live-обновление при смене счёта/деталей',
            fields: ['match_id', 'time', 'live', 'division', 'market', 'pick', 'probability_pct', 'fair_odds', 'model_odds', 'edge_pp', 'ev_pct'],
          },
        } : {
          football: {
            engine: 'analyzeMatchForBetting + исторические baseline по дивизиону',
            candidates: '1Т ≤ 4, 1Т ≤ 3, ТБ 4.5, ТБ 5.5, обе забьют, 1Т ТБ 2.5, 2Т ТБ 2.5',
            filter: 'положительный EV к исторической частоте; сортировка по EV; live-пересчёт при обновлении',
            fields: ['match_id', 'time', 'live', 'division', 'market', 'pick', 'probability_pct', 'fair_odds', 'model_odds', 'edge_pp', 'ev_pct'],
          },
        },
        signal_requirements_for_astra: [
          'разобрать и усилить правила генерации сигналов, пороги EV/edge и дедупликацию',
          'отделить устойчивые сигналы от шума и переобучения',
          'предложить приоритизацию сигналов и формат полей для live-ленты',
          ...(isHockey ? [] : ['учитывать заполненную модель BetBoom (betboom_odds_model): сигнал должен сравнивать вероятность с реальной линией, а не только с историей']),
        ],
        ...(isHockey ? {} : {
          express_signal: {
            included: true,
            description: 'Экспресс по особенностям из двух дивизионов отображается во вкладке «Сигналы» отдельной карточкой-сигналом: 2 ноги, суммарные вероятность, fair, модельный кэф, перевес и EV.',
            fields: ['legs', 'combined_probability_pct', 'combined_fair_odds', 'combined_model_odds', 'edge_pp', 'ev_pct'],
          },
          betboom_integration: 'filled: модель ценообразования BetBoom в betboom_odds_model; сигналы должны пересчитываться от реальных коэффициентов, маржи и fair odds BetBoom по этой модели.',
        }),
      },
      astra_brief: isHockey ? [
        'Отдельно разбери вкладку «Сигналы» для хоккея RHL: правила генерации, пороги, дедупликацию и приоритизацию.',
        'Используй data.hockey.matches, aggregates.hockey и summaries.hockey; учитывай coverage деталей шайб.',
        'Найди закономерности по периодам, тоталам, исходам и первым шайбам; проверь устойчивость по дивизионам и времени.',
        'Предложи формулы и фильтры для стратегий; не выдавай историческую частоту за гарантию.',
      ] : [
        'Отдельно разбери вкладку «Сигналы»: правила генерации, пороги, дедупликацию, приоритизацию и связь с реальной линией BetBoom.',
        'Проанализируй заполненную математическую модель линии BetBoom в блоке betboom_odds_model (empirical_model_reconstructed_v1).',
        'Сравни реальные коэффициенты BetBoom с историческими частотами исходов и тоталов из data.football.',
        'Найди перекосы между линией БК и историческими вероятностями, оцени устойчивость по дивизионам и периодам.',
        'Предложи формулы и фильтры для стратегий; учитывай маржу и риск, не выдавай историческую частоту за гарантию.',
      ],
      aggregates: {
        generated_for: 'GPT-6.3 Astra',
        note: 'Готовые агрегаты: не нужно пересчитывать проценты и средние — значения уже посчитаны по периодам и дивизионам.',
        ...(isHockey
          ? { hockey: buildAggregates(hk.matches, 'hockey', HOCKEY_DIVISIONS) }
          : { football: buildAggregates(fb.matches, 'football', FOOTBALL_DIVISIONS) }),
      },
      summaries: isHockey
        ? { hockey: summarize(hk.matches, 'hockey') }
        : { football: summarize(fb.matches, 'football') },
      data: isHockey ? {
        hockey: {
          divisions: HOCKEY_DIVISIONS,
          matches: hk.matches.map(describeMatch),
        },
      } : {
        football: {
          divisions: FOOTBALL_DIVISIONS,
          matches: fb.matches.map(describeMatch),
        },
      },
    };
  }

  function showToast(text, isError) {
    if (!toast) return;
    toast.textContent = text;
    toast.classList.toggle('error', !!isError);
    toast.hidden = false;
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => { toast.hidden = true; }, 6000);
  }

  async function runExport() {
    if (btn.disabled) return;
    btn.disabled = true;
    showToast('Собираю экспорт для GPT-6.3 Astra…', false);
    try {
      const data = await buildExport();
      const json = JSON.stringify(data);
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      a.href = url;
      const selected = data.selected_sport === 'hockey' ? 'hockey' : 'football';
      a.download = `antibet-astra-export-${selected}-${p}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      const mb = (blob.size / (1024 * 1024)).toFixed(1);
      const label = selected === 'hockey' ? 'хоккей' : 'футбол';
      const count = data.coverage[selected] ? data.coverage[selected].total_matches : 0;
      showToast(`Экспорт готов: ${label} · ${count} матчей, ${mb} МБ`, false);
    } catch (err) {
      showToast(`Не удалось собрать экспорт: ${err.message || err}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  btn.addEventListener('click', runExport);
  window.antibetBuildExport = buildExport;
})();
