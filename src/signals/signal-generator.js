'use strict';

const { setupFingerprint, signalId } = require('../utils/ids');
const { tradingDayKey } = require('../utils/time');

/** Converts a validated candidate + riskPlan into a persisted-ready Signal record. */
function generateSignal({ candidate, validation, config }) {
  const { riskPlan, score, checklist, news } = validation;
  const fingerprint = computeFingerprint(candidate);
  const id = signalId({
    symbol: candidate.symbol,
    createdAt: candidate.createdAt,
    session: candidate.window.name,
    direction: candidate.direction,
    fingerprint,
  });

  const t1 = riskPlan.targets[0];
  const t2 = riskPlan.targets[1] || null;
  const t3 = riskPlan.targets[2] || null;
  const dayKey = tradingDayKey(candidate.createdAt, config.tradingDay.boundaryHourNY);
  const windowKey = `${dayKey}:${candidate.window.name}:${candidate.strategy}`;
  const status = config.publishMode === 'TOUCH' ? 'TRIGGERED' : 'ACTIVE';

  return {
    id,
    fingerprint,
    strategy: candidate.strategy,
    strategyLabel: candidate.strategyLabel,
    symbol: candidate.symbol,
    direction: candidate.direction,
    timeframe: candidate.timeframe,
    liquidityTimeframe: candidate.liquidityTimeframe || candidate.sweep?.tf || 'M15',
    session: candidate.window.name,
    sessionLabel: candidate.window.label,
    sessionStartMs: candidate.window.startMs,
    sessionEndMs: candidate.window.endMs,
    tradingDay: dayKey,
    windowKey,
    bias: candidate.bias.bias,
    biasStrength: candidate.bias.strength,
    h4Bias: candidate.bias.h4 || 'UNDEFINED',
    h1Bias: candidate.bias.h1 || 'UNDEFINED',
    obConfluence: Boolean(candidate.obConfluence),
    displacementConfirmed: Boolean(candidate.displacement?.valid),
    displacementStrength: candidate.displacement?.strength ?? null,
    zoneType: candidate.entryZone.displayType || candidate.entryZone.type,
    zoneTop: riskPlan.zoneTop,
    zoneBottom: riskPlan.zoneBottom,
    proximal: riskPlan.proximal,
    entryRef: riskPlan.entryRef,
    spread: riskPlan.spread,
    sl: riskPlan.sl,
    effectiveSl: riskPlan.sl,
    riskDist: riskPlan.riskDist,
    tp1: t1.price,
    tp2: t2 ? t2.price : null,
    tp3: t3 ? t3.price : null,
    rr1: t1.rr,
    rr2: t2 ? t2.rr : null,
    rr3: t3 ? t3.rr : null,
    tp1Label: t1.label,
    tp2Label: t2 ? t2.label : null,
    tp3Label: t3 ? t3.label : null,
    partials: riskPlan.targets.map((t) => t.partialPct),
    moveSlToBeAfterTP1: riskPlan.moveSlToBeAfterTP1,
    riskPercent: riskPlan.riskPercent,
    dolLabel: candidate.dol.label,
    dolPrice: candidate.dol.price,
    sweepLabel: candidate.sweep?.label || null,
    sweepTime: candidate.sweep?.reclaimTime || null,
    sweepExtreme: candidate.sweep?.extreme ?? candidate.structuralStopAnchor,
    mssTime: candidate.mss.breakTime,
    score: score.total,
    quality: score.label,
    scoreBreakdown: score.breakdown,
    checklist,
    newsWarning: news && !news.available,
    status,
    tp1Hit: false,
    tp2Hit: false,
    tp3Hit: false,
    realizedR: null,
    telegramMessageId: null,
    createdAt: candidate.createdAt,
    triggeredAt: status === 'TRIGGERED' ? candidate.createdAt : null,
    expiresAt: candidate.expiresAt,
    closedAt: null,
    closeReason: null,
  };
}

function computeFingerprint(candidate) {
  return setupFingerprint({
    strategy: candidate.strategy,
    symbol: candidate.symbol,
    direction: candidate.direction,
    sweepTime: candidate.sweep?.reclaimTime ?? candidate.entryZone.originTime,
    mssTime: candidate.mss?.breakTime ?? candidate.entryZone.confirmedAt,
    zoneTop: candidate.entryZone.top,
    zoneBottom: candidate.entryZone.bottom,
  });
}

module.exports = { generateSignal, computeFingerprint };
