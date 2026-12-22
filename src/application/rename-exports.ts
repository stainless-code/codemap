import type { CodemapDatabase } from "../db";

interface ExportFact {
  name: string;
  source_name: string | null;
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
) {
  const exportsStatement = db.query<ExportFact>(
    `SELECT name, re_export_imported_name AS source_name,
            re_export_resolved_path AS target, is_re_export, line_start,
            column_start
     FROM exports WHERE file_path = ?`,
  );
  const namespaceStatement = db.query<{ target: string | null }>(
    `SELECT i.resolved_path AS target
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.file_path = ? AND s.local_name = ? AND s.kind = 'namespace'`,
  );
  const factsByFile = new Map<string, ExportFact[]>();
  const publishers = new Map<string, boolean>();

  const factsOf = (file: string): ExportFact[] => {
    let facts = factsByFile.get(file);
    if (!facts) {
      facts = exportsStatement.all(file);
      factsByFile.set(file, facts);
    }
    return facts;
  };
  const stars = (file: string): string[] =>
    factsOf(file).flatMap((fact) =>
      fact.name === "*" && fact.target ? [fact.target] : [],
    );

  /** Same rule as `published` in `rename-preview.sql`. */
  const publishes = (file: string): boolean => {
    const known = publishers.get(file);
    if (known !== undefined) return known;
    publishers.set(file, false);
    const named = factsOf(file).filter((fact) => fact.name === symbol);
    const result =
      named.length === 0
        ? stars(file).some(publishes)
        : named.some((fact) =>
            fact.is_re_export
              ? fact.source_name === symbol &&
                fact.target !== null &&
                publishes(fact.target)
              : definitionFiles.has(file) &&
                (fact.source_name ?? symbol) === symbol,
          );
    publishers.set(file, result);
    return result;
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
        return (
          namespaceStatement.get(file, fact.source_name ?? name)?.target ?? null
        );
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

  return { definitionFiles, publishes, holds, namespaceTarget, exportOf };
}

export type RenameExports = ReturnType<typeof loadRenameExports>;
