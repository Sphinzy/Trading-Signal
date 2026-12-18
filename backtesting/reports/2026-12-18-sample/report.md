# Backtest Report — XAUUSD

> **WARNING: SYNTHETIC FIXTURE RUN.** This output only verifies the backtest pipeline. It does **not** represent real XAUUSD market performance.

> **INSUFFICIENT SAMPLE SIZE:** Only **0** closed triggered trades were recorded (minimum **100** required before drawing meaningful conclusions).

- **Generated (UTC):** 2026-12-18T13:30:31.600Z
- **Range:** 2026-12-15T23:05:00.000Z → 2026-12-16T08:15:00.000Z
- **Split (70/30):** 2026-12-16T05:30:00.000Z
- **Tracking timeframe:** M5
- **Default spread / slippage:** 0.3 / 0 USD
- **M5 bars evaluated:** 111

## Summary (chronological In-Sample vs Out-of-Sample)

| Window | Signals | Triggered Closed | W / L / BE | Win Rate | Expectancy | Profit Factor | Max DD | Total R |
|---|---:|---:|---|---:|---:|---:|---:|---:|
| Full | 1 | 0 | 0 / 0 / 0 | 0% | 0R | n/a | 0R | 0R |
| In-Sample | 0 | 0 | 0 / 0 / 0 | 0% | 0R | n/a | 0R | 0R |
| Out-of-Sample | 1 | 0 | 0 / 0 / 0 | 0% | 0R | n/a | 0R | 0R |

## Target achievement & lifecycle (Full)

- Pending expired: 0 · Invalidated: 0 · Still open at end: 1
- Average planned RR (TP1 / Final): 2.06:1 / 12.27:1
- TP1 / TP2 / TP3 hit rates (of triggered closed): 0% / 0% / 0%

## By session

| Session | Signals | Triggered | Wins | Win Rate | Expectancy | Total R |
|---|---:|---:|---:|---:|---:|---:|
| LONDON_KZ | 1 | 0 | 0 | 0% | 0R | 0R |

## By strategy model

| Strategy | Signals | Triggered | Wins | Win Rate | Expectancy | Total R |
|---|---:|---:|---:|---:|---:|---:|
| COMPLETE_ENTRY | 1 | 0 | 0 | 0% | 0R | 0R |

## Top NO_TRADE / rejection reasons

| Reason | Count |
|---|---:|
| OUTSIDE_SESSION | 75 |
| SILVER_BULLET:OUTSIDE_SB_WINDOW | 16 |
| COMPLETE_ENTRY:NO_QUALIFYING_SWEEP | 13 |
| COMPLETE_ENTRY:NO_MSS_WITHIN_WINDOW | 1 |
| COMPLETE_ENTRY:CHOCH_NO_DISPLACEMENT | 1 |

*Past or simulated results do not guarantee future performance. This system makes no claim of profitability.*
