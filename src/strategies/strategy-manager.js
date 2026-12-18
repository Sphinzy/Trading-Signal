'use strict';

const completeEntry = require('./complete-entry');
const silverBullet = require('./silver-bullet');
const { PLANNED_MODELS } = require('./base-strategy');

/**
 * Runs each enabled strategy independently (never AND-ing separate models together).
 */
class StrategyManager {
  constructor(strategies = [completeEntry, silverBullet]) {
    this.strategies = strategies;
  }

  evaluate(ctx, config) {
    const candidates = [];
    const reports = [];
    for (const strat of this.strategies) {
      const res = strat.evaluate(ctx, config);
      reports.push({
        strategy: strat.id,
        trace: res.trace,
        noTradeReason: res.noTradeReason,
        candidateCount: res.candidates.length,
      });
      candidates.push(...res.candidates);
    }
    return { candidates, reports };
  }

  listModels() {
    return [
      ...this.strategies.map((s) => ({ id: s.id, label: s.label, implemented: true })),
      ...PLANNED_MODELS.map((m) => ({ ...m, implemented: false })),
    ];
  }
}

module.exports = { StrategyManager };
