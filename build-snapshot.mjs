#!/usr/bin/env node
/**
 * build-snapshot.mjs — CLI-обёртка над snapshot-builder.mjs.
 *
 * Использование:
 *   node build-snapshot.mjs [--date=YYYY-MM-DD] [--out-dir=data] [--concurrency=4] [--force]
 *
 * По умолчанию: инкрементальный сбор (существующий снимок переиспользуется,
 * новые/изменённые матчи тянем параллельно). --force — полный пересбор.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildSnapshot } from './snapshot-builder.mjs';

const args = process.argv.slice(2);
let date = null;
let outDir = 'data';
let concurrency = 4;
let force = false;
for (const arg of args) {
  if (arg.startsWith('--date=')) date = arg.slice('--date='.length);
  else if (arg.startsWith('--out-dir=')) outDir = arg.slice('--out-dir='.length);
  else if (arg.startsWith('--concurrency=')) concurrency = Number(arg.slice('--concurrency='.length)) || 4;
  else if (arg === '--force') force = true;
  else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node build-snapshot.mjs [--date=YYYY-MM-DD] [--out-dir=data] [--concurrency=4] [--force]');
    process.exit(0);
  }
}

if (!date) date = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' });
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error(`Некорректная дата: ${date} (ожидается YYYY-MM-DD)`);
  process.exit(2);
}

const snapshotPath = path.join(outDir, `snapshot-${date}.json`);
let existing = null;
if (!force) {
  try { existing = JSON.parse(readFileSync(snapshotPath, 'utf8')); } catch { existing = null; }
}

const started = Date.now();
const result = await buildSnapshot({
  date,
  outDir,
  concurrency,
  existing,
  onProgress: (done, total, id) => {
    if (total === 0) return;
    if (done === total) return; // финальный прогресс не печатаем
    if (done % 10 === 0) console.log(`  … ${done}/${total} (id ${id})`);
  },
});

const counts = Object.entries(result.snapshot.matches).map(([k, arr]) => `${k}:${arr.length}`).join(' ');
const elapsed = ((Date.now() - started) / 1000).toFixed(1);
console.log(`Снимок записан: ${result.file} (${counts})`);
console.log(`  дата: ${result.snapshot._date} · время сборки: ${result.snapshot._at} · ${elapsed}с`);
console.log(`  новые/изменённые: ${result.newCount} · переиспользовано: ${result.reusedCount} · ошибок: ${result.errors.length}`);
if (result.errors.length) {
  console.log('  Предупреждения:');
  for (const e of result.errors.slice(0, 10)) console.log('  ' + e);
  if (result.errors.length > 10) console.log(`  … ещё ${result.errors.length - 10}`);
}
