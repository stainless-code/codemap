import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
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

import { fixtureGitEnv } from "../test-helpers/git-env";

const repoRoot = join(import.meta.dir, "..", "..");
const entry = join(repoRoot, "src", "index.ts");
let bunBin: string;
const roots: string[] = [];

beforeAll(() => {
  const found = Bun.which("bun");
  if (!found) throw new Error("cmd-gate-fresh.test: needs bun.");
  bunBin = found;
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function git(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Gate Fresh Test",
      "-c",
      "user.email=gate-fresh@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, env: fixtureGitEnv(), encoding: "utf8" },
  ).trim();
}

function makeRepo(source: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-gate-fresh-")));
  roots.push(root);
  mkdirSync(join(root, ".codemap"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  writeFileSync(
    join(root, ".codemap", "config.json"),
    JSON.stringify({
      gates: [
        {
          name: "bad symbols",
          sql: "SELECT name FROM symbols WHERE name = 'bad'",
          level: "error",
          max: 0,
          scope: "all",
        },
      ],
    }),
  );
  writeFileSync(join(root, "src", "app.ts"), source);
  git(root, "init", "-q");
  git(root, "add", ".gitignore", "src/app.ts");
  git(root, "add", "-f", ".codemap/config.json");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

async function runGate(
  root: string,
  ...args: string[]
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(
    [bunBin, entry, "--root", root, "gate", "--json", ...args],
    {
      cwd: repoRoot,
      env: fixtureGitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

describe("codemap gate refreshes the index like query", () => {
  it("builds a missing index before evaluating", async () => {
    const root = makeRepo("export function good() {}\n");
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);

    const result = await runGate(root);
    expect(result.code).toBe(0);
    expect(result.err).toMatch(
      /^Auto-indexed \(full\) \d+ file\(s\) in \d+ms\.\n$/,
    );
    const payload = JSON.parse(result.out) as {
      status: string;
      gates: Array<{ status: string; count: number }>;
    };
    expect(payload.status).toBe("pass");
    expect(payload.gates[0]).toMatchObject({ status: "pass", count: 0 });
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(true);
  }, 120_000);

  it("refreshes an edited file before evaluating", async () => {
    const root = makeRepo("export function good() {}\n");
    expect((await runGate(root)).code).toBe(0);

    writeFileSync(
      join(root, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^Auto-indexed \(incremental\) 1 file\(s\) in \d+ms\.\n$/,
    );
    const payload = JSON.parse(result.out) as {
      status: string;
      gates: Array<{ status: string; count: number }>;
    };
    expect(payload.status).toBe("fail");
    expect(payload.gates[0]).toMatchObject({ status: "fail", count: 1 });
  }, 120_000);

  it("refreshes a switched branch and --no-auto-index reports the old index on stderr", async () => {
    const root = makeRepo("export function good() {}\n");
    const main = git(root, "branch", "--show-current");
    git(root, "checkout", "-q", "-b", "feature");
    writeFileSync(
      join(root, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );
    git(root, "add", "src/app.ts");
    git(root, "commit", "-q", "-m", "feature");
    git(root, "checkout", "-q", main);

    const mainResult = await runGate(root);
    expect(mainResult.code).toBe(0);
    expect(mainResult.err).toMatch(
      /^Auto-indexed \(full\) \d+ file\(s\) in \d+ms\.\n$/,
    );

    git(root, "checkout", "-q", "feature");
    const featureResult = await runGate(root);
    expect(featureResult.code).toBe(1);
    expect(featureResult.err).toMatch(
      /^Auto-indexed \(incremental\) 1 file\(s\) in \d+ms\.\n$/,
    );
    expect(JSON.parse(featureResult.out).status).toBe("fail");

    git(root, "checkout", "-q", main);
    const stale = await runGate(root, "--no-auto-index");
    expect(stale.code).toBe(1);
    expect(stale.err).toContain("run `codemap` to catch up");
    expect(stale.err).not.toContain("Auto-indexed");
    expect(JSON.parse(stale.out).status).toBe("fail");

    const refreshed = await runGate(root);
    expect(refreshed.code).toBe(0);
    expect(refreshed.err).toMatch(
      /^Auto-indexed \((full|incremental)\) \d+ file\(s\) in \d+ms\.\n$/,
    );
    expect(JSON.parse(refreshed.out).status).toBe("pass");
  }, 120_000);

  it("exits 1 with the reason when the refresh fails", async () => {
    const root = makeRepo("export function good() {}\n");
    writeFileSync(join(root, ".codemap", "index.db"), "not a sqlite file");
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.err).not.toContain("Auto-indexed");
    const payload = JSON.parse(result.out) as {
      error?: string;
      status?: string;
    };
    expect(payload.error).toMatch(/database|sqlite|malformed/i);
    expect(payload.status).toBeUndefined();
    expect(readFileSync(join(root, ".codemap", "index.db"), "utf8")).toBe(
      "not a sqlite file",
    );
  }, 120_000);
});
