import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import {
  commitProjectFiles,
  initGitRepository,
} from "../test-helpers/git-repo";
import {
  installCodemapTestTeardown,
  resetRuntimeForTest,
} from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";
import { EXPORT_RECIPES } from "./missing-data";
import { getQueryRecipeSql } from "./query-recipes";

const CLI = join(import.meta.dir, "../index.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function createProject(files: Record<string, string>, config: object = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-missing-"));
  roots.push(root);
  const write = (added: Record<string, string>) => {
    for (const [file, source] of Object.entries(added)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), `${source}\n`);
    }
  };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const configure = (next: object) =>
    write({ ".codemap/config.json": JSON.stringify(next) });
  write(files);
  configure(config);
  return { root, write, run, configure };
}

async function askMcp(
  root: string,
  name: string,
  args: object,
): Promise<string[]> {
  await createCodemap({ root });
  const server = createMcpServer({ version: "0", root });
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { content } = (await client.callTool({
      name,
      arguments: { ...args },
    })) as { content: { text: string }[] };
    return content.map(({ text }) => text);
  } finally {
    await server.close();
  }
}

async function askHttp(root: string, name: string, args: object) {
  const http = createServer(
    (req, res) =>
      void handleRequest(req, res, {
        version: "0",
        root,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
      }),
  );
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const { port } = http.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    return {
      body: await response.text(),
      status: response.status,
      warning: response.headers.get("X-Codemap-Warning"),
    };
  } finally {
    http.close();
  }
}

const gate = (query: object, rest: object = {}) => ({
  gates: [{ name: "Check", level: "error", ...query, ...rest }],
});

const CLONES_OFF = "Copied-code detection is off";
const SEARCH_OFF = "Full-text search is off";
const NO_COVERAGE = "No coverage data is loaded";
const NO_HISTORY = "The index has no Git history";
const UNREADABLE = "which Codemap can't read";
const MESSAGES = [CLONES_OFF, SEARCH_OFF, NO_COVERAGE, NO_HISTORY, UNREADABLE];
const FTS_SQL = "SELECT file_path FROM source_fts WHERE source_fts MATCH 'x'";

describe("a query that needs a feature which is off", () => {
  const project = createProject({ "a.ts": "export function a() {}" });

  it.each([
    [["--recipe", "clones"], CLONES_OFF],
    [["--recipe", "files-by-duplicated-tokens"], CLONES_OFF],
    [["SELECT COUNT(*) AS n FROM clone_groups"], CLONES_OFF],
    [[FTS_SQL], SEARCH_OFF],
    [["--recipe", "files-by-coverage"], NO_COVERAGE],
    [["--recipe", "exports-by-coverage"], NO_COVERAGE],
    [["--recipe", "symbols-by-crap-score"], NO_COVERAGE],
    [["--recipe", "exported-functions-without-callers"], NO_COVERAGE],
    [["--recipe", "fan-in"], NO_COVERAGE],
    [["--recipe", "churn-complexity"], NO_HISTORY],
  ])("%p says so on stderr and keeps the JSON", (args, message) => {
    const result = project.run("query", "--json", ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toBeArray();
    expect(result.stderr).toContain(message);
  });

  it("says nothing about coverage for an unrelated recipe", () => {
    const result = project.run("query", "--json", "--recipe", "fan-out");
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain(NO_COVERAGE);
  });

  it("says nothing when the SQL can do without the data", () => {
    const result = project.run(
      "query",
      "--json",
      `-- FROM clone_groups
SELECT s.name, c.coverage_pct FROM symbols s
LEFT JOIN coverage c ON c.file_path = s.file_path`,
    );
    expect(JSON.parse(result.stdout)).toEqual([
      { name: "a", coverage_pct: null },
    ]);
    expect(result.stderr).not.toContain("is off");
    expect(result.stderr).not.toContain(NO_COVERAGE);
  });

  it.each([
    ["upper case", "SELECT file_path FROM COVERAGE"],
    ["a schema", 'SELECT file_path FROM main."coverage"'],
    ["a comma", "SELECT c.name FROM symbols s, coverage c"],
    ["a comment after FROM", "SELECT name FROM /* all */ coverage"],
    ["-- in a text", "SELECT '--' AS dash, name FROM coverage"],
    [
      "the kept side of a RIGHT JOIN",
      "SELECT c.name FROM symbols s RIGHT JOIN coverage c ON c.name = s.name",
    ],
    [
      "a CTE around it",
      "WITH c AS (SELECT name FROM coverage) SELECT name FROM c",
    ],
    [
      "a CTE with its name",
      "WITH coverage AS (SELECT name FROM main.coverage) SELECT name FROM coverage",
    ],
  ])("sees the table with %s", (_case, sql) => {
    const result = project.run("query", "--json", sql);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stderr).toContain(NO_COVERAGE);
  });

  it.each([
    [
      "a CTE of the same name",
      "WITH coverage AS (SELECT 1 AS pct) SELECT pct FROM coverage",
    ],
    [
      "a CTE with columns",
      "WITH x AS (SELECT 1), Coverage(pct) AS MATERIALIZED (SELECT 1) SELECT pct FROM coverage",
    ],
    ["the name in a text", "SELECT 'rows FROM coverage' AS text"],
    ["a text with an escaped quote", "SELECT 'it''s -- FROM coverage' AS text"],
    [
      "the optional side of a RIGHT JOIN",
      "SELECT s.name FROM coverage c RIGHT JOIN symbols s ON c.name = s.name",
    ],
    [
      "a FULL JOIN",
      "SELECT s.name FROM symbols s FULL OUTER JOIN coverage c ON c.name = s.name",
    ],
    [
      "a subquery behind a LEFT JOIN",
      "SELECT s.name FROM symbols s LEFT JOIN (SELECT name FROM coverage) c ON c.name = s.name",
    ],
    [
      "a column of that name",
      "SELECT 1 AS coverage FROM files f GROUP BY f.path, coverage",
    ],
  ])("says nothing for %s", (_case, sql) => {
    const result = project.run("query", "--json", sql);
    expect(result.status, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).not.toEqual([]);
    expect(result.stderr).not.toContain(NO_COVERAGE);
  });

  it("makes --ci fail with a valid report", () => {
    const result = project.run("query", "--recipe", "clones", "--ci");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).runs[0].results).toEqual([]);
    expect(result.stderr).toContain(CLONES_OFF);
  });
});

describe("a count of what was not measured", () => {
  const project = createProject({
    "a.ts": 'import "./b";\nexport function a() {}',
    "b.ts": "export const b = 1;",
  });

  it.each([
    [["--recipe", "symbols-by-crap-score", "--summary"], "count: not measured"],
    [
      ["--recipe", "symbols-by-crap-score", "--summary", "--json"],
      '{"count":null}',
    ],
    [["--recipe", "clones", "--summary", "--json"], '{"count":null}'],
    [["--recipe", "rule-violations", "--summary", "--json"], '{"count":null}'],
    [["--recipe", "find-console-calls", "--summary"], "count: 0"],
    [["--recipe", "find-console-calls", "--summary", "--json"], '{"count":0}'],
    [["--recipe", "fan-in", "--summary", "--json"], '{"count":1}'],
    [
      ["--recipe", "symbols-by-crap-score", "--format", "badge"],
      "codemap: not measured",
    ],
    [
      ["--recipe", "symbols-by-crap-score", "--position", "--format", "badge"],
      "codemap: not measured",
    ],
    [
      ["--recipe", "find-console-calls", "--format", "badge"],
      "codemap: 0 found",
    ],
    [["--recipe", "fan-in", "--format", "badge"], "codemap: 1 found"],
    [["--recipe", "index-summary", "--format", "badge"], "codemap: 1 found"],
  ])("%p prints %s", (args, answer) => {
    const result = project.run("query", ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(answer);
  });

  it("is not measured in every group", () => {
    const args = [
      "--summary",
      "--group-by",
      "directory",
      "SELECT 'src/a.ts' AS path, COUNT(*) FROM coverage",
    ];
    expect(project.run("query", ...args).stdout).toBe(
      "group_by: directory\n  src: not measured\n",
    );
    expect(JSON.parse(project.run("query", "--json", ...args).stdout)).toEqual({
      group_by: "directory",
      groups: [{ key: "src", count: null }],
    });
  });

  describe("in a baseline", () => {
    const copies = createProject(
      { "a.ts": "export const a = 1;" },
      { clones: { enabled: true } },
    );
    const sql =
      "SELECT path FROM files, (SELECT COUNT(*) FROM clone_groups) WHERE path = 'a.ts'";
    beforeAll(() => {
      const saved = copies.run("query", "--save-baseline=copies", sql);
      expect(saved.status, saved.stderr).toBe(0);
      copies.configure({});
    });

    it.each([[[]], [["--summary"]]])("is not compared, %p", (form) => {
      const compare = [...form, "--baseline=copies", sql];
      const json = copies.run("query", "--json", ...compare);
      expect(JSON.parse(json.stdout)).toMatchObject({
        baseline: { row_count: 1 },
        current_row_count: null,
        added: null,
        removed: null,
      });
      expect(json.stderr).toContain(CLONES_OFF);
      expect(copies.run("query", ...compare).stdout).toBe(
        'baseline "copies": 1 rows → not measured\n',
      );
    });

    it("is not saved", () => {
      const refused = copies.run("query", "--json", "--save-baseline=new", sql);
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stdout).error).toStartWith(
        `codemap: baseline "new" not saved. ${CLONES_OFF}`,
      );
      expect(copies.run("query", "--baselines").stdout).not.toContain("new");
    });
  });
});

describe("a gate on data that is missing", () => {
  const project = createProject({ "a.ts": "export function a() {}" });

  it.each([
    [{ recipe: "clones" }, CLONES_OFF],
    [{ sql: FTS_SQL }, SEARCH_OFF],
    [{ recipe: "files-by-coverage" }, NO_COVERAGE],
    [{ recipe: "symbols-by-crap-score" }, NO_COVERAGE],
    [{ recipe: "churn-complexity" }, NO_HISTORY],
  ])("%p fails and names the reason", (query, message) => {
    for (const level of ["error", "warning"]) {
      project.configure(gate(query, { level }));
      const text = project.run("gate");
      expect(text.status).toBe(1);
      expect(text.stderr).toContain(`Gate "Check"`);
      expect(text.stderr).toContain(message);
      const json = project.run("gate", "--json");
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout).error).toContain(message);
    }
  });

  it("counts the rows of a recipe that only adds coverage to them", () => {
    project.configure(
      gate({ recipe: "exported-functions-without-callers" }, { max: 1 }),
    );
    const result = project.run("gate", "--json");
    expect(result.status, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout).gates[0].count).toBe(1);
  });

  it("names the new name of a renamed recipe", () => {
    project.configure(gate({ recipe: "untested-and-dead" }));
    const result = project.run("gate", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain(
      'Gate "Check" recipe: "untested-and-dead" is now called "exported-functions-without-callers".',
    );
  });
});

describe("an introduced gate on data that the merge base lacks", () => {
  const FEATURE = "export function a(x: number) { return x ? 1 : 2; }";
  const COVERAGE = "SF:a.ts\nFN:1,a\nFNDA:0,a\nDA:1,0\nend_of_record";
  const introduced = { scope: "introduced" };

  function createRepository(files: Record<string, string>, query: object) {
    const project = createProject(
      { ".gitignore": ".codemap/index.db*\n.codemap/audit-cache/", ...files },
      gate(query, introduced),
    );
    initGitRepository(project.root);
    commitProjectFiles(project.root, "base");
    return project;
  }

  it.each([
    ["exports-by-coverage", {}, "coverage"],
    ["files-by-coverage", {}, "coverage"],
    ["symbols-by-crap-score", { min_crap: 0 }, "coverage"],
    ["churn-complexity", {}, "file_churn"],
  ])(
    "%s can't run, on the command line, MCP and HTTP",
    async (recipe, params, table) => {
      const project = createRepository({ "a.ts": FEATURE }, { recipe, params });
      project.write({ "lcov.info": COVERAGE });
      project.run("--full");
      const loaded = project.run("ingest-coverage", "lcov.info");
      expect(loaded.status, loaded.stderr).toBe(0);
      const message = `Gate "Check" scope "introduced": it reads ${table}, which Codemap has for the current code only, so there is nothing to compare with. Use scope "changed" or "all".`;

      const result = project.run("gate", "--base", "HEAD", "--json");
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).error).toBe(message);
      resetRuntimeForTest();
      expect(await askMcp(project.root, "gate", { base: "HEAD" })).toEqual([
        JSON.stringify({ error: message }),
      ]);
      const http = await askHttp(project.root, "gate", { base: "HEAD" });
      expect(http.status).toBe(400);
      expect(JSON.parse(http.body)).toEqual({ error: message });
    },
  );

  it("fan-in, which only adds coverage to its rows, counts new rows", () => {
    const project = createRepository(
      { "a.ts": FEATURE, "b.ts": 'import { a } from "./a"; a(1);' },
      { recipe: "fan-in" },
    );
    project.write({
      "c.ts": 'import { a } from "./a"; export const c = a(1);',
      "d.ts": 'import { c } from "./c"; c;',
    });
    const result = project.run("gate", "--base", "HEAD", "--json");
    expect(result.status, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).gates[0]).toMatchObject({
      count: 1,
      rows: [{ to_path: "c.ts", fan_in: 1, coverage_pct: null }],
    });
  });

  it("names exports that can't be read at the merge base", () => {
    const project = createRepository(
      { "lib.js": "module.exports = { run() {} };" },
      { recipe: "unimported-exports" },
    );
    project.write({ "lib.js": "export function run() {}" });
    const result = project.run("gate", "--base", "HEAD");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Gate "Check" recipe: the merge base can\'t be compared. 1 file exports with `module.exports`',
    );
    expect(result.stderr).toContain('Or use scope "changed" or "all".');
  });
});

describe("include patterns that match nothing", () => {
  const project = createProject({ "src/a.ts": "export function a() {}" });
  const MESSAGE =
    'The "include" patterns (/src/**) match no files, so the index is empty and this answer says nothing about the code. Fix the patterns in the Codemap config.';

  it("a folder pattern indexes everything in the folder", () => {
    for (const include of [["src/"], ["src"]]) {
      project.configure({ include });
      const result = project.run("query", "--json", "SELECT name FROM symbols");
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([{ name: "a" }]);
      expect(result.stderr).not.toContain("match no files");
    }
  });

  it("query says so on stderr and keeps the JSON", () => {
    project.configure({ include: ["/src/**"] });
    const result = project.run("query", "--json", "SELECT name FROM symbols");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toContain(MESSAGE);
  });

  it("makes --ci fail", () => {
    project.configure({ include: ["/src/**"] });
    const result = project.run(
      "query",
      "--recipe",
      "deprecated-symbols",
      "--ci",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(MESSAGE);
  });

  it("fails a gate instead of passing on an empty index", () => {
    project.configure({
      include: ["/src/**"],
      gates: [
        {
          name: "Check",
          recipe: "deprecated-symbols",
          level: "error",
          max: 0,
        },
      ],
    });
    const result = project.run("gate", "--json");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain(MESSAGE);
  });
});

describe("a churn file that does not exist", () => {
  const project = createProject({ "a.ts": "export function a() {}" });

  it("warns on stderr when the churn file cannot be loaded", () => {
    project.configure({ churn: { file: "nope.json" } });
    const result = project.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("churn file not found:");
    expect(result.stderr).toContain("nope.json");
    expect(result.stderr).toContain("using Git history instead");
  });

  it("names the file in the churn notice", () => {
    project.configure({ churn: { file: "nope.json" } });
    const result = project.run(
      "query",
      "--json",
      "--recipe",
      "churn-complexity",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("churn file");
    expect(result.stderr).toContain("nope.json");
    expect(result.stderr).toContain("does not exist");
  });
});

describe("features that are on", () => {
  const project = createProject(
    {
      "a.ts": "export function a() {}\na();",
      "lcov.info": "SF:a.ts\nFN:1,a\nFNDA:1,a\nDA:1,1\nend_of_record",
      "churn.json": JSON.stringify([
        {
          file_path: "a.ts",
          commit_count: 1,
          weighted_commits: 1,
          lines_added: 1,
          lines_removed: 0,
        },
      ]),
    },
    { clones: { enabled: true }, fts5: true },
  );
  beforeAll(() => {
    expect(project.run("--full").status).toBe(0);
    expect(project.run("ingest-coverage", "lcov.info").status).toBe(0);
    expect(project.run("ingest-churn", "churn.json").status).toBe(0);
  });

  it.each([
    [{ recipe: "clones" }],
    [{ recipe: "files-by-duplicated-tokens" }],
    [{ sql: `${FTS_SQL} AND file_path = 'none'` }],
    [{ sql: "SELECT file_path FROM coverage WHERE coverage_pct < 50" }],
    [{ recipe: "churn-complexity", params: { min_complexity: 9 } }],
    [{ recipe: "unimported-exports", params: { path_prefix: "none/" } }],
  ])("%p is empty without a message, and its gate passes", (query) => {
    project.configure({
      ...gate(query),
      clones: { enabled: true },
      fts5: true,
    });
    const {
      recipe,
      sql,
      params = {},
    } = query as {
      recipe?: string;
      sql?: string;
      params?: Record<string, unknown>;
    };
    const result = project.run(
      "query",
      "--json",
      ...(recipe === undefined ? [sql!] : ["--recipe", recipe]),
      ...Object.entries(params).flatMap(([k, v]) => ["--params", `${k}=${v}`]),
    );
    expect(result.stdout.trim()).toBe("[]");
    for (const message of MESSAGES) {
      expect(result.stderr).not.toContain(message);
    }
    const gated = project.run("gate");
    expect(gated.status, gated.stderr).toBe(0);
  });
});

describe("exports that Codemap can't read", () => {
  const commonjs = {
    "lib/app.js": "module.exports = function app() {};",
    "lib/request.js": "exports.accepts = function () {};",
    "lib/utils.js": "const x = {}; module.exports.flatten = x;",
    "lib/view.js": "if (x) { module.exports = View }",
  };
  const project = createProject(commonjs);

  it.each([...EXPORT_RECIPES])("%s names the files", (id) => {
    const params =
      {
        "find-export-sites": ["--params", "name=app"],
        "public-api": ["--params", "entry=lib/app.js"],
      }[id] ?? [];
    const result = project.run("query", "--json", "--recipe", id, ...params);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(result.stderr).toContain(
      "4 files export with `module.exports` or `exports.name`",
    );
    expect(result.stderr).toContain(
      "lib/app.js, lib/request.js, lib/utils.js and 1 more.",
    );
  });

  it("fails a gate that would pass on them", () => {
    project.configure(gate({ recipe: "unimported-exports" }));
    const result = project.run("gate");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("lib/app.js");
  });

  it("says what still works, and it does", () => {
    const used = createProject({
      "lib.js": "module.exports = { run() {} };",
      "lib.test.js": 'require("./lib").run();',
    });
    expect(
      used.run("query", "--recipe", "unimported-exports").stderr,
    ).toContain("`codemap affected` still follows their imports.");
    expect(used.run("affected", "lib.js").stdout).toContain("lib.test.js");
  });

  it("doesn't count tool configs as readable", () => {
    const configs = createProject(
      {
        "lib.js": "module.exports = {};",
        "vite.config.ts": "export const a = 1;",
        "vitest.config.ts": "export const a = 1;",
      },
      gate({ recipe: "find-export-sites", params: { name: "x" } }),
    );
    const gated = configs.run("gate");
    expect(gated.status).toBe(1);
    expect(gated.stderr).toContain("lib.js");
  });

  it("lists only recipes that exist", () => {
    for (const id of EXPORT_RECIPES) {
      expect(getQueryRecipeSql(id), id).toBeDefined();
    }
  });

  it("lets a gate pass when most files are readable", () => {
    const mixed = createProject(
      {
        "a.ts": 'export const a = 1;\nimport "./b";',
        "b.ts": 'import { a } from "./a";\nexport const b = a;',
        "use.ts": 'import { b } from "./b";\nuse(b);',
        "scripts/run.cjs": "module.exports = { run() {} };",
      },
      gate({ recipe: "unimported-exports" }),
    );
    const gated = mixed.run("gate");
    expect(gated.status, gated.stderr).toBe(0);
    expect(
      mixed.run("query", "--recipe", "unimported-exports").stderr,
    ).toContain("1 file exports with `module.exports`");
  });

  it("ignores tool configs and other things called exports", () => {
    const modules = createProject({
      "a.ts": "export const manifest = { exports: 1 };\nuse(manifest.exports);",
      "b.ts": "const exports = { a: 1 };\nuse(exports.a);",
      "jest.config.js": "module.exports = {};",
      ".eslintrc.cjs": "module.exports = {};",
    });
    expect(
      modules.run("query", "--recipe", "unimported-exports").stderr,
    ).not.toContain(UNREADABLE);
  });
});

describe("over MCP and HTTP", () => {
  installCodemapTestTeardown();
  const project = createProject(
    { "a.ts": "export const a = 1;" },
    { clones: { enabled: true } },
  );
  const ALL_COPIES = "SELECT * FROM clone_groups";
  beforeAll(() => {
    const saved = project.run("query", "--save-baseline=copies", ALL_COPIES);
    expect(saved.status, saved.stderr).toBe(0);
    project.configure({});
    expect(project.run("--full").status).toBe(0);
  });

  it.each([
    ["query_recipe", { recipe: "clones" }],
    ["query_recipe", { recipe: "clones", summary: true }],
    ["query_recipe", { recipe: "clones", format: "sarif" }],
    ["query", { sql: "SELECT * FROM clone_groups" }],
    [
      "query_batch",
      {
        statements: [
          "SELECT * FROM clone_groups",
          { sql: "SELECT * FROM clone_instances" },
        ],
      },
    ],
    ["decision_surface", { sql: "SELECT * FROM clone_groups" }],
  ])("%s says it once, for %p", async (name, args) => {
    const content = await askMcp(project.root, name, args);
    expect(content.filter((text) => text.includes(CLONES_OFF))).toHaveLength(1);
    expect(content.findLast((text) => text.includes(CLONES_OFF))).toStartWith(
      "@codemap/warning\n",
    );

    const { warning, status } = await askHttp(project.root, name, args);
    expect(status).toBe(200);
    expect(warning).toContain(CLONES_OFF);
  });

  it.each([
    [{ sql: ALL_COPIES }, CLONES_OFF],
    [{ recipe: "exports-by-coverage" }, "No coverage data is loaded"],
  ])("save_baseline refuses what was not measured: %p", async (source, why) => {
    const args = { name: "new", ...source };
    const refusal = `codemap: baseline "new" not saved. ${why}`;
    const [text = ""] = await askMcp(project.root, "save_baseline", args);
    expect(JSON.parse(text).error).toStartWith(refusal);
    const { body, status } = await askHttp(project.root, "save_baseline", args);
    expect(status).toBe(400);
    expect(JSON.parse(body).error).toStartWith(refusal);
  });

  it("save_baseline fills in the parameters of a recipe", async () => {
    const all = { name: "sizes", recipe: "files-largest" };
    const none = { ...all, params: { row_limit: 0 } };
    for (const [args, row_count] of [
      [all, 1],
      [none, 0],
    ] as const) {
      const [text = ""] = await askMcp(project.root, "save_baseline", args);
      expect(JSON.parse(text)).toMatchObject({ saved: "sizes", row_count });
      const { body } = await askHttp(project.root, "save_baseline", args);
      expect(JSON.parse(body)).toMatchObject({ saved: "sizes", row_count });
    }
  });

  const grouped = (sql: string) => ({
    sql,
    summary: true,
    group_by: "directory",
  });
  it.each([
    ["query_recipe", { recipe: "clones", summary: true }, { count: null }],
    [
      "query",
      { sql: "SELECT * FROM clone_groups", summary: true },
      { count: null },
    ],
    [
      "query",
      grouped("SELECT 'src/a.ts' AS path, COUNT(*) FROM clone_groups"),
      { group_by: "directory", groups: [{ key: "src", count: null }] },
    ],
    [
      "query",
      grouped("SELECT 'src/a.ts' AS path FROM files WHERE path = 'a.ts'"),
      { group_by: "directory", groups: [{ key: "src", count: 1 }] },
    ],
    ["query_recipe", { recipe: "fan-out", summary: true }, { count: 0 }],
    [
      "query_batch",
      {
        summary: true,
        statements: ["SELECT * FROM clone_groups", "SELECT * FROM markers"],
      },
      [{ count: null }, { count: 0 }],
    ],
    [
      "query",
      { sql: ALL_COPIES, baseline: "copies" },
      { current_row_count: null, added: null, removed: null },
    ],
    [
      "query_recipe",
      { recipe: "clones", format: "badge", badge_style: "json" },
      {
        schemaVersion: 1,
        label: "codemap",
        message: "not measured",
        color: "lightgrey",
        count: null,
      },
    ],
  ])(
    "%s counts nothing as 0 that wasn't measured, for %j",
    async (name, args, answer) => {
      const [text = ""] = await askMcp(project.root, name, args);
      expect(JSON.parse(text)).toMatchObject(answer);
      const { body, status } = await askHttp(project.root, name, args);
      expect(status, body).toBe(200);
      expect(JSON.parse(body)).toMatchObject(answer);
    },
  );
});
