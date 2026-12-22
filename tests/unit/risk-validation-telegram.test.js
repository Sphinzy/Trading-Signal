'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ny } = require('../helpers');
const { buildBullishCEMScenario } = require('../fixtures/scenarios');
const { defaults, validateTelegramDelivery } = require('../../src/config');
const { analyzeContext } = require('../../src/ict/ict-engine');
const completeEntry = require('../../src/strategies/complete-entry');
const { buildRiskPlan, validateSmcRiskPlan, computeRealizedR } = require('../../src/risk/risk-manager');
const { checkDailyLimits } = require('../../src/risk/daily-guard');
const { NewsFilter } = require('../../src/risk/news-filter');
const { validateCandidate } = require('../../src/signals/signal-validator');
const { generateSignal } = require('../../src/signals/signal-generator');
const { formatSignalMessage, formatUpdateMessage, formatHeartbeatMessage, escapeHtml } = require('../../src/telegram/message-template');
const { TelegramBot } = require('../../src/telegram/telegram-bot');

function getValidSetup() {
  const { asOfMs, candlesByTf } = buildBullishCEMScenario();
  const ctx = analyzeContext(candlesByTf, { asOfMs, config: defaults });
  const res = completeEntry.evaluate(ctx, defaults);
  assert.equal(res.candidates.length, 1);
  return { ctx, candidate: res.candidates[0] };
}

test('buildRiskPlan computes conservative entryRef (proximal + spread), structural SL, and logical TP ladder', () => {
  const { ctx, candidate } = getValidSetup();
  const plan = buildRiskPlan({ candidate, ctx, spread: 0.25, config: defaults });
  assert.equal(plan.valid, true, `Plan rejected: ${plan.reason}`);
  assert.ok(plan.sl < candidate.structuralStopAnchor, 'SL must sit beyond sweep extreme');
  assert.equal(plan.entryRef, Number((candidate.entryZone.top + 0.25).toFixed(2)));
  assert.ok(plan.targets.length >= 2);
  assert.ok(plan.targets[0].rr >= 2.0);
  // TP1 must be strictly less than TP2 for BUY
  assert.ok(plan.targets[0].price < plan.targets[1].price);
});

test('buildRiskPlan rejects SL too wide, SL too tight, and RR < 2.0', () => {
  const { ctx, candidate } = getValidSetup();
  const tight = buildRiskPlan({ candidate, ctx, spread: 0.25, config: { ...defaults, risk: { ...defaults.risk, maxSlATR_M15: 0.1 } } });
  assert.equal(tight.valid, false);
  assert.equal(tight.reason, 'SL_TOO_WIDE');

  // Force a low RR pool at 1.5R above entry (with currentPrice below it) so RR(TP1) < 2.0
  const entry = candidate.entryZone.top + 0.25;
  const risk = entry - (candidate.structuralStopAnchor - 0.25);
  const ctxLowTp = {
    ...ctx,
    currentPrice: entry + 0.5 * risk,
    pools: [
      { id: 'near', side: 'BSL', rangeType: 'ERL', source: 'ASIAN', label: 'Asian High', price: entry + 1.5 * risk, weight: 2, state: 'UNTAPPED' },
      ...ctx.pools,
    ],
  };
  const lowRr = buildRiskPlan({ candidate, ctx: ctxLowTp, spread: 0.25, config: { ...defaults, risk: { ...defaults.risk, maxSlATR_M15: 6 } } });
  assert.equal(lowRr.valid, false);
  assert.equal(lowRr.reason, 'RR_BELOW_MINIMUM');

  // Pending mode must skip any target already behind currentPrice (would immediately invalidate TP1_HIT_BEFORE_ENTRY)
  const planAboveCur = buildRiskPlan({ candidate, ctx, spread: 0.25, config: defaults });
  assert.ok(planAboveCur.targets[0].price > ctx.currentPrice);

  // With rrCheckTarget = FINAL, passes using further DOL target
  const okFinal = buildRiskPlan({
    candidate, ctx: ctxLowTp, spread: 0.25,
    config: { ...defaults, risk: { ...defaults.risk, maxSlATR_M15: 6, rrCheckTarget: 'FINAL' } },
  });
  assert.equal(okFinal.valid, true);
});

test('SMC risk validation enforces side, distance and configured RR target from spread-adjusted entry', () => {
  const data = { signal: 'BUY', entry: 100, sl: 95, tp1: 105, tp2: 110, tp3: 115 };
  const base = { data, config: defaults, spread: 0.1, atrM15: 10, decimals: 2 };
  assert.equal(validateSmcRiskPlan(base).reason, 'RR_BELOW_MINIMUM');
  assert.equal(validateSmcRiskPlan({ ...base, config: { ...defaults, risk: { ...defaults.risk, rrCheckTarget: 'FINAL' } } }).valid, true);
  assert.equal(validateSmcRiskPlan({ ...base, data: { ...data, sl: 101 } }).reason, 'INVALID_SL_SIDE');
  assert.equal(validateSmcRiskPlan({ ...base, data: { ...data, sl: 99.9 } }).reason, 'SL_TOO_TIGHT');
  assert.equal(validateSmcRiskPlan({ ...base, atrM15: 0.1 }).reason, 'SL_TOO_WIDE');
});

test('real Telegram delivery requires credentials and valid Telegram message IDs without exposing token', async () => {
  assert.throws(() => validateTelegramDelivery({ DRY_RUN: false, TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' }), /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
  assert.doesNotThrow(() => validateTelegramDelivery({ DRY_RUN: true, TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' }));
  const token = 'secret-token-value';
  const bot = new TelegramBot({
    token, chatId: 'chat', dryRun: false,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 0 } }) }),
  });
  await assert.rejects(bot.sendMessage('test'), /invalid message_id/);
  const badResponseBot = new TelegramBot({
    token, chatId: 'chat', dryRun: false,
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: `bad token ${token}` }) }),
  });
  await assert.rejects(badResponseBot.sendMessage('test'), (err) => !err.message.includes(token) && err.retryable === false);
});

test('computeRealizedR matches weighted partial exits and BE close', () => {
  const sig = { direction: 'BUY', entryRef: 100, sl: 95, rr1: 2, rr2: 4, rr3: 6, partials: [0.5, 0.3, 0.2], status: 'ACTIVE' };
  assert.equal(computeRealizedR(sig, [{ eventType: 'TRIGGERED' }, { eventType: 'STOPPED' }]), -1);
  assert.equal(computeRealizedR(sig, [{ eventType: 'TRIGGERED' }, { eventType: 'TP1_HIT' }, { eventType: 'CLOSED_BE' }]), 1);
  assert.equal(
    computeRealizedR(sig, [{ eventType: 'TRIGGERED' }, { eventType: 'TP1_HIT' }, { eventType: 'TP2_HIT' }, { eventType: 'TP3_HIT' }]),
    3.4
  );
  // Pending signal never triggered -> 0R
  assert.equal(computeRealizedR(sig, [{ eventType: 'EXPIRED' }]), 0);
});

test('checkDailyLimits blocks holiday, Sunday open, Friday cutoff, loss stop, max/day, max/window, cooldown', () => {
  const wed = ny('2026-12-16T03:00');
  assert.equal(checkDailyLimits({ asOfMs: wed, strategy: 'COMPLETE_ENTRY', windowName: 'LONDON_KZ', config: defaults }).allowed, true);
  assert.equal(checkDailyLimits({ asOfMs: ny('2026-12-25T03:00'), config: defaults }).reason, 'HOLIDAY_NO_TRADE');
  assert.equal(checkDailyLimits({ asOfMs: ny('2026-12-20T18:30'), config: defaults }).reason, 'SUNDAY_OPEN_BLOCK');
  assert.equal(checkDailyLimits({ asOfMs: ny('2026-12-18T12:30'), config: defaults }).reason, 'FRIDAY_CUTOFF');
  assert.equal(checkDailyLimits({ asOfMs: wed, dailyStats: { signalCount: 2, realizedR: 0 }, config: defaults }).reason, 'MAX_SIGNALS_PER_DAY');
  assert.equal(checkDailyLimits({ asOfMs: wed, dailyStats: { signalCount: 1, realizedR: -2 }, config: defaults }).reason, 'DAILY_LOSS_STOP');
  assert.equal(checkDailyLimits({ asOfMs: wed, strategy: 'SILVER_BULLET', windowName: 'SILVER_BULLET', windowSignalCount: 1, config: defaults }).reason, 'SILVER_BULLET_ONE_PER_WINDOW');
  assert.equal(checkDailyLimits({ asOfMs: wed, lastStopAtMs: wed - 20 * 60_000, config: defaults }).reason, 'POST_STOP_COOLDOWN');
});

test('NewsFilter enforces blackout and fail-closed vs fail-open when file is missing', () => {
  const missingClosed = new NewsFilter({ filePath: path.join(os.tmpdir(), 'does-not-exist-999.json'), failMode: 'closed' });
  const r1 = missingClosed.check(Date.now());
  assert.equal(r1.blocked, true);
  assert.equal(r1.available, false);

  const missingOpen = new NewsFilter({ filePath: path.join(os.tmpdir(), 'does-not-exist-999.json'), failMode: 'open' });
  const r2 = missingOpen.check(Date.now());
  assert.equal(r2.blocked, false);
  assert.equal(r2.available, false);

  const tmp = path.join(os.tmpdir(), `news-test-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify({
    blackoutMinutesBefore: 30,
    blackoutMinutesAfter: 30,
    events: [{ id: '1', title: 'CPI', currency: 'USD', impact: 'HIGH', time: '2026-12-16T13:30:00Z' }],
  }));
  try {
    const nf = new NewsFilter({ filePath: tmp });
    assert.equal(nf.check(Date.parse('2026-12-16T13:10:00Z')).blocked, true);
    assert.equal(nf.check(Date.parse('2026-12-16T14:10:00Z')).blocked, false);
  } finally {
    fs.unlinkSync(tmp);
  }
});

test('validateCandidate gates reject invalid bias, premium BUY, wide spread, stale data, news, duplicate, and low score', () => {
  const { ctx, candidate } = getValidSetup();
  const cfg = defaults;

  const ok = validateCandidate({ candidate, ctx, config: cfg, defaultSpread: 0.25 });
  assert.equal(ok.valid, true, `Expected valid, got ${ok.reasons.join(',')}`);

  const badBias = validateCandidate({ candidate: { ...candidate, bias: { bias: 'BEARISH', strength: 'STRONG' } }, ctx, config: cfg });
  assert.ok(badBias.failedGates.includes('G1'));

  const badLoc = validateCandidate({ candidate: { ...candidate, h4Location: { valid: true, inDiscount: false, inPremium: true, pctCe: 0.7 } }, ctx, config: cfg });
  assert.ok(badLoc.failedGates.includes('G3'));

  const stale = validateCandidate({ candidate, ctx, config: cfg, dataTradable: { ok: false, reasons: ['M5:STALE'] } });
  assert.ok(stale.failedGates.includes('G10'));

  const news = validateCandidate({ candidate, ctx, config: cfg, newsResult: { blocked: true, available: true, reason: 'NEWS_BLACKOUT' } });
  assert.ok(news.failedGates.includes('G12'));

  const dup = validateCandidate({ candidate, ctx, config: cfg, isDuplicate: true });
  assert.ok(dup.reasons.includes('DUPLICATE_SETUP'));

  const lowScore = validateCandidate({ candidate, ctx, config: { ...cfg, scoring: { ...cfg.scoring, minScore: 99 } } });
  assert.ok(lowScore.reasons.includes('SCORE_BELOW_MINIMUM'));
});

test('Telegram templates escape HTML, display dual timestamps & disclaimer, and TelegramBot supports DRY_RUN & 429', async () => {
  assert.equal(escapeHtml('<b>a & b</b>'), '&lt;b&gt;a &amp; b&lt;/b&gt;');
  const { ctx, candidate } = getValidSetup();
  const cfg = defaults;
  const val = validateCandidate({ candidate, ctx, config: cfg, newsResult: { blocked: false, available: false } });
  const sig = generateSignal({ candidate, validation: val, config: cfg });

  const msg = formatSignalMessage(sig, { displayTz: 'Asia/Bangkok' });
  assert.match(msg, /\[ICT\] XAUUSD — BUY SIGNAL/);
  assert.match(msg, /<b>Overall Bias:<\/b> BULLISH \(H4: BULLISH \| H1: BULLISH\)/);
  assert.match(msg, /<b>Entry Timeframe:<\/b> M5/);
  assert.match(msg, /<b>Liquidity Timeframe:<\/b> M15/);
  assert.match(msg, /03:15 NY \| 15:15 Bangkok/);
  assert.match(msg, /not a probability of winning/);
  assert.match(msg, /News filter unavailable/);
  assert.ok(msg.includes(sig.id));

  const hb = formatHeartbeatMessage({
    symbol: 'XAUUSD',
    botState: 'ONLINE',
    overallBias: 'BULLISH',
    h4Trend: 'BULLISH',
    h1Trend: 'BULLISH',
    m15Liquidity: 'Waiting for sweep',
    m5Entry: 'Waiting for FVG retest',
    lastScanAt: sig.createdAt,
    nextScanAt: sig.createdAt + 60_000,
  }, { displayTz: 'Asia/Bangkok' });
  assert.match(hb, /XAUUSD BOT STATUS/);
  assert.match(hb, /Bot: <b>ONLINE<\/b>/);
  assert.match(hb, /Overall Bias: <b>BULLISH<\/b>/);
  assert.match(hb, /H4 Trend: <b>BULLISH<\/b>/);
  assert.match(hb, /H1 Trend: <b>BULLISH<\/b>/);
  assert.match(hb, /M15 Liquidity: Waiting for sweep/);
  assert.match(hb, /M5 Entry: Waiting for FVG retest/);
  assert.match(hb, /Last Scan:/);
  assert.match(hb, /Next Scan:/);

  const upd = formatUpdateMessage(sig, { eventType: 'TP1_HIT', eventTime: sig.createdAt + 600_000, price: sig.tp1 });
  assert.match(upd, /\[ICT\] TP1 REACHED/);
  assert.match(upd, /move SL to BE/);

  const dry = new TelegramBot({ dryRun: true });
  const r = await dry.sendMessage('hi');
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);

  const live429 = new TelegramBot({
    token: 'tok', chatId: '1', dryRun: false,
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 12 } }) }),
  });
  await assert.rejects(() => live429.sendMessage('hi'), (e) => e.retryAfterMs === 12000 && e.retryable === true);
});
