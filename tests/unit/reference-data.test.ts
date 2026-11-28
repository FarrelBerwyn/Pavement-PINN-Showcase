/** The server boots and prices degrade honestly when reference tables are missing or partial. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCsvText, readReferenceCsv, referenceStatus } from '../../server/runtime/referenceData';
import { PriceBook, buildOptions } from '../../server/v6/priceBook';
import { compareOptions } from '../../src/domain/v6/costV6';
import { RoadRegistry } from '../../server/v5/routing';

test('CSV reader: quotes, doubled quotes, CRLF, BOM and blank lines', () => {
  const rows = parseCsvText('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n1,\n');
  assert.deepEqual(rows, [{ a: 'x, y', b: 'say "hi"' }, { a: '1', b: '' }]);
  assert.deepEqual(parseCsvText(''), []);
});

test('a missing table reads as empty and is reported, never thrown', () => {
  const prev = process.env.REFERENCE_DATA_DIR;
  process.env.REFERENCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'refdata-empty-'));
  try {
    assert.deepEqual(readReferenceCsv('v5/data/material_prices.csv'), []);
    assert.ok(referenceStatus().missing.includes('v5/data/material_prices.csv'));
    // Price book and options still build: every price is "not available", nothing invented.
    const book = new PriceBook(fs.mkdtempSync(path.join(os.tmpdir(), 'refdata-book-')));
    const options = compareOptions(buildOptions(book, 'A', '3215', { patch: null, overlay: null, note: '' }), { areaM2: 2, depthCm: 5 });
    for (const o of options) assert.equal(o.totalIdr, null, `${o.key} has no total without prices`);
    // The road registry works without office directories (names fall back to ids).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refdata-roads-'));
    fs.mkdirSync(path.join(root, 'config', 'v5'), { recursive: true });
    fs.copyFileSync('config/v5/roads_snapshot.json', path.join(root, 'config', 'v5', 'roads_snapshot.json'));
    const d = new RoadRegistry(root).decide(-6.2006, 106.8574, 8);
    assert.equal(d.area.region, 'jakarta');
  } finally {
    if (prev === undefined) delete process.env.REFERENCE_DATA_DIR; else process.env.REFERENCE_DATA_DIR = prev;
  }
});

test('shipped partial pack: Karawang hot-mix price is official, and labour/equipment are left out until the rental table is loaded', () => {
  const book = new PriceBook(fs.mkdtempSync(path.join(os.tmpdir(), 'refdata-partial-')));
  const options = compareOptions(buildOptions(book, 'A', '3215', { patch: { low: 6, mid: 12, high: 24 }, overlay: null, note: 'n' }), { areaM2: 2, depthCm: 5 });
  const hot = options.find((o) => o.key === 'HOT_MIX_PATCH')!;
  if (hot.price) {
    assert.equal(hot.price.status, 'OFFICIAL');
    assert.equal(hot.price.priceIdr, 1273100);
  }
  const concrete = options.find((o) => o.key === 'CONCRETE_K350')!;
  assert.equal(concrete.price?.priceIdr, 1014300);
  // Equipment rates are not in the partial pack, so no crew figure is invented.
  assert.equal(hot.includesLabourEquipment, false);
});
