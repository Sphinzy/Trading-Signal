PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS candles (
  symbol TEXT NOT NULL,
  tf TEXT NOT NULL,
  open_time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  spread REAL,
  PRIMARY KEY (symbol, tf, open_time)
);

CREATE TABLE IF NOT EXISTS setups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT,
  session TEXT,
  state TEXT NOT NULL,
  no_trade_reason TEXT,
  evaluated_at INTEGER NOT NULL,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_setups_eval ON setups (evaluated_at DESC);

CREATE TABLE IF NOT EXISTS setup_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  setup_id INTEGER NOT NULL REFERENCES setups(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  state TEXT NOT NULL,
  reason TEXT NOT NULL,
  meta_json TEXT
);

CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL UNIQUE,
  strategy TEXT NOT NULL,
  strategy_label TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('BUY', 'SELL')),
  timeframe TEXT NOT NULL,
  session TEXT NOT NULL,
  session_label TEXT NOT NULL,
  session_start_ms INTEGER NOT NULL,
  session_end_ms INTEGER NOT NULL,
  trading_day TEXT NOT NULL,
  window_key TEXT NOT NULL,
  bias TEXT NOT NULL,
  bias_strength TEXT NOT NULL,
  zone_type TEXT NOT NULL,
  zone_top REAL NOT NULL,
  zone_bottom REAL NOT NULL,
  proximal REAL NOT NULL,
  entry_ref REAL NOT NULL,
  spread REAL NOT NULL,
  sl REAL NOT NULL,
  effective_sl REAL NOT NULL,
  risk_dist REAL NOT NULL,
  tp1 REAL NOT NULL,
  tp2 REAL,
  tp3 REAL,
  rr1 REAL NOT NULL,
  rr2 REAL,
  rr3 REAL,
  tp1_label TEXT,
  tp2_label TEXT,
  tp3_label TEXT,
  partials_json TEXT NOT NULL,
  move_sl_to_be INTEGER NOT NULL DEFAULT 1,
  risk_percent REAL NOT NULL,
  dol_label TEXT,
  dol_price REAL,
  sweep_label TEXT,
  sweep_time INTEGER,
  sweep_extreme REAL,
  mss_time INTEGER,
  score INTEGER NOT NULL,
  quality TEXT NOT NULL,
  score_breakdown_json TEXT,
  checklist_json TEXT NOT NULL,
  news_warning INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  tp1_hit INTEGER NOT NULL DEFAULT 0,
  tp2_hit INTEGER NOT NULL DEFAULT 0,
  tp3_hit INTEGER NOT NULL DEFAULT 0,
  realized_r REAL,
  telegram_message_id INTEGER,
  created_at INTEGER NOT NULL,
  triggered_at INTEGER,
  expires_at INTEGER NOT NULL,
  closed_at INTEGER,
  close_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_signals_status ON signals (status);
CREATE INDEX IF NOT EXISTS idx_signals_day ON signals (trading_day);
CREATE INDEX IF NOT EXISTS idx_signals_window ON signals (window_key);

CREATE TABLE IF NOT EXISTS signal_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_time INTEGER NOT NULL,
  price REAL,
  realized_r REAL,
  reason TEXT,
  UNIQUE (signal_id, event_type)
);
CREATE INDEX IF NOT EXISTS idx_signal_events_sig ON signal_events (signal_id, id);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id TEXT REFERENCES signals(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  text TEXT NOT NULL,
  is_reply INTEGER NOT NULL DEFAULT 0,
  reply_to_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  sent_at INTEGER,
  telegram_message_id INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (signal_id, event_type)
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS daily_stats (
  trading_day TEXT PRIMARY KEY,
  signal_count INTEGER NOT NULL DEFAULT 0,
  realized_r REAL NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  loss_stopped INTEGER NOT NULL DEFAULT 0,
  last_stop_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS liquidity_pools (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  tf TEXT NOT NULL,
  price REAL NOT NULL,
  formed_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pd_arrays (
  id TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  type TEXT NOT NULL,
  direction TEXT NOT NULL,
  tf TEXT NOT NULL,
  top REAL NOT NULL,
  bottom REAL NOT NULL,
  origin_time INTEGER NOT NULL,
  confirmed_at INTEGER NOT NULL,
  state TEXT NOT NULL,
  fill_pct REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
