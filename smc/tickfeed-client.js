
const BASE_URL = "https://biquote.io/api";

const ALLOWED_TIMEFRAMES = {
    M5: "5m",
    M15: "15m",
    H1: "1h"
};

/**
 * Retrieve completed XAUUSD candles from Biquote.
 * Returns candles in chronological order (oldest first).
 */
async function getCandles(timeframe = "M5", count = 200) {
    if (!ALLOWED_TIMEFRAMES[timeframe]) {
        throw new Error(
            "Timeframe must be M5, M15, or H1"
        );
    }

    if (!Number.isInteger(count) || count < 3 || count > 1000) {
        throw new Error(
            "Candle count must be between 3 and 1000"
        );
    }

    try {
        const interval = ALLOWED_TIMEFRAMES[timeframe];

        const url =
            `${BASE_URL}/XAUUSD/ohlc?interval=${interval}&limit=${count}`;

        console.log(
            `[Biquote ${timeframe}] Requesting XAUUSD candles...`
        );

        const response = await fetch(url, {
            method: "GET",
            headers: {
                "Accept": "application/json"
            },
            signal: AbortSignal.timeout(15000)
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(
                `HTTP ${response.status}: ${JSON.stringify(data)}`
            );
        }

        if (
            data.symbol !== "XAUUSD" ||
            !Array.isArray(data.bars)
        ) {
            throw new Error(
                "Invalid candle response from Biquote"
            );
        }

        // Remove currently forming candles.
        const candles = data.bars
            .filter(bar => bar.isOpen === false)
            .map(bar => ({
                time: bar.openTime,
                time_utc: bar.openTime,
                open: Number(bar.open),
                high: Number(bar.high),
                low: Number(bar.low),
                close: Number(bar.close),
                tick_volume: Number(bar.tickVolume || 0),
                spread_points: 0
            }));

        // Validate candle timestamps and OHLC values.
        for (const candle of candles) {
            const values = [
                candle.open,
                candle.high,
                candle.low,
                candle.close
            ];

            if (
                !Number.isFinite(Date.parse(candle.time)) ||
                !values.every(Number.isFinite) ||
                candle.high < candle.low ||
                candle.high < Math.max(
                    candle.open,
                    candle.close
                ) ||
                candle.low > Math.min(
                    candle.open,
                    candle.close
                )
            ) {
                throw new Error(
                    "Invalid OHLC candle received"
                );
            }
        }

        if (candles.length < 3) {
            throw new Error(
                `Not enough completed ${timeframe} candles: ${candles.length}`
            );
        }

        // Sort oldest to newest for the SMC engine.
        candles.sort((a, b) =>
            Date.parse(a.time) - Date.parse(b.time)
        );

        console.log(
            `[Biquote ${timeframe}] Received ${candles.length} completed candles.`
        );

        console.log(
            `[Biquote ${timeframe}] Latest candle: ${candles[candles.length - 1].time}`
        );

        return candles;

    } catch (error) {
        console.error(
            `[Biquote ${timeframe}] ERROR:`,
            error.message
        );

        throw new Error(
            `Biquote ${timeframe} request failed: ${error.message}`
        );
    }
}

module.exports = {
    getCandles
};
