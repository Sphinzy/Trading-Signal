'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny } = require('../helpers');
const { MockProvider } = require('../../src/data/providers/mock');
const { TickFeedProvider } = require('../../src/data/providers/tickfeed');
const { BiquoteProvider } = require('../../src/data/providers/biquote');
const { ProviderError } = require('../../src/data/providers/provider-error');
const { MarketData } = require('../../src/data/market-data');
const { CandleManager } = require('../../src/data/candle-manager');
const { parseCsv } = require('../../src/data/providers/csv');
const { loadConfig } = require('../../src/config');

test('MarketData retries on retryable error and honours Retry-After', async () => {
  const t0 = ny('2026-12-16T09:00');
  const mock = new MockProvider({
    M5: [{ time: t0, open: 10, high: 11, low: 9, close: 10.5, complete: true }],
  });
  mock.failNext(new ProviderError('rate limit', { status: 429, retryAfterMs: 2500, retryable: true }), 1);
  const sleeps = [];
  const md = new MarketData(mock, { sleep: async (ms) => sleeps.push(ms), maxRetries: 2 });
  const out = await md.getCandles('M5', { limit: 10 });
  assert.equal(out.length, 1);
  assert.deepEqual(sleeps, [2500]);
  assert.equal(md.consecutiveFailures, 0);
});

test('MarketData does not retry non-retryable 401 and opens circuit after threshold', async () => {
  const mock = new MockProvider();
  let now = 1000;
  const md = new MarketData(mock, {
    sleep: async () => {},
    maxRetries: 3,
    breakerThreshold: 2,
    breakerCooldownMs: 5000,
    now: () => now,
  });
  mock.failNext(new ProviderError('unauthorized', { status: 401, retryable: false }), 2);
  await assert.rejects(() => md.getCandles('M5'), /unauthorized/);
  assert.equal(mock.calls.length, 1);
  await assert.rejects(() => md.getCandles('M5'), /unauthorized/);
  assert.equal(md.circuitOpen, true);
  await assert.rejects(() => md.getCandles('M5'), /circuit open/);
  now += 6000;
  assert.equal(md.circuitOpen, false);
});

test('TickFeedProvider passes X-API-Key, encodes symbol, and parses 429 retry-after', async () => {
  let seen;
  const tf = new TickFeedProvider({
    apiKey: 'secret-key',
    symbol: 'XAUUSDm',
    fetchImpl: async (url, opts) => {
      seen = { url, opts };
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ candles: [{ time: '2026-12-16T09:00:00Z', open: 1, high: 2, low: 1, close: 1.5 }] }),
      };
    },
  });
  const res = await tf.getCandles('M5', { limit: 50 });
  assert.equal(res.length, 1);
  assert.match(seen.url, /\/candles\/XAUUSDm\?timeframe=M5&limit=50$/);
  assert.equal(seen.opts.headers['X-API-Key'], 'secret-key');

  const tf429 = new TickFeedProvider({
    apiKey: 'k',
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '7' }),
      json: async () => ({ error: 'slow down' }),
    }),
  });
  await assert.rejects(
    () => tf429.getCandles('M5'),
    (e) => e instanceof ProviderError && e.status === 429 && e.retryAfterMs === 7000 && e.retryable === true
  );
});

test('CandleManager aggregates H4 from H1 and blocks trading on stale/missing data', async () => {
  const { strategy } = loadConfig({});
  const start = ny('2026-12-14T17:00');
  const h1 = [];
  for (let i = 0; i < 24; i++) {
    h1.push({ time: start + i * 3600_000, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, complete: true });
  }
  const now = start + 24 * 3600_000 + 30_000;
  const mock = new MockProvider({ H1: h1 });
  const md = new MarketData(mock, { sleep: async () => {}, maxRetries: 0 });
  const cm = new CandleManager({
    marketData: md,
    strategy,
    sources: { H1: { provider: 'H1' }, H4: { aggregate: 'H1' }, M5: { provider: 'M5' } },
    now: () => now,
  });
  await cm.refresh(['H4', 'M5']);
  assert.equal(cm.series('H4').length, 6);
  const check = cm.isTradable(['H4', 'M5']);
  assert.equal(check.ok, false);
  assert.ok(check.reasons.some((r) => r.startsWith('M5:ERROR')));
});

test('BiquoteProvider maps newest-first bars, isOpen, tickVolume, optional X-Api-Key, and live spread', async () => {
  const calls = [];
  const bq = new BiquoteProvider({
    apiKey: 'bq-optional-key',
    symbol: 'XAUUSD',
    fetchImpl: async (url, opts) => {
      calls.push({ url, headers: opts.headers });
      if (url.endsWith('/api/XAUUSD')) {
        return { ok: true, status: 200, json: async () => ({ bid: 3640.5, ask: 3640.7 }) };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          symbol: 'XAUUSD',
          interval: '5m',
          bars: [
            { openTime: '2026-12-18T13:50:00Z', open: 3640, high: 3642, low: 3639, close: 3641, volume: 0, tickVolume: 50, isOpen: true },
            { openTime: '2026-12-18T13:45:00Z', open: 3638, high: 3641, low: 3637, close: 3640, volume: 0, tickVolume: 901, isOpen: false },
          ],
        }),
      };
    },
  });

  const bars = await bq.getCandles('M5', { limit: 10 });
  assert.equal(bars.length, 2);
  // Reversed to ascending order
  assert.equal(bars[0].time, '2026-12-18T13:45:00Z');
  assert.equal(bars[0].complete, true);
  assert.equal(bars[0].tick_volume, 901);
  assert.equal(bars[0].spread, 0.2);
  assert.equal(bars[1].time, '2026-12-18T13:50:00Z');
  assert.equal(bars[1].complete, false);
  assert.equal(calls[0].headers['X-Api-Key'], 'bq-optional-key');

  // Works without an API key (omits header)
  let seenHeaders;
  const bqAnon = new BiquoteProvider({
    fetchSpread: false,
    fetchImpl: async (url, opts) => {
      seenHeaders = opts.headers;
      return { ok: true, status: 200, json: async () => ({ bars: [] }) };
    },
  });
  await bqAnon.getCandles('H4', { limit: 5 });
  assert.equal('X-Api-Key' in seenHeaders, false);
});

test('parseCsv reads ISO header and MT5 tab-separated formats', () => {
  const iso = 'time,open,high,low,close,volume,spread\n2026-12-16T13:00:00Z,2600,2605,2599,2602,120,0.25\n';
  const r1 = parseCsv(iso);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].spread, 0.25);

  const mt5 = '<DATE>\t<TIME>\t<OPEN>\t<HIGH>\t<LOW>\t<CLOSE>\t<TICKVOL>\t<VOL>\t<SPREAD>\n2026.12.16\t15:00:00\t2600\t2605\t2599\t2602\t99\t0\t30\n';
  const r2 = parseCsv(mt5, { timezone: 'Europe/Athens', pointSize: 0.01 });
  assert.equal(r2.length, 1);
  assert.equal(r2[0].time, Date.parse('2026-12-16T13:00:00Z')); // Athens winter = UTC+2
  assert.equal(r2[0].spread, 0.3);
});

test('BiquoteProvider classifies timeouts, body timeouts, external aborts, and network errors with explicit reason', async () => {
  // 1) Request timeout via AbortController (does not collapse to bare "The operation was aborted.")
  const bqTimeout = new BiquoteProvider({
    timeoutMs: 1000,
    fetchSpread: false,
    fetchImpl: async (url, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        const e = new Error('The operation was aborted.');
        e.name = 'AbortError';
        reject(e);
      });
    }),
  });
  await assert.rejects(
    () => bqTimeout.getCandles('M5', { limit: 10 }),
    (e) => e instanceof ProviderError && e.code === 'TIMEOUT' && e.errorName === 'TimeoutError' && e.timeoutMs === 1000 && /timed out after 1000ms/i.test(e.message)
  );

  // 2) Body stream timeout
  const bqBodyTimeout = new BiquoteProvider({
    timeoutMs: 1000,
    fetchSpread: false,
    fetchImpl: async (url, { signal }) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          reject(e);
        });
      }),
    }),
  });
  await assert.rejects(
    () => bqBodyTimeout.getCandles('H1', { limit: 10 }),
    (e) => e instanceof ProviderError && e.code === 'TIMEOUT' && /body timed out/i.test(e.reason)
  );

  // 3) External AbortError (not caused by our timeout)
  const bqAbort = new BiquoteProvider({
    timeoutMs: 5000,
    fetchSpread: false,
    fetchImpl: async () => {
      const e = new Error('Cancelled by peer');
      e.name = 'AbortError';
      throw e;
    },
  });
  await assert.rejects(
    () => bqAbort.getCandles('M15', { limit: 10 }),
    (e) => e instanceof ProviderError && e.code === 'ABORTED' && e.errorName === 'AbortError' && /Cancelled by peer/.test(e.reason)
  );

  // 4) Network error preserves cause.code
  const bqNet = new BiquoteProvider({
    timeoutMs: 5000,
    fetchSpread: false,
    fetchImpl: async () => {
      const e = new TypeError('fetch failed');
      e.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      throw e;
    },
  });
  await assert.rejects(
    () => bqNet.getCandles('H4', { limit: 10 }),
    (e) => e instanceof ProviderError && e.code === 'NETWORK_ERROR' && e.errorCode === 'ECONNRESET' && /ECONNRESET/.test(e.message)
  );
});

test('BiquoteProvider and MarketData prevent overlapping requests for the same symbol and timeframe', async () => {
  let active = 0;
  let maxActive = 0;
  let totalCalls = 0;
  const bq = new BiquoteProvider({
    symbol: 'XAUUSD',
    fetchSpread: false,
    fetchImpl: async (url) => {
      totalCalls++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 40));
      active--;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({
          bars: [{ openTime: '2026-12-18T13:45:00Z', open: 3638, high: 3641, low: 3637, close: 3640, tickVolume: 10, isOpen: false }],
        }),
      };
    },
  });

  // Same/smaller limit reuses in-flight request (1 HTTP call total)
  const [a, b] = await Promise.all([
    bq.getCandles('M5', { limit: 50 }),
    bq.getCandles('M5', { limit: 20 }),
  ]);
  assert.equal(totalCalls, 1);
  assert.equal(maxActive, 1);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);

  // Larger limit serializes after smaller in-flight request (no overlap on the wire)
  totalCalls = 0;
  maxActive = 0;
  await Promise.all([
    bq.getCandles('M5', { limit: 10 }),
    bq.getCandles('M5', { limit: 100 }),
  ]);
  assert.equal(totalCalls, 2);
  assert.equal(maxActive, 1);

  // MarketData also deduplicates and limits retries (default maxRetries=2 -> 3 attempts) with exponential backoff
  const sleeps = [];
  let mdActive = 0;
  let mdMaxActive = 0;
  let mdCalls = 0;
  const failingProvider = {
    symbol: 'XAUUSD',
    getCandles: async () => {
      mdCalls++;
      mdActive++;
      mdMaxActive = Math.max(mdMaxActive, mdActive);
      await new Promise((r) => setTimeout(r, 15));
      mdActive--;
      throw new ProviderError('Biquote M5 timeout', { code: 'TIMEOUT', retryable: true });
    },
  };
  const md = new MarketData(failingProvider, { sleep: async (ms) => sleeps.push(ms), baseDelayMs: 100 });
  const results = await Promise.allSettled([
    md.getCandles('M5', { limit: 50 }),
    md.getCandles('M5', { limit: 50 }),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'rejected');
  assert.equal(mdCalls, 3);
  assert.equal(mdMaxActive, 1);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[0] >= 50 && sleeps[0] <= 100);
  assert.ok(sleeps[1] >= 100 && sleeps[1] <= 200);
  assert.equal(md.consecutiveFailures, 1); // single logical failure, not double-counted
});

test('Failed Biquote refresh blocks signals through isTradable without crashing Scheduler and never requests M1', async () => {
  const { Database } = require('../../src/storage/database');
  const { Scheduler } = require('../../src/scheduler/scheduler');
  const { NotificationManager } = require('../../src/telegram/notification-manager');
  const { TelegramBot } = require('../../src/telegram/telegram-bot');
  const { defaults } = require('../../src/config');
  const { buildBullishCEMScenario } = require('../fixtures/scenarios');
  const { SignalManager } = require('../../src/signals/signal-manager');

  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const db = new Database(':memory:');
  const now = asOfMs + 5000;
  const requestedTfs = [];
  const flakyProvider = {
    symbol: 'XAUUSD',
    getCandles: async (tf) => {
      requestedTfs.push(tf);
      if (tf === 'M5') {
        throw new ProviderError('Biquote M5 timeout: Request timed out after 15000ms', {
          code: 'TIMEOUT',
          errorName: 'TimeoutError',
          reason: 'Request timed out after 15000ms',
          retryable: true,
        });
      }
      return candlesByTf[tf] || [];
    },
  };
  const cm = new CandleManager({
    marketData: new MarketData(flakyProvider, { sleep: async () => {}, maxRetries: 1 }),
    strategy: defaults,
    now: () => now,
  });
  // Seed older M5 bars so we confirm stale/failed M5 still blocks signal emission
  cm.seed('M5', candlesByTf.M5);
  const sm = new SignalManager({ db, config: defaults, market: { symbol: 'XAUUSD', decimals: 2, pointSize: 0.01, defaultSpread: 0.25 } });
  const sched = new Scheduler({
    candleManager: cm,
    signalManager: sm,
    notifier: new NotificationManager({ db, bot: new TelegramBot({ dryRun: true }) }),
    db,
    config: defaults,
    now: () => now,
    checkIntervalMinutes: 1,
    requiredTfs: ['D1', 'H4', 'H1', 'M15', 'M5'],
  });

  const r = await sched.tick();
  assert.equal(r.error, undefined, 'Scheduler must not crash on failed refresh');
  assert.equal(r.created.length, 0, 'Stale M5 after failed refresh must not generate signals');
  assert.equal(cm.health.M5.status, 'ERROR');
  assert.equal(cm.health.M5.lastErrorCode, 'TIMEOUT');
  assert.equal(cm.isTradable(['M5']).ok, false);
  assert.equal(requestedTfs.includes('M1'), false, 'Scheduler must never request M1');
  db.close();
});

test('config exposes BIQUOTE_TIMEOUT_MS and MARKET_DATA_MAX_RETRIES with safe bounds', () => {
  const def = loadConfig({});
  assert.equal(def.env.BIQUOTE_TIMEOUT_MS, 15000);
  assert.equal(def.env.MARKET_DATA_MAX_RETRIES, 2);
  const custom = loadConfig({ BIQUOTE_TIMEOUT_MS: '20000', MARKET_DATA_MAX_RETRIES: '3' });
  assert.equal(custom.env.BIQUOTE_TIMEOUT_MS, 20000);
  assert.equal(custom.env.MARKET_DATA_MAX_RETRIES, 3);
  assert.throws(() => loadConfig({ BIQUOTE_TIMEOUT_MS: '500' }));
  assert.throws(() => loadConfig({ MARKET_DATA_MAX_RETRIES: '10' }));
});
