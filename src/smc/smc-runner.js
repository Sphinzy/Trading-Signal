'use strict';

const crypto = require('node:crypto');
const { analyzeSMC } = require('./smc-engine');
const { formatSmcSignalMessage } = require('../telegram/message-template');
const { toNY, tradingDayKey } = require('../utils/time');
const { getLogger } = require('../utils/logger');

const log = getLogger('smc-runner');

const STRATEGY_ID = 'SMC_CONTINUATION';

function smcFingerprint(data) {
  const raw = [
    STRATEGY_ID,
    data.symbol,
    data.signal,
    data.sweepTime || '',
    data.retestTime || '',
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

function smcSignalId(data, asOfMs, fingerprint) {
  const date = toNY(asOfMs).toFormat('yyyyLLdd');
  const sym = data.symbol.replace(/[^A-Z]/gi, '').slice(0, 3).toUpperCase();
  const side = data.signal === 'BUY' ? 'B' : 'S';
  return `SMC-${sym}-${date}-${side}-${fingerprint.slice(0, 4).toUpperCase()}`;
}

/**
 * Runs the independent SMC engine on shared validated candles, deduplicates
 * persistently in SQLite (surviving restarts), and queues clearly labeled
 * `[SMC]` Telegram messages through the shared outbox.
 *
 * SMC signals do NOT consume ICT's daily signal quota or daily loss stop.
 */
class SmcRunner {
  constructor({ db, config, market, displayTz = 'Asia/Bangkok' }) {
    this.db = db;
    this.cfg = config;
    this.market = market;
    this.displayTz = displayTz;
  }

  evaluate({ h1, m15, m5, asOfMs, dataTradable = { ok: true, reasons: [] } }) {
    if (!dataTradable.ok) {
      log.debug({ reasons: dataTradable.reasons }, 'SMC skipped: unhealthy market data');
      return { created: null, reason: `DATA_UNHEALTHY:${dataTradable.reasons.join(',')}` };
    }

    const res = analyzeSMC({
      h1: h1.slice(-200),
      m15: m15.slice(-200),
      m5: m5.slice(-200),
      symbol: this.market.symbol,
      decimals: this.market.decimals,
    });

    if (!res.signal) {
      this.db.recordSetup({
        strategy: STRATEGY_ID,
        symbol: this.market.symbol,
        state: 'NO_TRADE',
        noTradeReason: res.reason,
        evaluatedAt: asOfMs,
      });
      return { created: null, reason: res.reason };
    }

    const data = res.signal;
    const fingerprint = smcFingerprint(data);
    if (this.db.hasFingerprint(fingerprint)) {
      log.debug({ fingerprint }, 'SMC duplicate signal ignored');
      return { created: null, reason: 'DUPLICATE_SETUP' };
    }

    const id = smcSignalId(data, asOfMs, fingerprint);
    const dayKey = tradingDayKey(asOfMs, this.cfg.tradingDay.boundaryHourNY);
    const signal = {
      id,
      fingerprint,
      strategy: STRATEGY_ID,
      strategyLabel: 'SMC Continuation',
      symbol: data.symbol,
      direction: data.signal,
      timeframe: data.timeframe,
      session: 'SMC_24_5',
      sessionLabel: '24/5 (SMC)',
      sessionStartMs: asOfMs,
      sessionEndMs: asOfMs,
      tradingDay: dayKey,
      windowKey: `${dayKey}:SMC:${STRATEGY_ID}`,
      bias: data.bias,
      biasStrength: 'H1',
      zoneType: 'FVG',
      zoneTop: data.fvgTop,
      zoneBottom: data.fvgBottom,
      proximal: data.entry,
      entryRef: data.entry,
      spread: data.spread,
      sl: data.sl,
      effectiveSl: data.sl,
      riskDist: data.risk,
      tp1: data.tp1,
      tp2: data.tp2,
      tp3: data.tp3,
      rr1: 1,
      rr2: 2,
      rr3: 3,
      tp1Label: '1R',
      tp2Label: '2R',
      tp3Label: '3R',
      partials: [0.34, 0.33, 0.33],
      moveSlToBeAfterTP1: false,
      riskPercent: this.cfg.risk.riskPercent,
      dolLabel: null,
      dolPrice: null,
      sweepLabel: data.liquiditySweep,
      sweepTime: Date.parse(data.sweepTime) || null,
      sweepExtreme: data.sweepLevel,
      mssTime: Date.parse(data.retestTime) || null,
      score: 0,
      quality: 'N/A',
      scoreBreakdown: {},
      checklist: [
        { ok: true, text: `H1 Bias: ${data.bias}` },
        { ok: true, text: `M15 Sweep: ${data.liquiditySweep} (${data.sweepLevel.toFixed(this.market.decimals)})` },
        { ok: true, text: 'M5 FVG Retest (Candle Close)' },
      ],
      newsWarning: false,
      status: 'TRIGGERED',
      tp1Hit: false,
      tp2Hit: false,
      tp3Hit: false,
      realizedR: null,
      telegramMessageId: null,
      createdAt: asOfMs,
      triggeredAt: asOfMs,
      expiresAt: asOfMs + 24 * 3600_000,
      closedAt: null,
      closeReason: null,
    };

    const text = formatSmcSignalMessage(signal, {
      decimals: this.market.decimals,
      displayTz: this.displayTz,
    });

    const saved = this.db.transaction(() => {
      if (this.db.hasFingerprint(fingerprint)) return false;
      this.db.insertSignal(signal);
      this.db.insertSignalEvent({
        signalId: signal.id,
        eventType: 'CREATED',
        eventTime: asOfMs,
        price: signal.entryRef,
      });
      this.db.enqueueOutbox({
        signalId: signal.id,
        eventType: 'CREATED',
        text,
        isReply: false,
        now: asOfMs,
      });
      return true;
    });

    if (!saved) return { created: null, reason: 'DUPLICATE_SETUP' };

    this.db.recordSetup({
      strategy: STRATEGY_ID,
      symbol: signal.symbol,
      direction: signal.direction,
      session: 'SMC_24_5',
      state: 'PUBLISHED',
      evaluatedAt: asOfMs,
      meta: { signalId: signal.id },
    });

    log.info({ signalId: signal.id, direction: signal.direction, entry: signal.entryRef, sl: signal.sl }, 'SMC signal created');
    return { created: signal, reason: null };
  }
}

module.exports = { SmcRunner, STRATEGY_ID, smcFingerprint };
