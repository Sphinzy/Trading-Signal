
/**
 * M5 Fair Value Gap Detector
 *
 * Bullish FVG:
 * Current low > high from two candles earlier.
 *
 * Bearish FVG:
 * Current high < low from two candles earlier.
 */

function detectFVG(candles, minFvgSize = 0, retestLookback = 12) {
    if (!Array.isArray(candles) || candles.length < 3) {
        throw new Error("At least 3 M5 candles are required");
    }

    const gaps = [];

    // Detect FVGs.
    const latestIndex = candles.length - 1;
const earliestIndex = Math.max(2, latestIndex - retestLookback + 1);

for (let i = earliestIndex; i <= latestIndex; i++) {
        const first = candles[i - 2];
        const current = candles[i];

        const bullishSize = current.low - first.high;

        if (bullishSize > 0 && bullishSize >= minFvgSize) {
            gaps.push({
                type: "BULLISH",
                top: current.low,
                bottom: first.high,
                size: bullishSize,
                candleIndex: i,
                candleTime: current.time_utc,
                retested: false
            });
        }

        const bearishSize = first.low - current.high;

        if (bearishSize > 0 && bearishSize >= minFvgSize) {
            gaps.push({
                type: "BEARISH",
                top: first.low,
                bottom: current.high,
                size: bearishSize,
                candleIndex: i,
                candleTime: current.time_utc,
                retested: false
            });
        }
    }

    // Only keep retests within the recent lookback.
    const retests = [];

    for (const gap of gaps) {
        for (let i = gap.candleIndex + 1; i <= latestIndex; i++) {
            if (i < earliestIndex) continue;

            const candle = candles[i];

            const touched =
                candle.low <= gap.top &&
                candle.high >= gap.bottom;

            if (!touched) continue;

            gap.retested = true;

            retests.push({
                type: gap.type,
                top: gap.top,
                bottom: gap.bottom,
                gapTime: gap.candleTime,
                retestTime: candle.time_utc,
                bullishCandle: candle.close > candle.open,
                bearishCandle: candle.close < candle.open,
                candleIndex: i
            });

            // One retest per FVG.
            break;
        }
    }

    return {
        timeframe: "M5",
        totalGaps: gaps.length,
        bullishGaps: gaps.filter(gap => gap.type === "BULLISH"),
        bearishGaps: gaps.filter(gap => gap.type === "BEARISH"),
        retests
    };
}

module.exports = {
    detectFVG
};
