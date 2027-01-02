#!/usr/bin/env node
/* Приводит названия команд в запечённой истории к единому русскому словарю. */

import fs from 'node:fs';
import path from 'node:path';
import TeamNames from '../team-names.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const FILES = ['data/history.json', 'data/hockey-history.json'];
let totalChanged = 0;

for (const rel of FILES) {
  const file = path.join(ROOT, rel);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = Array.isArray(raw) ? { matches: raw } : raw;
  const matches = Array.isArray(data.matches) ? data.matches : [];
  let changed = 0;
  for (const match of matches) {
    const before = JSON.stringify([match.home, match.away,
      (match.goals || []).map((g) => g && g.team),
      (match.events || []).map((e) => e && e.params && e.params.team)]);
    TeamNames.normalizeMatch(match);
    const after = JSON.stringify([match.home, match.away,
      (match.goals || []).map((g) => g && g.team),
      (match.events || []).map((e) => e && e.params && e.params.team)]);
    if (before !== after) changed += 1;
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
  totalChanged += changed;
  console.log(`${rel}: матчей ${matches.length}, изменено ${changed}`);
}
console.log(`Готово: изменено матчей ${totalChanged}`);
