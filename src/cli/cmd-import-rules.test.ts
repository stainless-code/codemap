import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CLI = join(import.meta.dir, "../index.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface RuleRow {
  file_path: string;
  line: number;
  line_start: number;
  rule_name: string;
  kind: string;
  matched_value: string;
  matched_via: string | null;
  message: string | null;
  evidence_json: string;
}

function createProject(files: Record<string, string>, config: object) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-rules-"));
  roots.push(root);
  const write = (file: string, source: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${source}\n`);
  };
  const configure = (next: object) =>
    write(".codemap/config.json", JSON.stringify(next));
  for (const [file, source] of Object.entries(files)) write(file, source);
  configure(config);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const rows = (...args: string[]): RuleRow[] => {
    const result = run(...args, "--json");
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return JSON.parse(result.stdout);
  };
  return { run, rows, configure };
}

const BOUNDARY = {
  name: "ui-no-server",
  from_glob: "src/ui/**",
  to_glob: "src/server/**",
};
const RULES = [
  { kind: "banned-import", name: "no-lodash", source: "lodash*" },
  { kind: "banned-call", name: "no-eval", callee: "eval" },
];

describe("import and call rules in one recipe", () => {
  const project = createProject(
    {
      "src/server/db.ts": "export const db = 1;\nexport type Db = number;",
      "src/ui/static.ts": `// first line
import { db } from "../server/db";
use(db);`,
      "src/ui/reexport.ts": `export const own = 1;
export {
  db,
  type Db,
} from "../server/db";`,
      "src/ui/lazy.ts": `

export const load = () => import("../server/db");`,
      "src/ui/types.ts": `import type { Db } from "../server/db";
export type Own = Db;`,
      "src/ui/twice.ts": `import type { Db } from "../server/db";
import { db } from "../server/db";
use(db as Db);`,
      "src/ui/required.cjs": `const { db } = require("../server/db");`,
      "src/ui/ignored.ts": `// codemap-ignore-next-line rule-violations
import { db } from "../server/db";
// codemap-ignore-next-line rule-violations
export const load = () => import("../server/db");
export const again = () => import("../server/db");
export const wrapped = () => import(
  // codemap-ignore-next-line rule-violations
  "../server/db"
);
use(db);`,
      "src/ui/ignored-file.ts": `// codemap-ignore-file rule-violations
import { db } from "../server/db";
use(db);`,
      "src/other/allowed.ts": `import { db } from "../server/db";
use(db);`,
      "src/other/lodash.ts": `import map from "lodash/map";
export const lazy = () => import("lodash");
eval("map");
use(map);`,
    },
    {
      boundaries: [
        BOUNDARY,
        { ...BOUNDARY, name: "allowed", action: "allow" },
        { ...BOUNDARY, name: "outside-index", to_glob: "*lodash*" },
      ],
      rules: RULES,
    },
  );
  const places = (rows: RuleRow[]) =>
    rows.map(
      (row) =>
        `${row.file_path.replace("src/", "")}:${row.line} ${row.matched_via}`,
    );

  it("reports a boundary at the line of each import, also of lazy ones", () => {
    const rows = project.rows("boundaries");
    expect(places(rows)).toEqual([
      "ui/ignored.ts:5 lazy",
      "ui/lazy.ts:3 lazy",
      "ui/reexport.ts:2 re-export",
      "ui/required.cjs:1 import",
      "ui/static.ts:2 import",
      "ui/twice.ts:1 import",
      "ui/twice.ts:2 import",
      "ui/types.ts:1 import",
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({
        line_start: row.line,
        rule_name: "ui-no-server",
        kind: "boundary",
        matched_value: "src/server/db.ts",
        message: "src/ui/** must not import src/server/**",
      });
    }
  });

  it("answers all kinds of rules, or one", () => {
    const all = project.rows("query", "--recipe", "rule-violations");
    const only = (kind: string) =>
      project.rows(
        "query",
        "--recipe",
        "rule-violations",
        "--params",
        `kind=${kind}`,
      );
    expect(places(only("banned-import"))).toEqual([
      "other/lodash.ts:1 import",
      "other/lodash.ts:2 lazy",
    ]);
    expect(places(only("banned-call"))).toEqual(["other/lodash.ts:3 null"]);
    expect(only("boundary")).toEqual(project.rows("boundaries"));
    expect(all).toHaveLength(
      only("boundary").length +
        only("banned-import").length +
        only("banned-call").length,
    );
  });

  it("lets a param win over the one of the outcome command", () => {
    expect(
      places(project.rows("boundaries", "--params", "kind=banned-call")),
    ).toEqual(["other/lodash.ts:3 null"]);
  });

  it("points SARIF, Code Climate and annotations to the line", () => {
    const report = (format: string) =>
      project.run("boundaries", "--format", format).stdout;
    const lazy = JSON.parse(report("sarif")).runs[0].results.find(
      (result: { locations: any[] }) =>
        result.locations[0].physicalLocation.artifactLocation.uri ===
        "src/ui/lazy.ts",
    );
    expect(lazy.locations[0].physicalLocation.region.startLine).toBe(3);
    expect(lazy.message.text).toContain("must not import");
    expect(
      JSON.parse(report("codeclimate")).find(
        (issue: { location: { path: string } }) =>
          issue.location.path === "src/ui/static.ts",
      ).location.lines.begin,
    ).toBe(2);
    expect(report("annotations")).toContain("file=src/ui/static.ts,line=2");
  });
});

describe("gates on boundaries", () => {
  const project = createProject(
    {
      "src/server/db.ts": "export const db = 1;",
      "src/ui/lazy.ts": `\nexport const load = () => import("../server/db");`,
    },
    {},
  );
  const gate = (params?: object) => ({
    gates: [
      {
        name: "Architecture",
        recipe: "rule-violations",
        level: "error",
        ...(params === undefined ? {} : { params }),
      },
    ],
  });

  it("fail at the line of the import", () => {
    project.configure({
      boundaries: [BOUNDARY],
      ...gate({ kind: "boundary" }),
    });
    const result = project.run("gate", "--format", "annotations");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("file=src/ui/lazy.ts,line=2");
  });

  it.each([
    [{}, undefined, "No rules are configured"],
    [{ rules: RULES }, { kind: "boundary" }, "No boundaries are configured"],
    [
      { boundaries: [{ ...BOUNDARY, action: "allow" }] },
      { kind: "boundary" },
      "No boundaries are configured",
    ],
    [
      { boundaries: [BOUNDARY] },
      { kind: "banned-call" },
      "No banned-call rules are configured",
    ],
    [{ boundaries: [BOUNDARY] }, { kind: "boundry" }, `"boundry" is no kind`],
  ])("fail for %p with %p", (config, params, message) => {
    project.configure({ ...config, ...gate(params) });
    const gated = project.run("gate");
    expect(gated.status).toBe(1);
    expect(gated.stderr).toContain(message);
    const asked = project.run(
      "query",
      "--json",
      "--recipe",
      "rule-violations",
      ...Object.entries(params ?? {}).flatMap(([key, value]) => [
        "--params",
        `${key}=${value}`,
      ]),
    );
    expect(JSON.parse(asked.stdout)).toEqual([]);
    expect(asked.stderr).toContain(message);
  });

  it("say nothing when a rule simply matches nothing", () => {
    project.configure({ rules: RULES, ...gate() });
    expect(project.run("gate").status).toBe(0);
    expect(
      project.run("query", "--recipe", "rule-violations").stderr,
    ).not.toContain("configured");
  });
});
