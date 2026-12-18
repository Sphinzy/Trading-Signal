'use strict';

const { validateCandidate } = require('./signal-validator');
const { generateSignal, computeFingerprint } = require('./signal-generator');
const { evaluateSignalOnCandle } = require('./signal-tracker');
const { formatSignalMessage, formatUpdateMessage } = require('../telegram/message-template');
const { tradingDayKey, closeTime } = require('../utils/time');
const { getLogger } = require('../utils/logger');

const log = getLogger('signal-manager');

/**
 * Coordinates deterministic validation, deduplication, atomic SQLite persistence,
 * outbox queueing, lifecycle updates, and restart recovery.
 */
class SignalManager {
  constructor({ db, config, market, displayTz = 'Asia/Bangkok', newsFilter = null }) {
    this.db = db;
    this.cfg = config;
    this.market = market;
    this.displayTz = displayTz;
    this.newsFilter = newsFilter;
  }

  /**
   * Evaluates strategy candidates + reports, records NO TRADE reasons, and atomically
   * creates + queues Telegram notifications for valid non-duplicate signals.
   */
  processStrategyOutput({ ctx, strategyOutput, dataTradable = { ok: true, reasons: [] } }) {
    const created = [];
    const rejected = [];
    const bh = this.cfg.tradingDay.boundaryHourNY;

    // Record strategy-level rejections (when no candidate was produced)
    for (const rep of strategyOutput.reports || []) {
      if (rep.candidateCount === 0) {
        this.db.recordSetup({
          strategy: rep.strategy,
          symbol: this.cfg.symbol,
          session: ctx.tradableWindow?.name || null,
          state: 'NO_TRADE',
          noTradeReason: rep.noTradeReason,
          evaluatedAt: ctx.asOfMs,
          trace: rep.trace,
        });
      }
    }

    const newsResult = this.newsFilter ? this.newsFilter.check(ctx.asOfMs) : { blocked: false, available: true, reason: null };

    for (const candidate of strategyOutput.candidates || []) {
      const fp = computeFingerprint(candidate);
      const dayKey = tradingDayKey(candidate.createdAt, bh);
      const windowKey = `${dayKey}:${candidate.window.name}:${candidate.strategy}`;
      const dailyStats = this.db.getDailyStats(dayKey);
      const windowSignalCount = this.db.countSignalsInWindow(windowKey);
      const lastStopAtMs = this.db.getLastStopAt();
      const isDuplicate = this.db.hasFingerprint(fp);

      const validation = validateCandidate({
        candidate,
        ctx,
        config: this.cfg,
        decimals: this.market.decimals,
        defaultSpread: this.market.defaultSpread,
        dataTradable,
        newsResult,
        dailyStats,
        windowSignalCount,
        lastStopAtMs,
        isDuplicate,
      });

      // Prevent overlapping open signal of same strategy & direction while active
      if (validation.valid) {
        const openSame = this.db
          .getOpenSignals()
          .some((s) => s.strategy === candidate.strategy && s.direction === candidate.direction && s.status === 'ACTIVE');
        if (openSame) {
          validation.valid = false;
          validation.reasons.push('ACTIVE_SETUP_PENDING');
          validation.failedGates.push('G13');
        }
      }

      if (!validation.valid) {
        this.db.recordSetup({
          strategy: candidate.strategy,
          symbol: candidate.symbol,
          direction: candidate.direction,
          session: candidate.window?.name,
          state: 'REJECTED',
          noTradeReason: validation.reasons.join('|'),
          evaluatedAt: ctx.asOfMs,
          meta: { score: validation.score?.total, rrChecked: validation.riskPlan?.rrChecked },
        });
        rejected.push({ candidate, reasons: validation.reasons, failedGates: validation.failedGates });
        log.info({ strategy: candidate.strategy, direction: candidate.direction, reasons: validation.reasons }, 'candidate rejected');
        continue;
      }

      const signal = generateSignal({ candidate, validation, config: this.cfg });
      const text = formatSignalMessage(signal, { decimals: this.market.decimals, displayTz: this.displayTz });

      const saved = this.db.transaction(() => {
        if (this.db.hasFingerprint(signal.fingerprint)) return false;
        this.db.insertSignal(signal);
        this.db.insertSignalEvent({
          signalId: signal.id,
          eventType: 'CREATED',
          eventTime: signal.createdAt,
          price: signal.entryRef,
        });
        this.db.enqueueOutbox({
          signalId: signal.id,
          eventType: 'CREATED',
          text,
          isReply: false,
          now: signal.createdAt,
        });
        this.db.incrementDailySignal(signal.tradingDay, signal.createdAt);
        return true;
      });

      if (saved) {
        this.db.recordSetup({
          strategy: signal.strategy,
          symbol: signal.symbol,
          direction: signal.direction,
          session: signal.session,
          state: 'PUBLISHED',
          evaluatedAt: ctx.asOfMs,
          meta: { signalId: signal.id, score: signal.score },
        });
        created.push(signal);
        log.info({ signalId: signal.id, direction: signal.direction, entryRef: signal.entryRef, sl: signal.sl, tp1: signal.tp1 }, 'signal created');
      }
    }

    return { created, rejected };
  }

  /**
   * Advances all open signals through a sorted slice of completed candles (M1 preferred, M5 fallback).
   * Idempotent: `(signal_id, event_type)` UNIQUE prevents duplicate events or Telegram messages.
   */
  trackCandles(candles, { tf = 'M1', currentBias = null } = {}) {
    if (!candles.length) return [];
    const emitted = [];
    const open = this.db.getOpenSignals();
    if (!open.length) return emitted;

    for (const initial of open) {
      let sig = initial;
      const existing = this.db.getSignalEvents(sig.id);
      const seenTypes = new Set(existing.map((e) => e.eventType));
      const minCloseExclusive = existing.reduce((m, e) => Math.max(m, e.eventTime), sig.createdAt);

      for (const candle of candles) {
        // Never re-evaluate candles already processed up to the signal's latest event
        // (prevents an older entry bar from tripping a newly tightened break-even SL).
        if (closeTime(candle.time, tf) <= minCloseExclusive) continue;

        const isSmc = sig.strategy === 'SMC_CONTINUATION';
        const res = evaluateSignalOnCandle(sig, candle, {
          tf,
          currentBias: isSmc ? null : currentBias,
          timeStopAtRollover: isSmc ? false : this.cfg.risk.timeStopAtRollover,
          boundaryHourNY: this.cfg.tradingDay.boundaryHourNY,
          existingEvents: existing,
        });
        if (!res.events.length) {
          sig = res.next;
          continue;
        }

        const freshEvents = res.events.filter((e) => !seenTypes.has(e.eventType));
        if (freshEvents.length) {
          this.db.transaction(() => {
            this.db.updateSignalState(sig.id, {
              status: res.next.status,
              effectiveSl: res.next.effectiveSl,
              tp1Hit: res.next.tp1Hit,
              tp2Hit: res.next.tp2Hit,
              tp3Hit: res.next.tp3Hit,
              realizedR: res.next.realizedR,
              triggeredAt: res.next.triggeredAt,
              closedAt: res.next.closedAt,
              closeReason: res.next.closeReason,
            });
            for (const ev of freshEvents) {
              const inserted = this.db.insertSignalEvent({
                signalId: sig.id,
                eventType: ev.eventType,
                eventTime: ev.eventTime,
                price: ev.price,
                realizedR: ev.realizedR,
                reason: ev.reason,
              });
              if (inserted) {
                const text = formatUpdateMessage(res.next, ev, { decimals: this.market.decimals, displayTz: this.displayTz });
                this.db.enqueueOutbox({
                  signalId: sig.id,
                  eventType: ev.eventType,
                  text,
                  isReply: true,
                  replyToMessageId: sig.telegramMessageId || null,
                  now: ev.eventTime,
                });
                existing.push(ev);
                seenTypes.add(ev.eventType);
                emitted.push({ signalId: sig.id, ...ev });
              }
            }
            // Keep SMC outcomes isolated so they never trigger ICT's daily loss stop or cooldown.
            if (!isSmc && res.closed && res.next.realizedR != null && res.next.triggeredAt != null) {
              this.db.recordDailyOutcome(sig.tradingDay, {
                deltaR: res.next.realizedR,
                isStop: res.next.status === 'STOPPED',
                eventTime: res.next.closedAt,
                dailyLossStopR: this.cfg.limits.dailyLossStopR,
              });
            }
          });
        }
        sig = res.next;
        if (res.closed) break;
      }
    }
    return emitted;
  }

  /**
   * Restart recovery: replays missed completed candles (M1 if available, else M5)
   * strictly in chronological order since `last_tracked_ms` (or earliest open signal).
   */
  recover(candlesByTf, { currentBias = null } = {}) {
    const open = this.db.getOpenSignals();
    if (!open.length) return [];
    const lastTracked = Number(this.db.getState('last_tracked_ms') || 0);
    const earliest = Math.min(...open.map((s) => s.createdAt));
    const useM1 = candlesByTf.M1 && candlesByTf.M1.length > 0;
    const tf = useM1 ? 'M1' : 'M5';
    const since = lastTracked > 0 ? Math.min(lastTracked, earliest - 1) : earliest - 1;
    const slice = (candlesByTf[tf] || []).filter((c) => c.time > since);
    const events = this.trackCandles(slice, { tf, currentBias });
    if (slice.length) {
      this.db.setState('last_tracked_ms', slice[slice.length - 1].time);
    }
    log.info({ openCount: open.length, replayedBars: slice.length, tf, recoveredEvents: events.length }, 'restart recovery completed');
    return events;
  }
}

module.exports = { SignalManager };
