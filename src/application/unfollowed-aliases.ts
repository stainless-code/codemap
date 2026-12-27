import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import { packageNameOfSpecifier } from "../own-packages";
import type { NamedImport } from "../own-packages";
import { SCRIPT_PART_KINDS } from "../script-parts";
import { mappedTargets } from "../tsconfig";
import type { TsconfigReader } from "../tsconfig";

const CODE_ENDING = new RegExp(
  `(?:\\.d)?\\.(?:[cm]?[jt]sx?|${SCRIPT_PART_KINDS.join("|")})$`,
);

/** External: https://docs.npmjs.com/cli/configuring-npm/package-json#name */
const PACKAGE_NAME = /^(?:@[a-z\d][\w.~-]*\/)?[a-z\d][\w.-]*(?:\/|$)/i;

/** External: SvelteKit, Nuxt, Nuxt I18n and unplugin-icons make these modules up. https://svelte.dev/docs/kit/$app-environment https://nuxt.com/docs/4.x/guide/concepts/auto-imports https://i18n.nuxtjs.org https://github.com/unplugin/unplugin-icons */
const NO_ALIAS =
  /^(?:[./]|(?:\$app|\$env|\$service-worker|#imports|#components|#app|#build|#i18n|~icons)(?:\/|$))|:/;

export function findUnfollowedAliases(
  db: CodemapDatabase,
  root: string,
  unresolved: readonly NamedImport[],
  tsconfigs: TsconfigReader,
): NamedImport[] {
  let paths: ReadonlySet<string> | undefined;
  let packages: ReadonlySet<string> | undefined;
  return unresolved.filter(({ file, specifier }) => {
    if (NO_ALIAS.test(specifier)) return false;
    const canBePackage = PACKAGE_NAME.test(specifier);
    if (canBePackage) {
      packages ??= readDeclaredPackages(db);
      if (packages.has(packageNameOfSpecifier(specifier))) return false;
    }
    paths ??= endsOfCodePaths(db);
    return (
      paths.has(pathBehindAlias(specifier)) &&
      (!canBePackage ||
        leadsIntoProject(tsconfigs, join(root, file), specifier))
    );
  });
}

function leadsIntoProject(
  { isAlias, mappingsFor }: TsconfigReader,
  file: string,
  specifier: string,
): boolean {
  return (
    isAlias(file, specifier) &&
    mappingsFor(file, true)
      .flatMap((mapping) => mappedTargets(mapping, specifier).paths)
      .some((target) => !/[\\/]node_modules[\\/]/.test(target))
  );
}

function readDeclaredPackages(db: CodemapDatabase): ReadonlySet<string> {
  const rows = db
    .query<{ name: string }>(
      "SELECT DISTINCT package AS name FROM declared_packages",
    )
    .all();
  return new Set(rows.map(({ name }) => name));
}

function pathBehindAlias(specifier: string): string {
  const path = importedPath(specifier.replace(/\?.*$/, ""));
  return path.replace(/^[^/]*\//, "").replace(/^\W+/, "");
}

const importedPath = (path: string): string =>
  path.replace(CODE_ENDING, "").replace(/(?<=.)\/index$/, "");

function endsOfCodePaths(db: CodemapDatabase): ReadonlySet<string> {
  const ends = new Set<string>();
  for (const { path } of db
    .query<{ path: string }>("SELECT path FROM files")
    .all()) {
    if (!CODE_ENDING.test(path)) continue;
    let end = importedPath(path);
    ends.add(end);
    for (let at = end.indexOf("/"); at !== -1; at = end.indexOf("/")) {
      end = end.slice(at + 1);
      ends.add(end);
    }
  }
  return ends;
}
