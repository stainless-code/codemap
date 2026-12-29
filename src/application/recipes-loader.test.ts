import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_FILE_ANCHOR_PARAMS,
  FILE_ANCHOR_PARAMS,
  RECIPE_ANCHORS,
  SYMBOL_ANCHOR_PARAMS,
  assertAdHocSqlAllowed,
  deriveRecipeAnchor,
  extractFrontmatterAndBody,
  loadAllRecipes,
  mergeRecipes,
  readRecipesFromDir,
  resolveRecipeAnchor,
  validateRecipeSql,
} from "./recipes-loader";
import type { LoadedRecipe } from "./recipes-loader";

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "recipes-loader-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function makeRecipeDir(name: string): string {
  const dir = join(workDir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("readRecipesFromDir", () => {
  it("returns [] when directory doesn't exist (project-recipes case)", () => {
    expect(readRecipesFromDir(join(workDir, "missing"), "project")).toEqual([]);
  });

  it("ignores non-.sql files", () => {
    const dir = makeRecipeDir("ignore-noise");
    writeFileSync(join(dir, "fan-out.sql"), "SELECT 1\n");
    writeFileSync(join(dir, "README.md"), "# unrelated\n");
    writeFileSync(join(dir, ".DS_Store"), "");
    const r = readRecipesFromDir(dir, "bundled");
    expect(r.map((x) => x.id)).toEqual(["fan-out"]);
  });

  it("loads SQL only — no sibling .md → description/body/actions undefined", () => {
    const dir = makeRecipeDir("sql-only");
    writeFileSync(join(dir, "fan-out.sql"), "SELECT 1\n");
    const r = readRecipesFromDir(dir, "bundled");
    expect(r).toHaveLength(1);
    const recipe = r[0]!;
    expect(recipe).toMatchObject({
      id: "fan-out",
      sql: "SELECT 1\n",
      description: undefined,
      body: undefined,
      actions: undefined,
      source: "bundled",
      shadows: false,
    });
  });

  it("pairs sibling .md — description = first non-empty line, body = full text", () => {
    const dir = makeRecipeDir("with-md");
    writeFileSync(join(dir, "fan-out.sql"), "SELECT 1\n");
    writeFileSync(
      join(dir, "fan-out.md"),
      "# Fan-out\n\nWhen to use: …\n\nFollow-up SQL: …\n",
    );
    const r = readRecipesFromDir(dir, "bundled");
    expect(r[0]!.description).toBe("Fan-out");
    expect(r[0]!.body).toContain("When to use");
  });

  it("description strips leading `# ` heading marker", () => {
    const dir = makeRecipeDir("md-headers");
    writeFileSync(join(dir, "x.sql"), "SELECT 1\n");
    writeFileSync(join(dir, "x.md"), "## Heading two\n\ncontent\n");
    expect(readRecipesFromDir(dir, "bundled")[0]!.description).toBe(
      "Heading two",
    );
  });

  it("returns recipes sorted by id (deterministic order)", () => {
    const dir = makeRecipeDir("ordering");
    writeFileSync(join(dir, "zebra.sql"), "SELECT 1\n");
    writeFileSync(join(dir, "alpha.sql"), "SELECT 2\n");
    writeFileSync(join(dir, "monkey.sql"), "SELECT 3\n");
    const r = readRecipesFromDir(dir, "project");
    expect(r.map((x) => x.id)).toEqual(["alpha", "monkey", "zebra"]);
  });

  it("throws on empty SQL (just whitespace + comments)", () => {
    const dir = makeRecipeDir("empty");
    writeFileSync(
      join(dir, "blank.sql"),
      "-- this is just a comment\n   \n-- and another\n",
    );
    expect(() => readRecipesFromDir(dir, "project")).toThrow(/empty/);
  });

  it("counts SQL with content as non-empty even with leading comments", () => {
    const dir = makeRecipeDir("comments-then-sql");
    writeFileSync(
      join(dir, "x.sql"),
      "-- doc comment line\nSELECT path FROM files\n",
    );
    expect(readRecipesFromDir(dir, "bundled")).toHaveLength(1);
  });

  it("returns [] for a non-directory path (not an error)", () => {
    const filePath = join(workDir, "actually-a-file.txt");
    writeFileSync(filePath, "");
    expect(readRecipesFromDir(filePath, "bundled")).toEqual([]);
  });
});

describe("mergeRecipes", () => {
  function recipe(id: string, source: LoadedRecipe["source"]): LoadedRecipe {
    return {
      id,
      sql: `SELECT '${id}'`,
      description: undefined,
      body: undefined,
      actions: undefined,
      params: undefined,
      source,
      shadows: false,
    };
  }

  it("project-only — no shadows, no merging", () => {
    const r = mergeRecipes(
      [],
      [recipe("a", "project"), recipe("b", "project")],
    );
    expect(r.map((x) => `${x.id}:${x.source}:${x.shadows}`)).toEqual([
      "a:project:false",
      "b:project:false",
    ]);
  });

  it("bundled-only — passes through, sorted by id", () => {
    const r = mergeRecipes(
      [recipe("zebra", "bundled"), recipe("alpha", "bundled")],
      [],
    );
    expect(r.map((x) => x.id)).toEqual(["alpha", "zebra"]);
  });

  it("project shadows bundled — project wins, shadows: true", () => {
    const r = mergeRecipes(
      [recipe("fan-out", "bundled"), recipe("fan-in", "bundled")],
      [recipe("fan-out", "project")],
    );
    const fanOut = r.find((x) => x.id === "fan-out")!;
    expect(fanOut.source).toBe("project");
    expect(fanOut.shadows).toBe(true);
    expect(r.filter((x) => x.id === "fan-out")).toHaveLength(1);
    const fanIn = r.find((x) => x.id === "fan-in")!;
    expect(fanIn.source).toBe("bundled");
    expect(fanIn.shadows).toBe(false);
  });

  it("project recipe with no bundled match — shadows: false", () => {
    const r = mergeRecipes(
      [recipe("fan-out", "bundled")],
      [recipe("internal-flaky-tests", "project")],
    );
    const internal = r.find((x) => x.id === "internal-flaky-tests")!;
    expect(internal.shadows).toBe(false);
  });
});

describe("loadAllRecipes — bundled + project composition", () => {
  it("loads bundled-only when projectDir is undefined", () => {
    const dir = makeRecipeDir("bundled-only");
    writeFileSync(join(dir, "fan-out.sql"), "SELECT 1\n");
    const { recipes: r } = loadAllRecipes({
      bundledDir: dir,
      projectDir: undefined,
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.source).toBe("bundled");
  });

  it("loads bundled + project, sorted by id", () => {
    const bundledDir = makeRecipeDir("bundled");
    const projectDir = makeRecipeDir("project");
    writeFileSync(join(bundledDir, "fan-out.sql"), "SELECT 1\n");
    writeFileSync(
      join(projectDir, "internal-flaky-tests.sql"),
      "SELECT path FROM files\n",
    );
    const { recipes: r } = loadAllRecipes({ bundledDir, projectDir });
    expect(r.map((x) => `${x.id}:${x.source}`)).toEqual([
      "fan-out:bundled",
      "internal-flaky-tests:project",
    ]);
  });

  it("project recipe shadows bundled with same id (project wins, shadows: true)", () => {
    const bundledDir = makeRecipeDir("bundled-shadowed");
    const projectDir = makeRecipeDir("project-shadowing");
    writeFileSync(join(bundledDir, "fan-out.sql"), "SELECT 1\n");
    writeFileSync(
      join(projectDir, "fan-out.sql"),
      "SELECT 'project version'\n",
    );
    const { recipes: r } = loadAllRecipes({ bundledDir, projectDir });
    expect(r).toHaveLength(1);
    const recipe = r[0]!;
    expect(recipe.source).toBe("project");
    expect(recipe.shadows).toBe(true);
    expect(recipe.sql).toContain("project version");
  });

  it("missing .codemap/recipes/ directory is not an error", () => {
    const bundledDir = makeRecipeDir("bundled");
    writeFileSync(join(bundledDir, "x.sql"), "SELECT 1\n");
    const { recipes: r } = loadAllRecipes({
      bundledDir,
      projectDir: join(workDir, "does-not-exist"),
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.source).toBe("bundled");
  });

  it("still throws for a bundled recipe that can't be loaded", () => {
    const bundledDir = makeRecipeDir("bundled");
    writeFileSync(join(bundledDir, "x.sql"), "");
    expect(() => loadAllRecipes({ bundledDir, projectDir: undefined })).toThrow(
      /is empty/,
    );
  });
});

describe("validateRecipeSql — load-time DML/DDL deny-list", () => {
  it("accepts SELECT (the common case)", () => {
    expect(() =>
      validateRecipeSql("ok", "/tmp/ok.sql", "SELECT 1\n"),
    ).not.toThrow();
  });

  it("accepts WITH-prefixed CTEs", () => {
    expect(() =>
      validateRecipeSql(
        "cte",
        "/tmp/cte.sql",
        "WITH x AS (SELECT 1) SELECT * FROM x\n",
      ),
    ).not.toThrow();
  });

  it("rejects DELETE with recipe-aware error", () => {
    expect(() =>
      validateRecipeSql("bad", "/tmp/bad.sql", "DELETE FROM files\n"),
    ).toThrow(/recipes must be read-only/);
  });

  for (const verb of [
    "INSERT",
    "UPDATE",
    "DROP",
    "CREATE",
    "ALTER",
    "ATTACH",
    "DETACH",
    "REPLACE",
    "TRUNCATE",
    "VACUUM",
    "PRAGMA",
  ]) {
    it(`rejects ${verb} at load time`, () => {
      expect(() =>
        validateRecipeSql(
          "bad",
          "/tmp/bad.sql",
          `${verb} something arbitrary\n`,
        ),
      ).toThrow(/read-only/);
    });
  }

  it("ignores leading -- comments before the keyword", () => {
    expect(() =>
      validateRecipeSql(
        "ok",
        "/tmp/ok.sql",
        "-- doc line\n-- another doc\nSELECT 1\n",
      ),
    ).not.toThrow();
  });

  it("rejects lowercase deny-list keywords (case-insensitive)", () => {
    expect(() =>
      validateRecipeSql("bad", "/tmp/bad.sql", "drop table x\n"),
    ).toThrow(/read-only/);
  });

  it("strips block /* */ comments before deciding the first keyword", () => {
    expect(() =>
      validateRecipeSql(
        "ok",
        "/tmp/ok.sql",
        "/* notes about INSERT semantics — see issue #42 */\nSELECT 1\n",
      ),
    ).not.toThrow();
  });

  it("rejects DELETE smuggled after a leading block comment (defence in depth)", () => {
    expect(() =>
      validateRecipeSql(
        "bad",
        "/tmp/bad.sql",
        "/* SELECT */ DELETE FROM files\n",
      ),
    ).toThrow(/read-only/);
  });

  it.each([
    "-- Files below src/*\nSELECT path FROM files WHERE path NOT GLOB '*/test/*'\n",
    "-- /*\nSELECT 1 -- */\n",
  ])("accepts a glob in a -- comment: %j", (sql) => {
    expect(() => validateRecipeSql("ok", "/tmp/ok.sql", sql)).not.toThrow();
  });

  it.each(["", "\n", "-- nothing yet", "-- a\n/* b */ -- c\n"])(
    "rejects %j as empty",
    (sql) => {
      expect(() => validateRecipeSql("blank", "/tmp/blank.sql", sql)).toThrow(
        /is empty/,
      );
    },
  );

  it("rejects pure-block-comment files as empty (no SQL after stripping)", () => {
    expect(() =>
      validateRecipeSql(
        "blank",
        "/tmp/blank.sql",
        "/* placeholder, no SQL yet */\n",
      ),
    ).toThrow(/empty/);
  });
});

describe("assertAdHocSqlAllowed", () => {
  it.each(["ATTACH DATABASE 'x.db' AS e", "DETACH e", "VACUUM INTO 'x.db'"])(
    "rejects %s, which SQLite runs even on a read-only connection",
    (sql) => {
      expect(() => assertAdHocSqlAllowed(sql)).toThrow("is not allowed");
    },
  );

  it.each(["", "-- only a comment", "(SELECT 1)", "/* unclosed SELECT 1"])(
    "rejects %p, whose first keyword it cannot tell",
    (sql) => {
      expect(() => assertAdHocSqlAllowed(sql)).toThrow("is not allowed");
    },
  );
});

describe("extractFrontmatterAndBody — YAML actions parser", () => {
  it("returns body as full text when no frontmatter delimiter present", () => {
    const md = "Just some plain markdown.\n";
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toBeUndefined();
    expect(r.params).toBeUndefined();
    expect(r.body).toBe(md);
  });

  it("parses a single action with type only", () => {
    const md = `---
actions:
  - type: review-coupling
---
Body line one
Body line two
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toEqual([{ type: "review-coupling" }]);
    expect(r.body.startsWith("Body line one")).toBe(true);
  });

  it("parses action with type + description (double-quoted)", () => {
    const md = `---
actions:
  - type: split-barrel
    description: "Confirm intent before splitting."
---
body
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toEqual([
      { type: "split-barrel", description: "Confirm intent before splitting." },
    ]);
  });

  it("parses action with command template", () => {
    const md = `---
actions:
  - type: apply-x
    command: codemap apply foo --params old={{old}} --yes
---
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toEqual([
      {
        type: "apply-x",
        command: "codemap apply foo --params old={{old}} --yes",
      },
    ]);
  });

  it("parses action with auto_fixable: true (boolean scalar)", () => {
    const md = `---
actions:
  - type: delete-file
    auto_fixable: true
    description: bare unquoted text is fine
---
body
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toEqual([
      {
        type: "delete-file",
        auto_fixable: true,
        description: "bare unquoted text is fine",
      },
    ]);
  });

  it("parses multiple action items", () => {
    const md = `---
actions:
  - type: a
  - type: b
    description: second
---
body
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toEqual([
      { type: "a" },
      { type: "b", description: "second" },
    ]);
  });

  it("returns undefined actions when no actions key in frontmatter", () => {
    const md = `---
some_other_key: value
---
body
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toBeUndefined();
    expect(r.params).toBeUndefined();
    expect(r.body.startsWith("body")).toBe(true);
  });

  it("ignores keys that a newer version may add", () => {
    const r = extractFrontmatterAndBody(`---
later: true
actions:
  - type: review
    later: 1
params:
  - name: old
    type: string
    later: x
---
body
`);
    expect(r.actions).toEqual([{ type: "review" }]);
    expect(r.params).toEqual([{ name: "old", type: "string" }]);
  });

  it("treats malformed frontmatter (no closing ---) as no frontmatter", () => {
    const md = `---
actions:
  - type: foo
this never closes
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.actions).toBeUndefined();
    expect(r.params).toBeUndefined();
    expect(r.body).toBe(md);
  });

  it("parses params block-list frontmatter", () => {
    const md = `---
params:
  - name: kind
    type: string
    required: true
    description: Symbol kind
  - name: min_coverage
    type: number
    required: false
    default: 80
  - name: include_tests
    type: boolean
    default: true
---
body
`;
    const r = extractFrontmatterAndBody(md);
    expect(r.params).toEqual([
      {
        name: "kind",
        type: "string",
        required: true,
        description: "Symbol kind",
      },
      {
        name: "min_coverage",
        type: "number",
        required: false,
        default: 80,
      },
      {
        name: "include_tests",
        type: "boolean",
        default: true,
      },
    ]);
  });
});

describe("readRecipesFromDir — frontmatter integration", () => {
  it("populates actions from sibling .md frontmatter", () => {
    const dir = makeRecipeDir("with-frontmatter");
    writeFileSync(join(dir, "fan-out.sql"), "SELECT 1\n");
    writeFileSync(
      join(dir, "fan-out.md"),
      `---
actions:
  - type: review-coupling
    description: "High fan-out usually means orchestrator role."
---

Top 10 files by dependency fan-out (edge count)
`,
    );
    const r = readRecipesFromDir(dir, "bundled");
    expect(r).toHaveLength(1);
    expect(r[0]!.actions).toEqual([
      {
        type: "review-coupling",
        description: "High fan-out usually means orchestrator role.",
      },
    ]);
    expect(r[0]!.description).toBe(
      "Top 10 files by dependency fan-out (edge count)",
    );
  });
});

describe("extractFrontmatterAndBody — anchor declaration", () => {
  it("parses each valid anchor scalar", () => {
    for (const anchor of ["symbol", "file", "global"] as const) {
      const r = extractFrontmatterAndBody(`---
anchor: ${anchor}
---
body
`);
      expect(r.anchor).toBe(anchor);
      expect(r.body.startsWith("body")).toBe(true);
    }
  });

  it("returns undefined anchor when the key is absent", () => {
    const r = extractFrontmatterAndBody(`---
category: Graphs
---
body
`);
    expect(r.anchor).toBeUndefined();
  });

  it("rejects an unknown anchor value instead of planning on it", () => {
    expect(() =>
      extractFrontmatterAndBody(`---
anchor: module
---
body
`),
    ).toThrow(/expected one of: symbol, file, global/);
  });

  it("ignores a trailing YAML comment on the anchor value", () => {
    const r = extractFrontmatterAndBody(`---
anchor: symbol # symbol | file | global
---
body
`);
    expect(r.anchor).toBe("symbol");
  });

  it("keeps a `#` inside a quoted scalar", () => {
    const r = extractFrontmatterAndBody(`---
anchor: "file"
category: "a # b"
---
body
`);
    expect(r.anchor).toBe("file");
    expect(r.category).toBe("a # b");
    expect(() =>
      extractFrontmatterAndBody(`---\nanchor: "a # b"\n---\nbody\n`),
    ).toThrow('anchor "a # b" is not valid');
  });

  it("names the recipe and file when an anchor is invalid", () => {
    const dir = makeRecipeDir("bad-anchor");
    writeFileSync(join(dir, "team-scan.sql"), "SELECT 1\n");
    writeFileSync(
      join(dir, "team-scan.md"),
      "---\nanchor: module\n---\nbody\n",
    );
    expect(() => readRecipesFromDir(dir, "project")).toThrow(
      new RegExp(
        `Recipe "team-scan" at .*team-scan\\.md: anchor "module" is not valid`,
      ),
    );
  });
});

describe("measure", () => {
  it("reads what a recipe measures, and the value that lifts a limit", () => {
    const r = extractFrontmatterAndBody(
      `---\nmeasure:\n  column: size # the value\n  things: "big things"\n  path: file_path\n  name: name\nparams:\n  - name: row_limit\n    type: number\n    default: 5\n    no_limit: -1\n  - name: by_symbol\n    type: boolean\n    changes_value: true\n    things: functions\n---\nbody\n`,
    );
    expect(r.measure).toEqual({
      column: "size",
      things: "big things",
      path: "file_path",
      name: "name",
    });
    expect(r.params).toEqual([
      { name: "row_limit", type: "number", default: 5, no_limit: -1 },
      {
        name: "by_symbol",
        type: "boolean",
        changes_value: true,
        things: "functions",
      },
    ]);
  });

  it("rejects a param that says neither or both of what it does to the list and the value", () => {
    const load = (measure: string, keys: string) =>
      extractFrontmatterAndBody(
        `---\n${measure}params:\n  - name: top\n    type: number\n${keys}---\nbody\n`,
        { id: "mine", path: "mine.md" },
      );
    const measure =
      "measure:\n  column: size\n  things: things\n  path: file_path\n";
    for (const keys of [
      "",
      "    changes_value: false\n",
      "    no_limit: -1\n    changes_value: true\n",
    ]) {
      expect(() => load(measure, keys)).toThrow(
        'Recipe "mine" at mine.md: param "top" needs either no_limit',
      );
    }
    expect(load("", "").params).toHaveLength(1);
  });

  it("tells the rows apart by the measured thing, unless the recipe says how", () => {
    const load = (keys: string) =>
      extractFrontmatterAndBody(
        `---\nmeasure:\n  column: size\n  things: things\n  path: file_path\n${keys}---\nbody\n`,
      ).identity;
    expect(load("")).toEqual(["file_path"]);
    expect(load("  name: label\n")).toEqual(["file_path", "label"]);
    expect(load("  name: label\nidentity:\n  - kind\n")).toEqual(["kind"]);
  });

  it("rejects a measure with a missing or an unknown key", () => {
    for (const block of [
      "  column: size\n  things: things",
      "  column: size\n  things: things\n  path: p\n  nmae: name",
      '  column: size\n  things: things\n  path: p\n  name: ""',
      "  column: size\n  things: things\n  path: p\n  name:",
    ]) {
      expect(() =>
        extractFrontmatterAndBody(`---\nmeasure:\n${block}\n---\nbody\n`),
      ).toThrow("measure needs the keys column, things and path");
    }
  });
});

describe("group", () => {
  const load = (block: string) =>
    extractFrontmatterAndBody(`---\ngroup:\n${block}\n---\nbody\n`, {
      id: "mine",
      path: "mine.md",
    }).group;

  it("reads which rows are one finding, and its name", () => {
    expect(
      load("  column: cycle_id # the same in a cycle\n  noun: cycle"),
    ).toEqual({
      column: "cycle_id",
      noun: "cycle",
    });
  });

  it("rejects a missing or an unknown key", () => {
    for (const block of [
      "  column: cycle_id",
      "  noun: cycle",
      "  column: cycle_id\n  noun: cycle\n  things: cycles",
    ]) {
      expect(() => load(block)).toThrow(
        'Recipe "mine" at mine.md: group needs the keys column and noun.',
      );
    }
  });

  it.each([
    ["group", "group needs the keys column and noun"],
    ["measure", "measure needs the keys column, things and path"],
  ])("rejects %s with a value on the same line", (key, message) => {
    for (const block of ["letter", "letter\n  column: letter"]) {
      expect(() =>
        extractFrontmatterAndBody(`---\n${key}: ${block}\n---\nbody\n`),
      ).toThrow(message);
    }
  });

  it("allows a comment after the key", () => {
    expect(
      extractFrontmatterAndBody(
        "---\ngroup: # one per letter\n  column: letter\n  noun: letter\n---\nbody\n",
      ).group,
    ).toEqual({ column: "letter", noun: "letter" });
  });
});

describe("extractFrontmatterAndBody — planner hints", () => {
  const params = [
    "params:",
    "  - name: changed_files",
    "    type: string",
    "    required: true",
    "  - name: max_depth",
    "    type: number",
    "    default: 50",
    "  - name: in_file",
    "    type: string",
  ].join("\n");

  it("returns undefined hints so an unannotated recipe plans one hop", () => {
    const r = extractFrontmatterAndBody(`---\nanchor: file\n---\nbody\n`);
    expect(r.plan).toBeUndefined();
  });

  it("parses plan_scope and plan_depth_param", () => {
    const r = extractFrontmatterAndBody(
      `---\nanchor: file\nplan_scope: importers\nplan_depth_param: max_depth\n${params}\n---\nbody\n`,
    );
    expect(r.plan).toEqual({
      scope: "importers",
      depthParam: "max_depth",
      prefixParams: [],
    });
  });

  it("parses plan_prefix as a param reference", () => {
    const r = extractFrontmatterAndBody(
      `---\nanchor: file\nplan_prefix: in_file\n${params}\n---\nbody\n`,
    );
    expect(r.plan).toEqual({ scope: "neighbours", prefixParams: ["in_file"] });
  });

  it("rejects an unknown plan_scope", () => {
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: file\nplan_scope: sideways\n${params}\n---\nbody\n`,
      ),
    ).toThrow(/plan_scope "sideways" is not valid/);
  });

  it("rejects a depth or prefix naming an undeclared param", () => {
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: file\nplan_depth_param: hops\n${params}\n---\nbody\n`,
      ),
    ).toThrow(/plan_depth_param "hops" is not a declared param/);
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: file\nplan_prefix: in_path\n${params}\n---\nbody\n`,
      ),
    ).toThrow(/plan_prefix "in_path" is not a declared param/);
  });

  it("rejects a scope the declared anchor cannot walk from", () => {
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: symbol\nplan_scope: importers\nparams:\n  - name: name\n    type: string\n---\nbody\n`,
      ),
    ).toThrow(/needs a file anchor/);
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: file\nplan_scope: calls\nparams:\n  - name: file_path\n    type: string\n---\nbody\n`,
      ),
    ).toThrow(/needs a symbol anchor/);
  });

  it("checks the scope against the anchor derived from params when none is declared", () => {
    const planFor = (param: string, scope: string) =>
      extractFrontmatterAndBody(
        `---\nplan_scope: ${scope}\nparams:\n  - name: ${param}\n    type: string\n---\nbody\n`,
      ).plan;
    expect(planFor("file_path", "importers")?.scope).toBe("importers");
    expect(planFor("name", "calls")?.scope).toBe("calls");
    expect(() => planFor("file_path", "calls")).toThrow(
      /needs a symbol anchor, but this recipe is anchored on "file"/,
    );
    expect(() => planFor("name", "importers")).toThrow(
      /needs a file anchor, but this recipe is anchored on "symbol"/,
    );
  });

  it("rejects plan_prefix when the effective anchor is not file", () => {
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: symbol\nplan_prefix: in_file\nparams:\n  - name: name\n    type: string\n  - name: in_file\n    type: string\n---\nbody\n`,
      ),
    ).toThrow(/plan_prefix "in_file" is only planned for a file anchor/);
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: global\nplan_prefix: in_file\nparams:\n  - name: in_file\n    type: string\n---\nbody\n`,
      ),
    ).toThrow(/anchored on "global"/);
  });

  it("rejects plan_depth_param without a multi-hop scope", () => {
    expect(() =>
      extractFrontmatterAndBody(
        `---\nanchor: file\nplan_depth_param: max_depth\n${params}\n---\nbody\n`,
      ),
    ).toThrow(/plan_depth_param "max_depth" needs a multi-hop plan_scope/);
  });

  it("names the recipe and file when a hint cannot be planned", () => {
    const dir = makeRecipeDir("bad-hint");
    writeFileSync(join(dir, "team-walk.sql"), "SELECT 1\n");
    writeFileSync(
      join(dir, "team-walk.md"),
      "---\nanchor: symbol\nplan_prefix: in_file\nparams:\n  - name: name\n    type: string\n  - name: in_file\n    type: string\n---\nbody\n",
    );
    expect(() => readRecipesFromDir(dir, "project")).toThrow(
      new RegExp(
        `Recipe "team-walk" at .*team-walk\\.md: plan_prefix "in_file"`,
      ),
    );
  });
});

describe("extractFrontmatterAndBody — prose keeps its `#`", () => {
  it("does not truncate a param description at `#`", () => {
    const r = extractFrontmatterAndBody(
      [
        "---",
        "category: Team # not a comment",
        "params:",
        "  - name: file_path",
        "    type: string",
        "    description: Fix #123 in the file path",
        "actions:",
        "  - type: flag",
        "    description: Fix #123 first",
        "---",
        "body",
      ].join("\n"),
    );
    expect(r.params?.[0]?.description).toBe("Fix #123 in the file path");
    expect(r.actions?.[0]?.description).toBe("Fix #123 first");
    expect(r.category).toBe("Team # not a comment");
  });
});

describe("deriveRecipeAnchor — params fallback", () => {
  it("derives symbol from a name/symbol/callee-style param", () => {
    for (const name of [
      "name",
      "symbol",
      "symbol_name",
      "callee",
      "component_name",
      "imported_name",
    ]) {
      expect(
        deriveRecipeAnchor([{ name, type: "string", required: true }]),
      ).toBe("symbol");
    }
  });

  it("derives file from a file/path-style param", () => {
    for (const name of [
      "file",
      "file_path",
      "path",
      "in_file",
      "changed_files",
    ]) {
      expect(
        deriveRecipeAnchor([{ name, type: "string", required: true }]),
      ).toBe("file");
    }
  });

  it("derives global for unroutable params and for no params", () => {
    expect(deriveRecipeAnchor(undefined)).toBe("global");
    expect(deriveRecipeAnchor([])).toBe("global");
    expect(deriveRecipeAnchor([{ name: "target", type: "string" }])).toBe(
      "global",
    );
    expect(deriveRecipeAnchor([{ name: "min_count", type: "number" }])).toBe(
      "global",
    );
  });

  it("prefers a symbol param over a file disambiguator", () => {
    expect(
      deriveRecipeAnchor([
        { name: "name", type: "string" },
        { name: "file_path", type: "string" },
      ]),
    ).toBe("symbol");
  });

  it("explicit frontmatter wins over the derived anchor", () => {
    expect(
      resolveRecipeAnchor({
        anchor: "global",
        params: [{ name: "name", type: "string" }],
      }),
    ).toBe("global");
    expect(
      resolveRecipeAnchor({
        params: [{ name: "name", type: "string" }],
      }),
    ).toBe("symbol");
  });
});

describe("bundled recipes — every recipe declares an anchor", () => {
  const bundledDir = join(import.meta.dir, "..", "..", "templates", "recipes");
  const bundled = readRecipesFromDir(bundledDir, "bundled");

  it("loads the bundled catalog", () => {
    expect(bundled.length).toBeGreaterThan(40);
  });

  it("declares an anchor in every bundled `<id>.md` frontmatter", () => {
    const undeclared = bundled
      .filter((recipe) => recipe.anchor === undefined)
      .map((recipe) => recipe.id);
    expect(undeclared).toEqual([]);
  });

  it("only declares valid anchor values", () => {
    for (const recipe of bundled) {
      expect(RECIPE_ANCHORS).toContain(recipe.anchor!);
    }
  });

  it("anchors symbol lookups on the symbol and whole-repo recipes on global", () => {
    const anchor = (id: string) =>
      bundled.find((recipe) => recipe.id === id)?.anchor;
    expect(anchor("find-references")).toBe("symbol");
    expect(anchor("find-call-sites")).toBe("symbol");
    expect(anchor("unused-imports")).toBe("file");
    expect(anchor("importers-of-file")).toBe("file");
    expect(anchor("copies-of-file")).toBe("global");
    expect(anchor("duplicates")).toBe("global");
    expect(anchor("circular-imports")).toBe("global");
    expect(anchor("migrate-jsx-prop")).toBe("global");
  });

  it("keeps every declared anchor reachable from that recipe's params", () => {
    const problems: string[] = [];
    for (const recipe of bundled) {
      const params = (recipe.params ?? []).map((param) => param.name);
      const symbolParams = params.filter((name) =>
        SYMBOL_ANCHOR_PARAMS.has(name),
      );
      const fileParams = params.filter((name) => FILE_ANCHOR_PARAMS.has(name));
      if (recipe.anchor === "symbol" && symbolParams.length === 0) {
        problems.push(`${recipe.id}: symbol anchor, no symbol param`);
      }
      if (recipe.anchor === "file" && fileParams.length === 0) {
        problems.push(`${recipe.id}: file anchor, no file param`);
      }
      const requiredScope = (recipe.params ?? []).some(
        (param) =>
          param.required === true &&
          (SYMBOL_ANCHOR_PARAMS.has(param.name) ||
            DEFAULT_FILE_ANCHOR_PARAMS.has(param.name)),
      );
      if (recipe.anchor === "global" && requiredScope) {
        problems.push(`${recipe.id}: global anchor, required scope param`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("declares the planner walk on every recipe whose SQL recurses", () => {
    const recursive = bundled.filter((recipe) =>
      /\bWITH\s+RECURSIVE\b/i.test(recipe.sql),
    );
    expect(recursive.length).toBeGreaterThan(0);
    const problems = recursive
      .filter((recipe) => recipe.anchor !== "global")
      .filter((recipe) => (recipe.plan?.scope ?? "neighbours") === "neighbours")
      .map((recipe) => recipe.id);
    expect(problems).toEqual([]);
  });

  it("declares the walk each transitive recipe actually performs", () => {
    const plan = (id: string) =>
      bundled.find((recipe) => recipe.id === id)?.plan;
    expect(plan("type-ancestors")?.scope).toBe("ancestors");
    expect(plan("type-descendants")?.scope).toBe("descendants");
    expect(plan("unused-imports")).toEqual({
      scope: "neighbours",
      prefixParams: ["in_file"],
    });
  });
});
