import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AFFECTED_TESTS_SQL } from "../application/affected-tests-query";

const entry = join(import.meta.dir, "../index.ts");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-query-plan-"));
  write("package.json", "{}\n");
  write(
    "src/lib/permissions.ts",
    [
      'import { helper } from "./helpers";',
      "",
      "export function usePermissions(): string {",
      "  return helper();",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "src/lib/helpers.ts",
    ["export function helper(): string {", '  return "ok";', "}", ""].join(
      "\n",
    ),
  );
  write(
    "src/lib/other.ts",
    [
      'import { usePermissions } from "./permissions";',
      "export const other = usePermissions;",
      "",
    ].join("\n"),
  );
  write(
    "src/app/panel.ts",
    [
      'import { usePermissions } from "../lib/permissions";',
      "export const panel = usePermissions;",
      "",
    ].join("\n"),
  );
  write(
    "src/lib/decoy.ts",
    ["export function usePermissionsExtra(): void {}", ""].join("\n"),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function runCli(...args: string[]) {
  const proc = Bun.spawnSync([
    process.execPath,
    entry,
    "--root",
    root,
    "--state-dir",
    "state",
    ...args,
  ]);
  return {
    out: proc.stdout.toString(),
    err: proc.stderr.toString(),
    exitCode: proc.exitCode,
  };
}

function index(): void {
  const result = runCli("--full");
  expect(result.exitCode).toBe(0);
}

function printPlanJson(...args: string[]) {
  const result = runCli("query", ...args, "--print-plan", "--json");
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.out) as {
    anchor: string;
    mode: string;
    files: string[];
  };
}

function printPlanText(...args: string[]) {
  const result = runCli("query", ...args, "--print-plan");
  expect(result.exitCode).toBe(0);
  return result.out;
}

function writeProjectRecipe(
  id: string,
  frontmatter: string,
  sql = "SELECT 1",
): void {
  write(`state/recipes/${id}.sql`, `${sql}\n`);
  write(`state/recipes/${id}.md`, `---\n${frontmatter}\n---\n\nTeam recipe.\n`);
}

/** The `affected` query as a project recipe, for the importer walk. */
function writeImportersRecipe(): void {
  writeProjectRecipe(
    "walk-importers",
    [
      "anchor: file",
      "plan_scope: importers",
      "plan_depth_param: max_depth",
      "params:",
      "  - name: changed_files",
      "    type: string",
      "    required: true",
      "  - name: test_glob",
      "    type: string",
      "  - name: max_depth",
      "    type: number",
      "    default: 50",
      "  - name: test_glob_only",
      "    type: boolean",
      "    default: false",
    ].join("\n"),
    AFFECTED_TESTS_SQL,
  );
}

/** Exact-path file anchor, for the cases `in_file` prefix semantics cannot show. */
function writeExactFileRecipe(id = "team-exact-file"): void {
  writeProjectRecipe(
    id,
    [
      "anchor: file",
      "params:",
      "  - name: file_path",
      "    type: string",
      "    required: true",
    ].join("\n"),
  );
}

const SYMBOL_ARGS = [
  "--recipe",
  "find-references",
  "--params",
  "name=usePermissions",
];

const FILE_ARGS = [
  "--recipe",
  "stale-imports",
  "--params",
  "in_file=src/lib/permissions.ts",
];

/** A project recipe that walks `calls` in both directions. */
function writeCallWalkRecipe(defaultDepth: number): void {
  writeProjectRecipe(
    "team-call-walk",
    [
      "anchor: symbol",
      "plan_scope: calls",
      "plan_depth_param: depth",
      "params:",
      "  - name: name",
      "    type: string",
      "    required: true",
      "  - name: depth",
      "    type: number",
      "    required: false",
      `    default: ${defaultDepth}`,
    ].join("\n"),
    [
      "WITH RECURSIVE walk(sym, depth) AS (",
      "  SELECT ?1, 0",
      "  UNION ALL",
      "  SELECT c.callee_name, w.depth + 1 FROM calls c JOIN walk w ON c.caller_name = w.sym WHERE w.depth < ?2",
      "  UNION ALL",
      "  SELECT c.caller_name, w.depth + 1 FROM calls c JOIN walk w ON c.callee_name = w.sym WHERE w.depth < ?2",
      ")",
      "SELECT DISTINCT c.file_path FROM calls c JOIN walk w ON c.caller_name = w.sym OR c.callee_name = w.sym",
    ].join("\n"),
  );
}

describe("query --print-plan — symbol anchor", () => {
  it("text-scans the include set when no index exists", () => {
    expect(existsSync(join(root, "state", "index.db"))).toBe(false);
    const plan = printPlanJson(...SYMBOL_ARGS);
    expect(plan.anchor).toBe("symbol");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
    // Whole-word match only — the decoy shares a prefix, not the identifier.
    expect(plan.files).not.toContain("src/lib/decoy.ts");
    // Planning is a read: it never makes the index.
    expect(existsSync(join(root, "state", "index.db"))).toBe(false);
  });

  it("says it used the text-scan fallback in text output", () => {
    const result = runCli("query", ...SYMBOL_ARGS, "--print-plan");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("anchor: symbol");
    expect(result.out).toContain("mode: scoped (3 files)");
    expect(result.out).toContain("no index at the configured database path");
  });

  it("reads declaring files and one-hop neighbours from an existing index", () => {
    index();
    const result = runCli("query", ...SYMBOL_ARGS, "--print-plan");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("mode: scoped (4 files)");
    expect(result.out).not.toContain(
      "no index at the configured database path",
    );
    const plan = printPlanJson(...SYMBOL_ARGS);
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/helpers.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
  });

  it("errors on a missing required param before touching the filesystem", () => {
    const result = runCli(
      "query",
      "--recipe",
      "find-references",
      "--print-plan",
    );
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain('missing required param "name"');
  });

  it("plans the files a by-name recipe reads behind a barrel chain", () => {
    // `find-references` answers from the `references` table, which holds the
    // exact file list — the two-hop consumer has no import edge to the
    // declaration, so a symbols-only plan used to drop it.
    write("src/lib/reexport.ts", 'export * from "./permissions";\n');
    write(
      "src/lib/consumer.ts",
      [
        'import { usePermissions } from "./reexport";',
        "export const consumer = usePermissions;",
        "",
      ].join("\n"),
    );
    index();
    const plan = printPlanJson(
      "--recipe",
      "find-references",
      "--params",
      "name=usePermissions",
    );
    expect(plan.files).toContain("src/lib/consumer.ts");
    // The recipe names the identifier everywhere it appears, not just its
    // declaring file plus one hop.
    expect(plan.files).toContain("src/lib/permissions.ts");
  });

  it("plans dotted callees from the calls table, including member calls", () => {
    write(
      "src/lib/widget.ts",
      ["export function firstRun(): void {}", ""].join("\n"),
    );
    write(
      "src/lib/caller.ts",
      [
        "export function go(thing: { firstRun: () => void }): void {",
        "  thing.firstRun();",
        "}",
        "",
      ].join("\n"),
    );
    index();
    const plan = printPlanJson(
      "--recipe",
      "find-call-sites",
      "--params",
      "callee=this.firstRun",
    );
    // `callee=this.firstRun` scopes on the identifier, and `calls` holds the
    // dotted callee `thing.firstRun`. `caller.ts` imports nothing, so no
    // import hop reaches it.
    expect(plan.files).toContain("src/lib/widget.ts");
    expect(plan.files).toContain("src/lib/caller.ts");
  });

  it("escapes LIKE wildcards in a dotted callee", () => {
    // The dotted-callee lookup is `LIKE '%.' || <value>`: an unescaped `_`
    // would make `foo_bar` also match `thing.fooXbar` and drag in its file.
    write(
      "src/lib/wildcaller.ts",
      [
        "export function run(thing: { fooXbar: () => void }): void {",
        "  thing.fooXbar();",
        "}",
        "",
      ].join("\n"),
    );
    index();
    const wildcard = printPlanJson(
      "--recipe",
      "find-call-sites",
      "--params",
      "callee=foo_bar",
    );
    expect(wildcard.files).not.toContain("src/lib/wildcaller.ts");
    const exact = printPlanJson(
      "--recipe",
      "find-call-sites",
      "--params",
      "callee=fooXbar",
    );
    expect(exact.files).toContain("src/lib/wildcaller.ts");
  });

  it("plans an exported alias from the exports table", () => {
    write(
      "src/lib/alias.ts",
      ["const localName = 1;", "export { localName as publicName };", ""].join(
        "\n",
      ),
    );
    index();
    const plan = printPlanJson(
      "--recipe",
      "find-export-sites",
      "--params",
      "name=publicName",
    );
    // No symbol is called `publicName`; only the `exports` row knows it.
    expect(plan.files).toContain("src/lib/alias.ts");
  });

  it("ignores an empty dotted segment instead of matching everything", () => {
    const plan = printPlanJson(
      "--recipe",
      "find-references",
      "--params",
      "name=usePermissions.",
    );
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
  });

  it("reports a whole-repo plan when no anchor value is supplied", () => {
    // `stale-imports` reads `import_specifiers` repo-wide unless `in_file`
    // narrows it, so an empty scoped set would pretend the run needs nothing.
    const plan = printPlanJson("--recipe", "stale-imports");
    expect(plan).toEqual({ anchor: "file", mode: "full", files: [] });
    const text = runCli("query", "--recipe", "stale-imports", "--print-plan");
    expect(text.out).toContain("no anchor value was supplied");
  });

  it("plans a repo-wide recipe on full even with partial params", () => {
    const plan = printPlanJson(
      "--recipe",
      "migrate-jsx-prop",
      "--params",
      "old_name=data-id,new_name=data-testid",
    );
    expect(plan).toEqual({ anchor: "global", mode: "full", files: [] });
  });

  it("reports and drops an anchor path outside the project root", () => {
    const plan = printPlanJson(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=../outside-the-root.ts",
    );
    expect(plan).toEqual({ anchor: "file", mode: "full", files: [] });
    const text = runCli(
      "query",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=../outside-the-root.ts",
      "--print-plan",
    );
    expect(text.out).toContain("outside the project root");
    expect(text.out).not.toContain("  ../outside-the-root.ts");
  });

  it("reports an anchor path that is not a file in the project", () => {
    writeExactFileRecipe();
    const text = printPlanText(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib/missing.ts",
    );
    expect(text).toContain("is not a file in this project");
    // Every supplied value was dropped, so the reason names the drop — not
    // "no anchor value was supplied", which the caller did.
    expect(text).toContain(
      "every anchor value supplied for this run was dropped",
    );
    expect(text).not.toContain("no anchor value was supplied");
  });

  it("reports a prefix that matches no included file", () => {
    // `in_file` is a path PREFIX (`LIKE in_file || '%'`), so a value that names
    // no file is a dead filter, not a missing anchor path.
    const text = printPlanText(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/lib/missing.ts",
    );
    expect(text).toContain("matches no included file");
    expect(text).not.toContain("is not a file in this project");
    expect(text).toContain("mode: scoped (0 files)");
  });

  it("plans the call closure a recipe walks at its depth", () => {
    // alpha → beta → gamma, each in its own file: `depth` (default 1) decides
    // whether gamma's file is in the plan.
    write(
      "src/calls/alpha.ts",
      [
        'import { beta } from "./beta";',
        "export function alpha(): void {",
        "  beta();",
        "}",
        "",
      ].join("\n"),
    );
    write(
      "src/calls/beta.ts",
      [
        'import { gamma } from "./gamma";',
        "export function beta(): void {",
        "  gamma();",
        "}",
        "",
      ].join("\n"),
    );
    write(
      "src/calls/gamma.ts",
      ["export function gamma(): void {}", ""].join("\n"),
    );
    writeCallWalkRecipe(1);
    index();
    const shallow = printPlanJson(
      "--recipe",
      "team-call-walk",
      "--params",
      "name=alpha",
    );
    expect(shallow.files).toContain("src/calls/beta.ts");
    expect(shallow.files).not.toContain("src/calls/gamma.ts");
    const deep = printPlanJson(
      "--recipe",
      "team-call-walk",
      "--params",
      "name=alpha,depth=2",
    );
    expect(deep.files).toContain("src/calls/gamma.ts");
  });

  it("plans the type hierarchy type-ancestors walks", () => {
    write("src/types/base.ts", "export class Base {}\n");
    write(
      "src/types/mid.ts",
      [
        'import { Base } from "./base";',
        "export class Mid extends Base {}",
        "",
      ].join("\n"),
    );
    write(
      "src/types/leaf.ts",
      [
        'import { Mid } from "./mid";',
        "export class Leaf extends Mid {}",
        "",
      ].join("\n"),
    );
    index();
    const ancestors = printPlanJson(
      "--recipe",
      "type-ancestors",
      "--params",
      "symbol_name=Leaf",
    );
    // Two hops up: `Mid` then `Base`, neither of which is a neighbour of the
    // declaring file alone.
    expect(ancestors.files).toContain("src/types/base.ts");
    const descendants = printPlanJson(
      "--recipe",
      "type-descendants",
      "--params",
      "symbol_name=Base",
    );
    expect(descendants.files).toContain("src/types/leaf.ts");
  });

  it("reports full when a transitive symbol recipe has no index", () => {
    writeCallWalkRecipe(1);
    const text = printPlanText(
      "--recipe",
      "team-call-walk",
      "--params",
      "name=usePermissions",
    );
    expect(text).toContain("walks a graph past the anchor's one hop");
    const plan = printPlanJson(
      "--recipe",
      "team-call-walk",
      "--params",
      "name=usePermissions",
    );
    expect(plan).toEqual({ anchor: "symbol", mode: "full", files: [] });
  });
});

describe("query --print-plan — file anchor", () => {
  it("resolves the file, its imports, and its importers without an index", () => {
    const plan = printPlanJson(...FILE_ARGS);
    expect(plan.anchor).toBe("file");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/helpers.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
    const text = runCli("query", ...FILE_ARGS, "--print-plan");
    expect(text.out).toContain("anchor: file");
    expect(text.out).toContain(
      "imports and importers were resolved from the files on disk",
    );
  });

  it("uses persisted dependencies when an index exists", () => {
    index();
    const plan = printPlanJson(...FILE_ARGS);
    expect(plan.anchor).toBe("file");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/helpers.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
  });

  it("lists a path with no neighbours as itself only", () => {
    write("src/lib/lonely.ts", "export const lonely = 1;\n");
    const plan = printPlanJson(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/lib/lonely.ts",
    );
    expect(plan.files).toEqual(["src/lib/lonely.ts"]);
  });

  it("plans importers that name the file through a tsconfig path alias", () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          // The alias key shares no stem with the file it points at, so a
          // basename prefilter cannot see this importer.
          paths: { "@auth/session": ["src/lib/permissions.ts"] },
        },
      }),
    );
    write(
      "src/lib/aliased.ts",
      [
        'import { usePermissions } from "@auth/session";',
        "export const aliased = usePermissions;",
        "",
      ].join("\n"),
    );
    const plan = printPlanJson(...FILE_ARGS);
    expect(plan.files).toContain("src/lib/aliased.ts");
  });

  it("expands a prefix param to every included file under it", () => {
    // `stale-imports` filters `file_path LIKE in_file || '%'`, so `in_file` is a
    // PREFIX: a one-path plan drops every file the run would read.
    const plan = printPlanJson(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/lib/",
    );
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/decoy.ts",
      "src/lib/helpers.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
  });

  it("expands a prefix from the index instead of the working tree", () => {
    index();
    const plan = printPlanJson(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/app",
    );
    expect(plan.files).toEqual(["src/app/panel.ts", "src/lib/permissions.ts"]);
    expect(
      printPlanText("--recipe", "stale-imports", "--params", "in_file=src/app"),
    ).not.toContain("no index at the configured database path");
  });

  it("keys the resolution memo on the importer's own extension", () => {
    // `../lib/x.js` names `x.ts` to a TypeScript importer and `x.js` to a
    // JavaScript one (`extensionAlias` is per importer kind), so a memo keyed
    // by directory alone resolves the second importer through the first's
    // extension map and silently drops it from the plan.
    write("src/lib/x.ts", "export const x = 1;\n");
    write("src/lib/x.js", "export const x = 2;\n");
    write(
      "src/app/a-user.js",
      ['import { x } from "../lib/x.js";', "export const a = x;", ""].join(
        "\n",
      ),
    );
    write(
      "src/app/b-user.ts",
      ['import { x } from "../lib/x.js";', "export const b = x;", ""].join(
        "\n",
      ),
    );
    writeExactFileRecipe();
    const plan = printPlanJson(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib/x.ts",
    );
    expect(plan.files).toContain("src/app/b-user.ts");
    expect(plan.files).not.toContain("src/app/a-user.js");
  });

  it("matches a prefix with the recipe's LIKE semantics", () => {
    // `file_path LIKE <value> || '%'` folds ASCII case and treats `_` / `%` in
    // the value as wildcards, so a byte-exact `startsWith` under-plans both.
    write("src/lib/service.ts", "export const service = 1;\n");
    write("src/library.ts", "export const library = 2;\n");
    expect(
      printPlanJson("--recipe", "stale-imports", "--params", "in_file=SRC/lib/")
        .files,
    ).toContain("src/lib/service.ts");
    expect(
      printPlanJson("--recipe", "stale-imports", "--params", "in_file=src/lib_")
        .files,
    ).toEqual(expect.arrayContaining(["src/lib/service.ts", "src/library.ts"]));
  });

  it("plans a deleted changed file from the index's persisted edges", () => {
    writeImportersRecipe();
    // The walk answers from the persisted `dependencies` rows, so a
    // source deleted since the last index is still a valid seed — dropping it
    // would plan nothing for a run that still returns the test.
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    write(
      "src/mid/middle.ts",
      [
        'import { base } from "../lib/base";',
        "export const middle = base;",
        "",
      ].join("\n"),
    );
    write(
      "tests/deep.test.ts",
      [
        'import { middle } from "../src/mid/middle";',
        "expect(middle).toBeDefined();",
        "",
      ].join("\n"),
    );
    // With auto-index off the run reads that same index, so the plan trusts
    // it. With auto-index on, the deletion makes the index stale and the plan
    // falls back to a superset (covered by the stale-index tests).
    write("state/config.json", JSON.stringify({ autoIndex: false }));
    index();
    rmSync(join(root, "src/lib/base.ts"));
    const plan = printPlanJson(
      "--recipe",
      "walk-importers",
      "--params",
      "changed_files=src/lib/base.ts",
    );
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("tests/deep.test.ts");
  });

  it("rejects a directory for an exact-path anchor", () => {
    writeExactFileRecipe();
    const plan = printPlanJson(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib",
    );
    // `src/lib` exists, but a directory is not a file the run reads.
    expect(plan).toEqual({ anchor: "file", mode: "full", files: [] });
    const text = printPlanText(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib",
    );
    expect(text).toContain("is a directory, not a file");
    expect(text).not.toContain("  src/lib\n");
  });

  it("does not call `in_file=.` outside the project root", () => {
    // `LIKE '.' || '%'` matches no project path (they never start with a dot),
    // but `.` is inside the root: the note must not claim a containment error.
    const text = printPlanText(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=.",
    );
    expect(text).not.toContain("outside the project root");
    expect(text).toContain("matches no included file");
    expect(text).toContain("mode: scoped (0 files)");
  });

  it("rejects a file anchor that is a symlink out of the project", () => {
    const outside = mkdtempSync(join(tmpdir(), "codemap-plan-outside-"));
    try {
      writeFileSync(join(outside, "secret.ts"), "export const secret = 1;\n");
      symlinkSync(join(outside, "secret.ts"), join(root, "src/lib/link.ts"));
      writeExactFileRecipe();
      const text = printPlanText(
        "--recipe",
        "team-exact-file",
        "--params",
        "file_path=src/lib/link.ts",
      );
      expect(text).toContain("symlink to a target outside the project root");
      expect(text).toContain("mode: full");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects a file anchor that is a symlink inside the project", () => {
    symlinkSync(
      join(root, "src/lib/permissions.ts"),
      join(root, "src/lib/inlink.ts"),
    );
    writeExactFileRecipe();
    const plan = printPlanJson(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib/inlink.ts",
    );
    expect(plan).toEqual({ anchor: "file", mode: "full", files: [] });
    const text = printPlanText(
      "--recipe",
      "team-exact-file",
      "--params",
      "file_path=src/lib/inlink.ts",
    );
    expect(text).toContain("symbolic link");
    expect(text).toContain("links are skipped");
    expect(text).toContain("mode: full");
  });

  it("plans the transitive importer closure", () => {
    writeImportersRecipe();
    // changed file ← middle ← test: the test file is two `dependencies` hops
    // away, and the recipe's reverse BFS (max_depth default 50) returns it.
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    write(
      "src/mid/middle.ts",
      [
        'import { base } from "../lib/base";',
        "export const middle = base;",
        "",
      ].join("\n"),
    );
    write(
      "tests/deep.test.ts",
      [
        'import { middle } from "../src/mid/middle";',
        "expect(middle).toBeDefined();",
        "",
      ].join("\n"),
    );
    index();
    const plan = printPlanJson(
      "--recipe",
      "walk-importers",
      "--params",
      "changed_files=src/lib/base.ts",
    );
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/mid/middle.ts");
    expect(plan.files).toContain("tests/deep.test.ts");
  });

  it("honours max_depth instead of the declared default", () => {
    writeImportersRecipe();
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    write(
      "src/mid/middle.ts",
      [
        'import { base } from "../lib/base";',
        "export const middle = base;",
        "",
      ].join("\n"),
    );
    write(
      "tests/deep.test.ts",
      [
        'import { middle } from "../src/mid/middle";',
        "expect(middle).toBeDefined();",
        "",
      ].join("\n"),
    );
    index();
    const plan = printPlanJson(
      "--recipe",
      "walk-importers",
      "--params",
      "changed_files=src/lib/base.ts,max_depth=1",
    );
    expect(plan.files).toContain("src/mid/middle.ts");
    expect(plan.files).not.toContain("tests/deep.test.ts");
    // The same run at two hops: the depth param reaches the planner.
    const deeper = printPlanJson(
      "--recipe",
      "walk-importers",
      "--params",
      "changed_files=src/lib/base.ts,max_depth=2",
    );
    expect(deeper.files).toContain("tests/deep.test.ts");
  });

  it("walks the importer closure on disk when no index exists", () => {
    writeImportersRecipe();
    // The reverse walk repeats the importer prefilter and resolver per hop, so
    // a scoped index can cover it before any persisted edge exists.
    expect(existsSync(join(root, "state", "index.db"))).toBe(false);
    const params = "changed_files=src/lib/permissions.ts";
    const plan = printPlanJson(
      "--recipe",
      "walk-importers",
      "--params",
      params,
    );
    expect(plan.anchor).toBe("file");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/other.ts",
      "src/lib/permissions.ts",
    ]);
    const text = printPlanText(
      "--recipe",
      "walk-importers",
      "--params",
      params,
    );
    expect(text).toContain("mode: scoped (3 files)");
    expect(text).toContain("no index at the configured database path");
    // Planning is still a read: it never makes the index.
    expect(existsSync(join(root, "state", "index.db"))).toBe(false);
  });
});

describe("query --print-plan — index state", () => {
  it("reports an index that lacks the planner tables", () => {
    // Present but unusable: neither "no index" nor "used" — the note has to
    // say which, and the text scan still answers the same file set.
    mkdirSync(join(root, "state"), { recursive: true });
    const db = new Database(join(root, "state", "index.db"));
    db.run("CREATE TABLE files (path TEXT PRIMARY KEY)");
    db.close();
    const text = printPlanText(...SYMBOL_ARGS);
    expect(text).toContain("has no planner tables");
    expect(text).not.toContain("no index at the configured database path");
    expect(text).toContain("mode: scoped (3 files)");
  });

  it("probes the tables the selected plan reads, not just two of them", () => {
    // Additive tables do not bump the schema version, so a current index can
    // still lack `files`: the prefix plan reports the incomplete index and
    // falls back to the disk scan instead of dying with `no such table: files`.
    mkdirSync(join(root, "state"), { recursive: true });
    const db = new Database(join(root, "state", "index.db"));
    db.run("CREATE TABLE symbols (file_path TEXT, name TEXT)");
    db.run("CREATE TABLE dependencies (from_path TEXT, to_path TEXT)");
    db.close();
    const text = printPlanText(
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/lib/",
    );
    expect(text).toContain("has no planner tables");
    // Four prefix matches plus `src/app/panel.ts`, their one-hop importer.
    expect(text).toContain("mode: scoped (5 files)");
  });

  it("reports a walk the index cannot answer, without dropping the rest", () => {
    // `team-call-walk` walks `calls`; an index without it cannot plan the
    // walk at all, so the plan is full rather than a one-hop under-coverage.
    // A one-hop symbol plan reads only `symbols` / `dependencies` and still
    // uses the same index.
    writeCallWalkRecipe(1);
    index();
    const db = new Database(join(root, "state", "index.db"));
    db.run("DROP TABLE calls");
    db.close();
    expect(
      printPlanJson(
        "--recipe",
        "team-call-walk",
        "--params",
        "name=usePermissions",
      ),
    ).toEqual({ anchor: "symbol", mode: "full", files: [] });
    const oneHop = printPlanText(...SYMBOL_ARGS);
    expect(oneHop).toContain("mode: scoped (4 files)");
    expect(oneHop).not.toContain("has no planner tables");
  });

  it("reports an index it cannot open read-only", () => {
    // A directory at the database path is present but unusable — the third
    // state, distinct from no index and from missing planner tables.
    mkdirSync(join(root, "state", "index.db"), { recursive: true });
    const text = printPlanText(...SYMBOL_ARGS);
    expect(text).toContain("could not be opened read-only");
    expect(text).not.toContain("no index at the configured database path");
    expect(text).toContain("mode: scoped (3 files)");
  });
});

describe("query --print-plan — global anchor", () => {
  it("says full for a whole-repo recipe", () => {
    const plan = printPlanJson("--recipe", "duplicates");
    expect(plan).toEqual({ anchor: "global", mode: "full", files: [] });
    const text = runCli("query", "--recipe", "duplicates", "--print-plan");
    expect(text.exitCode).toBe(0);
    expect(text.out).toContain("mode: full");
    expect(text.out).toContain("needs a complete index");
  });

  it("still validates params for whole-repo recipes", () => {
    const result = runCli(
      "query",
      "--recipe",
      "duplicates",
      "--params",
      "nope=1",
      "--print-plan",
    );
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain('unknown param "nope"');
  });
});

describe("query --print-plan — project-local recipes", () => {
  it("honours a declared anchor on a project recipe", () => {
    writeProjectRecipe(
      "team-file-scan",
      [
        "anchor: file",
        "params:",
        "  - name: file_path",
        "    type: string",
        "    required: true",
      ].join("\n"),
    );
    const plan = printPlanJson(
      "--recipe",
      "team-file-scan",
      "--params",
      "file_path=src/lib/permissions.ts",
    );
    expect(plan.anchor).toBe("file");
    expect(plan.files).toContain("src/lib/permissions.ts");
  });

  it("derives an anchor for an undeclared project recipe", () => {
    writeProjectRecipe(
      "team-symbol-scan",
      [
        "params:",
        "  - name: symbol",
        "    type: string",
        "    required: true",
      ].join("\n"),
    );
    const plan = printPlanJson(
      "--recipe",
      "team-symbol-scan",
      "--params",
      "symbol=usePermissions",
    );
    expect(plan.anchor).toBe("symbol");
    expect(plan.files).toContain("src/lib/permissions.ts");
  });

  it("lets a declared anchor override param derivation", () => {
    writeProjectRecipe(
      "team-whole-repo",
      [
        "anchor: global",
        "params:",
        "  - name: name",
        "    type: string",
        "    required: true",
      ].join("\n"),
    );
    const plan = printPlanJson(
      "--recipe",
      "team-whole-repo",
      "--params",
      "name=usePermissions",
    );
    expect(plan).toEqual({ anchor: "global", mode: "full", files: [] });
  });
});

describe("query --print-plan — flag composition", () => {
  it("requires --recipe", () => {
    const result = runCli("query", "--print-plan");
    expect(result.exitCode).toBe(1);
    expect(result.err).toContain("--print-plan requires --recipe");
  });

  it("rejects SQL and unrelated flags", () => {
    const withSql = runCli("query", ...SYMBOL_ARGS, "SELECT 1", "--print-plan");
    expect(withSql.exitCode).toBe(1);
    expect(withSql.err).toContain("does not take a SQL string");
    const incompatible = [
      ["--summary"],
      ["--group-by", "owner"],
      ["--changed-since", "HEAD"],
      ["--ci"],
      ["--with-row-keys"],
      ["--save-baseline"],
      // Parser-accepted run-only flags: a plan writes no index and renders no
      // badge, so they must be refused rather than silently ignored.
      ["--no-auto-index"],
      ["--badge-style", "json"],
    ];
    for (const flags of incompatible) {
      const result = runCli("query", ...SYMBOL_ARGS, ...flags, "--print-plan");
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain("--print-plan composes only");
    }
    // `--format json` routes parse errors through the JSON envelope.
    const formatted = runCli(
      "query",
      ...SYMBOL_ARGS,
      "--format",
      "json",
      "--print-plan",
    );
    expect(formatted.exitCode).toBe(1);
    expect(JSON.parse(formatted.out)).toMatchObject({
      error: expect.stringContaining("--print-plan composes only"),
    });
  });

  it("rejects --print-sql combinations", () => {
    expect(
      runCli("query", "--print-plan", "--print-sql", "fan-out").err,
    ).toContain("--print-plan");
  });

  it("emits a JSON error envelope with --json", () => {
    const result = runCli("query", "--print-plan", "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ error: expect.any(String) });
  });
});

/**
 * Every project-relative path a recipe run returns. Rows carry paths under
 * different column names (`file_path`, `test_path`, `from_path`, …), so the
 * check is value-based: any result string that names an existing project file.
 */
function collectRowFiles(value: unknown, files: Set<string>): void {
  if (typeof value === "string") {
    if (value.startsWith("state/") || files.has(value)) return;
    if (existsSync(join(root, value))) files.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRowFiles(item, files);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectRowFiles(item, files);
  }
}

function recipeRunFiles(...args: string[]): string[] {
  const result = runCli("query", ...args, "--json");
  expect(result.exitCode).toBe(0);
  const files = new Set<string>();
  collectRowFiles(JSON.parse(result.out) as unknown, files);
  return [...files].sort();
}

/** The plan must cover every file the same recipe run reads (full covers all). */
function expectPlanCoversRun(
  plan: { mode: string; files: string[] },
  ...args: string[]
): string[] {
  const runFiles = recipeRunFiles(...args);
  if (plan.mode === "full") return runFiles;
  for (const file of runFiles) expect(plan.files).toContain(file);
  return runFiles;
}

function writeImporterRecipe(id = "team-importers"): void {
  writeProjectRecipe(
    id,
    [
      "anchor: file",
      "params:",
      "  - name: file_path",
      "    type: string",
      "    required: true",
    ].join("\n"),
    "SELECT DISTINCT from_path AS file_path FROM dependencies WHERE to_path = ?",
  );
}

function writeSymbolRecipe(
  id: string,
  sql: string,
  extraFrontmatter: readonly string[] = [],
): void {
  writeProjectRecipe(
    id,
    [
      "anchor: symbol",
      ...extraFrontmatter,
      "params:",
      "  - name: name",
      "    type: string",
      "    required: true",
    ].join("\n"),
    sql,
  );
}

describe("query --print-plan — stale index", () => {
  it("text-scans instead of trusting an index that predates an added symbol", () => {
    index();
    write("src/lib/newcomer.ts", "export function newcomerFn(): void {}\n");
    const args = ["--recipe", "find-references", "--params", "name=newcomerFn"];
    const plan = printPlanJson(...args);
    // The index has no `newcomerFn` row; the disk scan does.
    expect(plan.files).toContain("src/lib/newcomer.ts");
    const text = printPlanText(...args);
    expect(text).toContain("older than the checkout");
    expectPlanCoversRun(plan, ...args);
  });

  it("text-scans instead of trusting an index that predates an added importer", () => {
    index();
    write(
      "src/lib/fresh.ts",
      [
        'import { usePermissions } from "./permissions";',
        "export const fresh = usePermissions;",
        "",
      ].join("\n"),
    );
    const args = [
      "--recipe",
      "find-references",
      "--params",
      "name=usePermissions",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/lib/fresh.ts");
    expectPlanCoversRun(plan, ...args);
  });

  it("treats an index that predates a deletion as stale", () => {
    index();
    // A refresh re-resolves importers of a deleted file, so their edges can
    // move to files the stale index never links.
    rmSync(join(root, "src/lib/decoy.ts"));
    const args = [
      "--recipe",
      "find-references",
      "--params",
      "name=usePermissions",
    ];
    expect(printPlanText(...args)).toContain("older than the checkout");
    expectPlanCoversRun(printPlanJson(...args), ...args);
  });

  it("trusts the index when auto-index is disabled, matching the run", () => {
    write("state/config.json", JSON.stringify({ autoIndex: false }));
    index();
    write("src/lib/newcomer.ts", "export function newcomerFn(): void {}\n");
    const args = ["--recipe", "find-references", "--params", "name=newcomerFn"];
    // The run with `autoIndex: false` reads the same stale index, so the plan
    // must match it rather than scan files the run would never see.
    const plan = printPlanJson(...args);
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([]);
    expect(recipeRunFiles(...args)).toEqual([]);
  });
});

describe("query --print-plan — directory imports", () => {
  it("keeps importers that resolve through a directory index", () => {
    write("src/feature/index.ts", "export const feature = 1;\n");
    write(
      "src/feature/self.ts",
      [
        'import { feature } from "./";',
        "export const self = feature;",
        "",
      ].join("\n"),
    );
    write(
      "src/feature/nested/up.ts",
      ['import { feature } from "../";', "export const up = feature;", ""].join(
        "\n",
      ),
    );
    writeImporterRecipe();
    const args = [
      "--recipe",
      "team-importers",
      "--params",
      "file_path=src/feature/index.ts",
    ];
    // No index: the importer prefilter must not drop directory specifiers.
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/feature/self.ts");
    expect(plan.files).toContain("src/feature/nested/up.ts");
    expectPlanCoversRun(plan, ...args);
  });
});

describe("query --print-plan — comment-separated specifiers", () => {
  it("scans import specifiers that follow a comment", () => {
    write(
      "src/lib/commenter.ts",
      [
        'import { usePermissions } from /* the lib */ "./permissions";',
        "export const commenter = usePermissions;",
        "",
      ].join("\n"),
    );
    write(
      "src/lib/reexporter.ts",
      [
        'export { usePermissions } from /* re-export */ "./permissions";',
        "",
      ].join("\n"),
    );
    writeImporterRecipe();
    const args = [
      "--recipe",
      "team-importers",
      "--params",
      "file_path=src/lib/permissions.ts",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/lib/commenter.ts");
    expect(plan.files).toContain("src/lib/reexporter.ts");
    expectPlanCoversRun(plan, ...args);
  });

  it("scans specifiers that follow a comment inside the call parenthesis", () => {
    // `require(/* … */ "…")` and `import(/* … */ "…")` put the comment after
    // the parenthesis the keyword may carry; dropping them loses importers.
    write(
      "src/lib/lazy.ts",
      [
        'const lazy = import(/* webpackChunkName: "lazy" */ "./permissions");',
        "export const lazyLoad = lazy;",
        "",
      ].join("\n"),
    );
    write(
      "src/lib/required.ts",
      [
        'const required = require(/* load */ "./permissions");',
        "export const requiredLoad = required;",
        "",
      ].join("\n"),
    );
    writeImporterRecipe();
    const args = [
      "--recipe",
      "team-importers",
      "--params",
      "file_path=src/lib/permissions.ts",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/lib/lazy.ts");
    expect(plan.files).toContain("src/lib/required.ts");
    expectPlanCoversRun(plan, ...args);
  });
});

describe("query --print-plan — name predicates", () => {
  it("reports full when the recipe matches names with LIKE", () => {
    writeSymbolRecipe(
      "team-pattern-refs",
      'SELECT DISTINCT file_path FROM "references" WHERE name LIKE ?',
    );
    index();
    const args = [
      "--recipe",
      "team-pattern-refs",
      "--params",
      "name=%Permissions%",
    ];
    const plan = printPlanJson(...args);
    expect(plan).toEqual({ anchor: "symbol", mode: "full", files: [] });
    const text = printPlanText(...args);
    expect(text).toContain("matches the name with a pattern");
    // `full` covers the whole repo; the run does read files the exact lookup
    // would have missed.
    expect(expectPlanCoversRun(plan, ...args).length).toBeGreaterThan(0);
  });

  it("reports full when the name column sits inside an expression", () => {
    // `upper(name) = ?` folds the case of every name, so the anchor's exact
    // lookup misses the rows the run returns.
    writeSymbolRecipe(
      "team-upper-name",
      'SELECT DISTINCT file_path FROM "references" WHERE upper(name) = ?',
    );
    index();
    const args = [
      "--recipe",
      "team-upper-name",
      "--params",
      "name=usePermissions",
    ];
    expect(printPlanJson(...args)).toEqual({
      anchor: "symbol",
      mode: "full",
      files: [],
    });
    expect(printPlanText(...args)).toContain("matches the name with a pattern");
  });

  it("reports full for a collated pattern on the name column", () => {
    writeSymbolRecipe(
      "team-collate-name",
      'SELECT DISTINCT file_path FROM "references" WHERE name COLLATE NOCASE LIKE ?',
    );
    index();
    const args = [
      "--recipe",
      "team-collate-name",
      "--params",
      "name=%permissions%",
    ];
    expect(printPlanJson(...args)).toEqual({
      anchor: "symbol",
      mode: "full",
      files: [],
    });
    expect(printPlanText(...args)).toContain("matches the name with a pattern");
  });

  it("reports full when the quoted name column is matched with LIKE", () => {
    writeSymbolRecipe(
      "team-quoted-pattern",
      'SELECT DISTINCT file_path FROM "references" WHERE "name" LIKE ?',
    );
    index();
    const args = ["--recipe", "team-quoted-pattern", "--params", "name=use%"];
    expect(printPlanJson(...args)).toEqual({
      anchor: "symbol",
      mode: "full",
      files: [],
    });
    expect(printPlanText(...args)).toContain("matches the name with a pattern");
  });

  it("keeps a plain name equality scoped", () => {
    writeSymbolRecipe(
      "team-exact-name",
      'SELECT DISTINCT file_path FROM "references" WHERE name = ?',
    );
    index();
    const args = [
      "--recipe",
      "team-exact-name",
      "--params",
      "name=usePermissions",
    ];
    const plan = printPlanJson(...args);
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toContain("src/lib/permissions.ts");
  });
});

describe("query --print-plan — quoted table names", () => {
  it("recognises a bracketed table name", () => {
    // An ambient global reference has no import edge to the declaration, so
    // only the `references` table knows this file.
    write(
      "src/lib/globalUse.ts",
      [
        "// ambient global, never imports the declaration",
        "export const globalUse = (): string => usePermissions();",
        "",
      ].join("\n"),
    );
    writeSymbolRecipe(
      "team-bracket-refs",
      "SELECT DISTINCT file_path FROM [references] WHERE name = ?",
    );
    index();
    const args = [
      "--recipe",
      "team-bracket-refs",
      "--params",
      "name=usePermissions",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/lib/globalUse.ts");
    expectPlanCoversRun(plan, ...args);
  });

  it("recognises a backtick-quoted table name", () => {
    write("src/lib/bareCall.ts", "console.log(usePermissions());\n");
    writeSymbolRecipe(
      "team-backtick-calls",
      "SELECT DISTINCT file_path FROM `calls` WHERE callee_name = ?",
    );
    index();
    const args = [
      "--recipe",
      "team-backtick-calls",
      "--params",
      "name=usePermissions",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/lib/bareCall.ts");
    expectPlanCoversRun(plan, ...args);
  });
});

describe("query --print-plan — call walk files", () => {
  it("keeps the file that records an edge without declaring either endpoint", () => {
    // alpha → beta is recorded in a.ts; a top-level `<module>` calls beta in
    // m.ts, which declares neither name. The walk needs m.ts's `calls` row.
    write(
      "src/calls/a.ts",
      [
        'import { beta } from "./b";',
        "export function alpha(): void {",
        "  beta();",
        "}",
        "",
      ].join("\n"),
    );
    write("src/calls/b.ts", "export function beta(): void {}\n");
    write(
      "src/calls/m.ts",
      ['import { beta } from "./b";', "beta();", ""].join("\n"),
    );
    writeCallWalkRecipe(2);
    index();
    const args = [
      "--recipe",
      "team-call-walk",
      "--params",
      "name=alpha,depth=2",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("src/calls/m.ts");
    expectPlanCoversRun(plan, ...args);
  });
});

describe("query --print-plan — legacy calls table", () => {
  it("reports full with a note when calls lacks provenance", () => {
    write("src/calls/a.ts", "export function alpha(): void {}\n");
    write(
      "src/calls/use.ts",
      [
        'import { alpha } from "./a";',
        "export const run = () => alpha();",
        "",
      ].join("\n"),
    );
    writeSymbolRecipe(
      "team-legacy-calls",
      "SELECT DISTINCT file_path FROM calls WHERE callee_name = ?",
      ["plan_scope: calls"],
    );
    index();
    const db = new Database(join(root, "state", "index.db"));
    db.run("ALTER TABLE calls DROP COLUMN provenance");
    db.close();
    const args = ["--recipe", "team-legacy-calls", "--params", "name=alpha"];
    const plan = printPlanJson(...args);
    expect(plan).toEqual({ anchor: "symbol", mode: "full", files: [] });
    const text = printPlanText(...args);
    expect(text).toContain("predates `provenance`");
    expect(expectPlanCoversRun(plan, ...args)).toContain("src/calls/use.ts");
  });
});

describe("query --print-plan — read snapshot", () => {
  it("covers every file a multi-hop recipe run reads", () => {
    writeImportersRecipe();
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    write(
      "src/mid/middle.ts",
      [
        'import { base } from "../lib/base";',
        "export const middle = base;",
        "",
      ].join("\n"),
    );
    write(
      "tests/deep.test.ts",
      [
        'import { middle } from "../src/mid/middle";',
        "expect(middle).toBeDefined();",
        "",
      ].join("\n"),
    );
    index();
    const args = [
      "--recipe",
      "walk-importers",
      "--params",
      "changed_files=src/lib/base.ts",
    ];
    const plan = printPlanJson(...args);
    expect(plan.files).toContain("tests/deep.test.ts");
    expectPlanCoversRun(plan, ...args);
  });
});
