/**
 * SQLite `GLOB` dialect matching for project-relative POSIX paths:
 * `*` matches any run (including `/`), `?` one character, `[...]` a
 * character class, everything else literal. Compiled patterns are cached;
 * a pattern the dialect cannot express (an out-of-order range such as
 * `[z-a]`) compiles to `null` instead of throwing.
 */

const cache = new Map<string, RegExp | null>();

/** Compile `glob` to a RegExp, or `null` when it is not a valid pattern. */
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

/** `true` when `path` matches `glob`; invalid patterns match nothing. */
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
        // A leading `]` is a literal in SQLite but an empty class in
        // JavaScript (`[]a]`, `[^]a]`); escape it so the class reads the same.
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

/**
 * Suffixes the `affected-tests` recipe matches by default when `test_glob`
 * is omitted. Mirrors the `GLOB` list in `templates/recipes/affected-tests.sql`.
 */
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

/** `true` when `path` carries one of the default test suffixes. */
export function matchesDefaultTestSuffix(path: string): boolean {
  return DEFAULT_TEST_SUFFIXES.some((suffix) => path.endsWith(suffix));
}
