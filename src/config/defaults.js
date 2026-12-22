'use strict';

/**
 * Default strategy / engine parameters.
 *
 * Tags (see docs/technical-specification.md):
 *   [D] methodology rule, [I] implementation decision, [S] safeguard.
 * Every value can be overridden through a JSON file referenced by CONFIG_FILE.
 */
module.exports = {
  symbol: 'XAUUSD',
  entryTimeframe: 'M5', // M5 is the enforced entry confirmation timeframe (M1 is never used for entries)

  // Number of completed candles kept for analysis per timeframe [I]
  windows: { M1: 240, M5: 400, M15: 400, H1: 200, H4: 300, D1: 150 },

  // ATR period used to normalise all thresholds [I]
  atrPeriod: 14,

  // Trading-day boundary in New York time (17:00 = gold rollover) [I]
  tradingDay: { boundaryHourNY: 17 },

  // Fractal swing sizes per timeframe [I]
  swings: {
    D1: { left: 2, right: 2 },
    H4: { left: 3, right: 3 },
    H1: { left: 3, right: 3 },
    M15: { left: 3, right: 3 },
    M5: { left: 2, right: 2 },
    M1: { left: 2, right: 2 },
    minSwingATR: 1.0, // significant swing amplitude (x ATR) [I]
  },

  structure: {
    breakBufferATR: 0, // close must exceed level by this x ATR [I]
  },

  displacement: {
    singleBodyATR: 1.2, // [I]
    singleBodyRatio: 0.6, // [I]
    singleCloseOuterPct: 0.25, // close within outer 25% of range [I]
    seqMinBars: 2,
    seqMaxBars: 3,
    seqBodyRatio: 0.5,
    seqNetATR: 2.0,
    requireFvg: true, // displacement must leave an FVG [D]/[I]
  },

  liquidity: {
    eqToleranceATR: 0.1, // EQH/EQL tolerance [I]
    eqMinBarsApart: 5,
    minPenetration: 0, // USD beyond level for a sweep [I]
    reclaimBars: 1, // extra candles allowed to close back inside [I]
    sweepTimeframe: 'M15', // M15 identifies liquidity sweeps and stop hunts
    sweepPoolSources: ['PWL', 'PWH', 'PDL', 'PDH', 'D1_SWING', 'H4_SWING', 'H4_EQ', 'H1_SWING', 'M15_EQ', 'M15_SWING', 'ASIAN', 'LONDON'],
    dolSources: ['PWH', 'PWL', 'PDH', 'PDL', 'D1_SWING', 'H4_SWING', 'H4_EQ', 'H1_SWING', 'M15_EQ', 'H4_RANGE'],
    weights: {
      PWH: 5, PWL: 5, D1_SWING: 4, PDH: 4, PDL: 4, H4_EQ: 4, H4_RANGE: 4,
      H4_SWING: 3, H1_SWING: 2, M15_EQ: 2, ASIAN: 2, LONDON: 2, M15_SWING: 1, LEG_HIGH: 1, LEG_LOW: 1, IRL_FVG: 1,
    },
    dolTieATR: 0.3,
  },

  dealingRange: {
    d1ExtremeFilter: true, // block BUY above 75% of D1 range (SELL below 25%) [D]/[S]
    d1ExtremePct: 0.75,
    requireLegDiscount: true, // entry zone must not be fully above the leg 50% [I]
  },

  ote: { low: 0.618, ideal: 0.705, high: 0.786 },

  pdArrays: {
    fvgMinATR: 0.1,
    bprMaxBarsApart: 20,
    obUseWicks: false, // A6 [I]
    rbMinWickRatio: 0.5,
    lvMinBars: 3,
    lvBodyRatio: 0.7,
    lvNetATR: 3.0,
    entryPriority: ['BPR', 'OB_FVG', 'FVG', 'OB'],
  },

  bias: {
    allowModerateBias: true, // allow directional bias when one of H4/H1 is UNDEFINED
  },

  sessions: {
    timezone: 'America/New_York',
    list: {
      ASIAN: { label: 'Asian Session', start: '20:00', end: '02:00', enabled: true, tradable: false },
      LONDON_KZ: { label: 'London Kill Zone', start: '02:00', end: '05:00', enabled: true, tradable: true },
      NY_AM_KZ: { label: 'New York AM Kill Zone', start: '07:00', end: '10:00', enabled: true, tradable: true },
      SILVER_BULLET: { label: 'Silver Bullet', start: '10:00', end: '11:00', enabled: true, tradable: false },
      NY_PM: { label: 'New York PM Session', start: '13:30', end: '16:00', enabled: false, tradable: false },
    },
    macros: [
      // disabled by default (A11) [I]
    ],
    sweepLeadMinutes: 30, // sweep may start this long before KZ open [I]
    pendingGraceMinutes: 30, // pending signal expires at window end + grace [I]
  },

  completeEntry: {
    enabled: true,
    mssTimeframe: 'M5', // A4 [I]
    mssMaxBarsAfterSweep: 12,
    maxPublishDelayBars: 2, // live catch-up tolerance [S]
  },

  silverBullet: {
    enabled: true,
    window: 'SILVER_BULLET',
    timeframe: 'M5',
    slLookbackBars: 5,
  },

  risk: {
    riskPercent: 0.5,
    maxRiskPercent: 1.0,
    minRR: 2.0,
    rrCheckTarget: 'TP1', // A2: TP1 | FINAL
    slBufferATR: 0.1, // buffer = max(spread, 0.1 x ATR(M5)) [I]
    maxSlATR_M15: 3.0, // [S]
    minSlSpreadMult: 3.0, // [S]
    tpMergeATR: 0.3,
    partials: [0.5, 0.3, 0.2], // TP1, TP2, TP3 [I]
    moveSlToBeAfterTP1: true,
    timeStopAtRollover: true, // A8
  },

  publishMode: 'PENDING', // A1: PENDING | TOUCH

  limits: {
    maxSignalsPerDay: 2,
    maxSignalsPerWindow: 1,
    dailyLossStopR: -2,
    cooldownMinutesAfterStop: 60,
  },

  filters: {
    maxSpread: 0.6, // USD [S]
    volatilitySpikeATR: 4.0, // M5 range > 4 x ATR blocks [S]
    sundayOpenBlockMinutes: 60,
    fridayCutoffHourNY: 12,
    holidays: ['12-24', '12-25', '12-31', '01-01'], // MM-DD in NY time
    newsBlackoutMinutes: 30,
    newsFailMode: 'closed', // A9
  },

  data: {
    closeGraceSec: 5,
    staleExtraMinutes: { M1: 2, M5: 2, M15: 2, H1: 5, H4: 10, D1: 10 },
    maxGapBars: 2,
    outlierATR: 10,
  },

  heartbeat: {
    enabled: false,
    intervalMinutes: 60, // configurable Telegram status frequency (1..1440 min)
    sendOnStart: false,
  },

  scoring: {
    minScore: 60,
    highScore: 75,
    weights: {
      ote: 15, oteIdeal: 5, confluence: 20, displacement: 15, strongBias: 15,
      poolWeight: 10, prevDayDelivery: 5, cisd: 5, finalRR: 10,
    },
  },
};
