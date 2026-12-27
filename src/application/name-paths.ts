const PATHS_NAMED = 3;

export function count(amount: number, one: string): string {
  return `${amount.toLocaleString("en-US")} ${one}${amount === 1 ? "" : "s"}`;
}

export function namePaths(paths: readonly string[]): string {
  const more = paths.length - PATHS_NAMED;
  const named = paths.slice(0, PATHS_NAMED).join(", ");
  return more > 0 ? `${named} and ${more} more` : named;
}
