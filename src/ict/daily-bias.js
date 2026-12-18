'use strict';

/**
 * Higher-timeframe Daily Bias determination (spec §2.6):
 *   D1 BULLISH + H4 BULLISH -> BULLISH (STRONG)
 *   D1 BEARISH + H4 BEARISH -> BEARISH (STRONG)
 *   D1 UNDEFINED + H4 dir   -> dir (MODERATE) if allowModerateBias, else NEUTRAL
 *   D1 vs H4 conflict       -> NEUTRAL
 *   H4 UNDEFINED            -> NEUTRAL
 *
 * Also checks previous-day delivery: did the last completed D1 candle close beyond
 * the prior D1 candle's high (bullish) or low (bearish)?
 */
function determineDailyBias({ d1Structure, h4Structure, d1Candles = [], config }) {
  const d1 = d1Structure?.state || 'UNDEFINED';
  const h4 = h4Structure?.state || 'UNDEFINED';
  const allowMod = config?.bias?.allowModerateBias ?? true;

  let bias = 'NEUTRAL';
  let strength = 'NONE';
  let reason = 'H4_UNDEFINED';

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

  let prevDayDelivery = false;
  if (d1Candles.length >= 2 && bias !== 'NEUTRAL') {
    const prev = d1Candles[d1Candles.length - 2];
    const last = d1Candles[d1Candles.length - 1];
    prevDayDelivery = bias === 'BULLISH' ? last.close > prev.high : last.close < prev.low;
  }

  return { bias, strength, d1, h4, prevDayDelivery, reason };
}

module.exports = { determineDailyBias };
