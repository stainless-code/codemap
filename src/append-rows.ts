/**
 * Append without `target.push(...rows)`: that throws `RangeError` from roughly
 * 120,000 rows on.
 */
export function appendRows<T>(target: T[], rows: readonly T[]): void {
  for (const row of rows) target.push(row);
}
