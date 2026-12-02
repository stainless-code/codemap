/**
 * Short repeated snippets (well under `clones.minTokens`) — the detector must
 * never report these, and their bodies differ so `duplicates` ignores them too.
 */
export function clampPercent(value: number): number {
  const normalised = value.toString().trim();
  return Math.min(100, Math.max(0, Number(normalised)));
}

export function describePercent(value: number): string {
  const normalised = value.toString().trim();
  return `${Math.min(100, Math.max(0, Number(normalised)))}%`;
}
