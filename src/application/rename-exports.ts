import type { CodemapDatabase } from "../db";
import type { ModuleLookup, ModuleValue } from "./rename-modules";

interface ExportFact {
  name: string;
  source_name: string | null;
  /** Specifier of a re-export. */
  source: string | null;
  /** Path the specifier resolves to. */
  path: string | null;
  is_re_export: number;
  line_start: number;
  column_start: number;
}

/** A fact with the module behind its re-export. */
interface ExportEntry extends ExportFact {
  module: ModuleValue | undefined;
}

export interface ExportPlace {
  file: string;
  line_start: number;
  column_start: number;
}

/** What each file exports, asked per file while a rename is checked. */
export function loadRenameExports(
  db: CodemapDatabase,
  symbol: string,
  definitionFiles: ReadonlySet<string>,
  { follow, packageOf }: ModuleLookup,
) {
  const exportsStatement = db.query<ExportFact>(
    `SELECT name, re_export_imported_name AS source_name,
            re_export_source AS source, re_export_resolved_path AS path,
            is_re_export, line_start,
            column_start
     FROM exports WHERE file_path = ?`,
  );
  const namespaceStatement = db.query<{
    source: string;
    path: string | null;
  }>(
    `SELECT i.source, i.resolved_path AS path
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.file_path = ? AND s.local_name = ? AND s.kind = 'namespace'`,
  );
  const factsByFile = new Map<string, ExportEntry[]>();
  const publishers = new Map<string, boolean>();

  const factsOf = (file: string): ExportEntry[] => {
    let facts = factsByFile.get(file);
    if (!facts) {
      facts = exportsStatement.all(file).map((fact) => ({
        ...fact,
        module:
          fact.source === null
            ? undefined
            : follow(file, fact.source, fact.path),
      }));
      factsByFile.set(file, facts);
    }
    return facts;
  };
  const stars = (file: string): string[] =>
    factsOf(file).flatMap((fact) =>
      fact.name === "*" && fact.module?.file ? [fact.module.file] : [],
    );

  /**
   * Same rule as `published` in `rename-preview.sql`, and also over imports of
   * own packages that do not lead to their source.
   */
  const publishes = (file: string): boolean => {
    const known = publishers.get(file);
    if (known !== undefined) return known;
    publishers.set(file, false);
    const named = factsOf(file).filter((fact) => fact.name === symbol);
    const result =
      named.length === 0
        ? factsOf(file).some((fact) => fact.name === "*" && passesOn(fact))
        : named.some((fact) =>
            fact.is_re_export
              ? fact.source_name === symbol && passesOn(fact)
              : definitionFiles.has(file) &&
                (fact.source_name ?? symbol) === symbol,
          );
    publishers.set(file, result);
    return result;
  };

  const passesOn = ({ module }: ExportEntry): boolean =>
    module !== undefined &&
    (module.file !== null || module.packageDirectory !== undefined) &&
    offers(module);

  const packages = new Map<string, boolean>();
  /** Whether some file of a package exports the symbol. */
  const packageOffers = (directory: string): boolean => {
    const known = packages.get(directory);
    if (known !== undefined) return known;
    packages.set(directory, false);
    const barrels = db
      .query<{ file_path: string }>(
        `SELECT DISTINCT file_path FROM exports
         WHERE is_re_export = 1 AND re_export_imported_name = ?
         UNION SELECT file_path FROM exports WHERE is_re_export = 1 AND name = '*'`,
      )
      .all(symbol)
      .map((row) => row.file_path);
    const result = [...definitionFiles, ...barrels].some(
      (file) => packageOf(file) === directory && publishes(file),
    );
    packages.set(directory, result);
    return result;
  };

  /** Whether the symbol can be read from this module by its name. */
  const offers = ({ file, packageDirectory }: ModuleValue): boolean => {
    if (file !== null && publishes(file)) return true;
    return packageDirectory === undefined
      ? file === null
      : packageOffers(packageDirectory);
  };

  /** File behind an export that is a whole module, like `export * as core`. */
  const namespaceTarget = (
    file: string,
    name: string,
    seen = new Set<string>(),
  ): string | null => {
    const key = JSON.stringify([file, name]);
    if (seen.has(key)) return null;
    seen.add(key);
    for (const fact of factsOf(file)) {
      if (fact.name !== name) continue;
      if (!fact.is_re_export) {
        const namespace = namespaceStatement.get(
          file,
          fact.source_name ?? name,
        );
        return namespace
          ? (follow(file, namespace.source, namespace.path)?.file ?? null)
          : null;
      }
      const target = fact.module?.file ?? null;
      if (fact.source_name === null || target === null) return target;
      return namespaceTarget(target, fact.source_name, seen);
    }
    for (const target of stars(file)) {
      const found = namespaceTarget(target, name, seen);
      if (found) return found;
    }
    return null;
  };

  /** The export of `name` that importers of `file` see. */
  const exportOf = (
    file: string,
    name: string,
    seen = new Set<string>(),
  ): ExportPlace | undefined => {
    if (seen.has(file)) return undefined;
    seen.add(file);
    const own = factsOf(file).find((fact) => fact.name === name);
    if (own) return { file, ...own };
    for (const target of stars(file)) {
      const place = exportOf(target, name, seen);
      if (place) return place;
    }
    return undefined;
  };

  /** Whether the module object of `file` leads to the symbol, also through `export * as`. */
  const holds = (file: string, seen = new Set<string>()): boolean => {
    if (seen.has(file)) return false;
    seen.add(file);
    return (
      publishes(file) ||
      stars(file).some((target) => holds(target, seen)) ||
      factsOf(file).some(({ name }) => {
        const target = name === "*" ? null : namespaceTarget(file, name);
        return target !== null && holds(target, seen);
      })
    );
  };

  /** Same for a module object that may go on to places we can't see. */
  const leads = ({ file, packageDirectory }: ModuleValue): boolean =>
    (file !== null && holds(file)) ||
    (packageDirectory !== undefined && packageOffers(packageDirectory));

  return {
    definitionFiles,
    publishes,
    offers,
    leads,
    namespaceTarget,
    exportOf,
  };
}

export type RenameExports = ReturnType<typeof loadRenameExports>;
