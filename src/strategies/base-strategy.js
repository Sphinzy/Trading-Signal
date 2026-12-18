'use strict';

/**
 * Metadata and interface contract for ICT strategy modules.
 *
 * Every strategy module exports:
 *   - id: string
 *   - label: string
 *   - evaluate(ctx, config): { candidates: object[], trace: object[], noTradeReason: string|null }
 *
 * V1.0 runs COMPLETE_ENTRY (primary) and SILVER_BULLET (separate, configurable).
 * Planned V1.1 models are registered below for documentation/interface clarity and
 * remain disabled until V1.0 passes out-of-sample backtesting.
 */
const PLANNED_MODELS = Object.freeze([
  {
    id: 'CRT',
    label: 'Candle Range Theory (V1.1)',
    enabled: false,
    summary: 'H4/D1 candle range -> next candle sweeps one extreme and closes back inside -> target opposite extreme after LTF MSS/CISD.',
  },
  {
    id: 'UNICORN',
    label: 'ICT Unicorn Model (V1.1)',
    enabled: false,
    summary: 'Breaker Block overlapping a Fair Value Gap in the same direction; entry at the intersection aligned with HTF bias and DOL.',
  },
  {
    id: 'TURTLE_SOUP',
    label: 'ICT Turtle Soup (V1.1)',
    enabled: false,
    summary: 'Sweep of a 20-bar high/low (or PDH/PDL) that closes back inside the range -> reversal toward opposing liquidity.',
  },
  {
    id: 'MMXM',
    label: 'Market Maker Buy/Sell Model (V1.1)',
    enabled: false,
    summary: 'Consolidation -> manipulation sweep -> smart money reversal -> distribution aligned with the HTF Draw on Liquidity.',
  },
]);

function makeTrace(state, reason, meta = {}) {
  return { state, reason, ...meta };
}

module.exports = { PLANNED_MODELS, makeTrace };
