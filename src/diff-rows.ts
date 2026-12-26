export function diffRows<T>(
  baseline: readonly T[],
  current: readonly T[],
  keyForRow: (row: T) => string = JSON.stringify,
): { added: T[]; removed: T[] } {
  const baselineKeys = baseline.map((row) => keyForRow(row));
  const currentKeys = current.map((row) => keyForRow(row));
  return {
    added: unmatchedRows(current, currentKeys, baselineKeys),
    removed: unmatchedRows(baseline, baselineKeys, currentKeys),
  };
}

function unmatchedRows<T>(
  rows: readonly T[],
  keys: readonly string[],
  otherKeys: readonly string[],
): T[] {
  const counts = new Map<string, number>();
  for (const key of otherKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return rows.filter((_, i) => {
    const key = keys[i]!;
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) counts.set(key, remaining - 1);
    return remaining === 0;
  });
}
