import { posix, relative, resolve, sep } from "node:path";

import type { FileSystemAdapter } from "tinyglobby";

import { tinyglobby } from "./lazy-packages";

export interface GlobOptions {
  readonly ignore?: readonly string[];
  readonly fs?: FileSystemAdapter | undefined;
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
      fs: options?.fs,
    },
  );
}

export function globPaths(
  pattern: string | readonly string[],
  paths: readonly string[],
  options?: Pick<GlobOptions, "ignore">,
): string[] {
  const root = resolve("/");
  const folders = new Map<string, Map<string, "file" | "folder">>();
  const add = (path: string, kind: "file" | "folder"): void => {
    const folder = posix.dirname(path);
    const entries = folders.get(folder);
    if (entries !== undefined) {
      entries.set(posix.basename(path), kind);
      return;
    }
    folders.set(folder, new Map([[posix.basename(path), kind]]));
    if (folder !== ".") add(folder, "folder");
  };
  for (const path of paths) add(path, "file");
  const readdirSync = (folder: string) =>
    [
      ...(folders.get(relative(root, folder).split(sep).join("/") || ".") ??
        []),
    ].map(([name, kind]) => ({
      name,
      isFile: () => kind === "file",
      isDirectory: () => kind === "folder",
      isSymbolicLink: () => false,
    }));
  return globSync(pattern, root, {
    ...options,
    fs: { readdirSync } as unknown as GlobOptions["fs"],
  });
}
