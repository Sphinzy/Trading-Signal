'use strict';

require('dotenv').config();

const { loadConfig, validateTelegramDelivery } = require('./src/config');
const { getLogger } = require('./src/utils/logger');
const { Database } = require('./src/storage/database');
const { createMarketData, CandleManager, defaultSources } = require('./src/data');
const { NewsFilter } = require('./src/risk/news-filter');
const { TelegramBot } = require('./src/telegram/telegram-bot');
const { NotificationManager } = require('./src/telegram/notification-manager');
const { SignalManager } = require('./src/signals/signal-manager');
const { SmcRunner } = require('./src/smc/smc-runner');
const { Scheduler } = require('./src/scheduler/scheduler');
const { createHttpApp } = require('./src/http/server');

async function start() {
  const cfg = loadConfig(process.env);
  validateTelegramDelivery(cfg.env);
  const log = getLogger('main');

  for (const warn of cfg.warnings || []) {
    log.warn({ warning: warn }, 'configuration adjusted for workflow safety');
  }

  log.info(
    {
      symbol: cfg.market.symbol,
      providerSymbol: cfg.market.providerSymbol,
      provider: cfg.env.DATA_PROVIDER,
      dryRun: cfg.env.DRY_RUN,
      enableIct: cfg.env.ENABLE_ICT,
      enableSmc: cfg.env.ENABLE_SMC,
      entryTimeframe: 'M5',
      liquidityTimeframe: cfg.strategy.liquidity.sweepTimeframe,
      checkIntervalMinutes: cfg.env.CHECK_INTERVAL_MINUTES,
      heartbeatEnabled: cfg.strategy.heartbeat.enabled,
      heartbeatIntervalMinutes: cfg.strategy.heartbeat.intervalMinutes,
      dataDir: cfg.env.DATA_DIR,
      publishMode: cfg.strategy.publishMode,
      rrCheckTarget: cfg.strategy.risk.rrCheckTarget,
    },
    'starting ICT + SMC XAUUSD Telegram Signal Bot (signal-only)'
  );

  const db = await Database.open(cfg.env.DATA_DIR);
  const marketData = createMarketData(cfg);
  const candleManager = new CandleManager({
    marketData,
    strategy: cfg.strategy,
    sources: defaultSources(cfg.strategy.data?.sources || {}),
  });
  const newsFilter = new NewsFilter({
    filePath: cfg.env.NEWS_FILE,
    blackoutMinutes: cfg.strategy.filters.newsBlackoutMinutes,
    failMode: cfg.strategy.filters.newsFailMode,
  });
  const telegramBot = new TelegramBot({
    token: cfg.env.TELEGRAM_BOT_TOKEN,
    chatId: cfg.env.TELEGRAM_CHAT_ID,
    dryRun: cfg.env.DRY_RUN,
  });
  const notifier = new NotificationManager({ db, bot: telegramBot });
  const signalManager = new SignalManager({
    db,
    config: cfg.strategy,
    market: cfg.market,
    displayTz: cfg.env.DISPLAY_TIMEZONE,
    newsFilter,
  });
  const smcRunner = cfg.env.ENABLE_SMC
    ? new SmcRunner({
        db,
        config: cfg.strategy,
        market: cfg.market,
        displayTz: cfg.env.DISPLAY_TIMEZONE,
        newsFilter,
      })
    : null;
  const scheduler = new Scheduler({
    candleManager,
    signalManager,
    smcRunner,
    notifier,
    db,
    config: cfg.strategy,
    enableIct: cfg.env.ENABLE_ICT,
    enableSmc: cfg.env.ENABLE_SMC,
    checkIntervalMinutes: cfg.env.CHECK_INTERVAL_MINUTES,
    heartbeat: cfg.strategy.heartbeat,
    displayTz: cfg.env.DISPLAY_TIMEZONE,
    decimals: cfg.market.decimals,
  });

  await scheduler.bootstrap();
  await scheduler.tick({ skipRefresh: true });
  scheduler.start();

  const app = createHttpApp({
    db,
    candleManager,
    scheduler,
    telegramBot,
    config: cfg.strategy,
    webhookSecret: cfg.env.WEBHOOK_SECRET,
    displayTz: cfg.env.DISPLAY_TIMEZONE,
    concepts: { ict: cfg.env.ENABLE_ICT, smc: cfg.env.ENABLE_SMC },
  });

  const server = app.listen(cfg.env.PORT, '0.0.0.0', () => {
    log.info({ port: cfg.env.PORT, ict: cfg.env.ENABLE_ICT, smc: cfg.env.ENABLE_SMC }, 'HTTP health server listening');
  });

  const shutdown = (sig) => {
    log.info({ sig }, 'shutting down');
    scheduler.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Fatal startup error:', err.message);
    process.exit(1);
  });
}

module.exports = { start };
