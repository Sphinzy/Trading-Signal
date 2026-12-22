'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');
const defaults = require('./defaults');

const boolFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())));

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SERVER_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  ENABLE_ICT: boolFromEnv.default(true),
  ENABLE_SMC: boolFromEnv.default(true),
  ENTRY_TIMEFRAME: z.enum(['M1', 'M5']).default('M5'),
  CHECK_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(5).default(1),
  HEARTBEAT_ENABLED: boolFromEnv.default(false),
  HEARTBEAT_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  HEARTBEAT_SEND_ON_START: boolFromEnv.default(false),
  NODE_ENV: z.string().default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
  WEBHOOK_SECRET: z.string().default(''),
  DATA_PROVIDER: z.enum(['biquote', 'tickfeed', 'csv', 'mock']).default('biquote'),
  BIQUOTE_API_KEY: z.string().default(''),
  Biquote_api_key: z.string().default(''),
  BIQUOTE_BASE_URL: z.string().url().default('https://biquote.io'),
  BIQUOTE_TIMEOUT_MS: z.coerce.number().int().min(3000).max(60_000).default(15_000),
  MARKET_DATA_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  TICKFEED_API_KEY: z.string().default(''),
  TICKFEED_BASE_URL: z.string().url().default('https://api.tickfeed.pro/v1'),
  SYMBOL: z.string().min(1).default('XAUUSD'),
  PROVIDER_SYMBOL: z.string().min(1).default('XAUUSD'),
  PRICE_DECIMALS: z.coerce.number().int().min(0).max(5).default(2),
  POINT_SIZE: z.coerce.number().positive().default(0.01),
  DEFAULT_SPREAD: z.coerce.number().min(0).default(0.3),
  CSV_DATA_DIR: z.string().default('./backtesting/data'),
  DISPLAY_TIMEZONE: z.string().default('Asia/Bangkok'),
  DATA_DIR: z.string().default(''),
  DB_PATH: z.string().default('./data'),
  DRY_RUN: boolFromEnv.default(true),
  RISK_PERCENT: z.coerce.number().positive().max(1, 'RISK_PERCENT may not exceed 1.0').default(0.5),
  NEWS_FILE: z.string().default('./config/news-blackouts.json'),
  NEWS_FAIL_MODE: z.enum(['closed', 'open']).default('closed'),
  CONFIG_FILE: z.string().default(''),
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Deep merge (arrays are replaced, not concatenated). */
function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

function validateTelegramDelivery(env) {
  if (env.DRY_RUN) return;
  const missing = [
    !String(env.TELEGRAM_BOT_TOKEN || '').trim() && 'TELEGRAM_BOT_TOKEN',
    !String(env.TELEGRAM_CHAT_ID || '').trim() && 'TELEGRAM_CHAT_ID',
  ].filter(Boolean);
  if (missing.length) throw new Error(`DRY_RUN=false requires ${missing.join(' and ')}.`);
}

/**
 * Validates environment variables and builds the full runtime configuration.
 * Never logs secrets.
 * @param {object} rawEnv usually process.env
 * @param {object} [overrides] strategy overrides (used by tests/backtests)
 */
function loadConfig(rawEnv = process.env, overrides = {}) {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const env = parsed.data;
  if (env.SERVER_PORT) env.PORT = env.SERVER_PORT;
  if (!env.DATA_DIR) {
    env.DATA_DIR = /\.(sqlite|sqlite3|db)$/i.test(env.DB_PATH) ? path.dirname(env.DB_PATH) : env.DB_PATH || './data';
  }
  if (!env.BIQUOTE_API_KEY && env.Biquote_api_key) {
    env.BIQUOTE_API_KEY = env.Biquote_api_key;
  }

  const warnings = [];
  const requestedEntryTf = env.ENTRY_TIMEFRAME;
  if (requestedEntryTf !== 'M5') {
    warnings.push(`ENTRY_TIMEFRAME=${requestedEntryTf} overridden to M5 (M1 entry confirmation is disabled).`);
    env.ENTRY_TIMEFRAME = 'M5';
  }

  let strategy = clone(defaults);
  if (env.CONFIG_FILE) {
    const file = path.resolve(env.CONFIG_FILE);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    strategy = deepMerge(strategy, json);
  }
  strategy = deepMerge(strategy, overrides);

  strategy.symbol = env.SYMBOL;
  // Enforce M5-only entry confirmation and M15 liquidity sweeps.
  strategy.entryTimeframe = 'M5';
  if (strategy.completeEntry.mssTimeframe !== 'M5') {
    warnings.push(`completeEntry.mssTimeframe=${strategy.completeEntry.mssTimeframe} overridden to M5.`);
    strategy.completeEntry.mssTimeframe = 'M5';
  }
  if (strategy.silverBullet.timeframe !== 'M5') {
    warnings.push(`silverBullet.timeframe=${strategy.silverBullet.timeframe} overridden to M5.`);
    strategy.silverBullet.timeframe = 'M5';
  }
  strategy.risk.riskPercent = env.RISK_PERCENT;
  strategy.filters.newsFailMode = env.NEWS_FAIL_MODE;
  strategy.heartbeat = {
    enabled: env.HEARTBEAT_ENABLED,
    intervalMinutes: env.HEARTBEAT_INTERVAL_MINUTES,
    sendOnStart: env.HEARTBEAT_SEND_ON_START,
  };

  validateStrategy(strategy);

  return {
    env,
    strategy,
    warnings,
    market: {
      symbol: env.SYMBOL,
      providerSymbol: env.PROVIDER_SYMBOL,
      decimals: env.PRICE_DECIMALS,
      pointSize: env.POINT_SIZE,
      defaultSpread: env.DEFAULT_SPREAD,
    },
  };
}

function validateStrategy(s) {
  const errors = [];
  if (s.risk.riskPercent > s.risk.maxRiskPercent) errors.push('risk.riskPercent exceeds risk.maxRiskPercent');
  if (s.risk.maxRiskPercent > 1) errors.push('risk.maxRiskPercent may not exceed 1%');
  if (s.risk.minRR < 2) errors.push('risk.minRR may not be below 2.0 (methodology minimum)');
  if (!['TP1', 'FINAL'].includes(s.risk.rrCheckTarget)) errors.push('risk.rrCheckTarget must be TP1 or FINAL');
  if (!['PENDING', 'TOUCH'].includes(s.publishMode)) errors.push('publishMode must be PENDING or TOUCH');
  const p = s.risk.partials.reduce((a, b) => a + b, 0);
  if (Math.abs(p - 1) > 1e-9) errors.push('risk.partials must sum to 1');
  for (const [name, sess] of Object.entries(s.sessions.list)) {
    if (!/^\d{2}:\d{2}$/.test(sess.start) || !/^\d{2}:\d{2}$/.test(sess.end)) {
      errors.push(`sessions.list.${name} start/end must be HH:MM`);
    }
  }
  if (s.entryTimeframe !== 'M5') errors.push('entryTimeframe must be M5 (M1 entries are disabled)');
  if (!(s.ote.low < s.ote.ideal && s.ote.ideal < s.ote.high)) errors.push('ote levels must be ordered low < ideal < high');
  if (errors.length) throw new Error(`Invalid strategy configuration: ${errors.join('; ')}`);
}

module.exports = { loadConfig, deepMerge, validateStrategy, validateTelegramDelivery, defaults };
