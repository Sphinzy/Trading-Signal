'use strict';

const crypto = require('node:crypto');
const { analyzeSMC } = require('./smc-engine');
const { formatSmcSignalMessage } = require('../telegram/message-template');
const { toNY, tradingDayKey } = require('../utils/time');
const { getLogger } = require('../utils/logger');
const { validateSmcRiskPlan } = require('../risk/risk-manager');
const { checkDailyLimits } = require('../risk/daily-guard');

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
 * Runs the SMC Continuation engine on shared validated candles (M5-only entries),
 * deduplicates persistently in JSON storage (surviving restarts), and queues
 * clearly labeled `[SMC]` Telegram messages through the shared outbox.
 *
 * SMC signals do NOT consume ICT's daily signal quota or daily loss stop.
 */
class SmcRunner {
  constructor({ db, config, market, displayTz = 'Asia/Bangkok', newsFilter = null }) {
    this.db = db;
    this.cfg = config;
    this.market = market;
    this.displayTz = displayTz;
    this.newsFilter = newsFilter;
  }

  /** Pure analysis helper (no DB writes / outbox side effects) used by the scheduler & coordinator. */
  analyze({ h4 = null, h1, m15, m5, entryTf = 'M5', requireH4 = false, dataTradable = { ok: true, reasons: [] } }) {
    if (!dataTradable.ok) {
      log.debug({ reasons: dataTradable.reasons }, 'SMC skipped: unhealthy market data');
      return {
        signal: null,
        reason: `DATA_UNHEALTHY:${dataTradable.reasons.join(',')}`,
        bias: 'NEUTRAL',
        h4Bias: 'UNDEFINED',
        h1Bias: 'UNDEFINED',
        liquidityStatus: 'Waiting for fresh M15 data',
        entryStatus: 'Waiting for fresh M5 data',
      };
    }

    return analyzeSMC({
      h4: h4 ? h4.slice(-200) : null,
      h1: (h1 || []).slice(-200),
      m15: (m15 || []).slice(-200),
      m5: (m5 || []).slice(-200),
      entryTf: entryTf || 'M5',
      symbol: this.market.symbol,
      decimals: this.market.decimals,
      requireH4,
      allowModerateBias: this.cfg.bias?.allowModerateBias ?? true,
    });
  }

  validateSignal(data, asOfMs) {
    const spread = Number.isFinite(data.spread) ? data.spread : this.market.defaultSpread;
    const riskPlan = validateSmcRiskPlan({
      data,
      config: this.cfg,
      spread,
      atrM15: data.atrM15,
      decimals: this.market.decimals,
    });
    const reasons = [];
    if (!riskPlan.valid) reasons.push(riskPlan.reason);
    if (spread > this.cfg.filters.maxSpread) reasons.push('SPREAD_TOO_WIDE');

    const dayKey = tradingDayKey(asOfMs, this.cfg.tradingDay.boundaryHourNY);
    const windowKey = `${dayKey}:SMC:${STRATEGY_ID}`;
    const dailyCount = this.db.countSignalsForStrategyDay(dayKey, STRATEGY_ID);
    const limits = checkDailyLimits({
      asOfMs,
      strategy: STRATEGY_ID,
      windowName: null,
      dailyStats: { signalCount: dailyCount, realizedR: 0, lossStopped: false },
      config: this.cfg,
    });
    if (!limits.allowed) reasons.push(limits.reason);
    if (this.db.countSignalsInWindow(windowKey) >= this.cfg.limits.maxSignalsPerWindow) reasons.push('MAX_SIGNALS_PER_WINDOW');

    const news = this.newsFilter
      ? this.newsFilter.check(asOfMs)
      : { blocked: this.cfg.filters.newsFailMode === 'closed', available: false, reason: 'NEWS_FEED_UNAVAILABLE' };
    if (news.blocked) reasons.push(news.reason || 'NEWS_BLACKOUT');
    return { valid: reasons.length === 0, reasons, riskPlan, news };
  }

  buildSignalRecord(data, asOfMs, riskPlan, news) {
    const fingerprint = smcFingerprint(data);
    const id = smcSignalId(data, asOfMs, fingerprint);
    const dayKey = tradingDayKey(asOfMs, this.cfg.tradingDay.boundaryHourNY);
    const sideLabel = data.signal === 'BUY' ? 'SSL' : 'BSL';
    const checklist = [
      { ok: true, text: `Overall Bias: ${data.bias} (H4: ${data.h4Bias || 'N/A'}, H1: ${data.h1Bias || data.bias})` },
      { ok: true, text: `M15 Liquidity Sweep: ${sideLabel} @ ${data.sweepLevel.toFixed(this.market.decimals)}` },
      { ok: true, text: `M5 ${data.fvgType === 'BULLISH' ? 'Bullish' : 'Bearish'} FVG Retest (Candle Close)` },
    ];
    if (data.displacementConfirmed) checklist.push({ ok: true, text: 'M5 Displacement confirmed' });
    if (data.obConfluence) checklist.push({ ok: true, text: 'Order Block confluence' });

    return {
      id,
      fingerprint,
      strategy: STRATEGY_ID,
      strategyLabel: 'SMC Continuation',
      symbol: data.symbol,
      direction: data.signal,
      timeframe: 'M5',
      liquidityTimeframe: 'M15',
      session: 'SMC_24_5',
      sessionLabel: '24/5 (SMC)',
      sessionStartMs: asOfMs,
      sessionEndMs: asOfMs,
      tradingDay: dayKey,
      windowKey: `${dayKey}:SMC:${STRATEGY_ID}`,
      bias: data.bias,
      biasStrength: data.biasStrength || 'H1',
      h4Bias: data.h4Bias || 'UNDEFINED',
      h1Bias: data.h1Bias || data.bias,
      zoneType: data.obConfluence ? 'OB + FVG' : 'FVG',
      zoneTop: data.fvgTop,
      zoneBottom: data.fvgBottom,
      proximal: data.entry,
      entryRef: riskPlan.entryRef,
      spread: riskPlan.spread,
      sl: riskPlan.sl,
      effectiveSl: riskPlan.sl,
      riskDist: riskPlan.riskDist,
      tp1: riskPlan.targets[0]?.price ?? null,
      tp2: riskPlan.targets[1]?.price ?? null,
      tp3: riskPlan.targets[2]?.price ?? null,
      rr1: riskPlan.targets[0]?.rr ?? null,
      rr2: riskPlan.targets[1]?.rr ?? null,
      rr3: riskPlan.targets[2]?.rr ?? null,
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
      obConfluence: Boolean(data.obConfluence),
      displacementConfirmed: Boolean(data.displacementConfirmed),
      score: 0,
      quality: 'N/A',
      scoreBreakdown: {},
      checklist,
      newsWarning: Boolean(news && !news.available),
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
  }

  /** Persists and queues a pre-analyzed SMC signal (if not duplicate). */
  publish(data, asOfMs) {
    const fingerprint = smcFingerprint(data);
    if (this.db.hasFingerprint(fingerprint)) {
      log.debug({ fingerprint }, 'SMC duplicate signal ignored');
      return { created: null, reason: 'DUPLICATE_SETUP' };
    }
    const validation = this.validateSignal(data, asOfMs);
    if (!validation.valid) {
      const reason = validation.reasons.join('|');
      this.db.recordSetup({
        strategy: STRATEGY_ID,
        symbol: data.symbol,
        direction: data.signal,
        session: 'SMC_24_5',
        state: 'REJECTED',
        noTradeReason: reason,
        evaluatedAt: asOfMs,
        meta: { rrChecked: validation.riskPlan.rrChecked, rrCheckTarget: validation.riskPlan.rrCheckTarget },
      });
      return { created: null, reason };
    }
    const signal = this.buildSignalRecord(data, asOfMs, validation.riskPlan, validation.news);

    const text = formatSmcSignalMessage(signal, {
      decimals: this.market.decimals,
      displayTz: this.displayTz,
    });

    const saved = this.db.transaction(() => {
      if (this.db.hasFingerprint(signal.fingerprint)) return false;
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

  /** Backwards-compatible analyze + publish entrypoint. */
  evaluate({ h4 = null, h1, m15, m5, entryTf = 'M5', requireH4 = false, asOfMs, dataTradable = { ok: true, reasons: [] }, recordNoTrade = true }) {
    const res = this.analyze({ h4, h1, m15, m5, entryTf, requireH4, dataTradable });
    if (!res.signal) {
      if (recordNoTrade && !String(res.reason || '').startsWith('DATA_UNHEALTHY:')) {
        this.db.recordSetup({
          strategy: STRATEGY_ID,
          symbol: this.market.symbol,
          state: 'NO_TRADE',
          noTradeReason: res.reason,
          evaluatedAt: asOfMs,
        });
      }
      return { created: null, reason: res.reason, analysis: res };
    }
    const pub = this.publish(res.signal, asOfMs);
    return { ...pub, analysis: res };
  }
}

module.exports = { SmcRunner, STRATEGY_ID, smcFingerprint };
