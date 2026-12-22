'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { utc } = require('../helpers');
const { defaults, loadConfig } = require('../../src/config');
const { Database } = require('../../src/storage/database');
const { Scheduler } = require('../../src/scheduler/scheduler');
const { TelegramBot } = require('../../src/telegram/telegram-bot');
const { NotificationManager } = require('../../src/telegram/notification-manager');

test('JSON Database creates signals.json & state.json, rolls back failed transactions, and rejects corrupt JSON', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ict-json-'));
  try {
    const db = new Database(dir);
    assert.equal(fs.existsSync(path.join(dir, 'signals.json')), true);
    assert.equal(fs.existsSync(path.join(dir, 'state.json')), true);

    db.setState('last_m5_ms', 12345);
    assert.throws(() => {
      db.transaction(() => {
        db.setState('last_m5_ms', 99999);
        throw new Error('boom');
      });
    }, /boom/);
    assert.equal(db.getState('last_m5_ms'), '12345');

    // Outbox uniqueness on (signal_id, event_type)
    assert.equal(db.enqueueOutbox({ signalId: 'S1', eventType: 'CREATED', text: 'a' }), true);
    assert.equal(db.enqueueOutbox({ signalId: 'S1', eventType: 'CREATED', text: 'a' }), false);
    db.close();

    // Legacy *.sqlite path resolves to its parent directory
    const db2 = await Database.open(path.join(dir, 'old.sqlite'));
    assert.equal(db2.getState('last_m5_ms'), '12345');
    db2.close();

    // Corrupt JSON fails loudly instead of wiping deduplication history
    fs.writeFileSync(path.join(dir, 'signals.json'), '{not-valid-json', 'utf8');
    assert.throws(() => new Database(dir), /Corrupt JSON storage file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSON history retention preserves open and pending signals while bounding closed history', () => {
  const db = new Database(':memory:');
  const addSignal = (i, status = 'COMPLETED') => {
    const id = `S-${i}`;
    db.insertSignal({ id, fingerprint: `fp-${i}`, status, createdAt: i, tradingDay: 'day', strategy: 'TEST' });
    db.insertSignalEvent({ signalId: id, eventType: 'CREATED', eventTime: i });
    db.enqueueOutbox({ signalId: id, eventType: 'CREATED', text: 'test', now: i });
    const row = db.signalsData.outbox.find((o) => o.signal_id === id);
    db.markOutboxSent(row.id, i + 1, i + 1);
  };
  for (let i = 1; i <= 520; i++) addSignal(i);
  addSignal(521, 'ACTIVE');
  db.enqueueOutbox({ signalId: 'S-521', eventType: 'UPDATE', text: 'pending', now: 522 });
  db.pruneHistory();
  assert.equal(db.signalsData.signals.filter((s) => s.status === 'COMPLETED').length, 500);
  assert.ok(db.getSignal('S-521'), 'active signals are retained');
  assert.ok(db.getSignalEvents('S-521').length, 'lifecycle events for active signals are retained');
  assert.ok(db.signalsData.outbox.some((o) => o.signal_id === 'S-521' && o.status === 'PENDING'));
  assert.ok(db.signalsData.outbox.filter((o) => o.status !== 'PENDING').length <= 500);
  db.close();
});

test('Scheduler aligns next run to 1-minute and 5-minute closes plus grace (including inside grace window)', () => {
  const db = new Database(':memory:');
  const mk = (mins) =>
    new Scheduler({
      candleManager: { series: () => [], snapshot: () => ({}), refresh: async () => {}, isTradable: () => ({ ok: true, reasons: [] }) },
      signalManager: {},
      notifier: new NotificationManager({ db, bot: new TelegramBot({ dryRun: true }) }),
      db,
      config: defaults,
      checkIntervalMinutes: mins,
    });

  // 1-minute mode (grace = 5s)
  const s1 = mk(1);
  assert.equal(s1.computeNextRun(utc('2026-12-16T14:00:02')), utc('2026-12-16T14:00:05'));
  assert.equal(s1.computeNextRun(utc('2026-12-16T14:00:05')), utc('2026-12-16T14:01:05'));
  assert.equal(s1.computeNextRun(utc('2026-12-16T14:00:30')), utc('2026-12-16T14:01:05'));

  // 5-minute mode (grace = 5s)
  const s5 = mk(5);
  assert.equal(s5.computeNextRun(utc('2026-12-16T14:00:02')), utc('2026-12-16T14:00:05'));
  assert.equal(s5.computeNextRun(utc('2026-12-16T14:00:05')), utc('2026-12-16T14:05:05'));
  assert.equal(s5.computeNextRun(utc('2026-12-16T14:03:40')), utc('2026-12-16T14:05:05'));

  // Config derives DATA_DIR from legacy DB_PATH and enforces CHECK_INTERVAL_MINUTES 1..5
  assert.equal(loadConfig({ DB_PATH: './custom/ict.sqlite' }).env.DATA_DIR, './custom');
  assert.equal(loadConfig({ CHECK_INTERVAL_MINUTES: '5' }).env.CHECK_INTERVAL_MINUTES, 5);
  assert.throws(() => loadConfig({ CHECK_INTERVAL_MINUTES: '10' }));
});

test('Scheduler runs every minute without duplicating signals or NO_TRADE setup logs on the same M5 bar', async () => {
  const { buildBullishCEMScenario } = require('../fixtures/scenarios');
  const { MockProvider } = require('../../src/data/providers/mock');
  const { MarketData } = require('../../src/data/market-data');
  const { CandleManager } = require('../../src/data/candle-manager');
  const { SignalManager } = require('../../src/signals/signal-manager');

  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const db = new Database(':memory:');
  let now = asOfMs + 5000;
  const mock = new MockProvider(candlesByTf);
  const cm = new CandleManager({ marketData: new MarketData(mock, { sleep: async () => {}, maxRetries: 0 }), strategy: defaults, now: () => now });
  const sm = new SignalManager({ db, config: defaults, market: { symbol: 'XAUUSD', decimals: 2, pointSize: 0.01, defaultSpread: 0.25 } });
  const sched = new Scheduler({
    candleManager: cm, signalManager: sm,
    notifier: new NotificationManager({ db, bot: new TelegramBot({ dryRun: true }) }),
    db, config: defaults, now: () => now, checkIntervalMinutes: 1, requiredTfs: ['M5'],
  });

  // Minute 0 (:15:05) -> new M5 bar creates 1 signal
  const r1 = await sched.tick();
  assert.equal(r1.created.length, 1);
  const setupsAfter1 = db.stateData.setups.length;

  // Minute 1 (:16:05) -> runs again, refreshes H4/H1/M15/M5 (never M1), creates 0 duplicates, does not bloat setups log
  mock.calls.length = 0;
  now += 60_000;
  const r2 = await sched.tick();
  assert.equal(r2.created.length, 0);
  assert.equal(db.listSignals(10).length, 1);
  assert.equal(db.stateData.setups.length, setupsAfter1);
  assert.equal(mock.calls.some((c) => c.tf === 'M1'), false, 'Scheduler must not request M1 even with an open signal');
});

test('M1 entry confirmation is strictly blocked in config, ICT strategies, validator, and SMC', () => {
  const { ny, candles } = require('../helpers');
  const { tfMs } = require('../../src/utils/time');
  const { buildBullishCEMScenario } = require('../fixtures/scenarios');
  const { analyzeContext } = require('../../src/ict/ict-engine');
  const completeEntry = require('../../src/strategies/complete-entry');
  const silverBullet = require('../../src/strategies/silver-bullet');
  const { validateCandidate } = require('../../src/signals/signal-validator');
  const { analyzeSMC } = require('../../src/smc/smc-engine');

  // Even if ENTRY_TIMEFRAME=M1 is set in env, loadConfig enforces M5 and records a warning.
  const cfg = loadConfig({ ENTRY_TIMEFRAME: 'M1' });
  assert.equal(cfg.env.ENTRY_TIMEFRAME, 'M5');
  assert.equal(cfg.strategy.entryTimeframe, 'M5');
  assert.equal(cfg.strategy.completeEntry.mssTimeframe, 'M5');
  assert.equal(cfg.strategy.silverBullet.timeframe, 'M5');
  assert.equal(cfg.strategy.liquidity.sweepTimeframe, 'M15');
  assert.ok(cfg.warnings.some((w) => w.includes('ENTRY_TIMEFRAME=M1 overridden to M5')));

  // Direct strategy calls with forced M1 mssTimeframe/timeframe must refuse to emit M1 entries.
  const base = buildBullishCEMScenario();
  const ctx = analyzeContext(base.candlesByTf, { asOfMs: base.asOfMs, config: cfg.strategy });
  const ceM1 = completeEntry.evaluate(ctx, { ...cfg.strategy, completeEntry: { ...cfg.strategy.completeEntry, mssTimeframe: 'M1' } });
  assert.equal(ceM1.candidates.length, 0);
  assert.equal(ceM1.noTradeReason, 'NON_M5_ENTRY_BLOCKED');

  const sbCtx = { ...ctx, activeSessions: [{ name: 'SILVER_BULLET', startMs: base.asOfMs - 600_000, endMs: base.asOfMs + 3000_000 }] };
  const sbM1 = silverBullet.evaluate(sbCtx, { ...cfg.strategy, silverBullet: { ...cfg.strategy.silverBullet, timeframe: 'M1' } });
  assert.equal(sbM1.candidates.length, 0);
  assert.equal(sbM1.noTradeReason, 'NON_M5_ENTRY_BLOCKED');

  // Validator gate blocks any non-M5 candidate
  const validCe = completeEntry.evaluate(ctx, cfg.strategy).candidates[0];
  const badTfVal = validateCandidate({ candidate: { ...validCe, timeframe: 'M1' }, ctx, config: cfg.strategy });
  assert.equal(badTfVal.valid, false);
  assert.ok(badTfVal.reasons.includes('NON_M5_ENTRY_BLOCKED'));

  // SMC engine strictly rejects M1 entries
  const h1 = candles(Array.from({ length: 12 }, (_, i) => [2300 + i, 2305 + i, 2299 + i, 2303 + i]), 'H1', ny('2026-12-16T03:00') - 12 * tfMs('H1'));
  const m15 = candles(Array.from({ length: 12 }, () => [2310, 2312, 2308, 2310]), 'M15', ny('2026-12-16T00:00'));
  const m5 = candles(Array.from({ length: 12 }, () => [2310, 2312, 2308, 2310]), 'M5', ny('2026-12-16T02:00'));
  const smcM1 = analyzeSMC({ h1, m15, m5, entryTf: 'M1' });
  assert.equal(smcM1.signal, null);
  assert.equal(smcM1.reason, 'NON_M5_ENTRY_BLOCKED');
});

test('Scheduler scans every minute, refreshes H4/H1/M15/M5, guards overlaps, and sends configurable heartbeat', async () => {
  const { buildBullishCEMScenario } = require('../fixtures/scenarios');
  const { MockProvider } = require('../../src/data/providers/mock');
  const { MarketData } = require('../../src/data/market-data');
  const { CandleManager } = require('../../src/data/candle-manager');
  const { SignalManager } = require('../../src/signals/signal-manager');

  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const db = new Database(':memory:');
  let now = asOfMs + 5000;
  const mock = new MockProvider(candlesByTf);
  const cm = new CandleManager({ marketData: new MarketData(mock, { sleep: async () => {}, maxRetries: 0 }), strategy: defaults, now: () => now });
  const sm = new SignalManager({ db, config: defaults, market: { symbol: 'XAUUSD', decimals: 2, pointSize: 0.01, defaultSpread: 0.25 } });
  const sent = [];
  const bot = { sendMessage: async (text) => { sent.push(text); return { ok: true, messageId: sent.length, dryRun: true }; } };
  const sched = new Scheduler({
    candleManager: cm, signalManager: sm,
    notifier: new NotificationManager({ db, bot, now: () => now }),
    db, config: defaults, now: () => now, checkIntervalMinutes: 1,
    heartbeat: { enabled: true, intervalMinutes: 2, sendOnStart: true },
    requiredTfs: ['M5'],
  });

  // Minute 0 -> processes new M5 candle, sends signal + initial heartbeat
  const r1 = await sched.tick();
  assert.equal(r1.isNewM5, true);
  assert.equal(r1.created.length, 1);
  assert.equal(sent.length, 2);
  assert.ok(sent.some((m) => m.includes('XAUUSD BOT STATUS')));
  assert.ok(sched.lastStatus && sched.lastStatus.overallBias === 'BULLISH');
  assert.equal(sched.lastStatus.h4Trend, 'BULLISH');
  assert.equal(sched.lastStatus.h1Trend, 'BULLISH');

  // Overlapping execution guard
  sched.running = true;
  const overlap = await sched.tick();
  assert.equal(overlap.skipped, true);
  assert.equal(overlap.reason, 'ALREADY_RUNNING');
  sched.running = false;

  // Minute 1 -> refreshes H4/H1/M15/M5, does NOT re-process same M5 bar, does NOT send heartbeat yet (interval=2m)
  mock.calls.length = 0;
  now += 60_000;
  const r2 = await sched.tick();
  assert.equal(r2.isNewM5, false);
  const refreshedTfs = new Set(mock.calls.map((c) => c.tf));
  assert.ok(refreshedTfs.has('H4') && refreshedTfs.has('H1') && refreshedTfs.has('M15') && refreshedTfs.has('M5'));
  assert.equal(sent.length, 2);

  // Minute 2 -> heartbeat interval elapsed -> sends 2nd heartbeat
  now += 60_000;
  await sched.tick();
  assert.equal(sent.length, 3);
  assert.match(sent[2], /XAUUSD BOT STATUS/);
});
