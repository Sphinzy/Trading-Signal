'use strict';

const { DateTime } = require('luxon');

const NY = 'America/New_York';
const MIN = 60_000;

const TF_MS = Object.freeze({
  M1: MIN,
  M5: 5 * MIN,
  M15: 15 * MIN,
  H1: 60 * MIN,
  H4: 240 * MIN,
  D1: 1440 * MIN,
});

const TIMEFRAMES = Object.freeze(['M1', 'M5', 'M15', 'H1', 'H4', 'D1']);

function tfMs(tf) {
  const ms = TF_MS[tf];
  if (!ms) throw new Error(`Unknown timeframe: ${tf}`);
  return ms;
}

/** Close time (exclusive end) of a candle that opened at `openMs`. */
function closeTime(openMs, tf) {
  return openMs + tfMs(tf);
}

function toNY(ms) {
  return DateTime.fromMillis(ms, { zone: NY });
}

function parseHHMM(s) {
  const [h, m] = s.split(':').map(Number);
  return { hour: h, minute: m };
}

/** UTC ms for a given NY calendar date (DateTime in NY zone) at HH:MM NY wall time. */
function nyWallTime(nyDate, hhmm) {
  const { hour, minute } = parseHHMM(hhmm);
  return nyDate.set({ hour, minute, second: 0, millisecond: 0 }).toMillis();
}

/**
 * Start (UTC ms) of the trading day containing `ms`.
 * Trading day starts at boundaryHour NY (default 17:00) of the previous calendar day.
 */
function tradingDayStart(ms, boundaryHour = 17) {
  const ny = toNY(ms);
  let start = ny.set({ hour: boundaryHour, minute: 0, second: 0, millisecond: 0 });
  if (ny < start) start = start.minus({ days: 1 });
  return start.toMillis();
}

/** Trading-day key: the NY calendar date on which the trading day ENDS (e.g. 2026-12-18). */
function tradingDayKey(ms, boundaryHour = 17) {
  const start = toNY(tradingDayStart(ms, boundaryHour));
  return start.plus({ days: 1 }).toISODate();
}

/** Start of the trading week (Sunday boundaryHour NY) containing ms. */
function tradingWeekStart(ms, boundaryHour = 17) {
  const dayStart = toNY(tradingDayStart(ms, boundaryHour));
  // dayStart is at 17:00 on the calendar day before the trading day. Sunday 17:00 starts the week.
  const daysSinceSunday = dayStart.weekday % 7; // luxon: Mon=1..Sun=7 -> Sun=0
  return dayStart.minus({ days: daysSinceSunday }).toMillis();
}

function formatInZone(ms, zone, fmt = 'dd LLL yyyy HH:mm') {
  return DateTime.fromMillis(ms, { zone }).toFormat(fmt);
}

function isoUTC(ms) {
  return new Date(ms).toISOString();
}

module.exports = {
  NY,
  MIN,
  TF_MS,
  TIMEFRAMES,
  tfMs,
  closeTime,
  toNY,
  parseHHMM,
  nyWallTime,
  tradingDayStart,
  tradingDayKey,
  tradingWeekStart,
  formatInZone,
  isoUTC,
};
