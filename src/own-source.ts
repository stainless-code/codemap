import { statSync } from "node:fs";
import { join, posix, relative } from "node:path";

import { entryOf, isDeclarationFile, isInBuildFolder } from "./own-packages";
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
 * file is certain.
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

  /** What the tsconfig files of the package compile to `path`. */
  function compiledFrom({ directory }: OwnPackage, path: string): string[] {
    return filesNamed(
      tsconfigs()
        .sourcesOf(join(root, directory), join(root, withoutExtension(path)))
        .map((source) => relative(root, source).replaceAll("\\", "/"))
        .filter((source) => !source.startsWith("..")),
    );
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

  /** The source of what the manifest names for a subpath (`"."`, `"./v4"`). */
  function sourceOf(
    ownPackage: OwnPackage,
    subpath: string,
    conditions: readonly string[],
  ): string | undefined {
    const targets = new Set(
      targetsOf(ownPackage, subpath, conditions).filter(
        (path) => COMPILED.test(path) || posix.extname(path) === "",
      ),
    );
    const compiled = [...targets].map((path) => compiledFrom(ownPackage, path));
    const certain = compiled.find((files) => files.length > 0);
    if (certain !== undefined) {
      return certain.length === 1 ? certain[0] : undefined;
    }
    // A bundle can have any name, but a compiler names the types after the file.
    const named = [...targets].flatMap((path) => {
      if (isHandWritten(ownPackage, path)) return [];
      const files = sameNamed(ownPackage, path);
      return files.length > 0 || !isDeclarationFile(path) ? files : [undefined];
    });
    const [source, ...others] = new Set(named);
    return others.length === 0 ? source : undefined;
  }

  return { isBuilt, sourceOf };
}

function withoutExtension(path: string): string {
  return path.replace(COMPILED, "");
}

/** The files for the types and for running that the manifest names. */
function targetsOf(
  { directory, exports, main, module, types }: OwnPackage,
  subpath: string,
  conditions: readonly string[],
): string[] {
  let targets: unknown[];
  let star = "";
  if (exports === undefined || exports === null) {
    const isRequire = conditions.includes("require");
    targets =
      subpath === "."
        ? [types, isRequire ? main : (module ?? main)]
        : [subpath];
  } else {
    const { entry, rest } = entryOf(exports, subpath);
    star = rest;
    targets = [
      selectTarget(entry, new Set(["types", ...conditions])),
      selectTarget(entry, new Set(conditions)),
    ];
  }
  return targets
    .filter((target) => typeof target === "string")
    .map((target) => posix.join(directory, target.replaceAll("*", star)))
    .filter((path) => directory === "." || path.startsWith(`${directory}/`));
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
