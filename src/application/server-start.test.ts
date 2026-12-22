import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createSchema,
  META_FTS5_ENABLED_KEY,
  openDb,
  setMeta,
} from "../db";
import { configureResolver } from "../resolver";
import {
  getCodemapConfig,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
} from "../runtime";
import { handleRequest } from "./http-server";
import {
  acquireIndexLock,
  indexLockPath,
  isPidAlive,
  readIndexLock,
} from "./index-lock";
import { resolveMcpInitializeInstructions } from "./mcp-server";
import * as resolutionCoverage from "./resolution-coverage";
import { readResourceGuarded } from "./resource-handlers";
import { runCodemapIndex } from "./run-index";
import {
  _resetServerIndexingForTests,
  setFirstIndexRun,
  startServerIndexing,
  stopServerIndexing,
} from "./server-indexing";
import {
  handleAffected,
  handleAudit,
  handleContext,
  handleExplore,
  handleGate,
  handleImpact,
  handleNode,
  handleSaveBaseline,
  handleShow,
  handleSnippet,
  handleTrace,
  handleValidate,
  withPreparedQuery,
} from "./tool-handlers";

const CLI = join(import.meta.dir, "../index.ts");

let root: string;
let stateDir: string;
let releases: Array<() => void>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-server-start-"));
  stateDir = join(root, ".codemap");
  releases = [];
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "export function greet() {}\n");
  writeFileSync(
    join(root, "src/a.test.ts"),
    'import { greet } from "./a";\ngreet();\n',
  );
});

afterEach(async () => {
  for (const release of releases) release();
  await stopServerIndexing();
  _resetServerIndexingForTests();
  rmSync(root, { recursive: true, force: true });
});

function init(options: { autoIndex?: boolean } = {}): void {
  initCodemap(resolveCodemapConfig(root, options));
  configureResolver(getProjectRoot(), getTsconfigPath());
}

async function fullIndex(): Promise<void> {
  const db = openDb();
  try {
    await runCodemapIndex(db, { mode: "full", quiet: true });
  } finally {
    closeDb(db);
  }
}

/** An index as another version leaves it: other schema, and a row to find. */
async function writeOldIndex(): Promise<void> {
  await fullIndex();
  const db = openDb();
  db.run("UPDATE symbols SET name = 'oldName' WHERE name = 'greet'");
  setMeta(db, "schema_version", "40");
  closeDb(db);
}

function schemaVersion(): string {
  const db = openDb();
  try {
    return db
      .query<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'schema_version'",
      )
      .get()!.value;
  } finally {
    closeDb(db);
  }
}

/** Keep every index run waiting, as a long run in another process does. */
function holdIndexLock(): () => void {
  mkdirSync(stateDir, { recursive: true });
  const release = acquireIndexLock(stateDir);
  releases.push(release);
  return release;
}

async function startMcp(...flags: string[]) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "--root", root, "mcp", ...flags],
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  return { client, pid: transport.pid! };
}

function runCli(args: string[]) {
  const run = Bun.spawnSync([process.execPath, CLI, "--root", root, ...args]);
  return { code: run.exitCode, out: run.stdout.toString() };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(5);
  }
}

describe("codemap mcp while the first index run is going on", () => {
  it("answers initialize, the tool list and plain resources, then the waiting call", async () => {
    const release = holdIndexLock();
    const { client } = await startMcp();
    try {
      expect(client.getInstructions()).toContain("codemap");
      expect((await client.listTools()).tools.length).toBeGreaterThan(20);
      const rule = await client.readResource({ uri: "codemap://rule" });
      expect(rule.contents).toHaveLength(1);

      let answered = false;
      const call = client
        .callTool({ name: "show", arguments: { name: "greet" } })
        .finally(() => {
          answered = true;
        });
      await Bun.sleep(300);
      expect(answered).toBe(false);
      release();
      expect(JSON.stringify((await call).content)).toContain("src/a.ts");
    } finally {
      await client.close();
    }
  }, 60_000);

  it("stops the running rebuild when the client leaves, and leaves no lock", async () => {
    for (let i = 0; i < 1500; i++) {
      writeFileSync(
        join(root, `src/f${i}.ts`),
        `import { greet } from "./a";\nexport const v${i} = () => greet();\n`.repeat(
          4,
        ),
      );
    }
    const { client, pid } = await startMcp();
    const lock = indexLockPath(stateDir);
    const holder = () => readIndexLock(lock)?.pid ?? pid;
    await waitUntil(() => holder() !== pid);
    const child = holder();
    await client.close();
    await waitUntil(() => !isPidAlive(child) && !isPidAlive(pid));
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  it("answers while another process rebuilds the index again and again", async () => {
    const { client } = await startMcp();
    try {
      let rebuilding = true;
      const rebuilds = (async () => {
        for (let i = 0; i < 4; i++) {
          await Bun.spawn([process.execPath, CLI, "--root", root, "--full"], {
            stdout: "ignore",
            stderr: "ignore",
          }).exited;
        }
        rebuilding = false;
      })();
      const answers = new Set<string>();
      const ask = async (name: string, args: Record<string, unknown>) => {
        const reply = await client.callTool({ name, arguments: args });
        return (reply.content as Array<{ text: string }>)[0]!.text;
      };
      while (rebuilding) {
        const shown = JSON.parse(await ask("show", { name: "greet" }));
        answers.add(shown.matches?.[0]?.file_path ?? JSON.stringify(shown));
        const tests = JSON.parse(
          await ask("affected", { paths: ["src/a.ts"] }),
        );
        answers.add(tests[0]?.test_path ?? JSON.stringify(tests));
      }
      await rebuilds;
      expect([...answers].sort()).toEqual(["src/a.test.ts", "src/a.ts"]);
    } finally {
      await client.close();
    }
  }, 120_000);
});

describe("affected with automatic indexing off", () => {
  it("waits for the first index run before it says that there is no index", async () => {
    init({ autoIndex: false });
    startServerIndexing();
    setFirstIndexRun(Bun.sleep(100).then(fullIndex));
    expect(await handleAffected({ paths: ["src/a.ts"] }, root)).toMatchObject({
      ok: true,
      payload: [{ test_path: "src/a.test.ts" }],
    });
  });
});

describe("a call that waits too long", () => {
  it("says that the index is being built and how far it is", async () => {
    init();
    startServerIndexing(50);
    holdIndexLock();
    writeFileSync(
      indexLockPath(stateDir),
      JSON.stringify({
        ...readIndexLock(indexLockPath(stateDir)),
        files: { done: 250, total: 900 },
      }),
    );
    const result = await handleShow({ name: "greet" }, root);
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect((result as { error: string }).error).toMatch(
      /^The index is being built: 250 of 900 files after \d+ s\. Repeat the same call in a few seconds\.$/,
    );
  });

  it("never runs a write whose caller already got an answer", async () => {
    init();
    await fullIndex();
    startServerIndexing(50);
    const release = holdIndexLock();
    const result = await withPreparedQuery(() =>
      handleSaveBaseline({ name: "late", sql: "SELECT 1 AS n" }, root),
    );
    expect(result).toMatchObject({ ok: false, status: 503 });
    release();
    await withPreparedQuery(() => ({ ok: true, format: "json", payload: 1 }));
    const db = openDb();
    const saved = db.query("SELECT name FROM query_baselines").all();
    closeDb(db);
    expect(saved).toEqual([]);
  });

  it("answers HTTP 503 with Retry-After, and the tool list at once", async () => {
    init();
    startServerIndexing(50);
    holdIndexLock();
    const server = createServer((req, res) => {
      void handleRequest(req, res, {
        version: "0",
        root,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const path of ["/health", "/tools", "/resources"]) {
        expect((await fetch(url + path)).status).toBe(200);
      }
      const symbol = encodeURIComponent("codemap://symbols/greet");
      const calls = [
        await fetch(`${url}/tool/show`, {
          method: "POST",
          body: JSON.stringify({ name: "greet" }),
        }),
        await fetch(`${url}/tool/context`, { method: "POST", body: "{}" }),
        await fetch(`${url}/resources/${symbol}`),
      ];
      for (const reply of calls) {
        expect(reply.status).toBe(503);
        expect(Number(reply.headers.get("Retry-After"))).toBeGreaterThan(0);
        expect(await reply.text()).toContain("The index is being built");
      }
    } finally {
      server.close();
    }
  });

  it("reports why the rebuild in the child process failed", async () => {
    init();
    await fullIndex();
    const db = openDb();
    db.run("DROP TABLE jsdoc_tags");
    db.run("CREATE VIEW jsdoc_tags AS SELECT 1");
    setMeta(db, "schema_version", "40");
    closeDb(db);
    startServerIndexing();
    const result = await handleShow({ name: "greet" }, root);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain(
      "use DROP VIEW to delete view jsdoc_tags",
    );
    expect(schemaVersion()).toBe("40");
  }, 30_000);
});

describe("an index another version wrote", () => {
  const readers: Array<[string, () => Promise<unknown>]> = [
    ["gate", () => handleGate({})],
    ["show", () => handleShow({ name: "greet" }, root)],
    ["snippet", () => handleSnippet({ name: "greet" }, root)],
    ["trace", () => handleTrace({ from: "greet", to: "greet" }, root)],
    ["explore", () => handleExplore({ names: ["greet"] }, root)],
    ["node", () => handleNode({ name: "greet" }, root)],
    ["impact", () => handleImpact({ target: "greet" })],
    ["context", () => handleContext({})],
    ["validate", () => handleValidate({})],
    ["affected", () => handleAffected({ paths: ["src/a.ts"] }, root)],
    ["schema", () => readResourceGuarded("codemap://schema")],
    ["file", () => readResourceGuarded("codemap://files/src%2Fa.ts")],
    ["symbol", () => readResourceGuarded("codemap://symbols/greet")],
  ];

  it.each(readers)("%s rebuilds it before it answers", async (_, read) => {
    init();
    await writeOldIndex();
    await read();
    expect(schemaVersion()).not.toBe("40");
  });

  it.each([
    ...readers,
    ["audit", () => handleAudit({ no_index: true })] as const,
  ])("%s refuses it with automatic indexing off", async (_, read) => {
    init({ autoIndex: false });
    await writeOldIndex();
    const reply = await read().catch((error: Error) => ({
      error: error.message,
    }));
    expect(reply).toMatchObject({
      error: expect.stringContaining("codemap --full"),
    });
    expect(schemaVersion()).toBe("40");
  });

  it("refuses to answer from tables a first run has not filled yet", async () => {
    init({ autoIndex: false });
    const db = openDb();
    createSchema(db);
    setMeta(db, META_FTS5_ENABLED_KEY, "0");
    closeDb(db);
    expect(await handleShow({ name: "greet" }, root)).toMatchObject({
      ok: false,
      error: expect.stringContaining("not complete"),
    });
  });

  it("gives the general MCP instructions until there is a current one", async () => {
    init();
    await writeOldIndex();
    const general = await resolveMcpInitializeInstructions({});
    await fullIndex();
    const mapped = await resolveMcpInitializeInstructions({});
    expect(mapped.startsWith(general)).toBe(true);
    expect(mapped.length).toBeGreaterThan(general.length);
  });

  it("codemap show and codemap file read the rebuilt one", async () => {
    init();
    await writeOldIndex();
    const shown = runCli(["show", "greet", "--json"]);
    expect(JSON.parse(shown.out).matches[0].file_path).toBe("src/a.ts");
    await writeOldIndex();
    const file = runCli(["file", "src/a.ts"]);
    expect(JSON.parse(file.out).symbols[0].name).toBe("greet");
  }, 30_000);
});

describe("an index whose full run was killed by an earlier build", () => {
  async function writeHalfIndex(): Promise<void> {
    await fullIndex();
    const db = openDb();
    db.run(
      "DELETE FROM meta WHERE key IN ('index_coverage', 'index_fingerprint')",
    );
    db.run("DELETE FROM bindings");
    closeDb(db);
  }

  function countBindings(): number {
    const db = openDb();
    const row = db
      .query<{ n: number }>("SELECT count(*) AS n FROM bindings")
      .get()!;
    closeDb(db);
    return row.n;
  }

  it.each([
    ["show", () => handleShow({ name: "greet" }, root)],
    ["impact", () => handleImpact({ target: "greet" })],
    ["gate", () => handleGate({})],
  ] as const)("%s finishes it before it answers", async (_, read) => {
    init();
    await writeHalfIndex();
    expect((await read()).ok).toBe(true);
    expect(countBindings()).toBeGreaterThan(0);
  });

  it("query and affected refuse it with --no-auto-index", async () => {
    init();
    await writeHalfIndex();
    for (const args of [
      ["query", "--no-auto-index", "--json", "SELECT count(*) FROM bindings"],
      ["affected", "--no-auto-index", "--json", "src/a.ts"],
    ]) {
      const run = runCli(args);
      expect(run.code).toBe(1);
      expect(JSON.parse(run.out).error).toContain("codemap --full");
    }
    expect(countBindings()).toBe(0);
  }, 30_000);
});

describe("an interrupted rebuild", () => {
  it("leaves the previous index complete", async () => {
    init();
    await fullIndex();
    writeFileSync(join(root, "src/b.ts"), "export const later = 1;\n");
    const failure = spyOn(
      resolutionCoverage,
      "persistResolutionCoverage",
    ).mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      await expect(fullIndex()).rejects.toThrow("disk full");
    } finally {
      failure.mockRestore();
    }
    const db = openDb();
    const paths = db.query("SELECT path FROM files ORDER BY path").all();
    closeDb(db);
    expect(paths).toEqual([{ path: "src/a.test.ts" }, { path: "src/a.ts" }]);
  });

  it("shows other connections the previous index until it is complete", async () => {
    init();
    await fullIndex();
    writeFileSync(join(root, "src/b.ts"), "export const later = 1;\n");
    const seen: number[] = [];
    const countFiles = () => {
      const run = Bun.spawnSync([
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite"); console.log(new Database(process.argv[1], { readonly: true }).query("SELECT count(*) AS n FROM files").get().n)`,
        getCodemapConfig().databasePath,
      ]);
      seen.push(Number(run.stdout.toString()));
    };
    const { persistResolutionCoverage } = resolutionCoverage;
    const probe = spyOn(
      resolutionCoverage,
      "persistResolutionCoverage",
    ).mockImplementation((...args) => {
      countFiles();
      persistResolutionCoverage(...args);
    });
    try {
      await fullIndex();
    } finally {
      probe.mockRestore();
    }
    countFiles();
    expect(seen).toEqual([2, 3]);
  });
});

it("keeps the state directory free of a lock after a normal run", async () => {
  init();
  await fullIndex();
  expect(existsSync(indexLockPath(stateDir))).toBe(false);
  expect(readFileSync(getCodemapConfig().databasePath).length).toBeGreaterThan(
    0,
  );
});
