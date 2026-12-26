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

const badSymbolGate = {
  name: "bad symbols",
  sql: "SELECT name FROM symbols WHERE name = 'bad'",
  level: "error",
  max: 0,
  scope: "all",
};

function writeConfig(
  root: string,
  gates: unknown[],
  autoIndex?: boolean,
): void {
  writeFileSync(
    join(root, ".codemap", "config.json"),
    JSON.stringify({
      ...(autoIndex === undefined ? {} : { autoIndex }),
      gates,
    }),
  );
}

function makeRepo(source: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-gate-fresh-")));
  roots.push(root);
  mkdirSync(join(root, ".codemap"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  writeConfig(root, [badSymbolGate]);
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

  it("--no-auto-index warns for uncommitted edits without refreshing", async () => {
    const root = makeRepo("export function good() {}\n");
    expect((await runGate(root)).code).toBe(0);

    writeFileSync(
      join(root, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );
    const stale = await runGate(root, "--no-auto-index");
    expect(stale.code).toBe(0);
    expect(stale.err).toContain("unindexed change");
    expect(stale.err).not.toContain("Auto-indexed");
    expect(JSON.parse(stale.out).status).toBe("pass");

    const refreshed = await runGate(root);
    expect(refreshed.code).toBe(1);
    expect(JSON.parse(refreshed.out).status).toBe("fail");
  }, 120_000);

  it("refuses a missing index with --no-auto-index or autoIndex: false by name", async () => {
    const flagRoot = makeRepo("export function good() {}\n");
    const flag = await runGate(flagRoot, "--no-auto-index");
    expect(flag.code).toBe(1);
    const flagError = JSON.parse(flag.out).error as string;
    expect(flagError).toContain("codemap gate: no index");
    expect(flagError).toContain("codemap --full");
    expect(flagError).toContain("drop --no-auto-index");
    expect(existsSync(join(flagRoot, ".codemap", "index.db"))).toBe(false);

    writeFileSync(join(flagRoot, ".codemap", "index.db"), "");
    const empty = await runGate(flagRoot, "--no-auto-index");
    expect(empty.code).toBe(1);
    expect(JSON.parse(empty.out).error).toContain("codemap gate: no index");

    const configRoot = makeRepo("export function good() {}\n");
    writeConfig(configRoot, [badSymbolGate], false);
    const configured = await runGate(configRoot);
    expect(configured.code).toBe(1);
    const configError = JSON.parse(configured.out).error as string;
    expect(configError).toContain("codemap gate: no index");
    expect(configError).toContain("codemap --full");
    expect(configError).toContain("autoIndex");
    expect(existsSync(join(configRoot, ".codemap", "index.db"))).toBe(false);
  }, 120_000);

  it("does not warn when only the commit stamp moved after the content was indexed", async () => {
    const root = makeRepo("export function good() {}\n");
    expect((await runGate(root)).code).toBe(0);
    writeFileSync(
      join(root, "src", "app.ts"),
      "export function good() {}\nexport function extra() {}\n",
    );
    expect((await runGate(root)).code).toBe(0);
    git(root, "add", "src/app.ts");
    git(root, "commit", "-q", "-m", "extra");
    expect((await runGate(root)).code).toBe(0);

    const noAuto = await runGate(root, "--no-auto-index");
    expect(noAuto.code).toBe(0);
    expect(noAuto.err).not.toContain("Index was built at");
    expect(noAuto.err).not.toContain("stale");
  }, 120_000);

  it("does not index for --list, an empty gate list, or a scoped gate without --base", async () => {
    const root = makeRepo("export function good() {}\n");
    const indexed = join(root, ".codemap", "index.db");

    const listed = await runGate(root, "--list");
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out)).toEqual([
      { name: badSymbolGate.name, sql: badSymbolGate.sql },
    ]);
    expect(existsSync(indexed)).toBe(false);

    writeConfig(root, []);
    const empty = await runGate(root);
    expect(empty.code, empty.err).toBe(0);
    expect(JSON.parse(empty.out)).toEqual({
      status: "pass",
      generalWarning: `No gates are configured (looked in ${join(root, ".codemap", "config.ts")}, ${join(root, ".codemap", "config.js")}, ${join(root, ".codemap", "config.json")}). \`codemap gate --init\` shows gates to start with.`,
      gates: [],
    });
    expect(existsSync(indexed)).toBe(false);

    writeConfig(root, [{ ...badSymbolGate, scope: "introduced" }]);
    const noBase = await runGate(root);
    expect(noBase.code).toBe(1);
    expect(JSON.parse(noBase.out).error).toContain("requires --base");
    expect(existsSync(indexed)).toBe(false);
  }, 120_000);
});
