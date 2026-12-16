// Calendar dates near midnight and across daylight-saving changes (P1.4).
// A task's date is a wall-calendar day. These checks move the process between
// time zones (Node re-reads TZ when it is assigned) and confirm "today", board
// moves and day arithmetic follow the local calendar, not UTC.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/qol.js', import.meta.url)), 'utf8');
globalThis.window = {};
const Q = await import(new URL('../src/qol.js', import.meta.url));

function inZone(tz, fn) {
  const before = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
}

test('UTC-08: half past eleven at night is still today, not tomorrow', () => inZone('America/Los_Angeles', () => {
  const late = new Date('2026-12-13T07:30:00Z');          // 23:30 on the 12th, local
  assert.equal(late.getTimezoneOffset(), 480, 'the zone did not take effect');
  assert.equal(late.toISOString().slice(0, 10), '2026-12-13', 'UTC is a day ahead here');
  assert.equal(Q.localDate(late), '2026-12-12');
}));

test('UTC+10: half past midnight is already today, not yesterday', () => inZone('Australia/Brisbane', () => {
  const early = new Date('2026-12-12T14:30:00Z');         // 00:30 on the 13th, local
  assert.equal(early.getTimezoneOffset(), -600, 'the zone did not take effect');
  assert.equal(early.toISOString().slice(0, 10), '2026-12-12', 'UTC is a day behind here');
  assert.equal(Q.localDate(early), '2026-12-13');
}));

test('a daylight-saving change does not skip or repeat a day', () => inZone('America/New_York', () => {
  // 2026-03-08 springs forward (a 23-hour day); 2026-11-01 falls back (25 hours).
  assert.equal(Q.localDate(new Date('2026-03-08T04:30:00Z')), '2026-03-07');   // 23:30 EST
  assert.equal(Q.localDate(new Date('2026-03-09T03:30:00Z')), '2026-03-08');   // 23:30 EDT
  assert.equal(Q.localDate(new Date('2026-11-02T04:30:00Z')), '2026-11-01');   // 23:30 EST
  assert.equal(Q.addDays('2026-03-07', 1), '2026-03-08');
  assert.equal(Q.addDays('2026-03-08', 1), '2026-03-09');
  assert.equal(Q.addDays('2026-10-31', 1), '2026-11-01');
  assert.equal(Q.addDays('2026-11-01', 1), '2026-11-02');
  assert.equal(Q.addDays('2026-03-06', 3), '2026-03-09');
}));

test('day arithmetic crosses months, years and leap days', () => {
  assert.equal(Q.addDays('2026-12-30', 3), '2027-01-02');
  assert.equal(Q.addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(Q.addDays('2027-03-01', -1), '2027-02-28');
  assert.equal(Q.addDays('not a date', 1), '');
});

test('the board columns and moves follow the local day in UTC-08 at 23:30', () => inZone('America/Los_Angeles', () => {
  const today = Q.localDate(new Date('2026-12-13T07:30:00Z'));
  assert.equal(today, '2026-12-12');
  const open = { done: false, text: 'Ship' };
  assert.deepEqual(Q.boardMove(open, 'today', today), { done: false, due: '2026-12-12' });
  assert.deepEqual(Q.boardMove(open, 'overdue', today), { done: false, due: '2026-12-11' });
  assert.deepEqual(Q.boardMove(open, 'upcoming', today), { done: false, due: '2026-12-15' });
}));

// ---------- the board's rules, one table ----------
const DAY = '2026-12-12';
const task = (text, done = false) => ({ text, done, due: Q.dueDate(text) });

test('Done ticks the task and keeps its date', () => {
  assert.deepEqual(Q.boardMove(task('Ship 📅 2026-12-15'), 'done', DAY), { done: true, due: undefined });
});
test('Today reopens a finished task and dates it today', () => {
  assert.deepEqual(Q.boardMove(task('Finished 📅 2026-12-10', true), 'today', DAY), { done: false, due: DAY });
});
test('Backlog removes the date', () => {
  assert.deepEqual(Q.boardMove(task('Ship 📅 2026-12-15'), 'backlog', DAY), { done: false, due: '' });
});
test('a card dropped back into its own column changes nothing', () => {
  assert.equal(Q.boardMove(task('Tomorrow 📅 2026-12-13'), 'upcoming', DAY), null, 'tomorrow must stay tomorrow');
  assert.equal(Q.boardMove(task('Undated'), 'backlog', DAY), null);
  assert.equal(Q.boardMove(task('Done', true), 'done', DAY), null);
  assert.equal(Q.boardMove(task(`Now 📅 ${DAY}`), 'today', DAY), null);
});
test('a column the board does not have changes nothing', () => {
  assert.equal(Q.boardMove(task('Ship'), 'someday', DAY), null);
});

// tests/fixtures/text-rules.json ("dates"): a due date is a real calendar day, the
// same rule the vault crate's valid_date applies, so an embed board and the hub
// never disagree about 2026-02-30.
const textRules = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/text-rules.json', import.meta.url)), 'utf8'));
for (const c of textRules.dates) {
  test(`dueDate reads ${JSON.stringify(c.raw)} as ${c.valid ? 'a date' : 'no date'}`, () => {
    assert.equal(Q.dueDate(`call \u{1F4C5} ${c.raw} soon`), c.valid ? c.raw : '');
  });
}
