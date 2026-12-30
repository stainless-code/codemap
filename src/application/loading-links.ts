import type { CodemapDatabase, SymbolRow } from "../db";
import { loadExportGraph } from "./bindings-engine";

export const linkKey = (from: string, to: string): string => `${from}\0${to}`;

const fileOf = (key: string): string => key.split("\0")[0]!;

const filesOf = (keys: Iterable<string>): Set<string> =>
  new Set([...keys].map(fileOf));

/** External: TypeScript drops an import or a re-export that brings only types, also without the word `type`. https://www.typescriptlang.org/tsconfig/#verbatimModuleSyntax */
export function findLoadingLinks(
  db: CodemapDatabase,
  links: ReadonlySet<string>,
  keepsTypeImports: (file: string) => boolean,
): Set<string> {
  const loading = new Set<string>();
  const declarations = new Map<string, Set<string>>();
  const exportGraph = loadExportGraph(db, true, undefined, undefined, {
    resolveModuleNamespaces: true,
  });
  for (const { from_path, to_path, name } of readBroughtNames(
    db,
    filesOf(links),
  )) {
    const link = linkKey(from_path, to_path);
    if (!links.has(link) || loading.has(link)) continue;
    const origin =
      name !== null && /\.[cm]?tsx?$/.test(from_path)
        ? exportGraph.resolve(to_path, name)
        : null;
    if (origin?.truncated !== 0) {
      loading.add(link);
      continue;
    }
    const declaration = linkKey(origin.to_file, origin.to_name);
    declarations.set(
      declaration,
      (declarations.get(declaration) ?? new Set()).add(link),
    );
  }
  const types = findTypes(db, filesOf(declarations.keys()));
  const bringingTypes = new Set<string>();
  for (const [declaration, bringing] of declarations) {
    const found = types.has(declaration) ? bringingTypes : loading;
    for (const link of bringing) found.add(link);
  }
  const withoutValues = [...bringingTypes].filter((link) => !loading.has(link));
  const keeping = new Set([...filesOf(withoutValues)].filter(keepsTypeImports));
  for (const link of withoutValues) {
    if (keeping.has(fileOf(link))) loading.add(link);
  }
  return loading;
}

export function readBroughtNames(
  db: CodemapDatabase,
  importers: Iterable<string>,
) {
  return db
    .query<{ from_path: string; to_path: string; name: string | null }>(
      `WITH importer(path) AS MATERIALIZED (SELECT value FROM json_each(?))
       SELECT i.file_path AS from_path, i.resolved_path AS to_path,
              CASE s.kind WHEN 'named' THEN s.imported_name END AS name
       FROM importer CROSS JOIN imports i ON i.file_path = importer.path
       LEFT JOIN import_specifiers s ON s.import_id = i.id
       WHERE i.is_type_only = 0 AND i.resolved_path IS NOT NULL
         AND s.is_type_only IS NOT 1
       UNION
       SELECT e.file_path, e.re_export_resolved_path, e.re_export_imported_name
       FROM importer CROSS JOIN exports e ON e.file_path = importer.path
       WHERE e.is_re_export = 1 AND e.is_type_only = 0
         AND e.re_export_resolved_path IS NOT NULL
       ORDER BY 1, 2, 3`,
    )
    .all(JSON.stringify([...importers]));
}

function findTypes(db: CodemapDatabase, files: Iterable<string>): Set<string> {
  const symbols = db
    .query<Pick<SymbolRow, "file_path" | "name" | "kind">>(
      `WITH declaring(path) AS MATERIALIZED (SELECT value FROM json_each(?))
       SELECT s.file_path, s.name, s.kind
       FROM declaring CROSS JOIN symbols s ON s.file_path = declaring.path
       WHERE s.scope_local_id = 0`,
    )
    .all(JSON.stringify([...files]));
  return namesOfTypes(
    symbols.map(({ file_path, name, kind }) => ({
      name: linkKey(file_path, name),
      kind,
    })),
  );
}

export function namesOfTypes(
  symbols: readonly Pick<SymbolRow, "name" | "kind">[],
): Set<string> {
  const [types, values] = [new Set<string>(), new Set<string>()];
  for (const { name, kind } of symbols) {
    (kind === "interface" || kind === "type" ? types : values).add(name);
  }
  return new Set([...types].filter((name) => !values.has(name)));
}
