/** External: Node loads its language data for `toLocaleString`, 5 % of the time of a lookup. */
export function formatCount(count: number): string {
  return String(count).replace(/\B(?=(?:\d{3})+$)/g, ",");
}
