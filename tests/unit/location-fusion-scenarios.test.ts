/** P5 calibration harness: the scenario matrix obeys the fusion rules. Synthetic, not a performance claim. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { runFusionScenarios } from '../../server/v5/fusionScenarios';
import { evaluateFusionCalibration } from '../../server/v5/fusionCalibration';
import { nativeClaimRequestHash } from '../../server/v5/playIntegrity';

const results = runFusionScenarios();

for (const { scenario, result } of results) {
  test(`scenario: ${scenario.name}`, () => {
    const e = scenario.expect;
    const groups = result.contributing.map((c) => c.group);
    if (e.riskLevel) assert.equal(result.riskLevel, e.riskLevel, `risk level, score ${result.score}`);
    if (e.scoreMax !== undefined) assert.ok(result.score <= e.scoreMax, `score ${result.score} > ${e.scoreMax}`);
    if (e.scoreMin !== undefined) assert.ok(result.score >= e.scoreMin, `score ${result.score} < ${e.scoreMin}`);
    if (e.contributingGroups) assert.deepEqual([...groups].sort(), [...e.contributingGroups].sort());
    for (const g of e.noContribution ?? []) assert.equal(groups.includes(g), false, `${g} must not contribute`);
    if (e.recommended) assert.equal(result.recommendedReviewerAction, e.recommended);
    if (e.status) assert.equal(result.assessmentStatus, e.status);
    // One status everywhere: a verified non-browser indicator can never sit under a NORMAL status.
    if (groups.some((g) => ['NATIVE_MOCK', 'APP_INTEGRITY', 'GNSS_SIGNAL', 'PROVIDER_LOCATION_SPOOFING'].includes(g))) {
      assert.ok(['SUSPICIOUS', 'MOCK_DETECTED'].includes(result.assessmentStatus), `status ${result.assessmentStatus} with ${groups}`);
    }
    // Cross-layer reasons are mirrored in P1 for the status but never counted twice in fusion.
    assert.ok(result.evidence.every((x) => !x.id.startsWith('P1:PLAY_INTEGRITY') && !x.id.startsWith('P1:GNSS_')));
    // Rules that hold for every scenario.
    assert.equal(new Set(groups).size, groups.length, 'one contribution per correlation group');
    const expected = Math.round((1 - result.contributing.reduce((acc, c) => acc * (1 - c.effectiveBps / 10_000), 1)) * 100);
    assert.equal(result.score, expected, 'score is the noisy-OR of the group maxima');
    for (const c of result.contributing) {
      const strongest = Math.max(...result.evidence.filter((x) => x.group === c.group).map((x) => x.effectiveBps));
      assert.equal(c.effectiveBps, strongest, `${c.group}: strongest item counts, not the sum`);
    }
    assert.ok(result.evidence.filter((x) => x.availability !== 'AVAILABLE').every((x) => x.effectiveBps === 0), 'missing evidence never adds risk');
    assert.ok(result.evidence.every((x) => x.source && x.sourceClass && x.provenance && x.limitation && x.reasonCode), 'every item is explainable');
    assert.equal(result.assessmentStatus, scenario.input.p1.detectionStatus, 'fusion never changes the status');
  });
}

test('correlated evidence: removing the weaker same-source item does not change the score', () => {
  const corr = results.find((r) => r.scenario.name.startsWith('correlated'))!.result;
  const browser = corr.evidence.filter((e) => e.group === 'BROWSER_GPS_FEED' && e.effectiveBps > 0);
  assert.ok(browser.length >= 2, 'the scenario really has several same-source indicators');
  assert.equal(corr.score, Math.round(Math.max(...browser.map((e) => e.effectiveBps)) / 100));
});

test('independent sources combine (noisy-OR above any single group), correlated ones do not', () => {
  const single = results.find((r) => r.scenario.name.startsWith('missing evidence'))!.result;
  const multi = results.find((r) => r.scenario.name.startsWith('independent'))!.result;
  assert.ok(multi.score > single.score);
  assert.ok(multi.score > Math.max(...multi.contributing.map((c) => Math.round(c.effectiveBps / 100))));
});

test('missing and unavailable providers give the same risk; only coverage and confidence differ', () => {
  const missing = results.find((r) => r.scenario.name.startsWith('missing evidence'))!.result;
  const timeout = results.find((r) => r.scenario.name.startsWith('provider unavailable'))!.result;
  const withVerifiedProvider = results.find((r) => r.scenario.name.startsWith('independent'))!.result;
  assert.equal(missing.score, timeout.score);
  assert.equal(missing.coverageBps, timeout.coverageBps);
  assert.ok(withVerifiedProvider.coverageBps > missing.coverageBps, 'a verified provider raises coverage');
});

test('confidence and coverage are separate measures', () => {
  const normal = results.find((r) => r.scenario.name === 'normal PWA report')!.result;
  const poor = results.find((r) => r.scenario.name.startsWith('poor GPS'))!.result;
  assert.equal(normal.coverageBps, poor.coverageBps, 'same layers collected');
  assert.ok(poor.confidenceBps < normal.confidenceBps, 'quality limitation lowers confidence only');
});

test('calibration harness over the synthetic matrix: metrics computed, never reported as validated', () => {
  const report = evaluateFusionCalibration(results.map(({ scenario, result }) => ({ score: result.score, label: scenario.label, provenance: 'SYNTHETIC' as const })));
  assert.equal(report.datasetStatus, 'SYNTHETIC_ONLY');
  assert.equal(report.validated, false);
  assert.equal(report.rows, results.length);
  assert.ok(report.notes.some((n) => /not a performance claim/.test(n)));
});

test('binding: changing gnssSha256 after the token was issued breaks the request hash', () => {
  const claim = { version: 1 as const, platform: 'ANDROID_NATIVE' as const, captureSessionId: '3f1c2a7e-9b4d-4e8a-8c1f-2d6b7a9e0c11', sequence: 1, capturedAt: '2026-11-30T03:00:00.000Z', latitude: -6.2006213, longitude: 106.8574412, accuracyM: 6.5, speedMps: null, altitudeM: null, headingDeg: null, mockFlag: false };
  const issued = nativeClaimRequestHash({ ...claim, gnssSha256: 'a'.repeat(64) });
  assert.notEqual(nativeClaimRequestHash({ ...claim, gnssSha256: 'b'.repeat(64) }), issued);
  assert.notEqual(nativeClaimRequestHash(claim), issued, 'dropping the digest also breaks it');
  // Published test vectors (docs/ANDROID_NATIVE_CONTRACT.md) stay stable.
  assert.equal(nativeClaimRequestHash(claim), 'CMcGiny0WP73Tkdy8aLRNASJuv4vr4UcNkHCUhx1B4o');
});
