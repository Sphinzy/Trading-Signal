'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { isMarketClosed } = require('../data/data-validator');
const { formatWebhookSmcMessage, escapeHtml } = require('../telegram/message-template');
const { getLogger } = require('../utils/logger');

const log = getLogger('http');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.length || !b.length) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Operational HTTP server (Express 5):
 *   GET  /                     status banner (compatible with legacy SMC uptime checks)
 *   GET  /health               liveness + enabled concepts + feed freshness ages
 *   GET  /ready                200 if DB OK and required feeds fresh (or market closed)
 *   GET  /stats                protected by x-admin-secret (WEBHOOK_SECRET)
 *   GET  /signals              protected by x-admin-secret (optional ?concept=ICT|SMC)
 *   POST /admin/test-telegram  protected by x-admin-secret
 *   POST /tv-webhook/:secret   TradingView SMC webhook (tagged [SMC • WEBHOOK])
 *   POST /test-telegram/:secret protected Telegram test (compatible with legacy SMC route)
 */
function createHttpApp({
  db,
  candleManager,
  scheduler,
  telegramBot,
  config,
  webhookSecret = '',
  displayTz = 'Asia/Bangkok',
  concepts = { ict: true, smc: false },
}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '20kb' }));

  const checkSecret = (provided, res) => {
    if (!webhookSecret) {
      res.status(503).json({ ok: false, success: false, error: 'Admin secret is not configured' });
      return false;
    }
    if (!safeEqual(provided || '', webhookSecret)) {
      res.status(401).json({ ok: false, success: false, error: 'Unauthorized' });
      return false;
    }
    return true;
  };

  const requireAdmin = (req, res, next) => (checkSecret(req.get('x-admin-secret'), res) ? next() : undefined);

  const testMessageText = () =>
    [
      '✅ <b>[ICT + SMC] Telegram Signal Bot Connected</b>',
      `📊 Symbol: ${escapeHtml(config.symbol)}`,
      `🏷️ ICT Engine: <b>${concepts.ict ? 'ON' : 'OFF'}</b>`,
      `🏷️ SMC Engine: <b>${concepts.smc ? 'ON' : 'OFF'}</b>`,
      'Mode: signal-only (every alert is tagged [ICT] or [SMC])',
    ].join('\n');

  app.get('/', (req, res) => {
    res.status(200).json({
      success: true,
      ok: true,
      message: 'ICT + SMC Telegram Signal Server is running.',
      automaticAnalysis: true,
      concepts,
    });
  });

  app.get('/health', (req, res) => {
    const now = Date.now();
    const feeds = {};
    for (const [tf, h] of Object.entries(candleManager.health || {})) {
      feeds[tf] = {
        status: h.status,
        count: h.count ?? 0,
        lastCloseAgeSec: h.lastClose ? Math.round((now - h.lastClose) / 1000) : null,
        recentGap: Boolean(h.recentGap),
      };
    }
    res.status(200).json({
      ok: true,
      service: 'ict-telegram-signal-bot',
      symbol: config.symbol,
      storage: 'json',
      entryTimeframe: 'M5',
      liquidityTimeframe: config.liquidity?.sweepTimeframe || 'M15',
      concepts,
      uptimeSec: Math.round(process.uptime()),
      marketClosed: isMarketClosed(now),
      checkIntervalMinutes: scheduler?.checkIntervalMinutes ?? 1,
      heartbeat: scheduler?.heartbeat || config.heartbeat || null,
      lastTickAt: scheduler?.lastTickAt ? new Date(scheduler.lastTickAt).toISOString() : null,
      nextRunAt: scheduler?.nextRunAt ? new Date(scheduler.nextRunAt).toISOString() : null,
      lastStatus: scheduler?.lastStatus || null,
      feeds,
    });
  });

  app.get('/status', (req, res) => {
    const s = scheduler?.lastStatus;
    res.status(200).json({
      ok: true,
      symbol: config.symbol,
      bot: s?.botState || 'ONLINE',
      overallBias: s?.overallBias || 'NEUTRAL',
      h4Trend: s?.h4Trend || 'UNDEFINED',
      h1Trend: s?.h1Trend || 'UNDEFINED',
      m15Liquidity: s?.m15Liquidity || 'Waiting for sweep',
      m5Entry: s?.m5Entry || 'Waiting for FVG retest',
      price: s?.price ?? null,
      entryTimeframe: 'M5',
      liquidityTimeframe: 'M15',
      lastScanAt: s?.lastScanAt ? new Date(s.lastScanAt).toISOString() : null,
      nextScanAt: s?.nextScanAt ? new Date(s.nextScanAt).toISOString() : null,
    });
  });

  app.get('/ready', (req, res) => {
    let dbOk = false;
    try {
      dbOk = db.ping();
    } catch {
      dbOk = false;
    }
    const closed = isMarketClosed(Date.now());
    const ictCheck = concepts.ict
      ? candleManager.isTradable(['D1', 'H4', 'H1', 'M15', 'M5'])
      : null;
    const smcCheck = concepts.smc
      ? candleManager.isTradable(['H4', 'H1', 'M15', 'M5'])
      : null;
    const enabledChecks = [ictCheck, smcCheck].filter(Boolean);
    const dataReady = enabledChecks.length === 0 || enabledChecks.some((c) => c.ok);
    const ready = dbOk && (closed || dataReady);
    res.status(ready ? 200 : 503).json({
      ready,
      dbOk,
      storageOk: dbOk,
      marketClosed: closed,
      data: ictCheck,
      smcData: smcCheck,
    });
  });

  app.get('/stats', requireAdmin, (req, res) => {
    res.status(200).json({ ok: true, stats: db.getSummaryStats() });
  });

  app.get('/signals', requireAdmin, (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 25));
    const concept = req.query.concept ? String(req.query.concept).toUpperCase() : null;
    const signals = db.listSignals(limit, { concept }).map((s) => ({
      ...s,
      concept: s.concept || (s.strategy === 'SMC_CONTINUATION' ? 'SMC' : 'ICT'),
      events: db.getSignalEvents(s.id),
    }));
    res.status(200).json({ ok: true, signals });
  });

  app.post('/admin/test-telegram', requireAdmin, async (req, res) => {
    try {
      const r = await telegramBot.sendMessage(testMessageText());
      res.status(200).json({ ok: true, dryRun: r.dryRun, messageId: r.messageId });
    } catch {
      res.status(502).json({ ok: false, error: 'Telegram send failed' });
    }
  });

  app.post('/test-telegram/:secret', async (req, res) => {
    if (!checkSecret(req.params.secret, res)) return;
    try {
      const r = await telegramBot.sendMessage(testMessageText());
      res.status(200).json({ success: true, ok: true, dryRun: r.dryRun, messageId: r.messageId, message: 'Test notification sent.' });
    } catch {
      res.status(502).json({ success: false, ok: false, message: 'Telegram notification failed.' });
    }
  });

  app.post('/tv-webhook/:secret', (req, res) => {
    if (!checkSecret(req.params.secret, res)) return;
    const data = req.body;
    if (
      !data ||
      !['BUY', 'SELL'].includes(data.signal) ||
      typeof data.symbol !== 'string' ||
      typeof data.timeframe !== 'string' ||
      data.symbol.length > 50 ||
      data.timeframe.length > 20 ||
      !['entry', 'sl', 'tp1', 'tp2', 'tp3'].every(
        (key) => typeof data[key] === 'string' && data[key].length > 0 && data[key].length <= 40
      )
    ) {
      return res.status(400).json({ success: false, message: 'Invalid trading signal payload' });
    }

    const message = formatWebhookSmcMessage(data, { displayTz });
    res.status(200).json({ success: true, message: 'Signal received' });

    telegramBot
      .sendMessage(message)
      .then(() => log.info({ concept: 'SMC_WEBHOOK', signal: data.signal, symbol: data.symbol }, 'webhook alert sent'))
      .catch((err) => log.error({ err: err.message }, 'webhook telegram send failed'));
  });

  app.use((req, res) => {
    res.status(404).json({ ok: false, error: 'Not found' });
  });

  return app;
}

module.exports = { createHttpApp };
