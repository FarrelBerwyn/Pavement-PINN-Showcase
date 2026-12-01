/**
 * Print the P5 fusion scenario matrix and the calibration harness over it.
 *   npx tsx scripts/location/fusion-scenarios.ts [out.json]
 * Synthetic scenarios: they check the rules, they are not a performance measurement.
 */
import fs from 'node:fs';
import { runFusionScenarios } from '../../server/v5/fusionScenarios';
import { evaluateFusionCalibration } from '../../server/v5/fusionCalibration';

const rows = runFusionScenarios().map(({ scenario, result }) => ({
  scenario: scenario.name,
  syntheticLabel: scenario.label,
  status: result.assessmentStatus,
  riskLevel: result.riskLevel,
  score: result.score,
  confidencePct: Math.round(result.confidenceBps / 100),
  coveragePct: Math.round(result.coverageBps / 100),
  contributing: result.contributing.map((c) => `${c.group}:${Math.round(c.effectiveBps / 100)}%`).join(' + ') || '-',
  recommended: result.recommendedReviewerAction
}));
const calibration = evaluateFusionCalibration(rows.map((r) => ({ score: r.score, label: r.syntheticLabel, provenance: 'SYNTHETIC' as const })));
console.table(rows);
// Confusion matrix at the status operating point the citizen sees: SUSPICIOUS or MOCK_DETECTED = flagged.
const flagged = (st: string) => st === 'SUSPICIOUS' || st === 'MOCK_DETECTED';
const cm = { tp: 0, fp: 0, tn: 0, fn: 0 };
for (const r of rows) {
  if (r.syntheticLabel === 'MANIPULATED') { if (flagged(r.status)) cm.tp++; else cm.fn++; }
  else if (flagged(r.status)) cm.fp++; else cm.tn++;
}
const statusOperatingPoint = { ...cm, precision: cm.tp + cm.fp ? +(cm.tp / (cm.tp + cm.fp)).toFixed(4) : null, recall: cm.tp + cm.fn ? +(cm.tp / (cm.tp + cm.fn)).toFixed(4) : null, falsePositiveRate: cm.fp + cm.tn ? +(cm.fp / (cm.fp + cm.tn)).toFixed(4) : null, misses: rows.filter((r) => r.syntheticLabel === 'MANIPULATED' && !flagged(r.status)).map((r) => r.scenario) };
console.log('Status operating point (SYNTHETIC scenarios, not field accuracy):', JSON.stringify(statusOperatingPoint, null, 2));
console.log(JSON.stringify({ datasetStatus: calibration.datasetStatus, validated: calibration.validated, thresholds: calibration.thresholds, brierScore: calibration.brierScore, notes: calibration.notes }, null, 2));
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ generatedAt: new Date().toISOString(), datasetStatus: 'SYNTHETIC_ONLY', productionCalibration: 'BLOCKED: no labelled real-world dataset', rows, statusOperatingPoint, calibration }, null, 2));
