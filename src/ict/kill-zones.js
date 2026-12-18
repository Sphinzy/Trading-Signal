'use strict';

const { DateTime } = require('luxon');
const { NY, tradingDayStart, parseHHMM, formatInZone } = require('../utils/time');

/**
 * Computes the UTC [startMs, endMs) window of a named session for the trading day
 * starting at `dayStartMs` (17:00 New York by default).
 * Uses Luxon wall-clock math so US DST spring-forward/fall-back are always exact.
 */
function sessionWindowForDay(name, def, dayStartMs, boundaryHourNY = 17) {
  const startDay = DateTime.fromMillis(dayStartMs, { zone: NY }).startOf('day');
  const s = parseHHMM(def.start);
  const e = parseHHMM(def.end);

  const sDate = s.hour >= boundaryHourNY ? startDay : startDay.plus({ days: 1 });
  const startDt = sDate.set({ hour: s.hour, minute: s.minute, second: 0, millisecond: 0 });

  const crossesMidnight = e.hour * 60 + e.minute <= s.hour * 60 + s.minute;
  const eDate = crossesMidnight ? sDate.plus({ days: 1 }) : sDate;
  const endDt = eDate.set({ hour: e.hour, minute: e.minute, second: 0, millisecond: 0 });

  return {
    name,
    label: def.label || name,
    startLabel: def.start,
    endLabel: def.end,
    startMs: startDt.toMillis(),
    endMs: endDt.toMillis(),
    enabled: Boolean(def.enabled),
    tradable: Boolean(def.tradable),
  };
}

/** Returns the session window for the trading day containing `refMs`. */
function getSessionWindow(name, sessionsCfg, refMs, boundaryHourNY = 17) {
  const def = sessionsCfg.list[name];
  if (!def) throw new Error(`Unknown session: ${name}`);
  return sessionWindowForDay(name, def, tradingDayStart(refMs, boundaryHourNY), boundaryHourNY);
}

/** All enabled session windows that contain `ms` (note: endMs is inclusive for candle close checks if needed). */
function getActiveSessions(ms, sessionsCfg, boundaryHourNY = 17, { inclusiveEnd = false } = {}) {
  const dayStart = tradingDayStart(ms, boundaryHourNY);
  const out = [];
  for (const [name, def] of Object.entries(sessionsCfg.list)) {
    if (!def.enabled) continue;
    const w = sessionWindowForDay(name, def, dayStart, boundaryHourNY);
    const inWin = inclusiveEnd ? ms >= w.startMs && ms <= w.endMs : ms >= w.startMs && ms < w.endMs;
    if (inWin) out.push(w);
  }
  return out;
}

/** Active tradable Kill Zone at `ms` (for Complete Entry Model), or null. */
function getTradableWindow(ms, sessionsCfg, boundaryHourNY = 17, opts = {}) {
  return getActiveSessions(ms, sessionsCfg, boundaryHourNY, opts).find((w) => w.tradable) || null;
}

/**
 * Checks whether a timestamp falls inside a Kill Zone's sweep-eligible range
 * `[startMs - sweepLeadMinutes, endMs]`.
 */
function isSweepEligibleForWindow(ms, window, sweepLeadMinutes = 30) {
  return ms >= window.startMs - sweepLeadMinutes * 60_000 && ms <= window.endMs;
}

/** Most recent completed window for `name` with `endMs <= asOfMs`. */
function getLastCompletedSession(name, sessionsCfg, asOfMs, boundaryHourNY = 17) {
  const def = sessionsCfg.list[name];
  if (!def) return null;
  let dayStart = tradingDayStart(asOfMs, boundaryHourNY);
  for (let i = 0; i < 4; i++) {
    const w = sessionWindowForDay(name, def, dayStart, boundaryHourNY);
    if (w.endMs <= asOfMs) return w;
    dayStart = tradingDayStart(dayStart - 12 * 3600_000, boundaryHourNY);
  }
  return null;
}

/** True if `ms` lies inside any enabled configured macro window. */
function getActiveMacro(ms, sessionsCfg, boundaryHourNY = 17) {
  const macros = sessionsCfg.macros || [];
  if (!macros.length) return null;
  const dayStart = tradingDayStart(ms, boundaryHourNY);
  for (const m of macros) {
    if (m.enabled === false) continue;
    const w = sessionWindowForDay(m.name || 'MACRO', { ...m, enabled: true, tradable: true }, dayStart, boundaryHourNY);
    if (ms >= w.startMs && ms <= w.endMs) return w;
  }
  return null;
}

function formatSessionTimes(window, displayTz) {
  const nyStr = `${formatInZone(window.startMs, NY, 'HH:mm')}–${formatInZone(window.endMs, NY, 'HH:mm')} NY`;
  if (!displayTz || displayTz === NY) return nyStr;
  const localStr = `${formatInZone(window.startMs, displayTz, 'HH:mm')}–${formatInZone(window.endMs, displayTz, 'HH:mm')}`;
  return `${nyStr} (${localStr})`;
}

module.exports = {
  sessionWindowForDay,
  getSessionWindow,
  getActiveSessions,
  getTradableWindow,
  isSweepEligibleForWindow,
  getLastCompletedSession,
  getActiveMacro,
  formatSessionTimes,
};
