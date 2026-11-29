/**
 * npm run bootstrap:agency -- --id dpupr-karawang --name "Dinas PUPR Kabupaten Karawang" \
 *   --kind KABUPATEN --region 3215 --authority pemkab-karawang \
 *   --jurisdiction "Karawang|KABUPATEN|SK Bupati 12/2024" --om-name "Nama OM" [--om-title "Kepala Seksi"] \
 *   [--data-dir .data]
 * npm run bootstrap:agency -- --reissue-code --id dpupr-karawang   # first code lost before first sign-in
 *
 * Creates an agency and its first Operations Manager (docs/DEPLOY_ID.md). Missing values are asked
 * for when run in a terminal. The sign-in code is printed ONCE and never stored in plain text;
 * the OM chooses a PIN at first sign-in. Stop the server first.
 */
import readline from 'node:readline/promises';
import { BootstrapError, bootstrapAgency, reissueFirstCode, type BootstrapInput } from '../../server/v6/bootstrapAgency';

const argv = process.argv.slice(2);
const one = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const many = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));

async function main() {
  if (argv.includes('--reissue-code')) {
    const result = reissueFirstCode(one('data-dir') ?? process.env.DATA_DIR ?? '.data', one('id') ?? '');
    console.log(`\nKode baru untuk ${result.memberId} (audit seq ${result.eventSeq}); kode lama tidak berlaku lagi.\n\n      ${result.code}\n`);
    return;
  }
  const values: Record<string, string | undefined> = { id: one('id'), name: one('name'), kind: one('kind'), region: one('region'), authority: one('authority'), 'om-name': one('om-name'), 'om-title': one('om-title') };
  let jurisdictions = many('jurisdiction');
  const missing = Object.entries(values).filter(([k, v]) => !v && k !== 'om-title').map(([k]) => k);
  if ((missing.length || jurisdictions.length === 0) && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask: Record<string, string> = { id: 'ID instansi (contoh dpupr-karawang)', name: 'Nama instansi', kind: 'Jenis (NASIONAL/PROVINSI/KABUPATEN/KOTA/DESA/TOL)', region: 'Kode wilayah BPS (contoh 3215)', authority: 'Authority id, pisahkan koma (contoh pemkab-karawang)', 'om-name': 'Nama Operations Manager pertama' };
    for (const key of missing) values[key] = (await rl.question(`${ask[key]}: `)).trim();
    if (jurisdictions.length === 0) jurisdictions = [(await rl.question('Wilayah kewenangan "adminArea|roadStatus|SK" (contoh Karawang|KABUPATEN|SK Bupati 12/2024): ')).trim()];
    rl.close();
  }
  const input: BootstrapInput = {
    dataDir: one('data-dir') ?? process.env.DATA_DIR ?? '.data',
    agency: { id: values.id ?? '', name: values.name ?? '', kind: (values.kind ?? '').toUpperCase() as BootstrapInput['agency']['kind'], region: values.region ?? '', authorityIds: (values.authority ?? '').split(',').map((s) => s.trim()).filter(Boolean) },
    jurisdictions: jurisdictions.filter(Boolean).map((j) => { const [adminArea = '', roadStatus = '', decree = ''] = j.split('|'); return { adminArea, roadStatus, decreeRefs: decree.trim() ? [decree.trim()] : [] }; }),
    om: { name: values['om-name'] ?? '', title: values['om-title'] ?? 'Operations Manager' }
  };
  const result = bootstrapAgency(input);
  console.log(`\nInstansi ${result.agencyId} dibuat; Operations Manager pertama: ${result.memberId} (audit seq ${result.eventSeq}).`);
  console.log('\n  KODE MASUK (hanya ditampilkan SEKALI, tidak disimpan):');
  console.log(`\n      ${result.code}\n`);
  console.log('Berikan kode ini langsung kepada OM. Saat masuk pertama kali di /login/, OM membuat PIN sendiri.');
  console.log('Kode tidak bisa dibaca ulang. Kalau hilang sebelum OM masuk pertama kali: npm run bootstrap:agency -- --reissue-code --id ' + result.agencyId);
}

main().catch((error) => {
  console.error(error instanceof BootstrapError ? `\n✘ ${error.message}` : error);
  process.exitCode = 1;
});
