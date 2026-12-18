'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny, utc } = require('../helpers');
const T = require('../../src/utils/time');

test('trading day starts at 17:00 New York (winter, EST = UTC-5)', () => {
  const t = ny('2026-12-17T18:30');
  assert.equal(T.tradingDayStart(t), utc('2026-12-17T22:00:00'));
  assert.equal(T.tradingDayKey(t), '2026-12-18');
});

test('trading day starts at 17:00 New York (summer, EDT = UTC-4)', () => {
  const t = ny('2026-07-15T10:00');
  assert.equal(T.tradingDayStart(t), utc('2026-07-14T21:00:00'));
  assert.equal(T.tradingDayKey(t), '2026-07-15');
});

test('trading day boundary across the March 2026 DST switch', () => {
  // DST starts Sun 2026-03-08 02:00 NY. Friday 17:00 is EST, Monday 17:00 EDT.
  const mon = ny('2026-03-09T09:00');
  assert.equal(T.tradingDayStart(mon), utc('2026-03-08T21:00:00')); // Sun 17:00 EDT
  const fri = ny('2026-03-06T09:00');
  assert.equal(T.tradingDayStart(fri), utc('2026-03-05T22:00:00')); // Thu 17:00 EST
});

test('trading week starts Sunday 17:00 NY', () => {
  const wed = ny('2026-12-16T12:00');
  assert.equal(T.tradingWeekStart(wed), ny('2026-12-13T17:00'));
  const sunEvening = ny('2026-12-13T18:00');
  assert.equal(T.tradingWeekStart(sunEvening), ny('2026-12-13T17:00'));
});

test('closeTime adds the timeframe duration', () => {
  assert.equal(T.closeTime(0, 'M5'), 300000);
  assert.throws(() => T.tfMs('M7'));
});

test('formatInZone renders display timezone (Bangkok UTC+7)', () => {
  const t = utc('2026-12-18T08:15:00');
  assert.equal(T.formatInZone(t, 'Asia/Bangkok', 'HH:mm'), '15:15');
  assert.equal(T.formatInZone(t, 'America/New_York', 'HH:mm'), '03:15');
});
