type Version = [major: number, minor: number, patch: number];

/**
 * Whether an npm range allows a version: `*`, `1`, `1.x`, `1.2.3`, `^`, `~`,
 * comparisons, and lists of them with spaces and `||`. Anything else, such as a
 * tag or a URL, allows none. A pre-release only matches itself and `*`.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const [release = "", preRelease] = version.split("+")[0]!.split(/-(.*)/);
  const actual = parse(release);
  return range.split("||").some((part) => {
    const conditions = part
      .trim()
      .replace(/([<>=^~])\s+/g, "$1")
      .split(/\s+/);
    if (conditions.every((text) => /^[*xX]?$/.test(text))) return true;
    if (conditions.length === 1 && /^=?v?/.exec(part.trim()) !== null) {
      if (part.trim().replace(/^=?v?/, "") === version) return true;
    }
    if (actual === undefined || preRelease !== undefined) return false;
    return conditions.every((text) => allows(text, actual));
  });
}

function allows(condition: string, actual: Version): boolean {
  const match =
    /^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(
      condition,
    );
  if (match === null) return /^[*xX]$/.test(condition);
  const [, operator = "=", ...texts] = match;
  const given = texts.filter((text) => text !== undefined && /^\d/.test(text));
  const [major = 0, minor = 0, patch = 0] = given.map(Number);
  const lowest: Version = [major, minor, patch];
  const above = (index: number): Version =>
    lowest.map((part, i) =>
      i < index ? part : i === index ? part + 1 : 0,
    ) as Version;
  const isFrom = compare(actual, lowest) >= 0;
  const isInGiven = isFrom && compare(actual, above(given.length - 1)) < 0;
  if (operator === "=") return isInGiven;
  if (operator === ">=") return isFrom;
  if (operator === "<") return !isFrom;
  if (operator === ">") return isFrom && !isInGiven;
  if (operator === "<=") return !isFrom || isInGiven;
  const firstNonZero = lowest.findIndex((part) => part > 0);
  const fixed =
    operator === "~"
      ? Math.min(1, given.length - 1)
      : Math.min(firstNonZero === -1 ? 2 : firstNonZero, given.length - 1);
  return isFrom && compare(actual, above(fixed)) < 0;
}

function parse(release: string): Version | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(release);
  return match === null
    ? undefined
    : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
