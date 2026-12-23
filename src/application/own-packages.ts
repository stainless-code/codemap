import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { rejectUnsafeProjectRelativePath } from "../path-containment";
import { isDeclarationFile } from "../resolver";

/** An import by package name and the project path it resolves to, if any. */
export interface NamedImport {
  file: string;
  specifier: string;
  resolvedPath: string | null;
  isTypeOnly?: boolean;
}

/** A named package of the project and its root-relative folder (`"."` at the root). */
export interface OwnPackage {
  name: string;
  directory: string;
  exports: unknown;
  main: unknown;
  module: unknown;
}

type Manifest = OwnPackage | "unreadable" | undefined;

function readManifest(root: string, directory: string): Manifest {
  const file = posix.join(directory, "package.json");
  const path = join(root, file);
  try {
    if (!statSync(path).isFile()) return undefined;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : "unreadable";
  }
  if (rejectUnsafeProjectRelativePath(root, file)) return undefined;
  try {
    const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    const manifest: Partial<OwnPackage> | null = JSON.parse(text);
    if (typeof manifest?.name !== "string") return undefined;
    const { name, exports, main, module } = manifest;
    return { name, directory, exports, main, module };
  } catch {
    return "unreadable";
  }
}

export type OwnPackages = ReturnType<typeof createOwnPackages>;

/**
 * Finds the project's own packages in the manifests above a folder. It reads
 * them from disk, so neither `include` nor an install decides what counts as a
 * package.
 */
export function createOwnPackages(root: string) {
  const known = new Map<string, Surroundings>();

  function surroundingsOf(folder: string): Surroundings {
    let found = known.get(folder);
    if (found === undefined) {
      found = isOutsideOwnCode(folder) ? NOTHING : lookAround(folder);
      known.set(folder, found);
    }
    return found;
  }

  function lookAround(folder: string): Surroundings {
    const outer =
      folder === "." ? NOTHING : surroundingsOf(posix.dirname(folder));
    const manifest = readManifest(root, folder);
    if (manifest === undefined) return outer;
    return manifest === "unreadable"
      ? {
          packages: outer.packages,
          unreadable: [posix.join(folder, "package.json"), ...outer.unreadable],
        }
      : { ...outer, packages: [manifest, ...outer.packages] };
  }

  /** The packages that hold a folder, innermost first. */
  const packagesAround = (folder: string) => surroundingsOf(folder).packages;

  /**
   * The packages that an import by name means, as far as the path it resolves
   * to or the importing file tells it; `undefined` when every package with the
   * name is possible.
   */
  function packagesMeantBy(
    { file, specifier, resolvedPath }: NamedImport,
    isProjectFile: (path: string) => boolean,
  ): OwnPackage[] | undefined {
    const name = packageNameOfSpecifier(specifier);
    if (resolvedPath === null) {
      const [home] = packagesAround(posix.dirname(file));
      return home?.name === name ? [home] : undefined;
    }
    // A build can hold a manifest with the name of its package. It is not part
    // of the project, or the package names it as an entry.
    const [holder, ...outer] = packagesAround(
      posix.dirname(resolvedPath),
    ).filter(
      (ownPackage) =>
        ownPackage.name === name &&
        (isProjectFile(resolvedPath) ||
          isProjectFile(posix.join(ownPackage.directory, "package.json"))),
    );
    if (holder === undefined) return undefined;
    return [
      holder,
      ...outer.filter(({ directory, exports, main, module }) =>
        exportedFiles([exports, main, module]).some((path) =>
          isInFolder(holder.directory, posix.join(directory, path)),
        ),
      ),
    ];
  }

  return {
    packagesAround,
    packagesMeantBy,
    /** Manifests above a folder that can hide a package, innermost first. */
    unreadableAround: (folder: string) => surroundingsOf(folder).unreadable,
  };
}

interface Surroundings {
  packages: readonly OwnPackage[];
  unreadable: readonly string[];
}

const NOTHING: Surroundings = { packages: [], unreadable: [] };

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
 * source: it lies outside the package (a `node_modules` copy or link), in
 * build output (`dist/…`), or only declares what another file holds.
 */
export function ownImportLacksSourceEdge(
  { directory }: OwnPackage,
  resolvedPath: string,
): boolean {
  if (!isInFolder(directory, resolvedPath)) return true;
  if (isDeclarationFile(resolvedPath)) return true;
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
