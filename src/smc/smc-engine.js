'use strict';

const { calculateMarketStructure } = require('./market-structure');
const { detectLiquiditySweeps } = require('./liquidity');
const { detectFVG } = require('./fvg');
const { round } = require('../utils/math');

const RISK_REWARD = [1, 2, 3];

function withIso(candles) {
  return candles.map((c) => (c.time_utc ? c : { ...c, time_utc: new Date(c.time).toISOString() }));
}

/**
 * Pure SMC Continuation engine (ported from smc-telegram-alert/smc/smc-engine.js).
 * Operates on already-validated completed candles shared from CandleManager,
 * completely isolated from ICT rules and risk limits.
 *
 * @returns {{signal: object|null, reason: string|null, bias: string}}
 */
function analyzeSMC({ h1, m15, m5, symbol = 'XAUUSD', decimals = 2, maxRetestAgeBars = 2 }) {
  if (!h1 || h1.length < 10) return { signal: null, reason: 'INSUFFICIENT_H1', bias: 'NEUTRAL' };
  if (!m15 || m15.length < 10) return { signal: null, reason: 'INSUFFICIENT_M15', bias: 'NEUTRAL' };
  if (!m5 || m5.length < 10) return { signal: null, reason: 'INSUFFICIENT_M5', bias: 'NEUTRAL' };

  const h1Iso = withIso(h1);
  const m15Iso = withIso(m15);
  const m5Iso = withIso(m5);

  const structure = calculateMarketStructure(h1Iso);
  if (structure.bias === 'NEUTRAL') {
    return { signal: null, reason: 'NO_BIAS', bias: 'NEUTRAL' };
  }

  const liquidity = detectLiquiditySweeps(m15Iso);
  const isBuy = structure.bias === 'BULLISH' && liquidity.bullishSweep;
  const isSell = structure.bias === 'BEARISH' && liquidity.bearishSweep;
  if (!isBuy && !isSell) {
    return { signal: null, reason: 'NO_MATCHING_SWEEP', bias: structure.bias };
  }

  const expectedSweep = isBuy ? 'BULLISH_SWEEP' : 'BEARISH_SWEEP';
  const latestSweep = [...liquidity.events].reverse().find((ev) => ev.type === expectedSweep);
  if (!latestSweep) {
    return { signal: null, reason: 'NO_MATCHING_SWEEP', bias: structure.bias };
  }

  const fvg = detectFVG(m5Iso);
  const sweepTime = Date.parse(latestSweep.candleTime);

  const minRetestIndex = Math.max(0, m5Iso.length - maxRetestAgeBars);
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
    return { signal: null, reason: 'NO_FVG_RETEST', bias: structure.bias };
  }

  const latest = m5Iso[m5Iso.length - 1];
  const entry = round(latest.close, decimals);
  const recentCandles = m5Iso.slice(-10);
  const sl = round(
    isBuy ? Math.min(...recentCandles.map((c) => c.low)) : Math.max(...recentCandles.map((c) => c.high)),
    decimals
  );

  if ((isBuy && sl >= entry) || (isSell && sl <= entry)) {
    return { signal: null, reason: 'INVALID_SL', bias: structure.bias };
  }

  const risk = round(Math.abs(entry - sl), decimals + 2);
  if (!Number.isFinite(risk) || risk <= 0) {
    return { signal: null, reason: 'INVALID_SL', bias: structure.bias };
  }

  const targets = RISK_REWARD.map((rr) => round(isBuy ? entry + risk * rr : entry - risk * rr, decimals));

  return {
    bias: structure.bias,
    reason: null,
    signal: {
      concept: 'SMC',
      symbol,
      signal: isBuy ? 'BUY' : 'SELL',
      timeframe: 'M5',
      entry,
      sl,
      risk: round(risk, decimals),
      tp1: targets[0],
      tp2: targets[1],
      tp3: targets[2],
      bias: structure.bias,
      liquiditySweep: latestSweep.type,
      sweepLevel: latestSweep.level,
      sweepTime: latestSweep.candleTime,
      fvgType: matchingRetest.type,
      fvgTop: round(matchingRetest.top, decimals),
      fvgBottom: round(matchingRetest.bottom, decimals),
      retestTime: matchingRetest.retestTime,
      candleTime: latest.time_utc,
      spread: Number.isFinite(latest.spread) ? latest.spread : 0,
    },
  };
}

module.exports = { analyzeSMC };
