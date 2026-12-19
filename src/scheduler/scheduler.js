'use strict';

const { tfMs, closeTime } = require('../utils/time');
const { isMarketClosed } = require('../data/data-validator');
const { analyzeContext } = require('../ict/ict-engine');
const { StrategyManager } = require('../strategies/strategy-manager');
const { getLogger } = require('../utils/logger');

const log = getLogger('scheduler');

/**
 * Aligns polling to completed M1 (tracking) and M5 (analysis) candle closes + grace.
 * Prevents overlapping runs and never crashes the process on transient errors.
 */
class Scheduler {
  constructor({
    candleManager,
    signalManager,
    smcRunner = null,
    notifier,
    db,
    config,
    strategyManager = new StrategyManager(),
    now = () => Date.now(),
    enableIct = true,
    enableSmc = false,
    checkIntervalMinutes = 1,
    requiredTfs = ['D1', 'H4', 'M15', 'M5'],
    smcRequiredTfs = ['H1', 'M15', 'M5'],
  }) {
    this.cm = candleManager;
    this.sm = signalManager;
    this.smcRunner = smcRunner;
    this.notifier = notifier;
    this.db = db;
    this.cfg = config;
    this.strategies = strategyManager;
    this.now = now;
    this.enableIct = Boolean(enableIct);
    this.enableSmc = Boolean(enableSmc && smcRunner);
    this.checkIntervalMinutes = Math.max(1, Math.min(5, Number(checkIntervalMinutes) || 1));
    this.requiredTfs = requiredTfs;
    this.smcRequiredTfs = smcRequiredTfs;
    this.timer = null;
    this.running = false;
    this.stopped = false;
    this.lastM5Processed = Number(db.getState('last_m5_ms') || 0);
    this.lastTickAt = null;
    this.nextRunAt = null;
    this.lastError = null;
  }

  /** Computes the next wall-clock tick aligned to `checkIntervalMinutes` + `closeGraceSec`. */
  computeNextRun(fromMs = this.now()) {
    const intervalMs = this.checkIntervalMinutes * 60_000;
    const graceMs = (this.cfg.data.closeGraceSec || 5) * 1000;
    const bucket = Math.floor(fromMs / intervalMs) * intervalMs;
    let next = bucket + graceMs;
    if (next <= fromMs) next += intervalMs;
    return next;
  }

  allTimeframes() {
    const tfs = new Set(['M1', 'M5', 'M15']);
    if (this.enableIct) { tfs.add('H4'); tfs.add('D1'); }
    if (this.enableSmc) tfs.add('H1');
    return [...tfs];
  }

  /** Initial bootstrap fetch + recovery replay of missed candles. */
  async bootstrap() {
    const tfs = this.allTimeframes();
    for (const tf of tfs) {
      this.cm.seed(tf, this.db.getCandles(this.cfg.symbol, tf, this.cfg.windows[tf] || 400));
    }
    await this.cm.refresh(tfs);
    const snap = this.cm.snapshot(tfs);
    this.db.transaction(() => {
      for (const [tf, list] of Object.entries(snap)) this.db.upsertCandles(this.cfg.symbol, tf, list);
    });
    this.sm.recover(snap);
    await this.notifier.flush();
    log.info({ enableIct: this.enableIct, enableSmc: this.enableSmc, tfs }, 'scheduler bootstrap complete');
  }

  /** Runs a single cycle: refresh candles, track open signals, analyze on new M5 close, flush outbox. */
  async tick({ forceAnalyze = false, skipRefresh = false } = {}) {
    if (this.running) return { skipped: true, reason: 'ALREADY_RUNNING' };
    this.running = true;
    const now = this.now();
    this.lastTickAt = now;

    try {
      // Always flush pending outbox messages (even during market close)
      await this.notifier.flush();

      if (isMarketClosed(now)) {
        // Perform one final tracking pass right after market close so open trades hitting
        // SL/TP/rollover time-stop on the closing 16:55-17:00 NY candle resolve immediately.
        const openWhileClosed = this.db.getOpenSignals().length;
        const closedFlushDone = this.lastClosedTrackAt && now - this.lastClosedTrackAt < 45 * 60_000;
        if (openWhileClosed > 0 && !closedFlushDone) {
          if (!skipRefresh) await this.cm.refresh(['M1', 'M5']);
          const snapClosed = this.cm.snapshot(['M1', 'M5']);
          const trackTf = snapClosed.M1.length ? 'M1' : 'M5';
          const events = this.sm.trackCandles(snapClosed[trackTf], { tf: trackTf });
          this.lastClosedTrackAt = now;
          await this.notifier.flush();
          return { skipped: true, reason: 'MARKET_CLOSED', trackedEvents: events };
        }
        return { skipped: true, reason: 'MARKET_CLOSED' };
      }
      this.lastClosedTrackAt = null;

      const openCount = this.db.getOpenSignals().length;
      const toRefresh = [];
      if (openCount > 0) toRefresh.push('M1');

      const m5Bucket = Math.floor(now / tfMs('M5')) * tfMs('M5');
      const expectedLastM5Open = m5Bucket - tfMs('M5');
      const isNewM5Window = forceAnalyze || expectedLastM5Open > this.lastM5Processed;
      const lastM5Close = this.lastM5Processed > 0 ? this.lastM5Processed + tfMs('M5') : 0;
      if (isNewM5Window) {
        toRefresh.push('M5', 'M15');
        if (this.enableSmc) {
          const needH1 = !this.cm.series('H1').length || Math.floor(now / tfMs('H1')) !== Math.floor(lastM5Close / tfMs('H1'));
          if (needH1 || forceAnalyze) toRefresh.push('H1');
        }
        if (this.enableIct) {
          const needH4 = !this.cm.series('H4').length || Math.floor(now / tfMs('H4')) !== Math.floor(lastM5Close / tfMs('H4'));
          const needD1 = !this.cm.series('D1').length || Math.floor(now / tfMs('D1')) !== Math.floor(lastM5Close / tfMs('D1'));
          if (needH4 || forceAnalyze) toRefresh.push('H4');
          if (needD1 || forceAnalyze) toRefresh.push('D1');
        }
      }

      if (!skipRefresh && toRefresh.length) {
        await this.cm.refresh(toRefresh);
        this.db.transaction(() => {
          for (const tf of toRefresh) {
            this.db.upsertCandles(this.cfg.symbol, tf, this.cm.series(tf).slice(-50));
          }
        });
      }

      const snap = this.cm.snapshot(['D1', 'H4', 'H1', 'M15', 'M5', 'M1']);
      const latestM5 = snap.M5[snap.M5.length - 1];
      let ctx = null;
      let result = { created: [], rejected: [], smcCreated: null, trackedEvents: [] };

      if (latestM5 && (forceAnalyze || latestM5.time > this.lastM5Processed)) {
        const asOfMs = closeTime(latestM5.time, 'M5');
        if (this.enableIct) {
          try {
            ctx = analyzeContext(snap, { asOfMs, config: this.cfg });
          } catch (err) {
            log.error({ err: err.message }, 'ICT context analysis failed');
          }
        }

        // Track open signals (both ICT and SMC) first using M1 (fallback M5)
        if (openCount > 0) {
          const trackTf = snap.M1.length ? 'M1' : 'M5';
          result.trackedEvents = this.sm.trackCandles(snap[trackTf], { tf: trackTf, currentBias: ctx?.dailyBias?.bias ?? null });
        }

        // Run ICT independently (isolated try/catch so an ICT error never stops SMC)
        let ictSummary = null;
        if (this.enableIct && ctx) {
          try {
            const dataTradable = this.cm.isTradable(this.requiredTfs);
            const strategyOutput = this.strategies.evaluate(ctx, this.cfg);
            const processed = this.sm.processStrategyOutput({ ctx, strategyOutput, dataTradable });
            result.created = processed.created;
            result.rejected = processed.rejected;
            ictSummary = {
              bias: ctx.dailyBias.bias,
              session: ctx.tradableWindow?.name || null,
              signals: processed.created.length,
              reasons: processed.rejected.flatMap((r) => r.reasons).length
                ? processed.rejected.flatMap((r) => r.reasons)
                : strategyOutput.reports.filter((r) => r.noTradeReason).map((r) => `${r.strategy}:${r.noTradeReason}`),
            };
          } catch (err) {
            log.error({ err: err.message }, 'ICT evaluation failed');
          }
        }

        // Run SMC independently (isolated try/catch so an SMC error never stops ICT)
        let smcSummary = null;
        if (this.enableSmc) {
          try {
            const smcTradable = this.cm.isTradable(this.smcRequiredTfs);
            const smcRes = this.smcRunner.evaluate({
              h1: snap.H1,
              m15: snap.M15,
              m5: snap.M5,
              asOfMs,
              dataTradable: smcTradable,
            });
            result.smcCreated = smcRes.created;
            smcSummary = { signal: smcRes.created ? smcRes.created.id : null, reason: smcRes.reason };
          } catch (err) {
            log.error({ err: err.message }, 'SMC evaluation failed');
          }
        }

        this.lastM5Processed = latestM5.time;
        this.db.setState('last_m5_ms', latestM5.time, now);

        log.info(
          {
            candleCloseUtc: new Date(asOfMs).toISOString(),
            price: latestM5.close,
            ict: ictSummary,
            smc: smcSummary,
          },
          'M5 signal scan complete'
        );
      } else if (openCount > 0) {
        const trackTf = snap.M1.length ? 'M1' : 'M5';
        result.trackedEvents = this.sm.trackCandles(snap[trackTf], { tf: trackTf });
      }

      const trackSeries = snap.M1.length ? snap.M1 : snap.M5;
      if (trackSeries.length) {
        const latestTrackTime = trackSeries[trackSeries.length - 1].time;
        if (Number(this.db.getState('last_tracked_ms') || 0) !== latestTrackTime) {
          this.db.setState('last_tracked_ms', latestTrackTime, now);
        }
      }

      await this.notifier.flush();
      this.lastError = null;
      return result;
    } catch (err) {
      this.lastError = { message: err.message, at: now };
      log.error({ err: err.message }, 'scheduler tick failed');
      return { error: err.message };
    } finally {
      this.running = false;
    }
  }

  /** Schedules next tick aligned to `checkIntervalMinutes` (1 or 5 min) + `closeGraceSec`. */
  start() {
    this.stopped = false;
    const scheduleNext = () => {
      if (this.stopped) return;
      const now = this.now();
      const next = this.computeNextRun(now);
      this.nextRunAt = next;
      const delay = Math.max(500, next - now);
      this.timer = setTimeout(async () => {
        await this.tick();
        scheduleNext();
      }, delay);
      if (this.timer.unref) this.timer.unref();
    };
    scheduleNext();
    log.info(
      { checkIntervalMinutes: this.checkIntervalMinutes, nextRunAt: new Date(this.nextRunAt).toISOString() },
      'scheduler started (tracking & catch-up every check interval; ICT/SMC scans on every closed M5 candle)'
    );
  }

  stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    log.info('scheduler stopped');
  }
}

module.exports = { Scheduler };
