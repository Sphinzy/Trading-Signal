'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny } = require('../helpers');
const { buildBullishCEMScenario, buildBearishCEMScenario, buildBullishSilverBulletScenario } = require('../fixtures/scenarios');
const { defaults } = require('../../src/config');
const { analyzeContext } = require('../../src/ict/ict-engine');
const completeEntry = require('../../src/strategies/complete-entry');
const silverBullet = require('../../src/strategies/silver-bullet');
const { StrategyManager } = require('../../src/strategies/strategy-manager');

test('Complete Entry Model produces a BUY candidate with full confirmation sequence', () => {
  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
  assert.equal(ctx.dailyBias.bias, 'BULLISH');
  assert.equal(ctx.dailyBias.strength, 'STRONG');
  assert.ok(ctx.dol && ctx.dol.pool.price > ctx.currentPrice);
  assert.equal(ctx.dealingRangeH4.valid, true);
  assert.equal(ctx.tradableWindow.name, 'LONDON_KZ');

  const res = completeEntry.evaluate(ctx, defaults);
  assert.equal(res.candidates.length, 1, `Expected candidate, got ${res.noTradeReason}`);
  const c = res.candidates[0];
  assert.equal(c.direction, 'BUY');
  assert.equal(c.strategy, 'COMPLETE_ENTRY');
  assert.equal(c.sweep.side, 'SSL');
  assert.equal(c.sweep.extreme, 2338.8);
  assert.equal(c.mss.type, 'MSS');
  assert.equal(c.displacement.valid, true);
  assert.ok(['BPR', 'OB_FVG', 'FVG', 'OB'].includes(c.entryZone.type));
  assert.equal(c.h4Location.inDiscount, true);
  assert.ok(res.trace.some((t) => t.state === 'ARMED'));
});

test('Complete Entry Model produces a symmetric SELL candidate on mirrored fixture', () => {
  const { asOfMs, candlesByTf } = buildBearishCEMScenario();
  const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
  assert.equal(ctx.dailyBias.bias, 'BEARISH');
  const res = completeEntry.evaluate(ctx, defaults);
  assert.equal(res.candidates.length, 1, `Expected SELL candidate, got ${res.noTradeReason}`);
  const c = res.candidates[0];
  assert.equal(c.direction, 'SELL');
  assert.equal(c.sweep.side, 'BSL');
  assert.equal(c.h4Location.inPremium, true);
});

test('Complete Entry Model rejects outside Kill Zone and without sweep', () => {
  const { candlesByTf } = buildBullishCEMScenario();
  // 01:30 NY is Asian (not tradable)
  const ctxAsian = analyzeContext(candlesByTf, { asOfMs: ny('2026-12-16T01:30'), config: defaults });
  const r1 = completeEntry.evaluate(ctxAsian, defaults);
  assert.equal(r1.candidates.length, 0);
  assert.equal(r1.noTradeReason, 'OUTSIDE_KILL_ZONE');

  // 02:55 NY is inside London KZ but before the 03:00 sweep
  const ctxPre = analyzeContext(candlesByTf, { asOfMs: ny('2026-12-16T02:55'), config: defaults });
  const r2 = completeEntry.evaluate(ctxPre, defaults);
  assert.equal(r2.candidates.length, 0);
  assert.equal(r2.noTradeReason, 'NO_QUALIFYING_SWEEP');
});

test('Silver Bullet produces a BUY candidate only inside 10:00-11:00 NY', () => {
  const { asOfMs, candlesByTf } = buildBullishSilverBulletScenario();
  const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
  const res = silverBullet.evaluate(ctx, defaults);
  assert.equal(res.candidates.length, 1, `Expected SB candidate, got ${res.noTradeReason}`);
  assert.equal(res.candidates[0].strategy, 'SILVER_BULLET');
  assert.equal(res.candidates[0].window.name, 'SILVER_BULLET');

  // CEM must not fire during SB window
  const cem = completeEntry.evaluate(ctx, defaults);
  assert.equal(cem.candidates.length, 0);

  // StrategyManager runs independently and reports both
  const mgr = new StrategyManager();
  const all = mgr.evaluate(ctx, defaults);
  assert.equal(all.candidates.length, 1);
  assert.equal(mgr.listModels().length, 6);
});
