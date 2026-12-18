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
