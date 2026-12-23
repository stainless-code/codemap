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
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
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
    [["--recipe", "clone-hotspots"], CLONES_OFF],
    [["SELECT COUNT(*) AS n FROM clone_groups"], CLONES_OFF],
    [[FTS_SQL], SEARCH_OFF],
    [["--recipe", "files-by-coverage"], NO_COVERAGE],
    [["--recipe", "worst-covered-exports"], NO_COVERAGE],
    [["--recipe", "high-complexity-untested"], NO_COVERAGE],
    [["--recipe", "churn-complexity-hotspots"], NO_HISTORY],
  ])("%p says so on stderr and keeps the JSON", (args, message) => {
    const result = project.run("query", "--json", ...args);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toBeArray();
    expect(result.stderr).toContain(message);
  });

  it.each([
    ["an answer that marks unmeasured code itself", "untested-and-dead"],
    ["an answer that estimates coverage", "high-crap-score"],
    ["an unrelated recipe", "fan-in"],
  ])("says nothing about coverage for %s", (_case, recipe) => {
    const result = project.run("query", "--json", "--recipe", recipe);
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

  it("makes --ci fail with a valid report", () => {
    const result = project.run("query", "--recipe", "clones", "--ci");
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).runs[0].results).toEqual([]);
    expect(result.stderr).toContain(CLONES_OFF);
  });
});

describe("a gate on data that is missing", () => {
  const project = createProject({ "a.ts": "export function a() {}" });

  it.each([
    [{ recipe: "clones" }, CLONES_OFF],
    [{ sql: FTS_SQL }, SEARCH_OFF],
    [{ recipe: "files-by-coverage" }, NO_COVERAGE],
    [{ recipe: "churn-complexity-hotspots" }, NO_HISTORY],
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
    [{ recipe: "clone-hotspots" }],
    [{ sql: `${FTS_SQL} AND file_path = 'none'` }],
    [{ recipe: "high-complexity-untested" }],
    [{ recipe: "churn-complexity-hotspots", params: { min_complexity: 9 } }],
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
    const params = id === "find-export-sites" ? ["--params", "name=app"] : [];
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
  const project = createProject({ "a.ts": "export const a = 1;" });
  beforeAll(() => {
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
    await createCodemap({ root: project.root });
    const server = createMcpServer({ version: "0", root: project.root });
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const { content } = (await client.callTool({
        name,
        arguments: args,
      })) as { content: { text: string }[] };
      expect(
        content.filter(({ text }) => text.includes(CLONES_OFF)),
      ).toHaveLength(1);
      expect(
        content.findLast(({ text }) => text.includes(CLONES_OFF))?.text,
      ).toStartWith("@codemap/warning\n");
    } finally {
      await server.close();
    }

    const http = createServer(
      (req, res) =>
        void handleRequest(req, res, {
          version: "0",
          root: project.root,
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
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Codemap-Warning")).toContain(CLONES_OFF);
      await response.text();
    } finally {
      http.close();
    }
  });
});
