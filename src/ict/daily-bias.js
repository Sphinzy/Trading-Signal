'use strict';

/**
 * Higher-timeframe Overall Bias determination.
 *
 * Primary workflow: H4 + H1
 *   - H4 BULLISH + H1 BULLISH -> BULLISH (STRONG)
 *   - H4 BEARISH + H1 BEARISH -> BEARISH (STRONG)
 *   - H4 vs H1 conflict       -> NEUTRAL (no trade)
 *   - One UNDEFINED + one dir -> dir (MODERATE) if allowModerateBias, else NEUTRAL
 *   - Both UNDEFINED          -> NEUTRAL
 *
 * Backwards-compatible fallback: if `h1Structure` is omitted (legacy callers),
 * uses `d1Structure` + `h4Structure`. D1 candle delivery is still tracked as
 * optional confluence scoring context.
 */
function determineDailyBias({ h4Structure, h1Structure, d1Structure, d1Candles = [], config }) {
  const h4 = h4Structure?.state || 'UNDEFINED';
  const h1 = h1Structure ? (h1Structure.state || 'UNDEFINED') : null;
  const d1 = d1Structure?.state || 'UNDEFINED';
  const allowMod = config?.bias?.allowModerateBias ?? true;

  let bias = 'NEUTRAL';
  let strength = 'NONE';
  let reason = 'HTF_UNDEFINED';
  let source = h1 !== null ? 'H4_H1' : 'D1_H4';

  if (h1 !== null) {
    if ((h4 === 'BULLISH' || h4 === 'BEARISH') && h1 === h4) {
      bias = h4;
      strength = 'STRONG';
      reason = 'H4_H1_ALIGNED';
    } else if ((h4 === 'BULLISH' || h4 === 'BEARISH') && (h1 === 'BULLISH' || h1 === 'BEARISH') && h4 !== h1) {
      bias = 'NEUTRAL';
      strength = 'NONE';
      reason = 'H4_H1_CONFLICT';
    } else if (h4 === 'BULLISH' || h4 === 'BEARISH') {
      if (allowMod) {
        bias = h4;
        strength = 'MODERATE';
        reason = 'H4_ONLY_H1_UNDEFINED';
      } else {
        reason = 'MODERATE_BIAS_DISABLED';
      }
    } else if (h1 === 'BULLISH' || h1 === 'BEARISH') {
      if (allowMod) {
        bias = h1;
        strength = 'MODERATE';
        reason = 'H1_ONLY_H4_UNDEFINED';
      } else {
        reason = 'MODERATE_BIAS_DISABLED';
      }
    } else {
      reason = 'H4_H1_UNDEFINED';
    }
  } else {
    // Legacy D1 + H4 fallback when H1 is not provided
    reason = 'H4_UNDEFINED';
    if (h4 === 'BULLISH' || h4 === 'BEARISH') {
      if (d1 === h4) {
        bias = h4;
        strength = 'STRONG';
        reason = 'D1_H4_ALIGNED';
      } else if (d1 === 'UNDEFINED' && allowMod) {
        bias = h4;
        strength = 'MODERATE';
        reason = 'H4_ONLY_D1_UNDEFINED';
      } else if (d1 === 'UNDEFINED') {
        reason = 'MODERATE_BIAS_DISABLED';
      } else {
        reason = 'D1_H4_CONFLICT';
      }
    }
  }

  let prevDayDelivery = false;
  if (d1Candles.length >= 2 && bias !== 'NEUTRAL') {
    const prev = d1Candles[d1Candles.length - 2];
    const last = d1Candles[d1Candles.length - 1];
    prevDayDelivery = bias === 'BULLISH' ? last.close > prev.high : last.close < prev.low;
  }

  return { bias, strength, h4, h1: h1 ?? 'UNDEFINED', d1, source, prevDayDelivery, reason };
}

module.exports = { determineDailyBias };
