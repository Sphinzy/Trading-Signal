# Market Data Provider Findings

- **Checked at (UTC):** 2026-12-18T13:55:59.619Z
- **Provider:** `biquote`
- **Base URL:** https://biquote.io
- **Symbol:** XAUUSD

## Timeframe probe (`limit=1000`)

| TF | OK | Latency | Count | Complete | Open | First UTC | Last UTC | Spread | Decimals | UTC open hrs | NY open hrs | Notes |
|---|---|---:|---:|---:|---:|---|---|---|---:|---|---|---|
| M1 | YES | 1711 ms | 301 | 300 | 1 | 2026-12-18T08:55:00.000Z | 2026-12-18T13:55:00.000Z | 0.14 | 3 | - | - |  |
| M5 | YES | 342 ms | 289 | 288 | 1 | 2026-12-17T12:55:00.000Z | 2026-12-18T13:55:00.000Z | 0.14 | 3 | - | - |  |
| M15 | YES | 374 ms | 193 | 192 | 1 | 2026-12-16T11:45:00.000Z | 2026-12-18T13:45:00.000Z | no | 3 | - | - |  |
| H1 | YES | 229 ms | 169 | 168 | 1 | 2026-12-09T06:00:00.000Z | 2026-12-18T13:00:00.000Z | no | 3 | - | - |  |
| H4 | YES | 413 ms | 181 | 180 | 1 | 2026-11-09T00:00:00.000Z | 2026-12-18T12:00:00.000Z | no | 3 | 0,4,8,12,16,20 | 3,7,11,15,19,23 |  |
| D1 | YES | 467 ms | 500 | 499 | 1 | 2025-05-11T00:00:00.000Z | 2026-12-18T00:00:00.000Z | no | 3 | 0 | 19 |  |

## Deep history probe (H1, ~6 months ago)

- Returned **0** candles (n/a → n/a). Use MT5/Dukascopy CSV exports in `backtesting/data/` for 2+ year backtesting.
## Alignment & notes

- **Authentication:** `biquote.io` public OHLC and tick endpoints require no API key. Setting `BIQUOTE_API_KEY` (or `Biquote_api_key`) sends an optional `X-Api-Key` header.
- **Open-candle filtering:** Biquote marks the currently forming bar with `isOpen: true` (mapped to `complete: false` and dropped before analysis).
- **Spread:** `M1` and `M5` attach live `ask - bid` spread from `GET /api/{symbol}` (cached 15 s, falls back to `DEFAULT_SPREAD` on failure).
- **HTF alignment:** `H4` (`00/04/08/12/16/20 UTC`) and `D1` (`00:00 UTC`) are UTC-aligned rather than `17:00` New York rollover aligned. Because `H1` only retains ~168 bars (~7 days), direct `H4` (180 bars) and `D1` (499 bars) are fetched rather than aggregating from `H1`.
