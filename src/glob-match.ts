const cache = new Map<string, RegExp | null>();

export function compileSqliteGlob(glob: string): RegExp | null {
  const cached = cache.get(glob);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null;
  try {
    compiled = new RegExp(`^${globBody(glob)}$`);
  } catch {
    compiled = null;
  }
  cache.set(glob, compiled);
  return compiled;
}

export function globMatches(glob: string, path: string): boolean {
  const compiled = compileSqliteGlob(glob);
  return compiled !== null && compiled.test(path);
}

function globBody(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      out += ".*";
    } else if (ch === "?") {
      out += ".";
    } else if (ch === "[") {
      let j = i + 1;
      if (glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      while (j < glob.length && glob[j] !== "]") j++;
      if (j >= glob.length) {
        out += "\\[";
      } else {
        // External: in SQLite a leading `]` is a literal; in JavaScript it
        // closes an empty class (`[]a]`, `[^]a]`).
        let body = glob.slice(i + 1, j).replace(/\\/g, "\\\\");
        if (body.startsWith("]")) body = `\\${body}`;
        else if (body.startsWith("^]")) body = `^\\${body.slice(1)}`;
        out += `[${body}]`;
        i = j;
      }
    } else {
      out += ch.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  return out;
}

/** Mirrors the `GLOB` list in `AFFECTED_TESTS_SQL`. */
export const DEFAULT_TEST_SUFFIXES: readonly string[] = [
  ".test.ts",
  ".test.tsx",
  ".spec.ts",
  ".spec.tsx",
  ".test.js",
  ".spec.js",
  ".test.jsx",
  ".spec.jsx",
  ".test.mts",
  ".spec.mts",
  ".test.cts",
  ".spec.cts",
  ".test.mjs",
  ".spec.mjs",
  ".test.cjs",
  ".spec.cjs",
];

export function matchesDefaultTestSuffix(path: string): boolean {
  return DEFAULT_TEST_SUFFIXES.some((suffix) => path.endsWith(suffix));
}
