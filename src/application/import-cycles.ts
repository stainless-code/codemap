import type { CodemapDatabase } from "../db";
import { movedPaths } from "../git-changed";
import type { ChangedFile } from "../git-changed";

export interface CycleRow {
  [column: string]: unknown;
  cycle_id: number;
  cycle_size: number;
  kind: string;
  file_path: string;
  path: string;
}

/** An import cycle of the base that got more files. */
export interface GrownCycle {
  files_before: number;
  files: number;
  /** Files that were in no cycle at the base. */
  joined: string[];
}

export interface ImportCycle {
  kind: string;
  files: number;
  path: string;
}

export const isCycleRow = (row: unknown): row is CycleRow => {
  if (typeof row !== "object" || row === null) return false;
  const { cycle_id, cycle_size, kind, file_path, path } = row as CycleRow;
  return (
    typeof cycle_id === "number" &&
    typeof cycle_size === "number" &&
    [kind, file_path, path].every((value) => typeof value === "string")
  );
};

export function compareCycles(
  baseRows: readonly CycleRow[],
  rows: readonly CycleRow[],
  readMovedFiles: () => ReadonlyMap<string, string>,
): { added: CycleRow[]; grown: GrownCycle[] } {
  const now = connectFiles(rows);
  let before = connectFiles(baseRows);
  const isGone = [...before.keys()].some((file) => !now.has(file));
  if (isGone && [...now.keys()].some((file) => !before.has(file))) {
    before = connectFiles(baseRows, readMovedFiles());
  }
  const added = new Set<ReadonlySet<string>>();
  const grown: GrownCycle[] = [];
  const listed = Map.groupBy(rows, ({ file_path }) => now.get(file_path)!);
  for (const [cycle, itsRows] of listed) {
    const old = [...cycle].flatMap((file) => before.get(file) ?? []);
    const [first, ...others] = new Set(old);
    if (first === undefined || others.length > 0 || old.length < 2) {
      added.add(cycle);
      continue;
    }
    const joined = itsRows
      .map(({ file_path }) => file_path)
      .filter((file) => !before.has(file))
      .sort();
    if (joined.length === 0) continue;
    grown.push({ files_before: first.size, files: cycle.size, joined });
  }
  return {
    added: rows.filter(({ file_path }) => added.has(now.get(file_path)!)),
    grown,
  };
}

function connectFiles(
  rows: readonly CycleRow[],
  moved: ReadonlyMap<string, string> = new Map(),
): Map<string, ReadonlySet<string>> {
  const cycleOf = new Map<string, ReadonlySet<string>>();
  for (const listed of Map.groupBy(rows, (row) => row.cycle_id).values()) {
    const files = listed
      .flatMap(({ path }) => path.split(/ -(?:lazy-|type-)?> /))
      .map((file) => moved.get(file) ?? file);
    const known = new Set(files.flatMap((file) => cycleOf.get(file) ?? []));
    const cycle = new Set([files, ...known].flatMap((part) => [...part]));
    for (const file of cycle) cycleOf.set(file, cycle);
  }
  return cycleOf;
}

const NAMED_FILES = 3;

export function describeGrownCycle(
  { files_before, files, joined }: GrownCycle,
  show = (file: string): string => file,
): string {
  const named = joined.slice(0, NAMED_FILES).map(show).join(", ");
  const more = joined.length - NAMED_FILES;
  return `${joined.length} file${joined.length === 1 ? "" : "s"} joined an old import cycle (${files_before} files before, ${files} now): ${named}${more > 0 ? ` +${more}` : ""}`;
}

export function compareImportCycles(
  baseDb: CodemapDatabase,
  db: CodemapDatabase,
  files: readonly ChangedFile[],
): { import_cycles: ImportCycle[]; grown_cycles: GrownCycle[] } {
  const [before, now] = [baseDb, db].map((index) =>
    index
      .query<CycleRow>(
        `SELECT cycle_id, cycle_size, kind, file_path, path FROM module_cycles
         WHERE kind != 'type' ORDER BY file_path`,
      )
      .all(),
  );
  const { added, grown } = compareCycles(before!, now!, () =>
    movedPaths(files),
  );
  const cycles = Map.groupBy(added, ({ cycle_id }) => cycle_id).values();
  return {
    import_cycles: [...cycles].map(([row]) => ({
      kind: row!.kind,
      files: row!.cycle_size,
      path: row!.path,
    })),
    grown_cycles: grown,
  };
}
