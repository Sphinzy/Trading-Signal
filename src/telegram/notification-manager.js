'use strict';

const { getLogger } = require('../utils/logger');

const log = getLogger('outbox');

/**
 * Persistent outbox dispatcher (spec §2.13).
 *
 * Messages are inserted into SQLite atomically alongside the signal/event that produced them.
 * `flush()` sends due messages in FIFO order, marks a row `SENT` only after Telegram returns
 * `ok: true`, and applies exponential backoff (honouring 429 retry_after) on transient errors.
 * Because `outbox` has a UNIQUE constraint on `(signal_id, event_type)`, restarts never double-send.
 */
class NotificationManager {
  constructor({ db, bot, now = () => Date.now(), maxAttempts = 10, baseBackoffMs = 5000, maxBackoffMs = 300_000 }) {
    this.db = db;
    this.bot = bot;
    this.now = now;
    this.maxAttempts = maxAttempts;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.flushing = false;
  }

  async flush() {
    if (this.flushing) return { sent: 0, failed: 0 };
    this.flushing = true;
    let sent = 0;
    let failed = 0;
    try {
      const due = this.db.listDueOutbox(this.now());
      for (const row of due) {
        try {
          let replyTo = row.reply_to_message_id || null;
          if (!replyTo && row.is_reply && row.signal_id) {
            const sig = this.db.getSignal(row.signal_id);
            replyTo = sig?.telegramMessageId || null;
            // Wait if initial signal message has not been sent yet (unless it permanently failed)
            if (!replyTo && row.attempts < 3) continue;
          }
          const res = await this.bot.sendMessage(row.text, { replyToMessageId: replyTo });
          this.db.markOutboxSent(row.id, res.messageId, this.now());
          if (row.event_type === 'CREATED' && row.signal_id && res.messageId) {
            this.db.setSignalTelegramMessageId(row.signal_id, res.messageId);
          }
          sent++;
        } catch (err) {
          failed++;
          const attempts = row.attempts + 1;
          const retryable = err.retryable !== false && attempts < this.maxAttempts;
          const delay = err.retryAfterMs || Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** row.attempts);
          this.db.markOutboxFailed(row.id, {
            attempts,
            status: retryable ? 'PENDING' : 'FAILED',
            nextAttemptAt: this.now() + delay,
            lastError: err.message,
          });
          log.warn({ outboxId: row.id, signalId: row.signal_id, attempts, retryable, err: err.message }, 'outbox send failed');
        }
      }
    } finally {
      this.flushing = false;
    }
    return { sent, failed };
  }
}

module.exports = { NotificationManager };
