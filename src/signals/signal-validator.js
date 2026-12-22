'use strict';

const { range } = require('../utils/math');
const { buildRiskPlan } = require('../risk/risk-manager');
const { checkDailyLimits } = require('../risk/daily-guard');
const { scoreCandidate } = require('./signal-scorer');

/**
 * Deterministic signal validation engine (gates G1-G13 + location + score, spec §2.10).
 * Every mandatory gate must pass; otherwise returns `valid: false` with exact reason codes.
 */
function validateCandidate({
  candidate,
  ctx,
  config,
  decimals = 2,
  defaultSpread = 0.3,
  dataTradable = { ok: true, reasons: [] },
  newsResult = { blocked: false, available: true, reason: null },
  dailyStats = null,
  windowSignalCount = 0,
  lastStopAtMs = null,
  isDuplicate = false,
}) {
  const isBuy = candidate.direction === 'BUY';
  const failedGates = [];
  const reasons = [];
  const fail = (gate, reason) => {
    failedGates.push(gate);
    reasons.push(reason);
  };

  // G1: HTF bias aligned with direction
  const expectedBias = isBuy ? 'BULLISH' : 'BEARISH';
  if (candidate.bias?.bias !== expectedBias) fail('G1', 'BIAS_MISMATCH');

  // G2: Untapped DOL in direction
  if (!candidate.dol) fail('G2', 'NO_DOL');

  // G3: Entry zone in H4 discount (BUY) or premium (SELL) + D1 extreme & leg EQ checks
  if (!candidate.h4Location?.valid) {
    fail('G3', 'NO_DEALING_RANGE');
  } else if (isBuy && !candidate.h4Location.inDiscount) {
    fail('G3', 'NOT_IN_DISCOUNT');
  } else if (!isBuy && !candidate.h4Location.inPremium) {
    fail('G3', 'NOT_IN_PREMIUM');
  }

  if (config.dealingRange.d1ExtremeFilter && candidate.d1Location?.valid) {
    const ext = config.dealingRange.d1ExtremePct ?? 0.75;
    if (isBuy && candidate.d1Location.pctCe > ext) fail('G3', 'D1_EXTREME_PREMIUM');
    if (!isBuy && candidate.d1Location.pctCe < 1 - ext) fail('G3', 'D1_EXTREME_DISCOUNT');
  }

  if (config.dealingRange.requireLegDiscount && candidate.ote && !candidate.oteEval?.inLegDiscountOrPremium) {
    fail('G3', isBuy ? 'ABOVE_LEG_EQ' : 'BELOW_LEG_EQ');
  }

  // G4 & G5: M5-only entry confirmation + Sweep + MSS + Displacement
  if (candidate.timeframe !== 'M5') fail('G5', 'NON_M5_ENTRY_BLOCKED');
  if (candidate.strategy === 'COMPLETE_ENTRY') {
    if (!candidate.sweep || candidate.sweep.side !== (isBuy ? 'SSL' : 'BSL')) fail('G4', 'NO_QUALIFYING_SWEEP');
    if (!candidate.mss || candidate.mss.type !== 'MSS' || !candidate.displacement?.valid) fail('G5', 'NO_MSS_OR_DISPLACEMENT');
  } else if (candidate.strategy === 'SILVER_BULLET') {
    if (!candidate.displacement?.valid || !candidate.entryZone || candidate.entryZone.type !== 'FVG') {
      fail('G5', 'NO_SB_DISPLACEMENT_FVG');
    }
  }

  // G6: Valid fresh BPR/OB/FVG
  const allowedZoneTypes = new Set(['BPR', 'OB_FVG', 'FVG', 'OB']);
  if (!candidate.entryZone || !allowedZoneTypes.has(candidate.entryZone.type) || candidate.entryZone.state === 'INVALIDATED') {
    fail('G6', 'INVALID_PD_ARRAY');
  } else if (config.publishMode === 'PENDING' && candidate.entryZone.state !== 'FRESH') {
    fail('G6', 'PD_ARRAY_NOT_FRESH');
  }

  // G7 & G8: Risk plan (SL sanity + minimum RR)
  const latest = ctx.latestCandle;
  const spread = latest && Number.isFinite(latest.spread) ? latest.spread : defaultSpread;
  const riskPlan = buildRiskPlan({ candidate, ctx, spread, config, decimals });
  if (!riskPlan.valid) {
    if (riskPlan.reason === 'RR_BELOW_MINIMUM') fail('G8', 'RR_BELOW_MINIMUM');
    else fail('G7', riskPlan.reason || 'INVALID_RISK_PLAN');
  }

  // G9: Tradable session window
  if (!candidate.window) fail('G9', 'OUTSIDE_SESSION');

  // G10: Data freshness & completeness
  if (!dataTradable.ok) fail('G10', `DATA_UNHEALTHY:${dataTradable.reasons.join(',')}`);

  // G11: Spread & volatility spike
  if (spread > config.filters.maxSpread) fail('G11', 'SPREAD_TOO_WIDE');
  const entryTf = candidate.timeframe || 'M5';
  const entryBars = ctx.candlesByTf[entryTf] || ctx.candlesByTf.M5 || [];
  const lastEntry = entryBars[entryBars.length - 1];
  const entryAtr = ctx.atr[entryTf] || ctx.atr.M5;
  if (lastEntry && entryAtr > 0 && range(lastEntry) > config.filters.volatilitySpikeATR * entryAtr) {
    fail('G11', 'VOLATILITY_SPIKE');
  }

  // G12: High-impact USD news blackout
  if (newsResult.blocked) fail('G12', newsResult.reason || 'NEWS_BLACKOUT');

  // G13: Daily/window limits & duplicate
  const lim = checkDailyLimits({
    asOfMs: candidate.createdAt,
    strategy: candidate.strategy,
    windowName: candidate.window?.name,
    dailyStats,
    windowSignalCount,
    lastStopAtMs,
    config,
  });
  if (!lim.allowed) fail('G13', lim.reason);
  if (isDuplicate) fail('G13', 'DUPLICATE_SETUP');

  // Quality score (applied after mandatory gates)
  const score = scoreCandidate({ candidate, riskPlan, config });
  if (!failedGates.length && !score.passes) {
    fail('SCORE', 'SCORE_BELOW_MINIMUM');
  }

  const checklist = buildChecklist({ candidate, riskPlan });

  return {
    valid: failedGates.length === 0,
    failedGates,
    reasons,
    riskPlan,
    score,
    checklist,
    news: newsResult,
  };
}

function buildChecklist({ candidate }) {
  const isBuy = candidate.direction === 'BUY';
  const items = [];
  const biasDetail = candidate.bias.source === 'H4_H1'
    ? (candidate.bias.strength === 'STRONG' ? 'H4 + H1' : `H4:${candidate.bias.h4} H1:${candidate.bias.h1}`)
    : (candidate.bias.strength === 'STRONG' ? 'D1 + H4' : 'H4');
  items.push({
    ok: true,
    text: `${isBuy ? 'Bullish' : 'Bearish'} Overall Bias (${biasDetail})`,
  });
  if (candidate.sweep) {
    items.push({
      ok: true,
      text: `${candidate.sweep.side} Sweep (${candidate.sweep.tf} · ${candidate.sweep.label} ${candidate.sweep.extreme.toFixed(2)})`,
    });
  }
  if (candidate.strategy === 'COMPLETE_ENTRY') {
    items.push({ ok: true, text: `${isBuy ? 'Bullish' : 'Bearish'} MSS / CHoCH (${candidate.timeframe})` });
  }
  items.push({ ok: true, text: `Displacement (${candidate.displacement.strength.toFixed(1)}× ATR)` });
  items.push({ ok: true, text: `${isBuy ? 'Bullish' : 'Bearish'} ${candidate.entryZone.displayType} (${candidate.entryZone.tf})` });
  if (candidate.obConfluence && candidate.entryZone.type !== 'OB' && candidate.entryZone.type !== 'OB_FVG') {
    items.push({ ok: true, text: 'Order Block confluence' });
  }
  const pct = Math.round((candidate.h4Location?.pctCe ?? 0.5) * 100);
  const oteTag = candidate.oteEval?.overlaps ? (candidate.oteEval.containsIdeal ? ' · OTE 70.5%' : ' · OTE') : '';
  items.push({ ok: true, text: `${isBuy ? 'Discount' : 'Premium'} Zone (H4 ${pct}%)${oteTag}` });
  if (candidate.hasCisd) items.push({ ok: true, text: 'CISD confirmed on leg' });
  items.push({ ok: true, text: `Clear Draw on Liquidity (${candidate.dol.label})` });
  return items;
}

module.exports = { validateCandidate, buildChecklist };
