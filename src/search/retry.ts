/** 30m → 1h → 3h → 6h → 12h → 1d, then once per day, scaled by the configured bounds. */
export function retryBackoffMinutes(failCount: number, minMinutes: number, maxMinutes: number): number {
  const base = Math.max(1, minMinutes);
  const max = Math.max(base, maxMinutes);
  const steps = [base, base * 2, base * 6, base * 12, base * 24, max];
  return Math.min(max, steps[Math.min(Math.max(failCount, 1) - 1, steps.length - 1)]!);
}
