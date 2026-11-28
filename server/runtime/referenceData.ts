/**
 * Reference data (authority directories, wage and price tables, report template) loaded from
 * `docs/v5` and `docs/v6`. The server must boot even when a pack is incomplete: every reader here
 * returns an empty table for a missing file and records it, so the feature that needs it can say
 * "data not loaded" instead of inventing a number, and /api/health can list what is missing.
 *
 * Override the root with REFERENCE_DATA_DIR (it must contain v5/ and v6/ like docs/).
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './repoRoot';

export interface ReferenceFileStatus {
  file: string;
  available: boolean;
  rows: number | null;
}

export interface ReferencePackManifest {
  pack: 'original-full' | 'reconstructed-partial' | 'unknown';
  version: string | null;
  note: string | null;
}

const seen = new Map<string, ReferenceFileStatus>();
const warned = new Set<string>();

/** Root that holds v5/ and v6/ (default: <repo>/docs, then <cwd>/docs). */
export function referenceRoot(): string {
  const fromEnv = process.env.REFERENCE_DATA_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const candidates = [path.join(process.cwd(), 'docs'), path.join(REPO_ROOT, 'docs')];
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'v5'))) ?? candidates[0];
}

export function referencePath(...parts: string[]): string {
  return path.join(referenceRoot(), ...parts);
}

function note(rel: string, status: ReferenceFileStatus): void {
  seen.set(rel, status);
  if (!status.available && !warned.has(rel) && process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
    warned.add(rel);
    console.warn(`[reference-data] ${rel} is not installed; features that need it report "data belum dimuat".`);
  }
}

/** Minimal RFC 4180 reader (quoted fields, doubled quotes, CRLF), identical to the v5 one. */
export function parseCsvText(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((cell) => cell !== '')) rows.push(row); }
  const [header, ...body] = rows;
  if (!header) return [];
  return body.map((cells) => Object.fromEntries(header.map((h, i) => [h.trim(), cells[i] ?? ''])));
}

/** Reads `<root>/<rel>` as CSV. Missing file → [] and a recorded gap; never throws for absence. */
export function readReferenceCsv(rel: string): Record<string, string>[] {
  const file = referencePath(rel);
  if (!fs.existsSync(file)) {
    note(rel, { file: rel, available: false, rows: null });
    return [];
  }
  const rows = parseCsvText(fs.readFileSync(file, 'utf8'));
  note(rel, { file: rel, available: true, rows: rows.length });
  return rows;
}

export function readReferenceJson<T>(rel: string, fallback: T): T {
  const file = referencePath(rel);
  if (!fs.existsSync(file)) {
    note(rel, { file: rel, available: false, rows: null });
    return fallback;
  }
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  note(rel, { file: rel, available: true, rows: Array.isArray(value) ? value.length : null });
  return value;
}

export function readReferenceText(rel: string): string | null {
  const file = referencePath(rel);
  if (!fs.existsSync(file)) {
    note(rel, { file: rel, available: false, rows: null });
    return null;
  }
  note(rel, { file: rel, available: true, rows: null });
  return fs.readFileSync(file, 'utf8');
}

export function referenceManifest(): ReferencePackManifest {
  const file = referencePath('REFERENCE_DATA_MANIFEST.json');
  if (!fs.existsSync(file)) return { pack: 'unknown', version: null, note: null };
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ReferencePackManifest>;
    const pack = m.pack === 'original-full' || m.pack === 'reconstructed-partial' ? m.pack : 'unknown';
    return { pack, version: m.version ?? null, note: m.note ?? null };
  } catch {
    return { pack: 'unknown', version: null, note: 'Manifest is not valid JSON.' };
  }
}

/** Every reference file touched since boot, for /api/health and the admin overview. */
export function referenceStatus(): { root: string; manifest: ReferencePackManifest; files: ReferenceFileStatus[]; missing: string[] } {
  const files = [...seen.values()].sort((a, b) => a.file.localeCompare(b.file));
  return { root: path.relative(process.cwd(), referenceRoot()) || '.', manifest: referenceManifest(), files, missing: files.filter((f) => !f.available).map((f) => f.file) };
}
