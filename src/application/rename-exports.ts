import type { CodemapDatabase } from "../db";
import type { ModuleLookup, ModuleValue } from "./rename-modules";

interface ExportFact {
  name: string;
  source_name: string | null;
  /** Specifier of a re-export. */
  source: string | null;
  target: string | null;
  is_re_export: number;
  line_start: number;
  column_start: number;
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
  { unresolved, packageOf }: ModuleLookup,
) {
  const exportsStatement = db.query<ExportFact>(
    `SELECT name, re_export_imported_name AS source_name,
            re_export_source AS source, re_export_resolved_path AS target,
            is_re_export, line_start,
            column_start
     FROM exports WHERE file_path = ?`,
  );
  const namespaceStatement = db.query<{
    source: string;
    target: string | null;
  }>(
    `SELECT i.source, i.resolved_path AS target
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.file_path = ? AND s.local_name = ? AND s.kind = 'namespace'`,
  );
  const factsByFile = new Map<string, ExportFact[]>();
  const publishers = new Map<string, boolean>();

  /** An own package without a build: its source file, when that is certain. */
  const targetOf = (source: string): string | null =>
    unresolved(source)?.file ?? null;

  const factsOf = (file: string): ExportFact[] => {
    let facts = factsByFile.get(file);
    if (!facts) {
      facts = exportsStatement.all(file).map((fact) => ({
        ...fact,
        target: fact.target ?? (fact.source ? targetOf(fact.source) : null),
      }));
      factsByFile.set(file, facts);
    }
    return facts;
  };
  const stars = (file: string): string[] =>
    factsOf(file).flatMap((fact) =>
      fact.name === "*" && fact.target ? [fact.target] : [],
    );

  /**
   * Same rule as `published` in `rename-preview.sql`, and also over imports of
   * own packages that the index could not resolve.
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

  const passesOn = ({ source, target }: ExportFact): boolean => {
    if (target !== null) return publishes(target);
    const value = source === null ? undefined : unresolved(source);
    return value?.packageDirectory !== undefined && offers(value);
  };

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
    if (file !== null) return publishes(file);
    return packageDirectory === undefined || packageOffers(packageDirectory);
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
          ? (namespace.target ?? targetOf(namespace.source))
          : null;
      }
      if (fact.source_name === null || fact.target === null) return fact.target;
      return namespaceTarget(fact.target, fact.source_name, seen);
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

  return {
    definitionFiles,
    publishes,
    offers,
    holds,
    namespaceTarget,
    exportOf,
  };
}

export type RenameExports = ReturnType<typeof loadRenameExports>;
