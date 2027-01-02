'use strict';

/* Единый словарь русских названий команд Antibet.
   Нормализует английские названия из match/info и короткие русские варианты
   без приставки «люб.» к каноническому русскому виду. */
(function initTeamNames(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.TeamNames = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildTeamNames() {
  const FOOTBALL_TEAMS = [
    ['Бавария люб.', 'Bayern', 'Бавария'],
    ['Боруссия люб.', 'Borussia', 'Боруссия'],
    ['Гамбург люб.', 'Hamburger', 'Гамбург'],
    ['Шальке люб.', 'Schalke', null],
    ['Штутгарт люб.', 'Stuttgart', null],
    ['Вердер люб.', 'Werder', 'Вердер'],
    ['Айнтрахт люб.', 'Eintracht', 'Айнтрахт'],
    ['Алемания люб.', 'Alemannia', null],
    ['Арминия люб.', 'Arminia', null],
    ['Аугсбург люб.', 'Augsburg', null],
    ['Байер люб.', 'Bayer', null],
    ['Бохум люб.', 'Bochum', 'Бохум'],
    ['Брауншвейг люб.', 'Braunschweig', 'Брауншвейг'],
    ['Боруссия М люб.', 'Borussia M', null],
    ['Вольфсбург люб.', 'Wolfsburg', 'Вольфсбург'],
    ['Ганза люб.', 'Hansa', null],
    ['Ганновер люб.', 'Hannover', null],
    ['Герта люб.', 'Hertha', 'Герта'],
    ['Гройтер Фюрт люб.', 'Greuther Fürth', null],
    ['Дармштадт люб.', 'Darmstadt', null],
    ['Динамо Берлин люб.', 'Dynamo Berlin', 'Динамо Берлин'],
    ['Динамо Дрезден люб.', 'Dynamo Dresden', 'Динамо Дрезден'],
    ['Ингольштадт люб.', 'Ingolstadt', 'Ингольштадт'],
    ['Кайзерслаутерн люб.', 'Kaiserslautern', 'Кайзерслаутерн'],
    ['Карлсруэ люб.', 'Karlsruher', 'Карлсруэ'],
    ['Кёльн люб.', 'Cologne', null],
    ['Лейпциг люб.', 'Leipzig', null],
    ['Майнц люб.', 'Mainz', null],
    ['Мюнхен 1860 люб.', 'Munich 1860', 'Мюнхен 1860'],
    ['Нюрнберг люб.', 'Nürnberg', 'Нюрнберг'],
    ['Оснабрюк люб.', 'Osnabrück', null],
    ['Падеборн люб.', 'Paderborn', null],
    ['Санкт-Паули люб.', 'St Pauli', null],
    ['Унион люб.', 'Union', null],
    ['Фрайбург люб.', 'Freiburg', null],
    ['Хоффенхайм люб.', 'Hoffenheim', null],
  ];
  const HOCKEY_TEAMS = [
    ['Авиатор', 'Aviator', null],
    ['Акулы', 'Akuly', null],
    ['Атлант', 'Atlant', null],
    ['Беркут', 'Berkut', null],
    ['Горняк', 'Gornyak', null],
    ['Динамо', 'Dinamo', null],
    ['Львы', 'Lvy', null],
    ['Ракета', 'Raketa', null],
    ['Реактор', 'Reaktor', null],
    ['Рыси', 'Rysi', null],
    ['Спарта', 'Sparta', null],
    ['Тигры', 'Tigry', null],
    ['Титан', 'Titan', null],
    ['Феникс', 'Feniks', null],
    ['Электроник', 'Elektronik', null],
    ['Энергия', 'Energiya', null],
  ];

  const byBase = new Map();
  function baseKey(value) {
    return String(value || '')
      .trim()
      .toLocaleLowerCase('ru')
      .replace(/\s+/g, ' ')
      .replace(/\s*am\.?$/i, '')
      .replace(/\s*люб\.?$/i, '')
      .replace(/[.!]+$/g, '')
      .trim();
  }
  function addTeam(row) {
    const [canonical, english, shortRu] = row;
    byBase.set(baseKey(canonical), canonical);
    if (english) byBase.set(baseKey(english), canonical);
    if (shortRu) byBase.set(baseKey(shortRu), canonical);
  }
  FOOTBALL_TEAMS.forEach(addTeam);
  HOCKEY_TEAMS.forEach(addTeam);

  function normalizeTeamName(name) {
    const raw = String(name || '').trim();
    if (!raw) return '';
    return byBase.get(baseKey(raw)) || raw;
  }

  function normalizeGoals(goals) {
    if (!Array.isArray(goals)) return goals;
    for (const goal of goals) {
      if (goal && goal.team) goal.team = normalizeTeamName(goal.team);
    }
    return goals;
  }

  function normalizeEvents(events) {
    if (!Array.isArray(events)) return events;
    for (const event of events) {
      if (event && event.params && event.params.team) {
        event.params.team = normalizeTeamName(event.params.team);
      }
    }
    return events;
  }

  function normalizeMatch(match) {
    if (!match || typeof match !== 'object') return match;
    if (match.home) match.home = normalizeTeamName(match.home);
    if (match.away) match.away = normalizeTeamName(match.away);
    normalizeGoals(match.goals);
    normalizeEvents(match.events);
    return match;
  }

  return { normalizeTeamName, normalizeMatch, normalizeGoals, normalizeEvents };
});
