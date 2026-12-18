'use strict';

const pino = require('pino');

let root = null;

/**
 * Structured JSON logger. Secrets are redacted defensively.
 * In tests (NODE_ENV=test) the default level is 'silent'.
 */
function getLogger(name) {
  if (!root) {
    const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
    root = pino({
      level,
      base: { app: 'ict-signal-bot' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [
          'token', 'apiKey', '*.token', '*.apiKey',
          'headers["X-API-Key"]', 'headers["X-Api-Key"]', 'headers["x-admin-secret"]',
          'BIQUOTE_API_KEY', 'TICKFEED_API_KEY', 'TELEGRAM_BOT_TOKEN',
        ],
        censor: '[REDACTED]',
      },
    });
  }
  return name ? root.child({ module: name }) : root;
}

module.exports = { getLogger };
