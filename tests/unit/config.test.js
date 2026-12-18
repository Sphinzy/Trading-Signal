'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('../helpers');
const { loadConfig } = require('../../src/config');

test('loadConfig applies defaults with an empty environment', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.env.PORT, 3000);
  assert.equal(cfg.env.DRY_RUN, true);
  assert.equal(cfg.strategy.risk.riskPercent, 0.5);
  assert.equal(cfg.strategy.risk.minRR, 2.0);
  assert.equal(cfg.market.providerSymbol, 'XAUUSD');
});

test('loadConfig maps provider symbol suffix and accepts Biquote_api_key alias', () => {
  const cfg = loadConfig({ PROVIDER_SYMBOL: 'XAUUSDm', Biquote_api_key: 'my-key' });
  assert.equal(cfg.market.symbol, 'XAUUSD');
  assert.equal(cfg.market.providerSymbol, 'XAUUSDm');
  assert.equal(cfg.env.DATA_PROVIDER, 'biquote');
  assert.equal(cfg.env.BIQUOTE_API_KEY, 'my-key');
});

test('risk above 1% is rejected', () => {
  assert.throws(() => loadConfig({ RISK_PERCENT: '1.5' }), /RISK_PERCENT/);
});

test('minRR below 2 is rejected', () => {
  assert.throws(() => loadConfig({}, { risk: { minRR: 1.5 } }), /minRR/);
});

test('partials must sum to 1', () => {
  assert.throws(() => loadConfig({}, { risk: { partials: [0.5, 0.5, 0.5] } }), /partials/);
});

test('DRY_RUN parses string booleans', () => {
  assert.equal(loadConfig({ DRY_RUN: 'false' }).env.DRY_RUN, false);
  assert.equal(loadConfig({ DRY_RUN: 'true' }).env.DRY_RUN, true);
});

test('overrides deep-merge without dropping sibling keys', () => {
  const cfg = loadConfig({}, { swings: { M5: { left: 3, right: 3 } } });
  assert.deepEqual(cfg.strategy.swings.M5, { left: 3, right: 3 });
  assert.deepEqual(cfg.strategy.swings.H4, { left: 3, right: 3 });
});
