'use strict';

const crypto = require('node:crypto');
const { toNY } = require('./time');

const SESSION_CODES = {
  LONDON_KZ: 'LKZ',
  NY_AM_KZ: 'NYA',
  SILVER_BULLET: 'SB',
  NY_PM: 'NYP',
  ASIAN: 'AS',
};

/** Deterministic fingerprint of a setup; identical setups always produce the same value. */
function setupFingerprint(parts) {
  const raw = [
    parts.strategy,
    parts.symbol,
    parts.direction,
    parts.sweepTime ?? '',
    parts.mssTime ?? '',
    Number(parts.zoneTop).toFixed(2),
    Number(parts.zoneBottom).toFixed(2),
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

/** Human readable signal id, e.g. XAU-20261218-LKZ-B-7F3A */
function signalId({ symbol, createdAt, session, direction, fingerprint }) {
  const date = toNY(createdAt).toFormat('yyyyLLdd');
  const sym = symbol.replace(/[^A-Z]/gi, '').slice(0, 3).toUpperCase();
  const sess = SESSION_CODES[session] || 'GEN';
  const side = direction === 'BUY' ? 'B' : 'S';
  return `${sym}-${date}-${sess}-${side}-${fingerprint.slice(0, 4).toUpperCase()}`;
}

module.exports = { setupFingerprint, signalId, SESSION_CODES };
