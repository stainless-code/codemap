import { statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import {
  importerKind,
  isCssFileSpecifier,
  isDependencyPath,
  isFirstChoice,
  isPackageSpecifier,
  isStylesheet,
  withoutQuery,
} from "./import-paths";
import { packageNameOfSpecifier } from "./own-packages";
import type { OwnPackages } from "./own-packages";
import type { SourceFinder } from "./own-source";
import { mappedTargets } from "./tsconfig";
import type { TsconfigReader } from "./tsconfig";

export interface ImportTarget {
  file_path: string;
  source: string;
  resolved_path: string | null;
}

export type ImportFolderFinder = ReturnType<typeof createImportFolderFinder>;

function remember<T>(find: (path: string) => T): (path: string) => T {
  const known = new Map<string, T>();
  return (path) => {
    let found = known.get(path);
    if (found === undefined) known.set(path, (found = find(path)));
    return found;
  };
}

export function createImportFolderFinder(
  root: string,
  tsconfigs: TsconfigReader,
  ownPackages: OwnPackages,
  { placesOf }: Pick<SourceFinder, "placesOf">,
) {
  const toRelative = remember(
    (path) => relative(root, path).replaceAll("\\", "/") || ".",
  );
  const isFolder = remember((path) => {
    try {
      return statSync(resolve(root, path)).isDirectory();
    } catch {
      return false;
    }
  });
  const nearestFolder = remember((path): string => {
    const above = toRelative(dirname(resolve(root, path)));
    return isFolder(path) || above === path ? path : nearestFolder(above);
  });
  const folderOf = (path: string) => nearestFolder(posix.dirname(path));
  const foldersAt = remember((place) => {
    if (!isFolder(place)) return [folderOf(place)];
    const [holder] = ownPackages.packagesAround(place);
    const inside = holder?.directory === place ? placesOf(holder, ".") : [];
    return [folderOf(place), place, ...inside.map(folderOf)];
  });
  const placesInPackage = new Map<string, string[]>();

  function placesOfImport(file: string, source: string): string[] {
    const folder = posix.dirname(file);
    if (isStylesheet(file)) {
      return isCssFileSpecifier(source) ? [posix.join(folder, source)] : [];
    }
    if (source.startsWith(".")) return [posix.join(folder, source)];
    if (isAbsolute(source)) return [toRelative(resolve(source))];
    const mapped = tsconfigs
      .mappingsFor(join(root, file), true)
      .flatMap((mapping) => Object.values(mappedTargets(mapping, source)))
      .flat()
      .map(toRelative);
    return [...mapped, ...placesInOwnPackage(file, source)];
  }

  function placesInOwnPackage(file: string, source: string): string[] {
    if (source.startsWith("#")) {
      return ownPackages.privateImportPlaces(posix.dirname(file), source);
    }
    const ownPackage = isPackageSpecifier(source)
      ? ownPackages.packageOfImport(file, source)
      : undefined;
    if (ownPackage === undefined) return [];
    const subpath = `.${source.slice(packageNameOfSpecifier(source).length)}`;
    const key = `${ownPackage.directory}\0${subpath}`;
    let places = placesInPackage.get(key);
    if (places === undefined) {
      places = placesOf(ownPackage, subpath);
      placesInPackage.set(key, places);
    }
    return places;
  }

  return (
    { file_path, source, resolved_path }: ImportTarget,
    isIndexed: boolean,
  ): ReadonlySet<string> => {
    const kind = importerKind(file_path);
    const places = placesOfImport(file_path, withoutQuery(source));
    const folders = new Set(
      places
        .filter(
          (place) => !isIndexed || !isFirstChoice(kind, place, resolved_path),
        )
        .flatMap(foldersAt),
    );
    if (
      resolved_path !== null &&
      !isIndexed &&
      !isDependencyPath(resolved_path)
    ) {
      folders.add(posix.dirname(resolved_path));
    }
    return folders;
  };
}
