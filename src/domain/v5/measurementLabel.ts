/**
 * How a damage size is shown. `areaStatus` stays as stored (MEASURED with a marker card in the
 * photo, otherwise AI_ESTIMATE for historical reasons), but a size the inspector typed without a
 * marker card is the inspector's input, not an AI output, so it is shown as such.
 */
export const INPUT_NO_MARKER_LABEL = 'MASUKAN – tanpa kartu penanda';

export type SizeDisplayKind = 'MEASURED' | 'INPUT_NO_MARKER';

export function sizeDisplayKind(areaStatus: string | null | undefined): SizeDisplayKind {
  return areaStatus === 'MEASURED' ? 'MEASURED' : 'INPUT_NO_MARKER';
}
