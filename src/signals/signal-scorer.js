'use strict';

const { clamp, round } = require('../utils/math');

/**
 * Rule-based checklist signal quality score (0-100).
 * IMPORTANT: This score is NOT a win probability. It measures how many optional
 * ICT confluence factors align with a setup that has already passed all mandatory gates.
 */
function scoreCandidate({ candidate, riskPlan, config }) {
  const w = config.scoring.weights;
  const breakdown = {};

  // 1. OTE overlap (and ideal 70.5% hit)
  breakdown.ote = candidate.oteEval?.overlaps ? w.ote : 0;
  breakdown.oteIdeal = candidate.oteEval?.containsIdeal ? w.oteIdeal : 0;

  // 2. PD array confluence (BPR / OB∩FVG / overlapping HTF or same-TF zones)
  let conf = 0;
  if (candidate.entryZone.type === 'BPR' || candidate.entryZone.type === 'OB_FVG') conf += 0.6;
  const htfConf = (candidate.confluences || []).some((z) => z.tf === 'M15' || z.tf === 'H4');
  const anyConf = (candidate.confluences || []).length > 0;
  if (htfConf) conf += 0.4;
  else if (anyConf) conf += 0.25;
  breakdown.confluence = round(clamp(conf, 0, 1) * w.confluence, 1);

  // 3. Displacement strength (linearly scaled from 1.2 to 3.0 x ATR)
  const str = candidate.displacement?.strength || 0;
  breakdown.displacement = round(clamp((str - 1.2) / (3.0 - 1.2), 0, 1) * w.displacement, 1);

  // 4. Strong HTF bias (D1 + H4 aligned)
  breakdown.strongBias = candidate.bias?.strength === 'STRONG' ? w.strongBias : round(w.strongBias * 0.4, 1);

  // 5. Swept pool weight (1..5 scaled)
  const pw = candidate.sweep?.weight ?? 2;
  breakdown.poolWeight = round(clamp(pw / 5, 0, 1) * w.poolWeight, 1);

  // 6. Previous day closed beyond PDH/PDL in bias direction
  breakdown.prevDayDelivery = candidate.bias?.prevDayDelivery ? w.prevDayDelivery : 0;

  // 7. CISD on the MSS leg
  breakdown.cisd = candidate.hasCisd ? w.cisd : 0;

  // 8. Final target RR >= 4
  const finalRR = riskPlan?.finalRR || 0;
  breakdown.finalRR = finalRR >= 4 ? w.finalRR : round(clamp((finalRR - 2) / 2, 0, 1) * w.finalRR, 1);

  const total = Math.min(100, Math.round(Object.values(breakdown).reduce((a, b) => a + b, 0)));
  const label = total >= config.scoring.highScore ? 'High' : total >= config.scoring.minScore ? 'Medium' : 'Low';
  return {
    total,
    label,
    passes: total >= config.scoring.minScore,
    minScore: config.scoring.minScore,
    breakdown,
  };
}

module.exports = { scoreCandidate };
