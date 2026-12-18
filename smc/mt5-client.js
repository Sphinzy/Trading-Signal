
const BASE_URL = "http://127.0.0.1:5001";

/**
 * Check whether the Python MT5 API is running.
 */
async function checkMT5Connection() {
    try {
        const response = await fetch(`${BASE_URL}/health`);

        if (!response.ok) {
            throw new Error(`MT5 API returned HTTP ${response.status}`);
        }

        return await response.json();
    } catch (error) {
        throw new Error(`Cannot connect to MT5 API: ${error.message}`);
    }
}

/**
 * Retrieve closed candles from MT5.
 * Supported timeframes: M5, M15, H1
 */
async function getCandles(timeframe = "M5", count = 200) {
    const allowedTimeframes = ["M5", "M15", "H1"];

    if (!allowedTimeframes.includes(timeframe)) {
        throw new Error("Timeframe must be M5, M15, or H1");
    }

    if (!Number.isInteger(count) || count < 1 || count > 1000) {
        throw new Error("Candle count must be between 1 and 1000");
    }

    try {
        const url =
            `${BASE_URL}/candles?timeframe=${timeframe}&count=${count}`;

        const response = await fetch(url);

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || `HTTP ${response.status}`);
        }

        return data.candles;
    } catch (error) {
        throw new Error(`Failed to retrieve ${timeframe} candles: ${error.message}`);
    }
}

module.exports = {
    checkMT5Connection,
    getCandles
};
