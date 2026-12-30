import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import {
  commitChange,
  introducedGate,
  runCli,
} from "../test-helpers/introduced-gate";
import type { Change, Files } from "../test-helpers/introduced-gate";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const newRoot = () => makeDir("codemap-gate-groups-");

const moduleOf = (name: string, ...imported: string[]) =>
  `${imported.map((file) => `import "./${file}";\n`).join("")}export const ${name} = "${name.repeat(9)}";\n`;
const cycleOf = (...files: string[]): Files =>
  Object.fromEntries(
    files.map((file, i) => [
      `src/${file}.ts`,
      moduleOf(file, files[(i + 1) % files.length]!),
    ]),
  );
const functionOf = (name: string, statement: string) =>
  `export function ${name}(v: number) {\n${`  ${statement};\n`.repeat(6)}}\n`;
const loop = (name: string) => functionOf(name, "while (v) v--");
const branch = (name: string) => functionOf(name, "if (v) v++");
const copies = (body: (name: string) => string, ...files: string[]): Files =>
  Object.fromEntries(files.map((file) => [`src/${file}.ts`, body(file)]));

type Case = [
  name: string,
  change: Change,
  introduced: string,
  files: string[],
  all: string,
];

const checkCases = (recipe: string, cases: Case[]) =>
  it.each(cases)("%s", (_, change, introduced, files, all) => {
    const root = newRoot();
    const { count, counted, rows } = introducedGate(root, { recipe }, change);
    expect(counted).toBe(introduced);
    expect(count).toBe(Number.parseInt(introduced));
    expect(rows.map(({ file_path }) => file_path)).toEqual(files);
    expect(runCli(root, "query", "--summary", "--recipe", recipe)).toBe(
      `count: ${all}`,
    );
  });

type CycleCase = [
  name: string,
  change: Change,
  introduced: string,
  files: string[],
  grown: object[],
];

const withLazy = (name: string, imported: string, lazy: string) =>
  `${moduleOf(name, imported)}export const load = () => import("./${lazy}");\n`;

describe("circular-imports counts new cycles, and shows old ones with more files", () => {
  it.each<CycleCase>([
    [
      "a new cycle, also when it moves the numbers of the old ones",
      { before: cycleOf("x", "y"), after: cycleOf("a", "b", "c") },
      "1 cycle, 3 rows",
      ["src/a.ts", "src/b.ts", "src/c.ts"],
      [],
    ],
    [
      "not two more files in an old cycle",
      { before: cycleOf("a", "b"), after: cycleOf("a", "b", "c", "d") },
      "0 cycles, 0 rows",
      [],
      [{ files_before: 2, files: 4, joined: ["src/c.ts", "src/d.ts"] }],
    ],
    [
      "not when a cycle splits in two",
      {
        before: cycleOf("a", "b", "c", "d"),
        after: { ...cycleOf("a", "b"), ...cycleOf("c", "d") },
      },
      "0 cycles, 0 rows",
      [],
      [],
    ],
    [
      "not one part of a split cycle that gets a new file",
      {
        before: cycleOf("a", "b", "c", "d"),
        after: { ...cycleOf("a", "b", "e"), ...cycleOf("c", "d") },
      },
      "0 cycles, 0 rows",
      [],
      [{ files_before: 4, files: 3, joined: ["src/e.ts"] }],
    ],
    [
      "two old cycles that become one",
      {
        before: { ...cycleOf("a", "b"), ...cycleOf("c", "d") },
        after: cycleOf("a", "b", "c", "d"),
      },
      "1 cycle, 4 rows",
      ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      [],
    ],
    [
      "a cycle that a file of an old one makes with a new file",
      {
        before: cycleOf("a", "b", "c"),
        after: { ...cycleOf("a", "d"), ...cycleOf("b", "c") },
      },
      "1 cycle, 2 rows",
      ["src/a.ts", "src/d.ts"],
      [],
    ],
    [
      "not when a file leaves it",
      {
        before: cycleOf("a", "b", "c"),
        after: cycleOf("a", "b"),
        deleted: ["src/c.ts"],
      },
      "0 cycles, 0 rows",
      [],
      [],
    ],
    [
      "not when its files move",
      { before: cycleOf("a", "b"), moved: { src: "lib" } },
      "0 cycles, 0 rows",
      [],
      [],
    ],
    [
      "not a new file in a cycle that moves",
      {
        before: cycleOf("a", "b"),
        moved: { src: "lib" },
        after: {
          "lib/b.ts": moduleOf("b", "a", "c"),
          "lib/c.ts": moduleOf("c", "a"),
        },
      },
      "0 cycles, 0 rows",
      [],
      [{ files_before: 2, files: 3, joined: ["lib/c.ts"] }],
    ],
    [
      "not a file that joins through an import()",
      {
        before: cycleOf("a", "b"),
        after: {
          "src/a.ts": withLazy("a", "b", "c"),
          "src/c.ts": moduleOf("c", "a"),
        },
      },
      "0 cycles, 0 rows",
      [],
      [{ files_before: 2, files: 3, joined: ["src/c.ts"] }],
    ],
    [
      "not when an import() in an old cycle becomes an import",
      {
        before: {
          ...cycleOf("a", "b"),
          "src/a.ts": withLazy("a", "b", "c"),
          "src/c.ts": moduleOf("c", "a"),
        },
        after: { "src/a.ts": moduleOf("a", "b", "c") },
      },
      "0 cycles, 0 rows",
      [],
      [],
    ],
  ])("%s", (_, change, introduced, files, grown) => {
    const gate = introducedGate(
      newRoot(),
      { recipe: "circular-imports" },
      change,
    );
    expect(gate.counted).toBe(introduced);
    expect(gate.count).toBe(Number.parseInt(introduced));
    expect(gate.rows.map(({ file_path }) => file_path).sort()).toEqual(files);
    expect(gate.grown_cycles ?? []).toEqual(grown);
  });
});

const service = (name: string, statement: string) =>
  `export class ${name} {\n${functionOf("run", statement).replace("export function ", "  ")}}\n`;

describe("duplicates counts a group of copies once", () => {
  checkCases("duplicates", [
    [
      "the first copy, with the original",
      { before: copies(loop, "a"), after: copies(loop, "b") },
      "1 group, 2 rows",
      ["src/a.ts", "src/b.ts"],
      "1 group, 2 rows",
    ],
    [
      "a third copy",
      { before: copies(loop, "a", "b"), after: copies(loop, "c") },
      "1 group, 1 row",
      ["src/c.ts"],
      "1 group, 3 rows",
    ],
    [
      "not when one of three copies goes away",
      { before: copies(loop, "a", "b", "c"), deleted: ["src/a.ts"] },
      "0 groups, 0 rows",
      [],
      "1 group, 2 rows",
    ],
    [
      "not when all copies change in the same way",
      { before: copies(loop, "a", "b"), after: copies(branch, "a", "b") },
      "0 groups, 0 rows",
      [],
      "1 group, 2 rows",
    ],
    [
      "not when the files of the copies move",
      { before: copies(loop, "a", "b"), moved: { src: "lib" } },
      "0 groups, 0 rows",
      [],
      "1 group, 2 rows",
    ],
    [
      "only the new group, when a file has two methods of one name",
      {
        before: {
          "src/a.ts":
            service("First", "while (v) v--") + service("Second", "v += 1"),
          "src/b.ts": loop("b"),
        },
        after: {
          "src/a.ts":
            service("First", "while (v) v--") + service("Second", "if (v) v++"),
          ...copies(branch, "c", "d"),
        },
      },
      "1 group, 3 rows",
      ["src/a.ts", "src/c.ts", "src/d.ts"],
      "2 groups, 5 rows",
    ],
  ]);
});

const cyclesGate = (gate: object) => ({
  name: "Cycles",
  recipe: "circular-imports",
  level: "error",
  ...gate,
});
const twoCycles = { ...cycleOf("a", "b", "c"), ...cycleOf("x", "y", "z", "w") };

it("says the same number in every format, and in codemap changes", () => {
  const root = newRoot();
  commitChange(root, [cyclesGate({ scope: "introduced", max: 1 })], {
    before: { "src/index.ts": moduleOf("index") },
    after: twoCycles,
  });
  const words = "2 cycles, 7 rows, your limit is 1";
  const gate = (...args: string[]) =>
    runCli(root, "gate", "--base", "main~1", ...args);

  expect(gate()).toBe(`Gates: fail\nfail  Cycles (error)  ${words}`);
  expect(gate("--format", "annotations").split("\n")[0]).toBe(
    `::error::Cycles: ${words}`,
  );
  expect(gate("--format", "markdown")).toContain(`fail (error): ${words}`);

  const sarif = gate("--format", "sarif");
  const [{ tool, results }] = JSON.parse(sarif).runs;
  expect(tool.driver.rules[0]).toMatchObject({
    fullDescription: { text: `Cycles: ${words}` },
    properties: { count: 2, max: 1 },
  });
  expect(results).toHaveLength(7);
  const report = join(makeDir("codemap-gate-report-"), "gate.sarif");
  writeFileSync(report, sarif);
  const comment = runCli(root, "pr-comment", report);
  expect(comment).toContain("### `codemap.gate.Cycles` (2)");
  expect(comment).toContain("<summary>7 rows</summary>");

  const changes = JSON.parse(
    runCli(root, "changes", "--json", "--base", "main~1"),
  );
  expect(changes.import_cycles).toHaveLength(2);
});

it("names an old cycle with more files in every format and in codemap changes, and passes", () => {
  const root = newRoot();
  commitChange(root, [cyclesGate({ scope: "introduced" })], {
    before: cycleOf("a", "b"),
    after: cycleOf("a", "b", "c", "d", "e", "f"),
  });
  const words =
    "4 files joined an old import cycle (2 files before, 6 now): src/c.ts, src/d.ts, src/e.ts +1";
  const gate = (...args: string[]) =>
    runCli(root, "gate", "--base", "main~1", ...args);

  expect(gate()).toBe(
    `Gates: pass\npass  Cycles (error)  0 cycles, 0 rows, your limit is 0\n  ${words}`,
  );
  expect(gate("--format", "annotations")).toBe(
    `::notice::Gate "Cycles": ${words}`,
  );
  const reports = makeDir("codemap-gate-report-");
  for (const args of [["--json"], ["--format", "sarif"]]) {
    const report = join(reports, "gate.json");
    writeFileSync(report, gate(...args));
    const comment = JSON.parse(runCli(root, "pr-comment", "--json", report));
    expect(comment.markdown).toContain(`- \`Gate "Cycles": ${words}\``);
    expect(comment.is_empty).toBe(false);
  }

  const changes = ["changes", "--base", "main~1"];
  expect(JSON.parse(runCli(root, ...changes, "--json"))).toMatchObject({
    import_cycles: [],
    grown_cycles: [
      {
        files_before: 2,
        files: 6,
        joined: ["src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"],
      },
    ],
  });
  expect(runCli(root, ...changes)).toContain(
    "- 4 files joined an old import cycle (2 files before, 6 now): `src/c.ts`, `src/d.ts`, `src/e.ts` +1",
  );
});

it("counts the groups that have a row in a changed file", () => {
  const root = newRoot();
  commitChange(root, [cyclesGate({ scope: "changed" })], {
    before: twoCycles,
    after: { "src/a.ts": `// changed\n${twoCycles["src/a.ts"]}` },
  });
  expect(runCli(root, "gate", "--base", "main~1")).toBe(
    "Gates: fail\nfail  Cycles (error)  1 cycle, 1 row, your limit is 0",
  );
});

it("says in groups what a new gate finds after the merge", () => {
  const root = newRoot();
  initGitRepository(root);
  commitProjectFiles(root, "base", twoCycles);
  writeProjectFiles(root, {
    ".codemap/config.json": JSON.stringify({ gates: [cyclesGate({})] }),
  });
  expect(runCli(root, "gate", "--base", "main")).toContain(
    'Gate "Cycles" added in this change. It counts after the merge: 2 cycles, 7 rows, limit 0.',
  );
});

describe("query", () => {
  const { startMcp, startHttp } = serverClients();
  const recipe = "circular-imports";

  it("counts groups with --summary, --group-by and in a badge, and lists all rows", async () => {
    const root = newRoot();
    writeProjectFiles(root, twoCycles);
    const query = (...args: string[]) =>
      runCli(root, "query", "--recipe", recipe, ...args);
    const byFolder = {
      group_by: "directory",
      groups: [{ key: "src", count: 2 }],
    };

    expect(JSON.parse(query("--json"))).toHaveLength(7);
    expect(query("--summary")).toBe("count: 2 cycles, 7 rows");
    expect(JSON.parse(query("--summary", "--json"))).toEqual({ count: 2 });
    expect(query("--format", "badge")).toBe("codemap: 2 found");
    const grouped = ["--group-by", "directory", "--summary", "--json"];
    expect(JSON.parse(query(...grouped))).toEqual(byFolder);

    for (const ask of await Promise.all([startMcp(root), startHttp(root)])) {
      const answer = async (args: object) =>
        JSON.parse(await ask("query_recipe", { recipe, ...args }));
      expect(await answer({})).toHaveLength(7);
      expect(await answer({ summary: true })).toMatchObject({ count: 2 });
      expect(
        await answer({ summary: true, group_by: "directory" }),
      ).toMatchObject(byFolder);
    }
  }, 60_000);
});

describe("a recipe of the project", () => {
  const names = (group: string): Files => ({
    ".codemap/recipes/names.sql":
      "SELECT file_path, name, NULLIF(substr(name, 1, 1), 'z') AS letter FROM exports",
    ".codemap/recipes/names.md": `---\n${group}---\nNames of exports.\n`,
    ".codemap/config.json": JSON.stringify({
      gates: [{ name: "Names", recipe: "names", level: "error", max: 9 }],
    }),
    "src/a.ts":
      "export const a1 = 1, a2 = 2, b1 = 3;\nexport const z1 = 4, z2 = 5;\n",
  });
  const gateOf = (group: string, ...args: string[]) => {
    const root = newRoot();
    writeProjectFiles(root, names(group));
    return runCli(root, "gate", ...args);
  };

  it("counts groups, and a row without a value as its own finding", () => {
    expect(gateOf("group:\n  column: letter\n  noun: letter\n")).toBe(
      "Gates: pass\npass  Names (error)  4 letters, 5 rows, your limit is 9",
    );
  });

  it("counts rows without the field", () => {
    expect(gateOf("")).toBe(
      "Gates: pass\npass  Names (error)  5 found, your limit is 9",
    );
  });

  const functionsBy = (identity: string): Files => ({
    ".codemap/recipes/functions.sql":
      "SELECT file_path, name, is_exported AS exported FROM symbols WHERE kind = 'function'",
    ".codemap/recipes/functions.md": `---\n${identity}group:\n  column: exported\n  noun: kind\n---\nFunctions.\n`,
  });
  const exportBoth = (identity: string): Change => ({
    before: {
      ...functionsBy(identity),
      "src/a.ts": "function a() {}\nfunction b() {}\n",
    },
    after: {
      "src/a.ts": "export function a() {}\nexport function b() {}\n",
    },
  });

  it("isn't introduced when only its group changes, unless the identity says so", () => {
    const counted = (identity: string) =>
      introducedGate(newRoot(), { recipe: "functions" }, exportBoth(identity))
        .counted;
    expect(counted("")).toBe("0 kinds, 0 rows");
    expect(counted("identity:\n  - name\n  - exported\n")).toBe(
      "1 kind, 2 rows",
    );
  });

  it("has the same id in a gate, a surface, verify and a baseline", () => {
    const root = newRoot();
    commitChange(
      root,
      [{ name: "g", recipe: "functions", level: "note" }],
      exportBoth(""),
    );
    const ask = (...args: string[]) => JSON.parse(runCli(root, ...args));
    const query = ["query", "--json", "--recipe", "functions"];
    const surface = join(makeDir("codemap-gate-surface-"), "surface.json");

    const ids = ask("gate", "--json").gates[0].rows.map(
      ({ signal_id }: { signal_id: string }) => signal_id,
    );
    ask(...query, "--surface", surface, "--with-row-keys").forEach(
      ({ row_key }: { row_key: string }, i: number) =>
        expect(row_key).toBe(`{"file_path":"src/a.ts","name":"${"ab"[i]}"}`),
    );
    runCli(root, ...query, "--save-baseline");
    writeProjectFiles(root, {
      "src/a.ts": "function a() {}\nfunction b() {}\n",
    });
    const cited = ids.flatMap((id: string) => ["--cite", id]);
    expect(
      ask("verify", "--json", "--surface", surface, ...cited).citations,
    ).toMatchObject(
      ids.map((signal_id: string) => ({ signal_id, status: "stale" })),
    );
    expect(ask(...query, "--baseline", "--summary")).toMatchObject({
      added: 0,
      removed: 0,
    });
  });

  it("gets one clear error for a column that isn't there", () => {
    const answer = JSON.parse(
      gateOf("group:\n  column: leter\n  noun: letter\n", "--json"),
    );
    expect(answer.gates).toMatchObject([
      {
        error:
          'recipe: The query result has no column "leter", but the recipe\'s `group:` names it.',
      },
    ]);
  });
});
