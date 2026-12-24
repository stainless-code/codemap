import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { DiskAnswers } from "./disk-answers";
import { discoverWorkspaceRoots } from "./group-by";
import { rejectUnsafeProjectRelativePath } from "./path-containment";
import { satisfiesRange } from "./version-range";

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
  types: unknown;
  version: unknown;
}

/** A `package.json` of the project; without a `name` it is no package. */
interface ManifestFile extends Omit<OwnPackage, "name"> {
  name: string | undefined;
  /** Declared dependencies of every kind, with their version or range. */
  dependencies: Record<string, unknown>;
}

type Manifest = ManifestFile | "unreadable" | undefined;

/** The kinds of dependencies, the one that decides last. */
const DEPENDENCY_FIELDS = [
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
  "dependencies",
] as const;

/** Declared dependencies of a parsed `package.json`, with their ranges. */
export function declaredDependencies(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  return Object.assign(
    {},
    ...DEPENDENCY_FIELDS.map((field) => manifest[field]),
  );
}

/** Whether an install takes the member for a declared range, not one from npm. */
export function linksOwnPackage(range: unknown, version: unknown): boolean {
  if (typeof range !== "string") return false;
  return (
    /^(?:workspace|link|file|portal):/.test(range) ||
    satisfiesRange(typeof version === "string" ? version : "0.0.0", range)
  );
}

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
    const manifest: Record<string, unknown> | null = JSON.parse(text);
    if (manifest === null || typeof manifest !== "object") return undefined;
    const { name, exports, main, module, version } = manifest;
    return {
      name: typeof name === "string" ? name : undefined,
      directory,
      exports,
      main,
      module,
      types: manifest.types ?? manifest.typings,
      version,
      dependencies: declaredDependencies(manifest),
    };
  } catch {
    return "unreadable";
  }
}

export type OwnPackages = ReturnType<typeof createOwnPackages>;

/**
 * Finds the project's own packages in the manifests above a folder. It reads
 * them from disk, so neither `include` nor an install decides what counts as a
 * package. What it read stays valid for one operation, unless the caller passes
 * `answers` to say how long an install does.
 */
export function createOwnPackages(
  root: string,
  answers = keptAnswers(),
  onInstallChange = () => {},
) {
  const known = new Map<string, Surroundings>();
  const manifests = new Map<string, Manifest>();
  const workspaces = new Map<string, ReadonlyMap<string, OwnPackage[]>>();
  const namedImports = new Map<string, NamedPackage | undefined>();

  function manifestIn(folder: string): Manifest {
    if (!manifests.has(folder)) {
      manifests.set(folder, readManifest(root, folder));
    }
    return manifests.get(folder);
  }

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
    const manifest = manifestIn(folder);
    if (manifest === undefined) return outer;
    if (manifest !== "unreadable" && !isNamed(manifest)) return outer;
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

  /** The members of the workspace that a folder is the root of, by name. */
  function membersOf(folder: string): ReadonlyMap<string, OwnPackage[]> {
    let members = workspaces.get(folder);
    if (members === undefined) {
      const found = new Map<string, OwnPackage[]>();
      for (const path of discoverWorkspaceRoots(join(root, folder))) {
        const member = manifestIn(posix.join(folder, path));
        if (typeof member !== "object" || !isNamed(member)) continue;
        found.set(member.name, [...(found.get(member.name) ?? []), member]);
      }
      members = found;
      workspaces.set(folder, members);
    }
    return members;
  }

  /**
   * The own package that an import by name leads to, installed or not: the
   * package of the file itself if it has `exports`, else the one that an
   * install links for the file. `undefined` for a package from npm.
   */
  function packageOfImport(
    file: string,
    specifier: string,
  ): OwnPackage | undefined {
    const folder = posix.dirname(file);
    const name = packageNameOfSpecifier(specifier);
    const key = `${folder}\0${name}`;
    if (!namedImports.has(key)) {
      namedImports.set(
        key,
        isOutsideOwnCode(folder) ? undefined : findPackage(folder, name),
      );
    }
    const found = namedImports.get(key);
    if (found === undefined) return undefined;
    const { ownPackage, isInstalled } = found;
    return isInstalled && isCopyInstalled(folder, ownPackage)
      ? undefined
      : ownPackage;
  }

  function findPackage(folder: string, name: string): NamedPackage | undefined {
    let isNearest = true;
    let declaredBy: ManifestFile | undefined;
    for (const directory of foldersUpFrom(folder)) {
      const manifest = manifestIn(directory);
      if (typeof manifest === "object") {
        if (isNearest && manifest.name === name && manifest.exports) {
          return { ownPackage: manifest as OwnPackage, isInstalled: false };
        }
        isNearest = false;
        if (Object.hasOwn(manifest.dependencies, name)) declaredBy ??= manifest;
      }
      if (manifest === undefined && directory !== ".") continue;
      const [member, ...others] = membersOf(directory).get(name) ?? [];
      if (member === undefined) continue;
      return others.length === 0 &&
        takesFromWorkspace(declaredBy, member, directory)
        ? { ownPackage: member, isInstalled: true }
        : undefined;
    }
    return undefined;
  }

  /**
   * Whether an install of the workspace links the member for an importer that
   * declares it, and not a copy from npm. It installs nothing for a folder that
   * is no member, so Node finds the link there too.
   */
  function takesFromWorkspace(
    importer: ManifestFile | undefined,
    { name, version }: OwnPackage,
    workspace: string,
  ): boolean {
    if (importer === undefined) return true;
    const isInstalled =
      importer.directory === workspace ||
      [...membersOf(workspace).values()]
        .flat()
        .some(({ directory }) => directory === importer.directory);
    return (
      !isInstalled || linksOwnPackage(importer.dependencies[name], version)
    );
  }

  const lastInstalls = new Map<string, string | undefined>();

  /** `undefined` when nothing is there. */
  const realPathOf = (path: string): string | undefined =>
    answers.get(`real path\0${path}`, () => {
      try {
        return realpathSync(join(root, path));
      } catch {
        // A folder without an install, or a broken link.
        return undefined;
      }
    });

  function installedPathOf(folder: string, name: string): string | undefined {
    for (const parent of foldersUpFrom(folder)) {
      const place = posix.join(parent, "node_modules", name);
      const installed = realPathOf(place);
      if (lastInstalls.has(place) && lastInstalls.get(place) !== installed) {
        onInstallChange();
      }
      lastInstalls.set(place, installed);
      if (installed !== undefined) return installed;
    }
    return undefined;
  }

  /** Whether the nearest installed package with the name is not a link here. */
  const isCopyInstalled = (
    folder: string,
    { name, directory }: OwnPackage,
  ): boolean =>
    answers.get(`copy\0${folder}\0${name}`, () => {
      const own = realPathOf(directory);
      const installed = installedPathOf(folder, name);
      return own !== undefined && installed !== undefined && installed !== own;
    });

  return {
    packagesAround,
    packageOfImport,
    packagesMeantBy,
    /** Manifests above a folder that can hide a package, innermost first. */
    unreadableAround: (folder: string) => surroundingsOf(folder).unreadable,
  };
}

interface NamedPackage {
  ownPackage: OwnPackage;
  /** Whether Node finds it through `node_modules`, where a copy can be. */
  isInstalled: boolean;
}

function keptAnswers(): DiskAnswers {
  const answers = new DiskAnswers();
  answers.keep();
  return answers;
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

function isNamed(
  manifest: ManifestFile,
): manifest is ManifestFile & OwnPackage {
  return manifest.name !== undefined;
}

/** A project folder and those above it, up to the root (`"."`). */
function* foldersUpFrom(folder: string): Generator<string> {
  for (let current = folder; ; current = posix.dirname(current)) {
    yield current;
    if (current === ".") return;
  }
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

/** `true` for `x.d.ts`, `x.d.mts` and `x.d.cts`. */
export function isDeclarationFile(path: string): boolean {
  return /\.d\.[cm]?ts$/.test(path);
}

/** Whether a file lies in a folder of its package for build output. */
export function isInBuildFolder(
  { directory }: OwnPackage,
  path: string,
): boolean {
  const [first = ""] = posix.relative(directory, path).split("/");
  return BUILD_OUTPUT_SEGMENTS.has(first);
}

/**
 * `true` when a path that an import of an own package resolves to is not its
 * source: it lies outside the package (a `node_modules` copy or link), in
 * build output (`dist/…`), or only declares what another file holds.
 */
export function ownImportLacksSourceEdge(
  ownPackage: OwnPackage,
  resolvedPath: string,
): boolean {
  const { directory } = ownPackage;
  if (!isInFolder(directory, resolvedPath)) return true;
  if (isDeclarationFile(resolvedPath)) return true;
  return (
    isInBuildFolder(ownPackage, resolvedPath) ||
    isInFolder(posix.join(directory, "node_modules"), resolvedPath)
  );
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

/**
 * What `exports` says for a subpath (`"."`, `"./v4"`), and what `*` stands for
 * in it: the exact entry, else the pattern with the longest prefix.
 */
export function entryOf(
  exports: unknown,
  subpath: string,
): { entry: unknown; rest: string } {
  const keys =
    typeof exports === "object" && exports !== null ? Object.keys(exports) : [];
  if (!keys.some((key) => key.startsWith("."))) {
    return { entry: subpath === "." ? exports : undefined, rest: "" };
  }
  const entries = exports as Record<string, unknown>;
  if (Object.hasOwn(entries, subpath)) {
    return { entry: entries[subpath], rest: "" };
  }
  let longest = "";
  let found: { entry: unknown; rest: string } = { entry: undefined, rest: "" };
  for (const key of keys) {
    const [prefix = "", suffix] = key.split("*");
    if (
      suffix === undefined ||
      prefix.length <= longest.length ||
      subpath.length < prefix.length + suffix.length ||
      !subpath.startsWith(prefix) ||
      !subpath.endsWith(suffix)
    ) {
      continue;
    }
    longest = prefix;
    found = {
      entry: entries[key],
      rest: subpath.slice(prefix.length, subpath.length - suffix.length),
    };
  }
  return found;
}
