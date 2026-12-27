import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { writeProjectRecipe } from "../test-helpers/project-recipe";
import { tempDirs } from "../test-helpers/temp-dirs";
import { writeTextProject } from "../test-helpers/text-project";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const PACKAGE = join(import.meta.dir, "..", "..", "dist", "index.mjs");
const BINARY = "Not searched: 1 binary file.";
const ORDER = "ORDER BY file_path, line_start";
const PLACES = `SELECT file_path, line_start FROM hits ${ORDER}`;

function project(files: Record<string, string> = {}): string {
  const root = makeDir("codemap-query-text-");
  writeTextProject(root);
  writeProjectFiles(root, files);
  return root;
}

function codemap(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
}

const query = (root: string, ...args: string[]) =>
  codemap(root, "query", "--json", ...args);

function rowsOf(root: string, ...args: string[]): unknown[][] {
  const { code, out, err } = query(root, ...args);
  if (code !== 0) throw new Error(out + err);
  return JSON.parse(out).map((row: object) => Object.values(row));
}

function errorOf(root: string, ...args: string[]): string {
  const { code, out } = query(root, ...args);
  expect(code).toBe(1);
  return JSON.parse(out).error;
}

const ALL = [
  ["README.md", 1, 5, "Uses localStorage.", "other", null],
  ["src/App.vue", 1, 8, "<script>localStorage.x</script>", "code", null],
  ["src/a.test.ts", 3, 2, "  localStorage.clear();", "tests", "keeps it"],
  [
    "src/a.ts",
    4,
    2,
    '  localStorage.setItem("a", value); localStorage.length;',
    "code",
    "save",
  ],
  ["src/a.ts", 7, 0, "localStorage.clear();", "code", null],
  [
    "src/data/store.ts",
    3,
    11,
    '    return localStorage.getItem("a");',
    "code",
    "read",
  ],
];
const COLUMNS =
  "SELECT file_path, line_start, column_start, text, section, symbol_name FROM hits";

describe("the table hits", () => {
  it("has every line with the text, and only for this query", () => {
    const root = project();
    const { out, err } = query(
      root,
      "--text",
      "localStorage",
      `${COLUMNS} ${ORDER}`,
    );
    expect(JSON.parse(out).map(Object.values)).toEqual(ALL);
    expect(err).toContain(BINARY);
    expect(err).toContain("Functions are unknown in .vue files.");

    const index = new Database(join(root, ".codemap/index.db"));
    const stored = index
      .query("SELECT name FROM sqlite_schema WHERE name = 'hits'")
      .all();
    index.close();
    expect(stored).toEqual([]);
    expect(errorOf(root, PLACES)).toContain("Add `--text <text>`");
  });

  it("is the same without a stored index", () => {
    const check = 'import { it } from "bun:test";\nit("NEEDLE", () => {});\n';
    const root = project({ "src/checks.ts": check });
    const ask = ["--ephemeral", "--text"];
    expect(rowsOf(root, ...ask, "localStorage", `${COLUMNS} ${ORDER}`)).toEqual(
      ALL,
    );
    expect(
      rowsOf(root, ...ask, "NEEDLE", "SELECT section, symbol_name FROM hits"),
    ).toEqual([["tests", "NEEDLE"]]);
    expect(existsSync(join(root, ".codemap/index.db"))).toBe(false);
  });

  it("has more lines than search shows, and long ones whole", () => {
    const long = `const text = "${"x".repeat(5_000)} NEEDLE";`;
    const root = project({
      "src/many.ts": `${"// NEEDLE\n".repeat(2_500)}${long}\n`,
    });
    expect(
      rowsOf(
        root,
        "--text",
        "NEEDLE",
        "SELECT count(*), max(line_start), max(length(text)) FROM hits",
      ),
    ).toEqual([[2_501, 2_501, long.length]]);
  });

  it("joins with symbols, files and Git history", () => {
    expect(
      rowsOf(
        project(),
        "--text",
        "localStorage",
        `SELECT h.file_path, s.name, s.line_start, s.line_end, f.language, c.commit_count
         FROM hits h JOIN symbols s ON s.id = h.symbol_id
         JOIN files f ON f.path = h.file_path
         JOIN file_churn c ON c.file_path = h.file_path
         ORDER BY h.file_path`,
      ),
    ).toEqual([
      ["src/a.ts", "save", 3, 5, "ts", 1],
      ["src/data/store.ts", "read", 2, 4, "ts", 1],
    ]);
  });

  it("joins with coverage", () => {
    const root = project();
    const file = join(root, "src/a.ts");
    const at = (line: number) => ({
      start: { line, column: 0 },
      end: { line, column: 5 },
    });
    writeProjectFiles(root, {
      "coverage/coverage-final.json": JSON.stringify({
        [file]: {
          path: file,
          statementMap: { 0: at(4) },
          s: { 0: 3 },
          fnMap: {},
          f: {},
          branchMap: {},
          b: {},
        },
      }),
    });
    rowsOf(root, "SELECT 1");
    const report = "coverage/coverage-final.json";
    expect(codemap(root, "ingest-coverage", report).code).toBe(0);
    expect(
      rowsOf(
        root,
        "--text",
        "localStorage",
        `SELECT h.line_start, c.coverage_pct FROM hits h
         JOIN symbols s ON s.id = h.symbol_id
         JOIN coverage c ON c.file_path = s.file_path
           AND c.name = s.name AND c.line_start = s.line_start`,
      ),
    ).toEqual([[4, 100]]);
  });

  it("tells functions with the same name apart", () => {
    const root = project({
      "src/two.ts": `class A {
  run() { return "NEEDLE"; }
}
class B {
  run() {
    return "NEEDLE";
  }
}
`,
    });
    expect(
      rowsOf(
        root,
        "--text",
        "NEEDLE",
        "SELECT h.line_start, s.line_start AS starts, s.parent_name FROM hits h JOIN symbols s ON s.id = h.symbol_id ORDER BY 1",
      ),
    ).toEqual([
      [2, 2, "A"],
      [6, 5, "B"],
    ]);
  });
});

describe("an index that is older than the files", () => {
  const JOINED =
    "SELECT h.file_path, h.symbol_name, s.name FROM hits h LEFT JOIN symbols s ON s.id = h.symbol_id WHERE h.file_path = 'src/data/store.ts'";
  const ask = (root: string) => {
    const args = ["--no-auto-index", "--text", "getItem", JOINED];
    const { out, err } = query(root, ...args);
    return { rows: JSON.parse(out).map(Object.values), err };
  };
  const STORE = "src/data/store.ts";
  const MOVED =
    "\n\nexport class Store {\n  read() {\n    getItem();\n  }\n}\n";

  it("leaves the id out, and says in how many files", () => {
    const root = project();
    codemap(root);
    expect(ask(root)).toEqual({
      rows: [[STORE, "read", "read"]],
      err: `${BINARY}\n`,
    });

    writeProjectFiles(root, { [STORE]: MOVED });
    const { rows, err } = ask(root);
    expect(rows).toEqual([[STORE, "read", null]]);
    expect(err).toContain(
      "1 file is newer than the index, so `symbol_id` is NULL there (src/data/store.ts). `codemap` updates the index.",
    );
  });

  it("counts new files, but none that the index never has", () => {
    const config = JSON.stringify({ include: ["src/**/*.ts"] });
    const root = project({ ".codemap/config.json": config });
    codemap(root);
    writeProjectFiles(root, {
      [STORE]: MOVED,
      "src/new.ts": "getItem();\n",
      "other/not-included.ts": "getItem();\n",
      "src/dist/excluded.ts": "getItem();\n",
    });
    expect(ask(root).err).toContain(
      "2 files are newer than the index, so `symbol_id` is NULL there (src/data/store.ts, src/new.ts).",
    );
  });
});

it.skipIf(!existsSync(PACKAGE) || Bun.which("node") === null)(
  "Node gives the same rows",
  () => {
    const root = project();
    const sql = `${COLUMNS} ${ORDER}`;
    const { stdout } = Bun.spawnSync(
      ["node", PACKAGE, "query", "--json", "--text", "localStorage", sql],
      { cwd: root, env: { ...process.env } },
    );
    const rows: object[] = JSON.parse(stdout.toString());
    expect(rows.map((row) => Object.values(row))).toEqual(ALL);
  },
);

describe("options", () => {
  it("are those of search", () => {
    const root = project({ "src/b.ts": "LOCALSTORAGE;\nlocalStorages;\n" });
    const inB = ["--in", "src/b.ts"];
    expect(rowsOf(root, "--text", "localstorage", ...inB, PLACES)).toEqual([]);
    expect(
      rowsOf(root, "--text", "localstorage", "-i", ...inB, PLACES),
    ).toEqual([
      ["src/b.ts", 1],
      ["src/b.ts", 2],
    ]);
    expect(
      rowsOf(root, "--text", "localstorage", "-i", "-w", ...inB, PLACES),
    ).toEqual([["src/b.ts", 1]]);
    expect(
      rowsOf(root, "--regex", "--text", "[A-Z]{12};", "--in=src", PLACES),
    ).toEqual([["src/b.ts", 1]]);
    expect(rowsOf(root, "--text", "Uses", "--text=getItem", PLACES)).toEqual([
      ["README.md", 1],
      ["src/data/store.ts", 3],
    ]);
  });

  it.each([
    [["--text", "x", "SELECT 1"], "this SQL doesn't read it"],
    [["-i", PLACES], "--text"],
    [["--in", "src", PLACES], "--text"],
    [["--text", "x", "--recipe", "find-text"], "--params text=<text>"],
    [["--text"], "requires a text"],
    [["--text", "[", "--regex", PLACES], "regular expression"],
    [["--text", "x", "--in", "nowhere", PLACES], "nowhere"],
  ])("%p are refused", (args, message) => {
    const { code, out, err } = query(project(), ...args);
    expect(code).toBe(1);
    expect(out + err).toContain(message);
  });

  it("don't open the index for writing", () => {
    const root = project();
    for (const sql of [
      "WITH a AS (SELECT * FROM hits) DELETE FROM hits",
      "WITH a AS (SELECT * FROM hits) DELETE FROM files",
    ]) {
      expect(errorOf(root, "--text", "localStorage", sql)).toMatch(
        /read-?only/i,
      );
    }
    expect(rowsOf(root, "SELECT count(*) FROM files")).toEqual([[5]]);
  });
});

describe("a recipe with the parameter text", () => {
  const findText = (root: string, params: string, ...args: string[]) =>
    rowsOf(root, "--recipe", "find-text", "--params", params, ...args);

  it("lists the lines, without a folder and without tests", () => {
    const root = project({ "src/database.ts": "localStorage;\n" });
    expect(
      findText(root, "text=localStorage,outside=src/data/,code_only=true"),
    ).toEqual([
      ["src/App.vue", 1, null, "code", "<script>localStorage.x</script>"],
      [
        "src/a.ts",
        4,
        "save",
        "code",
        'localStorage.setItem("a", value); localStorage.length;',
      ],
      ["src/a.ts", 7, null, "code", "localStorage.clear();"],
      ["src/database.ts", 1, null, "code", "localStorage;"],
    ]);
    expect(
      findText(
        root,
        "text=LOCALstorage\\.(x|get),regex=true,ignore_case=true,in=src",
      ),
    ).toEqual([
      ["src/App.vue", 1, null, "code", "<script>localStorage.x</script>"],
      [
        "src/data/store.ts",
        3,
        "read",
        "code",
        'return localStorage.getItem("a");',
      ],
    ]);
    expect(findText(root, "text=localStorag,whole_word=true")).toEqual([]);
  });

  it("cuts a long line around the text", () => {
    const root = project({
      "src/long.ts": `f("${"x".repeat(300)}NEEDLE${"y".repeat(300)}");\n`,
    });
    const [[, , , , text]] = findText(root, "text=NEEDLE") as [string[]];
    expect(text).toBe(`${"x".repeat(41)}NEEDLE${"y".repeat(153)}`);
  });

  it("can belong to the project", () => {
    const root = project();
    writeProjectRecipe(
      root,
      "lines-per-file",
      "WITH p(text) AS (SELECT ?) SELECT file_path, count(*) AS lines FROM hits, p GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 2",
      "---\nparams:\n  - name: text\n    type: string\n    required: true\n---\nLines per file.\n",
    );
    expect(
      rowsOf(
        root,
        "--recipe",
        "lines-per-file",
        "--params",
        "text=localStorage",
      ),
    ).toEqual([
      ["src/a.ts", 2],
      ["README.md", 1],
    ]);
  });

  it("works with a baseline and a surface", () => {
    const root = project();
    const recipe = ["--recipe", "find-text", "--params", "text=setItem"];
    expect(query(root, ...recipe, "--save-baseline=b").code).toBe(0);
    writeProjectFiles(root, { "src/new.ts": "x.setItem;\n" });
    const { added, removed } = JSON.parse(
      query(root, ...recipe, "--baseline=b").out,
    );
    expect([added.length, added[0].file_path, removed]).toEqual([
      1,
      "src/new.ts",
      [],
    ]);

    const file = join(root, "surface.json");
    query(root, ...recipe, "--surface", file);
    const surface: { rows: { signal_id: string }[] } = JSON.parse(
      readFileSync(file, "utf8"),
    );
    const cites = surface.rows.flatMap(({ signal_id }) => [
      "--cite",
      signal_id,
    ]);
    writeProjectFiles(root, { "src/new.ts": "gone;\n" });
    const verify = ["verify", "--json", "--surface", file, ...cites];
    const { citations } = JSON.parse(codemap(root, ...verify).out);
    const statuses = citations.map(({ status }: { status: string }) => status);
    expect(statuses).toEqual(["valid", "unknown"]);
  });
});
