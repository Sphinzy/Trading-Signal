
function validateMarketData(candles, timeframe, maxAgeMinutes = 8) {
    if (!Array.isArray(candles) || candles.length === 0) {
        return {
            valid: false,
            reason: "No market candles received"
        };
    }

    const latest = candles[candles.length - 1];
    const timestamp = Date.parse(latest.time_utc);

    if (!Number.isFinite(timestamp)) {
        return {
            valid: false,
            reason: "Invalid candle timestamp"
        };
    }

    const ageMinutes = (Date.now() - timestamp) / 60000;

    if (ageMinutes < 0) {
        return {
            valid: false,
            reason: "Candle timestamp is in the future"
        };
    }

    if (ageMinutes > maxAgeMinutes) {
        return {
            valid: false,
            reason: `Stale ${timeframe} data: ${ageMinutes.toFixed(1)} minutes old`
        };
    }

    return {
        valid: true,
        ageMinutes: Number(ageMinutes.toFixed(2)),
        latestCandleTime: latest.time_utc
    };
}

module.exports = {
    validateMarketData
};
