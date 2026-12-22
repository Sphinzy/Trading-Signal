# ICT XAUUSD Automated Telegram Signal Bot — V1.0

An independent, deterministic, **signal-only** automated trading signal bot for **XAUUSD (Gold)** built around ICT (Inner Circle Trader) market-delivery concepts. It monitors multi-timeframe market data (`D1`, `H4`, `M15`, `M5`, and `M1` for tracking), evaluates setups strictly on **completed candles**, persists signal lifecycles in SQLite, and publishes BUY/SELL alerts and lifecycle updates to Telegram.

> **Important:**
> - **Signal-only.** This bot does **not** execute orders via MT5 or any broker.
> - **No profitability claims.** Quality scores are rule-based checklist ratings, not win probabilities. Validate on 2+ years of real historical data (≥ 100 closed trades) and run at least 2 weeks in `DRY_RUN=true` before posting to a live channel.
> - **Methodology PDF:** Place `The Core ICT Trading Methodology — Complete Summary` at `docs/ICT-Methodology.pdf` if you want to cross-check every `[D]`-tagged rule against the original PDF.
> - **Separate credentials:** Use a dedicated Telegram bot/channel and dedicated API key. Never reuse credentials from the legacy SMC bot.

---

## Core Capabilities

- **Multi-timeframe ICT engine (`src/ict/`):** Pure, zero-look-ahead functions shared by live mode and the backtester:
  - Fractal swings with strict confirmation delay (`confirmedAt`), `HH/HL/LH/LL`, significance filter.
  - Close-based `BOS` / `CHoCH` (wick-only breaks are logged and never flip structure), `MSS` (post-sweep CHoCH + displacement), `CISD`, and `Displacement` (single candle or 2–3 bar sequence + FVG).
  - Liquidity pools: `BSL/SSL`, `EQH/EQL`, `PDH/PDL`, `PWH/PWL`, Asian & London session highs/lows, `ERL`, `IRL` (unfilled H4 FVGs/LVs), sweep vs. run (breakout) separation, and `Draw on Liquidity (DOL)`.
  - `H4` and `D1` dealing ranges, Premium/Discount (50% EQ), and `OTE` (`61.8%`, `70.5%`, `78.6%`) measured on confirmed displacement legs.
  - All 8 PD Arrays with lifecycle tracking (`FRESH → MITIGATED → FILLED / INVALIDATED`): `BPR`, `OB`, `FVG`, `IFVG`, `BB`, `MB`, `RB`, `LV`, plus confluence detection.
  - DST-aware `America/New_York` sessions via Luxon (Asian, London Kill Zone, NY AM Kill Zone, Silver Bullet, optional NY PM & Macros).
- **Strategies (`src/strategies/`):**
  - **ICT Complete Entry Model** (primary): 13-step state machine (`IDLE → CONTEXT_OK → IN_WINDOW → SWEPT → MSS → ARMED`), prioritizing `BPR > OB ∩ FVG > FVG > OB` from the displacement leg.
  - **ICT Silver Bullet** (separate, configurable): `10:00–11:00 NY`, one trade per window, first displacement-created FVG aligned with HTF bias and DOL.
  - Planned V1.1 models (`CRT`, `Unicorn`, `Turtle Soup`, `MMXM`) are documented in [docs/v1.1-planned-models.md](docs/v1.1-planned-models.md) and disabled in V1.0.
- **Deterministic Validation & Risk (`src/signals/`, `src/risk/`):**
  - Gates `G1–G13` + 0–100 checklist quality score (`High ≥ 75`, `Medium 60–74`, below `60` blocked).
  - Conservative RR measured from the **proximal edge including spread** (never overstated); minimum `2:1` at `TP1` by default (configurable to `FINAL`).
  - Structural stop loss beyond the sweep extreme (`max(spread, 0.1 × ATR(M5))` buffer); SL is **never widened** (enforced at the database layer too) and moves to break-even after `TP1` by default.
  - Logical liquidity TP ladder (`TP1`, `TP2`, optional `TP3 = DOL`) with configurable partial closes (`50% / 30% / 20%`).
  - Daily limits: max 2 signals/day, max 1/window, `-2R` daily loss stop, 60-min post-stop cooldown, Sunday open block, Friday 12:00 NY cutoff, configured holidays, and JSON-backed high-impact USD news blackout filter (`fail-closed` by default).
- **Persistence, Deduplication & Recovery (`src/storage/`, `src/telegram/`):**
  - Pure file-based JSON storage (`data/signals.json` and `data/state.json` — no SQLite/database required) with atomic temp-file writes and rollback on failed transactions.
  - Deterministic SHA-1 setup `fingerprint` (`UNIQUE`) and `signal_events` / `outbox` `(signal_id, event_type)` `UNIQUE` constraints prevent duplicates across crashes and restarts.
  - Outbox dispatcher replies to the original Telegram message and marks rows `SENT` only after Telegram returns `ok: true`.
  - Restart recovery replays missed completed `M1` (or `M5`) candles in chronological order without re-sending previous notifications.
- **Backtesting (`backtesting/`):** Bar-by-bar replay reusing the exact live engine, spread + slippage modeling, chronological 70/30 In-Sample / Out-of-Sample split, full metrics, and CSV/Markdown exports.

---

## Requirements

- **Node.js `>= 18.13.0`** (compatible with Node 19 hosts; Node 20/22/24 LTS is still recommended for security updates since Node 19 is EOL).
- npm `>= 10`.
- A persistent filesystem (e.g., Ubuntu 22.04/24.04 VPS or Docker with a persistent volume) for SQLite.

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure environment (do NOT commit .env)
cp .env.example .env
# Edit .env with dedicated TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, and WEBHOOK_SECRET.
# DATA_PROVIDER defaults to biquote (biquote.io public OHLC needs no API key; set BIQUOTE_API_KEY only if required).
# Leave DRY_RUN=true while testing.

# 3. Run the automated test suite
npm test

# 4. Verify your data provider & supported timeframes (writes docs/data-provider-findings.md)
npm run check:provider -- --write

# 5. Start the bot (DRY_RUN logs messages instead of sending to Telegram)
npm start
```

### Environment Variables (`.env.example`)

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | No | `3000` | HTTP health/admin port (`SERVER_PORT` also honored) |
| `ENABLE_ICT` | No | `true` | Run the ICT engine (`[ICT]` Telegram tag) |
| `ENABLE_SMC` | No | `true` | Run the SMC Continuation engine (`[SMC]` Telegram tag; merged as `[ICT + SMC]` when both agree) |
| `ENTRY_TIMEFRAME` | No | `M5` | Enforced to `M5` only (`M1` is reserved for open-signal SL/TP tracking and never generates entries) |
| `CHECK_INTERVAL_MINUTES` | No | `1` | Market monitoring interval (`1`–`5` min). Default `1` refreshes `H4`, `H1`, `M15`, `M5` and logs status every 60 seconds; entry confirmation executes once per completed `M5` candle. |
| `HEARTBEAT_ENABLED` | No | `false` | Send periodic `XAUUSD BOT STATUS` heartbeat messages to Telegram |
| `HEARTBEAT_INTERVAL_MINUTES` | No | `60` | Heartbeat frequency in minutes (`1`–`1440`) |
| `HEARTBEAT_SEND_ON_START` | No | `false` | Send a heartbeat on the first completed scan after startup |
| `TELEGRAM_BOT_TOKEN` | When `DRY_RUN=false` | — | Dedicated Telegram bot token |
| `TELEGRAM_CHAT_ID` | When `DRY_RUN=false` | — | Target channel/chat ID |
| `WEBHOOK_SECRET` | Recommended | — | Shared secret for `x-admin-secret` header on `/stats`, `/signals`, `/admin/*` |
| `DATA_PROVIDER` | No | `biquote` | `biquote` \| `tickfeed` \| `csv` \| `mock` |
| `BIQUOTE_API_KEY` | No (optional) | — | Optional Biquote API key (sent as `X-Api-Key` if set; `Biquote_api_key` also accepted). Public `biquote.io` OHLC needs no key. |
| `BIQUOTE_BASE_URL` | No | `https://biquote.io` | Biquote base URL |
| `TICKFEED_API_KEY` | When `tickfeed` | — | Dedicated TickFeed API key (`X-API-Key` header) |
| `TICKFEED_BASE_URL` | No | `https://api.tickfeed.pro/v1` | TickFeed base URL |
| `SYMBOL` | No | `XAUUSD` | Normalized display/internal symbol |
| `PROVIDER_SYMBOL` | No | `XAUUSD` | Broker/provider symbol (e.g. `XAUUSDm`) |
| `PRICE_DECIMALS` | No | `2` | Decimal rounding precision |
| `POINT_SIZE` | No | `0.01` | Converts `spread_points` to USD |
| `DEFAULT_SPREAD` | No | `0.30` | Fallback spread in USD when provider omits it |
| `DISPLAY_TIMEZONE` | No | `Asia/Bangkok` | Secondary timezone displayed alongside New York time |
| `DATA_DIR` | No | `./data` | Folder holding `signals.json` and `state.json` (legacy `DB_PATH` also accepted) |
| `DRY_RUN` | No | `true` | `true` logs Telegram payloads instead of sending |
| `RISK_PERCENT` | No | `0.5` | Reference risk % shown in messages (max `1.0`) |
| `NEWS_FILE` | No | `./config/news-blackouts.json` | High-impact USD news schedule |
| `NEWS_FAIL_MODE` | No | `closed` | `closed` blocks signals if file is missing; `open` allows with warning |
| `CONFIG_FILE` | No | — | Optional JSON file overriding values in `src/config/defaults.js` |

### Market Data Aggregation Note

See [docs/data-provider-findings.md](docs/data-provider-findings.md). If `npm run check:provider` shows that `H4` or `D1` are unavailable or do not align with the `17:00` New York rollover, pass a `CONFIG_FILE` with:

```json
{
  "data": {
    "sources": {
      "H4": { "aggregate": "H1" },
      "D1": { "aggregate": "H1" }
    }
  }
}
```

### News Filter

Maintain upcoming high-impact USD events (NFP, CPI, FOMC, PPI, Retail Sales) in [config/news-blackouts.json](config/news-blackouts.json) using UTC ISO timestamps. With `NEWS_FAIL_MODE=closed`, a missing or malformed file safely pauses new signals.

---

## HTTP Endpoints

- `GET /` — quick status JSON (compatible with legacy SMC uptime checks).
- `GET /status` — current `XAUUSD BOT STATUS` snapshot (`overallBias`, `h4Trend`, `h1Trend`, `m15Liquidity`, `m5Entry`, `lastScanAt`, `nextScanAt`).
- `GET /health` — liveness, enabled concepts (`ict`/`smc`), uptime, market-closed flag, heartbeat config, and candle freshness ages per timeframe.
- `GET /ready` — `200` when storage is healthy and at least one enabled engine's feeds are fresh (or the market is closed); `503` otherwise.
- `GET /stats` — performance summary including `byConcept` (`ICT` / `SMC` / `ICT_SMC`) breakdown (requires header `x-admin-secret: <WEBHOOK_SECRET>`).
- `GET /signals?limit=25&concept=ICT|SMC|ICT_SMC` — recent signals and lifecycle events (requires `x-admin-secret`).
- `POST /admin/test-telegram` — sends a connectivity check showing `ICT` and `SMC` status (requires `x-admin-secret`).
- `POST /test-telegram/:secret` — same connectivity test using the path secret (compatible with legacy SMC route).
- `POST /tv-webhook/:secret` — TradingView webhook forwarding alerts tagged `[SMC • WEBHOOK]`.

Protected endpoints return `503` if `WEBHOOK_SECRET` is not set and use constant-time comparison.

---

## Backtesting

Place historical CSV files in `backtesting/data/` named `XAUUSD_M5.csv` (and optionally `XAUUSD_M1.csv`, `XAUUSD_M15.csv`, `XAUUSD_H4.csv`, `XAUUSD_D1.csv`). Missing higher timeframes are automatically aggregated on the 17:00 NY rollover.

Supported CSV layouts:
1. Standard header: `time,open,high,low,close,volume,spread` (ISO 8601 or Unix epoch).
2. MetaTrader 5 tab/comma export: `<DATE> <TIME> <OPEN> <HIGH> <LOW> <CLOSE> <TICKVOL> <VOL> <SPREAD>`. Pass `--tz` matching your broker's server timezone (e.g. `Europe/Athens` for GMT+2/+3).

```bash
# Run on real historical data (recommended: 2+ years of M1/M5 to reach >= 100 trades)
node backtesting/run-backtest.js --data ./backtesting/data --symbol XAUUSD --tz UTC --split 0.7 --spread 0.30 --slippage 0.05

# Quick synthetic pipeline check (NOT real market performance)
node backtesting/run-backtest.js --sample --slippage 0
```

Outputs are written to `backtesting/reports/<YYYY-MM-DD>/`:
- `report.md` (IS/OOS summary, TP rates, by session, by strategy, NO_TRADE histogram, and sample-size warning)
- `trades.csv` (git-ignored)
- `equity.csv` (git-ignored)

---

## Example Telegram Messages

> Prices below are formatting illustrations only, not trade recommendations.

**ICT BUY Signal:**
```text
🟢 [ICT] BUY SIGNAL — XAUUSD
🆔 XAU-20261216-LKZ-B-7F3A

📊 Strategy: ICT Complete Entry Model
⏰ Session: London Kill Zone (02:00–05:00 NY)
🕒 16 Dec 2026 03:15 NY | 15:15 Bangkok

Entry Zone: 2341.40 – 2341.80 (BPR, M5)
Stop Loss: 2338.55

Take Profit:
• TP1: 2349.25 (H4 IRL LV) — RR 2.1:1 — close 50%, SL → BE
• TP2: 2362.00 (Asian High) — RR 5.7:1 — close 30%
• TP3: 2385.00 (PDH) — RR 12.3:1 — close 20%
RR measured conservatively from 2342.05 (proximal edge incl. spread); risk 3.50.

ICT Confirmation:
✅ Bullish HTF Bias (D1 + H4)
✅ SSL Sweep (Asian Low 2338.80)
✅ Bullish MSS / CHoCH (M5)
✅ Displacement (3.2× ATR)
✅ Bullish BPR (M5)
✅ Discount Zone (H4 44%) · OTE
✅ CISD confirmed on leg
✅ Clear Draw on Liquidity (PDH)

Signal Quality: High (82/100)*
Risk reference: 0.5% (informational only)
Status: ACTIVE — awaiting entry

*Rule-based checklist score, not a probability of winning. Signals are informational only; no automatic execution.
```

**ICT SELL Signal:**
```text
🔴 [ICT] SELL SIGNAL — XAUUSD
🆔 XAU-20261216-NYA-S-91C2

📊 Strategy: ICT Complete Entry Model
⏰ Session: New York AM Kill Zone (07:00–10:00 NY)
🕒 16 Dec 2026 08:40 NY | 20:40 Bangkok

Entry Zone: 2358.60 – 2358.20 (FVG, M5)
Stop Loss: 2361.45

Take Profit:
• TP1: 2350.75 (London Low) — RR 2.1:1 — close 50%, SL → BE
• TP2: 2338.00 (Asian Low) — RR 5.7:1 — close 30%
• TP3: 2315.00 (PDL) — RR 12.3:1 — close 20%
RR measured conservatively from 2357.95 (proximal edge incl. spread); risk 3.50.

Status: ACTIVE — awaiting entry
```

**SMC BUY Signal (separate independent concept):**
```text
🟢 [SMC] BUY SIGNAL — XAUUSD
🆔 SMC-XAU-20261216-B-A1B2

🏷️ Concept: SMC (Smart Money Concepts)
📊 Symbol: XAUUSD
⏱ Timeframe: M5
🕒 16 Dec 2026 03:15 NY | 15:15 Bangkok

━━━━━━━━━━━━━━━━
💰 ENTRY: 2346.80
🛑 STOP LOSS: 2338.80

🎯 TAKE PROFIT
• TP1: 2354.80 (1:1)
• TP2: 2362.80 (2:1)
• TP3: 2370.80 (3:1)
━━━━━━━━━━━━━━━━

📌 Strategy: SMC Continuation
📈 H1 Bias: BULLISH
💧 M15 Sweep: BULLISH_SWEEP
⚡ Confirmation: M5 FVG Retest (Candle Close)

⚠️ Informational signal only. Manage your own risk.
```

**Lifecycle Reply (replied directly to the original signal):**
```text
✅ [ICT] TP1 REACHED — XAUUSD BUY
🆔 XAU-20261216-LKZ-B-7F3A
TP1 2349.25 hit (2.1R) at 16 Dec 2026 04:02 NY | 16:02 Bangkok.
Action: close 50%, move SL to BE (2342.05).
Status: TP1_HIT
```

---

## Linux 24/7 Cloud Deployment

### Option A: `systemd` (Recommended)

```bash
sudo bash scripts/install.sh
sudo nano /etc/ict-bot.env          # add dedicated keys; start with DRY_RUN=true
sudo systemctl start ict-bot
sudo systemctl status ict-bot
curl -s http://127.0.0.1:3000/health
```

Add a nightly SQLite backup cron job:
```cron
15 2 * * * /opt/ict-telegram-signal-bot/scripts/backup-db.sh
```

### Option B: PM2

```bash
pm2 start deploy/ecosystem.config.js
pm2 save
pm2 startup
```

### Option C: Docker Compose

```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

> Always run a **single instance** (`instances: 1`) so SQLite writes and scheduler ticks remain exclusive.

---

## Go-Live Checklist

1. Review `docs/ICT-Methodology.pdf` against `src/config/defaults.js` and `src/ict/`.
2. Run `npm run check:provider -- --write` with a dedicated `TICKFEED_API_KEY` and configure HTF aggregation if needed.
3. Run an out-of-sample backtest on 2+ years of real XAUUSD data (`≥ 100` closed trades) and review expectancy, max drawdown, and per-session stats.
4. Keep `config/news-blackouts.json` updated weekly.
5. Run with `DRY_RUN=true` on your VPS for at least 2 weeks and verify `/health`, `/ready`, logs, and Telegram payloads.
6. Verify one test message via `POST /admin/test-telegram`, then switch `DRY_RUN=false`.
#   T r a d i n g - S i g n a l 
 
 