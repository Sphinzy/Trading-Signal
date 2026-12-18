#!/usr/bin/env node
'use strict';

/**
 * CLI backtest runner.
 *
 * Usage:
 *   node backtesting/run-backtest.js --data ./backtesting/data --symbol XAUUSD --tz UTC --split 0.7
 *   node backtesting/run-backtest.js --sample   (runs on built-in synthetic fixture ONLY for wiring verification)
 *
 * Writes:
 *   backtesting/reports/<date>/report.md
 *   backtesting/reports/<date>/trades.csv
 *   backtesting/reports/<date>/equity.csv
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { CsvProvider } = require('../src/data/providers/csv');
const { runSplitBacktest } = require('./replay-engine');

function parseArgs(argv) {
  const args = { data: './backtesting/data', symbol: 'XAUUSD', tz: 'UTC', out: './backtesting/reports', split: 0.7, spread: 0.3, slippage: 0.05, config: '', sample: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sample') { args.sample = true; continue; }
    const k = a.replace(/^--/, '');
    const v = argv[i + 1];
    if (v != null && !v.startsWith('--')) {
      args[k] = ['split', 'spread', 'slippage'].includes(k) ? Number(v) : v;
      i++;
    }
  }
  return args;
}

function fmtRow(label, m) {
  if (!m) return `| ${label} | - | - | - | - | - | - | - | - |`;
  const pf = m.profitFactor === Infinity ? '∞' : m.profitFactor == null ? 'n/a' : m.profitFactor.toFixed(2);
  return `| ${label} | ${m.totalSignals} | ${m.triggeredClosed} | ${m.wins} / ${m.losses} / ${m.breakevens} | ${m.winRate}% | ${m.expectancyR}R | ${pf} | ${m.maxDrawdownR}R | ${m.totalR}R |`;
}

function renderReport({ args, res, synthetic }) {
  const m = res.full.metrics;
  const iso = (ms) => (ms ? new Date(ms).toISOString() : 'n/a');
  const lines = [
    `# Backtest Report — ${args.symbol}`,
    '',
    ...(synthetic
      ? ['> **WARNING: SYNTHETIC FIXTURE RUN.** This output only verifies the backtest pipeline. It does **not** represent real XAUUSD market performance.', '']
      : []),
    ...(m.sampleSufficient
      ? []
      : [`> **INSUFFICIENT SAMPLE SIZE:** Only **${m.triggeredClosed}** closed triggered trades were recorded (minimum **${m.minSampleTrades}** required before drawing meaningful conclusions).`, '']),
    `- **Generated (UTC):** ${new Date().toISOString()}`,
    `- **Range:** ${iso(res.full.range.startMs)} → ${iso(res.full.range.endMs)}`,
    `- **Split (${Math.round((args.split) * 100)}/${Math.round((1 - args.split) * 100)}):** ${iso(res.splitMs)}`,
    `- **Tracking timeframe:** ${res.full.trackTimeframe}`,
    `- **Default spread / slippage:** ${args.spread} / ${args.slippage} USD`,
    `- **M5 bars evaluated:** ${res.full.barsEvaluated}`,
    '',
    '## Summary (chronological In-Sample vs Out-of-Sample)',
    '',
    '| Window | Signals | Triggered Closed | W / L / BE | Win Rate | Expectancy | Profit Factor | Max DD | Total R |',
    '|---|---:|---:|---|---:|---:|---:|---:|---:|',
    fmtRow('Full', res.full.metrics),
    fmtRow('In-Sample', res.inSample),
    fmtRow('Out-of-Sample', res.outOfSample),
    '',
    '## Target achievement & lifecycle (Full)',
    '',
    `- Pending expired: ${m.pendingExpired} · Invalidated: ${m.invalidated} · Still open at end: ${m.stillOpen}`,
    `- Average planned RR (TP1 / Final): ${m.avgPlannedRR1}:1 / ${m.avgPlannedRRFinal}:1`,
    `- TP1 / TP2 / TP3 hit rates (of triggered closed): ${m.tp1Rate}% / ${m.tp2Rate}% / ${m.tp3Rate}%`,
    '',
    '## By session',
    '',
    '| Session | Signals | Triggered | Wins | Win Rate | Expectancy | Total R |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...(Object.keys(m.bySession).length
      ? Object.entries(m.bySession).map(([k, v]) => `| ${k} | ${v.signals} | ${v.triggeredClosed} | ${v.wins} | ${v.winRate}% | ${v.expectancyR}R | ${v.totalR}R |`)
      : ['| *(none)* | 0 | 0 | 0 | 0% | 0R | 0R |']),
    '',
    '## By strategy model',
    '',
    '| Strategy | Signals | Triggered | Wins | Win Rate | Expectancy | Total R |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...(Object.keys(m.byStrategy).length
      ? Object.entries(m.byStrategy).map(([k, v]) => `| ${k} | ${v.signals} | ${v.triggeredClosed} | ${v.wins} | ${v.winRate}% | ${v.expectancyR}R | ${v.totalR}R |`)
      : ['| *(none)* | 0 | 0 | 0 | 0% | 0R | 0R |']),
    '',
    '## Top NO_TRADE / rejection reasons',
    '',
    '| Reason | Count |',
    '|---|---:|',
    ...Object.entries(m.noTradeReasons).slice(0, 20).map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '*Past or simulated results do not guarantee future performance. This system makes no claim of profitability.*',
    '',
  ];
  return lines.join('\n');
}

function toTradesCsv(signals) {
  const header = 'id,strategy,direction,session,created_at,triggered_at,closed_at,status,entry_ref,sl,tp1,tp2,tp3,rr1,rr2,rr3,score,tp1_hit,tp2_hit,tp3_hit,realized_r,close_reason';
  const rows = signals.map((s) => [
    s.id, s.strategy, s.direction, s.session,
    new Date(s.createdAt).toISOString(),
    s.triggeredAt ? new Date(s.triggeredAt).toISOString() : '',
    s.closedAt ? new Date(s.closedAt).toISOString() : '',
    s.status, s.entryRef, s.sl, s.tp1, s.tp2 ?? '', s.tp3 ?? '',
    s.rr1, s.rr2 ?? '', s.rr3 ?? '', s.score,
    s.tp1Hit ? 1 : 0, s.tp2Hit ? 1 : 0, s.tp3Hit ? 1 : 0,
    s.realizedR ?? '', s.closeReason ?? '',
  ].join(','));
  return [header, ...rows].join('\n') + '\n';
}

function toEquityCsv(equity) {
  const header = 'index,signal_id,closed_at,r,cum_r,drawdown_r';
  const rows = equity.map((e) => `${e.index},${e.signalId},${e.closedAt ? new Date(e.closedAt).toISOString() : ''},${e.r},${e.cumR},${e.drawdownR}`);
  return [header, ...rows].join('\n') + '\n';
}

function main() {
  const args = parseArgs(process.argv);
  const cfg = loadConfig({ SYMBOL: args.symbol, CONFIG_FILE: args.config || '' });

  let candlesByTf;
  if (args.sample) {
    const { buildBullishCEMScenario } = require('../tests/fixtures/scenarios');
    candlesByTf = buildBullishCEMScenario().candlesByTf;
  } else {
    const csv = new CsvProvider({ dir: path.resolve(args.data), symbol: args.symbol, timezone: args.tz });
    candlesByTf = { M1: csv.all('M1'), M5: csv.all('M5'), M15: csv.all('M15'), H4: csv.all('H4'), D1: csv.all('D1') };
    if (!candlesByTf.M1.length && !candlesByTf.M5.length) {
      console.error(`No CSV files found in ${path.resolve(args.data)}. Expected ${args.symbol}_M5.csv (and optionally ${args.symbol}_M1.csv).`);
      console.error('Tip: pass --sample to run a synthetic pipeline verification instead.');
      process.exit(1);
    }
  }

  const res = runSplitBacktest({
    candlesByTf,
    config: cfg.strategy,
    defaultSpread: args.spread,
    slippage: args.slippage,
    decimals: cfg.market.decimals,
    split: args.split,
  });

  const stamp = new Date().toISOString().slice(0, 10) + (args.sample ? '-sample' : '');
  const outDir = path.resolve(args.out, stamp);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'report.md'), renderReport({ args, res, synthetic: args.sample }), 'utf8');
  fs.writeFileSync(path.join(outDir, 'trades.csv'), toTradesCsv(res.full.signals), 'utf8');
  fs.writeFileSync(path.join(outDir, 'equity.csv'), toEquityCsv(res.full.metrics.equity), 'utf8');

  console.log(`Backtest complete -> ${path.join(outDir, 'report.md')}`);
  console.log(`Signals: ${res.full.metrics.totalSignals}, Triggered closed: ${res.full.metrics.triggeredClosed}, Total R: ${res.full.metrics.totalR}`);
  if (!res.full.metrics.sampleSufficient) {
    console.log(`NOTE: Sample size < ${res.full.metrics.minSampleTrades}; insufficient for statistical conclusions.`);
  }
}

if (require.main === module) main();

module.exports = { renderReport, toTradesCsv, toEquityCsv };
