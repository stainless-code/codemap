export function diffRows<T>(
  baseline: readonly T[],
  current: readonly T[],
  keyForRow: (row: T) => string = JSON.stringify,
): { added: T[]; removed: T[] } {
  const countKeys = (rows: readonly T[]) => {
    const m = new Map<string, number>();
    for (const r of rows) {
      const k = keyForRow(r);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const baseCounts = countKeys(baseline);
  const curCounts = countKeys(current);

  const added: T[] = [];
  for (const r of current) {
    const k = keyForRow(r);
    const remaining = baseCounts.get(k) ?? 0;
    if (remaining > 0) baseCounts.set(k, remaining - 1);
    else added.push(r);
  }
  const removed: T[] = [];
  for (const r of baseline) {
    const k = keyForRow(r);
    const remaining = curCounts.get(k) ?? 0;
    if (remaining > 0) curCounts.set(k, remaining - 1);
    else removed.push(r);
  }
  return { added, removed };
}
