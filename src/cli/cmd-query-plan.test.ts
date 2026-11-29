import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

const SYMBOL_ARGS = [
  "--recipe",
  "find-symbol-definitions",
  "--params",
  "name=usePermissions",
];

const FILE_ARGS = [
  "--recipe",
  "stale-imports",
  "--params",
  "in_file=src/lib/permissions.ts",
];

describe("query --print-plan — symbol anchor", () => {
  it("text-scans the include set when no index exists", () => {
    expect(existsSync(join(root, "state", "index.db"))).toBe(false);
    const plan = printPlanJson(...SYMBOL_ARGS);
    expect(plan.anchor).toBe("symbol");
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/helpers.ts",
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
    expect(result.out).toContain("mode: scoped (4 files)");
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
      "find-symbol-definitions",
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
      "find-symbol-definitions",
      "--params",
      "name=usePermissions.",
    );
    expect(plan.files).toEqual([
      "src/app/panel.ts",
      "src/lib/helpers.ts",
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
    const text = runCli(
      "query",
      "--recipe",
      "stale-imports",
      "--params",
      "in_file=src/lib/missing.ts",
      "--print-plan",
    );
    expect(text.exitCode).toBe(0);
    expect(text.out).toContain("is not a file in this project");
    expect(text.out).toContain("no anchor value was supplied");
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
  function writeProjectRecipe(id: string, frontmatter: string): void {
    write(`state/recipes/${id}.sql`, "SELECT 1\n");
    write(
      `state/recipes/${id}.md`,
      `---\n${frontmatter}\n---\n\nTeam recipe.\n`,
    );
  }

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

  it("rejects --print-sql and --recipes-json combinations", () => {
    expect(
      runCli("query", "--print-plan", "--print-sql", "fan-out").err,
    ).toContain("--print-plan");
    expect(runCli("query", "--print-plan", "--recipes-json").err).toContain(
      "--print-plan",
    );
  });

  it("emits a JSON error envelope with --json", () => {
    const result = runCli("query", "--print-plan", "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ error: expect.any(String) });
  });
});
