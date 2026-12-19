'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ny } = require('../helpers');
const { buildBullishCEMScenario } = require('../fixtures/scenarios');
const { defaults } = require('../../src/config');
const { Database } = require('../../src/storage/database');
const { analyzeContext } = require('../../src/ict/ict-engine');
const { StrategyManager } = require('../../src/strategies/strategy-manager');
const { SignalManager } = require('../../src/signals/signal-manager');
const { TelegramBot } = require('../../src/telegram/telegram-bot');
const { NotificationManager } = require('../../src/telegram/notification-manager');
const { evaluateSignalOnCandle } = require('../../src/signals/signal-tracker');
const { MockProvider } = require('../../src/data/providers/mock');
const { MarketData } = require('../../src/data/market-data');
const { CandleManager } = require('../../src/data/candle-manager');
const { Scheduler } = require('../../src/scheduler/scheduler');

const MARKET = { symbol: 'XAUUSD', decimals: 2, pointSize: 0.01, defaultSpread: 0.25 };

test('full pipeline creates exactly one signal and rejects duplicate replays', async () => {
  const db = await Database.open(':memory:');
  try {
    const sm = new SignalManager({ db, config: defaults, market: MARKET });
    const { asOfMs, candlesByTf } = buildBullishCEMScenario();
    const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
    const out = new StrategyManager().evaluate(ctx, defaults);

    const r1 = sm.processStrategyOutput({ ctx, strategyOutput: out });
    assert.equal(r1.created.length, 1);
    const sig = r1.created[0];
    assert.equal(sig.status, 'ACTIVE');

    // Feed exact same scenario again -> zero new signals
    const r2 = sm.processStrategyOutput({ ctx, strategyOutput: out });
    assert.equal(r2.created.length, 0);
    assert.ok(r2.rejected[0].reasons.includes('DUPLICATE_SETUP'));
    assert.equal(db.listSignals(10).length, 1);
    assert.equal(db.countOutboxByStatus().PENDING, 1);

    // Flush outbox with mocked Telegram
    const sent = [];
    const bot = new TelegramBot({
      token: 't', chatId: 'c', dryRun: false,
      fetchImpl: async (url, opts) => {
        sent.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 500 + sent.length } }) };
      },
    });
    const notifier = new NotificationManager({ db, bot });
    await notifier.flush();
    await notifier.flush(); // second flush must send nothing
    assert.equal(sent.length, 1);
    assert.equal(db.getSignal(sig.id).telegramMessageId, 501);
  } finally {
    db.close();
  }
});

test('database refuses to widen stop loss after publication', async () => {
  const db = await Database.open(':memory:');
  try {
    const sm = new SignalManager({ db, config: defaults, market: MARKET });
    const { asOfMs, candlesByTf } = buildBullishCEMScenario();
    const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
    const sig = sm.processStrategyOutput({ ctx, strategyOutput: new StrategyManager().evaluate(ctx, defaults) }).created[0];

    assert.throws(() => db.updateSignalState(sig.id, { effectiveSl: sig.sl - 5 }), /Refused to widen/);
    // Tightening SL to entryRef is allowed
    db.updateSignalState(sig.id, { effectiveSl: sig.entryRef });
    assert.equal(db.getSignal(sig.id).effectiveSl, sig.entryRef);
  } finally {
    db.close();
  }
});

test('lifecycle: SL-first tie-break, TP1 -> BE -> CLOSED_BE, invalidation, expiry, and rollover time-stop', () => {
  const t0 = ny('2026-12-16T03:15');
  const base = {
    id: 'S1', direction: 'BUY', bias: 'BULLISH', status: 'ACTIVE',
    zoneTop: 100, zoneBottom: 98, proximal: 100, entryRef: 100,
    sl: 95, effectiveSl: 95, riskDist: 5,
    tp1: 110, tp2: 120, tp3: 130, rr1: 2, rr2: 4, rr3: 6,
    partials: [0.5, 0.3, 0.2], moveSlToBeAfterTP1: true,
    tp1Hit: false, tp2Hit: false, tp3Hit: false,
    createdAt: t0, triggeredAt: null, expiresAt: t0 + 30 * 60_000,
  };

  // 1) Same M1 bar hits both SL and TP1 after trigger -> SL wins conservatively
  const rTie = evaluateSignalOnCandle(base, { time: t0, open: 101, high: 115, low: 94, close: 108 }, { tf: 'M1' });
  assert.deepEqual(rTie.events.map((e) => e.eventType), ['TRIGGERED', 'STOPPED']);
  assert.equal(rTie.next.realizedR, -1);

  // 2) TP1 -> BE move -> CLOSED_BE (+1.0R)
  let s = evaluateSignalOnCandle(base, { time: t0, open: 101, high: 102, low: 99.5, close: 101 }, { tf: 'M1' }).next;
  assert.equal(s.status, 'TRIGGERED');
  let evs = [{ eventType: 'TRIGGERED' }];
  let step = evaluateSignalOnCandle(s, { time: t0 + 60_000, open: 101, high: 111, low: 101, close: 110 }, { tf: 'M1', existingEvents: evs });
  assert.equal(step.events[0].eventType, 'TP1_HIT');
  assert.equal(step.next.effectiveSl, 100);
  evs.push(...step.events);
  step = evaluateSignalOnCandle(step.next, { time: t0 + 120_000, open: 110, high: 110, low: 99, close: 100 }, { tf: 'M1', existingEvents: evs });
  assert.equal(step.events[0].eventType, 'CLOSED_BE');
  assert.equal(step.next.realizedR, 1);

  // 3) Bias flip invalidates pending signal
  const flip = evaluateSignalOnCandle(base, { time: t0, open: 101, high: 102, low: 101, close: 102 }, { tf: 'M1', currentBias: 'BEARISH' });
  assert.equal(flip.next.status, 'INVALIDATED');
  assert.equal(flip.events[0].reason, 'BIAS_FLIPPED');

  // 4) TP1 hit before entry invalidates pending signal
  const tpBefore = evaluateSignalOnCandle(base, { time: t0, open: 102, high: 112, low: 101, close: 111 }, { tf: 'M1' });
  assert.equal(tpBefore.events[0].reason, 'TP1_HIT_BEFORE_ENTRY');

  // 5) Pending expiry
  const exp = evaluateSignalOnCandle(base, { time: t0 + 30 * 60_000, open: 102, high: 103, low: 101, close: 102 }, { tf: 'M1' });
  assert.equal(exp.next.status, 'EXPIRED');
  assert.equal(exp.events[0].realizedR, 0);

  // 6) Triggered rollover time-stop at 17:00 NY
  const trig = { ...base, status: 'TRIGGERED', triggeredAt: t0 };
  const rollover = ny('2026-12-16T16:59');
  const ts = evaluateSignalOnCandle(trig, { time: rollover, open: 105, high: 106, low: 104, close: 105 }, {
    tf: 'M1', existingEvents: [{ eventType: 'TRIGGERED' }],
  });
  assert.equal(ts.next.status, 'EXPIRED');
  assert.equal(ts.next.realizedR, 1); // (105-100)/5 = 1R
});

test('restart recovery replays missed M1 candles without duplicating Telegram messages', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ict-bot-rec-'));
  const sent = [];
  const makeBot = () =>
    new TelegramBot({
      token: 't', chatId: 'c', dryRun: false,
      fetchImpl: async (url, opts) => {
        const body = JSON.parse(opts.body);
        sent.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 700 + sent.length } }) };
      },
    });

  let sig;
  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  try {
    // ---- Run 1: create signal & send initial Telegram message ----
    const db1 = await Database.open(tmpDir);
    const sm1 = new SignalManager({ db: db1, config: defaults, market: MARKET });
    const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
    sig = sm1.processStrategyOutput({ ctx, strategyOutput: new StrategyManager().evaluate(ctx, defaults) }).created[0];
    await new NotificationManager({ db: db1, bot: makeBot() }).flush();
    assert.equal(sent.length, 1);
    db1.close();

    // Verify signals.json and state.json exist and are valid JSON
    assert.equal(fs.existsSync(path.join(tmpDir, 'signals.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'state.json')), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'signals.json'), 'utf8')).signals.length, 1);

    // ---- Run 2: restart, backfill missed M1 candles hitting entry + TP1 ----
    const db2 = await Database.open(tmpDir);
    const sm2 = new SignalManager({ db: db2, config: defaults, market: MARKET });
    const missedM1 = [
      { time: asOfMs, open: sig.proximal + 2, high: sig.proximal + 2, low: sig.proximal - 0.1, close: sig.proximal + 1, complete: true },
      { time: asOfMs + 60_000, open: sig.proximal + 1, high: sig.tp1 + 1, low: sig.proximal + 0.5, close: sig.tp1 + 0.5, complete: true },
    ];
    const rec = sm2.recover({ M1: missedM1 });
    assert.deepEqual(rec.map((e) => e.eventType), ['TRIGGERED', 'TP1_HIT']);
    // Recovering again with the same candles must be a no-op
    assert.equal(sm2.recover({ M1: missedM1 }).length, 0);

    await new NotificationManager({ db: db2, bot: makeBot() }).flush();
    assert.equal(sent.length, 3); // CREATED + TRIGGERED + TP1_HIT (no duplicate CREATED)
    assert.equal(sent[1].reply_to_message_id, 701);
    assert.equal(sent[2].reply_to_message_id, 701);
    db2.close();
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows antivirus/handle delay on temp dir
    }
  }
});

test('Scheduler tick runs end-to-end with MockProvider and skips spread-too-wide setups', async () => {
  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const db = await Database.open(':memory:');
  try {
    // Inject a huge spread on latest M5 bar -> must be rejected by G11
    const wideM5 = candlesByTf.M5.map((c, i) => (i === candlesByTf.M5.length - 1 ? { ...c, spread: 2.5 } : c));
    const mock = new MockProvider({ ...candlesByTf, M5: wideM5 });
    const now = asOfMs + 10_000;
    const md = new MarketData(mock, { sleep: async () => {}, maxRetries: 0 });
    const cm = new CandleManager({ marketData: md, strategy: defaults, now: () => now });
    const bot = new TelegramBot({ dryRun: true });
    const notifier = new NotificationManager({ db, bot, now: () => now });
    const sm = new SignalManager({ db, config: defaults, market: MARKET });
    const sched = new Scheduler({
      candleManager: cm, signalManager: sm, notifier, db, config: defaults,
      now: () => now, requiredTfs: ['M5'],
    });
    const res = await sched.tick({ forceAnalyze: true });
    assert.equal(res.created.length, 0);
    assert.ok(res.rejected[0].reasons.includes('SPREAD_TOO_WIDE'));
  } finally {
    db.close();
  }
});

test('Scheduler performs one final tracking pass right after market close to resolve rollover time-stop', async () => {
  const db = await Database.open(':memory:');
  try {
    const tOpen = ny('2026-12-16T03:15');
    db.insertSignal({
      id: 'XAU-ROLL-1', fingerprint: 'fp-roll-1', strategy: 'COMPLETE_ENTRY', strategyLabel: 'ICT Complete Entry Model',
      symbol: 'XAUUSD', direction: 'BUY', timeframe: 'M5', session: 'LONDON_KZ', sessionLabel: 'London Kill Zone',
      sessionStartMs: ny('2026-12-16T02:00'), sessionEndMs: ny('2026-12-16T05:00'), tradingDay: '2026-12-16',
      windowKey: '2026-12-16:LONDON_KZ:COMPLETE_ENTRY', bias: 'BULLISH', biasStrength: 'STRONG',
      zoneType: 'FVG', zoneTop: 100, zoneBottom: 98, proximal: 100, entryRef: 100, spread: 0.2,
      sl: 95, effectiveSl: 95, riskDist: 5, tp1: 110, tp2: 120, tp3: null, rr1: 2, rr2: 4, rr3: null,
      partials: [0.5, 0.5], moveSlToBeAfterTP1: true, riskPercent: 0.5, score: 80, quality: 'High',
      checklist: [], status: 'TRIGGERED', tp1Hit: false, tp2Hit: false, tp3Hit: false,
      createdAt: tOpen, triggeredAt: tOpen, expiresAt: ny('2026-12-16T05:30'),
    });

    const closeBar = { time: ny('2026-12-16T16:59'), open: 104, high: 105, low: 103, close: 105, complete: true };
    const nowAfterClose = ny('2026-12-16T17:00') + 10_000; // inside 17:00-18:00 NY break (market closed)
    const mock = new MockProvider({ M1: [closeBar], M5: [] });
    const cm = new CandleManager({ marketData: new MarketData(mock, { sleep: async () => {}, maxRetries: 0 }), strategy: defaults, now: () => nowAfterClose });
    const sm = new SignalManager({ db, config: defaults, market: MARKET });
    const sched = new Scheduler({
      candleManager: cm, signalManager: sm,
      notifier: new NotificationManager({ db, bot: new TelegramBot({ dryRun: true }) }),
      db, config: defaults, now: () => nowAfterClose,
    });

    const r1 = await sched.tick();
    assert.equal(r1.reason, 'MARKET_CLOSED');
    assert.equal(r1.trackedEvents.length, 1);
    assert.equal(r1.trackedEvents[0].eventType, 'EXPIRED');
    assert.equal(db.getSignal('XAU-ROLL-1').status, 'EXPIRED');
  } finally {
    db.close();
  }
});
