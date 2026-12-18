
/**
 * H1 Market Structure Detector
 * Uses confirmed swing highs and swing lows.
 */

function calculateMarketStructure(candles, pivotLen = 3) {
    if (!Array.isArray(candles) || candles.length < pivotLen * 2 + 1) {
        throw new Error("Not enough H1 candles for market structure analysis");
    }

    let lastSwingHigh = null;
    let lastSwingLow = null;
    let bias = "NEUTRAL";

    // Process candles chronologically.
    for (let i = pivotLen * 2; i < candles.length; i++) {
        const pivotIndex = i - pivotLen;
        const pivot = candles[pivotIndex];

        let isPivotHigh = true;
        let isPivotLow = true;

        // Check candles on both sides of the possible pivot.
        for (let j = pivotIndex - pivotLen; j <= pivotIndex + pivotLen; j++) {
            if (j === pivotIndex) continue;

            if (candles[j].high >= pivot.high) {
                isPivotHigh = false;
            }

            if (candles[j].low <= pivot.low) {
                isPivotLow = false;
            }
        }

        // Update confirmed swing levels.
        if (isPivotHigh) {
            lastSwingHigh = pivot.high;
        }

        if (isPivotLow) {
            lastSwingLow = pivot.low;
        }

        const currentClose = candles[i].close;

        // Determine market direction.
        if (lastSwingHigh !== null && currentClose > lastSwingHigh) {
            bias = "BULLISH";
        } else if (lastSwingLow !== null && currentClose < lastSwingLow) {
            bias = "BEARISH";
        }
    }

    return {
        timeframe: "H1",
        bias,
        lastSwingHigh,
        lastSwingLow,
        lastClose: candles[candles.length - 1].close,
        candleTime: candles[candles.length - 1].time_utc
    };
}

module.exports = {
    calculateMarketStructure
};
