/**
 * Evaluate the location fusion score against labelled rows.
 *   npx tsx scripts/location/evaluate-fusion.ts <labelled.json>
 * The file is an array of { score, label: MANIPULATED|GENUINE, provenance: REAL_WORLD_PILOT|CONTROLLED_FIELD_TRIAL|SYNTHETIC }.
 * Exit code 2 when the dataset cannot support a performance claim.
 */
import fs from 'node:fs';
import { evaluateFusionCalibration, type LabelledRow } from '../../server/v5/fusionCalibration';

const file = process.argv[2];
if (!file) {
  console.error('usage: tsx scripts/location/evaluate-fusion.ts <labelled.json>');
  process.exit(1);
}
const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as LabelledRow[];
const report = evaluateFusionCalibration(rows);
console.log(JSON.stringify(report, null, 2));
process.exit(report.validated ? 0 : 2);
