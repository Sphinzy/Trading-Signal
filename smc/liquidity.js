
/**
 * M15 Liquidity Sweep Detector
 * Pivot length: 3
 * Sweep lookback: 12 candles
 *
 * Each liquidity level can trigger only once.
 */

function detectLiquiditySweeps(candles, pivotLen = 3, sweepBars = 12) {
    if (!Array.isArray(candles) || candles.length < pivotLen * 2 + 2) {
        throw new Error("Not enough M15 candles for liquidity analysis");
    }

    const confirmedHighs = [];
    const confirmedLows = [];
    const events = [];

    for (let i = pivotLen * 2; i < candles.length; i++) {
        const pivotIndex = i - pivotLen;
        const pivot = candles[pivotIndex];

        let isPivotHigh = true;
        let isPivotLow = true;

        for (let j = pivotIndex - pivotLen; j <= pivotIndex + pivotLen; j++) {
            if (j === pivotIndex) continue;

            if (candles[j].high >= pivot.high) isPivotHigh = false;
            if (candles[j].low <= pivot.low) isPivotLow = false;
        }

        if (isPivotHigh) {
            confirmedHighs.push({
                price: pivot.high,
                index: pivotIndex,
                swept: false
            });
        }

        if (isPivotLow) {
            confirmedLows.push({
                price: pivot.low,
                index: pivotIndex,
                swept: false
            });
        }

        const candle = candles[i];

        const recentHighs = confirmedHighs.filter(
            level => !level.swept && level.index >= i - sweepBars
        );

        const recentLows = confirmedLows.filter(
            level => !level.swept && level.index >= i - sweepBars
        );

        const lastHigh = recentHighs[recentHighs.length - 1];
        const lastLow = recentLows[recentLows.length - 1];

        // Bullish liquidity sweep
        if (
            lastLow &&
            candle.low < lastLow.price &&
            candle.close > lastLow.price
        ) {
            lastLow.swept = true;

            events.push({
                type: "BULLISH_SWEEP",
                level: lastLow.price,
                candleTime: candle.time_utc,
                candleIndex: i
            });
        }

        // Bearish liquidity sweep
        if (
            lastHigh &&
            candle.high > lastHigh.price &&
            candle.close < lastHigh.price
        ) {
            lastHigh.swept = true;

            events.push({
                type: "BEARISH_SWEEP",
                level: lastHigh.price,
                candleTime: candle.time_utc,
                candleIndex: i
            });
        }
    }

    const latestIndex = candles.length - 1;

    const recentEvents = events.filter(
        event => event.candleIndex >= latestIndex - sweepBars + 1
    );

    return {
        timeframe: "M15",
        bullishSweep: recentEvents.some(
            event => event.type === "BULLISH_SWEEP"
        ),
        bearishSweep: recentEvents.some(
            event => event.type === "BEARISH_SWEEP"
        ),
        events: recentEvents
    };
}

module.exports = {
    detectLiquiditySweeps
};
