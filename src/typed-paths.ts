import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { canonicalFsPath } from "./path-containment";
import { toProjectPath } from "./repo-paths";

const STARTS_WITH_PATTERN = /^[^/\\]*[*?[{]/;

export type TypedPaths = ReturnType<typeof createTypedPaths>;

export function createTypedPaths(root: string, here = process.cwd()) {
  const isHereRoot =
    root === here || canonicalFsPath(root) === canonicalFsPath(here);

  function fromHere(typed: string): string | undefined {
    if (isHereRoot || typed === "" || isAbsolute(typed)) return undefined;
    const path = toProjectPath(root, resolve(here, typed));
    if (!isInProject(path)) return undefined;
    return path !== "" && /[/\\]$/.test(typed) ? `${path}/` : path;
  }

  function partsMissing(path: string): number {
    let missing = 0;
    let part = path;
    while (part !== "." && !existsSync(join(root, part))) {
      part = dirname(part);
      missing++;
    }
    return missing;
  }

  function inProject(typed: string): string {
    const path = fromHere(typed);
    if (path === undefined) return typed;
    const missing = partsMissing(path);
    if (missing === 0) return path;
    if (STARTS_WITH_PATTERN.test(typed)) return typed;
    const unmoved = toProjectPath(root, typed);
    return isInProject(unmoved) && partsMissing(unmoved) < missing
      ? typed
      : path;
  }

  function inProjectIfFile(typed: string): string {
    const path = fromHere(typed);
    if (path === undefined) return typed;
    const stat = statSync(join(root, path), { throwIfNoEntry: false });
    return stat?.isFile() ? path : typed;
  }

  function toOpen(typed: string): string {
    if (existsSync(resolve(here, typed))) return typed;
    const path = resolve(root, typed);
    return existsSync(path) ? path : typed;
  }

  return { inProject, inProjectIfFile, toOpen };
}

function isInProject(path: string): boolean {
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}
