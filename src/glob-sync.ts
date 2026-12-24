import { tinyglobby } from "./lazy-packages";

export interface GlobOptions {
  readonly ignore?: readonly string[];
}

/**
 * Glob files relative to `cwd` (dotfiles included). tinyglobby on both runtimes
 * — `Bun.Glob` has no `ignore` option.
 */
export function globSync(
  pattern: string | readonly string[],
  cwd: string,
  options?: GlobOptions,
): string[] {
  return tinyglobby().globSync(
    typeof pattern === "string" ? pattern : [...pattern],
    {
      cwd,
      dot: true,
      absolute: false,
      expandDirectories: false,
      // without this `.cursor/rules/*` → `.agents/rules/*` get indexed twice.
      followSymbolicLinks: false,
      ignore: options?.ignore === undefined ? undefined : [...options.ignore],
    },
  );
}
