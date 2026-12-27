import { existsSync } from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";

import { projectRelativePathLexicalThenCanonical } from "./path-containment";

export interface ProjectPathOpts {
  knownPaths?: { has(path: string): boolean };
  preserveUnchanged?: boolean;
}

export function findGitTop(projectRoot: string): string | undefined {
  for (let dir = resolve(projectRoot); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

function slashify(path: string): string {
  return sep === "\\" ? path.split("\\").join("/") : path;
}

function normalizePosix(path: string): string {
  return path === "" ? path : posix.normalize(path);
}

function relativeToRoot(root: string, absolute: string): string {
  return (
    projectRelativePathLexicalThenCanonical(root, absolute) ??
    normalizePosix(slashify(relative(root, absolute)))
  );
}

export function projectRepoPrefix(projectRoot: string): string {
  const root = resolve(projectRoot);
  const top = findGitTop(root);
  if (top === undefined || top === root) return "";
  return slashify(relative(top, root))
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

function isKnown(
  root: string,
  rel: string,
  knownPaths: { has(path: string): boolean } | undefined,
): boolean {
  if (knownPaths?.has(rel)) return true;
  return existsSync(join(root, rel));
}

function resolvePath(
  root: string,
  prefix: string,
  path: string,
  opts?: ProjectPathOpts,
): string {
  if (isAbsolute(path)) {
    const rel = relativeToRoot(root, path);
    if (opts?.preserveUnchanged && (rel === ".." || rel.startsWith("../"))) {
      return path;
    }
    return rel;
  }
  const candidate = normalizePosix(slashify(path));
  const unchanged = opts?.preserveUnchanged ? path : candidate;
  if (prefix === "") return unchanged;
  const head = `${prefix}/`;
  if (candidate !== prefix && !candidate.startsWith(head)) {
    return unchanged;
  }
  if (isKnown(root, candidate, opts?.knownPaths)) return unchanged;
  return candidate === prefix
    ? ""
    : normalizePosix(candidate.slice(head.length));
}

export function toProjectPath(
  projectRoot: string,
  path: string,
  opts?: ProjectPathOpts,
): string {
  const root = resolve(projectRoot);
  return resolvePath(root, projectRepoPrefix(root), path, opts);
}

export function createProjectPathNormalizer(
  projectRoot: string,
  opts?: ProjectPathOpts,
): (path: string) => string {
  const root = resolve(projectRoot);
  const prefix = projectRepoPrefix(root);
  const cache = new Map<string, string>();
  return (path: string): string => {
    const hit = cache.get(path);
    if (hit !== undefined) return hit;
    const result = resolvePath(root, prefix, path, opts);
    cache.set(path, result);
    return result;
  };
}
