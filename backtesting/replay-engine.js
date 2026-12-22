'use strict';

const { closeTime, tradingDayStart, tradingDayKey } = require('../src/utils/time');
const { aggregate } = require('../src/data/aggregator');
const { analyzeContext } = require('../src/ict/ict-engine');
const { getActiveSessions } = require('../src/ict/kill-zones');
const { StrategyManager } = require('../src/strategies/strategy-manager');
const { validateCandidate } = require('../src/signals/signal-validator');
const { generateSignal, computeFingerprint } = require('../src/signals/signal-generator');
const { evaluateSignalOnCandle, TERMINAL } = require('../src/signals/signal-tracker');
const { computeMetrics } = require('./metrics');

function barClose(c, tf, bh) {
  if (tf === 'D1' && c.time === tradingDayStart(c.time, bh)) {
    return tradingDayStart(c.time + 25 * 3600_000, bh);
  }
  return closeTime(c.time, tf);
}

/**
 * Ensures all required timeframes exist, building missing higher timeframes from M5 (or M1).
 * Returns sorted ascending arrays.
 */
function prepareSeries(rawByTf, boundaryHourNY = 17) {
  const out = {
    M1: [...(rawByTf.M1 || [])].sort((a, b) => a.time - b.time),
    M5: [...(rawByTf.M5 || [])].sort((a, b) => a.time - b.time),
    M15: [...(rawByTf.M15 || [])].sort((a, b) => a.time - b.time),
    H1: [...(rawByTf.H1 || [])].sort((a, b) => a.time - b.time),
    H4: [...(rawByTf.H4 || [])].sort((a, b) => a.time - b.time),
    D1: [...(rawByTf.D1 || [])].sort((a, b) => a.time - b.time),
  };
  if (!out.M5.length && out.M1.length) out.M5 = aggregate(out.M1, 'M1', 'M5', { boundaryHourNY });
  if (!out.M15.length && out.M5.length) out.M15 = aggregate(out.M5, 'M5', 'M15', { boundaryHourNY });
  if (!out.H1.length && out.M15.length) out.H1 = aggregate(out.M15, 'M15', 'H1', { boundaryHourNY });
  if (!out.H4.length && out.H1.length) out.H4 = aggregate(out.H1, 'H1', 'H4', { boundaryHourNY });
  if (!out.H4.length && out.M15.length) out.H4 = aggregate(out.M15, 'M15', 'H4', { boundaryHourNY });
  if (!out.D1.length && out.H4.length) out.D1 = aggregate(out.H4, 'H4', 'D1', { boundaryHourNY });
  return out;
}

/**
 * Strict chronological, zero-look-ahead bar-by-bar replay engine.
 * Calls the exact same ICT engine, strategies, validator, and tracker as live mode.
 *
 * At step time `t` (M5 close), every timeframe slice contains ONLY candles with `closeTime <= t`.
 */
function runReplay({
  candlesByTf,
  config,
  defaultSpread = 0.3,
  slippage = 0,
  decimals = 2,
  fromMs = -Infinity,
  toMs = Infinity,
  warmupM5 = 20,
}) {
  const bh = config.tradingDay.boundaryHourNY;
  const series = prepareSeries(candlesByTf, bh);
  const m5 = series.M5;
  const trackTf = series.M1.length ? 'M1' : 'M5';
  const trackSeries = series[trackTf];

  const ptr = { D1: 0, H4: 0, H1: 0, M15: 0, M5: 0, M1: 0, track: 0 };
  const closeCache = {};
  for (const tf of ['D1', 'H4', 'H1', 'M15', 'M5', 'M1']) {
    closeCache[tf] = series[tf].map((c) => barClose(c, tf, bh));
  }
  const trackCloses = closeCache[trackTf];

  const sliceAt = (tf, t) => {
    const arr = series[tf];
    const closes = closeCache[tf];
    while (ptr[tf] < arr.length && closes[ptr[tf]] <= t) ptr[tf]++;
    const win = config.windows[tf] || 400;
    const start = Math.max(0, ptr[tf] - win);
    return arr.slice(start, ptr[tf]);
  };

  const strategies = new StrategyManager();
  const signals = [];
  const openSignals = []; // references into `signals`
  const eventsBySignal = new Map();
  const fingerprints = new Set();
  const dailyStatsMap = new Map();
  const windowCounts = new Map();
  const noTradeReasons = {};
  let lastStopAtMs = null;
  let lastH4Count = 0;
  let lastBias = null;

  const bump = (r) => {
    noTradeReasons[r] = (noTradeReasons[r] || 0) + 1;
  };
  const getDay = (k) => {
    if (!dailyStatsMap.has(k)) dailyStatsMap.set(k, { tradingDay: k, signalCount: 0, realizedR: 0, lossStopped: false });
    return dailyStatsMap.get(k);
  };

  const advanceTracking = (t, currentBias) => {
    while (ptr.track < trackSeries.length && trackCloses[ptr.track] <= t) {
      const bar = trackSeries[ptr.track++];
      for (let i = openSignals.length - 1; i >= 0; i--) {
        const sig = openSignals[i];
        const existing = eventsBySignal.get(sig.id) || [];
        const minClose = existing.reduce((m, e) => Math.max(m, e.eventTime), sig.createdAt);
        if (trackCloses[ptr.track - 1] <= minClose) continue;

        const res = evaluateSignalOnCandle(sig, bar, {
          tf: trackTf,
          currentBias,
          timeStopAtRollover: config.risk.timeStopAtRollover,
          boundaryHourNY: bh,
          existingEvents: existing,
        });
        Object.assign(sig, res.next);
        if (res.events.length) {
          existing.push(...res.events);
          eventsBySignal.set(sig.id, existing);
        }
        if (res.closed || TERMINAL.has(sig.status)) {
          openSignals.splice(i, 1);
          if (sig.triggeredAt != null && sig.realizedR != null) {
            const ds = getDay(sig.tradingDay);
            ds.realizedR = Number((ds.realizedR + sig.realizedR).toFixed(3));
            if (ds.realizedR <= config.limits.dailyLossStopR) ds.lossStopped = true;
            if (sig.status === 'STOPPED') lastStopAtMs = sig.closedAt;
          }
        }
      }
    }
  };

  for (let i = 0; i < m5.length; i++) {
    const t = closeCache.M5[i];
    if (t < fromMs) {
      // Advance tracking pointer up to fromMs without emitting signals before the window
      while (ptr.track < trackSeries.length && trackCloses[ptr.track] <= t) ptr.track++;
      continue;
    }
    if (t > toMs) break;

    // Peek H4 advance for pending-signal bias-flip tracking
    const h4Slice = sliceAt('H4', t);
    const h4Changed = h4Slice.length !== lastH4Count;
    lastH4Count = h4Slice.length;

    const active = getActiveSessions(t, config.sessions, bh);
    const inCandidateWindow = active.some(
      (s) => s.tradable || (config.silverBullet.enabled && s.name === (config.silverBullet.window || 'SILVER_BULLET'))
    );
    const hasPending = openSignals.some((s) => s.status === 'ACTIVE');

    if (!inCandidateWindow && !(h4Changed && hasPending)) {
      advanceTracking(t, null);
      if (i >= warmupM5) bump('OUTSIDE_SESSION');
      continue;
    }

    const snap = {
      D1: sliceAt('D1', t),
      H4: h4Slice,
      H1: sliceAt('H1', t),
      M15: sliceAt('M15', t),
      M5: sliceAt('M5', t),
      M1: [],
    };
    const ctx = analyzeContext(snap, { asOfMs: t, config });
    lastBias = ctx.dailyBias.bias;

    // Always track open trades on completed bars up to `t` BEFORE evaluating new entries
    advanceTracking(t, lastBias);

    if (!inCandidateWindow || i < warmupM5) continue;

    const stratOut = strategies.evaluate(ctx, config);
    for (const rep of stratOut.reports) {
      if (rep.candidateCount === 0 && rep.noTradeReason) {
        bump(`${rep.strategy}:${rep.noTradeReason}`);
      }
    }

    for (const candidate of stratOut.candidates) {
      const fp = computeFingerprint(candidate);
      const dayKey = tradingDayKey(t, bh);
      const windowKey = `${dayKey}:${candidate.window.name}:${candidate.strategy}`;
      const latest = ctx.latestCandle;
      const spreadWithSlip = (latest && Number.isFinite(latest.spread) ? latest.spread : defaultSpread) + slippage;
      // Inject effective spread + slippage into latestCandle clone for risk/spread check
      const ctxEff = latest ? { ...ctx, latestCandle: { ...latest, spread: spreadWithSlip } } : ctx;

      const val = validateCandidate({
        candidate,
        ctx: ctxEff,
        config,
        decimals,
        defaultSpread: defaultSpread + slippage,
        dailyStats: getDay(dayKey),
        windowSignalCount: windowCounts.get(windowKey) || 0,
        lastStopAtMs,
        isDuplicate: fingerprints.has(fp),
      });

      if (val.valid && openSignals.some((s) => s.strategy === candidate.strategy && s.direction === candidate.direction && s.status === 'ACTIVE')) {
        val.valid = false;
        val.reasons.push('ACTIVE_SETUP_PENDING');
      }

      if (!val.valid) {
        for (const r of val.reasons) bump(r);
        continue;
      }

      const sig = generateSignal({ candidate, validation: val, config });
      fingerprints.add(sig.fingerprint);
      signals.push(sig);
      openSignals.push(sig);
      eventsBySignal.set(sig.id, [{ eventType: 'CREATED', eventTime: t, price: sig.entryRef }]);
      getDay(dayKey).signalCount += 1;
      windowCounts.set(windowKey, (windowCounts.get(windowKey) || 0) + 1);
    }
  }

  return {
    signals,
    metrics: computeMetrics(signals, { noTradeReasons }),
    trackTimeframe: trackTf,
    barsEvaluated: m5.filter((c, i) => closeCache.M5[i] >= fromMs && closeCache.M5[i] <= toMs).length,
    range: {
      startMs: m5.length ? Math.max(fromMs, closeCache.M5[0]) : null,
      endMs: m5.length ? Math.min(toMs, closeCache.M5[m5.length - 1]) : null,
    },
  };
}

/**
 * Chronological In-Sample (first `split` fraction) and Out-of-Sample (remainder) evaluation.
 */
function runSplitBacktest(opts) {
  const split = opts.split ?? 0.7;
  const bh = opts.config.tradingDay.boundaryHourNY;
  const series = prepareSeries(opts.candlesByTf, bh);
  const full = runReplay({ ...opts, candlesByTf: series });
  const m5 = series.M5;
  if (m5.length < 10) return { full, inSample: null, outOfSample: null, splitMs: null };
  const splitIdx = Math.floor(m5.length * split);
  const splitMs = barClose(m5[splitIdx], 'M5', bh);
  const isSignals = full.signals.filter((s) => s.createdAt < splitMs);
  const oosSignals = full.signals.filter((s) => s.createdAt >= splitMs);
  return {
    splitMs,
    splitRatio: split,
    full,
    inSample: computeMetrics(isSignals),
    outOfSample: computeMetrics(oosSignals),
  };
}

module.exports = { runReplay, runSplitBacktest, prepareSeries };
