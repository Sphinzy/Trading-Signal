'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('../helpers');
const { computeMetrics } = require('../../backtesting/metrics');

test('computeMetrics calculates win rate, expectancy, profit factor, drawdown, TP rates, and sample flag', () => {
  const mk = (id, r, { status = 'COMPLETED', tp1 = true, tp2 = false, tp3 = false, session = 'LONDON_KZ', strategy = 'COMPLETE_ENTRY', closedAt = 1 } = {}) => ({
    id, status, triggeredAt: 0, closedAt, realizedR: r, rr1: 2, rr2: 4, rr3: 6,
    tp1Hit: tp1, tp2Hit: tp2, tp3Hit: tp3, session, strategy,
  });

  const signals = [
    mk('1', 2.0, { closedAt: 10, tp1: true, tp2: true }),
    mk('2', -1.0, { closedAt: 20, status: 'STOPPED', tp1: false }),
    mk('3', -1.0, { closedAt: 30, status: 'STOPPED', tp1: false, session: 'NY_AM_KZ' }),
    mk('4', 3.4, { closedAt: 40, tp1: true, tp2: true, tp3: true, strategy: 'SILVER_BULLET' }),
    { id: '5', status: 'EXPIRED', triggeredAt: null, realizedR: 0, rr1: 2, session: 'LONDON_KZ', strategy: 'COMPLETE_ENTRY' },
  ];

  const m = computeMetrics(signals, { noTradeReasons: { NO_BIAS: 12, OUTSIDE_SESSION: 50 } });
  assert.equal(m.totalSignals, 5);
  assert.equal(m.triggeredClosed, 4);
  assert.equal(m.pendingExpired, 1);
  assert.equal(m.wins, 2);
  assert.equal(m.losses, 2);
  assert.equal(m.winRate, 50);
  assert.equal(m.totalR, 3.4);
  assert.equal(m.expectancyR, 0.85);
  assert.equal(m.profitFactor, 2.7); // 5.4 / 2.0
  assert.equal(m.maxDrawdownR, 2);   // peaked at +2, dipped to 0
  assert.equal(m.tp1Rate, 50);
  assert.equal(m.tp3Rate, 25);
  assert.equal(m.sampleSufficient, false);
  assert.equal(m.bySession.LONDON_KZ.triggeredClosed, 3);
  assert.equal(m.byStrategy.SILVER_BULLET.wins, 1);
});
