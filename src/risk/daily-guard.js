'use strict';

const { toNY } = require('../utils/time');

/**
 * Enforces daily loss protection, max signals per day/window, post-stop cooldown,
 * and calendar/session no-trade windows (Sunday open, Friday cutoff, configured holidays).
 */
function checkDailyLimits({ asOfMs, strategy, windowName, dailyStats, windowSignalCount = 0, lastStopAtMs = null, config }) {
  const f = config.filters;
  const lim = config.limits;
  const ny = toNY(asOfMs);

  const mmdd = ny.toFormat('LL-dd');
  if ((f.holidays || []).includes(mmdd)) {
    return { allowed: false, reason: 'HOLIDAY_NO_TRADE' };
  }

  // Sunday open block (18:00 NY + sundayOpenBlockMinutes)
  if (ny.weekday === 7) {
    const mins = ny.hour * 60 + ny.minute;
    if (mins < 18 * 60 + (f.sundayOpenBlockMinutes || 0)) {
      return { allowed: false, reason: 'SUNDAY_OPEN_BLOCK' };
    }
  }

  // Saturday
  if (ny.weekday === 6) {
    return { allowed: false, reason: 'MARKET_CLOSED' };
  }

  // Friday afternoon cutoff
  if (ny.weekday === 5 && ny.hour >= (f.fridayCutoffHourNY ?? 12)) {
    return { allowed: false, reason: 'FRIDAY_CUTOFF' };
  }

  const stats = dailyStats || { signalCount: 0, realizedR: 0, lossStopped: false };
  if (stats.lossStopped || stats.realizedR <= lim.dailyLossStopR) {
    return { allowed: false, reason: 'DAILY_LOSS_STOP' };
  }
  if (stats.signalCount >= lim.maxSignalsPerDay) {
    return { allowed: false, reason: 'MAX_SIGNALS_PER_DAY' };
  }

  const maxWin = strategy === 'SILVER_BULLET' ? 1 : lim.maxSignalsPerWindow;
  if (windowName && windowSignalCount >= maxWin) {
    return { allowed: false, reason: strategy === 'SILVER_BULLET' ? 'SILVER_BULLET_ONE_PER_WINDOW' : 'MAX_SIGNALS_PER_WINDOW' };
  }

  if (lastStopAtMs && lim.cooldownMinutesAfterStop > 0) {
    const elapsedMin = (asOfMs - lastStopAtMs) / 60_000;
    if (elapsedMin >= 0 && elapsedMin < lim.cooldownMinutesAfterStop) {
      return { allowed: false, reason: 'POST_STOP_COOLDOWN' };
    }
  }

  return { allowed: true, reason: null };
}

module.exports = { checkDailyLimits };
