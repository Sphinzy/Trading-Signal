'use strict';

const { tfMs, closeTime } = require('../utils/time');
const { isMarketClosed } = require('../data/data-validator');
const { analyzeContext } = require('../ict/ict-engine');
const { StrategyManager } = require('../strategies/strategy-manager');
const { smcFingerprint, STRATEGY_ID: SMC_STRATEGY_ID } = require('../smc/smc-runner');
const { formatHeartbeatMessage } = require('../telegram/message-template');
const { getLogger } = require('../utils/logger');

const log = getLogger('scheduler');

/**
 * 1-minute monitoring scheduler with strict completed-M5 entry confirmation:
 *   - Every 60 seconds: refreshes market data (M5, M15, H1, H4; D1 on rollover for ICT),
 *     updates H4 + H1 overall bias, monitors M15 liquidity sweeps & M5 FVG retests, tracks open
 *     signals on completed M5 candles, logs live status, and sends configurable Telegram heartbeats.
 *   - Only when a NEW completed M5 candle closes: performs ICT + SMC entry confirmation,
 *     reconciles agreement ([ICT + SMC]) vs conflicts, and prevents duplicate signals.
 *   - M1 is NEVER requested by the scheduler and NEVER used for entry confirmation.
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
    heartbeat = null,
    displayTz = 'Asia/Bangkok',
    decimals = 2,
    requiredTfs = null,
    smcRequiredTfs = null,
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
    this.entryTf = 'M5'; // Enforced M5-only entry confirmation (never M1)
    this.checkIntervalMinutes = Math.max(1, Math.min(5, Number(checkIntervalMinutes) || 1));
    this.heartbeat = heartbeat || config.heartbeat || { enabled: false, intervalMinutes: 60, sendOnStart: false };
    this.displayTz = displayTz;
    this.decimals = decimals;
    this.requiredTfs = requiredTfs || ['D1', 'H4', 'H1', 'M15', 'M5'];
    this.smcRequiredTfs = smcRequiredTfs || ['H4', 'H1', 'M15', 'M5'];
    this.timer = null;
    this.running = false;
    this.stopped = false;
    this.lastM5Processed = Number(db.getState('last_m5_ms') || 0);
    this.lastHeartbeatAt = Number(db.getState('last_heartbeat_ms') || 0);
    this.lastTickAt = null;
    this.nextRunAt = null;
    this.lastStatus = null;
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
    const tfs = new Set(['M5', 'M15', 'H1', 'H4']);
    if (this.enableIct) tfs.add('D1');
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
      for (const tf of tfs) {
        if (snap[tf]?.length) this.db.upsertCandles(this.cfg.symbol, tf, snap[tf]);
      }
    });
    this.sm.recover(snap);
    await this.notifier.flush();
    log.info(
      { enableIct: this.enableIct, enableSmc: this.enableSmc, entryTf: this.entryTf, tfs },
      'scheduler bootstrap complete'
    );
  }

  summarizeLiquidity(ctx, smcAnalysis, asOfMs) {
    if (smcAnalysis?.liquidityStatus && smcAnalysis.liquidityStatus !== 'Waiting for sweep' && !smcAnalysis.liquidityStatus.startsWith('Waiting')) {
      return smcAnalysis.liquidityStatus;
    }
    if (ctx) {
      const recent = (ctx.sweeps || []).filter((s) => asOfMs - s.confirmedAt <= 3 * 3600_000);
      if (recent.length) {
        const last = recent[recent.length - 1];
        return `${last.side} sweep @ ${last.level.toFixed(this.decimals)} (${last.tf})`;
      }
    }
    return smcAnalysis?.liquidityStatus || 'Waiting for sweep';
  }

  summarizeM5Entry(ctx, smcAnalysis, created, isNewM5) {
    if (created && created.length) return `Signal confirmed (${created.map((s) => `${s.direction}`).join(', ')})`;
    const fvgs = ctx?.pdArraysByTf?.M5?.fvg || [];
    const recentFresh = fvgs.filter((z) => z.state === 'FRESH' || z.state === 'MITIGATED').slice(-1)[0];
    if (smcAnalysis?.entryStatus && smcAnalysis.entryStatus.startsWith('FVG retest')) {
      return smcAnalysis.entryStatus;
    }
    if (recentFresh && recentFresh.state === 'FRESH') {
      return `Monitoring ${recentFresh.direction === 'BULLISH' ? 'Bullish' : 'Bearish'} FVG [${recentFresh.bottom.toFixed(this.decimals)}–${recentFresh.top.toFixed(this.decimals)}]`;
    }
    if (!isNewM5) return 'Waiting for M5 close / FVG retest';
    return smcAnalysis?.entryStatus || 'Waiting for FVG retest';
  }

  maybeEnqueueHeartbeat(status, now) {
    if (!this.heartbeat?.enabled) return false;
    const intervalMs = Math.max(1, Number(this.heartbeat.intervalMinutes) || 60) * 60_000;
    const firstSend = this.lastHeartbeatAt === 0;
    const due = firstSend
      ? Boolean(this.heartbeat.sendOnStart)
      : now - this.lastHeartbeatAt >= intervalMs;
    if (!due) {
      if (firstSend && !this.heartbeat.sendOnStart) {
        this.lastHeartbeatAt = now;
        this.db.setState('last_heartbeat_ms', now, now);
      }
      return false;
    }
    const text = formatHeartbeatMessage(status, { displayTz: this.displayTz });
    const eventKey = `HEARTBEAT:${Math.floor(now / 60_000)}`;
    const queued = this.db.enqueueOutbox({ signalId: null, eventType: eventKey, text, isReply: false, now });
    if (queued) {
      this.lastHeartbeatAt = now;
      this.db.setState('last_heartbeat_ms', now, now);
    }
    return queued;
  }

  /** Runs a single 60-second monitoring cycle (strictly completed-M5 entry confirmation). */
  async tick({ forceAnalyze = false, skipRefresh = false } = {}) {
    if (this.running) return { skipped: true, reason: 'ALREADY_RUNNING' };
    this.running = true;
    const now = this.now();
    this.lastTickAt = now;
    const nextScanAt = this.computeNextRun(now);

    try {
      await this.notifier.flush();

      if (isMarketClosed(now)) {
        const openWhileClosed = this.db.getOpenSignals().length;
        const closedFlushDone = this.lastClosedTrackAt && now - this.lastClosedTrackAt < 45 * 60_000;
        let trackedEvents = [];
        if (openWhileClosed > 0 && !closedFlushDone) {
          if (!skipRefresh) await this.cm.refresh(['M5']);
          const snapClosed = this.cm.snapshot(['M5']);
          trackedEvents = this.sm.trackCandles(snapClosed.M5, { tf: 'M5' });
          this.lastClosedTrackAt = now;
          await this.notifier.flush();
        }
        this.lastStatus = {
          symbol: this.cfg.symbol,
          decimals: this.decimals,
          botState: 'ONLINE (MARKET CLOSED)',
          overallBias: this.lastStatus?.overallBias || 'NEUTRAL',
          h4Trend: this.lastStatus?.h4Trend || 'UNDEFINED',
          h1Trend: this.lastStatus?.h1Trend || 'UNDEFINED',
          m15Liquidity: 'Market closed',
          m5Entry: 'Market closed',
          price: this.lastStatus?.price ?? null,
          lastScanAt: now,
          nextScanAt,
        };
        this.maybeEnqueueHeartbeat(this.lastStatus, now);
        await this.notifier.flush();
        log.info(
          { trackedEvents: trackedEvents.length, nextRunAt: new Date(nextScanAt).toISOString() },
          openWhileClosed > 0 && !closedFlushDone
            ? 'Minute check: market closed (final tracking pass complete)'
            : 'Minute check: market closed'
        );
        return { skipped: true, reason: 'MARKET_CLOSED', trackedEvents };
      }
      this.lastClosedTrackAt = null;

      // Refresh H4, H1, M15, M5 every 60s so trend, liquidity & FVG status stay fresh.
      // D1 refreshes on day change or when missing when ICT is enabled.
      // M1 is intentionally never requested by the live scheduler.
      const openCount = this.db.getOpenSignals().length;
      const toRefresh = ['M5', 'M15', 'H1', 'H4'];
      if (this.enableIct) {
        const lastM5Close = this.lastM5Processed > 0 ? this.lastM5Processed + tfMs('M5') : 0;
        const needD1 = !this.cm.series('D1').length || Math.floor(now / tfMs('D1')) !== Math.floor(lastM5Close / tfMs('D1'));
        if (needD1 || forceAnalyze) toRefresh.push('D1');
      }

      if (!skipRefresh && toRefresh.length) {
        await this.cm.refresh(toRefresh);
      }

      const snap = this.cm.snapshot(['D1', 'H4', 'H1', 'M15', 'M5']);
      const latestM5 = snap.M5[snap.M5.length - 1];
      const result = { created: [], rejected: [], smcCreated: null, trackedEvents: [], isNewM5: false };

      if (!latestM5) {
        log.warn({ nextRunAt: new Date(nextScanAt).toISOString() }, 'Minute check: no completed M5 candles available');
        return result;
      }

      const isNewM5 = forceAnalyze || latestM5.time > this.lastM5Processed;
      result.isNewM5 = isNewM5;
      const asOfMs = closeTime(latestM5.time, 'M5');

      if (!skipRefresh && isNewM5) {
        this.db.transaction(() => {
          for (const tf of toRefresh) {
            if (snap[tf]?.length) this.db.upsertCandles(this.cfg.symbol, tf, snap[tf].slice(-50));
          }
        });
      }

      // 1) Update H4 + H1 overall bias & M15/M5 context EVERY minute (status & monitoring)
      let ctx = null;
      if (this.enableIct) {
        try {
          ctx = analyzeContext(snap, { asOfMs, config: this.cfg });
        } catch (err) {
          log.error({ err: err.message }, 'ICT context analysis failed');
        }
      }

      // 2) Track open signals every minute on completed M5 candles (never M1)
      if (openCount > 0) {
        result.trackedEvents = this.sm.trackCandles(snap.M5, {
          tf: 'M5',
          currentBias: ctx?.dailyBias?.bias ?? null,
        });
      }

      // 3) Run pure SMC status analysis every minute (no side effects until a new M5 candle closes)
      let smcAnalysis = null;
      if (this.enableSmc) {
        try {
          const smcTradable = this.cm.isTradable(this.smcRequiredTfs);
          const requireH4 = this.smcRequiredTfs.includes('H4');
          smcAnalysis = this.smcRunner.analyze({
            h4: snap.H4,
            h1: snap.H1,
            m15: snap.M15,
            m5: snap.M5,
            entryTf: 'M5',
            requireH4,
            dataTradable: smcTradable,
          });
        } catch (err) {
          log.error({ err: err.message }, 'SMC analysis failed');
        }
      }

      // 4) Entry confirmation & signal emission: strictly ONCE per newly completed M5 candle!
      let ictSummary = null;
      let smcSummary = null;
      if (isNewM5) {
        const smcSig = smcAnalysis?.signal || null;
        const smcFp = smcSig ? smcFingerprint(smcSig) : null;
        let smcConsumed = false;

        if (this.enableIct && ctx) {
          try {
            const dataTradable = this.cm.isTradable(this.requiredTfs);
            const strategyOutput = this.strategies.evaluate(ctx, this.cfg);
            const processed = this.sm.processStrategyOutput({
              ctx,
              strategyOutput,
              dataTradable,
              smcSignal: smcSig,
              smcFingerprint: smcFp,
              recordNoTrade: true,
            });
            result.created = processed.created;
            result.rejected = processed.rejected;
            smcConsumed = processed.smcConsumed;
            ictSummary = {
              bias: ctx.dailyBias.bias,
              h4: ctx.dailyBias.h4,
              h1: ctx.dailyBias.h1,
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

        if (this.enableSmc && smcAnalysis) {
          try {
            if (!smcSig) {
              if (!String(smcAnalysis.reason || '').startsWith('DATA_UNHEALTHY:')) {
                this.db.recordSetup({
                  strategy: SMC_STRATEGY_ID,
                  symbol: this.cfg.symbol,
                  state: 'NO_TRADE',
                  noTradeReason: smcAnalysis.reason,
                  evaluatedAt: asOfMs,
                });
              }
              smcSummary = { signal: null, reason: smcAnalysis.reason };
            } else if (smcConsumed) {
              smcSummary = { signal: result.created[0]?.id || null, reason: result.created.length ? 'MERGED_ICT_SMC' : 'CONFLICTING_ICT_SMC_SIGNALS' };
            } else {
              // Reject SMC if it conflicts with or duplicates an already-open signal.
              const openNow = this.db.getOpenSignals();
              const conflictsOpen = openNow.some((s) => s.direction !== smcSig.signal);
              const atrM5 = ctx?.atr?.M5 || 2;
              const dupOpen = openNow.some(
                (s) => s.direction === smcSig.signal && Math.abs(asOfMs - s.createdAt) <= 15 * 60_000 && Math.abs(smcSig.entry - s.entryRef) <= atrM5
              );
              if (conflictsOpen) {
                this.db.recordSetup({
                  strategy: SMC_STRATEGY_ID,
                  symbol: this.cfg.symbol,
                  direction: smcSig.signal,
                  state: 'REJECTED',
                  noTradeReason: 'CONFLICTS_WITH_OPEN_SIGNAL',
                  evaluatedAt: asOfMs,
                });
                smcSummary = { signal: null, reason: 'CONFLICTS_WITH_OPEN_SIGNAL' };
              } else if (dupOpen) {
                smcSummary = { signal: null, reason: 'CROSS_STRATEGY_DUPLICATE' };
              } else {
                const pub = this.smcRunner.publish(smcSig, asOfMs);
                result.smcCreated = pub.created;
                smcSummary = { signal: pub.created ? pub.created.id : null, reason: pub.reason };
              }
            }
          } catch (err) {
            log.error({ err: err.message }, 'SMC publish failed');
          }
        }

        this.lastM5Processed = latestM5.time;
        this.db.setState('last_m5_ms', latestM5.time, now);
      } else {
        ictSummary = ctx ? { bias: ctx.dailyBias.bias, h4: ctx.dailyBias.h4, h1: ctx.dailyBias.h1, waiting: 'M5_CLOSE' } : null;
        smcSummary = smcAnalysis ? { bias: smcAnalysis.bias, reason: smcAnalysis.reason, waiting: 'M5_CLOSE' } : null;
      }

      const overallBias = ctx?.dailyBias?.bias || smcAnalysis?.bias || 'NEUTRAL';
      const h4Trend = ctx?.dailyBias?.h4 || smcAnalysis?.h4Bias || 'UNDEFINED';
      const h1Trend = ctx?.dailyBias?.h1 || smcAnalysis?.h1Bias || 'UNDEFINED';
      const allCreated = [...result.created, ...(result.smcCreated ? [result.smcCreated] : [])];

      this.lastStatus = {
        symbol: this.cfg.symbol,
        decimals: this.decimals,
        botState: 'ONLINE',
        overallBias,
        h4Trend,
        h1Trend,
        m15Liquidity: this.summarizeLiquidity(ctx, smcAnalysis, asOfMs),
        m5Entry: this.summarizeM5Entry(ctx, smcAnalysis, allCreated, isNewM5),
        price: latestM5.close,
        entryTimeframe: 'M5',
        lastM5CloseUtc: new Date(asOfMs).toISOString(),
        lastScanAt: now,
        nextScanAt,
        openSignals: this.db.getOpenSignals().length,
      };

      this.maybeEnqueueHeartbeat(this.lastStatus, now);

      log.info(
        {
          entryTf: 'M5',
          isNewM5,
          m5CloseUtc: new Date(asOfMs).toISOString(),
          price: this.lastStatus.price,
          overallBias,
          h4Trend,
          h1Trend,
          m15Liquidity: this.lastStatus.m15Liquidity,
          m5Entry: this.lastStatus.m5Entry,
          openSignals: this.lastStatus.openSignals,
          trackedEvents: result.trackedEvents.length,
          ict: ictSummary,
          smc: smcSummary,
          nextRunAt: new Date(nextScanAt).toISOString(),
        },
        isNewM5 ? 'Minute scan complete (new M5 candle confirmed)' : 'Minute scan complete (monitoring)'
      );

      if (snap.M5.length) {
        const latestTrackTime = snap.M5[snap.M5.length - 1].time;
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

  /** Schedules next tick aligned to `checkIntervalMinutes` (default 1 min) + `closeGraceSec`. */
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
      { checkIntervalMinutes: this.checkIntervalMinutes, entryTf: 'M5', nextRunAt: new Date(this.nextRunAt).toISOString() },
      `scheduler started (scans every ${this.checkIntervalMinutes} minute${this.checkIntervalMinutes === 1 ? '' : 's'}, M5-only entry confirmation)`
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
