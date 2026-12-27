import { CALLS_AST_ONLY_SQL } from "../db";
import type { CodemapDatabase } from "../db";
import type { ComparedSide, Declaration } from "./change-declarations";
import { compareText } from "./change-files";
import { createClassMembers } from "./class-members";
import { findModuleObjectUses } from "./module-object-uses";
import type { Use } from "./module-object-uses";
import { CALLS_ON_UNKNOWN_CLASS_SQL } from "./possible-calls";
import { NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";

type UsedDeclaration = Pick<
  Declaration,
  "file_path" | "ids" | "is_member" | "name" | "ranges"
>;

export interface CallPlace {
  file_path: string;
  line_start: number;
}

export interface Uses {
  places: CallPlace[];
  test_files: string[];
  files_outside_change: number;
  through: string[];
}

export interface FoundUses {
  uses: Uses;
  used_directly_in: Set<string>;
  possible_uses: CallPlace[];
}

const USES_SQL = `
WITH wanted(id) AS (SELECT value FROM json_each(?))
SELECT symbol_id, file_path, line_start
FROM (
  SELECT used.id AS symbol_id, r.file_path, r.line_start
  FROM wanted
  CROSS JOIN symbols used ON used.id = wanted.id
  CROSS JOIN bindings b ON b.resolved_symbol_id = used.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE ${NOT_IMPORT_OR_EXPORT_SQL}
  UNION
  SELECT c.callee_symbol_id, c.file_path, c.line_start
  FROM wanted
  CROSS JOIN calls c ON c.callee_symbol_id = wanted.id
  WHERE ${CALLS_AST_ONLY_SQL} AND c.callee_resolution_kind IS NOT 'library'
  UNION
  SELECT u.symbol_id, u.file_path, u.line_start
  FROM wanted
  CROSS JOIN import_only_uses u ON u.symbol_id = wanted.id
  WHERE u.is_whole_module = 0
  UNION
  SELECT json_extract(value, '$.symbol_id'), json_extract(value, '$.file_path'),
         json_extract(value, '$.line_start')
  FROM json_each(?)
)
ORDER BY file_path, line_start`;

export function readUses<T extends UsedDeclaration>(
  { db, testFiles }: ComparedSide,
  declarations: readonly T[],
  changedPaths: ReadonlySet<string>,
): Map<T, FoundUses> {
  const { replacedBy } = createClassMembers(db);
  const usedAs = new Map<number, T[]>();
  const found = new Map<T, FoundUses>();
  const link = (id: number, declaration: T): void => {
    const known = usedAs.get(id);
    if (known === undefined) usedAs.set(id, [declaration]);
    else known.push(declaration);
  };
  for (const declaration of declarations) {
    const bases = declaration.is_member
      ? declaration.ids.flatMap(
          (id) => replacedBy(declaration.file_path, id).members,
        )
      : [];
    for (const id of declaration.ids) link(id, declaration);
    for (const { id } of bases) link(id, declaration);
    found.set(declaration, {
      uses: {
        places: [],
        test_files: [],
        files_outside_change: 0,
        through: [
          ...new Set(bases.map((base) => `${base.parent_name}.${base.name}`)),
        ],
      },
      used_directly_in: new Set(),
      possible_uses: [],
    });
  }

  const ids = [...usedAs.keys()];
  const fromModules = findModuleObjectUses(db, ids);
  const rows = db
    .query<Use>(USES_SQL)
    .all(JSON.stringify(ids), JSON.stringify(fromModules.uses));
  const seen = new Set<string>();
  const firstInFile = ({ symbol_id, file_path, line_start }: Use) =>
    usedAs.get(symbol_id)!.filter((declaration) => {
      const place = `${declaration.ids[0]}\0${file_path}`;
      if (seen.has(place) || isInside(declaration, file_path, line_start)) {
        return false;
      }
      seen.add(place);
      return true;
    });
  for (const use of rows) {
    const { symbol_id, file_path, line_start } = use;
    for (const declaration of usedAs.get(symbol_id)!) {
      if (
        declaration.ids.includes(symbol_id) &&
        !isInside(declaration, file_path, line_start)
      ) {
        found.get(declaration)!.used_directly_in.add(file_path);
      }
    }
    for (const declaration of firstInFile(use)) {
      const { places, test_files } = found.get(declaration)!.uses;
      if (testFiles.has(file_path)) test_files.push(file_path);
      else places.push({ file_path, line_start });
    }
  }
  fromModules.unclear.sort(
    (a, b) =>
      compareText(a.file_path, b.file_path) || a.line_start - b.line_start,
  );
  for (const use of fromModules.unclear) {
    const { file_path, line_start } = use;
    for (const declaration of firstInFile(use)) {
      found.get(declaration)!.possible_uses.push({ file_path, line_start });
    }
  }

  const callsOnUnknownClass = findCallsOnUnknownClass(
    db,
    declarations.filter(({ is_member }) => is_member).map(memberName),
  );
  const isOutside = (path: string): boolean => !changedPaths.has(path);
  for (const [declaration, entry] of found) {
    const { uses } = entry;
    if (declaration.is_member) {
      entry.possible_uses =
        callsOnUnknownClass.get(memberName(declaration)) ?? [];
    }
    uses.files_outside_change = uses.places.filter(({ file_path }) =>
      isOutside(file_path),
    ).length;
    uses.places = firstThose(uses.places, ({ file_path }) =>
      isOutside(file_path),
    );
    uses.test_files = firstThose(uses.test_files, (path) => !isOutside(path));
  }
  return found;
}

const firstThose = <T>(items: T[], isFirst: (item: T) => boolean): T[] => [
  ...items.filter(isFirst),
  ...items.filter((item) => !isFirst(item)),
];

const memberName = ({ name }: UsedDeclaration): string =>
  name.slice(name.lastIndexOf(".") + 1);

const isInside = (
  { file_path, ranges }: UsedDeclaration,
  path: string,
  line: number,
): boolean =>
  path === file_path &&
  ranges.some(([start, end]) => line >= start && line <= end);

function findCallsOnUnknownClass(
  db: CodemapDatabase,
  names: readonly string[],
): Map<string, CallPlace[]> {
  const rows = db
    .query<CallPlace & { name: string }>(
      `SELECT DISTINCT r.name, c.id, c.file_path, c.line_start
       ${CALLS_ON_UNKNOWN_CLASS_SQL}
       ORDER BY c.file_path, c.line_start`,
    )
    .all(JSON.stringify([...new Set(names)]));
  return Map.groupBy(rows, ({ name }) => name);
}
