import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { handleRequest } from "../application/http-server";
import { createMcpServer } from "../application/mcp-server";
import { createReindexOnChange } from "../application/watcher";
import { resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { fixtureGitEnv } from "../test-helpers/git-env";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { canCreateSymlinks } from "../test/symlink-capable";

installCodemapTestTeardown();

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
const symlinkCapable = canCreateSymlinks();
let bunBin: string;
const roots: string[] = [];

beforeAll(() => {
  const found = Bun.which("bun");
  if (!found || !existsSync(indexTs)) {
    throw new Error("cmd-index-bounds.test: needs bun and src/index.ts.");
  }
  bunBin = found;
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `codemap-${name}-`));
  roots.push(root);
  return root;
}

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function writeStateConfig(root: string, config: Record<string, unknown>): void {
  const stateDir = join(root, ".codemap");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}

function git(root: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: fixtureGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
}

function initRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "T"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "init.defaultBranch", "main"]);
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

async function runCli(
  root: string,
  args: string[],
): Promise<{ exitCode: number; out: string; err: string }> {
  const proc = Bun.spawn(
    [bunBin, indexTs, "--root", root, "--state-dir", ".codemap", ...args],
    {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    },
  );
  const exitCode = await proc.exited;
  return {
    exitCode,
    out: await new Response(proc.stdout).text(),
    err: await new Response(proc.stderr).text(),
  };
}

function json<T = any>(result: {
  out: string;
  err: string;
  exitCode: number;
}): T {
  try {
    return JSON.parse(result.out) as T;
  } catch (error) {
    throw new Error(
      `expected JSON on stdout (rc ${result.exitCode}): ${result.out}\n${result.err}`,
      { cause: error },
    );
  }
}

function indexedPaths(root: string): string[] {
  const db = new Database(join(root, ".codemap", "index.db"), {
    readonly: true,
  });
  try {
    return (
      db.query("SELECT path FROM files ORDER BY path").all() as Array<{
        path: string;
      }>
    ).map((row) => row.path);
  } finally {
    db.close();
  }
}

function coverageState(root: string): string | undefined {
  return metaValue(root, "index_coverage");
}

function metaValue(root: string, key: string): string | undefined {
  const db = new Database(join(root, ".codemap", "index.db"), {
    readonly: true,
  });
  try {
    const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as {
      value: string;
    } | null;
    return row?.value;
  } finally {
    db.close();
  }
}

describe("index bounds — symlinks out of the project root", () => {
  it.skipIf(!symlinkCapable)(
    "incremental and --files skip a link that points outside on a new path",
    async () => {
      const root = project("bounds-inc");
      initRepo(root);
      write(root, "inside.js", "export const inside = 1;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);

      const outside = project("bounds-outside");
      const secret = join(outside, "secret.js");
      writeFileSync(
        secret,
        'export function SECRET_OUTSIDE() { return "TOPSECRET"; }\n',
        "utf8",
      );
      symlinkSync(secret, join(root, "link-secret.js"));

      const incremental = await runCli(root, []);
      expect(incremental.exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["inside.js"]);

      const show = await runCli(root, ["show", "SECRET_OUTSIDE", "--json"]);
      expect(show.exitCode).toBe(1);
      expect(show.out).not.toContain("line_start");
      expect(show.out).not.toContain("TOPSECRET");

      const snippet = await runCli(root, [
        "show",
        "SECRET_OUTSIDE",
        "--source",
        "--json",
      ]);
      expect(snippet.exitCode).toBe(1);
      expect(snippet.out).not.toContain("TOPSECRET");

      const file = await runCli(root, ["file", "link-secret.js", "--json"]);
      expect(file.exitCode).toBe(1);
      expect(file.out).not.toContain("SECRET_OUTSIDE");

      const files = await runCli(root, ["--files", "link-secret.js"]);
      expect(files.exitCode).toBe(0);
      expect(indexedPaths(root)).not.toContain("link-secret.js");

      const afterTargeted = await runCli(root, [
        "show",
        "SECRET_OUTSIDE",
        "--source",
        "--json",
      ]);
      expect(afterTargeted.exitCode).toBe(1);
      expect(afterTargeted.out).not.toContain("TOPSECRET");
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "removes old rows when an indexed file is replaced by a link out of the root",
    async () => {
      const root = project("bounds-replace");
      initRepo(root);
      write(root, "module.js", "export function OLD_SYMBOL() { return 1; }\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["module.js"]);

      const outside = project("bounds-replace-out");
      const secret = join(outside, "secret.js");
      writeFileSync(
        secret,
        'export function SECRET_OUTSIDE() { return "TOPSECRET"; }\n',
        "utf8",
      );
      unlinkSync(join(root, "module.js"));
      symlinkSync(secret, join(root, "module.js"));

      const incremental = await runCli(root, []);
      expect(incremental.exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual([]);

      const oldShow = await runCli(root, ["show", "OLD_SYMBOL", "--json"]);
      expect(oldShow.exitCode).toBe(1);
      const oldSnippet = await runCli(root, [
        "show",
        "OLD_SYMBOL",
        "--source",
        "--json",
      ]);
      expect(oldSnippet.exitCode).toBe(1);
      expect(oldSnippet.out).not.toContain("line_start");

      const outsideShow = await runCli(root, [
        "show",
        "SECRET_OUTSIDE",
        "--json",
      ]);
      expect(outsideShow.exitCode).toBe(1);
      expect(outsideShow.out).not.toContain("TOPSECRET");
      const outsideSnippet = await runCli(root, [
        "show",
        "SECRET_OUTSIDE",
        "--source",
        "--json",
      ]);
      expect(outsideSnippet.exitCode).toBe(1);
      expect(outsideSnippet.out).not.toContain("TOPSECRET");
      const file = await runCli(root, ["file", "module.js", "--json"]);
      expect(file.exitCode).toBe(1);
      expect(file.out).not.toContain("OLD_SYMBOL");
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "ignores a link retargeted outside and a link to a folder outside",
    async () => {
      const root = project("bounds-retarget");
      initRepo(root);
      write(root, "target.js", "export const target = 1;\n");
      symlinkSync(join(root, "target.js"), join(root, "link.js"));
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["target.js"]);

      const outside = project("bounds-retarget-out");
      write(
        outside,
        "secret.js",
        'export function SECRET_OUTSIDE() { return "TOPSECRET"; }\n',
      );
      unlinkSync(join(root, "link.js"));
      symlinkSync(join(outside, "secret.js"), join(root, "link.js"));
      symlinkSync(outside, join(root, "linked-folder"));

      const incremental = await runCli(root, []);
      expect(incremental.exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["target.js"]);

      const viaFolder = await runCli(root, [
        "--files",
        "linked-folder/secret.js",
      ]);
      expect(viaFolder.exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["target.js"]);

      const snippet = await runCli(root, [
        "show",
        "SECRET_OUTSIDE",
        "--source",
        "--json",
      ]);
      expect(snippet.exitCode).toBe(1);
      expect(snippet.out).not.toContain("TOPSECRET");
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "matches a full index for links that stay inside the project",
    async () => {
      const root = project("bounds-inside");
      initRepo(root);
      write(root, "real.js", "export const real = 1;\n");
      write(root, "folder/inside.js", "export const inside = 2;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      const full = indexedPaths(root);
      expect(full).toEqual(["folder/inside.js", "real.js"]);

      const second = project("bounds-inside-2");
      initRepo(second);
      write(second, "real.js", "export const real = 1;\n");
      write(second, "folder/inside.js", "export const inside = 2;\n");
      commitAll(second, "init");
      expect((await runCli(second, ["--full"])).exitCode).toBe(0);
      symlinkSync(join(second, "real.js"), join(second, "inlink.js"));
      symlinkSync(join(second, "folder"), join(second, "folder-link"));
      commitAll(second, "links");
      expect((await runCli(second, [])).exitCode).toBe(0);
      expect(indexedPaths(second)).toEqual(full);

      const viaLink = await runCli(second, [
        "--files",
        "inlink.js",
        "folder-link/inside.js",
        "missing/../inlink.js",
      ]);
      expect(viaLink.exitCode).toBe(0);
      expect(indexedPaths(second)).toEqual(full);
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "does not read a replaced file through its outside link in show --source",
    async () => {
      const root = project("bounds-reread");
      initRepo(root);
      write(root, "module.js", "export function OLD_SYMBOL() { return 1; }\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      writeStateConfig(root, { autoIndex: false });

      const outside = project("bounds-reread-out");
      const secret = join(outside, "secret.js");
      writeFileSync(
        secret,
        'export function OLD_SYMBOL() { return "TOPSECRET"; }\n',
        "utf8",
      );
      unlinkSync(join(root, "module.js"));
      symlinkSync(secret, join(root, "module.js"));

      const snippet = await runCli(root, [
        "show",
        "OLD_SYMBOL",
        "--source",
        "--json",
      ]);
      expect(snippet.exitCode).toBe(0);
      expect(snippet.out).not.toContain("TOPSECRET");
      expect(snippet.out).toContain('"missing":true');
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "watcher reindex requests ignore links out of the root",
    async () => {
      const root = project("bounds-watch");
      initRepo(root);
      write(root, "inside.js", "export const inside = 1;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);

      const outside = project("bounds-watch-out");
      write(
        outside,
        "secret.js",
        'export function SECRET_OUTSIDE() { return "TOPSECRET"; }\n',
      );
      symlinkSync(join(outside, "secret.js"), join(root, "link-secret.js"));
      write(root, "inside.js", "export function renewed() { return 2; }\n");

      initCodemap(resolveCodemapConfig(root, undefined));
      configureResolver(root, null);
      const onChange = createReindexOnChange({ quiet: true });
      await onChange(new Set(["link-secret.js", "inside.js"]));

      const show = await runCli(root, ["show", "SECRET_OUTSIDE", "--json"]);
      expect(show.out).not.toContain("TOPSECRET");
      const renewed = await runCli(root, ["show", "renewed", "--json"]);
      expect(renewed.exitCode).toBe(0);
      expect(renewed.out).toContain("renewed");
      expect(indexedPaths(root)).toEqual(["inside.js"]);
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "a tracked folder replaced by a link removes rows without a full rebuild",
    async () => {
      const root = project("bounds-folder-link");
      initRepo(root);
      write(root, "keep.js", "export const keep = 1;\n");
      write(
        root,
        "folder/tracked.js",
        "export function TRACKED() { return 1; }\n",
      );
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["folder/tracked.js", "keep.js"]);

      const outside = project("bounds-folder-link-out");
      write(
        outside,
        "folder/secret.js",
        "export function SECRET_OUTSIDE() { return 2; }\n",
      );
      rmSync(join(root, "folder"), { recursive: true, force: true });
      symlinkSync(join(outside, "folder"), join(root, "folder"));

      const first = await runCli(root, []);
      expect(first.exitCode).toBe(0);
      expect(first.out).not.toContain("doing full rebuild");
      expect(first.out).not.toContain("Full rebuild requested");
      expect(indexedPaths(root)).toEqual(["keep.js"]);

      const second = await runCli(root, []);
      expect(second.exitCode).toBe(0);
      expect(second.out).toContain("Index is up to date");
      expect(second.out).not.toContain("doing full rebuild");
      expect(indexedPaths(root)).toEqual(["keep.js"]);
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "skips a linked folder that every include pattern starts with",
    async () => {
      const root = project("bounds-linked-base");
      initRepo(root);
      writeStateConfig(root, { include: ["src/**/*.js"] });
      write(root, "src/a.js", "export const inside = 1;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["src/a.js"]);

      const outside = project("bounds-linked-base-out");
      write(outside, "a.js", "export const SECRET_OUTSIDE = 1;\n");
      rmSync(join(root, "src"), { recursive: true });
      symlinkSync(outside, join(root, "src"));

      for (const args of [[], [], ["--full"]]) {
        expect((await runCli(root, args)).exitCode).toBe(0);
        expect(indexedPaths(root)).toEqual([]);
      }
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "a backslash in a POSIX filename is not treated as a path separator",
    async () => {
      if (process.platform === "win32") return;
      const root = project("bounds-backslash");
      initRepo(root);
      write(root, "real.js", "export const real = 1;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);
      const outside = project("bounds-backslash-out");
      write(
        outside,
        "secret.js",
        "export function SECRET_OUTSIDE() { return 1; }\n",
      );
      symlinkSync(join(outside, "secret.js"), join(root, "a\\b.js"));

      const targeted = await runCli(root, ["--files", "a\\b.js"]);
      expect(targeted.exitCode).toBe(0);
      expect(indexedPaths(root)).toEqual(["real.js"]);
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "indexes and refreshes a project whose root path contains a symlink",
    async () => {
      const actual = project("bounds-linked-root-real");
      initRepo(actual);
      write(actual, "lib.js", "export function lib() { return 1; }\n");
      commitAll(actual, "init");
      const parent = project("bounds-linked-root-parent");
      const linkedRoot = join(parent, "project");
      symlinkSync(actual, linkedRoot);

      expect((await runCli(linkedRoot, ["--full"])).exitCode).toBe(0);
      expect(indexedPaths(linkedRoot)).toEqual(["lib.js"]);

      write(actual, "lib.js", "export function lib() { return 2; }\n");
      expect((await runCli(linkedRoot, [])).exitCode).toBe(0);
      const query = await runCli(linkedRoot, [
        "query",
        "--no-auto-index",
        "--json",
        "SELECT name FROM symbols WHERE name = 'lib'",
      ]);
      expect(query.exitCode).toBe(0);
      expect(JSON.parse(query.out)).toEqual([{ name: "lib" }]);
    },
    120_000,
  );

  it.skipIf(!symlinkCapable)(
    "MCP and HTTP do not expose an outside link's symbol or FTS text",
    async () => {
      const root = project("bounds-mcp");
      initRepo(root);
      writeStateConfig(root, { fts5: true });
      write(root, "inside.js", "export const inside = 1;\n");
      commitAll(root, "init");
      expect((await runCli(root, ["--full"])).exitCode).toBe(0);

      const outside = project("bounds-mcp-out");
      write(
        outside,
        "secret.js",
        'export function SECRET_OUTSIDE() { return "TOPSECRET"; }\n',
      );
      symlinkSync(join(outside, "secret.js"), join(root, "link-secret.js"));
      expect((await runCli(root, [])).exitCode).toBe(0);

      initCodemap(resolveCodemapConfig(root, undefined));
      const server = createMcpServer({ version: "0.0.0-test", root });
      const client = new Client({ name: "test-client", version: "0.0.0" });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const parse = (result: unknown): any => {
        const content = (result as { content?: Array<{ text?: string }> })
          .content;
        return JSON.parse(content?.[0]?.text ?? "null");
      };
      try {
        const snippet = parse(
          await client.callTool({
            name: "show",
            arguments: { name: "SECRET_OUTSIDE", source: true },
          }),
        );
        expect(snippet.matches ?? []).toEqual([]);
        expect(JSON.stringify(snippet)).not.toContain("TOPSECRET");

        const fts = parse(
          await client.callTool({
            name: "show",
            arguments: { query: "TOPSECRET", with_fts: true },
          }),
        );
        expect(fts.matches ?? []).toEqual([]);
        expect(JSON.stringify(fts)).not.toContain("TOPSECRET");
      } finally {
        await server.close();
      }

      const httpServer: Server = createServer((req, res) => {
        void handleRequest(req, res, {
          version: "0.0.0-test",
          root,
          host: "127.0.0.1",
          port: 0,
          token: undefined,
        }).catch((err: unknown) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: String(err) }));
        });
      });
      await new Promise<void>((resolve) =>
        httpServer.listen(0, "127.0.0.1", resolve),
      );
      const addr = httpServer.address();
      if (typeof addr !== "object" || addr === null) {
        throw new Error("expected AddressInfo");
      }
      try {
        const response = await fetch(
          `http://127.0.0.1:${addr.port}/tool/show`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "SECRET_OUTSIDE", source: true }),
          },
        );
        const body = (await response.json()) as {
          matches?: unknown[];
        };
        expect(response.status).toBe(200);
        expect(body.matches ?? []).toEqual([]);
        expect(JSON.stringify(body)).not.toContain("TOPSECRET");
      } finally {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    },
    120_000,
  );
});

describe("index bounds — --files coverage", () => {
  const filesRepo = async (name: string): Promise<string> => {
    const root = project(name);
    initRepo(root);
    write(root, "lib.js", "export const value = 42;\n");
    write(
      root,
      "index.js",
      "import { value } from './lib.js';\nexport function helper() { return value; }\n",
    );
    commitAll(root, "init");
    return root;
  };

  it("starts a fresh index as partial and whole-tree readers rebuild it", async () => {
    const root = await filesRepo("files-fresh");
    const built = await runCli(root, ["--files", "lib.js"]);
    expect(built.exitCode).toBe(0);
    expect(coverageState(root)).toBe("partial");
    expect(indexedPaths(root)).toEqual(["lib.js"]);

    const impact = await runCli(root, ["impact", "helper", "--json"]);
    expect(impact.exitCode).toBe(0);
    expect(impact.out).toContain("helper");
    expect(coverageState(root)).toBe("full");
    expect(indexedPaths(root)).toEqual(["index.js", "lib.js"]);
  }, 120_000);

  it("refuses whole-tree reads of a fresh --files index when auto-index is off", async () => {
    const root = await filesRepo("files-fresh-off");
    writeStateConfig(root, {
      autoIndex: false,
      gates: [
        {
          name: "no fan-in",
          recipe: "fan-in",
          max: 0,
          level: "error",
        },
      ],
    });
    const built = await runCli(root, ["--files", "lib.js"]);
    expect(built.exitCode).toBe(0);
    expect(coverageState(root)).toBe("partial");

    const gate = await runCli(root, ["gate", "--json"]);
    expect(gate.exitCode).toBe(1);
    const gatePayload = json(gate) as { error?: string; status?: string };
    expect(gatePayload.error).toMatch(/partial/i);
    expect(gatePayload.error).toContain("codemap --full");
    expect(gatePayload.status).not.toBe("pass");

    const show = await runCli(root, ["show", "helper", "--json"]);
    expect(show.exitCode).toBe(1);
    expect(show.out).toMatch(/partial/i);
    expect(show.out).toContain("codemap --full");
    expect(show.out).not.toContain("no symbol named");
  }, 120_000);

  it("keeps a full index full and a partial index partial across --files runs", async () => {
    const root = await filesRepo("files-stays-full");
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    expect(coverageState(root)).toBe("full");
    expect((await runCli(root, ["--files", "lib.js"])).exitCode).toBe(0);
    expect(coverageState(root)).toBe("full");
    expect(indexedPaths(root)).toEqual(["index.js", "lib.js"]);
    const show = await runCli(root, ["show", "helper", "--json"]);
    expect(show.exitCode).toBe(0);

    const partialRoot = await filesRepo("files-stays-partial");
    expect((await runCli(partialRoot, ["--files", "lib.js"])).exitCode).toBe(0);
    expect(coverageState(partialRoot)).toBe("partial");
    expect((await runCli(partialRoot, ["--files", "index.js"])).exitCode).toBe(
      0,
    );
    expect(coverageState(partialRoot)).toBe("partial");

    const db = new Database(join(partialRoot, ".codemap", "index.db"), {
      readonly: true,
    });
    try {
      const files = db
        .query("SELECT value FROM meta WHERE key = 'index_coverage_files'")
        .get() as { value: string };
      expect(JSON.parse(files.value).sort()).toEqual(["index.js", "lib.js"]);
    } finally {
      db.close();
    }
  }, 120_000);

  it("normalizes --files paths before comparing or storing them", async () => {
    const root = await filesRepo("files-normalize");
    const built = await runCli(root, ["--files", "./lib.js", "sub/../lib.js"]);
    expect(built.exitCode).toBe(0);
    expect(indexedPaths(root)).toEqual(["lib.js"]);
    expect(JSON.parse(metaValue(root, "index_coverage_files") ?? "[]")).toEqual(
      ["lib.js"],
    );
    expect(metaValue(root, "index_coverage_include_set")).toBe("2");
  }, 120_000);

  it("normalizes a rejected --files spelling before removing its old row", async () => {
    if (!symlinkCapable) return;
    const root = await filesRepo("files-normalize-link");
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    const outside = project("files-normalize-link-out");
    write(
      outside,
      "secret.js",
      "export function SECRET_OUTSIDE() { return 1; }\n",
    );
    unlinkSync(join(root, "lib.js"));
    symlinkSync(join(outside, "secret.js"), join(root, "lib.js"));
    const built = await runCli(root, ["--files", "./lib.js"]);
    expect(built.exitCode).toBe(0);
    expect(indexedPaths(root)).toEqual(["index.js"]);
  }, 120_000);

  it("recounts the include set when a partial index grows", async () => {
    const root = await filesRepo("files-recount");
    expect((await runCli(root, ["--files", "lib.js"])).exitCode).toBe(0);
    write(root, "extra.js", "export const extra = 1;\n");
    expect((await runCli(root, ["--files", "extra.js"])).exitCode).toBe(0);
    expect(coverageState(root)).toBe("partial");
    expect(metaValue(root, "index_coverage_include_set")).toBe("3");
    expect(
      JSON.parse(metaValue(root, "index_coverage_files") ?? "[]").sort(),
    ).toEqual(["extra.js", "lib.js"]);

    write(root, "watched.js", "export const watched = 1;\n");
    initCodemap(resolveCodemapConfig(root, undefined));
    configureResolver(root, null);
    const onChange = createReindexOnChange({ quiet: true });
    await onChange(new Set(["watched.js"]));
    expect(coverageState(root)).toBe("partial");
    expect(metaValue(root, "index_coverage_include_set")).toBe("4");
    expect(
      JSON.parse(metaValue(root, "index_coverage_files") ?? "[]").sort(),
    ).toEqual(["extra.js", "lib.js", "watched.js"]);
  }, 120_000);

  it("a plain run completes a partial --files index", async () => {
    const root = await filesRepo("files-plain-completes");
    expect((await runCli(root, ["--files", "lib.js"])).exitCode).toBe(0);
    expect(coverageState(root)).toBe("partial");
    expect(indexedPaths(root)).toEqual(["lib.js"]);

    const plain = await runCli(root, []);
    expect(plain.exitCode).toBe(0);
    expect(coverageState(root)).toBe("full");
    expect(indexedPaths(root)).toEqual(["index.js", "lib.js"]);
    const show = await runCli(root, ["show", "helper", "--json"]);
    expect(show.exitCode).toBe(0);
    expect(show.out).toContain("helper");
  }, 120_000);
});

describe("index bounds — two base indexes at once and print-plan", () => {
  it("runs two concurrent changes --base commands on a cold cache", async () => {
    const root = project("bounds-base");
    initRepo(root);
    write(root, "a.js", "export const a = 1;\n");
    commitAll(root, "one");
    write(root, "b.js", "export const b = 2;\n");
    commitAll(root, "two");
    write(root, "c.js", "export const c = 3;\n");
    commitAll(root, "three");
    expect((await runCli(root, ["--full"])).exitCode).toBe(0);
    rmSync(join(root, ".codemap", "audit-cache"), {
      recursive: true,
      force: true,
    });

    const [first, second] = await Promise.all([
      runCli(root, ["changes", "--base", "HEAD~2", "--json"]),
      runCli(root, ["changes", "--base", "HEAD~2", "--json"]),
    ]);
    for (const result of [first, second]) {
      expect(result.exitCode).toBe(0);
      expect(result.err).not.toContain("Index already running");
      expect(json(result)).toMatchObject({
        declarations: { changed: 0, added: 2, removed: 0 },
      });
    }
  }, 120_000);

  it("--print-plan writes nothing on a project without an index", async () => {
    const root = project("bounds-plan");
    write(root, "lib.js", "export const value = 1;\n");
    const result = await runCli(root, [
      "query",
      "--recipe",
      "find-references",
      "--params",
      "name=zzz",
      "--print-plan",
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(json(result)).toEqual({
      anchor: "symbol",
      mode: "scoped",
      files: [],
    });
    expect(existsSync(join(root, ".codemap"))).toBe(false);
  }, 120_000);
});
