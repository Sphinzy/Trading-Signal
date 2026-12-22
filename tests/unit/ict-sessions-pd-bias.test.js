'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ny, utc } = require('../helpers');
const { defaults } = require('../../src/config');
const KZ = require('../../src/ict/kill-zones');
const PD = require('../../src/ict/premium-discount');
const { determineDailyBias } = require('../../src/ict/daily-bias');

test('Kill zones shift correctly across US DST transitions (2025-2027) and Asian crosses midnight', () => {
  // Winter 2026 (EST = UTC-5): London 02:00-05:00 NY = 07:00-10:00 UTC
  const wLon = KZ.getSessionWindow('LONDON_KZ', defaults.sessions, ny('2026-12-16T03:00'));
  assert.equal(wLon.startMs, utc('2026-12-16T07:00:00'));
  assert.equal(wLon.endMs, utc('2026-12-16T10:00:00'));

  // Summer 2026 (EDT = UTC-4): London 02:00-05:00 NY = 06:00-09:00 UTC
  const sLon = KZ.getSessionWindow('LONDON_KZ', defaults.sessions, ny('2026-07-15T03:00'));
  assert.equal(sLon.startMs, utc('2026-07-15T06:00:00'));
  assert.equal(sLon.endMs, utc('2026-07-15T09:00:00'));

  // Immediately after March 2026 spring-forward (2026-03-08) while EU is still on winter time
  const mar = KZ.getSessionWindow('NY_AM_KZ', defaults.sessions, ny('2026-03-09T08:00'));
  assert.equal(mar.startMs, utc('2026-03-09T11:00:00')); // 07:00 EDT = 11:00 UTC

  // Immediately after Nov 2026 fall-back (2026-11-01)
  const nov = KZ.getSessionWindow('NY_AM_KZ', defaults.sessions, ny('2026-11-02T08:00'));
  assert.equal(nov.startMs, utc('2026-11-02T12:00:00')); // 07:00 EST = 12:00 UTC

  // Asian 20:00 Tue -> 02:00 Wed
  const asian = KZ.getSessionWindow('ASIAN', defaults.sessions, ny('2026-12-16T01:00'));
  assert.equal(asian.startMs, ny('2026-12-15T20:00'));
  assert.equal(asian.endMs, ny('2026-12-16T02:00'));
  assert.equal(asian.tradable, false);

  // Silver Bullet 10:00-11:00 NY is not tradable for CEM
  assert.equal(KZ.getTradableWindow(ny('2026-12-16T10:15'), defaults.sessions), null);
  assert.ok(KZ.getActiveSessions(ny('2026-12-16T10:15'), defaults.sessions).some((s) => s.name === 'SILVER_BULLET'));
});

test('Premium/Discount classification and OTE Fibonacci levels (BUY and SELL)', () => {
  const dr = { valid: true, low: 2000, high: 2100, eq: 2050 };
  assert.equal(PD.classifyZone({ bottom: 2010, top: 2030, ce: 2020 }, dr).inDiscount, true);
  assert.equal(PD.classifyZone({ bottom: 2060, top: 2080, ce: 2070 }, dr).inPremium, true);
  assert.equal(PD.classifyZone({ bottom: 2040, top: 2060, ce: 2050 }, dr).inDiscount, false);

  const oteBuy = PD.computeOTE({ direction: 'BUY', startPrice: 2000, endPrice: 2100 });
  assert.ok(Math.abs(oteBuy.level618 - 2038.2) < 1e-6);
  assert.ok(Math.abs(oteBuy.ideal - 2029.5) < 1e-6);
  assert.ok(Math.abs(oteBuy.level786 - 2021.4) < 1e-6);

  const ev = PD.evaluateZoneAgainstOTE({ bottom: 2025, top: 2035 }, oteBuy);
  assert.equal(ev.overlaps, true);
  assert.equal(ev.containsIdeal, true);
  assert.equal(ev.inLegDiscountOrPremium, true);

  const oteSell = PD.computeOTE({ direction: 'SELL', startPrice: 2100, endPrice: 2000 });
  assert.ok(Math.abs(oteSell.ideal - 2070.5) < 1e-6);
  assert.equal(PD.evaluateZoneAgainstOTE({ bottom: 2020, top: 2030 }, oteSell).inLegDiscountOrPremium, false);
});

test('Overall bias matrix uses H4 + H1 as primary and supports D1 + H4 fallback', () => {
  assert.deepEqual(
    determineDailyBias({ h4Structure: { state: 'BULLISH' }, h1Structure: { state: 'BULLISH' }, config: defaults }).strength,
    'STRONG'
  );
  assert.equal(
    determineDailyBias({ h4Structure: { state: 'BULLISH' }, h1Structure: { state: 'BULLISH' }, config: defaults }).source,
    'H4_H1'
  );
  assert.equal(
    determineDailyBias({ h4Structure: { state: 'BULLISH' }, h1Structure: { state: 'BEARISH' }, config: defaults }).bias,
    'NEUTRAL'
  );
  assert.equal(
    determineDailyBias({ h4Structure: { state: 'UNDEFINED' }, h1Structure: { state: 'BEARISH' }, config: defaults }).bias,
    'BEARISH'
  );
  assert.equal(
    determineDailyBias({
      h4Structure: { state: 'BULLISH' },
      h1Structure: { state: 'UNDEFINED' },
      config: { bias: { allowModerateBias: false } },
    }).bias,
    'NEUTRAL'
  );
  // Legacy fallback when H1 is omitted
  assert.equal(
    determineDailyBias({ d1Structure: { state: 'BEARISH' }, h4Structure: { state: 'BEARISH' }, config: defaults }).source,
    'D1_H4'
  );
});
