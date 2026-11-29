/**
 * Coordinates on public endpoints are rounded to 4 decimals (about 11 m): enough to find the
 * pothole on a map, not enough to pin a reporter's doorstep. Staff endpoints keep full precision.
 */
export const PUBLIC_COORDINATE_DECIMALS = 4;

export function publicCoordinate(microDegrees: number): number {
  return Math.round(microDegrees / 100) / 1e4;
}
