/**
 * End-to-end CLI coverage for `codemap apply <recipe-id>`. Exercises the
 * full pipeline (bootstrap → recipe execution → apply-engine → disk-state
 * assertions). Uses the same per-test temp project + full-index pattern as
 * cmd-query-recency.test.ts.
 *
 * The TTY-prompt path (Q6 (a) interactive) is NOT tested here — Q9 locked
 * "TTY-prompt path tested via --yes flag (skipping prompt); non-TTY-no-yes
 * rejection tested explicitly." Bun.spawn's stdout is non-TTY by default,
 * so subprocess invocations exercise exactly the non-TTY policy.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { execSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitSpawnEnv } from "../application/audit-worktree";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string | null = null;

interface CliResult {
  exitCode: number;
  out: string;
  err: string;
}

async function runCli(
  args: string[],
  envOverride: Record<string, string> = {},
): Promise<CliResult> {
  if (bunBin === null) {
    throw new Error("cmd-apply.test: bunBin not initialised by beforeAll.");
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...gitSpawnEnv(), ...envOverride },
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

let projectRoot: string;

const tinySource = `import { helper } from "./helper";

export function entry(): number {
  return helper() + 1;
}

export const VALUE = "x";
`;
const helperSource = `export function helper(): number {
  return 42;
}
`;

beforeAll(() => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-apply.test: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
});

beforeEach(async () => {
  // realpath: oxc-resolver returns the canonical (symlink-dereferenced)
  // path for resolved imports. On macOS `tmpdir()` (`/var/folders/...`)
  // and `/tmp` are both symlinks, so without realpath the project root
  // and `imports.resolved_path` disagree on prefix and the import-rename
  // join in `rename-preview.sql` returns 0 rows.
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "codemap-cli-apply-")));
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src", "entry.ts"), tinySource, "utf8");
  writeFileSync(join(projectRoot, "src", "helper.ts"), helperSource, "utf8");
  writeFileSync(join(projectRoot, "package.json"), "{}\n", "utf8");
  const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
  expect(idx.exitCode).toBe(0);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function readFile(rel: string): string {
  return readFileSync(join(projectRoot, rel), "utf8");
}

describe("codemap apply <recipe-id> — CLI integration", () => {
  it("refuses escaping directory symlinks and Git metadata without applying safe rows", async () => {
    const outside = mkdtempSync(join(tmpdir(), "codemap-apply-outside-"));
    try {
      writeFileSync(join(outside, "outside.ts"), helperSource);
      symlinkSync(outside, join(projectRoot, "linked"), "junction");
      mkdirSync(join(projectRoot, ".git", "hooks"), { recursive: true });
      writeFileSync(join(projectRoot, ".git", "hooks", "test"), helperSource);
      symlinkSync(
        join(projectRoot, ".git", "hooks"),
        join(projectRoot, "hooks-alias"),
        "junction",
      );
      const rows = [
        "src/helper.ts",
        "linked/outside.ts",
        "linked/missing.ts",
        ".git/hooks/test",
        "hooks-alias/test",
        ".GiT/hooks/test",
      ].map((file_path) => ({
        file_path,
        line_start: 1,
        before_pattern: "helper",
        after_pattern: "worker",
      }));
      const rowsPath = join(projectRoot, "rows.json");
      writeFileSync(rowsPath, JSON.stringify(rows));
      const result = await runCli(
        ["apply", "--rows", rowsPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({
        applied: false,
        conflicts: [
          {
            file_path: "linked/outside.ts",
            reason: "path escapes project root",
          },
          {
            file_path: "linked/missing.ts",
            reason: "path escapes project root",
          },
          { file_path: ".git/hooks/test", reason: "path targets Git metadata" },
          {
            file_path: "hooks-alias/test",
            reason: "path targets Git metadata",
          },
          { file_path: ".GiT/hooks/test", reason: "path targets Git metadata" },
        ],
        summary: { rows_applied: 0 },
      });
      expect(readFile("src/helper.ts")).toBe(helperSource);
      expect(readFile(".git/hooks/test")).toBe(helperSource);
      expect(readFileSync(join(outside, "outside.ts"), "utf8")).toBe(
        helperSource,
      );
      expect(existsSync(join(outside, "missing.ts"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a recipe when an untargeted line changed after the index was built", async () => {
    const args = [
      "apply",
      "rename-preview",
      "--params",
      "old=helper,new=worker",
      "--json",
    ];
    const env = { CODEMAP_ROOT: projectRoot };
    const preview = await runCli([...args, "--dry-run"], env);
    expect(preview.exitCode).toBe(0);
    const changed = helperSource + "// local edit\n";
    writeFileSync(join(projectRoot, "src/helper.ts"), changed);
    writeFileSync(
      join(projectRoot, ".codemap", "config.json"),
      JSON.stringify({ autoIndex: false }),
      "utf8",
    );
    const result = await runCli([...args, "--yes"], env);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      applied: false,
      conflicts: [
        {
          file_path: "src/helper.ts",
          reason: "file content changed since rows were computed",
        },
      ],
    });
    expect(readFile("src/helper.ts")).toBe(changed);
    expect(readFile("src/entry.ts")).toBe(tinySource);
  });

  describe("--dry-run", () => {
    it("emits the dry-run envelope without touching disk", async () => {
      const before = readFile("src/helper.ts");
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--dry-run",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.mode).toBe("dry-run");
      expect(env.applied).toBe(false);
      expect(env.summary.rows_applied).toBe(0);
      expect(env.summary.rows).toBeGreaterThan(0);
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("rejects --dry-run + --yes as mutually exclusive", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--dry-run",
          "--yes",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain("mutually exclusive");
    });
  });

  describe("--yes (apply path)", () => {
    it("writes the rename to disk and reports applied=true", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.mode).toBe("apply");
      expect(env.applied).toBe(true);
      expect(env.summary.rows_applied).toBeGreaterThan(0);
      expect(readFile("src/helper.ts")).toContain("function worker(");
      expect(readFile("src/helper.ts")).not.toContain("function helper(");
      expect(readFile("src/entry.ts")).toContain("import { worker }");
    });

    it("renaming an already-applied symbol names the missing symbol after reindex (Q7 (a))", async () => {
      const first = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(first.exitCode).toBe(0);

      // Re-index so the recipe sees post-rename state.
      const reindex = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(reindex.exitCode).toBe(0);

      const second = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(second.exitCode).toBe(1);
      expect(JSON.parse(second.out).error).toContain(
        'no symbol named "helper"',
      );
      expect(readFile("src/helper.ts")).toContain("function worker(");
    });
  });

  describe("Q6 — non-TTY gate", () => {
    it("rejects non-TTY apply without --yes / --dry-run", async () => {
      const r = await runCli(
        ["apply", "rename-preview", "--params", "old=helper,new=worker"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain("--yes");
    });

    it("emits the rejection as JSON envelope under --json", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain("--yes");
    });
  });

  describe("error paths", () => {
    it("emits unknown-recipe error with the catalog hint", async () => {
      const r = await runCli(
        ["apply", "no-such-recipe-id", "--dry-run", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain("unknown recipe");
      expect(env.error).toContain("codemap recipes <term>");
    });

    it("requires a positional recipe id", async () => {
      const r = await runCli(["apply", "--dry-run"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.err).toMatch(/recipe-id|--rows|--diff-input/);
    });

    it("rejects unknown options", async () => {
      const r = await runCli(["apply", "rename-preview", "--no-such-flag"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain("unknown option");
    });

    it("rejects --params with --rows", async () => {
      const r = await runCli(
        ["apply", "--rows", "-", "--params", "old=a,new=b", "--yes"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain("--params can only be used with <recipe-id>");
    });
  });

  describe("--help", () => {
    it("prints usage without bootstrapping", async () => {
      const r = await runCli(["apply", "--help"]);
      expect(r.exitCode).toBe(0);
      expect(r.out).toContain("codemap apply");
      expect(r.out).toContain("--rows");
      expect(r.out).toContain("--dry-run");
      expect(r.out).toContain("--yes");
    });
  });

  describe("--rows", () => {
    it("applies caller-supplied rows from a JSON file", async () => {
      const rowsPath = join(projectRoot, "apply-rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.mode).toBe("apply");
      expect(env.applied).toBe(true);
      expect(readFile("src/helper.ts")).toContain("function worker(");
    });

    it("refuses a row whose column_start is present but invalid", async () => {
      writeFileSync(
        join(projectRoot, "src", "helper.ts"),
        "export const helper = 1; const helperAgain = 2;\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
      const before = readFile("src/helper.ts");
      const rowsPath = join(projectRoot, "apply-invalid-column.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
            column_start: -1,
          },
          {
            file_path: "src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
            column_start: 1.5,
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(false);
      expect(env.conflicts.map((c: { reason: string }) => c.reason)).toEqual([
        "invalid column_start",
        "invalid column_start",
      ]);
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("refuses a surface-anchored row after the cited file changes (#341)", async () => {
      // Write a surface, then apply its rows verbatim: columns under `row`, the
      // anchor beside it. Surface rows need no reshaping to become apply rows.
      const surfacePath = join(projectRoot, "surface.json");
      const query = await runCli(
        [
          "query",
          "--recipe",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--surface",
          surfacePath,
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(query.exitCode).toBe(0);
      const surface = JSON.parse(readFileSync(surfacePath, "utf8"));
      const rows = surface.rows.filter(
        (r: { row: Record<string, unknown> }) =>
          r.row.before_pattern === "helper",
      );
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].signal_id).toMatch(/^sig_[0-9a-f]{32}$/);
      const rowsPath = join(projectRoot, "anchored-rows.json");
      writeFileSync(rowsPath, JSON.stringify(rows), "utf8");

      const clean = await runCli(
        ["apply", "--rows", rowsPath, "--dry-run", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(clean.exitCode).toBe(0);
      expect(JSON.parse(clean.out).conflicts).toEqual([]);

      // Edit the cited file and refresh the index: the line still matches, but
      // the facts the rows were computed from are gone.
      const edited = `${helperSource}// local edit\n`;
      writeFileSync(join(projectRoot, "src", "helper.ts"), edited, "utf8");
      const reindex = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(reindex.exitCode).toBe(0);

      const refused = await runCli(
        ["apply", "--rows", rowsPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(refused.exitCode).toBe(1);
      const env = JSON.parse(refused.out);
      expect(env.applied).toBe(false);
      expect(env.files).toEqual([]);
      expect(env.conflicts).toHaveLength(1);
      expect(env.conflicts[0]).toMatchObject({
        file_path: "src/helper.ts",
        line_start: 1,
        reason: "evidence stale",
        signal_id: rows.find(
          (r: { row: { file_path: string } }) =>
            r.row.file_path === "src/helper.ts",
        ).signal_id,
      });
      expect(env.hint).toContain("Re-run the recipe");
      expect(readFile("src/helper.ts")).toBe(edited);
      expect(readFile("src/entry.ts")).toBe(tinySource);
    });
  });

  describe("replace-marker-kind", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "notes.md"),
        "# Notes\n\nTODO: fix later\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("writes FIXME on disk when applied with --yes", async () => {
      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=TODO,to_kind=FIXME",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(readFile("src/notes.md")).toContain("FIXME:");
      expect(readFile("src/notes.md")).not.toMatch(/\bTODO:/);
    });
  });

  describe("migrate-deprecated", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "legacy.ts"),
        "/**\n * @deprecated Use newHelper instead.\n */\nexport function oldHelper(): void {}\nexport function newHelper(): void {}\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "use.ts"),
        'import { oldHelper } from "./legacy";\n\nexport function run() {\n  return oldHelper();\n}\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("dry-run emits call-site rows for a deprecated symbol", async () => {
      const r = await runCli(
        [
          "apply",
          "migrate-deprecated",
          "--params",
          "symbol=oldHelper,replacement=newHelper",
          "--dry-run",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.summary.rows).toBeGreaterThan(0);
      expect(readFile("src/use.ts")).toContain("oldHelper");
    });

    it("rewrites call sites with --force --yes", async () => {
      const r = await runCli(
        [
          "apply",
          "migrate-deprecated",
          "--params",
          "symbol=oldHelper,replacement=newHelper",
          "--force",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const body = readFile("src/use.ts");
      expect(body).toContain("import { newHelper }");
      expect(body).toContain("return newHelper()");
      expect(body).not.toMatch(/\boldHelper\b/);
    });
  });

  describe("deprecated-usages", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "legacy.ts"),
        "/**\n * @deprecated Use newHelper instead.\n */\nexport function oldHelper(): void {}\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("rewrites the @deprecated JSDoc line on disk", async () => {
      const r = await runCli(
        [
          "apply",
          "deprecated-usages",
          "--params",
          "symbol=oldHelper,replacement_message=Prefer newHelper.",
          "--force",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const body = readFile("src/legacy.ts");
      expect(body).toContain("@deprecated Prefer newHelper.");
      expect(body).not.toContain("Use newHelper instead");
    });
  });

  describe("stale-imports", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "widget.ts"),
        'import { unusedBinding } from "./helper";\n\nexport const widget = 1;\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("dry-run finds the sole-specifier import line", async () => {
      const r = await runCli(
        ["apply", "stale-imports", "--dry-run", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.summary.rows).toBe(1);
      expect(readFile("src/widget.ts")).toContain("unusedBinding");
    });

    it("rejects --yes without --force when recipe is not auto_fixable", async () => {
      const r = await runCli(["apply", "stale-imports", "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toMatch(/auto_fixable|--force/);
    });

    it("removes the unused import line with --force --yes", async () => {
      const r = await runCli(
        ["apply", "stale-imports", "--force", "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      const body = readFile("src/widget.ts");
      expect(body).not.toContain("unusedBinding");
      expect(body).toContain("export const widget");
    });

    it("removes one specifier from a multi-specifier import line", async () => {
      writeFileSync(
        join(projectRoot, "src", "helper.ts"),
        `${helperSource}export function usedOne(): number { return 1; }
export function staleOne(): number { return 2; }
`,
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "multi.ts"),
        'import { usedOne, staleOne } from "./helper";\n\nexport const multi = usedOne();\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);

      const r = await runCli(
        [
          "apply",
          "stale-imports",
          "--params",
          "in_file=src/multi",
          "--force",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const body = readFile("src/multi.ts");
      expect(body).toContain('import { usedOne } from "./helper"');
      expect(body).not.toContain("staleOne");
      expect(body).toContain("export const multi");
    });
  });

  describe("rename-preview homonym define_in", () => {
    beforeEach(async () => {
      mkdirSync(join(projectRoot, "src", "bench"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-helper-a.ts"),
        'export function helper(): string {\n  return "a";\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-helper-b.ts"),
        'export function helper(): string {\n  return "b";\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-consumer-a.ts"),
        'import { helper } from "./homonym-helper-a";\n\nexport function useHelperA(): string {\n  return helper();\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-consumer-b.ts"),
        'import { helper } from "./homonym-helper-b";\n\nexport function useHelperB(): string {\n  return helper();\n}\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("applies only the anchored homonym with define_in", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker,define_in=src/bench/homonym-helper-a.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(readFile("src/bench/homonym-helper-a.ts")).toContain("worker");
      expect(readFile("src/bench/homonym-consumer-a.ts")).toContain("worker");
      expect(readFile("src/bench/homonym-helper-b.ts")).toMatch(
        /function helper\(\)/,
      );
      const consumerB = readFile("src/bench/homonym-consumer-b.ts");
      expect(consumerB).toContain("helper()");
      expect(consumerB).not.toContain("worker");
    });
  });

  describe("codemap rename alias", () => {
    beforeEach(async () => {
      mkdirSync(join(projectRoot, "src", "bench"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-helper-a.ts"),
        'export function helper(): string {\n  return "a";\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-helper-b.ts"),
        'export function helper(): string {\n  return "b";\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-consumer-a.ts"),
        'import { helper } from "./homonym-helper-a";\n\nexport function useHelperA(): string {\n  return helper();\n}\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "homonym-consumer-b.ts"),
        'import { helper } from "./homonym-helper-b";\n\nexport function useHelperB(): string {\n  return helper();\n}\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("rewrites to apply rename-preview with homonym scope", async () => {
      const r = await runCli(
        [
          "rename",
          "helper",
          "worker",
          "--define-in",
          "src/bench/homonym-helper-a.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(readFile("src/bench/homonym-helper-a.ts")).toContain("worker");
      expect(readFile("src/bench/homonym-consumer-a.ts")).toContain("worker");
      expect(readFile("src/bench/homonym-helper-b.ts")).toMatch(
        /function helper\(\)/,
      );
      const consumerB = readFile("src/bench/homonym-consumer-b.ts");
      expect(consumerB).toContain("helper()");
      expect(consumerB).not.toContain("worker");
    });

    it("rejects a single positional with rename-local error", async () => {
      const r = await runCli(["rename", "helper"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain("requires <old> and <new>");
    });
  });

  describe("rename-preview member JSX", () => {
    beforeEach(async () => {
      mkdirSync(join(projectRoot, "src", "bench"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "bench", "ui.ts"),
        "export function UiPanel(): string { return 'ok'; }\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "bench", "host.tsx"),
        'import * as UI from "./ui";\n\nexport function Host() {\n  return <UI.UiPanel />;\n}\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("applies jsx_element_rows for a namespaced member tag", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=UiPanel,new=TilePanel,in_file=src/bench/host",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const body = readFile("src/bench/host.tsx");
      expect(body).toContain("<UI.TilePanel />");
      expect(body).not.toContain("UiPanel");
    });
  });

  describe("rename-preview complete rename (namespace, star barrel, same line)", () => {
    // `compute` is defined once and reached four ways: a namespace import of
    // the defining module, a namespace import of an `export *` barrel, an
    // import specifier + call sharing one line, and an aliased import. A
    // same-named homonym lives in another module and must stay untouched.
    beforeEach(async () => {
      mkdirSync(join(projectRoot, "src", "rename"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "rename", "lib.ts"),
        "export function compute(value: number): number {\n  return value * 2;\n}\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "rename", "barrel.ts"),
        'export * from "./lib";\n',
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "rename", "homonym.ts"),
        "export function compute(value: number): number {\n  return value - 1;\n}\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "rename", "consumer.ts"),
        [
          'import * as Calc from "./lib";',
          'import * as Shop from "./barrel";',
          'import * as Other from "./homonym";',
          'import { compute as calc } from "./lib";',
          'import { compute } from "./lib"; const sameLinePlain = compute(6);',
          "",
          "export const viaModule = Calc.compute(2);",
          "export const viaBarrel = Shop.compute(3);",
          "export const viaHomonym = Other.compute(4);",
          "export const viaAlias = calc(5);",
          "",
          "// Local `Calc` shadows the namespace import — same-file binding, not the",
          "// namespace, so `Calc.compute` here must keep its name.",
          "export function shadowed(seed: number): number {",
          "  const Calc = { compute: (value: number) => value };",
          "  return Calc.compute(seed);",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("renames namespace members, star-barrel consumers and same-line pairs", async () => {
      const r = await runCli(
        [
          "rename",
          "compute",
          "calculate",
          "--define-in",
          "src/rename/lib.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(env.conflicts).toEqual([]);

      const lib = readFile("src/rename/lib.ts");
      expect(lib).toContain("export function calculate");

      const consumer = readFile("src/rename/consumer.ts");
      // Namespace member of the defining module.
      expect(consumer).toContain("Calc.calculate(2)");
      expect(consumer).toContain('import * as Calc from "./lib";');
      // Namespace member reached through the `export *` barrel.
      expect(consumer).toContain("Shop.calculate(3)");
      // Aliased import: the specifier's original name is renamed, the local
      // alias `calc` (and its uses) stay byte-identical.
      expect(consumer).toContain("import { calculate as calc }");
      expect(consumer).toContain("viaAlias = calc(5)");

      // Homonym module + its namespace member are untouched.
      expect(readFile("src/rename/homonym.ts")).toContain(
        "export function compute",
      );
      expect(consumer).toContain("Other.compute(4)");
      expect(consumer).not.toContain("Other.calculate");
      // A local that shadows the namespace import is a same-file binding, so
      // its member access is not a namespace-member use.
      expect(consumer).toContain("return Calc.compute(seed);");
    });

    it("renames both occurrences when they share one line", async () => {
      const r = await runCli(
        [
          "rename",
          "compute",
          "calculate",
          "--define-in",
          "src/rename/lib.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const consumer = readFile("src/rename/consumer.ts");
      // The import specifier and the call on line 5 were both edited — no
      // `duplicate edit on same line` abort.
      expect(consumer).toContain(
        'import { calculate } from "./lib"; const sameLinePlain = calculate(6);',
      );
    });
  });

  describe("rename-preview one addressed row per occurrence", () => {
    const lib = "export function fn(n: number = 0): number {\n  return n;\n}\n";

    async function indexFiles(files: Record<string, string>): Promise<void> {
      mkdirSync(join(projectRoot, "src", "occ"), { recursive: true });
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(projectRoot, "src", "occ", name), body, "utf8");
      }
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    }

    async function applyRename(): Promise<CliResult> {
      return runCli(
        [
          "rename",
          "fn",
          "renamed",
          "--define-in",
          "src/occ/lib.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
    }

    async function renameIn(files: Record<string, string>): Promise<void> {
      await indexFiles(files);
      const r = await applyRename();
      const env = JSON.parse(r.out);
      expect(env.conflicts).toEqual([]);
      expect(r.exitCode).toBe(0);
      expect(env.applied).toBe(true);
    }

    function expectFile(name: string, lines: string[]): void {
      expect(readFile(`src/occ/${name}`)).toBe([...lines, ""].join("\n"));
    }

    it("renames every namespace member sharing a line and receiver", async () => {
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = L.fn(L.fn(1));",
          "export const b = L.fn() + L.fn();",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export const a = L.renamed(L.renamed(1));",
        "export const b = L.renamed() + L.renamed();",
      ]);
    });

    it("renames a multi-line aliased specifier on the imported token's line", async () => {
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          "import {",
          "  fn as",
          "    g,",
          '} from "./lib";',
          "export const a = g();",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        "import {",
        "  renamed as",
        "    g,",
        '} from "./lib";',
        "export const a = g();",
      ]);
    });

    it("renames a use sharing its line with the import specifier", async () => {
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import { fn } from "./lib"; export const a = fn;',
          'import { fn as g } from "./lib"; export const b = [g, g];',
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import { renamed } from "./lib"; export const a = renamed;',
        'import { renamed as g } from "./lib"; export const b = [g, g];',
      ]);
    });

    it("renames every recursive use inside the definition", async () => {
      await renameIn({
        "lib.ts": [
          "export function fn(n: number): number { return n ? fn(n - 1) + fn(n - 2) : 1; }",
          "",
        ].join("\n"),
      });
      expectFile("lib.ts", [
        "export function renamed(n: number): number { return n ? renamed(n - 1) + renamed(n - 2) : 1; }",
      ]);
    });

    it("renames self-references inside a multi-line definition", async () => {
      await renameIn({
        "lib.ts": [
          "export const fn: (n: number) => unknown = (n) => {",
          "  if (n) return [fn, fn];",
          "  return fn;",
          "};",
          "",
        ].join("\n"),
      });
      expectFile("lib.ts", [
        "export const renamed: (n: number) => unknown = (n) => {",
        "  if (n) return [renamed, renamed];",
        "  return renamed;",
        "};",
      ]);
    });

    it("renames multi-line, substring-sharing and aliased barrel consumers", async () => {
      await renameIn({
        "lib.ts": lib,
        "helper.ts": "export function fnHelper(): number {\n  return 1;\n}\n",
        "barrel.ts": 'export * from "./lib";\nexport * from "./helper";\n',
        "multi.ts": [
          "import {",
          "  fn,",
          '} from "./barrel";',
          "export const a = fn();",
          "export const b = [fn, fn];",
          "",
        ].join("\n"),
        "substring.ts": [
          'import { fnHelper, fn } from "./barrel";',
          "export const a = fn() + fnHelper();",
          "",
        ].join("\n"),
        "alias.ts": [
          "import {",
          "  fn as",
          "    g,",
          '} from "./barrel";',
          "export const a = g();",
          "",
        ].join("\n"),
      });
      expectFile("multi.ts", [
        "import {",
        "  renamed,",
        '} from "./barrel";',
        "export const a = renamed();",
        "export const b = [renamed, renamed];",
      ]);
      expectFile("substring.ts", [
        'import { fnHelper, renamed } from "./barrel";',
        "export const a = renamed() + fnHelper();",
      ]);
      expectFile("alias.ts", [
        "import {",
        "  renamed as",
        "    g,",
        '} from "./barrel";',
        "export const a = g();",
      ]);
    });

    it("renames every optional-chain occurrence in one scope, call or not", async () => {
      // Each member reference carries its own `?.` proof, so a repeated
      // `L?.fn()` in the same scope and a non-call `L?.fn` rename too —
      // `calls` alone keeps one row per scope and callee and cannot prove
      // the later occurrences.
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = String(L?.fn(L?.fn(1)));",
          "export const b = L?.fn() + L?.fn();",
          "export const c = L?.fn;",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export const a = String(L?.renamed(L?.renamed(1)));",
        "export const b = L?.renamed() + L?.renamed();",
        "export const c = L?.renamed;",
      ]);
    });

    it("separates optional member access from optional calls in one rename", async () => {
      const use = [
        'import * as L from "./lib";',
        "export function a() { return L?.fn(); }",
        "export function b() { return L.fn?.(); }",
        "export function c() { return L!.fn?.(); }",
        "export function d() { return L .fn?.(); }",
        "export function e() { return L?.fn?.(); }",
        "",
      ].join("\n");
      await renameIn({ "lib.ts": lib, "use.ts": use });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export function a() { return L?.renamed(); }",
        "export function b() { return L.renamed?.(); }",
        "export function c() { return L!.fn?.(); }",
        "export function d() { return L .fn?.(); }",
        "export function e() { return L?.renamed?.(); }",
      ]);
      const reindex = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(reindex.exitCode).toBe(0);
      const errors = await runCli(
        ["query", "--json", "SELECT COUNT(*) AS n FROM parse_errors"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(errors.exitCode).toBe(0);
      expect(JSON.parse(errors.out)).toEqual([{ n: 0 }]);
    });

    it("emits no row for wrap(L).fn when an unrelated L.fn() is on the same line", async () => {
      // R2: the `?.` proof must correlate by column. An unrelated `L.fn()`
      // call on the line must not lend `wrap(L).fn` an `L?.fn` row — with no
      // row the valid rename still applies and the site stays byte-identical.
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "declare const wrap: any;",
          "export const v = L.fn() + wrap(L).fn;",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "declare const wrap: any;",
        "export const v = L.renamed() + wrap(L).fn;",
      ]);
    });

    it("emits no row for L!.fn and never edits a string literal holding L?.fn", async () => {
      // R2 + R1: `L!.fn` has no optional-chain proof, so it gets no row. The
      // string on the same line holding `L?.fn` must stay byte-identical.
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          'const r = L!.fn; const label = "L?.fn";',
          "export const v = L.fn();",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        'const r = L!.fn; const label = "L?.fn";',
        "export const v = L.renamed();",
      ]);
    });

    it("renames a non-call L?.fn property access", async () => {
      // The member reference itself proves `?.` at its column, so property
      // access needs no `calls` row to rename.
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = L?.fn;",
          "export const b = L.fn();",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export const a = L?.renamed;",
        "export const b = L.renamed();",
      ]);
    });

    it("renames every L?.fn() in the issue example and reports nothing skipped", async () => {
      await indexFiles({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export function f() {",
          "  L.fn?.();",
          "  L?.fn();",
          "  return L?.fn();",
          "}",
          "",
        ].join("\n"),
      });
      const r = await applyRename();
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(env.conflicts).toEqual([]);
      expect(env.skipped_uses).toBeUndefined();
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export function f() {",
        "  L.renamed?.();",
        "  L?.renamed();",
        "  return L?.renamed();",
        "}",
      ]);
    });

    it("names skipped namespace-member spellings by file and line", async () => {
      const use = [
        'import * as L from "./lib";',
        "declare const wrap: any, a: any;",
        "export const a1 = L .fn();",
        "export const a2 = L. fn();",
        "export const a3 = L!.fn();",
        "export const a4 = wrap(a, L).fn;",
        "export const a5 = [L].fn;",
        "export const a6 = L ?.fn();",
        "export const a7 = L",
        "  .fn();",
        "export const kept = L.fn();",
        "",
      ].join("\n");
      await indexFiles({ "lib.ts": lib, "use.ts": use });
      const r = await applyRename();
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(env.conflicts).toEqual([]);
      expect(env.skipped_uses).toEqual([
        { file_path: "src/occ/use.ts", line_start: 3 },
        { file_path: "src/occ/use.ts", line_start: 4 },
        { file_path: "src/occ/use.ts", line_start: 5 },
        { file_path: "src/occ/use.ts", line_start: 6 },
        { file_path: "src/occ/use.ts", line_start: 7 },
        { file_path: "src/occ/use.ts", line_start: 8 },
        { file_path: "src/occ/use.ts", line_start: 10 },
      ]);
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "declare const wrap: any, a: any;",
        "export const a1 = L .fn();",
        "export const a2 = L. fn();",
        "export const a3 = L!.fn();",
        "export const a4 = wrap(a, L).fn;",
        "export const a5 = [L].fn;",
        "export const a6 = L ?.fn();",
        "export const a7 = L",
        "  .fn();",
        "export const kept = L.renamed();",
      ]);
      expect(readFile("src/occ/lib.ts")).toContain("renamed");
    });

    it("prints skipped uses in text output and still exits 0", async () => {
      await indexFiles({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = L!.fn();",
          "export const kept = L.fn();",
          "",
        ].join("\n"),
      });
      const r = await runCli(
        ["rename", "fn", "renamed", "--define-in", "src/occ/lib.ts", "--yes"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      expect(r.out).toContain("src/occ/use.ts:2");
      expect(r.out).toContain("1 possible use");
      expect(readFile("src/occ/use.ts")).toContain("L!.fn()");
      expect(readFile("src/occ/use.ts")).toContain("L.renamed()");
    });

    it("lists only members that belong to the namespace", async () => {
      await indexFiles({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "declare function wrap(x: unknown): any;",
          "export class A {",
          "  fn() {}",
          "  b() { wrap(L); return this.fn(); }",
          "  c() {",
          "    wrap(L);",
          "    this.fn();",
          "  }",
          "}",
          'export const d = "é" + [L].fn();',
          "export const e = L // why",
          "  .fn();",
          "",
        ].join("\n"),
      });
      const env = JSON.parse((await applyRename()).out);
      expect(env.skipped_uses).toEqual([
        { file_path: "src/occ/use.ts", line_start: 11 },
        { file_path: "src/occ/use.ts", line_start: 13 },
      ]);
    });

    it("lists skipped uses in text output when a conflict stops the rename", async () => {
      await indexFiles({
        "lib.ts": lib,
        "use.ts": 'import * as L from "./lib";\nexport const a = L!.fn();\n',
        "other.ts": 'import { fn } from "./lib";\nexport const b = fn();\n',
      });
      writeFileSync(
        join(projectRoot, ".codemap", "config.json"),
        JSON.stringify({ autoIndex: false }),
      );
      writeFileSync(join(projectRoot, "src/occ/other.ts"), "// changed\n");
      const r = await runCli(
        ["rename", "fn", "renamed", "--define-in", "src/occ/lib.ts", "--yes"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      expect(r.out).toContain("aborted");
      expect(r.out).toContain("src/occ/use.ts:2");
      expect(readFile("src/occ/lib.ts")).toBe(lib);
    });

    it("applies a project recipe with the same id and other parameters", async () => {
      await indexFiles({ "lib.ts": lib });
      const recipes = join(projectRoot, ".codemap", "recipes");
      mkdirSync(recipes, { recursive: true });
      writeFileSync(
        join(recipes, "rename-preview.sql"),
        "SELECT 'src/occ/lib.ts' AS file_path, 1 AS line_start, 'fn' AS before_pattern, ? AS after_pattern\n",
      );
      writeFileSync(
        join(recipes, "rename-preview.md"),
        "---\nparams:\n  - name: to\n    type: string\n    required: true\n---\n\nOur own rename.\n",
      );
      const r = await runCli(
        ["apply", "rename-preview", "--params", "to=mine", "--yes", "--force"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode, r.out + r.err).toBe(0);
      expect(readFile("src/occ/lib.ts")).toContain("function mine(");
    });

    it("keeps skipped uses on the until-empty payload after reindexing", async () => {
      await indexFiles({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = L!.fn();",
          "export const kept = L.fn();",
          "",
        ].join("\n"),
      });
      const r = await runCli(
        [
          "rename",
          "fn",
          "renamed",
          "--define-in",
          "src/occ/lib.ts",
          "--yes",
          "--until-empty",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(env.terminated_by).toBe("empty");
      expect(env.skipped_uses).toEqual([
        { file_path: "src/occ/use.ts", line_start: 2 },
      ]);
      expect(readFile("src/occ/use.ts")).toContain("L!.fn()");
      expect(readFile("src/occ/use.ts")).toContain("L.renamed()");
    });

    it("does not report homonyms, literals, comments or shadowed receivers as skipped", async () => {
      await indexFiles({
        "lib.ts": lib,
        "other.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          'import * as H from "./other";',
          "// L!.fn inside a comment",
          'export const label = "L!.fn";',
          "export const homonym = H!.fn();",
          "export function shadowed(L: { fn: () => number }) { return L!.fn(); }",
          "export const kept = L.fn();",
          "",
        ].join("\n"),
      });
      const r = await applyRename();
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(env.skipped_uses).toBeUndefined();
      expect(readFile("src/occ/use.ts")).toContain("H!.fn()");
      expect(readFile("src/occ/use.ts")).toContain("L!.fn()");
      expect(readFile("src/occ/use.ts")).toContain("L.renamed()");
    });

    it("qualifies namespace rows with the receiver, at the receiver's column", async () => {
      // Each row is addressed at its receiver token; the `?.` row comes from
      // that member reference's own optional fact, whatever `calls` recorded.
      await indexFiles({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const b = L?.fn();",
          "export const a = L.fn(L.fn(1));",
          "",
        ].join("\n"),
      });
      const r = await runCli(
        [
          "query",
          "--json",
          "--recipe",
          "rename-preview",
          "--params",
          "old=fn,new=renamed,define_in=src/occ/lib.ts",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const rows = (JSON.parse(r.out) as Record<string, unknown>[])
        .filter((row) => row["location_kind"] === "namespace_member")
        .map((row) => [
          row["line_start"],
          row["column_start"],
          row["before_pattern"],
          row["after_pattern"],
        ])
        .sort(
          (a, b) => Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1]),
        );
      expect(rows).toEqual([
        [2, 17, "L?.fn", "L?.renamed"],
        [3, 17, "L.fn", "L.renamed"],
        [3, 22, "L.fn", "L.renamed"],
      ]);
    });

    // Other two-column spellings are not renamed by design. With the
    // column-correlated `?.` proof (R2) they get no row — the site stays
    // byte-identical and the definition rename still applies.
    it.each(["L .fn()", "L. fn()", "L!.fn()", "wrap(a, L).fn", "[L].fn"])(
      "leaves `%s` without a row and still renames the definition",
      async (site) => {
        const use = [
          'import * as L from "./lib";',
          "declare const wrap: any, a: any;",
          `export const b = ${site};`,
          "",
        ].join("\n");
        await indexFiles({ "lib.ts": lib, "use.ts": use });
        const r = await applyRename();
        const env = JSON.parse(r.out);
        expect(r.exitCode).toBe(0);
        expect(env.applied).toBe(true);
        expect(env.conflicts).toEqual([]);
        expect(readFile("src/occ/use.ts")).toBe(use);
        expect(readFile("src/occ/lib.ts")).toContain("renamed");
      },
    );

    // The member reference's own `?.` fact tells `String(L?.fn)` apart from
    // `wrap(L).fn` (whose member reference is not optional), so a two-column
    // gap right after an opening token renames when the source really is `?.`.
    it("renames a two-column gap right after an opening token when it is `?.`", async () => {
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "export const a = L?.fn();",
          "export const b = String(L?.fn);",
          "export const c = String(L?.fn());",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "export const a = L?.renamed();",
        "export const b = String(L?.renamed);",
        "export const c = String(L?.renamed());",
      ]);
    });

    it("leaves members that do not hang off the namespace receiver", async () => {
      const untouched = [
        "export const a = wrap(L).fn;",
        "export const b = box.wrap(L).fn();",
        "export const c = box.L.fn();",
        "export const d = box.L?.fn;",
        "export function e(L: { fn: () => number }) { return L?.fn(); }",
      ];
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import * as L from "./lib";',
          "declare const wrap: any, box: any;",
          ...untouched,
          "export const kept = L.fn();",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import * as L from "./lib";',
        "declare const wrap: any, box: any;",
        ...untouched,
        "export const kept = L.renamed();",
      ]);
    });

    it("renames both specifier tokens for a self-aliased import so uses stay bound", async () => {
      // R3: `import { fn as fn }` carries two `fn` tokens. Renaming only the
      // imported token (`renamed as fn`) while uses rename to `renamed`
      // would leave an unbound name. Both tokens rename together.
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import { fn as fn } from "./lib";',
          "fn(); const use = fn;",
          "",
        ].join("\n"),
      });
      const body = readFile("src/occ/use.ts");
      expect(body).toBe(
        [
          'import { renamed as renamed } from "./lib";',
          "renamed(); const use = renamed;",
          "",
        ].join("\n"),
      );
      // Every use stays bound: the import binds `renamed` and no bare `fn`
      // remains as an identifier.
      expect(body).not.toMatch(/\bfn\b/);
    });

    it("leaves a shadowed call on the same line as a bound one", async () => {
      await renameIn({
        "lib.ts": lib,
        "use.ts": [
          'import { fn } from "./lib";',
          "export function a() { fn(); } export function b() { const fn = () => 1; return fn(); }",
          "",
        ].join("\n"),
      });
      expectFile("use.ts", [
        'import { renamed } from "./lib";',
        "export function a() { renamed(); } export function b() { const fn = () => 1; return fn(); }",
      ]);
    });
  });

  describe("migrate-jsx-prop", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "Card.tsx"),
        "export function Card() {\n  return <article data-id={1} hidden />;\n}\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("renames a JSX attribute name on disk with --force --yes", async () => {
      const r = await runCli(
        [
          "apply",
          "migrate-jsx-prop",
          "--params",
          "old_name=data-id,new_name=data-testid",
          "--force",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const body = readFile("src/Card.tsx");
      expect(body).toContain("data-testid={1}");
      expect(body).not.toContain("data-id=");
    });
  });

  describe("migrate-import-source", () => {
    beforeEach(async () => {
      mkdirSync(join(projectRoot, "src", "api"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src", "api", "client.ts"),
        "export function createClient() {}\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "consumer.ts"),
        'import { createClient } from "~/api/client";\n\ncreateClient();\n',
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("dry-run emits rows for matching import sources", async () => {
      const r = await runCli(
        [
          "apply",
          "migrate-import-source",
          "--params",
          "old_source=~/api/client,new_source=~/api/client-v2",
          "--dry-run",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.mode).toBe("dry-run");
      expect(env.summary.rows).toBeGreaterThan(0);
      expect(readFile("src/consumer.ts")).toContain('from "~/api/client"');
    });
  });

  describe("--diff-input", () => {
    it("applies hunks parsed from a unified diff file", async () => {
      const diff = `diff --git a/src/helper.ts b/src/helper.ts
--- a/src/helper.ts
+++ b/src/helper.ts
@@ -1,3 +1,3 @@
-export function helper(): number {
+export function worker(): number {
   return 42;
 }
`;
      const diffPath = join(projectRoot, "rename.patch");
      writeFileSync(diffPath, diff, "utf8");
      const r = await runCli(
        ["apply", "--diff-input", diffPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(true);
      expect(readFile("src/helper.ts")).toContain("function worker()");
      expect(readFile("src/helper.ts")).not.toContain("function helper()");
    });

    async function runDiff(
      name: string,
      diff: string,
      args: string[] = ["--yes", "--json"],
    ) {
      const diffPath = join(projectRoot, name);
      writeFileSync(diffPath, diff, "utf8");
      return runCli(["apply", "--diff-input", diffPath, ...args], {
        CODEMAP_ROOT: projectRoot,
      });
    }

    it("refuses a hunk that removes and adds different line counts, leaving the file unchanged", async () => {
      const path = "src/counts.ts";
      writeFileSync(join(projectRoot, path), "a\nb\nc\nold1\nd\n", "utf8");
      const r = await runDiff(
        "counts.patch",
        `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,5 +1,4 @@
 a
 b
-c
-old1
+new1
 d
`,
      );
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(path);
      expect(r.err + r.out).toContain("hunk");
      expect(r.err + r.out).toContain("git apply");
      expect(readFile(path)).toBe("a\nb\nc\nold1\nd\n");
    });

    it("refuses only-added and only-removed hunks", async () => {
      const path = "src/only.ts";
      writeFileSync(join(projectRoot, path), "one\ntwo\n", "utf8");
      for (const [name, patch] of [
        [
          "add-only.patch",
          `--- a/${path}
+++ b/${path}
@@ -1,0 +2,1 @@
+inserted
`,
        ],
        [
          "remove-only.patch",
          `--- a/${path}
+++ b/${path}
@@ -1,1 +1,0 @@
-one
`,
        ],
      ] as const) {
        const r = await runDiff(name, patch);
        expect(r.exitCode).toBe(1);
        expect(r.err + r.out).toContain("git apply");
        expect(readFile(path)).toBe("one\ntwo\n");
      }
    });

    it("applies several equal-sized hunks in one file", async () => {
      const path = "src/multi.ts";
      writeFileSync(
        join(projectRoot, path),
        "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n",
        "utf8",
      );
      const r = await runDiff(
        "multi.patch",
        `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
-l1
+L1
 l2
 l3
@@ -7,3 +7,3 @@
 l7
 l8
-l9
+L9
`,
      );
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.out).applied).toBe(true);
      expect(readFile(path)).toBe("L1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nL9\n");
    });

    it("refuses context lines that do not match before writing", async () => {
      const path = "src/context.ts";
      writeFileSync(join(projectRoot, path), "alpha\nbeta\ngamma\n", "utf8");
      const r = await runDiff(
        "context.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
 WRONG
-beta
+BETA
 gamma
`,
      );
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(path);
      expect(r.err + r.out).toContain("hunk");
      expect(r.err + r.out).toContain("git apply");
      expect(readFile(path)).toBe("alpha\nbeta\ngamma\n");
    });

    it("preserves CRLF line endings when applying a CRLF hunk", async () => {
      const path = "src/crlf.ts";
      writeFileSync(join(projectRoot, path), "a\r\nb\r\nc\r\n", "utf8");
      const r = await runDiff(
        "crlf.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
 a\r
-b\r
+B\r
 c\r
`,
      );
      expect(r.exitCode).toBe(0);
      expect(readFileSync(join(projectRoot, path), "utf8")).toBe(
        "a\r\nB\r\nc\r\n",
      );
    });

    it("keeps a missing final newline and refuses a hunk that changes it", async () => {
      const path = "src/no-newline.ts";
      writeFileSync(join(projectRoot, path), "a\nb\nc", "utf8");
      const keeping = await runDiff(
        "keep-no-newline.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
 a
-b
+B
 c
\\ No newline at end of file
`,
      );
      expect(keeping.exitCode).toBe(0);
      expect(readFileSync(join(projectRoot, path), "utf8")).toBe("a\nB\nc");

      writeFileSync(join(projectRoot, path), "a\nb\n", "utf8");
      const changing = await runDiff(
        "add-no-newline.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,2 +1,2 @@
 a
-b
+B
\\ No newline at end of file
`,
      );
      expect(changing.exitCode).toBe(1);
      expect(changing.err + changing.out).toContain("git apply");
      expect(readFileSync(join(projectRoot, path), "utf8")).toBe("a\nb\n");
    });

    it("applies quoted paths with spaces and non-ASCII files", async () => {
      const path = "f é.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const r = await runDiff(
        "quoted.patch",
        `diff --git "a/f \\303\\251.ts" "b/f \\303\\251.ts"
--- "a/f \\303\\251.ts"\t
+++ "b/f \\303\\251.ts"\t
@@ -1 +1 @@
-old
+new
`,
      );
      expect(r.exitCode).toBe(0);
      expect(readFile(path)).toBe("new\n");
    });

    it("refuses new, deleted, renamed, mode-changed and binary diffs", async () => {
      const existing = "src/existing.ts";
      writeFileSync(join(projectRoot, existing), "old\n", "utf8");
      const gone = "src/gone.ts";
      writeFileSync(join(projectRoot, gone), "gone\n", "utf8");
      const binary = "src/bin.dat";
      const binaryBytes = Buffer.from([0, 1, 2, 3]);
      writeFileSync(join(projectRoot, binary), binaryBytes);
      const cases: { name: string; patch: string; file: string }[] = [
        {
          name: "new.patch",
          file: "src/new.ts",
          patch: `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1 @@
+new
`,
        },
        {
          name: "deleted.patch",
          file: gone,
          patch: `diff --git a/${gone} b/${gone}
deleted file mode 100644
--- a/${gone}
+++ /dev/null
@@ -1 +0,0 @@
-gone
`,
        },
        {
          name: "renamed.patch",
          file: existing,
          patch: `diff --git a/${existing} b/src/renamed.ts
similarity index 100%
rename from ${existing}
rename to src/renamed.ts
`,
        },
        {
          name: "mode.patch",
          file: existing,
          patch: `diff --git a/${existing} b/${existing}
old mode 100644
new mode 100755
`,
        },
        {
          name: "binary.patch",
          file: binary,
          patch: `diff --git a/${binary} b/${binary}
index 1111111..2222222 100644
Binary files a/${binary} and b/${binary} differ
`,
        },
      ];
      const modeBefore = statSync(join(projectRoot, existing)).mode & 0o777;
      for (const entry of cases) {
        const r = await runDiff(entry.name, entry.patch);
        expect(r.exitCode).toBe(1);
        expect(r.err + r.out).toContain(entry.file);
        expect(r.err + r.out).toContain("git apply");
      }
      expect(existsSync(join(projectRoot, "src", "new.ts"))).toBe(false);
      expect(readFile(gone)).toBe("gone\n");
      expect(existsSync(join(projectRoot, "src", "renamed.ts"))).toBe(false);
      expect(readFile(existing)).toBe("old\n");
      expect(statSync(join(projectRoot, existing)).mode & 0o777).toBe(
        modeBefore,
      );
      expect(readFileSync(join(projectRoot, binary)).equals(binaryBytes)).toBe(
        true,
      );
    });

    it("validates without writing under --dry-run and refuses unsupported hunks there too", async () => {
      const path = "src/dry.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const valid = await runDiff(
        "valid-dry.patch",
        `--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new
`,
        ["--dry-run", "--json"],
      );
      expect(valid.exitCode).toBe(0);
      expect(JSON.parse(valid.out)).toMatchObject({
        mode: "dry-run",
        applied: false,
      });
      expect(readFile(path)).toBe("old\n");

      const invalid = await runDiff(
        "invalid-dry.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,0 +2,1 @@
+inserted
`,
        ["--dry-run", "--json"],
      );
      expect(invalid.exitCode).toBe(1);
      expect(invalid.err + invalid.out).toContain("git apply");
      expect(readFile(path)).toBe("old\n");
    });

    it("refuses text that is not a unified diff", async () => {
      const r = await runDiff("not-diff.patch", "this is not a diff\n");
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain("unified diff");
    });

    it("refuses extra hunk-body lines after the header counts are met", async () => {
      const path = "src/overflow.ts";
      writeFileSync(join(projectRoot, path), "a\n", "utf8");
      for (const [name, tail] of [
        ["extra-delete.patch", "-c\n"],
        ["extra-add.patch", "+d\n"],
        ["extra-context.patch", " c\n"],
      ] as const) {
        const r = await runDiff(
          name,
          `--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-a
+b
${tail}`,
        );
        expect(r.exitCode).toBe(1);
        expect(r.err + r.out).toContain(path);
        expect(r.err + r.out).toContain("hunk");
        expect(r.err + r.out).toContain("git apply");
        expect(readFile(path)).toBe("a\n");
      }
    });

    it("refuses malformed hunk headers", async () => {
      const path = "src/bad-header.ts";
      writeFileSync(join(projectRoot, path), "a\n", "utf8");
      const r = await runDiff(
        "bad-header.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,1 +1,1
-a
+b
`,
      );
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(path);
      expect(r.err + r.out).toContain("hunk");
      expect(r.err + r.out).toContain("git apply");
      expect(readFile(path)).toBe("a\n");
    });

    it("ignores preamble text and the format-patch signature", async () => {
      const path = "src/pre.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const r = await runDiff(
        "preamble.patch",
        `From 1234567890 Mon Sep 17 00:00:00 2001
From: Someone <someone@example.com>
Subject: [PATCH] change old

---
 ${path} | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new
${"-- "}
2.43.0
`,
      );
      expect(r.exitCode, r.err + r.out).toBe(0);
      expect(readFile(path)).toBe("new\n");
    });

    it("does not strip content carriage returns from a CRLF-converted diff", async () => {
      const path = "src/crlf-patch.ts";
      writeFileSync(join(projectRoot, path), "a\n", "utf8");
      const patch =
        `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`.replace(
          /\n/g,
          "\r\n",
        );
      const r = await runDiff("crlf-converted.patch", patch);
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(path);
      expect(readFile(path)).toBe("a\n");
    });

    it("treats a blank line inside a hunk as an empty context line", async () => {
      const path = "src/blank-context.ts";
      writeFileSync(join(projectRoot, path), "a\n\nb\n", "utf8");
      const r = await runDiff(
        "blank-context.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
-a
+A

 b
`,
      );
      expect(r.exitCode, r.err + r.out).toBe(0);
      expect(readFile(path)).toBe("A\n\nb\n");
    });

    it("refuses replacing a blank line, naming the file and hunk", async () => {
      const path = "src/blank-replace.ts";
      writeFileSync(join(projectRoot, path), "a\n\nb\n", "utf8");
      const r = await runDiff(
        "blank-replace.patch",
        `--- a/${path}
+++ b/${path}
@@ -1,3 +1,3 @@
 a
-
+filled
 b
`,
      );
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(path);
      expect(r.err + r.out).toContain("hunk");
      expect(r.err + r.out).toContain("git apply");
      expect(readFile(path)).toBe("a\n\nb\n");
    });

    it("refuses overlapping hunks and context-less hunks git apply would refuse", async () => {
      const overlap = "src/overlap.ts";
      writeFileSync(join(projectRoot, overlap), "a\nb\nc\n", "utf8");
      const overlapRun = await runDiff(
        "overlap.patch",
        `--- a/${overlap}
+++ b/${overlap}
@@ -1,3 +1,3 @@
 a
-b
+B
 c
@@ -1,3 +1,3 @@
 a
-b
+B2
 c
`,
      );
      expect(overlapRun.exitCode).toBe(1);
      expect(overlapRun.err + overlapRun.out).toContain(overlap);
      expect(overlapRun.err + overlapRun.out).toContain("hunk");
      expect(overlapRun.err + overlapRun.out).toContain("git apply");
      expect(readFile(overlap)).toBe("a\nb\nc\n");

      const noContext = "src/no-context.ts";
      writeFileSync(join(projectRoot, noContext), "a\nb\nc\n", "utf8");
      const noContextRun = await runDiff(
        "no-context.patch",
        `--- a/${noContext}
+++ b/${noContext}
@@ -2 +2 @@
-b
+B
`,
      );
      expect(noContextRun.exitCode).toBe(1);
      expect(noContextRun.err + noContextRun.out).toContain(noContext);
      expect(noContextRun.err + noContextRun.out).toContain("hunk");
      expect(noContextRun.err + noContextRun.out).toContain("git apply");
      expect(readFile(noContext)).toBe("a\nb\nc\n");
    });

    it("refuses a rows path with a .git segment before normalising it", async () => {
      const rowsPath = join(projectRoot, "git-segment-rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: ".git/../src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.out + r.err).toContain("path targets Git metadata");
      expect(readFile("src/helper.ts")).toBe(helperSource);
    });

    it("refuses a diff path with a .git segment instead of skipping validation", async () => {
      const path = "src/git-segment.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const r = await runDiff(
        "git-segment.patch",
        `--- a/.git/../${path}
+++ b/.git/../${path}
@@ -1 +1 @@
-old
+new
`,
      );
      expect(r.exitCode).toBe(1);
      expect(r.err + r.out).toContain(".git/../");
      expect(r.err + r.out).toContain("git apply");
      expect(readFile(path)).toBe("old\n");
    });

    it("decodes quoted paths containing characters outside the BMP", async () => {
      const path = "f 😀.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const r = await runDiff(
        "emoji.patch",
        `--- "a/f 😀.ts"
+++ "b/f 😀.ts"
@@ -1 +1 @@
-old
+new
`,
      );
      expect(r.exitCode, r.err + r.out).toBe(0);
      expect(readFile(path)).toBe("new\n");
    });
  });

  describe("fix round — input decoding and row shape", () => {
    it("refuses non-UTF-8 --diff-input and --rows files", async () => {
      const path = "src/utf8-input.ts";
      writeFileSync(join(projectRoot, path), "old\n", "utf8");
      const diffPath = join(projectRoot, "latin.patch");
      writeFileSync(
        diffPath,
        Buffer.concat([
          Buffer.from(`--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+caf`),
          Buffer.from([0xe9]),
          Buffer.from("\n"),
        ]),
      );
      const diffRun = await runCli(
        ["apply", "--diff-input", diffPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(diffRun.exitCode).toBe(1);
      expect(diffRun.out + diffRun.err).toContain("UTF-8");
      expect(diffRun.out + diffRun.err).toContain("latin.patch");
      expect(readFile(path)).toBe("old\n");

      const rowsPath = join(projectRoot, "latin-rows.json");
      writeFileSync(
        rowsPath,
        Buffer.concat([
          Buffer.from(
            `[{"file_path":"${path}","line_start":1,"before_pattern":"old","after_pattern":"caf`,
          ),
          Buffer.from([0xe9]),
          Buffer.from('"}]\n'),
        ]),
      );
      const rowsRun = await runCli(
        ["apply", "--rows", rowsPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(rowsRun.exitCode).toBe(1);
      expect(rowsRun.out + rowsRun.err).toContain("UTF-8");
      expect(rowsRun.out + rowsRun.err).toContain("latin-rows.json");
      expect(readFile(path)).toBe("old\n");
    });

    it("refuses wrapped rows without evidence_hash and mixed batches write nothing", async () => {
      const rowsPath = join(projectRoot, "wrapped-rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
          {
            row: {
              file_path: "src/helper.ts",
              line_start: 1,
              before_pattern: "helper",
              after_pattern: "worker",
            },
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      expect(r.out + r.err).toContain("evidence_hash");
      expect(readFile("src/helper.ts")).toBe(helperSource);
    });
  });

  describe("S6 — non-UTF-8 files", () => {
    const latinBytes = Buffer.concat([
      Buffer.from("// caf"),
      Buffer.from([0xe9]),
      Buffer.from("\nexport const old = 1;\n"),
    ]);

    it("refuses non-UTF-8 rows and leaves the whole batch untouched", async () => {
      const bad = join(projectRoot, "src", "latin.ts");
      writeFileSync(bad, latinBytes);
      const goodBefore = readFile("src/helper.ts");
      const rowsPath = join(projectRoot, "latin-rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
          {
            file_path: "src/latin.ts",
            line_start: 2,
            before_pattern: "old",
            after_pattern: "neu",
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.applied).toBe(false);
      expect(env.files).toEqual([]);
      expect(env.conflicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file_path: "src/latin.ts",
            reason: expect.stringContaining("UTF-8"),
          }),
        ]),
      );
      expect(readFileSync(bad).equals(latinBytes)).toBe(true);
      expect(readFile("src/helper.ts")).toBe(goodBefore);
    });

    it("refuses rename and diff-input on non-UTF-8 files", async () => {
      const bad = join(projectRoot, "src", "latin.ts");
      writeFileSync(bad, latinBytes);
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);

      const renamed = await runCli(
        [
          "rename",
          "old",
          "neu",
          "--define-in",
          "src/latin.ts",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(renamed.exitCode).toBe(1);
      expect(JSON.parse(renamed.out).conflicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file_path: "src/latin.ts",
            reason: expect.stringContaining("UTF-8"),
          }),
        ]),
      );
      expect(readFileSync(bad).equals(latinBytes)).toBe(true);

      const diffPath = join(projectRoot, "latin.patch");
      writeFileSync(
        diffPath,
        `--- a/src/latin.ts
+++ b/src/latin.ts
@@ -2 +2 @@
-export const old = 1;
+export const neu = 1;
`,
        "utf8",
      );
      const diff = await runCli(
        ["apply", "--diff-input", diffPath, "--yes", "--json"],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(diff.exitCode).toBe(1);
      expect(JSON.parse(diff.out).conflicts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file_path: "src/latin.ts",
            reason: expect.stringContaining("UTF-8"),
          }),
        ]),
      );
      expect(readFileSync(bad).equals(latinBytes)).toBe(true);
    });

    it("keeps a UTF-8 byte order mark", async () => {
      const path = join(projectRoot, "src", "bom.ts");
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      writeFileSync(
        path,
        Buffer.concat([bom, Buffer.from("export const old = 1;\n")]),
      );
      const rowsPath = join(projectRoot, "bom-rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "src/bom.ts",
            line_start: 1,
            before_pattern: "old",
            after_pattern: "neu",
          },
        ]),
        "utf8",
      );
      const r = await runCli(["apply", "--rows", rowsPath, "--yes", "--json"], {
        CODEMAP_ROOT: projectRoot,
      });
      expect(r.exitCode).toBe(0);
      const expected = Buffer.concat([
        bom,
        Buffer.from("export const neu = 1;\n"),
      ]);
      expect(readFileSync(path).equals(expected)).toBe(true);
    });
  });

  describe("M1 — malformed rows and non-diff input", () => {
    it("refuses malformed --rows instead of dropping them", async () => {
      const before = readFile("src/helper.ts");
      const invalidRows: [unknown[], string | undefined][] = [
        [
          [
            {
              file_path: "src/helper.ts",
              line_start: 1,
              before_pattern: "helper",
            },
          ],
          "after_pattern",
        ],
        [
          [
            {
              file_path: "src/helper.ts",
              line_start: 0,
              before_pattern: "helper",
              after_pattern: "worker",
            },
          ],
          "line_start",
        ],
        [
          [
            {
              file_path: "src/helper.ts",
              line_start: 1,
              before_pattern: "",
              after_pattern: "worker",
            },
          ],
          "before_pattern",
        ],
        [[], "rows"],
      ];
      for (const [index, [rows, field]] of invalidRows.entries()) {
        const rowsPath = join(projectRoot, `bad-rows-${index}.json`);
        writeFileSync(rowsPath, JSON.stringify(rows), "utf8");
        const r = await runCli(
          ["apply", "--rows", rowsPath, "--yes", "--json"],
          { CODEMAP_ROOT: projectRoot },
        );
        expect(r.exitCode).toBe(1);
        const error = JSON.parse(r.out).error as string;
        expect(error).toContain("invalid");
        if (field !== undefined) expect(error).toContain(field);
        expect(readFile("src/helper.ts")).toBe(before);
      }
    });
  });

  describe("--until-empty", () => {
    beforeEach(async () => {
      writeFileSync(
        join(projectRoot, "src", "marked.ts"),
        "// FIXME: todo item\nexport const MARKED = 1;\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    });

    it("terminates with empty after reindex when recipe rows exhaust", async () => {
      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=FIXME,to_kind=XXX",
          "--until-empty",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.terminated_by).toBe("empty");
      expect(env.passes).toBeGreaterThanOrEqual(2);
      expect(readFile("src/marked.ts")).toContain("// XXX:");
      expect(readFile("src/marked.ts")).not.toContain("FIXME");
    });
  });

  describe("--commit", () => {
    beforeEach(() => {
      execSync("git init", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync("git config user.email test@codemap.test", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync("git config user.name Codemap Test", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync("git add -A", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync('git commit -m "initial"', {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
    });

    it("exits non-zero when --until-empty hits max-passes cap", async () => {
      writeFileSync(
        join(projectRoot, "src", "marked-cap.ts"),
        "// FIXME: todo item\nexport const MARKED_CAP = 1;\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);

      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=FIXME,to_kind=XXX",
          "--until-empty",
          "--max-passes",
          "1",
          "--yes",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.terminated_by).toBe("cap");
    });

    it("rejects --commit when --until-empty hits max-passes cap", async () => {
      writeFileSync(
        join(projectRoot, "src", "marked.ts"),
        "// FIXME: todo item\nexport const MARKED = 1;\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);

      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=FIXME,to_kind=XXX",
          "--until-empty",
          "--max-passes",
          "1",
          "--yes",
          "--commit",
          "codemap: should not commit partial fixpoint",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain('terminated_by "empty"');
      expect(env.error).toContain("cap");
      const log = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(log.trim().split("\n").length).toBe(1);
    });

    it("creates a git commit after until-empty fixpoint reaches empty", async () => {
      writeFileSync(
        join(projectRoot, "src", "marked.ts"),
        "// FIXME: todo item\nexport const MARKED = 1;\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);

      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=FIXME,to_kind=XXX",
          "--until-empty",
          "--yes",
          "--commit",
          "codemap: migrate FIXME markers",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const env = JSON.parse(r.out);
      expect(env.terminated_by).toBe("empty");
      expect(env.applied).toBe(true);
      const log = execSync("git log -1 --format=%s", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(log.trim()).toBe("codemap: migrate FIXME markers");
      expect(readFile("src/marked.ts")).toContain("// XXX:");
    });

    it("creates a git commit for touched files after a clean apply", async () => {
      const r = await runCli(
        [
          "apply",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--yes",
          "--commit",
          "codemap: rename helper to worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(r.exitCode).toBe(0);
      const log = execSync("git log -1 --format=%s", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(log.trim()).toBe("codemap: rename helper to worker");
      expect(readFile("src/helper.ts")).toContain("function worker()");
    });

    async function dirtyHelperAndReindex(stage: boolean): Promise<void> {
      const path = join(projectRoot, "src", "helper.ts");
      writeFileSync(
        path,
        `${readFileSync(path, "utf8")}// user edit\n`,
        "utf8",
      );
      if (stage) {
        execSync("git add -- src/helper.ts", {
          cwd: projectRoot,
          env: gitSpawnEnv(),
          stdio: "ignore",
        });
      }
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
    }

    const renameCommitArgs = [
      "apply",
      "rename-preview",
      "--params",
      "old=helper,new=worker",
      "--yes",
      "--json",
    ];

    it("refuses --commit when a touched file has unstaged user changes", async () => {
      await dirtyHelperAndReindex(false);
      const before = readFile("src/helper.ts");

      const r = await runCli(
        [...renameCommitArgs, "--commit", "codemap: rename helper to worker"],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain("src/helper.ts");
      expect(readFile("src/helper.ts")).toBe(before);
      const log = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(log.trim().split("\n").length).toBe(1);
    });

    it("refuses --commit when a touched file has staged user changes", async () => {
      await dirtyHelperAndReindex(true);
      const before = readFile("src/helper.ts");

      const r = await runCli(
        [...renameCommitArgs, "--commit", "codemap: rename helper to worker"],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("src/helper.ts");
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("applies to a dirty touched file when --commit is not passed", async () => {
      await dirtyHelperAndReindex(false);

      const r = await runCli(renameCommitArgs, { CODEMAP_ROOT: projectRoot });

      expect(r.exitCode).toBe(0);
      const edited = readFile("src/helper.ts");
      expect(edited).toContain("function worker()");
      expect(edited).toContain("// user edit");
    });

    it("keeps the author that the caller sets in the environment", async () => {
      const r = await runCli([...renameCommitArgs, "--commit", "rename"], {
        CODEMAP_ROOT: projectRoot,
        GIT_AUTHOR_NAME: "CI Author",
        GIT_AUTHOR_EMAIL: "ci@example.com",
      });

      expect(r.exitCode).toBe(0);
      const author = execSync("git log -1 --format=%an", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(author.trim()).toBe("CI Author");
    });

    it("reports state and exit code when the commit hook fails silently", async () => {
      const hookPath = join(projectRoot, ".git", "hooks", "pre-commit");
      writeFileSync(hookPath, "#!/bin/sh\nexit 3\n", "utf8");
      chmodSync(hookPath, 0o755);

      const r = await runCli(
        [...renameCommitArgs, "--commit", "codemap: rename helper to worker"],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain("code 1");
      expect(env.error).not.toContain("unknown error");
      expect(env.error).toContain("The edits are on disk and staged. Files:");
      expect(env.error).toContain("src/helper.ts");
      expect(env.error).not.toContain("git restore");
      expect(env.error).not.toContain("git checkout");
      expect(readFile("src/helper.ts")).toContain("function worker()");
      const staged = execSync("git diff --cached --name-only", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(staged).toContain("src/helper.ts");
    });

    it("refuses --commit for a ./-spelled --rows path over a dirty file", async () => {
      await dirtyHelperAndReindex(false);
      const rowsPath = join(projectRoot, "rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: "./src/helper.ts",
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
        ]),
        "utf8",
      );
      const before = readFile("src/helper.ts");

      const r = await runCli(
        [
          "apply",
          "--rows",
          rowsPath,
          "--yes",
          "--commit",
          "codemap: rename helper to worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("src/helper.ts");
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("refuses --commit for a --diff-input over a dirty file", async () => {
      await dirtyHelperAndReindex(false);
      const patchPath = join(projectRoot, "edit.patch");
      writeFileSync(
        patchPath,
        [
          "diff --git a/src/helper.ts b/src/helper.ts",
          "--- a/src/helper.ts",
          "+++ b/src/helper.ts",
          "@@ -1 +1 @@",
          "-export function helper(): number {",
          "+export function worker(): number {",
          "",
        ].join("\n"),
        "utf8",
      );
      const before = readFile("src/helper.ts");

      const r = await runCli(
        [
          "apply",
          "--diff-input",
          patchPath,
          "--yes",
          "--commit",
          "codemap: rename helper to worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("src/helper.ts");
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("commits a multi-pass --until-empty over a tracked file", async () => {
      writeFileSync(
        join(projectRoot, "src", "marked.ts"),
        "// FIXME one\n// FIXME two\n",
        "utf8",
      );
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
      execSync("git add -- src/marked.ts", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync('git commit -m "fixture"', {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });

      const r = await runCli(
        [
          "apply",
          "replace-marker-kind",
          "--params",
          "from_kind=FIXME,to_kind=XXX",
          "--until-empty",
          "--yes",
          "--commit",
          "codemap: replace markers",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(0);
      expect(readFile("src/marked.ts")).not.toContain("FIXME");
      const log = execSync("git log -1 --format=%s", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      });
      expect(log.trim()).toBe("codemap: replace markers");
    });

    it("reports on-disk edits with file names when git add fails on index.lock", async () => {
      writeFileSync(join(projectRoot, ".git", "index.lock"), "", "utf8");

      const r = await runCli(
        [...renameCommitArgs, "--commit", 'codemap: rename "helper" `x`'],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      const env = JSON.parse(r.out);
      expect(env.error).toContain("The edits are on disk. Files:");
      expect(env.error).toContain("src/helper.ts");
      expect(env.error).not.toContain("git checkout");
      expect(env.error).not.toContain("git restore");
      expect(readFile("src/helper.ts")).toContain("function worker()");
    });

    it("refuses --commit for a bracketed path without matching its sibling", async () => {
      const bracketed = "src/app/[id]/page.tsx";
      const sibling = "src/app/i/page.tsx";
      mkdirSync(join(projectRoot, "src", "app", "[id]"), { recursive: true });
      mkdirSync(join(projectRoot, "src", "app", "i"), { recursive: true });
      writeFileSync(
        join(projectRoot, bracketed),
        "export const helper = 1;\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, sibling),
        "export const helper = 2;\n",
        "utf8",
      );
      execSync("git add -- src/app", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync('git commit -m "app fixture"', {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
      const bracketedPath = join(projectRoot, bracketed);
      writeFileSync(
        bracketedPath,
        `${readFileSync(bracketedPath, "utf8")}// user edit\n`,
        "utf8",
      );
      const reidx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(reidx.exitCode).toBe(0);
      const rowsPath = join(projectRoot, "rows.json");
      writeFileSync(
        rowsPath,
        JSON.stringify([
          {
            file_path: bracketed,
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
          {
            file_path: sibling,
            line_start: 1,
            before_pattern: "helper",
            after_pattern: "worker",
          },
        ]),
        "utf8",
      );
      const siblingBefore = readFile(sibling);

      const r = await runCli(
        [
          "apply",
          "--rows",
          rowsPath,
          "--yes",
          "--commit",
          "codemap: rename helper to worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain(bracketed);
      expect(readFile(sibling)).toBe(siblingBefore);
    });

    it("refuses --commit for surface-envelope rows over a dirty file", async () => {
      await dirtyHelperAndReindex(false);
      const surfacePath = join(projectRoot, "surface.json");
      const query = await runCli(
        [
          "query",
          "--recipe",
          "rename-preview",
          "--params",
          "old=helper,new=worker",
          "--surface",
          surfacePath,
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );
      expect(query.exitCode).toBe(0);
      const surface = JSON.parse(readFileSync(surfacePath, "utf8"));
      const rowsPath = join(projectRoot, "anchored-rows.json");
      writeFileSync(rowsPath, JSON.stringify(surface.rows), "utf8");
      const before = readFile("src/helper.ts");

      const r = await runCli(
        [
          "apply",
          "--rows",
          rowsPath,
          "--yes",
          "--commit",
          "codemap: rename helper to worker",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("src/helper.ts");
      expect(readFile("src/helper.ts")).toBe(before);
    });

    it("stops --until-empty --commit when a later pass reaches a dirty file", async () => {
      mkdirSync(join(projectRoot, ".codemap", "recipes"), {
        recursive: true,
      });
      writeFileSync(
        join(projectRoot, ".codemap", "recipes", "two-step.sql"),
        [
          "SELECT 'src/a.ts' AS file_path, 1 AS line_start, 'alpha' AS before_pattern, 'marker2' AS after_pattern WHERE EXISTS (SELECT 1 FROM symbols WHERE name = 'alpha' AND file_path = 'src/a.ts')",
          "UNION ALL",
          "SELECT 'src/b.ts', 1, 'beta', 'gamma' WHERE EXISTS (SELECT 1 FROM symbols WHERE name = 'marker2' AND file_path = 'src/a.ts')",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(projectRoot, ".codemap", "recipes", "two-step.md"),
        "---\nanchor: global\ncategory: Apply / migrate\nactions:\n  - type: two-step\n    auto_fixable: true\n    description: Two-step fixture.\n---\n\nTwo-step fixture.\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "a.ts"),
        "export function alpha() { return 1; }\n",
        "utf8",
      );
      writeFileSync(
        join(projectRoot, "src", "b.ts"),
        "export function beta() { return 2; }\n",
        "utf8",
      );
      execSync("git add -- src/a.ts src/b.ts", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync('git commit -m "two-step fixture"', {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(idx.exitCode).toBe(0);
      const bPath = join(projectRoot, "src", "b.ts");
      writeFileSync(
        bPath,
        `${readFileSync(bPath, "utf8")}// user edit\n`,
        "utf8",
      );
      const reidx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
      expect(reidx.exitCode).toBe(0);
      const commitsBefore = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      }).trim();

      const r = await runCli(
        [
          "apply",
          "two-step",
          "--until-empty",
          "--yes",
          "--commit",
          "codemap: two-step",
          "--json",
        ],
        { CODEMAP_ROOT: projectRoot },
      );

      expect(r.exitCode).toBe(1);
      const error = JSON.parse(r.out).error as string;
      expect(error).toContain("src/b.ts");
      expect(error).toContain("already wrote");
      expect(error).toContain("src/a.ts");
      expect(readFile("src/a.ts")).toContain("marker2");
      const commitsAfter = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      }).trim();
      expect(commitsAfter).toBe(commitsBefore);
    });

    it("refuses --commit in a monorepo subfolder when a touched file is dirty", async () => {
      const appRoot = join(projectRoot, "packages", "app");
      mkdirSync(join(appRoot, "src"), { recursive: true });
      writeFileSync(
        join(appRoot, "package.json"),
        JSON.stringify({ name: "app" }),
        "utf8",
      );
      writeFileSync(
        join(appRoot, "src", "helper.ts"),
        "export function helper() { return 1; }\n",
        "utf8",
      );
      writeFileSync(
        join(appRoot, "src", "entry.ts"),
        'import { helper } from "./helper";\nexport const x = helper();\n',
        "utf8",
      );
      execSync("git add -A", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });
      execSync('git commit -m "app fixture"', {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        stdio: "ignore",
      });

      const idx = await runCli(["--full"], { CODEMAP_ROOT: appRoot });
      expect(idx.exitCode).toBe(0);
      const helperPath = join(appRoot, "src", "helper.ts");
      writeFileSync(
        helperPath,
        `${readFileSync(helperPath, "utf8")}// user edit\n`,
        "utf8",
      );
      const reidx = await runCli(["--full"], { CODEMAP_ROOT: appRoot });
      expect(reidx.exitCode).toBe(0);
      const before = readFileSync(helperPath, "utf8");
      const commitsBefore = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      }).trim();

      const r = await runCli(
        [...renameCommitArgs, "--commit", "codemap: rename helper to worker"],
        { CODEMAP_ROOT: appRoot },
      );

      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.out).error).toContain("src/helper.ts");
      expect(readFileSync(helperPath, "utf8")).toBe(before);
      const commitsAfter = execSync("git log --oneline", {
        cwd: projectRoot,
        env: gitSpawnEnv(),
        encoding: "utf8",
      }).trim();
      expect(commitsAfter).toBe(commitsBefore);
    });
  });
});
