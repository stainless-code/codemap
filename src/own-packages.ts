import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, posix } from "node:path";

import { DiskAnswers } from "./disk-answers";
import { discoverWorkspaceRoots } from "./group-by";
import { rejectUnsafeProjectRelativePath } from "./path-containment";
import { satisfiesRange } from "./version-range";

export interface NamedImport {
  file: string;
  specifier: string;
  resolvedPath: string | null;
  isTypeOnly?: boolean;
}

export interface OwnPackage {
  name: string;
  directory: string;
  exports: unknown;
  main: unknown;
  module: unknown;
  types: unknown;
  version: unknown;
}

interface ManifestFile extends Omit<OwnPackage, "name"> {
  name: string | undefined;
  imports: unknown;
  dependencies: Record<string, unknown>;
}

type Manifest = ManifestFile | "unreadable" | undefined;

/** The kinds of dependencies, the one that decides last. */
export const DEPENDENCY_FIELDS = [
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
  "dependencies",
] as const;

export function declaredDependencies(
  manifest: Record<string, unknown>,
): Record<string, unknown> {
  return Object.assign(
    {},
    ...DEPENDENCY_FIELDS.map((field) => manifest[field]),
  );
}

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
    const { name, exports, imports, main, module, version } = manifest;
    return {
      name: typeof name === "string" ? name : undefined,
      directory,
      exports,
      imports,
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

  const packagesAround = (folder: string) => surroundingsOf(folder).packages;

  function privateImportPlaces(folder: string, specifier: string): string[] {
    for (const directory of foldersUpFrom(folder)) {
      const manifest = manifestIn(directory);
      if (typeof manifest !== "object") continue;
      const { entry, rest } = entryOf(manifest.imports, specifier);
      return exportedFiles(entry).map((file) =>
        posix.join(directory, file.replaceAll("*", rest)),
      );
    }
    return [];
  }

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
        if (
          isNearest &&
          isNamed(manifest) &&
          manifest.name === name &&
          manifest.exports
        ) {
          return { ownPackage: manifest, isInstalled: false };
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

  const realPathOf = (path: string): string | undefined =>
    answers.get(`real path\0${path}`, () => {
      try {
        return realpathSync(join(root, path));
      } catch {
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
    privateImportPlaces,
    packagesMeantBy,
    unreadableAround: (folder: string) => surroundingsOf(folder).unreadable,
  };
}

interface NamedPackage {
  ownPackage: OwnPackage;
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

function* foldersUpFrom(folder: string): Generator<string> {
  for (let current = folder; ; current = posix.dirname(current)) {
    yield current;
    if (current === ".") return;
  }
}

export function isInFolder(folder: string, path: string): boolean {
  return folder === "." || path === folder || path.startsWith(`${folder}/`);
}

const BUILD_OUTPUT_SEGMENTS: ReadonlySet<string> = new Set([
  "dist",
  "build",
  "out",
]);

export function isDeclarationFile(path: string): boolean {
  return /\.d\.[cm]?ts$/.test(path);
}

export function isInBuildFolder(
  { directory }: OwnPackage,
  path: string,
): boolean {
  if (!isInFolder(directory, path)) return false;
  const inside = directory === "." ? path : path.slice(directory.length + 1);
  return BUILD_OUTPUT_SEGMENTS.has(inside.split("/", 1)[0]!);
}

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

export function packageNameOfSpecifier(specifier: string): string {
  return specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
}

export function exportedFiles(entry: unknown): string[] {
  if (typeof entry === "string") return [entry];
  return typeof entry === "object" && entry !== null
    ? Object.values(entry).flatMap(exportedFiles)
    : [];
}

export function entryOf(
  exports: unknown,
  subpath: string,
): { entry: unknown; rest: string } {
  const keys =
    typeof exports === "object" && exports !== null ? Object.keys(exports) : [];
  if (!keys.some((key) => /^[.#]/.test(key))) {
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
