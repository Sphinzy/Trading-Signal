
const { getCandles } = require("./tickfeed-client");
const { validateMarketData } = require("./data-validator");
const { calculateMarketStructure } = require("./market-structure");
const { detectLiquiditySweeps } = require("./liquidity");
const { detectFVG } = require("./fvg");

const SYMBOL = "XAUUSD";
const RISK_REWARD = [1, 2, 3];

// Remember the last completed M5 candle analyzed
let lastAnalyzedM5CandleTime = null;

async function analyzeMarket() {
    console.log("[SMC] Checking for a new M5 candle...");

    // Fetch M5 candles first
    const m5 = await getCandles("M5", 200);

    // Validate M5 data
    const m5Validation = validateMarketData(m5, "M5", 12);

    if (!m5Validation.valid) {
        console.log("[SMC] M5 validation failed:", m5Validation.reason);
        return null;
    }

    // Get the latest completed M5 candle
    const latest = m5[m5.length - 1];
    const currentCandleTime = latest.time_utc;

    // Prevent analyzing the same candle more than once
    if (currentCandleTime === lastAnalyzedM5CandleTime) {
        console.log("[SMC] Same M5 candle. Waiting for next candle.");
        return null;
    }

    console.log("[SMC] New completed M5 candle:", currentCandleTime);

    // Fetch higher timeframes only when a new M5 candle appears
    const [h1, m15] = await Promise.all([
        getCandles("H1", 200),
        getCandles("M15", 200)
    ]);

    // Validate H1 and M15 data
    const validations = [
        validateMarketData(h1, "H1", 120),
        validateMarketData(m15, "M15", 30)
    ];

    const invalid = validations.find(item => !item.valid);

    if (invalid) {
        console.log("[SMC] Analysis stopped:", invalid.reason);
        return null;
    }

    // Mark candle as analyzed
    lastAnalyzedM5CandleTime = currentCandleTime;

    // ==============================
    // 1. H1 MARKET STRUCTURE
    // ==============================

    const structure = calculateMarketStructure(h1);

    console.log("[SMC] H1 Bias:", structure.bias);

    if (structure.bias === "NEUTRAL") {
        console.log("[SMC] No directional bias.");
        return null;
    }

    // ==============================
    // 2. M15 LIQUIDITY SWEEP
    // ==============================

    const liquidity = detectLiquiditySweeps(m15);

    const isBuy =
        structure.bias === "BULLISH" &&
        liquidity.bullishSweep;

    const isSell =
        structure.bias === "BEARISH" &&
        liquidity.bearishSweep;

    if (!isBuy && !isSell) {
        console.log("[SMC] No matching liquidity sweep.");
        return null;
    }

    const expectedSweep = isBuy
        ? "BULLISH_SWEEP"
        : "BEARISH_SWEEP";

    const latestSweep = [...liquidity.events]
        .reverse()
        .find(event => event.type === expectedSweep);

    if (!latestSweep) {
        console.log("[SMC] Matching sweep event not found.");
        return null;
    }

    console.log("[SMC] Liquidity sweep:", latestSweep.type);

    // ==============================
    // 3. M5 FVG RETEST
    // ==============================

    const fvg = detectFVG(m5);

    const sweepTime = Date.parse(latestSweep.candleTime);

    const matchingRetest = [...fvg.retests]
        .reverse()
        .find(item => {
            const correctDirection = isBuy
                ? item.type === "BULLISH" && item.bullishCandle
                : item.type === "BEARISH" && item.bearishCandle;

            const retestTime = Date.parse(item.retestTime);

            return (
                correctDirection &&
                Number.isFinite(sweepTime) &&
                Number.isFinite(retestTime) &&
                retestTime > sweepTime
            );
        });

    if (!matchingRetest) {
        console.log("[SMC] No matching M5 FVG retest.");
        return null;
    }

    console.log("[SMC] Matching FVG retest:", matchingRetest.type);

    // ==============================
    // 4. ENTRY & STOP LOSS
    // ==============================

    const entry = latest.close;

    const recentCandles = m5.slice(-10);

    const sl = isBuy
        ? Math.min(...recentCandles.map(c => c.low))
        : Math.max(...recentCandles.map(c => c.high));

    if (
        (isBuy && sl >= entry) ||
        (isSell && sl <= entry)
    ) {
        console.log("[SMC] Invalid stop-loss position.");
        return null;
    }

    const risk = Math.abs(entry - sl);

    if (!Number.isFinite(risk) || risk <= 0) {
        console.log("[SMC] Invalid stop-loss distance.");
        return null;
    }

    // ==============================
    // 5. TAKE PROFIT TARGETS
    // ==============================

    const targets = RISK_REWARD.map(rr =>
        isBuy
            ? entry + risk * rr
            : entry - risk * rr
    );

    // ==============================
    // 6. BUILD SIGNAL
    // ==============================

    const result = {
        symbol: SYMBOL,
        signal: isBuy ? "BUY" : "SELL",
        timeframe: "M5",

        entry: entry.toFixed(2),
        sl: sl.toFixed(2),

        tp1: targets[0].toFixed(2),
        tp2: targets[1].toFixed(2),
        tp3: targets[2].toFixed(2),

        bias: structure.bias,

        liquiditySweep: latestSweep.type,
        sweepTime: latestSweep.candleTime,

        fvgType: matchingRetest.type,
        fvgTop: matchingRetest.top,
        fvgBottom: matchingRetest.bottom,
        retestTime: matchingRetest.retestTime,

        candleTime: currentCandleTime
    };

    console.log("[SMC] Signal candidate:", result);

    return result;
}

module.exports = {
    analyzeMarket
};
