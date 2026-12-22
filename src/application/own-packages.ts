import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** A named package of the project and its root-relative folder (`"."` at the root). */
export interface OwnPackage {
  name: string;
  directory: string;
  exports: unknown;
  main: unknown;
  module: unknown;
}

function readOwnPackage(
  root: string,
  directory: string,
): OwnPackage | undefined {
  try {
    const manifest: Partial<OwnPackage> | null = JSON.parse(
      readFileSync(join(root, directory, "package.json"), "utf8"),
    );
    if (typeof manifest?.name !== "string") return undefined;
    const { name, exports, main, module } = manifest;
    return { name, directory, exports, main, module };
  } catch {
    return undefined;
  }
}

/**
 * Finds the project's own packages that hold a folder, innermost first. It
 * reads the manifests above the folder from disk, so neither `include` nor an
 * install decides what counts as a package.
 */
export function createPackagesAround(root: string) {
  const known = new Map<string, readonly OwnPackage[]>();
  return function packagesAround(folder: string): readonly OwnPackage[] {
    let packages = known.get(folder);
    if (packages === undefined) {
      if (isOutsideOwnCode(folder)) {
        packages = [];
      } else {
        const outer =
          folder === "." ? [] : packagesAround(posix.dirname(folder));
        const own = readOwnPackage(root, folder);
        packages = own === undefined ? outer : [own, ...outer];
      }
      known.set(folder, packages);
    }
    return packages;
  };
}

export type PackagesAround = ReturnType<typeof createPackagesAround>;

function isOutsideOwnCode(folder: string): boolean {
  return (
    posix.isAbsolute(folder) ||
    folder
      .split("/")
      .some((segment) => segment === "node_modules" || segment === "..")
  );
}

export function isInFolder(folder: string, path: string): boolean {
  return folder === "." || path === folder || path.startsWith(`${folder}/`);
}

/** First path segments that mark build output rather than source. */
const BUILD_OUTPUT_SEGMENTS: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "out",
]);

/**
 * `true` when a path that an import of an own package resolves to is not its
 * source: it lies outside the package (a `node_modules` copy or link) or in
 * build output (`dist/…`).
 */
export function ownImportLacksSourceEdge(
  { directory }: OwnPackage,
  resolvedPath: string,
): boolean {
  if (!isInFolder(directory, resolvedPath)) return true;
  const [first = ""] = posix.relative(directory, resolvedPath).split("/");
  return first === "node_modules" || BUILD_OUTPUT_SEGMENTS.has(first);
}

/** Package name a bare specifier belongs to: `@scope/name` or one segment. */
export function packageNameOfSpecifier(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
}

/** Every file an entry of a package's `exports` names, for any condition. */
export function exportedFiles(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  return typeof entry === "object" && entry !== null
    ? Object.values(entry).flatMap(exportedFiles)
    : [];
}
