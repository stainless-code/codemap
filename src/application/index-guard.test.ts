import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { execSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { readResourceGuarded } from "./resource-handlers";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import {
  getCodemapConfig,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
} from "../runtime";
import { executeAffectedTests } from "./affected-engine";
import {
  markPartialCoverage,
  readCoveredFiles,
  readIndexCoverage,
} from "./index-coverage";
import { readIndexFingerprint } from "./index-fingerprint";
import { withCompleteIndex } from "./index-guard";
import { acquireIndexLock } from "./index-lock";
import { createMcpServer } from "./mcp-server";
import { readPreparedQuery } from "./query-freshness";
import { buildRecipeScope } from "./query-recipes";
import * as resolutionCoverage from "./resolution-coverage";
import { runCodemapIndex, runScopedIndexFiles } from "./run-index";
import {
  handleAffected,
  handleAudit,
  handleContext,
  handleExplore,
  handleGate,
  handleImpact,
  handleNode,
  handleShow,
  handleSnippet,
  handleTrace,
  handleValidate,
} from "./tool-handlers";

const FIXTURE = join(import.meta.dir, "../../fixtures/minimal");
const ANCHOR = "src/lib/complexity-fixture.ts";
const SYMBOL = "deeplyNested";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-index-guard-"));
  cpSync(FIXTURE, root, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Point the runtime at the fixture copy, with the options the test needs. */
function init(options: {
  autoIndex: boolean;
  gates?: ReturnType<typeof filesCapGate>;
}): void {
  initCodemap(
    resolveCodemapConfig(root, {
      autoIndex: options.autoIndex,
      ...(options.gates === undefined ? {} : { gates: options.gates }),
    }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
}

/** A gate that would report `pass` over a partial index but fail over the tree. */
function filesCapGate(max: number) {
  return [
    {
      name: "files-cap",
      sql: "SELECT path FROM files",
      level: "error" as const,
      max,
    },
  ];
}

/** Leave a partial (scoped) index behind, the state every reader must survive. */
async function writeScopedIndex(
  files: readonly string[] = [ANCHOR],
): Promise<void> {
  await runScopedIndexFiles({
    files: [...files],
    anchors: [...files],
    includeSetFiles: 47,
    quiet: true,
  });
}

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function withDb<T>(fn: (db: CodemapDatabase) => T): T {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

function coverageState(): string {
  return withDb((db) => readIndexCoverage(db).coverage);
}

describe("index guard — gate", () => {
  it("refuses a partial index with automatic indexing off instead of passing", async () => {
    init({ autoIndex: false, gates: filesCapGate(3) });
    await writeScopedIndex();

    const result = await handleGate({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/partial/i);
    expect(result.error).toContain("codemap --full");
  });

  it("runs a full index and evaluates the gates when automatic indexing is on", async () => {
    init({ autoIndex: true, gates: filesCapGate(3) });
    await writeScopedIndex();
    expect(coverageState()).toBe("partial");

    const result = await handleGate({});
    expect(result.ok).toBe(true);
    if (!result.ok || typeof result.payload === "string") return;
    // The scoped index holds a handful of files and would have reported `pass`
    // against a max of 3; the rebuilt index counts the tree and fails.
    expect(result.payload.status).toBe("fail");
    expect(result.payload.gates[0]?.count).toBeGreaterThan(3);
    expect(coverageState()).toBe("full");
  }, 120_000);
});

describe("index guard — every whole-index reader", () => {
  /**
   * The guard sits in front of each reader, so a partial index with automatic
   * indexing off reaches none of them: the reader's own body is never entered.
   */
  const readers: Array<{
    name: string;
    read: () => Promise<{
      ok: boolean;
      error?: string;
      status?: number | string;
    }>;
  }> = [
    { name: "gate", read: () => handleGate({}) },
    { name: "show", read: () => handleShow({ name: SYMBOL }, root) },
    { name: "snippet", read: () => handleSnippet({ name: SYMBOL }, root) },
    { name: "trace", read: () => handleTrace({ from: "a", to: "b" }, root) },
    { name: "explore", read: () => handleExplore({ names: ["a"] }, root) },
    { name: "node", read: () => handleNode({ name: "a" }, root) },
    { name: "audit", read: () => handleAudit({ no_index: true }) },
    { name: "context", read: () => handleContext({}) },
    { name: "validate", read: () => handleValidate({}) },
    { name: "impact", read: () => handleImpact({ target: "a" }) },
    {
      name: "affected",
      read: () => handleAffected({ paths: [ANCHOR] }, root),
    },
  ];

  for (const reader of readers) {
    it(`${reader.name} refuses a partial index with automatic indexing off`, async () => {
      init({ autoIndex: false });
      await writeScopedIndex();
      const result = await reader.read();
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/partial/i);
      expect(result.error).toContain("codemap --full");
      // `gate` reports its verdict in `status`; every other reader maps the
      // refusal to a client error (400), not a server fault.
      if (reader.name !== "gate") expect(result.status).toBe(400);
    });
  }

  it("impact upgrades and answers when automatic indexing is on", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    const result = await handleImpact({ target: SYMBOL });
    expect(result.ok).toBe(true);
    expect(coverageState()).toBe("full");
  }, 120_000);

  it("show by name answers from a partial index that covers the name", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    const partial = await handleShow({ name: SYMBOL }, root);
    expect(coverageState()).toBe("partial");
    await handleImpact({ target: SYMBOL });
    const full = await handleShow({ name: SYMBOL }, root);
    expect(coverageState()).toBe("full");
    if (!partial.ok || !full.ok) throw new Error("show failed");
    expect(partial.payload).toEqual(full.payload);
  }, 120_000);
});

describe("index guard — resources that read the index", () => {
  it.each([
    `codemap://symbols/${SYMBOL}`,
    `codemap://files/${encodeURIComponent(ANCHOR)}`,
  ])(
    "%s refuses a partial index with automatic indexing off",
    async (uri) => {
      init({ autoIndex: false });
      await writeScopedIndex();
      await expect(readResourceGuarded(uri)).rejects.toThrow(/partial/i);
      expect(coverageState()).toBe("partial");
    },
    120_000,
  );

  it("a symbol resource upgrades and answers when automatic indexing is on", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    const payload = await readResourceGuarded(`codemap://symbols/${SYMBOL}`);
    expect(payload).toBeDefined();
    expect(coverageState()).toBe("full");
  }, 120_000);

  it("static resources never touch the guard", async () => {
    init({ autoIndex: false });
    await writeScopedIndex();
    expect(await readResourceGuarded("codemap://schema")).toBeDefined();
    expect(coverageState()).toBe("partial");
  }, 120_000);
});

describe("index guard — the bypass", () => {
  it("answers through the guard when the caller proved its plan is covered", async () => {
    init({ autoIndex: false });
    await writeScopedIndex();
    let ran = false;
    const value = await withCompleteIndex(
      "codemap show",
      () => {
        ran = true;
        return "answered";
      },
      { allowPartial: true },
    );
    expect(value).toBe("answered");
    expect(ran).toBe(true);
    expect(coverageState()).toBe("partial");
  });

  it("refuses a partial index when the caller forbade writes", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    await expect(
      withCompleteIndex("codemap audit", () => "answered", {
        allowUpgrade: false,
      }),
    ).rejects.toThrow(/partial/i);
    expect(coverageState()).toBe("partial");
  });

  it("answers a full index without indexing again", async () => {
    init({ autoIndex: false });
    const db = openDb();
    await runCodemapIndex(db, { mode: "full", quiet: true });
    closeDb(db);
    const value = await withCompleteIndex("codemap show", () => "answered");
    expect(value).toBe("answered");
  });

  it("runs the answer after releasing the queue slot and the index lock", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    const stateDir = getCodemapConfig().stateDir;
    let acquired = false;
    await withCompleteIndex("codemap gate", () => {
      // A reader that indexes internally (`gate --base`'s worktree snapshot)
      // takes the lock from its own handle, so the upgrade must have released
      // it first — otherwise that reader would deadlock on the queue.
      const release = acquireIndexLock(stateDir);
      acquired = true;
      release();
      return undefined;
    });
    expect(acquired).toBe(true);
    expect(coverageState()).toBe("full");
  }, 120_000);

  it("still answers a scoped recipe run from a covering partial index", async () => {
    init({ autoIndex: true });
    const scope = buildRecipeScope("affected-tests", {
      changed_files: ANCHOR,
    });
    expect(scope).toBeDefined();
    const scoped = await readPreparedQuery(
      () => {
        const result = executeAffectedTests({
          root,
          changedPaths: [ANCHOR],
        });
        if (!result.ok) throw new Error(result.error);
        return result.rows;
      },
      { scope },
    );
    expect(scoped.length).toBeGreaterThan(0);
    expect(coverageState()).toBe("partial");

    // The same run with automatic indexing off is the bypass: its plan is
    // covered, so it answers from the partial index instead of refusing.
    const again = await readPreparedQuery(
      () => {
        const result = executeAffectedTests({
          root,
          changedPaths: [ANCHOR],
        });
        if (!result.ok) throw new Error(result.error);
        return result.rows;
      },
      { scope, noAutoIndex: true },
    );
    expect(again).toEqual(scoped);
  }, 120_000);
});

describe("index guard — unreadable index", () => {
  it("refuses instead of answering when the index file is damaged", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    // A file that exists but holds no SQLite database: the coverage read fails,
    // and a failed read says nothing about coverage — never "not partial".
    writeFileSync(getCodemapConfig().databasePath, "not a sqlite database");
    let ran = false;
    await expect(
      withCompleteIndex("codemap show", () => {
        ran = true;
        return "answered";
      }),
    ).rejects.toThrow(/could not read the index/i);
    expect(ran).toBe(false);
  });

  it("refuses when the index path cannot be opened at all", async () => {
    init({ autoIndex: false });
    const databasePath = getCodemapConfig().databasePath;
    rmSync(databasePath, { force: true });
    mkdirSync(databasePath);
    await expect(
      withCompleteIndex("codemap gate", () => "answered"),
    ).rejects.toThrow(/could not read the index/i);
  });

  it("propagates a coverage read failure instead of reporting full", () => {
    init({ autoIndex: false });
    const db = openDb();
    closeDb(db);
    expect(() => readIndexCoverage(db)).toThrow();
  });
});

describe("coverage union", () => {
  it("drops a previously covered file that no longer has indexed rows", async () => {
    init({ autoIndex: true });
    write("src/lib/dropped.ts", "export const dropped = 1;\n");
    await writeScopedIndex([ANCHOR, "src/lib/dropped.ts"]);
    expect(withDb((db) => readCoveredFiles(db))).toContain(
      "src/lib/dropped.ts",
    );

    // An unreadable file (or a parse failure) loses its rows in the write.
    withDb((db) =>
      db.run("DELETE FROM files WHERE path = ?", ["src/lib/dropped.ts"]),
    );
    withDb((db) =>
      markPartialCoverage(db, {
        anchors: [ANCHOR],
        files: [ANCHOR],
        includeSetFiles: 47,
      }),
    );
    const covered = withDb((db) => readCoveredFiles(db));
    expect(covered).toContain(ANCHOR);
    expect(covered).not.toContain("src/lib/dropped.ts");
  }, 60_000);
});

describe("interrupted scoped run", () => {
  it("leaves the index marked partial when a later phase throws", async () => {
    init({ autoIndex: false });
    const spy = spyOn(
      resolutionCoverage,
      "persistResolutionCoverage",
    ).mockImplementation(() => {
      throw new Error("injected: resolution coverage write failed");
    });
    try {
      await expect(writeScopedIndex()).rejects.toThrow(/injected/);
    } finally {
      spy.mockRestore();
    }

    // Rows were committed before the throw, so the index holds data — but not
    // the tree. An absent marker would read as `full` and let this answer.
    expect(coverageState()).toBe("partial");
    const read = await handleValidate({});
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toMatch(/partial/i);
  }, 120_000);
});

describe("extraction fingerprint", () => {
  it("records one on an index a scoped run created, so a moved input promotes", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    expect(withDb((db) => readIndexFingerprint(db))).toBeDefined();

    // A resolver input the extraction fingerprint covers moves; the next scoped
    // run must notice and rebuild instead of hash-skipping the stale edges.
    write("package.json", '{"imports":{"#lib/*":"./src/lib/*"}}\n');
    const promoted = await runScopedIndexFiles({
      files: [ANCHOR],
      anchors: [ANCHOR],
      includeSetFiles: 47,
      quiet: true,
    });
    expect(promoted.mode).toBe("full");
    expect(coverageState()).toBe("full");
  }, 120_000);
});

describe("stale importer edges", () => {
  it("reconciles an importer that stopped importing the anchor", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    write("package.json", "{}\n");
    write("src/lib/anchor.ts", "export const anchor = 1;\n");
    write(
      "src/__tests__/anchor.test.ts",
      'import { anchor } from "../lib/anchor";\nexpect(anchor).toBe(1);\n',
    );
    init({ autoIndex: true });

    const affected = () => {
      const result = executeAffectedTests({
        root,
        changedPaths: ["src/lib/anchor.ts"],
      });
      if (!result.ok) throw new Error(result.error);
      return (result.rows as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      );
    };
    const run = () =>
      readPreparedQuery((freshness) => freshness, {
        scope: buildRecipeScope("affected-tests", {
          changed_files: "src/lib/anchor.ts",
        }),
      });

    await run();
    expect(affected()).toEqual(["src/__tests__/anchor.test.ts"]);

    // The test drops the import; the disk plan for the next run excludes it,
    // so only a reconciliation of the indexed importers can drop its edge.
    write("src/__tests__/anchor.test.ts", "export const unrelated = 1;\n");
    await run();

    expect(affected()).toEqual([]);
    expect(
      withDb(
        (db) =>
          db
            .query<{ n: number }>(
              `SELECT count(*) AS n FROM dependencies WHERE from_path = ? AND to_path = ?`,
            )
            .get("src/__tests__/anchor.test.ts", "src/lib/anchor.ts")?.n,
      ),
    ).toBe(0);
  }, 180_000);
});

async function fullIndexSync(): Promise<void> {
  const db = openDb();
  try {
    await runCodemapIndex(db, { mode: "full", quiet: true });
  } finally {
    closeDb(db);
  }
}

describe("MCP transports", () => {
  async function callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; payload: any; blocks: string[] }> {
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "index-guard-test", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
      };
      const first = result.content?.[0];
      return {
        isError: result.isError === true,
        payload: first?.text === undefined ? undefined : JSON.parse(first.text),
        blocks: (result.content ?? []).flatMap((block) =>
          block.text === undefined ? [] : [block.text],
        ),
      };
    } finally {
      await server.close();
    }
  }

  it("refuses MCP affected on a partial index with automatic indexing off", async () => {
    init({ autoIndex: false });
    await writeScopedIndex();
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(true);
    expect(String(result.payload.error)).toMatch(/partial/i);
    expect(String(result.payload.error)).toContain("codemap --full");
    expect(String(result.payload.error)).toContain("autoIndex");
    expect(String(result.payload.error)).not.toContain("--no-auto-index");
  });

  it("extends the partial index for MCP affected when automatic indexing is on", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(false);
    expect(Array.isArray(result.payload)).toBe(true);
    expect(result.payload.length).toBeGreaterThan(0);
    expect(coverageState()).toBe("partial");
  }, 120_000);

  function affectedSummary(blocks: string[]): any {
    const block = blocks.find((text) =>
      text.startsWith("@codemap/affected_summary\n"),
    );
    return block === undefined
      ? undefined
      : JSON.parse(block.slice("@codemap/affected_summary\n".length));
  }

  it("answers MCP affected from a scoped index on an unindexed repo", async () => {
    init({ autoIndex: true });
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(false);
    expect(result.payload.length).toBeGreaterThan(0);
    expect(affectedSummary(result.blocks)?.coverage?.coverage).toBe("partial");
    expect(coverageState()).toBe("partial");

    await fullIndexSync();
    const full = executeAffectedTests({ root, changedPaths: [ANCHOR] });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(result.payload).toEqual(full.rows);
  }, 120_000);

  it("answers two concurrent MCP affected calls with the same rows and partial coverage", async () => {
    init({ autoIndex: true });
    const [first, second] = await Promise.all([
      callTool("affected", { paths: [ANCHOR] }),
      callTool("affected", { paths: [ANCHOR] }),
    ]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    expect(first.payload.length).toBeGreaterThan(0);
    expect(second.payload).toEqual(first.payload);
    expect(coverageState()).toBe("partial");
  }, 120_000);

  it("answers MCP affected from a covering partial index when automatic indexing is off", async () => {
    init({ autoIndex: true });
    const scoped = await callTool("affected", { paths: [ANCHOR] });
    expect(scoped.isError).toBe(false);

    init({ autoIndex: false });
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual(scoped.payload);
    expect(affectedSummary(result.blocks)?.coverage?.coverage).toBe("partial");
  }, 120_000);

  it("refreshes a stale full index for MCP affected", async () => {
    init({ autoIndex: true });
    await fullIndexSync();
    write(
      "src/__tests__/fresh-anchor.test.ts",
      'import { deeplyNested } from "../lib/complexity-fixture";\nexpect(deeplyNested(0)).toBe(0);\n',
    );
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(false);
    expect(
      (result.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toContain("src/__tests__/fresh-anchor.test.ts");
    expect(affectedSummary(result.blocks)?.coverage?.coverage).toBe("full");
  }, 120_000);

  it("answers MCP affected for a deleted file that is still imported", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", 'import { a } from "./a";\nexport const b = a;\n');
    write(
      "test/b.test.ts",
      'import { b } from "../src/b";\nimport { test } from "bun:test";\ntest("b", () => { b; });\n',
    );
    rmSync(join(root, "src", "a.ts"));
    init({ autoIndex: true });

    const result = await callTool("affected", { paths: ["src/a.ts"] });
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual([
      {
        test_path: "test/b.test.ts",
        impact_depth: 2,
        actions: [
          {
            type: "run-affected-tests",
            description:
              "Test file paths only — CI composes the exit policy and runner command.",
          },
        ],
      },
    ]);
    expect(affectedSummary(result.blocks)?.coverage?.coverage).toBe("partial");
  }, 120_000);

  it("honours test_glob_only over MCP affected", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    write("src/price.ts", "export const price = 1;\n");
    write(
      "test/price-contract.ts",
      'import { price } from "../src/price";\nimport { test } from "bun:test";\nexport function contract() { test("c", () => { price; }); }\n',
    );
    write(
      "test/price.test.ts",
      'import { contract } from "./price-contract";\ncontract();\n',
    );
    write(
      "test/price.test.mjs",
      'import { price } from "../src/price";\nimport { test } from "bun:test";\ntest("p", () => { price; });\n',
    );
    init({ autoIndex: true });

    const defaultsOnly = await callTool("affected", {
      paths: ["src/price.ts"],
      test_glob_only: true,
    });
    expect(defaultsOnly.isError).toBe(false);
    expect(
      (defaultsOnly.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toEqual(["test/price.test.mjs", "test/price.test.ts"]);

    const globOnly = await callTool("affected", {
      paths: ["src/price.ts"],
      test_glob: "*.test.ts",
      test_glob_only: true,
    });
    expect(globOnly.isError).toBe(false);
    expect(
      (globOnly.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toEqual(["test/price.test.ts"]);

    const byDefault = await callTool("affected", {
      paths: ["src/price.ts"],
      test_glob: "*.test.ts",
    });
    expect(byDefault.isError).toBe(false);
    expect(
      (byDefault.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toEqual([
      "test/price-contract.ts",
      "test/price.test.mjs",
      "test/price.test.ts",
    ]);
  }, 120_000);

  it("answers MCP affected for a deleted file reached through a tsconfig alias", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    rmSync(join(root, "test"), { recursive: true, force: true });
    rmSync(join(root, "tsconfig.json"), { force: true });
    write("package.json", "{}\n");
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@db": ["src/store/client.ts"] },
        },
      }),
    );
    write("src/store/client.ts", "export const client = 1;\n");
    write(
      "src/use-db.ts",
      'import { client } from "@db";\nexport const useDb = client;\n',
    );
    write(
      "test/use-db.test.ts",
      'import { useDb } from "../src/use-db";\nimport { test } from "bun:test";\ntest("u", () => { useDb; });\n',
    );
    rmSync(join(root, "src", "store", "client.ts"));
    init({ autoIndex: true });

    const result = await callTool("affected", {
      paths: ["src/store/client.ts"],
    });
    expect(result.isError).toBe(false);
    expect(
      (result.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toEqual(["test/use-db.test.ts"]);
  }, 120_000);

  it("selects a declared testReads test over MCP affected", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    write("src/price.ts", "export const price = 1;\n");
    write(
      "test/source-scan.test.ts",
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("no TODO", () => { expect(readFileSync("src/price.ts", "utf8")).not.toContain("TODO"); });\n',
    );
    initCodemap(
      resolveCodemapConfig(root, {
        autoIndex: true,
        testReads: [
          { test: "test/source-scan.test.ts", globs: ["src/**"] },
          { test: "test/missing.test.ts", globs: ["nope/**"] },
        ],
      }),
    );
    configureResolver(getProjectRoot(), getTsconfigPath());

    const result = await callTool("affected", { paths: ["src/price.ts"] });
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual([
      {
        test_path: "test/source-scan.test.ts",
        impact_depth: 1,
        actions: [
          {
            type: "run-affected-tests",
            description:
              "Test file paths only — CI composes the exit policy and runner command.",
          },
        ],
      },
    ]);
    const summary = affectedSummary(result.blocks);
    expect(summary?.coverage?.coverage).toBe("partial");
    expect(summary?.warnings).toHaveLength(2);
    expect(summary?.warnings?.[0]).toContain("test/missing.test.ts");
    // testReads warnings ride the general warning block, not graph_warning.
    expect(
      result.blocks.some(
        (text) =>
          text.startsWith("@codemap/warning\n") &&
          text.includes("testReads") &&
          text.includes("test/missing.test.ts"),
      ),
    ).toBe(true);
    expect(
      result.blocks.some(
        (text) =>
          text.startsWith("@codemap/graph_warning\n") &&
          text.includes("testReads"),
      ),
    ).toBe(false);

    // The same warnings arrive with an empty change set.
    const empty = await callTool("affected", { paths: [] });
    expect(empty.isError).toBe(false);
    expect(empty.payload).toEqual([]);
    expect(
      empty.blocks.some(
        (text) =>
          text.startsWith("@codemap/warning\n") &&
          text.includes("test/missing.test.ts"),
      ),
    ).toBe(true);
    expect(affectedSummary(empty.blocks)?.warnings?.length).toBeGreaterThan(0);
  }, 120_000);

  it("reports unresolved in the MCP summary for an unmappable bare specifier", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    rmSync(join(root, "test"), { recursive: true, force: true });
    write("src/gone.ts", "export const gone = 1;\n");
    write(
      "src/uses-gone.ts",
      'import { gone } from "./gone";\nexport const usesGone = gone;\n',
    );
    write(
      "test/uses-gone.test.ts",
      'import { usesGone } from "../src/uses-gone";\nimport { test } from "bun:test";\ntest("u", () => { usesGone; });\n',
    );
    write(
      "src/uses-missing.ts",
      'import { x } from "@missing/pkg";\nexport const usesMissing = x;\n',
    );
    rmSync(join(root, "src", "gone.ts"));
    init({ autoIndex: true });

    const result = await callTool("affected", { paths: ["src/gone.ts"] });
    expect(result.isError).toBe(false);
    expect(
      (result.payload as Array<{ test_path: string }>).map(
        (row) => row.test_path,
      ),
    ).toEqual(["test/uses-gone.test.ts"]);
    const summary = affectedSummary(result.blocks);
    expect(summary?.terminated_by).toBe("unresolved");
    expect(
      result.blocks.some(
        (text) =>
          text.includes("may be incomplete") && text.includes("@missing/pkg"),
      ),
    ).toBe(true);
  }, 120_000);

  it("finds the test over MCP when an own package entry is dist output", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    rmSync(join(root, "test"), { recursive: true, force: true });
    write(
      "package.json",
      JSON.stringify({ private: true, workspaces: ["packages/*"] }),
    );
    write(
      "packages/lib/package.json",
      JSON.stringify({ name: "@me/lib", main: "./dist/index.js" }),
    );
    write("packages/lib/src/index.ts", "export const hello = 1;\n");
    write("packages/lib/dist/index.js", "export const hello = 1;\n");
    write(
      "packages/app/package.json",
      JSON.stringify({
        name: "app",
        dependencies: { "@me/lib": "*" },
      }),
    );
    write(
      "packages/app/src/a.test.ts",
      'import { hello } from "@me/lib";\nimport { test } from "bun:test";\ntest("x", () => { hello; });\n',
    );
    init({ autoIndex: true });

    const result = await callTool("affected", {
      paths: ["packages/lib/src/index.ts"],
    });
    expect(result.isError).toBe(false);
    expect(result.payload).toMatchObject([
      {
        test_path: "packages/app/src/a.test.ts",
        package_fallback: "@me/lib (packages/app/src/a.test.ts)",
      },
    ]);
    expect(affectedSummary(result.blocks)?.terminated_by).toBe("exhausted");
    expect(
      result.blocks.some((text) => text.includes("may be incomplete")),
    ).toBe(false);
  }, 120_000);

  it("answers MCP affected for a path that does not exist", async () => {
    init({ autoIndex: true });
    const result = await callTool("affected", {
      paths: ["src/lib/nope.ts"],
    });
    expect(result.isError).toBe(false);
    expect(result.payload).toEqual([]);
  }, 120_000);

  it("answers MCP affected from changed_since on an unindexed repo", async () => {
    init({ autoIndex: true });
    execSync("git init", { cwd: root, stdio: "ignore" });
    execSync("git config user.email test@codemap.test", {
      cwd: root,
      stdio: "ignore",
    });
    execSync('git config user.name "Codemap Test"', {
      cwd: root,
      stdio: "ignore",
    });
    execSync("git config commit.gpgsign false", {
      cwd: root,
      stdio: "ignore",
    });
    execSync("git add -A", { cwd: root, stdio: "ignore" });
    execSync('git commit -m "initial"', { cwd: root, stdio: "ignore" });
    rmSync(join(root, ".codemap", "index.db"), { force: true });
    writeFileSync(join(root, ANCHOR), "// touched\n", { flag: "a" });

    const result = await callTool("affected", { changed_since: "HEAD" });
    expect(result.isError).toBe(false);
    expect(result.payload.length).toBeGreaterThan(0);
    expect(affectedSummary(result.blocks)?.coverage?.coverage).toBe("partial");
  }, 120_000);

  it("refuses MCP affected on a damaged index, also with an empty path list", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    writeFileSync(getCodemapConfig().databasePath, "not a sqlite database");

    const empty = await callTool("affected", { paths: [] });
    expect(empty.isError).toBe(true);
    expect(String(empty.payload.error)).toMatch(/could not read the index/i);
    expect(String(empty.payload.error)).toContain("codemap --full");

    const nonempty = await callTool("affected", { paths: [ANCHOR] });
    expect(nonempty.isError).toBe(true);
    expect(String(nonempty.payload.error)).toMatch(/could not read the index/i);
    expect(String(nonempty.payload.error)).toContain("codemap --full");
  }, 120_000);

  it("refuses MCP affected with no index and automatic indexing off", async () => {
    init({ autoIndex: false });
    const databasePath = getCodemapConfig().databasePath;
    rmSync(databasePath, { force: true });
    const result = await callTool("affected", { paths: [ANCHOR] });
    expect(result.isError).toBe(true);
    expect(String(result.payload.error)).toMatch(/no index/i);
    expect(String(result.payload.error)).toContain("autoIndex");
    expect(String(result.payload.error)).toContain("codemap --full");
    expect(existsSync(databasePath)).toBe(false);
  }, 120_000);

  it("refuses MCP show on a partial index with automatic indexing off", async () => {
    init({ autoIndex: false });
    await writeScopedIndex();
    const result = await callTool("show", { name: SYMBOL });
    expect(result.isError).toBe(true);
    expect(String(result.payload.error)).toMatch(/partial/i);
  });
});

describe("CLI transports", () => {
  const repoRoot = join(import.meta.dir, "..", "..");
  const indexTs = join(repoRoot, "src", "index.ts");
  let bunBin: string;

  beforeAll(() => {
    const found = Bun.which("bun");
    if (!found) throw new Error("index-guard.test: cannot locate Bun.");
    bunBin = found;
  });

  /** Run the CLI against the fixture copy with an `autoIndex` config file. */
  function configureAutoIndex(autoIndex: boolean): void {
    const stateDir = join(root, ".codemap");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({ autoIndex, gates: filesCapGate(3) }),
    );
  }

  async function runCli(
    args: string[],
    stdin?: string,
  ): Promise<{ exitCode: number; out: string; err: string }> {
    const proc = Bun.spawn([bunBin, indexTs, ...args], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      stdin: stdin === undefined ? "ignore" : "pipe",
      env: { ...process.env, CODEMAP_ROOT: root },
    });
    if (stdin !== undefined) proc.stdin?.write(stdin);
    proc.stdin?.end();
    const exitCode = await proc.exited;
    return {
      exitCode,
      out: await new Response(proc.stdout).text(),
      err: await new Response(proc.stderr).text(),
    };
  }

  function metaCoverage(): string | undefined {
    const path = join(root, ".codemap", "index.db");
    if (!existsSync(path)) return undefined;
    const db = new Database(path, { readonly: true });
    try {
      return db
        .query<{ value: string }, [string]>(
          "SELECT value FROM meta WHERE key = ?",
        )
        .get("index_coverage")?.value;
    } finally {
      db.close();
    }
  }

  it("refuses `codemap gate` on a partial index with automatic indexing off", async () => {
    // A scoped run leaves the index partial; the CLI then reads it.
    init({ autoIndex: true });
    await writeScopedIndex();
    configureAutoIndex(false);

    const result = await runCli(["gate", "--json"]);
    expect(result.exitCode).toBe(1);
    expect(`${result.out}${result.err}`).toMatch(/partial/i);
    expect(`${result.out}${result.err}`).toContain("codemap --full");
    expect(metaCoverage()).toBe("partial");
  }, 180_000);

  it("rebuilds for `codemap gate` when automatic indexing is on", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    configureAutoIndex(true);

    const result = await runCli(["gate", "--json"]);
    // Exit 1 is the gate's own verdict now, not a refusal.
    expect(result.exitCode).toBe(1);
    const envelope = JSON.parse(result.out) as {
      status: string;
      gates: Array<{ count: number }>;
    };
    expect(envelope.status).toBe("fail");
    expect(envelope.gates[0]?.count).toBeGreaterThan(3);
    expect(metaCoverage()).toBe("full");
  }, 180_000);

  it("refuses `codemap show` on a partial index with automatic indexing off", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    configureAutoIndex(false);

    const result = await runCli(["show", SYMBOL, "--json"]);
    expect(result.exitCode).toBe(1);
    expect(`${result.out}${result.err}`).toMatch(/partial/i);
  }, 180_000);

  it("rebuilds for `codemap impact` when automatic indexing is on", async () => {
    init({ autoIndex: true });
    await writeScopedIndex();
    configureAutoIndex(true);

    const result = await runCli(["impact", SYMBOL, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain(SYMBOL);
    expect(metaCoverage()).toBe("full");
  }, 180_000);

  it("answers `codemap affected --stdin` and refuses it with automatic indexing off", async () => {
    init({ autoIndex: true });
    const scoped = await runCli(
      ["affected", "--stdin", "--json"],
      `${ANCHOR}\n`,
    );
    expect(scoped.exitCode).toBe(0);
    expect(JSON.parse(scoped.out).length).toBeGreaterThan(0);

    configureAutoIndex(false);
    const refused = await runCli(
      ["affected", "--stdin", "--json"],
      "src/lib/cache.ts\n",
    );
    expect(refused.exitCode).toBe(1);
    expect(`${refused.out}${refused.err}`).toMatch(/partial/i);
    expect(`${refused.out}${refused.err}`).toContain("codemap --full");
  }, 240_000);
});
