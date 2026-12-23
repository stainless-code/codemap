import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../application/mcp-server";
import { resolveCodemapConfig } from "../config";
import { SCHEMA_VERSION } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

const indexTs = join(import.meta.dir, "..", "index.ts");
const helperSource = "export function helper(): number {\n  return 1;\n}\n";
const entrySource =
  'import { helper } from "./helper";\n\nexport const value = helper();\n';
const applyDryRun = [
  "apply",
  "rename-preview",
  "--params",
  "old=helper,new=worker",
  "--dry-run",
  "--json",
];
const renameDryRun = ["rename", "helper", "worker", "--dry-run", "--json"];
const roots: string[] = [];
let bunBin = "";

installCodemapTestTeardown();

beforeAll(() => {
  bunBin = Bun.which("bun") ?? "";
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-apply-old-index.test: cannot locate Bun or ${indexTs}`,
    );
  }
});

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

async function runCli(
  root: string,
  args: string[],
): Promise<{ exitCode: number; out: string; err: string }> {
  const proc = Bun.spawn([bunBin, indexTs, "--root", root, ...args], {
    cwd: join(import.meta.dir, "..", ".."),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const exitCode = await proc.exited;
  return {
    exitCode,
    out: await new Response(proc.stdout).text(),
    err: await new Response(proc.stderr).text(),
  };
}

function dbPath(root: string): string {
  return join(root, ".codemap", "index.db");
}

function withDb<T>(root: string, read: (db: Database) => T): T {
  const db = new Database(dbPath(root));
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function makeOldVersion(root: string): void {
  withDb(root, (db) =>
    db.run("UPDATE meta SET value = '40' WHERE key = 'schema_version'"),
  );
}

function removeWalFiles(root: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    rmSync(`${dbPath(root)}${suffix}`, { force: true });
  }
}

function schemaVersion(root: string): string | undefined {
  return withDb(
    root,
    (db) =>
      (
        db
          .query("SELECT value FROM meta WHERE key = 'schema_version'")
          .get() as { value: string } | null
      )?.value,
  );
}

function hasColumn(root: string, table: string, column: string): boolean {
  return withDb(root, (db) =>
    db
      .query(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .some((row) => (row as { name: string }).name === column),
  );
}

function expectDryRunPayload(text: string): void {
  const payload = JSON.parse(text) as {
    mode: string;
    applied: boolean;
    conflicts: unknown[];
    summary: { rows: number };
  };
  expect(payload).toMatchObject({
    mode: "dry-run",
    applied: false,
    conflicts: [],
  });
  expect(payload.summary.rows).toBeGreaterThan(0);
}

function expectSourcesUnchanged(root: string): void {
  expect(readFileSync(join(root, "src", "helper.ts"), "utf8")).toBe(
    helperSource,
  );
  expect(readFileSync(join(root, "src", "entry.ts"), "utf8")).toBe(entrySource);
}

async function indexedProject(name: string): Promise<string> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `codemap-${name}-`)));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "helper.ts"), helperSource);
  writeFileSync(join(root, "src", "entry.ts"), entrySource);
  writeFileSync(join(root, "package.json"), "{}\n");
  const built = await runCli(root, ["--full"]);
  expect(built.exitCode, built.err).toBe(0);
  return root;
}

describe("apply and rename on an older index", () => {
  it("apply refreshes an older schema version and stays a dry run", async () => {
    const root = await indexedProject("apply-old-version");
    makeOldVersion(root);
    removeWalFiles(root);
    const result = await runCli(root, applyDryRun);
    expect(result.exitCode, result.err).toBe(0);
    expectDryRunPayload(result.out);
    expect(schemaVersion(root)).toBe(String(SCHEMA_VERSION));
    expectSourcesUnchanged(root);
  });

  it("rename refreshes a current-version index with a missing column", async () => {
    const root = await indexedProject("rename-missing-column");
    withDb(root, (db) =>
      db.run("ALTER TABLE import_specifiers DROP COLUMN imported_line"),
    );
    const result = await runCli(root, renameDryRun);
    expect(result.exitCode, result.err).toBe(0);
    expectDryRunPayload(result.out);
    expect(hasColumn(root, "import_specifiers", "imported_line")).toBe(true);
    expectSourcesUnchanged(root);
  });

  it("stops with the codemap --full message when automatic indexing is off", async () => {
    const root = await indexedProject("apply-no-auto-index");
    makeOldVersion(root);
    writeFileSync(
      join(root, ".codemap", "config.json"),
      JSON.stringify({ autoIndex: false }),
    );
    const result = await runCli(root, applyDryRun);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out)).toEqual({
      error: "The index is from an older build. Run `codemap --full`.",
    });
    expect(schemaVersion(root)).toBe("40");
    expectSourcesUnchanged(root);
  });

  it("applies a plain diff without building an index", async () => {
    const root = await indexedProject("diff-no-index");
    rmSync(join(root, ".codemap"), { recursive: true, force: true });
    const diff = join(root, "change.diff");
    writeFileSync(
      diff,
      "--- a/src/helper.ts\n+++ b/src/helper.ts\n@@ -1,3 +1,3 @@\n export function helper(): number {\n-  return 1;\n+  return 2;\n }\n",
    );
    const result = await runCli(root, [
      "apply",
      "--diff-input",
      diff,
      "--yes",
      "--json",
    ]);
    expect(result.exitCode, result.err).toBe(0);
    expect(readFileSync(join(root, "src", "helper.ts"), "utf8")).toContain(
      "return 2;",
    );
    expect(existsSync(dbPath(root))).toBe(false);
  });

  it("refreshes an older index through the MCP apply tool", async () => {
    const root = await indexedProject("mcp-old-version");
    makeOldVersion(root);
    removeWalFiles(root);
    initCodemap(resolveCodemapConfig(root, undefined));
    configureResolver(root, null);
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "apply-old-index", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const result = await client.callTool({
        name: "apply",
        arguments: {
          recipe: "rename-preview",
          params: { old: "helper", new: "worker" },
          dry_run: true,
        },
      });
      expect(result.isError).not.toBe(true);
      const content = result.content as Array<{ text?: string }>;
      expectDryRunPayload(content[0]?.text ?? "");
      expect(schemaVersion(root)).toBe(String(SCHEMA_VERSION));
      expectSourcesUnchanged(root);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
