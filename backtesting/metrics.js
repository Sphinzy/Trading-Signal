'use strict';

const { round } = require('../src/utils/math');

const MIN_SAMPLE_TRADES = 100;

/**
 * Computes backtesting performance statistics for a list of signals.
 * Does not make any profitability claims; reports sample-size sufficiency (< 100 warning).
 */
function computeMetrics(signals, { noTradeReasons = {} } = {}) {
  const closedTriggered = signals
    .filter((s) => s.triggeredAt != null && s.realizedR != null && ['COMPLETED', 'STOPPED', 'CLOSED_BE', 'EXPIRED'].includes(s.status))
    .sort((a, b) => (a.closedAt || 0) - (b.closedAt || 0));

  const wins = closedTriggered.filter((s) => s.realizedR > 0);
  const losses = closedTriggered.filter((s) => s.realizedR < 0);
  const breakevens = closedTriggered.filter((s) => s.realizedR === 0);

  const grossWinR = wins.reduce((a, s) => a + s.realizedR, 0);
  const grossLossR = Math.abs(losses.reduce((a, s) => a + s.realizedR, 0));
  const totalR = grossWinR - grossLossR;

  let cumR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  const equity = [];

  closedTriggered.forEach((s, i) => {
    cumR = round(cumR + s.realizedR, 3);
    if (cumR > peakR) peakR = cumR;
    const dd = round(peakR - cumR, 3);
    if (dd > maxDrawdownR) maxDrawdownR = dd;
    equity.push({ index: i + 1, signalId: s.id, closedAt: s.closedAt, r: s.realizedR, cumR, drawdownR: dd });
  });

  const n = closedTriggered.length;
  const avgWinR = wins.length ? grossWinR / wins.length : 0;
  const avgLossR = losses.length ? grossLossR / losses.length : 0;
  const avgPlannedRR1 = signals.length ? signals.reduce((a, s) => a + (s.rr1 || 0), 0) / signals.length : 0;
  const avgPlannedRRFinal = signals.length
    ? signals.reduce((a, s) => a + (s.rr3 ?? s.rr2 ?? s.rr1 ?? 0), 0) / signals.length
    : 0;
  const profitFactor = grossLossR > 0 ? round(grossWinR / grossLossR, 2) : grossWinR > 0 ? Infinity : null;

  const pct = (count, denom) => (denom ? round((count / denom) * 100, 2) : 0);

  return {
    totalSignals: signals.length,
    triggeredClosed: n,
    pendingExpired: signals.filter((s) => s.status === 'EXPIRED' && s.triggeredAt == null).length,
    invalidated: signals.filter((s) => s.status === 'INVALIDATED').length,
    stillOpen: signals.filter((s) => !['COMPLETED', 'STOPPED', 'CLOSED_BE', 'INVALIDATED', 'EXPIRED'].includes(s.status)).length,
    wins: wins.length,
    losses: losses.length,
    breakevens: breakevens.length,
    winRate: pct(wins.length, n),
    avgWinR: round(avgWinR, 3),
    avgLossR: round(avgLossR, 3),
    avgPlannedRR1: round(avgPlannedRR1, 2),
    avgPlannedRRFinal: round(avgPlannedRRFinal, 2),
    profitFactor,
    totalR: round(totalR, 3),
    maxDrawdownR: round(maxDrawdownR, 3),
    expectancyR: n ? round(totalR / n, 3) : 0,
    tp1Rate: pct(closedTriggered.filter((s) => s.tp1Hit).length, n),
    tp2Rate: pct(closedTriggered.filter((s) => s.tp2Hit).length, n),
    tp3Rate: pct(closedTriggered.filter((s) => s.tp3Hit).length, n),
    bySession: groupMetrics(signals, (s) => s.session),
    byStrategy: groupMetrics(signals, (s) => s.strategy),
    sampleSufficient: n >= MIN_SAMPLE_TRADES,
    minSampleTrades: MIN_SAMPLE_TRADES,
    equity,
    noTradeReasons: sortHistogram(noTradeReasons),
  };
}

function groupMetrics(signals, keyFn) {
  const buckets = new Map();
  for (const s of signals) {
    const k = keyFn(s) || 'UNKNOWN';
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(s);
  }
  const out = {};
  for (const [k, list] of buckets.entries()) {
    const closed = list.filter((s) => s.triggeredAt != null && s.realizedR != null);
    const wins = closed.filter((s) => s.realizedR > 0).length;
    const totalR = closed.reduce((a, s) => a + s.realizedR, 0);
    out[k] = {
      signals: list.length,
      triggeredClosed: closed.length,
      wins,
      winRate: closed.length ? round((wins / closed.length) * 100, 2) : 0,
      totalR: round(totalR, 3),
      expectancyR: closed.length ? round(totalR / closed.length, 3) : 0,
    };
  }
  return out;
}

function sortHistogram(obj) {
  return Object.fromEntries(Object.entries(obj).sort((a, b) => b[1] - a[1]));
}

module.exports = { computeMetrics, MIN_SAMPLE_TRADES };
