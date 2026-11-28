import { referenceManifest } from '../../server/runtime/referenceData';

/**
 * True when the original docs/v5 + docs/v6 data pack is installed. The repository ships a
 * reconstructed partial pack; tests that pin rows only the original pack has are skipped (not
 * failed) without it, and say why.
 */
export const FULL_REFERENCE_DATA = referenceManifest().pack === 'original-full';
export const NEEDS_FULL_PACK: string | false = FULL_REFERENCE_DATA ? false : 'needs the original price data pack (docs/REFERENCE_DATA.md)';
