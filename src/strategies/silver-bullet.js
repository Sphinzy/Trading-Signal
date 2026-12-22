'use strict';

const { closeTime } = require('../utils/time');
const { detectDisplacement } = require('../ict/displacement');
const { findConfluences } = require('../ict/pd-arrays');
const { lowestBetween, highestBetween } = require('../ict/market-structure');
const { classifyZone, computeOTE, evaluateZoneAgainstOTE } = require('../ict/premium-discount');
const { makeTrace } = require('./base-strategy');

const ID = 'SILVER_BULLET';
const LABEL = 'ICT Silver Bullet';

/**
 * ICT Silver Bullet (separate, configurable module, spec §2.14):
 *   - Window: 10:00-11:00 New York (one trade per window, enforced by daily-guard).
 *   - Shared HTF Daily Bias + untapped Draw on Liquidity.
 *   - First displacement-created FVG forming inside the window in the bias direction.
 *   - Stop loss anchored beyond the swing that created the FVG.
 */
function evaluate(ctx, config) {
  const trace = [makeTrace('IDLE', 'START')];
  const cfg = config.silverBullet;
  if (!cfg.enabled) {
    return { candidates: [], trace: [...trace, makeTrace('IDLE', 'STRATEGY_DISABLED')], noTradeReason: 'STRATEGY_DISABLED' };
  }

  const window = ctx.activeSessions.find((s) => s.name === (cfg.window || 'SILVER_BULLET'));
  if (!window) {
    return { candidates: [], trace, noTradeReason: 'OUTSIDE_SB_WINDOW' };
  }

  const bias = ctx.dailyBias.bias;
  if (bias === 'NEUTRAL') return { candidates: [], trace, noTradeReason: 'NO_BIAS' };
  if (!ctx.dol) return { candidates: [], trace, noTradeReason: 'NO_DOL' };
  if (!ctx.dealingRangeH4.valid) return { candidates: [], trace, noTradeReason: 'NO_DEALING_RANGE' };
  trace.push(makeTrace('IN_WINDOW', 'SB_WINDOW_OPEN'));

  const tf = 'M5'; // Enforced M5-only entry confirmation (never M1)
  if (cfg.timeframe && cfg.timeframe !== 'M5') {
    return { candidates: [], trace: [...trace, makeTrace('IN_WINDOW', 'NON_M5_ENTRY_BLOCKED')], noTradeReason: 'NON_M5_ENTRY_BLOCKED' };
  }
  const candles = ctx.candlesByTf[tf];
  if (!candles || candles.length < 5) return { candidates: [], trace, noTradeReason: 'INSUFFICIENT_LTF_CANDLES' };

  const lastIdx = candles.length - 1;
  const lastClose = closeTime(candles[lastIdx].time, tf);
  const direction = bias === 'BULLISH' ? 'BUY' : 'SELL';
  const fvgs = ctx.pdArraysByTf[tf].fvg;

  // Find first FVG in bias direction created by displacement inside the SB window
  const windowFvgs = fvgs.filter(
    (f) => f.direction === bias && f.originTime >= window.startMs && f.confirmedAt <= window.endMs
  );

  let chosen = null;
  let chosenDisp = null;
  for (const f of windowFvgs) {
    const start = Math.max(0, f.originIndex - 1);
    const disp = detectDisplacement(candles, {
      startIndex: start,
      endIndex: f.confirmedIndex,
      direction: bias,
      atr: ctx.atrsByTf[tf],
      fvgs,
      config,
    });
    if (disp.valid) {
      chosen = f;
      chosenDisp = disp;
      break; // first displacement FVG in the window
    }
  }

  if (!chosen) return { candidates: [], trace, noTradeReason: 'NO_SB_DISPLACEMENT_FVG' };

  const freshOk = config.publishMode === 'TOUCH'
    ? chosen.state !== 'INVALIDATED' && chosen.mitigatedAt === lastClose
    : chosen.state === 'FRESH' && lastIdx - chosen.confirmedIndex <= config.completeEntry.maxPublishDelayBars;

  if (!freshOk) return { candidates: [], trace, noTradeReason: 'SB_FVG_NOT_FRESH' };

  const lookback = cfg.slLookbackBars || 5;
  const anchor = direction === 'BUY'
    ? lowestBetween(candles, Math.max(0, chosen.originIndex - lookback), chosen.originIndex)
    : highestBetween(candles, Math.max(0, chosen.originIndex - lookback), chosen.originIndex);
  const legExt = direction === 'BUY'
    ? highestBetween(candles, chosen.originIndex, lastIdx)
    : lowestBetween(candles, chosen.originIndex, lastIdx);

  const entryZone = { ...chosen, displayType: 'FVG' };
  const ote = computeOTE({ direction, startPrice: anchor.price, endPrice: legExt.price, ote: config.ote });
  const oteEval = evaluateZoneAgainstOTE(entryZone, ote);
  const h4Location = classifyZone(entryZone, ctx.dealingRangeH4);
  const d1Location = ctx.dealingRangeD1.valid ? classifyZone(entryZone, ctx.dealingRangeD1) : null;
  const confluences = findConfluences(entryZone, [
    ...(ctx.pdArraysByTf.H4?.all || []),
    ...(ctx.pdArraysByTf.H1?.all || []),
    ...(ctx.pdArraysByTf.M15?.all || []),
    ...(ctx.pdArraysByTf.M5?.all || []),
  ]);

  trace.push(makeTrace('ARMED', 'SB_CANDIDATE_READY', { top: entryZone.top, bottom: entryZone.bottom }));

  return {
    candidates: [
      {
        strategy: ID,
        strategyLabel: LABEL,
        symbol: config.symbol,
        direction,
        timeframe: tf,
        liquidityTimeframe: 'M15',
        window,
        bias: ctx.dailyBias,
        dol: ctx.dol.pool,
        sweep: null,
        mss: {
          type: 'SB_FVG',
          direction: bias,
          tf,
          breakTime: candles[chosen.confirmedIndex].time,
          breakCloseTime: chosen.confirmedAt,
          breakIndex: chosen.confirmedIndex,
          displacement: chosenDisp,
        },
        displacement: chosenDisp,
        entryZone,
        structuralStopAnchor: anchor.price,
        legExtreme: legExt.price,
        ote,
        oteEval,
        h4Location,
        d1Location,
        confluences,
        hasCisd: false,
        createdAt: ctx.asOfMs,
        expiresAt: window.endMs + config.sessions.pendingGraceMinutes * 60_000,
      },
    ],
    trace,
    noTradeReason: null,
  };
}

module.exports = { id: ID, label: LABEL, evaluate };
