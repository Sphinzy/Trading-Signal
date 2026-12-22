'use strict';

const { calculateMarketStructure } = require('./market-structure');
const { detectLiquiditySweeps } = require('./liquidity');
const { detectFVG } = require('./fvg');
const { atrSeries, atrAt, body, range, isBull, isBear } = require('../utils/math');
const { round } = require('../utils/math');

const RISK_REWARD = [1, 2, 3];

function withIso(candles) {
  return candles.map((c) => (c.time_utc ? c : { ...c, time_utc: new Date(c.time).toISOString() }));
}

function resolveOverallBias({ h4Iso, h1Iso, requireH4 = false, allowModerateBias = true }) {
  const h1Structure = calculateMarketStructure(h1Iso);
  const h1Bias = h1Structure.bias;

  if (!h4Iso || h4Iso.length < 7) {
    if (requireH4) {
      return { bias: 'NEUTRAL', strength: 'NONE', h4Bias: 'UNDEFINED', h1Bias, reason: 'INSUFFICIENT_H4' };
    }
    return { bias: h1Bias, strength: 'H1', h4Bias: 'UNDEFINED', h1Bias, reason: h1Bias === 'NEUTRAL' ? 'NO_BIAS' : 'H1_ONLY' };
  }

  const h4Structure = calculateMarketStructure(h4Iso);
  const h4Bias = h4Structure.bias;

  if ((h4Bias === 'BULLISH' || h4Bias === 'BEARISH') && h4Bias === h1Bias) {
    return { bias: h4Bias, strength: 'STRONG', h4Bias, h1Bias, reason: 'H4_H1_ALIGNED' };
  }
  if ((h4Bias === 'BULLISH' || h4Bias === 'BEARISH') && (h1Bias === 'BULLISH' || h1Bias === 'BEARISH') && h4Bias !== h1Bias) {
    return { bias: 'NEUTRAL', strength: 'NONE', h4Bias, h1Bias, reason: 'H4_H1_CONFLICT' };
  }
  if (allowModerateBias && (h4Bias === 'BULLISH' || h4Bias === 'BEARISH')) {
    return { bias: h4Bias, strength: 'MODERATE', h4Bias, h1Bias, reason: 'H4_ONLY_H1_UNDEFINED' };
  }
  if (allowModerateBias && (h1Bias === 'BULLISH' || h1Bias === 'BEARISH')) {
    return { bias: h1Bias, strength: 'MODERATE', h4Bias, h1Bias, reason: 'H1_ONLY_H4_UNDEFINED' };
  }
  return { bias: 'NEUTRAL', strength: 'NONE', h4Bias, h1Bias, reason: 'NO_BIAS' };
}

function hasRecentObConfluence(candles, gap, isBuy) {
  const start = Math.max(0, gap.candleIndex - 5);
  const end = Math.max(0, gap.candleIndex - 1);
  for (let i = start; i <= end; i++) {
    const c = candles[i];
    const opp = isBuy ? isBear(c) : isBull(c);
    if (!opp) continue;
    const obTop = Math.max(c.open, c.close);
    const obBot = Math.min(c.open, c.close);
    if (obTop >= gap.bottom && obBot <= gap.top) return true;
  }
  return false;
}

function hasDisplacementBeforeFvg(candles, gap, isBuy) {
  const atr = atrSeries(candles, 14);
  const c2 = candles[gap.candleIndex - 1];
  if (!c2) return false;
  const r = range(c2);
  if (r <= 0) return false;
  const a = atrAt(atr, gap.candleIndex - 1, candles);
  const dirOk = isBuy ? isBull(c2) : isBear(c2);
  return dirOk && body(c2) >= 1.1 * a && body(c2) / r >= 0.55;
}

/**
 * Pure SMC Continuation engine.
 * Multi-timeframe workflow:
 *   H4 + H1 -> overall bias (falls back to H1-only if `h4` omitted and `requireH4` is false)
 *   M15     -> liquidity sweep
 *   M5      -> FVG retest + candle close confirmation (M1 entry confirmation is strictly blocked)
 *
 * @returns {{signal: object|null, reason: string|null, bias: string, h4Bias: string, h1Bias: string, liquidityStatus: string, entryStatus: string}}
 */
function analyzeSMC({
  h4 = null,
  h1,
  m15,
  m5,
  entryTf = 'M5',
  symbol = 'XAUUSD',
  decimals = 2,
  maxRetestAgeBars = 2,
  requireH4 = false,
  allowModerateBias = true,
}) {
  if (entryTf && entryTf !== 'M5') {
    return {
      signal: null,
      reason: 'NON_M5_ENTRY_BLOCKED',
      bias: 'NEUTRAL',
      h4Bias: 'UNDEFINED',
      h1Bias: 'UNDEFINED',
      liquidityStatus: 'Skipped (M5 entry only)',
      entryStatus: 'Blocked (non-M5 entry timeframe)',
    };
  }

  const fvgLookback = 12;
  const slLookback = 10;

  if (!h1 || h1.length < 10) {
    return { signal: null, reason: 'INSUFFICIENT_H1', bias: 'NEUTRAL', h4Bias: 'UNDEFINED', h1Bias: 'UNDEFINED', liquidityStatus: 'Waiting for H1 data', entryStatus: 'Waiting for H1 data' };
  }
  if (!m15 || m15.length < 10) {
    return { signal: null, reason: 'INSUFFICIENT_M15', bias: 'NEUTRAL', h4Bias: 'UNDEFINED', h1Bias: 'UNDEFINED', liquidityStatus: 'Waiting for M15 data', entryStatus: 'Waiting for M15 data' };
  }
  if (!m5 || m5.length < slLookback) {
    return { signal: null, reason: 'INSUFFICIENT_M5', bias: 'NEUTRAL', h4Bias: 'UNDEFINED', h1Bias: 'UNDEFINED', liquidityStatus: 'Waiting for M5 data', entryStatus: 'Waiting for M5 data' };
  }

  const h4Iso = h4 && h4.length ? withIso(h4) : null;
  const h1Iso = withIso(h1);
  const m15Iso = withIso(m15);
  const entryIso = withIso(m5);

  const biasInfo = resolveOverallBias({ h4Iso, h1Iso, requireH4, allowModerateBias });
  if (biasInfo.bias === 'NEUTRAL') {
    return {
      signal: null,
      reason: biasInfo.reason,
      bias: 'NEUTRAL',
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: biasInfo.reason === 'H4_H1_CONFLICT' ? 'Paused (H4/H1 conflict)' : 'Waiting for overall bias',
      entryStatus: 'Waiting for overall bias',
    };
  }

  const liquidity = detectLiquiditySweeps(m15Iso);
  const isBuy = biasInfo.bias === 'BULLISH' && liquidity.bullishSweep;
  const isSell = biasInfo.bias === 'BEARISH' && liquidity.bearishSweep;
  if (!isBuy && !isSell) {
    return {
      signal: null,
      reason: 'NO_MATCHING_SWEEP',
      bias: biasInfo.bias,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: 'Waiting for sweep',
      entryStatus: 'Waiting for M15 sweep',
    };
  }

  const expectedSweep = isBuy ? 'BULLISH_SWEEP' : 'BEARISH_SWEEP';
  const latestSweep = [...liquidity.events].reverse().find((ev) => ev.type === expectedSweep);
  if (!latestSweep) {
    return {
      signal: null,
      reason: 'NO_MATCHING_SWEEP',
      bias: biasInfo.bias,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: 'Waiting for sweep',
      entryStatus: 'Waiting for M15 sweep',
    };
  }

  const sweepLabel = `${isBuy ? 'SSL' : 'BSL'} sweep @ ${round(latestSweep.level, decimals)}`;
  const fvg = detectFVG(entryIso, 0, fvgLookback);
  const sweepTime = Date.parse(latestSweep.candleTime);

  const minRetestIndex = Math.max(0, entryIso.length - maxRetestAgeBars);
  const matchingRetest = [...fvg.retests].reverse().find((item) => {
    const correctDirection = isBuy
      ? item.type === 'BULLISH' && item.bullishCandle
      : item.type === 'BEARISH' && item.bearishCandle;
    const retestTime = Date.parse(item.retestTime);
    return (
      correctDirection &&
      item.candleIndex >= minRetestIndex &&
      Number.isFinite(sweepTime) &&
      Number.isFinite(retestTime) &&
      retestTime > sweepTime
    );
  });

  if (!matchingRetest) {
    return {
      signal: null,
      reason: 'NO_FVG_RETEST',
      bias: biasInfo.bias,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: sweepLabel,
      entryStatus: 'Waiting for FVG retest',
    };
  }

  const latest = entryIso[entryIso.length - 1];
  const entry = round(latest.close, decimals);
  const recentCandles = entryIso.slice(-slLookback);
  const sl = round(
    isBuy ? Math.min(...recentCandles.map((c) => c.low)) : Math.max(...recentCandles.map((c) => c.high)),
    decimals
  );

  if ((isBuy && sl >= entry) || (isSell && sl <= entry)) {
    return {
      signal: null,
      reason: 'INVALID_SL',
      bias: biasInfo.bias,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: sweepLabel,
      entryStatus: 'Rejected (invalid SL side)',
    };
  }

  const risk = round(Math.abs(entry - sl), decimals + 2);
  if (!Number.isFinite(risk) || risk <= 0) {
    return {
      signal: null,
      reason: 'INVALID_SL',
      bias: biasInfo.bias,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquidityStatus: sweepLabel,
      entryStatus: 'Rejected (invalid SL distance)',
    };
  }

  const targets = RISK_REWARD.map((rr) => round(isBuy ? entry + risk * rr : entry - risk * rr, decimals));
  const gapRef = (isBuy ? fvg.bullishGaps : fvg.bearishGaps).find((g) => g.candleTime === matchingRetest.gapTime);
  const obConfluence = gapRef ? hasRecentObConfluence(entryIso, gapRef, isBuy) : false;
  const displacementConfirmed = gapRef ? hasDisplacementBeforeFvg(entryIso, gapRef, isBuy) : false;

  return {
    bias: biasInfo.bias,
    h4Bias: biasInfo.h4Bias,
    h1Bias: biasInfo.h1Bias,
    liquidityStatus: sweepLabel,
    entryStatus: 'FVG retest confirmed (M5)',
    reason: null,
    signal: {
      concept: 'SMC',
      symbol,
      signal: isBuy ? 'BUY' : 'SELL',
      timeframe: 'M5',
      liquidityTimeframe: 'M15',
      entry,
      sl,
      risk: round(risk, decimals),
      tp1: targets[0],
      tp2: targets[1],
      tp3: targets[2],
      bias: biasInfo.bias,
      biasStrength: biasInfo.strength,
      h4Bias: biasInfo.h4Bias,
      h1Bias: biasInfo.h1Bias,
      liquiditySweep: latestSweep.type,
      sweepLevel: latestSweep.level,
      sweepTime: latestSweep.candleTime,
      fvgType: matchingRetest.type,
      fvgTop: round(matchingRetest.top, decimals),
      fvgBottom: round(matchingRetest.bottom, decimals),
      retestTime: matchingRetest.retestTime,
      candleTime: latest.time_utc,
      obConfluence,
      displacementConfirmed,
      spread: Number.isFinite(latest.spread) ? latest.spread : null,
      atrM15: atrAt(atrSeries(m15, 14), m15.length - 1, m15),
    },
  };
}

module.exports = { analyzeSMC, resolveOverallBias };
