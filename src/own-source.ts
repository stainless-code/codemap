import { statSync } from "node:fs";
import { join, posix, relative } from "node:path";

import {
  entryOf,
  isDeclarationFile,
  isInBuildFolder,
  isInFolder,
} from "./own-packages";
import type { OwnPackage } from "./own-packages";
import type { TsconfigReader } from "./tsconfig";

const TYPESCRIPT = [".ts", ".tsx", ".mts", ".cts"];
const JAVASCRIPT = [".js", ".jsx", ".mjs", ".cjs"];
const COMPILED = /(?:\.d\.[cm]?ts|\.[cm]?jsx?)$/;

/** Folders that a build adds for one of its formats: `dist/esm/index.js`. */
const FORMAT_FOLDERS: ReadonlySet<string> = new Set([
  "esm",
  "cjs",
  "es",
  "mjs",
  "types",
  "dev",
  "prod",
]);

/**
 * Finds the source behind the build of an own package, whether the build is
 * there or not. Paths are relative to the project. It answers only where one
 * file is certain, and keeps its answers: many files import the same package.
 */
export function createSourceFinder(
  root: string,
  tsconfigs: () => TsconfigReader,
) {
  const isFile = (path: string): boolean =>
    statSync(join(root, path), { throwIfNoEntry: false })?.isFile() ?? false;

  /** Files with one of the names; a TypeScript source goes first. */
  function filesNamed(names: readonly string[]): string[] {
    for (const extensions of [TYPESCRIPT, JAVASCRIPT]) {
      const files = names
        .flatMap((name) => extensions.map((extension) => name + extension))
        .filter((path) => isFile(path) && !isDeclarationFile(path));
      if (files.length > 0) return [...new Set(files)];
    }
    return [];
  }

  const compiled = new Map<string, readonly string[]>();

  /** What the tsconfig files of the package compile to `path`. */
  function compiledFrom(
    { directory }: OwnPackage,
    path: string,
  ): readonly string[] {
    const key = `${directory}\0${path}`;
    let sources = compiled.get(key);
    if (sources === undefined) {
      sources = filesNamed(
        tsconfigs()
          .sourcesOf(join(root, directory), join(root, withoutExtension(path)))
          .map((source) => relative(root, source).replaceAll("\\", "/"))
          .filter((source) => !source.startsWith("..")),
      );
      compiled.set(key, sources);
    }
    return sources;
  }

  /** Files that have the name of `path` and the place in `src` for it. */
  function sameNamed(ownPackage: OwnPackage, path: string): string[] {
    const { directory } = ownPackage;
    const segments = posix.relative(directory, withoutExtension(path));
    const [first = "", ...rest] = segments.split("/");
    if (first === ".." || first === "src" || rest.length === 0) return [];
    const isBuild = isInBuildFolder(ownPackage, path);
    if (!isBuild && isFile(path)) return [];
    const names = [rest];
    if (rest.length > 1 && FORMAT_FOLDERS.has(rest[0]!)) {
      names.push(rest.slice(1));
    }
    return filesNamed(
      names.flatMap((name) => [
        posix.join(directory, "src", ...name),
        ...(isBuild ? [posix.join(directory, ...name)] : []),
      ]),
    );
  }

  /** Whether a build writes `path`. */
  function isBuilt(ownPackage: OwnPackage, path: string): boolean {
    if (!COMPILED.test(path)) return false;
    return (
      isInBuildFolder(ownPackage, path) ||
      compiledFrom(ownPackage, path).some((source) => source !== path)
    );
  }

  const isHandWritten = (ownPackage: OwnPackage, path: string): boolean =>
    isDeclarationFile(path) &&
    isFile(path) &&
    !isInBuildFolder(ownPackage, path);

  const sources = new Map<string, string | undefined>();

  /** The source of what the manifest names for a subpath (`"."`, `"./v4"`). */
  function sourceOf(
    ownPackage: OwnPackage,
    subpath: string,
    conditions: readonly string[],
  ): string | undefined {
    const key = [ownPackage.directory, subpath, ...conditions].join("\0");
    if (!sources.has(key)) {
      sources.set(key, findSource(ownPackage, subpath, conditions));
    }
    return sources.get(key);
  }

  function findSource(
    ownPackage: OwnPackage,
    subpath: string,
    conditions: readonly string[],
  ): string | undefined {
    const { types, code, isShared } = targetsOf(
      ownPackage,
      subpath,
      conditions,
    );
    const compiled = code === undefined ? [] : compiledFrom(ownPackage, code);
    if (compiled.length > 0) return onlyOne(compiled);
    // A bundle can have any name, but a compiler names the types after the file.
    const found =
      code === undefined || isShared ? [] : sameNamed(ownPackage, code);
    if (types !== undefined && !isHandWritten(ownPackage, types)) {
      const typed = [...compiledFrom(ownPackage, types)];
      if (typed.length === 0) typed.push(...sameNamed(ownPackage, types));
      if (typed.length === 0 && isDeclarationFile(types)) return undefined;
      found.push(...typed);
    }
    return onlyOne(found);
  }

  return { isBuilt, sourceOf };
}

function withoutExtension(path: string): string {
  return path.replace(COMPILED, "");
}

function onlyOne(paths: readonly string[]): string | undefined {
  const [path, ...others] = new Set(paths);
  return others.length === 0 ? path : undefined;
}

interface Targets {
  types: string | undefined;
  /** The file that runs. */
  code: string | undefined;
  /** Whether one file runs for every subpath, but each has its own types. */
  isShared: boolean;
}

/** The files that the manifest names for a subpath and that a build can write. */
function targetsOf(
  { directory, exports, main, module, types }: OwnPackage,
  subpath: string,
  conditions: readonly string[],
): Targets {
  const pathOf = (target: unknown, star = ""): string | undefined => {
    if (typeof target !== "string") return undefined;
    const path = posix.join(directory, target.replaceAll("*", star));
    return isInFolder(directory, path) &&
      (COMPILED.test(path) || posix.extname(path) === "")
      ? path
      : undefined;
  };
  if (exports === undefined || exports === null) {
    const isRequire = conditions.includes("require");
    const code = isRequire ? main : (module ?? main);
    return subpath === "."
      ? { types: pathOf(types), code: pathOf(code), isShared: false }
      : { types: undefined, code: pathOf(subpath), isShared: false };
  }
  const { entry, rest } = entryOf(exports, subpath);
  const typed = selectTarget(entry, new Set(["types", ...conditions]));
  const code = selectTarget(entry, new Set(conditions));
  return {
    types: pathOf(typed, rest),
    code: pathOf(code, rest),
    isShared: Boolean(typed?.includes("*") && !code?.includes("*")),
  };
}

/** The target that the first matching condition names, as Node picks it. */
function selectTarget(
  entry: unknown,
  conditions: ReadonlySet<string>,
): string | null | undefined {
  if (typeof entry === "string" || entry === null) return entry;
  if (typeof entry !== "object") return undefined;
  for (const [condition, value] of Object.entries(entry)) {
    if (
      !Array.isArray(entry) &&
      condition !== "default" &&
      !conditions.has(condition)
    ) {
      continue;
    }
    const target = selectTarget(value, conditions);
    if (target !== undefined) return target;
  }
  return undefined;
}
