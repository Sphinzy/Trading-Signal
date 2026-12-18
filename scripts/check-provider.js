#!/usr/bin/env node
'use strict';

/**
 * Live diagnostic script for the configured market data provider (biquote or tickfeed).
 * Tests M1, M5, M15, H1, H4, D1, timestamp alignment, decimals, spread, and historical range.
 * Never prints any API key.
 *
 * Usage:
 *   node scripts/check-provider.js [--provider biquote|tickfeed] [--write]
 */

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { toMs } = require('../src/data/data-validator');
const { toNY } = require('../src/utils/time');
const { BiquoteProvider } = require('../src/data/providers/biquote');
const { TickFeedProvider } = require('../src/data/providers/tickfeed');

const argIdx = process.argv.indexOf('--provider');
const PROVIDER = (argIdx >= 0 ? process.argv[argIdx + 1] : process.env.DATA_PROVIDER || 'biquote').toLowerCase();
const SYMBOL = process.env.PROVIDER_SYMBOL || 'XAUUSD';
const WRITE = process.argv.includes('--write');

function makeAdapter() {
  if (PROVIDER === 'biquote') {
    const apiKey = process.env.BIQUOTE_API_KEY || process.env.Biquote_api_key || '';
    const baseUrl = process.env.BIQUOTE_BASE_URL || 'https://biquote.io';
    return {
      baseUrl,
      adapter: new BiquoteProvider({ apiKey, baseUrl, symbol: SYMBOL }),
    };
  }
  if (PROVIDER === 'tickfeed') {
    const apiKey = process.env.TICKFEED_API_KEY || '';
    if (!apiKey) {
      console.error('Missing TICKFEED_API_KEY. Set it in .env or switch DATA_PROVIDER=biquote.');
      process.exit(1);
    }
    const baseUrl = process.env.TICKFEED_BASE_URL || 'https://api.tickfeed.pro/v1';
    return {
      baseUrl,
      adapter: new TickFeedProvider({ apiKey, baseUrl, symbol: SYMBOL }),
    };
  }
  console.error(`Unsupported provider for live probe: ${PROVIDER}`);
  process.exit(1);
}

async function probe(adapter, tf, opts = { limit: 1000 }) {
  const t0 = Date.now();
  try {
    const list = await adapter.getCandles(tf, opts);
    const latencyMs = Date.now() - t0;
    const sorted = [...list].sort((a, b) => toMs(a.time ?? a.openTime) - toMs(b.time ?? b.openTime));
    const complete = sorted.filter((c) => c.isOpen !== true && c.complete !== false);
    const incomplete = sorted.length - complete.length;
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const firstMs = first ? toMs(first.time ?? first.openTime) : null;
    const lastMs = last ? toMs(last.time ?? last.openTime) : null;
    const withSpread = [...sorted].reverse().find((c) => c.spread != null || c.spread_points != null);
    const sampleDecimals = last ? String(last.close).split('.')[1]?.length ?? 0 : 0;
    const utcHours = tf === 'H4' || tf === 'D1'
      ? [...new Set(complete.slice(-12).map((c) => new Date(toMs(c.time ?? c.openTime)).getUTCHours()))].sort((a, b) => a - b)
      : null;
    const nyHours = tf === 'H4' || tf === 'D1'
      ? [...new Set(complete.slice(-12).map((c) => toNY(toMs(c.time ?? c.openTime)).hour))].sort((a, b) => a - b)
      : null;
    return {
      tf,
      ok: true,
      latencyMs,
      count: sorted.length,
      complete: complete.length,
      incomplete,
      firstUtc: firstMs ? new Date(firstMs).toISOString() : null,
      lastUtc: lastMs ? new Date(lastMs).toISOString() : null,
      spread: withSpread ? (withSpread.spread ?? `${withSpread.spread_points}pts`) : 'no',
      decimals: sampleDecimals,
      utcHours,
      nyHours,
    };
  } catch (err) {
    return { tf, ok: false, latencyMs: Date.now() - t0, error: err.message };
  }
}

async function main() {
  const { baseUrl, adapter } = makeAdapter();
  const tfs = ['M1', 'M5', 'M15', 'H1', 'H4', 'D1'];
  const results = [];
  for (const tf of tfs) results.push(await probe(adapter, tf, { limit: 1000 }));

  const fromIso = new Date(Date.now() - 180 * 86400_000).toISOString();
  const toIso = new Date(Date.now() - 175 * 86400_000).toISOString();
  const paging = await probe(adapter, 'H1', { limit: 1000, from: fromIso, to: toIso });

  const lines = [
    '# Market Data Provider Findings',
    '',
    `- **Checked at (UTC):** ${new Date().toISOString()}`,
    `- **Provider:** \`${PROVIDER}\``,
    `- **Base URL:** ${baseUrl}`,
    `- **Symbol:** ${SYMBOL}`,
    '',
    '## Timeframe probe (`limit=1000`)',
    '',
    '| TF | OK | Latency | Count | Complete | Open | First UTC | Last UTC | Spread | Decimals | UTC open hrs | NY open hrs | Notes |',
    '|---|---|---:|---:|---:|---:|---|---|---|---:|---|---|---|',
    ...results.map((r) =>
      `| ${r.tf} | ${r.ok ? 'YES' : 'NO'} | ${r.latencyMs} ms | ${r.count ?? '-'} | ${r.complete ?? '-'} | ${r.incomplete ?? '-'} | ${r.firstUtc ?? '-'} | ${r.lastUtc ?? '-'} | ${r.spread ?? '-'} | ${r.decimals ?? '-'} | ${r.utcHours ? r.utcHours.join(',') : '-'} | ${r.nyHours ? r.nyHours.join(',') : '-'} | ${r.error ? String(r.error).slice(0, 80) : ''} |`
    ),
    '',
    '## Deep history probe (H1, ~6 months ago)',
    '',
    paging.ok
      ? `- Returned **${paging.count}** candles (${paging.firstUtc ?? 'n/a'} → ${paging.lastUtc ?? 'n/a'}).${paging.count === 0 ? ' Use MT5/Dukascopy CSV exports in `backtesting/data/` for 2+ year backtesting.' : ''}`
      : `- Failed: ${paging.error}. Use CSV exports in \`backtesting/data/\` for 2+ year backtesting.`,
    '',
  ];

  const report = lines.join('\n');
  console.log(report);
  if (WRITE) {
    const out = path.resolve(__dirname, '..', 'docs', 'data-provider-findings.md');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, report, 'utf8');
    console.log(`Saved to ${out}`);
  }
}

main();
