/**
 * Calibration harness for the location fusion score (P5). Computes precision, recall, false
 * positive / negative rates per threshold and a Brier score from labelled rows. It refuses to
 * call a result "validated" unless the rows are real-world, ground-truth labelled pilot data.
 */
export interface LabelledRow {
  /** Fusion score 0..100. */
  score: number;
  /** Ground truth established outside the system (field check, controlled spoofing trial). */
  label: 'MANIPULATED' | 'GENUINE';
  provenance: 'REAL_WORLD_PILOT' | 'CONTROLLED_FIELD_TRIAL' | 'SYNTHETIC';
}

export interface ThresholdMetrics { threshold: number; tp: number; fp: number; tn: number; fn: number; precision: number | null; recall: number | null; falsePositiveRate: number | null; falseNegativeRate: number | null }

export interface CalibrationReport {
  datasetStatus: 'EMPTY' | 'SYNTHETIC_ONLY' | 'MIXED_WITH_SYNTHETIC' | 'REAL_WORLD';
  validated: boolean;
  rows: number;
  positives: number;
  negatives: number;
  thresholds: ThresholdMetrics[];
  brierScore: number | null;
  notes: string[];
}

const ratio = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 10_000) / 10_000);

export function evaluateFusionCalibration(rows: readonly LabelledRow[], thresholds: readonly number[] = [15, 25, 35, 50]): CalibrationReport {
  const clean = rows.filter((r) => Number.isFinite(r.score) && r.score >= 0 && r.score <= 100 && (r.label === 'MANIPULATED' || r.label === 'GENUINE'));
  const synthetic = clean.filter((r) => r.provenance === 'SYNTHETIC').length;
  const datasetStatus = clean.length === 0 ? 'EMPTY' : synthetic === clean.length ? 'SYNTHETIC_ONLY' : synthetic > 0 ? 'MIXED_WITH_SYNTHETIC' : 'REAL_WORLD';
  const positives = clean.filter((r) => r.label === 'MANIPULATED').length;
  const negatives = clean.length - positives;
  const metrics = thresholds.map((threshold) => {
    let tp = 0, fp = 0, tn = 0, fn = 0;
    for (const r of clean) {
      const flagged = r.score >= threshold;
      if (r.label === 'MANIPULATED') { if (flagged) tp++; else fn++; } else if (flagged) fp++; else tn++;
    }
    return { threshold, tp, fp, tn, fn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), falsePositiveRate: ratio(fp, fp + tn), falseNegativeRate: ratio(fn, fn + tp) };
  });
  const brier = clean.length ? Math.round(clean.reduce((s, r) => s + (r.score / 100 - (r.label === 'MANIPULATED' ? 1 : 0)) ** 2, 0) / clean.length * 10_000) / 10_000 : null;
  // A minimal bar before any number may be quoted: real data and both classes represented.
  const validated = datasetStatus === 'REAL_WORLD' && positives >= 30 && negatives >= 100;
  const notes = [
    ...(datasetStatus !== 'REAL_WORLD' ? ['Metrics are not a performance claim: the dataset is not real-world ground truth only.'] : []),
    ...(datasetStatus === 'REAL_WORLD' && !validated ? ['Too few labelled rows (need ≥30 manipulated and ≥100 genuine) to quote precision or recall.'] : []),
    'The score is uncalibrated; the Brier score shows how far it is from a probability.'
  ];
  return { datasetStatus, validated, rows: clean.length, positives, negatives, thresholds: metrics, brierScore: brier, notes };
}
