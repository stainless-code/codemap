import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readResource } from "../application/resource-handlers";

const entry = join(import.meta.dir, "../index.ts");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-recipes-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runCli(...args: string[]) {
  const { stdout, stderr, exitCode } = Bun.spawnSync([
    process.execPath,
    entry,
    "--root",
    root,
    "--state-dir",
    "state",
    ...args,
  ]);
  return { out: stdout.toString(), err: stderr.toString(), exitCode };
}

describe("a project recipe that can't be loaded", () => {
  function writeRecipes(files: Record<string, string>): string {
    const dir = join(root, "state", "recipes");
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text);
    }
    return dir;
  }

  it.each<[reason: string, files: Record<string, string>, error: string]>([
    ["empty SQL", { "broken.sql": "-- later\n" }, "is empty"],
    ["a write", { "broken.sql": "DELETE FROM files" }, "must be read-only"],
    [
      "bad frontmatter",
      {
        "broken.sql": "SELECT 1",
        "broken.md": "---\nidentity:\n  - a\n  - a\n---\nText\n",
      },
      "distinct column names",
    ],
  ])("leaves the others working with %s", (_reason, files, error) => {
    const dir = writeRecipes({ "own.sql": "SELECT 7 AS n", ...files });
    const brokenFile = "broken.md" in files ? "broken.md" : "broken.sql";
    const warning = `codemap: skipped a recipe. Recipe "broken" at ${join(dir, brokenFile)}`;

    const catalog = runCli("recipes", "--json");
    const ids = JSON.parse(catalog.out).map((r: { id: string }) => r.id);
    expect(ids).toContain("own");
    expect(ids).toContain("fan-out");
    expect(ids).not.toContain("broken");
    expect(catalog.err).toStartWith(warning);
    expect(catalog.err).toMatch(new RegExp(`^.*${error}.*\n$`));

    const own = runCli("query", "--json", "--recipe", "own");
    expect(own.out).toBe('[{"n":7}]\n');
    expect(own.exitCode).toBe(0);
    expect(own.err).toContain("codemap: skipped a recipe.");

    const asJson = runCli("query", "--json", "--recipe", "broken");
    expect(asJson.exitCode).toBe(1);
    expect(asJson.err).toBe("");
    expect(JSON.parse(asJson.out).error).toContain(error);

    const asText = runCli("query", "--recipe", "broken");
    expect(asText.exitCode).toBe(1);
    expect(asText.out).toBe("");
    expect(asText.err).toMatch(
      new RegExp(`^codemap: Recipe "broken" at .*${error}.*\n$`),
    );
  });

  it("isn't read for a question with your own SQL", () => {
    writeRecipes({ "broken.sql": "-- later\n" });
    const { out, err } = runCli("query", "--json", "SELECT 7 AS n");
    expect(out).toBe('[{"n":7}]\n');
    expect(err).not.toContain("recipe");
  });

  it("skips a recipe file that can't be read", () => {
    const dir = writeRecipes({});
    mkdirSync(join(dir, "broken.sql"));
    const result = runCli("query", "--json", "--recipe", "broken");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out).error).toContain(join(dir, "broken.sql"));
    expect(runCli("recipes").exitCode).toBe(0);
  });

  it("does not fall back to the bundled recipe with the same id", () => {
    writeRecipes({ "fan-in.sql": "", "call-path.sql": "" });
    for (const args of [
      ["query", "--json", "--recipe", "fan-in"],
      ["query", "--json", "--recipe", "fan-in", "--print-plan"],
      ["apply", "fan-in", "--json", "--dry-run"],
      ["trace", "--from", "a", "--to", "b"],
    ]) {
      const result = runCli(...args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.out).error).toContain("is empty");
    }
    expect(runCli("query", "--print-sql", "fan-in").err).toContain("is empty");
    const ids = JSON.parse(runCli("recipes", "--json").out).map(
      (r: { id: string }) => r.id,
    );
    expect(ids).not.toContain("fan-in");
    expect(runCli("context").exitCode).toBe(0);
  });
});

describe("codemap recipes", () => {
  it("groups bundled and project recipes before indexing", () => {
    const dir = join(root, "state", "recipes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "team-audit.sql"), "SELECT 1");
    writeFileSync(join(dir, "team-audit.md"), "Audit team naming rules.");
    const result = runCli("recipes");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("Graphs & types\n");
    expect(result.out).toMatch(/fan-in +Files by how many files import them/);
    expect(result.out).toMatch(
      /Project recipes\n +team-audit +Audit team naming rules\./,
    );
    expect(runCli("recipes", "NAMING").out).toContain("team-audit");
  });

  it("searches ids without case sensitivity and shows parameters and an example", () => {
    const result = runCli("recipes", "FIND-CALL-SITES");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("callee (string, required)");
    expect(result.out).toContain(
      "codemap query --recipe find-call-sites --params callee=",
    );
    expect(result.out).not.toContain("fan-in");
  });

  it("returns every recipe as its MCP resource has it", () => {
    const result = runCli("recipes", "--json");
    expect(result.exitCode).toBe(0);
    const list = JSON.parse(readResource("codemap://recipes")!.text) as {
      id: string;
    }[];
    expect(JSON.parse(result.out)).toEqual(
      list.map(({ id }) =>
        JSON.parse(readResource(`codemap://recipes/${id}`)!.text),
      ),
    );
    expect(
      JSON.parse(runCli("recipes", "FIND-CALL-SITES", "--json").out),
    ).toEqual([
      expect.objectContaining({
        id: "find-call-sites",
        category: expect.any(String),
        params: [
          expect.objectContaining({ name: "callee" }),
          expect.objectContaining({ name: "path_prefix" }),
          expect.objectContaining({ name: "row_limit" }),
        ],
        example: expect.stringContaining("--params callee="),
      }),
    ]);
    expect(runCli("recipes", "no-such-recipe-xyz", "--json").out.trim()).toBe(
      "[]",
    );
    expect(runCli("recipes", "no-such-recipe-xyz").out).toContain(
      "No recipes match",
    );
  });

  it("points help and unknown-recipe errors to search", () => {
    expect(runCli("--help").out).toContain("codemap recipes");
    expect(runCli("query", "--help").out).toContain("codemap recipes <term>");
    for (const args of [["query", "--recipe"], ["apply"]]) {
      const result = runCli(...args, "fan-ot");
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain("Did you mean `fan-out`");
      expect(result.err).toContain("codemap recipes <term>");
      expect(result.err).not.toContain("exports-by-coverage");
    }
  });
  it("shows the planner anchor in text and JSON for bundled recipes", () => {
    const text = runCli("recipes");
    expect(text.exitCode).toBe(0);
    expect(text.out).toMatch(/find-references +[^\n]*\(anchor: symbol\)/);
    expect(text.out).toMatch(/duplicates +[^\n]*\(anchor: global\)/);
    expect(text.out).toMatch(/unused-imports +[^\n]*\(anchor: file\)/);

    const json = JSON.parse(runCli("recipes", "FIND-CALL-SITES", "--json").out);
    expect(json).toEqual([
      expect.objectContaining({ id: "find-call-sites", anchor: "symbol" }),
    ]);
  });

  it("exposes a declared or derived anchor on project recipes", () => {
    const dir = join(root, "state", "recipes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "team-global.sql"), "SELECT 1");
    writeFileSync(
      join(dir, "team-global.md"),
      "---\nanchor: global\n---\n\nTeam recipe.\n",
    );
    writeFileSync(join(dir, "team-symbol.sql"), "SELECT 1");
    writeFileSync(
      join(dir, "team-symbol.md"),
      [
        "---",
        "params:",
        "  - name: name",
        "    type: string",
        "    required: true",
        "---",
        "",
        "Team symbol recipe.",
        "",
      ].join("\n"),
    );
    const json = JSON.parse(runCli("recipes", "team-", "--json").out) as {
      id: string;
      anchor: string;
    }[];
    expect(json).toEqual([
      expect.objectContaining({ id: "team-global", anchor: "global" }),
      expect.objectContaining({ id: "team-symbol", anchor: "symbol" }),
    ]);
  });
});
