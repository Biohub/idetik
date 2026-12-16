export function nonNegative(
  value: number | undefined,
  fallback: number
): number {
  value ??= fallback;
  return Number.isFinite(value) ? Math.max(value, 0) : fallback;
}
