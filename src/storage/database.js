'use strict';

const fs = require('node:fs');
const path = require('node:path');

const OPEN_STATUSES = ['ACTIVE', 'TRIGGERED', 'TP1_HIT', 'TP2_HIT'];
const MAX_SETUPS_HISTORY = 500;
const MAX_CANDLES_PER_TF = 450;
const MAX_SENT_OUTBOX = 500;
const MAX_RETAINED_CLOSED_SIGNALS = 500;
const MAX_RETAINED_NON_PENDING_OUTBOX = 500;

function emptySignals() {
  return { nextEventId: 1, nextOutboxId: 1, signals: [], events: [], outbox: [] };
}

function emptyState() {
  return {
    nextSetupId: 1,
    botState: {},
    dailyStats: {},
    setups: [],
    candles: {},
    pools: [],
    pdArrays: [],
  };
}

function clone(obj) {
  return structuredClone(obj);
}

/** Resolves a directory path; accepts `:memory:`, a directory, or a legacy `*.sqlite` file path. */
function resolveDataDir(target) {
  if (!target || target === ':memory:') return ':memory:';
  const resolved = path.resolve(target);
  if (/\.(sqlite|sqlite3|db)$/i.test(resolved)) {
    return path.dirname(resolved);
  }
  return resolved;
}

function readJsonOrDefault(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback();
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return fallback();
  try {
    return { ...fallback(), ...JSON.parse(raw) };
  } catch (err) {
    throw new Error(`Corrupt JSON storage file ${filePath}: ${err.message}`);
  }
}

/** Atomic JSON write (temp file + rename) so a crash mid-write cannot corrupt existing files. */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < 3) continue;
      fs.copyFileSync(tmp, filePath);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return;
    }
  }
}

/**
 * Pure file-based JSON storage (zero database / zero native dependencies).
 * Works on any Node.js >= 18 (including Node 19).
 *
 * Files written inside `dataDir`:
 *   - signals.json : signals, lifecycle events, and Telegram outbox queue
 *   - state.json   : bot cursor state, daily stats, recent NO_TRADE setup audit, cached candles
 */
class Database {
  static async open(dataDir = ':memory:') {
    return new Database(dataDir);
  }

  constructor(dataDir = ':memory:') {
    this.dir = resolveDataDir(dataDir);
    this.dbPath = this.dir; // backwards-compatible alias
    this.memory = this.dir === ':memory:';
    this.signalsFile = this.memory ? null : path.join(this.dir, 'signals.json');
    this.stateFile = this.memory ? null : path.join(this.dir, 'state.json');

    this.closed = false;
    this.txDepth = 0;
    this.dirtySignals = false;
    this.dirtyState = false;

    if (!this.memory) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.signalsData = readJsonOrDefault(this.signalsFile, emptySignals);
      this.stateData = readJsonOrDefault(this.stateFile, emptyState);
      if (!fs.existsSync(this.signalsFile)) writeJsonAtomic(this.signalsFile, this.signalsData);
      if (!fs.existsSync(this.stateFile)) writeJsonAtomic(this.stateFile, this.stateData);
    } else {
      this.signalsData = emptySignals();
      this.stateData = emptyState();
    }
  }

  flush() {
    if (this.memory || this.closed || this.txDepth > 0) return;
    if (this.dirtySignals) {
      writeJsonAtomic(this.signalsFile, this.signalsData);
      this.dirtySignals = false;
    }
    if (this.dirtyState) {
      writeJsonAtomic(this.stateFile, this.stateData);
      this.dirtyState = false;
    }
  }

  touchSignals() {
    this.dirtySignals = true;
    this.flush();
  }

  touchState() {
    this.dirtyState = true;
    this.flush();
  }

  close() {
    if (this.closed) return;
    this.pruneHistory();
    this.flush();
    this.closed = true;
  }

  ping() {
    if (this.closed) return false;
    if (this.memory) return true;
    return fs.existsSync(this.dir);
  }

  /** Atomic in-memory transaction with snapshot rollback on error and single flush on commit. */
  transaction(fn) {
    const isOuter = this.txDepth === 0;
    const snapSignals = isOuter ? clone(this.signalsData) : null;
    const snapState = isOuter ? clone(this.stateData) : null;
    this.txDepth++;
    try {
      const res = fn();
      this.txDepth--;
      if (isOuter) this.flush();
      return res;
    } catch (err) {
      this.txDepth--;
      if (isOuter) {
        this.signalsData = snapSignals;
        this.stateData = snapState;
        this.dirtySignals = false;
        this.dirtyState = false;
      }
      throw err;
    }
  }

  // ---- bot_state ----
  getState(key) {
    const entry = this.stateData.botState[key];
    return entry ? entry.value : null;
  }

  setState(key, value, now = Date.now()) {
    this.stateData.botState[key] = { value: String(value), updatedAt: now };
    this.touchState();
  }

  // ---- candles cache ----
  upsertCandles(symbol, tf, candles) {
    if (!candles || !candles.length) return;
    if (!this.stateData.candles[symbol]) this.stateData.candles[symbol] = {};
    const existing = this.stateData.candles[symbol][tf] || [];
    const byTime = new Map(existing.map((c) => [c.time, c]));
    for (const c of candles) {
      byTime.set(c.time, {
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume ?? 0,
        spread: c.spread ?? null,
      });
    }
    const merged = [...byTime.values()].sort((a, b) => a.time - b.time);
    this.stateData.candles[symbol][tf] = merged.length > MAX_CANDLES_PER_TF ? merged.slice(-MAX_CANDLES_PER_TF) : merged;
    this.touchState();
  }

  getCandles(symbol, tf, limit = 400) {
    const list = this.stateData.candles[symbol]?.[tf] || [];
    return list.slice(-limit).map((c) => ({ ...c, complete: true }));
  }

  getCandlesSince(symbol, tf, afterOpenTime) {
    const list = this.stateData.candles[symbol]?.[tf] || [];
    return list.filter((c) => c.time > afterOpenTime).map((c) => ({ ...c, complete: true }));
  }

  // ---- setups & setup_events ----
  recordSetup({ strategy, symbol, direction = null, session = null, state, noTradeReason = null, evaluatedAt, trace = [], meta = null }) {
    const id = this.stateData.nextSetupId++;
    this.stateData.setups.push({
      id,
      strategy,
      symbol,
      direction,
      session,
      state,
      noTradeReason,
      evaluatedAt,
      meta,
      trace: trace.map((t, seq) => ({ seq, ...t })),
    });
    if (this.stateData.setups.length > MAX_SETUPS_HISTORY) {
      this.stateData.setups = this.stateData.setups.slice(-MAX_SETUPS_HISTORY);
    }
    this.touchState();
    return id;
  }

  // ---- signals ----
  hasFingerprint(fingerprint) {
    return this.signalsData.signals.some((s) => s.fingerprint === fingerprint || s.secondaryFingerprint === fingerprint);
  }

  countSignalsInWindow(windowKey) {
    return this.signalsData.signals.filter((s) => s.windowKey === windowKey).length;
  }

  countSignalsForStrategyDay(tradingDay, strategy) {
    return this.signalsData.signals.filter((s) => s.tradingDay === tradingDay && s.strategy === strategy).length;
  }

  getOpenSignals() {
    return this.signalsData.signals
      .filter((s) => OPEN_STATUSES.includes(s.status))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  getSignal(id) {
    const s = this.signalsData.signals.find((x) => x.id === id);
    return s ? clone(s) : null;
  }

  listSignals(limit = 50, { concept = null } = {}) {
    let list = this.signalsData.signals;
    if (concept === 'SMC') list = list.filter((s) => s.strategy === 'SMC_CONTINUATION' || s.concept === 'ICT_SMC');
    else if (concept === 'ICT') list = list.filter((s) => s.strategy !== 'SMC_CONTINUATION');
    else if (concept === 'ICT_SMC') list = list.filter((s) => s.concept === 'ICT_SMC');
    return [...list]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(clone);
  }

  insertSignal(signal) {
    if (this.hasFingerprint(signal.fingerprint)) {
      throw new Error(`UNIQUE constraint failed: signals.fingerprint (${signal.fingerprint})`);
    }
    if (this.signalsData.signals.some((s) => s.id === signal.id)) {
      throw new Error(`UNIQUE constraint failed: signals.id (${signal.id})`);
    }
    this.signalsData.signals.push(clone(signal));
    this.touchSignals();
  }

  updateSignalState(id, patch) {
    const cur = this.signalsData.signals.find((s) => s.id === id);
    if (!cur) return;

    // Safety invariant: never widen stop loss after publication.
    if (patch.effectiveSl != null) {
      if (cur.direction === 'BUY' && patch.effectiveSl < cur.effectiveSl) {
        throw new Error(`Refused to widen BUY stop loss for ${id}`);
      }
      if (cur.direction === 'SELL' && patch.effectiveSl > cur.effectiveSl) {
        throw new Error(`Refused to widen SELL stop loss for ${id}`);
      }
    }

    const allowed = ['status', 'effectiveSl', 'tp1Hit', 'tp2Hit', 'tp3Hit', 'realizedR', 'triggeredAt', 'closedAt', 'closeReason'];
    let changed = false;
    for (const k of allowed) {
      if (patch[k] !== undefined && cur[k] !== patch[k]) {
        cur[k] = patch[k];
        changed = true;
      }
    }
    if (changed) this.touchSignals();
  }

  setSignalTelegramMessageId(id, messageId) {
    const cur = this.signalsData.signals.find((s) => s.id === id);
    if (!cur) return;
    cur.telegramMessageId = messageId;
    this.touchSignals();
  }

  // ---- signal_events ----
  /** Inserts event; returns true if inserted, false if already existed (idempotent). */
  insertSignalEvent({ signalId, eventType, eventTime, price = null, realizedR = null, reason = null }) {
    const exists = this.signalsData.events.some((e) => e.signalId === signalId && e.eventType === eventType);
    if (exists) return false;
    this.signalsData.events.push({
      id: this.signalsData.nextEventId++,
      signalId,
      eventType,
      eventTime,
      price,
      realizedR,
      reason,
    });
    this.touchSignals();
    return true;
  }

  getSignalEvents(signalId) {
    return this.signalsData.events
      .filter((e) => e.signalId === signalId)
      .sort((a, b) => a.id - b.id)
      .map(clone);
  }

  // ---- outbox ----
  enqueueOutbox({ signalId = null, eventType, text, isReply = false, replyToMessageId = null, now = Date.now() }) {
    if (signalId != null) {
      const exists = this.signalsData.outbox.some((o) => o.signal_id === signalId && o.event_type === eventType);
      if (exists) return false;
    }
    this.signalsData.outbox.push({
      id: this.signalsData.nextOutboxId++,
      signal_id: signalId,
      event_type: eventType,
      text,
      is_reply: isReply ? 1 : 0,
      reply_to_message_id: replyToMessageId,
      status: 'PENDING',
      attempts: 0,
      next_attempt_at: now,
      sent_at: null,
      telegram_message_id: null,
      last_error: null,
      created_at: now,
    });
    this.pruneHistory();
    this.touchSignals();
    return true;
  }

  listDueOutbox(now = Date.now(), limit = 25) {
    return this.signalsData.outbox
      .filter((o) => o.status === 'PENDING' && o.next_attempt_at <= now)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map(clone);
  }

  markOutboxSent(id, telegramMessageId, now = Date.now()) {
    const row = this.signalsData.outbox.find((o) => o.id === id);
    if (!row) return;
    row.status = 'SENT';
    row.sent_at = now;
    row.telegram_message_id = telegramMessageId ?? null;
    row.attempts += 1;
    // Keep signals.json lightweight for 24/7 cloud hosting: prune old SENT entries only.
    const sentRows = this.signalsData.outbox.filter((o) => o.status === 'SENT');
    if (sentRows.length > MAX_SENT_OUTBOX) {
      const dropIds = new Set(sentRows.slice(0, sentRows.length - MAX_SENT_OUTBOX).map((o) => o.id));
      this.signalsData.outbox = this.signalsData.outbox.filter((o) => !dropIds.has(o.id));
    }
    this.touchSignals();
  }

  markOutboxFailed(id, { attempts, status, nextAttemptAt, lastError }) {
    const row = this.signalsData.outbox.find((o) => o.id === id);
    if (!row) return;
    row.attempts = attempts;
    row.status = status;
    row.next_attempt_at = nextAttemptAt;
    row.last_error = String(lastError || '').slice(0, 500);
    this.touchSignals();
  }

  /** Retains open/pending-delivery signals and bounded terminal/outbox history. */
  pruneHistory() {
    const terminal = new Set(['COMPLETED', 'STOPPED', 'CLOSED_BE', 'INVALIDATED', 'EXPIRED']);
    const pendingSignalIds = new Set(
      this.signalsData.outbox.filter((o) => o.status === 'PENDING' && o.signal_id).map((o) => o.signal_id)
    );
    const closed = this.signalsData.signals
      .filter((s) => terminal.has(s.status))
      .sort((a, b) => b.createdAt - a.createdAt);
    const keepClosed = new Set(closed.slice(0, MAX_RETAINED_CLOSED_SIGNALS).map((s) => s.id));
    const keepIds = new Set(
      this.signalsData.signals
        .filter((s) => !terminal.has(s.status) || keepClosed.has(s.id) || pendingSignalIds.has(s.id))
        .map((s) => s.id)
    );
    this.signalsData.signals = this.signalsData.signals.filter((s) => keepIds.has(s.id));
    this.signalsData.events = this.signalsData.events.filter((e) => keepIds.has(e.signalId));

    const pending = this.signalsData.outbox.filter((o) => o.status === 'PENDING');
    const history = this.signalsData.outbox
      .filter((o) => o.status !== 'PENDING' && (o.signal_id == null || keepIds.has(o.signal_id)))
      .sort((a, b) => b.id - a.id)
      .slice(0, MAX_RETAINED_NON_PENDING_OUTBOX);
    const keepOutboxIds = new Set([...pending, ...history].map((o) => o.id));
    this.signalsData.outbox = this.signalsData.outbox.filter((o) => keepOutboxIds.has(o.id));
  }

  countOutboxByStatus() {
    const out = { PENDING: 0, SENT: 0, FAILED: 0 };
    for (const o of this.signalsData.outbox) out[o.status] = (out[o.status] || 0) + 1;
    return out;
  }

  // ---- daily_stats ----
  getDailyStats(tradingDay) {
    const r = this.stateData.dailyStats[tradingDay];
    if (!r) return { tradingDay, signalCount: 0, realizedR: 0, wins: 0, losses: 0, lossStopped: false, lastStopAt: null };
    return { ...r };
  }

  getLastStopAt() {
    let best = null;
    for (const r of Object.values(this.stateData.dailyStats)) {
      if (r.lastStopAt != null && (best == null || r.lastStopAt > best)) best = r.lastStopAt;
    }
    return best;
  }

  incrementDailySignal(tradingDay, now = Date.now()) {
    const cur = this.getDailyStats(tradingDay);
    cur.signalCount += 1;
    cur.updatedAt = now;
    this.stateData.dailyStats[tradingDay] = cur;
    this.touchState();
  }

  recordDailyOutcome(tradingDay, { deltaR, isStop = false, eventTime, dailyLossStopR = -2 }) {
    const cur = this.getDailyStats(tradingDay);
    cur.realizedR = Number((cur.realizedR + deltaR).toFixed(3));
    if (deltaR > 0) cur.wins += 1;
    if (deltaR < 0) cur.losses += 1;
    cur.lossStopped = cur.lossStopped || cur.realizedR <= dailyLossStopR;
    if (isStop) cur.lastStopAt = Math.max(cur.lastStopAt || 0, eventTime);
    cur.updatedAt = eventTime;
    this.stateData.dailyStats[tradingDay] = cur;
    this.touchState();
  }

  // ---- diagnostic snapshots ----
  savePoolsSnapshot(symbol, pools, now = Date.now()) {
    this.stateData.pools = pools.slice(-150).map((p) => ({
      id: p.id, symbol, side: p.side, source: p.source, label: p.label, tf: p.tf, price: p.price, formedAt: p.formedAt, state: p.state, updatedAt: now,
    }));
    this.touchState();
  }

  savePDArraysSnapshot(symbol, zones, now = Date.now()) {
    this.stateData.pdArrays = zones.slice(-150).map((z) => ({
      id: z.id, symbol, type: z.type, direction: z.direction, tf: z.tf, top: z.top, bottom: z.bottom, originTime: z.originTime, confirmedAt: z.confirmedAt, state: z.state, fillPct: z.fillPct ?? 0, updatedAt: now,
    }));
    this.touchState();
  }

  // ---- performance summary ----
  getSummaryStats() {
    const all = this.signalsData.signals;
    const isClosed = (s) => s.realizedR != null && ['COMPLETED', 'STOPPED', 'CLOSED_BE', 'EXPIRED'].includes(s.status) && s.triggeredAt != null;
    const closed = all.filter(isClosed);
    const totalR = closed.reduce((a, s) => a + s.realizedR, 0);
    const wins = closed.filter((s) => s.realizedR > 0).length;
    const losses = closed.filter((s) => s.realizedR < 0).length;
    const byStatus = {};
    for (const s of all) byStatus[s.status] = (byStatus[s.status] || 0) + 1;

    const summarize = (list) => {
      const c = list.filter(isClosed);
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

    const ictList = all.filter((s) => s.strategy !== 'SMC_CONTINUATION' && s.concept !== 'ICT_SMC');
    const smcList = all.filter((s) => s.strategy === 'SMC_CONTINUATION' && s.concept !== 'ICT_SMC');
    const mergedList = all.filter((s) => s.concept === 'ICT_SMC');

    return {
      storage: this.memory ? 'memory' : 'json',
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
      byConcept: { ICT: summarize(ictList), SMC: summarize(smcList), ICT_SMC: summarize(mergedList) },
      outbox: this.countOutboxByStatus(),
    };
  }
}

module.exports = { Database, OPEN_STATUSES };
