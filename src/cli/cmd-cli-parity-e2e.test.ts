import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isolatedMinimalFixture } from "../test-helpers/minimal-fixture";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import {
  readResource,
  unknownFileResourceError,
} from "../application/resource-handlers";
import { resolveCodemapConfig } from "../config";
import { initCodemap } from "../runtime";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
const minimalRoot = isolatedMinimalFixture();
const partialRoot = isolatedMinimalFixture();
let bunBin: string | null = null;

async function runCli(
  args: string[],
  opts: {
    env?: Record<string, string>;
    stdin?: string;
  } = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  if (bunBin === null) {
    throw new Error(
      "cmd-cli-parity-e2e.test: bunBin not initialised by beforeAll.",
    );
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    env: { ...process.env, ...opts.env },
  });
  if (opts.stdin !== undefined) {
    const stdin = proc.stdin;
    if (stdin === undefined) {
      throw new Error(
        "cmd-cli-parity-e2e.test: expected pipe stdin on spawned process.",
      );
    }
    stdin.write(opts.stdin);
    stdin.end();
  }
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

beforeAll(async () => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-cli-parity-e2e.test: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
  const idx = await runCli(["--full"], { env: { CODEMAP_ROOT: minimalRoot } });
  expect(idx.exitCode).toBe(0);
}, 120_000);

describe("CLI parity e2e — fixtures/minimal", () => {
  it("query batch --stdin returns statement results", async () => {
    const r = await runCli(["query", "batch", "--stdin", "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
      stdin: '{"statements":["SELECT COUNT(*) AS n FROM files"]}',
    });
    expect(r.exitCode).toBe(0);
    expect(r.err).toBe("");
    const batch = JSON.parse(r.out) as Array<Array<{ n: number }>>;
    expect(Array.isArray(batch)).toBe(true);
    expect(batch[0]?.[0]?.n).toBeGreaterThan(0);
  });

  it("file returns the same JSON as codemap://files/{path}", async () => {
    const path = "src/utils/format.ts";
    const r = await runCli(["file", path, "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const fromCli = JSON.parse(r.out) as { path: string };
    const fromResource = JSON.parse(
      readResource(`codemap://files/${path}`)!.text,
    ) as { path: string };
    expect(fromCli).toEqual(fromResource);
    expect(fromCli.path).toBe(path);
  });

  it("file not indexed uses MCP-aligned error text", async () => {
    const path = "no/such.ts";
    const r = await runCli(["file", path, "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.out)).toEqual({
      error: unknownFileResourceError(path),
    });
  });

  it("symbols returns the same JSON as codemap://symbols/{name}", async () => {
    const r = await runCli(["symbols", "usePermissions", "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const fromCli = JSON.parse(r.out) as { matches: unknown[] };
    const fromResource = JSON.parse(
      readResource("codemap://symbols/usePermissions")!.text,
    ) as { matches: unknown[] };
    expect(fromCli).toEqual(fromResource);
    expect(fromCli.matches.length).toBeGreaterThan(0);
  });

  it("schema returns the same JSON as codemap://schema", async () => {
    const r = await runCli(["schema", "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const fromCli = JSON.parse(r.out) as unknown[];
    const fromResource = JSON.parse(readResource("codemap://schema")!.text);
    expect(fromCli).toEqual(fromResource);
    expect(fromCli.length).toBeGreaterThan(0);
  });

  it("trace returns a call-path envelope on success", async () => {
    const r = await runCli(
      [
        "trace",
        "--from",
        "epochMs",
        "--to",
        "nowIso",
        "--via",
        "calls",
        "--compact",
      ],
      { env: { CODEMAP_ROOT: minimalRoot } },
    );
    expect(r.exitCode).toBe(0);
    expect(r.err).toBe("");
    const payload = JSON.parse(r.out) as {
      from: string;
      to: string;
      path: unknown[];
    };
    expect(payload.from).toBe("epochMs");
    expect(payload.to).toBe("nowIso");
    expect(Array.isArray(payload.path)).toBe(true);
  });

  it("explore returns a neighborhood envelope on success", async () => {
    const r = await runCli(["explore", "usePermissions", "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    expect(r.err).toBe("");
    const payload = JSON.parse(r.out) as { names: string[]; rows: unknown[] };
    expect(payload.names).toEqual(["usePermissions"]);
    expect(Array.isArray(payload.rows)).toBe(true);
  });

  it("node returns center + neighborhood on success", async () => {
    const r = await runCli(["node", "usePermissions", "--compact"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    expect(r.err).toBe("");
    const payload = JSON.parse(r.out) as {
      center: { matches: unknown[] };
      neighborhood: unknown[];
    };
    expect(payload.center.matches.length).toBeGreaterThan(0);
    expect(Array.isArray(payload.neighborhood)).toBe(true);
  });

  it("returns a marked partial snippet for an oversized function", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-large-snippet-"));
    try {
      writeFileSync(
        join(root, "large.ts"),
        `export function enormous() {\n${"  console.log('a deliberately long line of source code');\n".repeat(800)}}\n`,
      );
      const env = { CODEMAP_ROOT: root };
      expect((await runCli(["--full"], { env })).exitCode).toBe(0);
      const result = await runCli(
        ["node", "enormous", "--include-snippets", "--compact"],
        { env },
      );
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.out) as {
        truncated: boolean;
        snippets: { source: string; source_truncated: boolean }[];
      };
      expect(payload.truncated).toBe(true);
      expect(payload.snippets[0]?.source.length).toBeGreaterThan(0);
      expect(payload.snippets[0]?.source_truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("context --include-snippets returns start_here with hub leaders", async () => {
    const r = await runCli(["context", "--include-snippets"], {
      env: { CODEMAP_ROOT: minimalRoot },
    });
    expect(r.exitCode).toBe(0);
    expect(r.err).toBe("");
    const payload = JSON.parse(r.out) as {
      start_here: { hub_leaders: unknown[] };
      index_freshness: { parse_error_files: number };
    };
    expect(payload.index_freshness.parse_error_files).toBe(0);
    expect(payload).not.toHaveProperty("hubs");
    expect(Array.isArray(payload.start_here.hub_leaders)).toBe(true);
    expect(payload.start_here.hub_leaders.length).toBeGreaterThan(0);
  });
});

describe("CLI parity e2e — partial index guard", () => {
  const anchor = "src/lib/complexity-fixture.ts";

  beforeAll(async () => {
    // A scoped `affected` run leaves a partial index behind.
    const scoped = await runCli(["affected", anchor, "--json"], {
      env: { CODEMAP_ROOT: partialRoot },
    });
    expect(scoped.exitCode).toBe(0);
    // Freeze it: every guarded read must refuse rather than rebuild.
    writeFileSync(
      join(partialRoot, ".codemap", "config.json"),
      '{"autoIndex": false}\n',
    );
  }, 180_000);

  it.each([
    ["file", anchor],
    ["symbols", "deeplyNested"],
  ])(
    "%s refuses a partial index with automatic indexing off",
    async (verb, arg) => {
      const r = await runCli([verb, arg, "--compact"], {
        env: { CODEMAP_ROOT: partialRoot },
      });
      expect(r.exitCode).toBe(1);
      // The verb answers the resource's JSON envelope, not an "unknown …"
      // miss that a partial index would otherwise produce.
      const payload = JSON.parse(r.out) as { error: string };
      expect(payload.error).toMatch(/partial/i);
      expect(payload.error).toContain("codemap --full");
    },
    120_000,
  );
});
