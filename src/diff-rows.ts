interface KeyedRow<T> {
  row: T;
  key: string;
}

export function diffRows<T>(
  baseline: readonly T[],
  current: readonly T[],
  keyForRow: (row: T) => string = JSON.stringify,
): { added: T[]; removed: T[] } {
  const withKey = (row: T) => ({ row, key: keyForRow(row) });
  const before = baseline.map(withKey);
  const after = current.map(withKey);
  return {
    added: unmatchedRows(after, before),
    removed: unmatchedRows(before, after),
  };
}

function unmatchedRows<T>(
  rows: readonly KeyedRow<T>[],
  others: readonly KeyedRow<T>[],
): T[] {
  const counts = new Map<string, number>();
  for (const { key } of others) counts.set(key, (counts.get(key) ?? 0) + 1);
  const unmatched: T[] = [];
  for (const { row, key } of rows) {
    const remaining = counts.get(key) ?? 0;
    if (remaining > 0) counts.set(key, remaining - 1);
    else unmatched.push(row);
  }
  return unmatched;
}
