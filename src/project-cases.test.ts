import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ScopeNames } from "../rust/tasks/scope-names";
import {
  differencesOf,
  Findings,
  inOrderOfRules,
  KEYS,
  show,
} from "../rust/tasks/wanted";
import type { Row } from "../rust/tasks/wanted";
import {
  createProjects,
  hasLinks,
  runCodemap as run,
} from "./test-helpers/project-steps";
import type { Answer, Step } from "./test-helpers/project-steps";

interface ProjectCase {
  name: string;
  projectFolder?: string;
  hasNoGit?: boolean;
  steps: Step[];
  args: string[];
  queries?: string[][];
  is?: Result;
  better?: Record<"before" | "after", StoredRow | undefined>[];
  alsoSays?: string[];
}

interface StoredRow {
  table: string;
  row: string;
}

interface Result {
  code: number | null;
  says: string[];
  rows: unknown;
  answers: Answer[];
}

// External: the words depend on the version of Git.
const REASON_OF_GIT = /git log failed \(fatal[^]*?\[<file>\.\.\.\]'\)/;

const FOLDER = join(import.meta.dir, "../rust/apps/codemap/tests");
const FILE = join(FOLDER, "projects.json");
const ROWS = readFileSync(join(FOLDER, "rows.sql"), "utf8");
const cases = JSON.parse(readFileSync(FILE, "utf8")) as ProjectCase[];
const { makeProject, applyStep } = createProjects();

function prepare({ name, projectFolder, hasNoGit, steps }: ProjectCase) {
  const top = makeProject(name, { hasNoGit });
  for (const step of steps) applyStep(top, step);
  return join(top, projectFolder ?? "");
}

function index(one: ProjectCase): Result {
  const root = prepare(one);
  const { code, out, err } = run(root, one.args);
  const beforeCounts = out.split("\n\n  Codemap (full")[0]!;
  const says = `${beforeCounts}\n${err}`
    .replaceAll(root, "<root>")
    .replace(REASON_OF_GIT, "git log failed")
    .split("\n")
    .filter((line) => line.trim() !== "");
  const answer = run(root, ["query", "--no-auto-index", "--json", ROWS]);
  const answers = (one.queries ?? []).map((query) =>
    run(root, ["query", "--no-auto-index", ...query]),
  );
  return { code, says, rows: JSON.parse(answer.out), answers };
}

if (process.env["UPDATE_CASES"]) {
  for (const one of cases) one.is = index(one);
  writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
}

test.each(cases)(
  "the Rust version has to index the same: $name",
  (one) => {
    if (process.platform === "win32" && hasLinks(one.steps)) {
      return;
    }
    expect(index(one)).toEqual(one.is!);
  },
  30_000,
);

const LINKS: Record<string, string> = {
  element_id: "jsx_elements",
  import_id: "imports",
  parent_element_id: "jsx_elements",
  parent_suite_id: "test_suites",
  reference_id: "references",
};

function tablesOf(stored: readonly StoredRow[]): Map<string, Row[]> {
  const tables = Map.groupBy(stored, ({ table }) => table);
  const rows = new Map(
    [...tables].map(([table, rows]) => [table, rows.map(withColumns)]),
  );
  const placeOf = (table: string, id: unknown) => {
    const row = rows.get(table)!.find((row) => row["id"] === id)!;
    const columns =
      KEYS[table] ?? Object.keys(row).filter((key) => key !== "id");
    return columns.map((column) => String(row[column])).join(" ");
  };
  const withPlaces = (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([column]) => column !== "id")
        .map(([column, value]) => {
          const target = column.endsWith("symbol_id")
            ? "symbols"
            : LINKS[column];
          const isLink = target !== undefined && value !== null;
          return [column, isLink ? placeOf(target, value) : value];
        }),
    );
  const byNumber = (rows.get("scopes") ?? []).toSorted(
    (a, b) => Number(a["local_id"]) - Number(b["local_id"]),
  );
  const scopes = new ScopeNames(byNumber);
  return new Map(
    [...rows].map(([table, rows]) => [
      table,
      rows.map((row) => scopes.put(table, withPlaces(row))),
    ]),
  );
}

function withColumns({ table, row }: StoredRow): Row {
  const line = ROWS.split("\n").find((line) =>
    line.includes(`FROM "${table}"`),
  );
  const columns = /json_array\((.*)\) (?:AS|FROM)/.exec(line!)![1]!;
  const names = [...columns.matchAll(/"([^"]+)"/g)].map(([, name]) => name!);
  const values = JSON.parse(row) as unknown[];
  return Object.fromEntries(names.map((name, at) => [name, values[at]]));
}

test("only what is better on purpose differs", () => {
  const findings = new Findings("cases");
  for (const { is, better } of cases) {
    if (better === undefined) continue;
    const before = is!.rows as StoredRow[];
    const [gone, added] = (["before", "after"] as const).map((side) =>
      better.flatMap((pair) => pair[side] ?? []),
    ) as [StoredRow[], StoredRow[]];
    const isGone = ({ table, row }: StoredRow) =>
      gone.some((one) => one.table === table && one.row === row);
    const should = tablesOf(before);
    const after = tablesOf([...before.filter((row) => !isGone(row)), ...added]);
    const tables = new Set([...should.keys(), ...after.keys()]);
    for (const table of inOrderOfRules(tables)) {
      findings.add(
        differencesOf(table, should.get(table) ?? [], after.get(table) ?? []),
      );
    }
  }
  expect(findings.unknown.map(show)).toEqual([]);
});
