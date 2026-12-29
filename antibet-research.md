# Antibet — исследование Big Sports (прямой парсинг)

Дата исследования: 2026-12-29 (Europe/Moscow)

## 1. Дивизионные страницы
URL: `https://bigsports.ru/5x5-budnes-liga-divizion-<a|b|d|e>/`

- Содержимое рендерится JS-плагином `match-calendar` (`bundle.min.js?v=213`). В исходном HTML — никаких данных о матчах.
- В отрендеренном DOM — ссылки `https://bigsports.ru/matchvnew/?url=<url>&match_id=<id>` (по одному на матч).
- Страница содержит вкладки «Расписание» / «Результаты» и таблицу «Таблица».
- Время матчей с 07:30 до 14:30, первый матч 07:30.

### ID и состав матчей за 29.12.2026
| Дивизион | division_id | match_id |
|---|---|---|
| A (Division A) | 143 | 1419310–1419324 (15 матчей) |
| B (Division B) | 753 | 1419630–1419644 (15 матчей) |
| D (Division D) | 6997 | 1419950–1419964 (15 матчей) |
| E (Division E) | 6998 | 1420270–1420284 (15 матчей) |

Команды (по match/info):
- A: Hamburger am., Bayern am., Schalke am., Werder am., Stuttgart am., Borussia am.
- B: Gerta am., Ajntraht am., Dinamo Dresden am., Wolfsburg am., Leptsig/Leipsig am., Bajer am.
- D: Bochum am., Dynamo Berlin am., Borussia M am., Ingolstadt am., Alemannia am., Karlsruhe am.
- E: Nornberg am. (Nürnberg), Osnabrück am., Мюнхен 1860 am., Kaiserslautern am., Braunschweig am., Sankt-Pauli am.

## 2. API матча — ЗАВЕРШЁННОЕ и ЛЕНИвное
Endpoint:
```
GET https://bigsports.ru/matchvnew/assets/api/?endpoint=match/info&match_id=<id>&site=b&lang=ru&team_lang=en
```
Работает напрямую из браузера (CORS ок, 200) — без бэкенда.

Ответ (`is_success: true`):
```json
{
  "data": {
    "gameInfo": {
      "division_name": "5×5 BudnesLiga Division A",
      "division_id": 143,
      "date": "29.12.2026 07:30",
      "score": { "home": 3, "away": 1, "score_period": "1-1 2-0" },
      "livematch": "Завершён" | "Live" | null,
      "sport": "fn",
      "teams": {
        "home": { "name": "Hamburger am.", "logo": "https://scout.bigsports.ru/...", "total_skittles": null, ... },
        "away": { "name": "Bayern am.",  "logo": "https://scout.bigsports.ru/...", ... }
      },
      "iframe": { "video": "", "timeStart": "1", "timesh": "" }
    },
    "events": [
      { "id": 73839016, "e_name": "Начало матча", "event_id": 23, "is_home": false, "type": "f",
        "params": { "name": "Начало матча", "timeevent": "07:30:30" }, "timeevent": "07:30:30" },
      { "id": -1, "e_name": "Деление на таймы", "params": { "name": "1 тайм", "score": "1-1" } },
      { "id": 73839037, "e_name": "Начало тайма 1", "event_id": 24, ... },
      { "id": 73839146, "e_name": "Гол", "event_id": 13, "is_home": false, "type": "f",
        "params": { "minutes": "03:04", "outlined": { "icon": "goal_f", "score": "0-1" }, "team": "Bayern am." },
        "timeevent": "07:33:54" },
      { "id": 73839806, "e_name": "Конец матча", "event_id": 25, ... }
    ]
  },
  "is_success": true
}
```

Голы (`event_id === 13`):
- `params.minutes` — минута ("03:04")
- `params.outlined.score` — счёт после гола ("0-1")
- `params.team` — команда
- `params.outlined.icon` — "goal_f"
- `is_home: true/false` — домашняя/гостевая
- `timeevent` — абсолютное время в матче ("07:33:54")

note: периоды (1-й/2-й тайм) — по событиям "Деление на таймы" / "Начало тайма".

## 3. Совместное массовая API (список матчей дивизиона)
Endpoint (та же ключевая строка, что и в бандле страницы):
```
GET https://api.bigsports.ru/api/mass_media/?league=<division_id>&date=<DD.MM.YYYY>&status=4&apikey=NXbK9dDSoGlGx2TiNFh6po9evLh2iWk9
```
Ответ: объект, ключи — season_id → match_id:
```json
{
  "1419309": {
    "1419310": {
      "id": 1419310,
      "object": { "ID": 1419310, "post_title": "Гамбург люб. vs Бавария люб. 2026-12-29", "post_name": "gamburg-lyub-vs-bavariya-lyub-2026-12-29", ... },
      "season_id": 1419309,
      "divisionID": 143,
      "away_score": 1,
      "home_score": 3,
      ...
    }
  }
}
```
- `post_title` — «Команда 1 vs Команда 2 YYYY-MM-DD»
- `away_score` / `home_score` — счёт с уровня дивизиона
- `status=4` — завершенные матчи
- `apikey` виден в публичном JS-бандле страницы, не секрет.

## 4. gh CLI
- `gh` установлен, авторизован как `AlexQuasarStudio` (token scopes: repo, workflow и др.)

## 5. Состояние скачанных данных
- 60 матчей (4 дивизиона × 15), JSON в `/tmp/antibet-raw/*.json` (⚠️ /tmp может пропасть после перезагрузки)
- 40 матчей имеют голы (завершены). Остальные 20 — 18:00: матчи ещё не стартовали (score null) или Live без голов.
- Время актуально на 29.12.2026 18:00 (Europe/Moscow): B и E дивизионы — 18:00 матчи только начались.

## 6. Что НЕ удалось проверить
- Таблица (standings) — вкладка «Таблица» рендерится JS, источник не найден.
- Видео/трансляция — нет активных стримов в текущем снапшоте.
- Данные за прошлые дни (API принимает дату, нужно отдельно проверить).
