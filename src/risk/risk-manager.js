'use strict';

const { round } = require('../utils/math');

const TP_SOURCES = new Set([
  'M15_SWING', 'M15_EQ', 'ASIAN', 'LONDON', 'IRL_FVG',
  'H1_SWING', 'H4_SWING', 'H4_EQ', 'H4_RANGE', 'PDH', 'PDL', 'D1_SWING', 'PWH', 'PWL',
]);

/**
 * Computes conservative entry reference, structural stop loss, logical liquidity
 * take-profit ladder (TP1, TP2, optional TP3 = DOL), partial allocation, and exact RRs.
 *
 * - Entry reference = proximal edge + spread (BUY) or - spread (SELL) (worst-case fill).
 * - Stop loss = structural sweep/swing extreme +/- max(spread, slBufferATR * ATR(M5)).
 * - Never widens SL after publication. Never uses an arbitrary fixed SL distance.
 */
function buildRiskPlan({ candidate, ctx, spread, config, decimals = 2 }) {
  const rcfg = config.risk;
  const isBuy = candidate.direction === 'BUY';
  const effSpread = Number.isFinite(spread) && spread >= 0 ? spread : 0.3;

  const zoneTop = round(candidate.entryZone.top, decimals);
  const zoneBottom = round(candidate.entryZone.bottom, decimals);
  const proximal = isBuy ? zoneTop : zoneBottom;
  const entryRef = round(isBuy ? proximal + effSpread : proximal - effSpread, decimals);

  const atrEntry = ctx.atr[candidate.timeframe] || ctx.atr.M5 || 1;
  const atrM15 = ctx.atr.M15 || atrEntry * 2;
  const slBuffer = Math.max(effSpread, rcfg.slBufferATR * atrEntry);
  const sl = round(isBuy ? candidate.structuralStopAnchor - slBuffer : candidate.structuralStopAnchor + slBuffer, decimals);

  const riskDist = round(isBuy ? entryRef - sl : sl - entryRef, decimals + 2);
  if (!Number.isFinite(riskDist) || riskDist <= 0) {
    return { valid: false, reason: 'INVALID_SL_SIDE', entryRef, sl, riskDist };
  }
  const minSl = rcfg.minSlSpreadMult * Math.max(effSpread, 0.01);
  if (riskDist < minSl) {
    return { valid: false, reason: 'SL_TOO_TIGHT', entryRef, sl, riskDist, minSl };
  }
  const maxSl = rcfg.maxSlATR_M15 * atrM15;
  if (riskDist > maxSl) {
    return { valid: false, reason: 'SL_TOO_WIDE', entryRef, sl, riskDist, maxSl };
  }

  // Collect untapped structural liquidity targets strictly beyond entryRef
  // (and beyond currentPrice in PENDING mode so we never publish a signal whose TP1 was already exceeded).
  const minTpDist = (rcfg.minTpDistanceR ?? 1.0) * riskDist;
  const curPrice = config.publishMode === 'PENDING' && Number.isFinite(ctx.currentPrice) ? ctx.currentPrice : null;
  const pastCurrent = (p) => (curPrice == null ? true : isBuy ? p > curPrice : p < curPrice);
  const rawTargets = [];

  if (Number.isFinite(candidate.legExtreme)) {
    const d = isBuy ? candidate.legExtreme - entryRef : entryRef - candidate.legExtreme;
    if (d >= minTpDist && pastCurrent(candidate.legExtreme)) {
      rawTargets.push({
        price: candidate.legExtreme,
        label: isBuy ? 'Displacement High' : 'Displacement Low',
        source: isBuy ? 'LEG_HIGH' : 'LEG_LOW',
        weight: 1,
        isDol: false,
      });
    }
  }

  for (const p of ctx.pools || []) {
    if (p.state !== 'UNTAPPED' || !TP_SOURCES.has(p.source)) continue;
    const d = isBuy ? p.price - entryRef : entryRef - p.price;
    if (d < minTpDist || !pastCurrent(p.price)) continue;
    rawTargets.push({
      price: p.price,
      label: p.label,
      source: p.source,
      weight: p.weight || 1,
      isDol: candidate.dol ? p.id === candidate.dol.id : false,
    });
  }

  // Always include the DOL if it lies beyond minTpDist (even if source overlapped)
  if (candidate.dol) {
    const d = isBuy ? candidate.dol.price - entryRef : entryRef - candidate.dol.price;
    if (d >= minTpDist && pastCurrent(candidate.dol.price) && !rawTargets.some((t) => t.isDol)) {
      rawTargets.push({
        price: candidate.dol.price,
        label: candidate.dol.label,
        source: candidate.dol.source,
        weight: candidate.dol.weight || 4,
        isDol: true,
      });
    }
  }

  rawTargets.sort((a, b) => (isBuy ? a.price - b.price : b.price - a.price));

  // Merge targets within tpMergeATR * ATR(M15), keeping the higher-weight (or DOL) representative
  const mergeDist = rcfg.tpMergeATR * atrM15;
  const merged = [];
  for (const t of rawTargets) {
    const prev = merged[merged.length - 1];
    if (prev && Math.abs(t.price - prev.price) <= mergeDist) {
      if (t.isDol || (!prev.isDol && t.weight > prev.weight)) {
        merged[merged.length - 1] = { ...t, price: isBuy ? Math.min(prev.price, t.price) : Math.max(prev.price, t.price) };
      }
    } else {
      merged.push(t);
    }
  }

  if (!merged.length) {
    return { valid: false, reason: 'NO_VALID_TP_TARGET', entryRef, sl, riskDist };
  }

  const chosen = [];
  chosen.push(merged[0]);
  if (merged.length >= 2) chosen.push(merged[1]);

  // TP3 = DOL when it lies distinctly beyond TP2, else the 3rd logical target if justified (at/before DOL)
  if (merged.length >= 3) {
    const tp2 = chosen[1];
    const dolBeyond = merged.find((t) => t.isDol && (isBuy ? t.price > tp2.price + mergeDist : t.price < tp2.price - mergeDist));
    chosen.push(dolBeyond || merged[2]);
  }

  const basePartials = rcfg.partials || [0.5, 0.3, 0.2];
  const partials = allocatePartials(basePartials, chosen.length);

  const targets = chosen.map((t, i) => {
    const price = round(t.price, decimals);
    const rr = round((isBuy ? price - entryRef : entryRef - price) / riskDist, 2);
    return {
      level: `TP${i + 1}`,
      price,
      rr,
      label: t.label,
      source: t.source,
      isDol: t.isDol,
      partialPct: partials[i],
    };
  });

  const rrToCheck = rcfg.rrCheckTarget === 'FINAL' ? targets[targets.length - 1].rr : targets[0].rr;
  const rrOk = rrToCheck >= rcfg.minRR;

  return {
    valid: rrOk,
    reason: rrOk ? null : 'RR_BELOW_MINIMUM',
    zoneTop,
    zoneBottom,
    proximal,
    spread: effSpread,
    entryRef,
    sl,
    slBuffer: round(slBuffer, decimals),
    riskDist: round(riskDist, decimals),
    targets,
    rrChecked: rrToCheck,
    rrCheckTarget: rcfg.rrCheckTarget,
    finalRR: targets[targets.length - 1].rr,
    riskPercent: rcfg.riskPercent,
    moveSlToBeAfterTP1: Boolean(rcfg.moveSlToBeAfterTP1),
  };
}

/** Validates the SMC engine's precomputed stop/targets using the shared configured risk policy. */
function validateSmcRiskPlan({ data, config, spread, atrM15, decimals = 2 }) {
  const isBuy = data.signal === 'BUY';
  const effSpread = Number.isFinite(spread) && spread >= 0 ? spread : 0.3;
  const entryRef = round(isBuy ? data.entry + effSpread : data.entry - effSpread, decimals);
  const sl = round(data.sl, decimals);
  const riskDist = round(isBuy ? entryRef - sl : sl - entryRef, decimals + 2);
  const invalid = (reason) => ({ valid: false, reason, entryRef, sl, riskDist, spread: effSpread });

  if (!Number.isFinite(data.entry) || !Number.isFinite(data.sl) || !Number.isFinite(riskDist) || riskDist <= 0) {
    return invalid('INVALID_SL_SIDE');
  }
  const rcfg = config.risk;
  const minSl = rcfg.minSlSpreadMult * Math.max(effSpread, 0.01);
  if (riskDist < minSl) return { ...invalid('SL_TOO_TIGHT'), minSl };
  if (Number.isFinite(atrM15) && atrM15 > 0) {
    const maxSl = rcfg.maxSlATR_M15 * atrM15;
    if (riskDist > maxSl) return { ...invalid('SL_TOO_WIDE'), maxSl };
  }

  const rawTargets = [data.tp1, data.tp2, data.tp3].filter((p) => Number.isFinite(p));
  if (!rawTargets.length) return invalid('NO_VALID_TP_TARGET');
  const targets = rawTargets.map((price, i) => ({
    price: round(price, decimals),
    rr: round((isBuy ? price - entryRef : entryRef - price) / riskDist, 2),
    label: `${i + 1}R`,
  }));
  if (targets.some((t) => t.rr <= 0)) return invalid('INVALID_TP_SIDE');
  const rrChecked = rcfg.rrCheckTarget === 'FINAL' ? targets.at(-1).rr : targets[0].rr;
  return {
    valid: rrChecked >= rcfg.minRR,
    reason: rrChecked >= rcfg.minRR ? null : 'RR_BELOW_MINIMUM',
    entryRef,
    sl,
    riskDist: round(riskDist, decimals),
    spread: effSpread,
    targets,
    rrChecked,
    rrCheckTarget: rcfg.rrCheckTarget,
    finalRR: targets.at(-1).rr,
  };
}

function allocatePartials(base, count) {
  if (count === 1) return [1];
  if (count === 2) {
    const p1 = base[0];
    return [round(p1, 4), round(1 - p1, 4)];
  }
  return base.slice(0, 3).map((x) => round(x, 4));
}

/**
 * Computes weighted realized R from a signal and its ordered lifecycle events.
 * Pending signals that never triggered always yield 0R.
 */
function computeRealizedR(signal, events) {
  const isBuy = signal.direction === 'BUY';
  const risk = Math.abs(signal.entryRef - signal.sl);
  if (risk <= 0) return 0;

  let remaining = 1;
  let totalR = 0;
  let triggered = signal.status === 'TRIGGERED';
  const partials = signal.partials || [1];

  for (const ev of events) {
    if (ev.eventType === 'TRIGGERED') {
      triggered = true;
    } else if (ev.eventType === 'TP1_HIT') {
      const w = Math.min(remaining, partials[0] ?? remaining);
      totalR += w * signal.rr1;
      remaining = Math.max(0, remaining - w);
    } else if (ev.eventType === 'TP2_HIT') {
      const w = Math.min(remaining, partials[1] ?? remaining);
      totalR += w * signal.rr2;
      remaining = Math.max(0, remaining - w);
    } else if (ev.eventType === 'TP3_HIT') {
      const w = remaining;
      totalR += w * signal.rr3;
      remaining = 0;
    } else if (ev.eventType === 'STOPPED') {
      totalR += remaining * -1;
      remaining = 0;
    } else if (ev.eventType === 'CLOSED_BE') {
      remaining = 0;
    } else if (ev.eventType === 'EXPIRED' && triggered && remaining > 0 && Number.isFinite(ev.price)) {
      const r = (isBuy ? ev.price - signal.entryRef : signal.entryRef - ev.price) / risk;
      totalR += remaining * r;
      remaining = 0;
    }
  }
  return round(totalR, 3);
}

module.exports = { buildRiskPlan, validateSmcRiskPlan, computeRealizedR, allocatePartials };
