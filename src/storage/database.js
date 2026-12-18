'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getLogger } = require('../utils/logger');

const log = getLogger('database');
const OPEN_STATUSES = ['ACTIVE', 'TRIGGERED', 'TP1_HIT', 'TP2_HIT'];

let sqlModulePromise = null;

function loadSqlJs() {
  if (!sqlModulePromise) {
    const initSqlJs = require('sql.js');
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    sqlModulePromise = initSqlJs({ locateFile: () => wasmPath });
  }
  return sqlModulePromise;
}

function normParams(params) {
  return params.map((v) => (v === undefined ? null : v));
}

function tryCheckpointLegacyWal(resolved) {
  const wal = `${resolved}-wal`;
  if (!fs.existsSync(wal) || fs.statSync(wal).size === 0) return;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const legacy = new DatabaseSync(resolved);
    try {
      legacy.exec('PRAGMA busy_timeout = 2000; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    } finally {
      legacy.close();
    }
  } catch (err) {
    log.warn(
      { dbPath: resolved, err: err.message },
      'Found legacy SQLite -wal file; sql.js does not read -wal files. Checkpoint or remove -wal/-shm if migrating from Node 22+.'
    );
  }
}

function writeAtomic(resolved, bytes) {
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(bytes));
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, resolved);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < 3) continue;
      fs.copyFileSync(tmp, resolved);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return;
    }
  }
}

/**
 * SQLite persistence layer backed by `sql.js` (pure JS + WebAssembly SQLite 3).
 * Works on Node.js >= 18 (including Node 19) with zero native C++ build tools.
 * Persists atomically to disk on commit using a temp-file rename.
 */
class Database {
  static async open(dbPath = ':memory:') {
    const SQL = await loadSqlJs();
    let raw;
    if (dbPath !== ':memory:') {
      const resolved = path.resolve(dbPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (fs.existsSync(resolved)) {
        tryCheckpointLegacyWal(resolved);
        const u8 = new Uint8Array(fs.readFileSync(resolved));
        if (u8.length >= 20 && (u8[18] === 2 || u8[19] === 2)) {
          u8[18] = 1;
          u8[19] = 1;
        }
        raw = new SQL.Database(u8);
      } else {
        raw = new SQL.Database();
      }
    } else {
      raw = new SQL.Database();
    }
    return new Database(dbPath, raw);
  }

  constructor(dbPath, raw) {
    if (!raw) {
      throw new Error('Use "await Database.open(dbPath)" to initialize the database.');
    }
    this.dbPath = dbPath;
    this.raw = raw;
    this.closed = false;
    this.dirty = false;
    this.txDepth = 0;

    const markDirty = () => {
      this.dirty = true;
      if (this.txDepth === 0) this.persist();
    };

    // Thin compatibility wrapper matching better-sqlite3 / node:sqlite style.
    this.db = {
      exec: (sql) => {
        this.raw.exec(sql);
      },
      prepare: (sql) => ({
        get: (...params) => {
          const stmt = this.raw.prepare(sql);
          try {
            if (params.length) stmt.bind(normParams(params));
            return stmt.step() ? stmt.getAsObject() : undefined;
          } finally {
            stmt.free();
          }
        },
        all: (...params) => {
          const stmt = this.raw.prepare(sql);
          try {
            if (params.length) stmt.bind(normParams(params));
            const rows = [];
            while (stmt.step()) rows.push(stmt.getAsObject());
            return rows;
          } finally {
            stmt.free();
          }
        },
        run: (...params) => {
          const stmt = this.raw.prepare(sql);
          try {
            stmt.run(params.length ? normParams(params) : undefined);
            const changes = this.raw.getRowsModified();
            const res = this.raw.exec('SELECT last_insert_rowid()');
            const lastInsertRowid = res.length && res[0].values.length ? res[0].values[0][0] : 0;
            markDirty();
            return { changes, lastInsertRowid };
          } finally {
            stmt.free();
          }
        },
      }),
    };

    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    if (this.dbPath !== ':memory:' && !fs.existsSync(path.resolve(this.dbPath))) {
      this.dirty = true;
      this.persist();
    }
  }

  persist() {
    if (this.dbPath === ':memory:' || this.closed || !this.dirty) return;
    writeAtomic(path.resolve(this.dbPath), this.raw.export());
    this.dirty = false;
  }

  close() {
    if (this.closed) return;
    try {
      this.persist();
    } finally {
      this.closed = true;
      this.raw.close();
    }
  }

  ping() {
    const row = this.db.prepare('SELECT 1 AS ok').get();
    return row?.ok === 1;
  }

  migrate() {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);');
    const dir = path.join(__dirname, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const applied = new Set(this.db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      this.transaction(() => {
        this.raw.exec(sql);
        this.db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(file, Date.now());
      });
    }
  }

  transaction(fn) {
    const isOuter = this.txDepth === 0;
    const sp = `sp_${this.txDepth}`;
    this.txDepth++;
    try {
      this.raw.exec(isOuter ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
      const res = fn();
      this.raw.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      if (isOuter && this.dirty) this.persist();
      return res;
    } catch (err) {
      try {
        this.raw.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
      } catch {
        // ignore rollback error
      }
      if (isOuter) this.dirty = false;
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  // ---- bot_state ----
  getState(key) {
    const row = this.db.prepare('SELECT value FROM bot_state WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  setState(key, value, now = Date.now()) {
    this.db
      .prepare('INSERT INTO bot_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(key, String(value), now);
  }

  // ---- candles ----
  upsertCandles(symbol, tf, candles) {
    if (!candles.length) return;
    const stmt = this.db.prepare(
      'INSERT INTO candles (symbol, tf, open_time, open, high, low, close, volume, spread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(symbol, tf, open_time) DO UPDATE SET open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close, volume=excluded.volume, spread=excluded.spread'
    );
    this.transaction(() => {
      for (const c of candles) {
        stmt.run(symbol, tf, c.time, c.open, c.high, c.low, c.close, c.volume ?? 0, c.spread ?? null);
      }
    });
  }

  getCandles(symbol, tf, limit = 400) {
    const rows = this.db
      .prepare('SELECT open_time AS time, open, high, low, close, volume, spread FROM candles WHERE symbol = ? AND tf = ? ORDER BY open_time DESC LIMIT ?')
      .all(symbol, tf, limit);
    return rows.reverse().map((r) => ({ ...r, complete: true }));
  }

  getCandlesSince(symbol, tf, afterOpenTime) {
    return this.db
      .prepare('SELECT open_time AS time, open, high, low, close, volume, spread FROM candles WHERE symbol = ? AND tf = ? AND open_time > ? ORDER BY open_time ASC')
      .all(symbol, tf, afterOpenTime)
      .map((r) => ({ ...r, complete: true }));
  }

  // ---- setups & setup_events ----
  recordSetup({ strategy, symbol, direction = null, session = null, state, noTradeReason = null, evaluatedAt, trace = [], meta = null }) {
    return this.transaction(() => {
      const info = this.db
        .prepare('INSERT INTO setups (strategy, symbol, direction, session, state, no_trade_reason, evaluated_at, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(strategy, symbol, direction, session, state, noTradeReason, evaluatedAt, meta ? JSON.stringify(meta) : null);
      const setupId = Number(info.lastInsertRowid);
      const evStmt = this.db.prepare('INSERT INTO setup_events (setup_id, seq, state, reason, meta_json) VALUES (?, ?, ?, ?, ?)');
      trace.forEach((t, i) => {
        const { state: st, reason, ...rest } = t;
        evStmt.run(setupId, i, st, reason, Object.keys(rest).length ? JSON.stringify(rest) : null);
      });
      return setupId;
    });
  }

  // ---- signals ----
  hasFingerprint(fingerprint) {
    return Boolean(this.db.prepare('SELECT 1 FROM signals WHERE fingerprint = ?').get(fingerprint));
  }

  countSignalsInWindow(windowKey) {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM signals WHERE window_key = ?').get(windowKey);
    return row?.c || 0;
  }

  getOpenSignals() {
    const placeholders = OPEN_STATUSES.map(() => '?').join(',');
    return this.db
      .prepare(`SELECT * FROM signals WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...OPEN_STATUSES)
      .map(mapSignalRow);
  }

  getSignal(id) {
    const row = this.db.prepare('SELECT * FROM signals WHERE id = ?').get(id);
    return row ? mapSignalRow(row) : null;
  }

  listSignals(limit = 50, { concept = null } = {}) {
    if (concept === 'SMC') {
      return this.db.prepare("SELECT * FROM signals WHERE strategy = 'SMC_CONTINUATION' ORDER BY created_at DESC LIMIT ?").all(limit).map(mapSignalRow);
    }
    if (concept === 'ICT') {
      return this.db.prepare("SELECT * FROM signals WHERE strategy != 'SMC_CONTINUATION' ORDER BY created_at DESC LIMIT ?").all(limit).map(mapSignalRow);
    }
    return this.db.prepare('SELECT * FROM signals ORDER BY created_at DESC LIMIT ?').all(limit).map(mapSignalRow);
  }

  insertSignal(s) {
    this.db
      .prepare(`
        INSERT INTO signals (
          id, fingerprint, strategy, strategy_label, symbol, direction, timeframe,
          session, session_label, session_start_ms, session_end_ms, trading_day, window_key,
          bias, bias_strength, zone_type, zone_top, zone_bottom, proximal, entry_ref, spread,
          sl, effective_sl, risk_dist, tp1, tp2, tp3, rr1, rr2, rr3,
          tp1_label, tp2_label, tp3_label, partials_json, move_sl_to_be, risk_percent,
          dol_label, dol_price, sweep_label, sweep_time, sweep_extreme, mss_time,
          score, quality, score_breakdown_json, checklist_json, news_warning,
          status, tp1_hit, tp2_hit, tp3_hit, realized_r, telegram_message_id,
          created_at, triggered_at, expires_at, closed_at, close_reason
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
      `)
      .run(
        s.id, s.fingerprint, s.strategy, s.strategyLabel, s.symbol, s.direction, s.timeframe,
        s.session, s.sessionLabel, s.sessionStartMs, s.sessionEndMs, s.tradingDay, s.windowKey,
        s.bias, s.biasStrength, s.zoneType, s.zoneTop, s.zoneBottom, s.proximal, s.entryRef, s.spread,
        s.sl, s.effectiveSl, s.riskDist, s.tp1, s.tp2 ?? null, s.tp3 ?? null, s.rr1, s.rr2 ?? null, s.rr3 ?? null,
        s.tp1Label ?? null, s.tp2Label ?? null, s.tp3Label ?? null, JSON.stringify(s.partials), s.moveSlToBeAfterTP1 ? 1 : 0, s.riskPercent,
        s.dolLabel ?? null, s.dolPrice ?? null, s.sweepLabel ?? null, s.sweepTime ?? null, s.sweepExtreme ?? null, s.mssTime ?? null,
        s.score, s.quality, JSON.stringify(s.scoreBreakdown || {}), JSON.stringify(s.checklist || []), s.newsWarning ? 1 : 0,
        s.status, s.tp1Hit ? 1 : 0, s.tp2Hit ? 1 : 0, s.tp3Hit ? 1 : 0, s.realizedR ?? null, s.telegramMessageId ?? null,
        s.createdAt, s.triggeredAt ?? null, s.expiresAt, s.closedAt ?? null, s.closeReason ?? null
      );
  }

  updateSignalState(id, patch) {
    // Safety invariant: never widen SL after publication.
    if (patch.effectiveSl != null) {
      const cur = this.getSignal(id);
      if (cur) {
        if (cur.direction === 'BUY' && patch.effectiveSl < cur.effectiveSl) {
          throw new Error(`Refused to widen BUY stop loss for ${id}`);
        }
        if (cur.direction === 'SELL' && patch.effectiveSl > cur.effectiveSl) {
          throw new Error(`Refused to widen SELL stop loss for ${id}`);
        }
      }
    }
    const cols = [];
    const vals = [];
    const map = {
      status: 'status',
      effectiveSl: 'effective_sl',
      tp1Hit: 'tp1_hit',
      tp2Hit: 'tp2_hit',
      tp3Hit: 'tp3_hit',
      realizedR: 'realized_r',
      triggeredAt: 'triggered_at',
      closedAt: 'closed_at',
      closeReason: 'close_reason',
    };
    for (const [k, col] of Object.entries(map)) {
      if (patch[k] !== undefined) {
        cols.push(`${col} = ?`);
        vals.push(typeof patch[k] === 'boolean' ? (patch[k] ? 1 : 0) : patch[k]);
      }
    }
    if (!cols.length) return;
    vals.push(id);
    this.db.prepare(`UPDATE signals SET ${cols.join(', ')} WHERE id = ?`).run(...vals);
  }

  setSignalTelegramMessageId(id, messageId) {
    this.db.prepare('UPDATE signals SET telegram_message_id = ? WHERE id = ?').run(messageId, id);
  }

  // ---- signal_events ----
  /** Inserts event; returns true if inserted, false if already existed (idempotent). */
  insertSignalEvent({ signalId, eventType, eventTime, price = null, realizedR = null, reason = null }) {
    const info = this.db
      .prepare('INSERT OR IGNORE INTO signal_events (signal_id, event_type, event_time, price, realized_r, reason) VALUES (?, ?, ?, ?, ?, ?)')
      .run(signalId, eventType, eventTime, price, realizedR, reason);
    return info.changes > 0;
  }

  getSignalEvents(signalId) {
    return this.db
      .prepare('SELECT * FROM signal_events WHERE signal_id = ? ORDER BY id ASC')
      .all(signalId)
      .map((r) => ({
        id: r.id,
        signalId: r.signal_id,
        eventType: r.event_type,
        eventTime: r.event_time,
        price: r.price,
        realizedR: r.realized_r,
        reason: r.reason,
      }));
  }

  // ---- outbox ----
  enqueueOutbox({ signalId = null, eventType, text, isReply = false, replyToMessageId = null, now = Date.now() }) {
    const info = this.db
      .prepare('INSERT OR IGNORE INTO outbox (signal_id, event_type, text, is_reply, reply_to_message_id, status, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, \'PENDING\', 0, ?, ?)')
      .run(signalId, eventType, text, isReply ? 1 : 0, replyToMessageId, now, now);
    return info.changes > 0;
  }

  listDueOutbox(now = Date.now(), limit = 25) {
    return this.db
      .prepare("SELECT * FROM outbox WHERE status = 'PENDING' AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?")
      .all(now, limit);
  }

  markOutboxSent(id, telegramMessageId, now = Date.now()) {
    this.db
      .prepare("UPDATE outbox SET status = 'SENT', sent_at = ?, telegram_message_id = ?, attempts = attempts + 1 WHERE id = ?")
      .run(now, telegramMessageId ?? null, id);
  }

  markOutboxFailed(id, { attempts, status, nextAttemptAt, lastError }) {
    this.db
      .prepare('UPDATE outbox SET attempts = ?, status = ?, next_attempt_at = ?, last_error = ? WHERE id = ?')
      .run(attempts, status, nextAttemptAt, String(lastError || '').slice(0, 500), id);
  }

  countOutboxByStatus() {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS c FROM outbox GROUP BY status').all();
    const out = { PENDING: 0, SENT: 0, FAILED: 0 };
    for (const r of rows) out[r.status] = r.c;
    return out;
  }

  // ---- daily_stats ----
  getDailyStats(tradingDay) {
    const r = this.db.prepare('SELECT * FROM daily_stats WHERE trading_day = ?').get(tradingDay);
    if (!r) return { tradingDay, signalCount: 0, realizedR: 0, wins: 0, losses: 0, lossStopped: false, lastStopAt: null };
    return {
      tradingDay: r.trading_day,
      signalCount: r.signal_count,
      realizedR: r.realized_r,
      wins: r.wins,
      losses: r.losses,
      lossStopped: Boolean(r.loss_stopped),
      lastStopAt: r.last_stop_at,
    };
  }

  getLastStopAt() {
    const r = this.db.prepare('SELECT MAX(last_stop_at) AS t FROM daily_stats').get();
    return r?.t || null;
  }

  incrementDailySignal(tradingDay, now = Date.now()) {
    this.db
      .prepare('INSERT INTO daily_stats (trading_day, signal_count, updated_at) VALUES (?, 1, ?) ON CONFLICT(trading_day) DO UPDATE SET signal_count = signal_count + 1, updated_at = excluded.updated_at')
      .run(tradingDay, now);
  }

  recordDailyOutcome(tradingDay, { deltaR, isStop = false, eventTime, dailyLossStopR = -2 }) {
    this.transaction(() => {
      const cur = this.getDailyStats(tradingDay);
      const nextR = Number((cur.realizedR + deltaR).toFixed(3));
      const wins = cur.wins + (deltaR > 0 ? 1 : 0);
      const losses = cur.losses + (deltaR < 0 ? 1 : 0);
      const stopped = cur.lossStopped || nextR <= dailyLossStopR ? 1 : 0;
      const lastStop = isStop ? Math.max(cur.lastStopAt || 0, eventTime) : cur.lastStopAt;
      this.db
        .prepare(`
          INSERT INTO daily_stats (trading_day, signal_count, realized_r, wins, losses, loss_stopped, last_stop_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(trading_day) DO UPDATE SET
            realized_r = excluded.realized_r,
            wins = excluded.wins,
            losses = excluded.losses,
            loss_stopped = excluded.loss_stopped,
            last_stop_at = excluded.last_stop_at,
            updated_at = excluded.updated_at
        `)
        .run(tradingDay, cur.signalCount, nextR, wins, losses, stopped, lastStop, eventTime);
    });
  }

  // ---- pool & PD array snapshots (diagnostic / restart visibility) ----
  savePoolsSnapshot(symbol, pools, now = Date.now()) {
    const stmt = this.db.prepare(
      'INSERT INTO liquidity_pools (id, symbol, side, source, label, tf, price, formed_at, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at'
    );
    this.transaction(() => {
      for (const p of pools.slice(-150)) {
        stmt.run(p.id, symbol, p.side, p.source, p.label, p.tf, p.price, p.formedAt, p.state, now);
      }
    });
  }

  savePDArraysSnapshot(symbol, zones, now = Date.now()) {
    const stmt = this.db.prepare(
      'INSERT INTO pd_arrays (id, symbol, type, direction, tf, top, bottom, origin_time, confirmed_at, state, fill_pct, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, fill_pct=excluded.fill_pct, updated_at=excluded.updated_at'
    );
    this.transaction(() => {
      for (const z of zones.slice(-150)) {
        stmt.run(z.id, symbol, z.type, z.direction, z.tf, z.top, z.bottom, z.originTime, z.confirmedAt, z.state, z.fillPct ?? 0, now);
      }
    });
  }

  // ---- performance summary ----
  getSummaryStats() {
    const all = this.db.prepare('SELECT * FROM signals').all().map(mapSignalRow);
    const closed = all.filter((s) => s.realizedR != null && ['COMPLETED', 'STOPPED', 'CLOSED_BE', 'EXPIRED'].includes(s.status) && s.triggeredAt != null);
    const totalR = closed.reduce((a, s) => a + s.realizedR, 0);
    const wins = closed.filter((s) => s.realizedR > 0).length;
    const losses = closed.filter((s) => s.realizedR < 0).length;
    const byStatus = {};
    for (const s of all) byStatus[s.status] = (byStatus[s.status] || 0) + 1;
    const summarize = (list) => {
      const c = list.filter((s) => s.realizedR != null && ['COMPLETED', 'STOPPED', 'CLOSED_BE', 'EXPIRED'].includes(s.status) && s.triggeredAt != null);
      const r = c.reduce((a, s) => a + s.realizedR, 0);
      const w = c.filter((s) => s.realizedR > 0).length;
      const l = c.filter((s) => s.realizedR < 0).length;
      return {
        totalSignals: list.length,
        closedTriggered: c.length,
        wins: w,
        losses: l,
        winRate: c.length ? Number(((w / c.length) * 100).toFixed(2)) : 0,
        totalR: Number(r.toFixed(3)),
      };
    };
    const ictList = all.filter((s) => s.strategy !== 'SMC_CONTINUATION');
    const smcList = all.filter((s) => s.strategy === 'SMC_CONTINUATION');
    return {
      totalSignals: all.length,
      openSignals: this.getOpenSignals().length,
      closedTriggered: closed.length,
      wins,
      losses,
      breakeven: closed.length - wins - losses,
      winRate: closed.length ? Number(((wins / closed.length) * 100).toFixed(2)) : 0,
      totalR: Number(totalR.toFixed(3)),
      expectancyR: closed.length ? Number((totalR / closed.length).toFixed(3)) : 0,
      tp1Hits: all.filter((s) => s.tp1Hit).length,
      tp2Hits: all.filter((s) => s.tp2Hit).length,
      tp3Hits: all.filter((s) => s.tp3Hit).length,
      byStatus,
      byConcept: { ICT: summarize(ictList), SMC: summarize(smcList) },
      outbox: this.countOutboxByStatus(),
    };
  }
}

function mapSignalRow(r) {
  return {
    id: r.id,
    fingerprint: r.fingerprint,
    strategy: r.strategy,
    strategyLabel: r.strategy_label,
    symbol: r.symbol,
    direction: r.direction,
    timeframe: r.timeframe,
    session: r.session,
    sessionLabel: r.session_label,
    sessionStartMs: r.session_start_ms,
    sessionEndMs: r.session_end_ms,
    tradingDay: r.trading_day,
    windowKey: r.window_key,
    bias: r.bias,
    biasStrength: r.bias_strength,
    zoneType: r.zone_type,
    zoneTop: r.zone_top,
    zoneBottom: r.zone_bottom,
    proximal: r.proximal,
    entryRef: r.entry_ref,
    spread: r.spread,
    sl: r.sl,
    effectiveSl: r.effective_sl,
    riskDist: r.risk_dist,
    tp1: r.tp1,
    tp2: r.tp2,
    tp3: r.tp3,
    rr1: r.rr1,
    rr2: r.rr2,
    rr3: r.rr3,
    tp1Label: r.tp1_label,
    tp2Label: r.tp2_label,
    tp3Label: r.tp3_label,
    partials: JSON.parse(r.partials_json),
    moveSlToBeAfterTP1: Boolean(r.move_sl_to_be),
    riskPercent: r.risk_percent,
    dolLabel: r.dol_label,
    dolPrice: r.dol_price,
    sweepLabel: r.sweep_label,
    sweepTime: r.sweep_time,
    sweepExtreme: r.sweep_extreme,
    mssTime: r.mss_time,
    score: r.score,
    quality: r.quality,
    scoreBreakdown: r.score_breakdown_json ? JSON.parse(r.score_breakdown_json) : {},
    checklist: JSON.parse(r.checklist_json),
    newsWarning: Boolean(r.news_warning),
    status: r.status,
    tp1Hit: Boolean(r.tp1_hit),
    tp2Hit: Boolean(r.tp2_hit),
    tp3Hit: Boolean(r.tp3_hit),
    realizedR: r.realized_r,
    telegramMessageId: r.telegram_message_id,
    createdAt: r.created_at,
    triggeredAt: r.triggered_at,
    expiresAt: r.expires_at,
    closedAt: r.closed_at,
    closeReason: r.close_reason,
  };
}

module.exports = { Database, OPEN_STATUSES };
