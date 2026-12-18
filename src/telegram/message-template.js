'use strict';

const { NY, formatInZone } = require('../utils/time');

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtPrice(v, decimals = 2) {
  return Number(v).toFixed(decimals);
}

function shortZone(tz) {
  const part = String(tz || 'UTC').split('/').pop();
  return part.replace(/_/g, ' ');
}

function formatTimestamp(ms, displayTz) {
  const nyStr = `${formatInZone(ms, NY, 'dd LLL yyyy HH:mm')} NY`;
  if (!displayTz || displayTz === NY) return nyStr;
  return `${nyStr} | ${formatInZone(ms, displayTz, 'HH:mm')} ${shortZone(displayTz)}`;
}

function conceptTag(sig) {
  return sig?.strategy === 'SMC_CONTINUATION' ? 'SMC' : 'ICT';
}

function formatSessionWindow(sig) {
  const start = formatInZone(sig.sessionStartMs, NY, 'HH:mm');
  const end = formatInZone(sig.sessionEndMs, NY, 'HH:mm');
  return `${sig.sessionLabel} (${start}–${end} NY)`;
}

/** Formats the main BUY / SELL signal message in Telegram HTML parse mode. */
function formatSignalMessage(sig, { decimals = 2, displayTz = 'Asia/Bangkok' } = {}) {
  const isBuy = sig.direction === 'BUY';
  const dot = isBuy ? '🟢' : '🔴';
  const zoneStr = isBuy
    ? `${fmtPrice(sig.zoneBottom, decimals)} – ${fmtPrice(sig.zoneTop, decimals)}`
    : `${fmtPrice(sig.zoneTop, decimals)} – ${fmtPrice(sig.zoneBottom, decimals)}`;

  const tpLines = [];
  const tps = [
    sig.tp1 != null && { n: 1, p: sig.tp1, rr: sig.rr1, label: sig.tp1Label, pct: sig.partials?.[0] },
    sig.tp2 != null && { n: 2, p: sig.tp2, rr: sig.rr2, label: sig.tp2Label, pct: sig.partials?.[1] },
    sig.tp3 != null && { n: 3, p: sig.tp3, rr: sig.rr3, label: sig.tp3Label, pct: sig.partials?.[2] },
  ].filter(Boolean);

  for (const t of tps) {
    const share = t.pct != null ? `${Math.round(t.pct * 100)}%` : '';
    const extra = t.n === 1 && sig.moveSlToBeAfterTP1 ? ', SL → BE' : '';
    const note = share ? ` — close ${share}${extra}` : '';
    tpLines.push(`• TP${t.n}: <b>${fmtPrice(t.p, decimals)}</b> (${escapeHtml(t.label)}) — RR ${t.rr.toFixed(1)}:1${note}`);
  }

  const checkLines = (sig.checklist || []).map((c) => `${c.ok ? '✅' : '❌'} ${escapeHtml(c.text)}`);
  const statusText = sig.status === 'TRIGGERED' ? 'TRIGGERED — entry reached' : 'ACTIVE — awaiting entry';
  const lines = [
    `${dot} <b>[ICT] ${sig.direction} SIGNAL — ${escapeHtml(sig.symbol)}</b>`,
    `🆔 <code>${escapeHtml(sig.id)}</code>`,
    '',
    '🏷️ Concept: <b>ICT</b> (Inner Circle Trader)',
    `📊 Strategy: ${escapeHtml(sig.strategyLabel)}`,
    `⏰ Session: ${escapeHtml(formatSessionWindow(sig))}`,
    `🕒 ${escapeHtml(formatTimestamp(sig.createdAt, displayTz))}`,
    '',
    `<b>Entry Zone:</b> ${zoneStr} (${escapeHtml(sig.zoneType)}, ${escapeHtml(sig.timeframe)})`,
    `<b>Stop Loss:</b> ${fmtPrice(sig.sl, decimals)}`,
    '',
    '<b>Take Profit:</b>',
    ...tpLines,
    `<i>RR measured conservatively from ${fmtPrice(sig.entryRef, decimals)} (proximal edge incl. spread); risk ${fmtPrice(sig.riskDist, decimals)}.</i>`,
    '',
    '<b>ICT Confirmation:</b>',
    ...checkLines,
    '',
    `Signal Quality: <b>${escapeHtml(sig.quality)} (${sig.score}/100)</b>*`,
    `Risk reference: ${sig.riskPercent}% (informational only)`,
    `Status: <b>${statusText}</b>`,
  ];

  if (sig.newsWarning) {
    lines.push('⚠️ <i>News filter unavailable at signal time — check USD calendar before acting.</i>');
  }

  lines.push(
    '',
    '<i>*Rule-based checklist score, not a probability of winning. Signals are informational only; no automatic execution.</i>'
  );

  return lines.join('\n');
}

/** Formats an automatic SMC Continuation signal in Telegram HTML parse mode. */
function formatSmcSignalMessage(sig, { decimals = 2, displayTz = 'Asia/Bangkok' } = {}) {
  const dot = sig.direction === 'BUY' ? '🟢' : '🔴';
  return [
    `${dot} <b>[SMC] ${sig.direction} SIGNAL — ${escapeHtml(sig.symbol)}</b>`,
    `🆔 <code>${escapeHtml(sig.id)}</code>`,
    '',
    '🏷️ Concept: <b>SMC</b> (Smart Money Concepts)',
    `📊 Symbol: ${escapeHtml(sig.symbol)}`,
    `⏱ Timeframe: ${escapeHtml(sig.timeframe)}`,
    `🕒 ${escapeHtml(formatTimestamp(sig.createdAt, displayTz))}`,
    '',
    '━━━━━━━━━━━━━━━━',
    `💰 <b>ENTRY:</b> ${fmtPrice(sig.entryRef, decimals)}`,
    `🛑 <b>STOP LOSS:</b> ${fmtPrice(sig.sl, decimals)}`,
    '',
    '🎯 <b>TAKE PROFIT</b>',
    `• TP1: <b>${fmtPrice(sig.tp1, decimals)}</b> (1:1)`,
    `• TP2: <b>${fmtPrice(sig.tp2, decimals)}</b> (2:1)`,
    `• TP3: <b>${fmtPrice(sig.tp3, decimals)}</b> (3:1)`,
    '━━━━━━━━━━━━━━━━',
    '',
    `📌 Strategy: ${escapeHtml(sig.strategyLabel || 'SMC Continuation')}`,
    `📈 H1 Bias: ${escapeHtml(sig.bias)}`,
    `💧 M15 Sweep: ${escapeHtml(sig.sweepLabel || 'Confirmed')}`,
    '⚡ Confirmation: M5 FVG Retest (Candle Close)',
    '',
    '<i>⚠️ Informational signal only. Manage your own risk.</i>',
  ].join('\n');
}

/** Formats a TradingView webhook payload tagged as SMC. */
function formatWebhookSmcMessage(data, { displayTz = 'Asia/Bangkok', now = Date.now() } = {}) {
  const dot = data.signal === 'BUY' ? '🟢' : '🔴';
  const sym = escapeHtml(data.symbol || 'XAUUSD');
  const tf = escapeHtml(data.timeframe || 'M5');
  return [
    `${dot} <b>[SMC • WEBHOOK] ${escapeHtml(data.signal)} SIGNAL — ${sym}</b>`,
    '',
    '🏷️ Concept: <b>SMC</b> (TradingView Webhook)',
    `📊 Symbol: ${sym}`,
    `⏱ Timeframe: ${tf}`,
    `🕒 ${escapeHtml(formatTimestamp(now, displayTz))}`,
    '',
    '━━━━━━━━━━━━━━━━',
    `💰 <b>ENTRY:</b> ${escapeHtml(data.entry)}`,
    `🛑 <b>STOP LOSS:</b> ${escapeHtml(data.sl)}`,
    '',
    '🎯 <b>TAKE PROFIT</b>',
    `• TP1: <b>${escapeHtml(data.tp1)}</b>`,
    `• TP2: <b>${escapeHtml(data.tp2)}</b>`,
    `• TP3: <b>${escapeHtml(data.tp3)}</b>`,
    '━━━━━━━━━━━━━━━━',
    '',
    '📌 Strategy: SMC Continuation',
    '⚡ Confirmation: Candle Close',
    '',
    '<i>⚠️ Informational signal only. Manage your own risk.</i>',
  ].join('\n');
}

/** Formats a lifecycle reply message for an existing signal. Never leaks server internals. */
function formatUpdateMessage(sig, event, { decimals = 2, displayTz = 'Asia/Bangkok' } = {}) {
  const ts = escapeHtml(formatTimestamp(event.eventTime, displayTz));
  const id = `<code>${escapeHtml(sig.id)}</code>`;
  const tag = `[${conceptTag(sig)}]`;
  const head = `${escapeHtml(sig.symbol)} ${sig.direction}`;
  const price = event.price != null ? fmtPrice(event.price, decimals) : null;

  switch (event.eventType) {
    case 'TRIGGERED':
      return `⚡ <b>${tag} ENTRY TRIGGERED — ${head}</b>\n🆔 ${id}\nPrice entered the zone at ${price} (${ts}).\nStatus: <b>TRIGGERED</b>`;
    case 'TP1_HIT': {
      const pct = Math.round((sig.partials?.[0] ?? 0.5) * 100);
      const be = sig.moveSlToBeAfterTP1 ? `, move SL to BE (${fmtPrice(sig.entryRef, decimals)})` : '';
      return `✅ <b>${tag} TP1 REACHED — ${head}</b>\n🆔 ${id}\nTP1 ${fmtPrice(sig.tp1, decimals)} hit (${sig.rr1.toFixed(1)}R) at ${ts}.\nAction: close ${pct}%${be}.\nStatus: <b>TP1_HIT</b>`;
    }
    case 'TP2_HIT': {
      const pct = Math.round((sig.partials?.[1] ?? 0.3) * 100);
      return `✅ <b>${tag} TP2 REACHED — ${head}</b>\n🆔 ${id}\nTP2 ${fmtPrice(sig.tp2, decimals)} hit (${sig.rr2.toFixed(1)}R) at ${ts}.\nAction: close ${pct}%.\nStatus: <b>TP2_HIT</b>`;
    }
    case 'TP3_HIT':
      return `🎯 <b>${tag} TP3 REACHED — ${head}</b>\n🆔 ${id}\nTP3 ${fmtPrice(sig.tp3, decimals)} hit (${sig.rr3.toFixed(1)}R) at ${ts}.\nRealized: <b>${fmtR(event.realizedR)}</b> · Status: <b>COMPLETED</b>`;
    case 'STOPPED':
      return `🛑 <b>${tag} STOP LOSS REACHED — ${head}</b>\n🆔 ${id}\nSL ${fmtPrice(sig.sl, decimals)} hit at ${ts}.\nRealized: <b>${fmtR(event.realizedR)}</b> · Status: <b>STOPPED</b>`;
    case 'CLOSED_BE':
      return `⚪ <b>${tag} CLOSED AT BREAK-EVEN — ${head}</b>\n🆔 ${id}\nBreak-even ${fmtPrice(sig.entryRef, decimals)} hit at ${ts}.\nRealized: <b>${fmtR(event.realizedR)}</b> · Status: <b>CLOSED_BE</b>`;
    case 'INVALIDATED':
      return `🚫 <b>${tag} SIGNAL INVALIDATED — ${head}</b>\n🆔 ${id}\nReason: ${escapeHtml(humanReason(event.reason))} at ${ts}.\nStatus: <b>INVALIDATED</b>`;
    case 'EXPIRED':
      return sig.triggeredAt
        ? `⌛ <b>${tag} SIGNAL EXPIRED (TIME-STOP) — ${head}</b>\n🆔 ${id}\nClosed at rollover (${price ?? 'n/a'}) at ${ts}.\nRealized: <b>${fmtR(event.realizedR)}</b> · Status: <b>EXPIRED</b>`
        : `⌛ <b>${tag} SIGNAL EXPIRED — ${head}</b>\n🆔 ${id}\nEntry zone was not reached before window expiry (${ts}).\nStatus: <b>EXPIRED</b>`;
    default:
      return `ℹ️ <b>${tag} UPDATE — ${head}</b>\n🆔 ${id}\nEvent: ${escapeHtml(event.eventType)} at ${ts}`;
  }
}

function fmtR(r) {
  if (r == null || !Number.isFinite(r)) return '0.00R';
  return `${r >= 0 ? '+' : ''}${Number(r).toFixed(2)}R`;
}

function humanReason(code) {
  const map = {
    SL_HIT_BEFORE_ENTRY: 'Stop loss level breached before entry',
    TP1_HIT_BEFORE_ENTRY: 'TP1 target reached before entry',
    ZONE_INVALIDATED: 'Entry PD Array closed through before entry',
    BIAS_FLIPPED: 'Higher-timeframe bias flipped',
  };
  return map[code] || code || 'Setup no longer valid';
}

module.exports = {
  escapeHtml,
  conceptTag,
  formatSignalMessage,
  formatSmcSignalMessage,
  formatWebhookSmcMessage,
  formatUpdateMessage,
  formatTimestamp,
};
