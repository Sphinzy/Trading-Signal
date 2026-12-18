'use strict';

const { closeTime, tradingDayStart } = require('../utils/time');
const { computeRealizedR } = require('../risk/risk-manager');

const TERMINAL = new Set(['COMPLETED', 'STOPPED', 'CLOSED_BE', 'INVALIDATED', 'EXPIRED']);

function nextRolloverAfter(ms, boundaryHourNY = 17) {
  const start = tradingDayStart(ms, boundaryHourNY);
  return tradingDayStart(start + 25 * 3600_000, boundaryHourNY);
}

/**
 * Pure lifecycle evaluator for a single completed candle (M1 preferred, M5 fallback).
 * Shared by both the live SignalManager and the backtester so both obey identical rules:
 *   - Only processes candles with `openTime >= signal.createdAt`.
 *   - Conservative SL-first tie-break if one candle touches both SL and TP.
 *   - SL is never widened; moves to BE (`entryRef`) after TP1 if configured.
 *   - Pending signal invalidates if TP1 or SL is hit without entry, or HTF bias flips.
 *
 * @returns {{next: object, events: object[], closed: boolean}}
 */
function evaluateSignalOnCandle(signal, candle, { tf = 'M1', currentBias = null, timeStopAtRollover = true, boundaryHourNY = 17, existingEvents = [] } = {}) {
  const state = { ...signal };
  const events = [];
  if (TERMINAL.has(state.status)) return { next: state, events, closed: false };

  const cClose = closeTime(candle.time, tf);
  if (candle.time < state.createdAt) return { next: state, events, closed: false };

  const isBuy = state.direction === 'BUY';
  const allEvents = [...existingEvents];
  const push = (ev) => {
    events.push(ev);
    allEvents.push(ev);
  };

  // ---- Pending (ACTIVE) ----
  if (state.status === 'ACTIVE') {
    if (currentBias && currentBias !== 'NEUTRAL' && currentBias !== state.bias) {
      state.status = 'INVALIDATED';
      state.closedAt = cClose;
      state.closeReason = 'BIAS_FLIPPED';
      push({ eventType: 'INVALIDATED', eventTime: cClose, price: candle.close, reason: 'BIAS_FLIPPED', realizedR: 0 });
      return { next: state, events, closed: true };
    }

    const touchedEntry = isBuy ? candle.low <= state.proximal : candle.high >= state.proximal;
    const hitSl = isBuy ? candle.low <= state.sl : candle.high >= state.sl;
    const hitTp1 = isBuy ? candle.high >= state.tp1 : candle.low <= state.tp1;

    if (touchedEntry) {
      state.status = 'TRIGGERED';
      state.triggeredAt = cClose;
      push({ eventType: 'TRIGGERED', eventTime: cClose, price: state.entryRef, reason: null, realizedR: null });
      // Fall through to check conservative same-bar SL hit right below
    } else if (hitSl) {
      state.status = 'INVALIDATED';
      state.closedAt = cClose;
      state.closeReason = 'SL_HIT_BEFORE_ENTRY';
      push({ eventType: 'INVALIDATED', eventTime: cClose, price: state.sl, reason: 'SL_HIT_BEFORE_ENTRY', realizedR: 0 });
      return { next: state, events, closed: true };
    } else if (hitTp1) {
      state.status = 'INVALIDATED';
      state.closedAt = cClose;
      state.closeReason = 'TP1_HIT_BEFORE_ENTRY';
      push({ eventType: 'INVALIDATED', eventTime: cClose, price: state.tp1, reason: 'TP1_HIT_BEFORE_ENTRY', realizedR: 0 });
      return { next: state, events, closed: true };
    } else if (cClose >= state.expiresAt) {
      state.status = 'EXPIRED';
      state.closedAt = cClose;
      state.closeReason = 'PENDING_EXPIRED';
      push({ eventType: 'EXPIRED', eventTime: cClose, price: candle.close, reason: 'PENDING_EXPIRED', realizedR: 0 });
      return { next: state, events, closed: true };
    } else {
      return { next: state, events, closed: false };
    }
  }

  // ---- Triggered / open trade ----
  const effSl = state.effectiveSl;
  const hitEffSl = isBuy ? candle.low <= effSl : candle.high >= effSl;
  if (hitEffSl) {
    const isBe = state.tp1Hit && state.moveSlToBeAfterTP1;
    const evType = isBe ? 'CLOSED_BE' : 'STOPPED';
    push({ eventType: evType, eventTime: cClose, price: effSl, reason: evType, realizedR: null });
    const realized = computeRealizedR(state, allEvents);
    events[events.length - 1].realizedR = realized;
    state.status = evType;
    state.realizedR = realized;
    state.closedAt = cClose;
    state.closeReason = evType;
    return { next: state, events, closed: true };
  }

  const hitTp = (lvl) => (lvl != null ? (isBuy ? candle.high >= lvl : candle.low <= lvl) : false);

  if (!state.tp1Hit && hitTp(state.tp1)) {
    state.tp1Hit = true;
    if (state.moveSlToBeAfterTP1) {
      // Tighten only, never widen
      state.effectiveSl = isBuy ? Math.max(state.effectiveSl, state.entryRef) : Math.min(state.effectiveSl, state.entryRef);
    }
    push({ eventType: 'TP1_HIT', eventTime: cClose, price: state.tp1, reason: null, realizedR: null });
    if (state.tp2 == null) {
      const realized = computeRealizedR(state, allEvents);
      events[events.length - 1].realizedR = realized;
      state.status = 'COMPLETED';
      state.realizedR = realized;
      state.closedAt = cClose;
      state.closeReason = 'TP1_COMPLETED';
      return { next: state, events, closed: true };
    }
    state.status = 'TP1_HIT';
  }

  if (state.tp1Hit && !state.tp2Hit && hitTp(state.tp2)) {
    state.tp2Hit = true;
    push({ eventType: 'TP2_HIT', eventTime: cClose, price: state.tp2, reason: null, realizedR: null });
    if (state.tp3 == null) {
      const realized = computeRealizedR(state, allEvents);
      events[events.length - 1].realizedR = realized;
      state.status = 'COMPLETED';
      state.realizedR = realized;
      state.closedAt = cClose;
      state.closeReason = 'TP2_COMPLETED';
      return { next: state, events, closed: true };
    }
    state.status = 'TP2_HIT';
  }

  if (state.tp2Hit && !state.tp3Hit && hitTp(state.tp3)) {
    state.tp3Hit = true;
    push({ eventType: 'TP3_HIT', eventTime: cClose, price: state.tp3, reason: null, realizedR: null });
    const realized = computeRealizedR(state, allEvents);
    events[events.length - 1].realizedR = realized;
    state.status = 'COMPLETED';
    state.realizedR = realized;
    state.closedAt = cClose;
    state.closeReason = 'TP3_COMPLETED';
    return { next: state, events, closed: true };
  }

  if (timeStopAtRollover && state.triggeredAt != null) {
    const rollover = nextRolloverAfter(state.triggeredAt, boundaryHourNY);
    if (cClose >= rollover) {
      const exitPrice = candle.close;
      push({ eventType: 'EXPIRED', eventTime: cClose, price: exitPrice, reason: 'ROLLOVER_TIME_STOP', realizedR: null });
      const realized = computeRealizedR(state, allEvents);
      events[events.length - 1].realizedR = realized;
      state.status = 'EXPIRED';
      state.realizedR = realized;
      state.closedAt = cClose;
      state.closeReason = 'ROLLOVER_TIME_STOP';
      return { next: state, events, closed: true };
    }
  }

  return { next: state, events, closed: false };
}

module.exports = { evaluateSignalOnCandle, TERMINAL };
