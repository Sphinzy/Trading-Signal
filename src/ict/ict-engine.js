'use strict';

const { closeTime, tradingDayStart } = require('../utils/time');
const { atrSeries, atrAt } = require('../utils/math');
const { detectSwings } = require('./swings');
const { analyzeStructure } = require('./market-structure');
const { detectPDArrays } = require('./pd-arrays');
const { computeDealingRange } = require('./dealing-range');
const { determineDailyBias } = require('./daily-bias');
const { buildLiquidityPools, evaluatePoolsAndSweeps, selectDrawOnLiquidity } = require('./liquidity');
const { getActiveSessions, getTradableWindow, getActiveMacro } = require('./kill-zones');

/**
 * Pure, look-ahead-free ICT market context analysis.
 * Both the live bot and the backtester call this exact function.
 *
 * Every timeframe is defensively trimmed to completed candles with `closeTime <= asOfMs`.
 *
 * @param {{D1?: object[], H4?: object[], M15?: object[], M5?: object[], M1?: object[]}} rawCandlesByTf
 * @param {{asOfMs: number, config: object}} opts
 */
function barCloseMs(c, tf, bh) {
  // Handle both NY-rollover-aligned D1 (23h/24h/25h across DST) and UTC-aligned D1 (24h, e.g. Biquote).
  if (tf === 'D1' && c.time === tradingDayStart(c.time, bh)) {
    return tradingDayStart(c.time + 25 * 3600_000, bh);
  }
  return closeTime(c.time, tf);
}

function analyzeContext(rawCandlesByTf, { asOfMs, config }) {
  const bh = config.tradingDay.boundaryHourNY;
  const candlesByTf = {};
  for (const tf of ['D1', 'H4', 'H1', 'M15', 'M5', 'M1']) {
    const list = rawCandlesByTf[tf] || [];
    const trimmed = list.filter((c) => c.complete !== false && barCloseMs(c, tf, bh) <= asOfMs);
    const maxWin = config.windows[tf] || 400;
    candlesByTf[tf] = trimmed.length > maxWin ? trimmed.slice(-maxWin) : trimmed;
  }

  const atrsByTf = {};
  const swingsByTf = {};
  const structureByTf = {};
  const pdArraysByTf = {};

  // Analyze HTF -> LTF structure; M1 is reserved strictly for open-signal tracking (never entry confirmation).
  const tfsToAnalyze = ['D1', 'H4', 'H1', 'M15', 'M5'];

  for (const tf of tfsToAnalyze) {
    const cs = candlesByTf[tf];
    const atr = atrSeries(cs, config.atrPeriod);
    const swCfg = config.swings[tf] || { left: 2, right: 2 };
    const swings = detectSwings(cs, {
      tf,
      left: swCfg.left,
      right: swCfg.right,
      atr,
      minSwingATR: config.swings.minSwingATR,
    });
    const structure = analyzeStructure(cs, {
      tf,
      swings,
      atr,
      breakBufferATR: config.structure.breakBufferATR,
    });
    atrsByTf[tf] = atr;
    swingsByTf[tf] = swings;
    structureByTf[tf] = structure;
    pdArraysByTf[tf] = detectPDArrays(cs, { tf, swings, structure, atr, config });
  }

  const dealingRangeH4 = computeDealingRange(candlesByTf.H4, {
    tf: 'H4',
    swings: swingsByTf.H4,
    structure: structureByTf.H4,
    atr: atrsByTf.H4,
    minSwingATR: config.swings.minSwingATR,
  });
  const dealingRangeH1 = computeDealingRange(candlesByTf.H1, {
    tf: 'H1',
    swings: swingsByTf.H1,
    structure: structureByTf.H1,
    atr: atrsByTf.H1,
    minSwingATR: config.swings.minSwingATR,
  });
  const dealingRangeD1 = computeDealingRange(candlesByTf.D1, {
    tf: 'D1',
    swings: swingsByTf.D1,
    structure: structureByTf.D1,
    atr: atrsByTf.D1,
    minSwingATR: config.swings.minSwingATR,
  });

  // Primary overall bias uses H4 + H1 (D1 remains secondary confluence context).
  const dailyBias = determineDailyBias({
    h4Structure: structureByTf.H4,
    h1Structure: structureByTf.H1,
    d1Structure: structureByTf.D1,
    d1Candles: candlesByTf.D1,
    config,
  });

  const rawPools = buildLiquidityPools({
    candlesByTf,
    swingsByTf,
    atrsByTf,
    pdArraysByTf,
    dealingRangeH4,
    asOfMs,
    config,
  });

  const sweepTf = config.liquidity.sweepTimeframe || 'M15';
  const { pools, sweeps } = evaluatePoolsAndSweeps({
    pools: rawPools,
    evalCandles: candlesByTf[sweepTf],
    tf: sweepTf,
    atr: atrsByTf[sweepTf] || [],
    htfCandlesByTf: { D1: candlesByTf.D1, H4: candlesByTf.H4, H1: candlesByTf.H1, M15: candlesByTf.M15, M5: candlesByTf.M5 },
    config,
  });

  // M5 is the enforced entry reference series.
  const refSeries = candlesByTf.M5.length ? candlesByTf.M5 : candlesByTf.M15;
  const latestCandle = refSeries[refSeries.length - 1] || null;
  const currentPrice = latestCandle ? latestCandle.close : NaN;
  const atrH4 = atrAt(atrsByTf.H4, candlesByTf.H4.length - 1, candlesByTf.H4);
  const atrH1 = atrAt(atrsByTf.H1, candlesByTf.H1.length - 1, candlesByTf.H1);
  const atrM15 = atrAt(atrsByTf.M15, candlesByTf.M15.length - 1, candlesByTf.M15);
  const atrM5 = atrAt(atrsByTf.M5, candlesByTf.M5.length - 1, candlesByTf.M5);

  const dol = Number.isFinite(currentPrice)
    ? selectDrawOnLiquidity({ pools, direction: dailyBias.bias, currentPrice, atrH4, config })
    : null;

  const activeSessions = getActiveSessions(asOfMs, config.sessions, bh);
  const tradableWindow = getTradableWindow(asOfMs, config.sessions, bh);
  const activeMacro = getActiveMacro(asOfMs, config.sessions, bh);

  return {
    asOfMs,
    currentPrice,
    latestCandle,
    candlesByTf,
    atrsByTf,
    atr: { H4: atrH4, H1: atrH1, M15: atrM15, M5: atrM5 },
    swingsByTf,
    structureByTf,
    pdArraysByTf,
    dealingRangeH4,
    dealingRangeH1,
    dealingRangeD1,
    dailyBias,
    pools,
    sweeps,
    dol,
    activeSessions,
    tradableWindow,
    activeMacro,
  };
}

module.exports = { analyzeContext };
