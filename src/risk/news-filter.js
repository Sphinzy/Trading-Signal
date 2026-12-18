'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * High-impact USD news blackout filter backed by a JSON file.
 * Supports fail-closed (default: block signals when file is missing/corrupt)
 * and fail-open (allow signals, flagging `available: false` in the Telegram message).
 */
class NewsFilter {
  constructor({ filePath, blackoutMinutes = 30, failMode = 'closed' } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.defaultBlackout = blackoutMinutes;
    this.failMode = failMode;
    this.cachedMtime = null;
    this.cached = null;
    this.loadError = null;
  }

  reload() {
    if (!this.filePath) {
      this.cached = null;
      this.loadError = 'NO_NEWS_FILE_CONFIGURED';
      return;
    }
    try {
      const stat = fs.statSync(this.filePath);
      if (this.cachedMtime === stat.mtimeMs && this.cached) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!raw || !Array.isArray(raw.events)) throw new Error('news file must contain an events array');
      const events = raw.events
        .map((e) => ({ ...e, timeMs: Date.parse(e.time) }))
        .filter((e) => Number.isFinite(e.timeMs));
      this.cached = {
        beforeMin: Number.isFinite(raw.blackoutMinutesBefore) ? raw.blackoutMinutesBefore : this.defaultBlackout,
        afterMin: Number.isFinite(raw.blackoutMinutesAfter) ? raw.blackoutMinutesAfter : this.defaultBlackout,
        events,
      };
      this.cachedMtime = stat.mtimeMs;
      this.loadError = null;
    } catch (err) {
      this.cached = null;
      this.cachedMtime = null;
      this.loadError = err.message;
    }
  }

  check(asOfMs) {
    this.reload();
    if (!this.cached) {
      return {
        blocked: this.failMode === 'closed',
        available: false,
        reason: 'NEWS_FEED_UNAVAILABLE',
        detail: this.loadError,
        event: null,
      };
    }
    const beforeMs = this.cached.beforeMin * 60_000;
    const afterMs = this.cached.afterMin * 60_000;
    for (const ev of this.cached.events) {
      const impact = String(ev.impact || 'HIGH').toUpperCase();
      const ccy = String(ev.currency || 'USD').toUpperCase();
      if (impact !== 'HIGH' || (ccy !== 'USD' && ccy !== 'ALL')) continue;
      if (asOfMs >= ev.timeMs - beforeMs && asOfMs <= ev.timeMs + afterMs) {
        return {
          blocked: true,
          available: true,
          reason: 'NEWS_BLACKOUT',
          event: { id: ev.id, title: ev.title, time: ev.time },
        };
      }
    }
    return { blocked: false, available: true, reason: null, event: null };
  }
}

module.exports = { NewsFilter };
