'use strict';

const { getLogger } = require('../utils/logger');

const log = getLogger('telegram');

/**
 * Minimal Telegram Bot API client over HTTPS `fetch`.
 * Supports DRY_RUN (logs messages instead of calling Telegram).
 * Never includes the bot token in thrown errors or log messages.
 */
class TelegramBot {
  constructor({ token, chatId, dryRun = true, timeoutMs = 10_000, fetchImpl = fetch } = {}) {
    this.token = token || '';
    this.chatId = chatId || '';
    this.dryRun = Boolean(dryRun);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.drySeq = 1;
  }

  /**
   * @param {string} text HTML-formatted text
   * @param {{replyToMessageId?: number}} [opts]
   * @returns {Promise<{ok: boolean, messageId: number, dryRun: boolean}>}
   */
  async sendMessage(text, { replyToMessageId = null } = {}) {
    if (this.dryRun) {
      const id = this.drySeq++;
      log.info({ dryRun: true, messageId: id, replyToMessageId, text }, 'DRY_RUN Telegram message');
      return { ok: true, messageId: id, dryRun: true };
    }
    if (!this.token || !this.chatId) {
      const err = new Error('Telegram credentials missing (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)');
      err.retryable = false;
      throw err;
    }

    const url = `https://api.telegram.org/bot${this.token}/sendMessage`;
    const payload = {
      chat_id: this.chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (replyToMessageId) payload.reply_to_message_id = replyToMessageId;

    let res;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Fetch errors can include the request URL, which contains the bot token.
      const err = new Error(`Telegram network error (${e?.name || 'Error'})`);
      err.retryable = true;
      throw err;
    }

    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok !== true) {
      const rawDesc = String(body?.description || `HTTP ${res.status}`);
      const desc = this.token ? rawDesc.replaceAll(this.token, '[REDACTED]') : rawDesc;
      const retryAfterSec = body?.parameters?.retry_after;
      const err = new Error(`Telegram API error (${res.status}): ${desc}`);
      err.status = res.status;
      err.retryAfterMs = Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : null;
      err.retryable = res.status === 429 || res.status >= 500;
      throw err;
    }

    const messageId = body.result?.message_id;
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      const err = new Error('Telegram API returned an invalid message_id');
      err.retryable = false;
      throw err;
    }
    return { ok: true, messageId, dryRun: false };
  }
}

module.exports = { TelegramBot };
