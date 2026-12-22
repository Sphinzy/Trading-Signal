'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny, candles } = require('../helpers');
const { buildBullishCEMScenario } = require('../fixtures/scenarios');
const { defaults } = require('../../src/config');
const { tfMs, tradingDayKey } = require('../../src/utils/time');
const { Database } = require('../../src/storage/database');
const { analyzeSMC } = require('../../src/smc/smc-engine');
const { SmcRunner } = require('../../src/smc/smc-runner');
const { SignalManager } = require('../../src/signals/signal-manager');
const { TelegramBot } = require('../../src/telegram/telegram-bot');
const { NotificationManager } = require('../../src/telegram/notification-manager');
const { MockProvider } = require('../../src/data/providers/mock');
const { MarketData } = require('../../src/data/market-data');
const { CandleManager } = require('../../src/data/candle-manager');
const { Scheduler } = require('../../src/scheduler/scheduler');
const { createHttpApp } = require('../../src/http/server');

const MARKET = { symbol: 'XAUUSD', decimals: 2, pointSize: 0.01, defaultSpread: 0.25 };

/** Builds synthetic H1/M15/M5 series that triggers a bullish SMC Continuation signal. */
function buildBullishSMCSeries() {
  const endM5 = ny('2026-12-16T03:15');

  // H1: clear bullish close above pivot high (pivotLen = 3)
  const h1Rows = [
    [2300, 2305, 2298, 2302],
    [2302, 2308, 2300, 2306],
    [2306, 2312, 2304, 2310],
    [2310, 2320, 2308, 2318], // idx 3 pivot high = 2320
    [2318, 2319, 2312, 2314],
    [2314, 2316, 2310, 2312],
    [2312, 2315, 2309, 2313],
    [2313, 2318, 2311, 2317],
    [2317, 2326, 2316, 2325], // close 2325 > 2320 -> BULLISH
    [2325, 2330, 2323, 2328],
    [2328, 2332, 2326, 2330],
    [2330, 2335, 2328, 2333],
  ];
  const h1Start = ny('2026-12-16T03:00') - h1Rows.length * tfMs('H1');
  const h1 = candles(h1Rows, 'H1', h1Start);

  // M15: pivot low = 2320 at idx 3 (confirmed at idx 6), swept at idx 8 (low 2318, close 2322)
  const m15Rows = [
    [2330, 2332, 2328, 2329],
    [2329, 2331, 2326, 2327],
    [2327, 2328, 2324, 2325],
    [2325, 2326, 2320, 2322], // idx 3 pivot low = 2320
    [2322, 2326, 2321, 2325],
    [2325, 2329, 2323, 2328],
    [2328, 2330, 2326, 2329], // confirms pivot low 2320
    [2329, 2330, 2322, 2324],
    [2324, 2326, 2318, 2323], // idx 8 BULLISH_SWEEP at 02:45
    [2323, 2331, 2322, 2330], // idx 9 at 03:00 (closes 03:15)
  ];
  const m15Start = endM5 - m15Rows.length * tfMs('M15');
  const m15 = candles(m15Rows, 'M15', m15Start);

  // M5: 12 bars ending 03:15; bullish FVG after sweep (02:45), retested bullishly on latest bar
  const m5Rows = [
    [2328, 2329, 2327, 2328],
    [2328, 2329, 2326, 2327],
    [2327, 2328, 2325, 2326],
    [2326, 2327, 2324, 2325],
    [2325, 2326, 2323, 2324],
    [2324, 2325, 2322, 2323],
    [2323, 2324, 2318, 2322], // 02:45 sweep low 2318
    [2322, 2324, 2321, 2323], // 02:50
    [2323, 2324, 2322, 2323.5], // 02:55 c1 high=2324
    [2323.5, 2330, 2323, 2329], // 03:00 c2
    [2329, 2332, 2327, 2331], // 03:05 c3 low=2327 -> bullish FVG [2324, 2327]
    [2331, 2332, 2326, 2332], // 03:10 retests FVG (low 2326 <= 2327) and closes bullish at 2332
  ];
  const m5Start = endM5 - m5Rows.length * tfMs('M5');
  const m5 = candles(m5Rows, 'M5', m5Start);

  return { asOfMs: endM5, h1, m15, m5 };
}

test('SmcRunner creates [SMC] signal, deduplicates, isolates ICT daily stats, and tags lifecycle replies [SMC]', async () => {
  const { asOfMs, h1, m15, m5 } = buildBullishSMCSeries();
  const raw = analyzeSMC({ h1, m15, m5 });
  assert.ok(raw.signal, `Expected SMC signal, got ${raw.reason}`);
  assert.equal(raw.signal.signal, 'BUY');
  assert.equal(raw.signal.entry, 2332);
  assert.equal(raw.signal.sl, 2318);

  // Stale retest (appending 4 extra non-retesting candles after retest) must be rejected instead of chasing late
  const extraM5 = [
    ...m5,
    ...Array.from({ length: 4 }, (_, k) => ({
      time: m5[m5.length - 1].time + (k + 1) * tfMs('M5'),
      open: 2332 + k, high: 2333 + k, low: 2331 + k, close: 2332.5 + k, volume: 100, spread: 0.2, complete: true,
    })),
  ];
  const stale = analyzeSMC({ h1, m15, m5: extraM5 });
  assert.equal(stale.signal, null);
  assert.equal(stale.reason, 'NO_FVG_RETEST');

  const db = await Database.open(':memory:');
  const sent = [];
  const bot = new TelegramBot({
    token: 't', chatId: 'c', dryRun: false,
    fetchImpl: async (url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 900 + sent.length } }) };
    },
  });

  try {
    const strictRunner = new SmcRunner({
      db,
      config: defaults,
      market: MARKET,
      newsFilter: { check: () => ({ blocked: false, available: true }) },
    });
    const strictResult = strictRunner.evaluate({ h1, m15, m5, asOfMs });
    assert.equal(strictResult.created, null);
    assert.match(strictResult.reason, /RR_BELOW_MINIMUM/);

    const smcConfig = structuredClone(defaults);
    smcConfig.risk.rrCheckTarget = 'FINAL';
    const runner = new SmcRunner({ db, config: smcConfig, market: MARKET, newsFilter: { check: () => ({ blocked: false, available: true }) } });
    const r1 = runner.evaluate({ h1, m15, m5, asOfMs });
    assert.ok(r1.created);
    assert.equal(r1.created.strategy, 'SMC_CONTINUATION');
    assert.equal(r1.created.status, 'TRIGGERED');

    // Duplicate replay ignored
    const r2 = runner.evaluate({ h1, m15, m5, asOfMs });
    assert.equal(r2.created, null);
    assert.equal(r2.reason, 'DUPLICATE_SETUP');

    // ICT daily_stats quota must NOT be incremented by SMC
    const dayKey = tradingDayKey(asOfMs, 17);
    assert.equal(db.getDailyStats(dayKey).signalCount, 0);

    // Track SMC stop-out -> must NOT hit ICT dailyLossStopR or cooldown
    const sm = new SignalManager({ db, config: defaults, market: MARKET });
    const events = sm.trackCandles([{ time: asOfMs, open: 2330, high: 2330, low: 2317, close: 2317.5, complete: true }], { tf: 'M1' });
    assert.equal(events[0].eventType, 'STOPPED');
    assert.equal(db.getDailyStats(dayKey).realizedR, 0);
    assert.equal(db.getLastStopAt(), null);

    // Flush outbox and verify clear [SMC] labels on both entry and SL update
    await new NotificationManager({ db, bot }).flush();
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, /\[SMC\] XAUUSD — BUY SIGNAL/);
    assert.match(sent[0].text, /<b>Strategy:<\/b> SMC Continuation/);
    assert.match(sent[0].text, /<b>Entry Timeframe:<\/b> M5/);
    assert.match(sent[0].text, /<b>Liquidity Timeframe:<\/b> M15/);
    assert.match(sent[1].text, /\[SMC\] STOP LOSS REACHED/);
    assert.equal(sent[1].reply_to_message_id, 901);

    // Stats show byConcept breakdown
    const stats = db.getSummaryStats();
    assert.equal(stats.byConcept.SMC.totalSignals, 1);
    assert.equal(stats.byConcept.ICT.totalSignals, 0);
    assert.equal(db.listSignals(10, { concept: 'SMC' }).length, 1);
    assert.equal(db.listSignals(10, { concept: 'ICT' }).length, 0);
  } finally {
    db.close();
  }
});

test('Scheduler runs ICT and SMC independently: missing D1/H4 does not block SMC, and ICT still emits [ICT]', async () => {
  // 1) SMC succeeds even when D1/H4 are absent
  const smc = buildBullishSMCSeries();
  const db1 = await Database.open(':memory:');
  try {
    const now = smc.asOfMs + 10_000;
    const mock = new MockProvider({ H1: smc.h1, M15: smc.m15, M5: smc.m5 });
    const cm = new CandleManager({ marketData: new MarketData(mock, { sleep: async () => {}, maxRetries: 0 }), strategy: defaults, now: () => now });
    // Lower min history check by passing exact health-valid series via smcRequiredTfs = []
    const sm = new SignalManager({ db: db1, config: defaults, market: MARKET });
    const smcConfig = structuredClone(defaults);
    smcConfig.risk.rrCheckTarget = 'FINAL';
    const runner = new SmcRunner({ db: db1, config: smcConfig, market: MARKET, newsFilter: { check: () => ({ blocked: false, available: true }) } });
    const sched = new Scheduler({
      candleManager: cm, signalManager: sm, smcRunner: runner,
      notifier: new NotificationManager({ db: db1, bot: new TelegramBot({ dryRun: true }) }),
      db: db1, config: defaults, now: () => now,
      enableIct: true, enableSmc: true,
      requiredTfs: ['D1', 'H4', 'M15', 'M5'],
      smcRequiredTfs: [], // synthetic fixture has 12 bars (< 50)
    });
    const res = await sched.tick({ forceAnalyze: true });
    assert.equal(res.created.length, 0);
    assert.ok(res.smcCreated, 'SMC must still emit when D1/H4 fail');
  } finally {
    db1.close();
  }

  // 2) ICT succeeds even when H1 is absent
  const ict = buildBullishCEMScenario();
  const db2 = await Database.open(':memory:');
  try {
    const now = ict.asOfMs + 10_000;
    const mock = new MockProvider(ict.candlesByTf); // no H1
    const cm = new CandleManager({ marketData: new MarketData(mock, { sleep: async () => {}, maxRetries: 0 }), strategy: defaults, now: () => now });
    const sm = new SignalManager({ db: db2, config: defaults, market: MARKET });
    const runner = new SmcRunner({ db: db2, config: defaults, market: MARKET, newsFilter: { check: () => ({ blocked: false, available: true }) } });
    const sched = new Scheduler({
      candleManager: cm, signalManager: sm, smcRunner: runner,
      notifier: new NotificationManager({ db: db2, bot: new TelegramBot({ dryRun: true }) }),
      db: db2, config: defaults, now: () => now,
      enableIct: true, enableSmc: true,
      requiredTfs: ['M5'],
      smcRequiredTfs: ['H1', 'M15', 'M5'],
    });
    const res = await sched.tick({ forceAnalyze: true });
    assert.equal(res.created.length, 1, 'ICT must still emit when H1 fails');
    assert.equal(res.smcCreated, null);
  } finally {
    db2.close();
  }
});

test('ICT + SMC coordination: agreement merges into one [ICT + SMC] signal; conflict rejects both', async () => {
  const { analyzeContext } = require('../../src/ict/ict-engine');
  const { StrategyManager } = require('../../src/strategies/strategy-manager');
  const { smcFingerprint } = require('../../src/smc/smc-runner');

  const ict = buildBullishCEMScenario();
  const ctx = analyzeContext(ict.candlesByTf, { asOfMs: ict.asOfMs, config: defaults });
  const stratOut = new StrategyManager().evaluate(ctx, defaults);

  // 1) Agreement: BUY + BUY -> single merged signal tagged [ICT + SMC], no duplicate
  const db1 = await Database.open(':memory:');
  try {
    const sm1 = new SignalManager({ db: db1, config: defaults, market: MARKET });
    const smcBuy = { signal: 'BUY', symbol: 'XAUUSD', entry: 2342, sweepTime: '2026-12-16T08:00:00Z', retestTime: '2026-12-16T08:10:00Z' };
    const fp = smcFingerprint(smcBuy);
    const out = sm1.processStrategyOutput({ ctx, strategyOutput: stratOut, smcSignal: smcBuy, smcFingerprint: fp });
    assert.equal(out.created.length, 1);
    assert.equal(out.smcConsumed, true);
    assert.equal(out.created[0].concept, 'ICT_SMC');
    assert.equal(db1.hasFingerprint(fp), true, 'SMC fingerprint must be recorded to block duplicate emit');
    assert.equal(db1.getSummaryStats().byConcept.ICT_SMC.totalSignals, 1);
    const sent = [];
    await new NotificationManager({
      db: db1,
      bot: { sendMessage: async (text) => { sent.push(text); return { ok: true, messageId: 1 }; } },
    }).flush();
    assert.match(sent[0], /\[ICT \+ SMC\] XAUUSD — BUY SIGNAL/);
    assert.match(sent[0], /<b>Strategy:<\/b> ICT \+ SMC/);
  } finally {
    db1.close();
  }

  // 2) Conflict: ICT BUY vs SMC SELL -> rejected
  const db2 = await Database.open(':memory:');
  try {
    const sm2 = new SignalManager({ db: db2, config: defaults, market: MARKET });
    const smcSell = { signal: 'SELL', symbol: 'XAUUSD', entry: 2342, sweepTime: '2026-12-16T08:00:00Z', retestTime: '2026-12-16T08:10:00Z' };
    const out = sm2.processStrategyOutput({ ctx, strategyOutput: stratOut, smcSignal: smcSell });
    assert.equal(out.created.length, 0);
    assert.equal(out.smcConsumed, true);
    assert.ok(out.rejected[0].reasons.includes('CONFLICTING_ICT_SMC_SIGNALS'));
  } finally {
    db2.close();
  }

  // 3) H4 + H1 conflict in SMC engine -> NEUTRAL (no trade)
  const smc = buildBullishSMCSeries();
  const bearH4 = smc.h1.map((c) => ({ ...c, open: 4700 - c.open, close: 4700 - c.close, high: 4700 - c.low, low: 4700 - c.high }));
  const conflictRes = analyzeSMC({ h4: bearH4, h1: smc.h1, m15: smc.m15, m5: smc.m5, requireH4: true });
  assert.equal(conflictRes.signal, null);
  assert.equal(conflictRes.bias, 'NEUTRAL');
  assert.equal(conflictRes.reason, 'H4_H1_CONFLICT');
});

test('HTTP server exposes /, /status, /tv-webhook/:secret ([SMC • WEBHOOK]), and /test-telegram/:secret', async () => {
  const db = await Database.open(':memory:');
  const sent = [];
  const bot = { sendMessage: async (text) => { sent.push(text); return { ok: true, messageId: 1, dryRun: true }; } };
  const cm = { health: {}, isTradable: () => ({ ok: true, reasons: [] }) };
  const app = createHttpApp({
    db, candleManager: cm,
    scheduler: { lastStatus: { botState: 'ONLINE', overallBias: 'BULLISH', h4Trend: 'BULLISH', h1Trend: 'BULLISH', m15Liquidity: 'Waiting for sweep', m5Entry: 'Waiting for FVG retest' } },
    telegramBot: bot, config: defaults,
    webhookSecret: 'sec123', concepts: { ict: true, smc: true },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const root = await (await fetch(`${base}/`)).json();
    assert.equal(root.success, true);
    assert.deepEqual(root.concepts, { ict: true, smc: true });

    const statusRes = await (await fetch(`${base}/status`)).json();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.overallBias, 'BULLISH');
    assert.equal(statusRes.entryTimeframe, 'M5');
    assert.equal(statusRes.liquidityTimeframe, 'M15');

    const badAuth = await fetch(`${base}/tv-webhook/wrong`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(badAuth.status, 401);

    const badBody = await fetch(`${base}/tv-webhook/sec123`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ signal: 'HOLD' }) });
    assert.equal(badBody.status, 400);

    const okWh = await fetch(`${base}/tv-webhook/sec123`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signal: 'SELL', symbol: 'XAUUSD', timeframe: 'M5', entry: '3640', sl: '3650', tp1: '3630', tp2: '3620', tp3: '3610' }),
    });
    assert.equal(okWh.status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.match(sent[0], /\[SMC • WEBHOOK\] SELL SIGNAL — XAUUSD/);

    const tg = await fetch(`${base}/test-telegram/sec123`, { method: 'POST' });
    assert.equal(tg.status, 200);
    assert.match(sent[1], /ICT Engine: <b>ON<\/b>/);
    assert.match(sent[1], /SMC Engine: <b>ON<\/b>/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
