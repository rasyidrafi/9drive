const UNIT_NORM_TOLERANCE = 0.001

export function isUnitNorm(norm: number): boolean {
  return Math.abs(norm - 1) <= UNIT_NORM_TOLERANCE
}
