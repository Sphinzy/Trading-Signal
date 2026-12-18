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
