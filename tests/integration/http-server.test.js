'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('../helpers');
const { defaults } = require('../../src/config');
const { Database } = require('../../src/storage/database');
const { TelegramBot } = require('../../src/telegram/telegram-bot');
const { createHttpApp } = require('../../src/http/server');

async function withServer(opts, fn) {
  const app = createHttpApp(opts);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('HTTP server exposes /health and guards /stats and /admin/test-telegram', async () => {
  const db = await Database.open(':memory:');
  try {
    const candleManager = { health: { M5: { status: 'FRESH', count: 200, lastClose: Date.now() - 5000 } }, isTradable: () => ({ ok: true, reasons: [] }) };
    const telegramBot = new TelegramBot({ dryRun: true });

    await withServer({ db, candleManager, scheduler: { lastTickAt: Date.now() }, telegramBot, config: defaults, webhookSecret: 'top-secret' }, async (base) => {
      const h = await fetch(`${base}/health`);
      assert.equal(h.status, 200);
      const hb = await h.json();
      assert.equal(hb.ok, true);
      assert.equal(hb.feeds.M5.status, 'FRESH');

      const r = await fetch(`${base}/ready`);
      assert.equal(r.status, 200);

      const unauth = await fetch(`${base}/stats`);
      assert.equal(unauth.status, 401);

      const stats = await fetch(`${base}/stats`, { headers: { 'x-admin-secret': 'top-secret' } });
      assert.equal(stats.status, 200);
      assert.equal((await stats.json()).stats.totalSignals, 0);

      const tg = await fetch(`${base}/admin/test-telegram`, { method: 'POST', headers: { 'x-admin-secret': 'top-secret' } });
      assert.equal(tg.status, 200);
      assert.equal((await tg.json()).dryRun, true);
    });

    // When WEBHOOK_SECRET is empty, protected endpoints fail closed with 503
    await withServer({ db, candleManager, scheduler: {}, telegramBot, config: defaults, webhookSecret: '' }, async (base) => {
      const res = await fetch(`${base}/stats`);
      assert.equal(res.status, 503);
    });
  } finally {
    db.close();
  }
});
