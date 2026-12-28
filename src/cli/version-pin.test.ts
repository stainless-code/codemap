import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { initGitRepository } from "../test-helpers/git-repo";
import { removeTree } from "../test-helpers/remove-tree";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
const distEntry = join(repoRoot, "dist", "index.mjs");
const nodeBin = Bun.which("node") ?? "";
const realVersion = (
  JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  }
).version;
const pinVersion = "9.9.9";
let bunBin = "";
const tmpDirs: string[] = [];
const procs: { kill: (signal?: string) => void }[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const p of procs.splice(0)) {
    try {
      p.kill("SIGKILL");
    } catch {}
  }
  for (const dir of tmpDirs.splice(0)) await removeTree(dir);
});

beforeAll(() => {
  bunBin = Bun.which("bun") ?? "";
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error("version-pin.test: bun or src/index.ts not found");
  }
});

function platformFile(version: string) {
  const goos = process.platform === "win32" ? "windows" : process.platform;
  const goarch = process.arch === "x64" ? "amd64" : process.arch;
  if (goos === "windows") {
    return {
      file: `codemap_${version}_windows_amd64.zip`,
      binary: "codemap.cmd",
    };
  }
  return {
    file: `codemap_${version}_${goos}_${goarch}.tar.gz`,
    binary: "codemap",
  };
}

const fakeEntry = `
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
if (process.env.FAKE_HELD_FOLDER === "1" && import.meta.url.includes("/.stage-")) {
  const held = new URL("../../../held/", import.meta.url);
  mkdirSync(held);
  writeFileSync(new URL("file", held), "");
  chmodSync(held, 0o555);
}
const guarded = process.env.CODEMAP_PIN_RESOLVED !== undefined;
if (guarded) delete process.env.CODEMAP_PIN_RESOLVED;
const v = "${pinVersion}";
const a = process.argv.slice(2);
if (a[0] === "--version" || a[0] === "-V" || a[0] === "version") {
  if (process.env.FAKE_READ_PIN === "1" && !guarded) {
    try { console.log(readFileSync(".codemap/version", "utf8").trim().replace(/^v/, "")); process.exit(0); } catch {}
  }
  console.log(v); process.exit(0);
}
if (a[0] === "__grandchild") {
  const r = spawnSync(process.env.FAKE_GRANDCHILD_BUN, [process.env.FAKE_GRANDCHILD_ENTRY, "--version"], { encoding: "utf8", env: process.env });
  console.log("grandchild:" + (r.stdout ?? "").trim());
  process.exit(r.status ?? 1);
}
if (a[0] === "__exit") { console.log("fake-" + v + " exit:" + a[1] + " env:" + process.env.MARKER + " args:" + a.join(" ")); process.exit(Number(a[1] ?? 7)); }
if (a[0] === "__root") { console.log(process.env.CODEMAP_ROOT); process.exit(0); }
if (a[0] === "__cat") { console.log("fake-" + v + " env:" + process.env.MARKER); process.stdin.pipe(process.stdout); }
else if (a[0] === "mcp") {
  let ints = 0;
  process.on("SIGINT", () => { ints++; if (process.env.FAKE_INT_FILE) { try { appendFileSync(process.env.FAKE_INT_FILE, String(ints) + "\\n"); } catch {} } console.log("ints:" + ints); setTimeout(() => process.exit(42), 100); });
  process.on("SIGTERM", () => { if (process.env.FAKE_MARKER_FILE) { try { writeFileSync(process.env.FAKE_MARKER_FILE, "term\\n"); } catch {} } process.exit(42); });
  setInterval(() => {}, 1000);
  console.log("fake-" + v + " mcp-ready");
} else console.log("fake-" + v + " " + a.join(" "));
`;

const fakeEntryNoisy = `
console.error("line one");
console.error("line two");
console.error("line three");
process.exit(3);
`;
function writeFakeInstall(
  dir: string,
  opts: { bogusInterpreter?: boolean; noisyVersionFail?: boolean } = {},
): void {
  mkdirSync(join(dir, "lib", "runtime"), { recursive: true });
  mkdirSync(join(dir, "lib", "dist"), { recursive: true });
  const nodePath = join(
    dir,
    "lib",
    "runtime",
    process.platform === "win32" ? "node.exe" : "node",
  );
  if (process.platform === "win32") {
    copyFileSync(process.execPath, nodePath);
  } else {
    writeFileSync(
      nodePath,
      opts.bogusInterpreter
        ? "#!/nonexistent/codemap-test-interp\nexit 1\n"
        : `#!/bin/sh\nexec "${bunBin}" "$@"\n`,
    );
    chmodSync(nodePath, 0o755);
  }
  writeFileSync(
    join(dir, "lib", "dist", "index.mjs"),
    opts.noisyVersionFail ? fakeEntryNoisy : fakeEntry,
  );
  const launcher = process.platform === "win32" ? "codemap.cmd" : "codemap";
  writeFileSync(
    join(dir, launcher),
    process.platform === "win32"
      ? '@"%~dp0lib\\runtime\\node.exe" "%~dp0lib\\dist\\index.mjs" %*\r\n'
      : '#!/bin/sh\nexec "$(dirname "$0")/lib/runtime/node" "$(dirname "$0")/lib/dist/index.mjs" "$@"\n',
  );
  if (process.platform !== "win32") chmodSync(join(dir, launcher), 0o755);
}

function makeReleaseDir(
  opts: {
    badChecksum?: boolean;
    extraMember?: boolean;
    bogusInterpreter?: boolean;
    noisyVersionFail?: boolean;
    corruptArchive?: boolean;
    backslashMember?: boolean;
  } = {},
): string {
  const release = tmp("codemap-pin-release-");
  const stage = tmp("codemap-pin-stage-");
  writeFakeInstall(stage, opts);
  writeFileSync(join(stage, "LICENSE"), "MIT\n");
  writeFileSync(join(stage, "README.md"), "codemap\n");
  const { file, binary } = platformFile(pinVersion);
  const members = [binary, "LICENSE", "README.md", "lib"];
  if (opts.extraMember) {
    writeFileSync(join(stage, "evil.txt"), "evil\n");
    members.push("evil.txt");
  }
  if (opts.backslashMember) {
    writeFileSync(join(stage, "lib", "back\\slash.txt"), "evil\n");
  }
  const archivePath = join(release, file);
  if (process.platform === "win32") {
    const tarExe = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "tar.exe",
    );
    execFileSync(tarExe, [
      "-a",
      "-c",
      "-f",
      archivePath,
      "-C",
      stage,
      ...members,
    ]);
  } else {
    execFileSync("tar", ["-czf", archivePath, "-C", stage, ...members]);
  }
  if (opts.corruptArchive)
    writeFileSync(archivePath, "not a tar archive at all");
  const hash = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  const shown = opts.badChecksum ? "0".repeat(64) : hash;
  writeFileSync(join(release, "checksums.txt"), `${shown}  ${file}\n`);
  return release;
}

const serverScript = `
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const [dir, delayMs, logPath] = process.argv.slice(2);
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const name = url.pathname.split("/").pop() ?? "";
    appendFileSync(logPath, name + "\\n");
    if (Number(delayMs) > 0) await Bun.sleep(Number(delayMs));
    const path = join(dir, name);
    if (!name || !existsSync(path)) return new Response("not found", { status: 404 });
    return new Response(Bun.file(path));
  },
});
console.log("PORT " + server.port);
`;

async function startServer(releaseDir: string, delayMs = 0) {
  const logPath = join(tmp("codemap-pin-log-"), "requests.log");
  writeFileSync(logPath, "");
  const scriptPath = join(tmp("codemap-pin-srv-"), "server.ts");
  writeFileSync(scriptPath, serverScript);
  const proc = Bun.spawn(
    [bunBin, scriptPath, releaseDir, String(delayMs), logPath],
    { stdout: "pipe", stderr: "pipe" },
  );
  procs.push(proc as unknown as { kill: (signal?: string) => void });
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (!buf.includes("PORT ")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("fake release server exited early");
    buf += decoder.decode(value);
  }
  const port = Number(/PORT (\d+)/.exec(buf)?.[1]);
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => proc.kill("SIGKILL"),
    requests: () => readFileSync(logPath, "utf8"),
  };
}

function cacheEnv(dir: string): Record<string, string> {
  return process.platform === "win32"
    ? { LOCALAPPDATA: dir }
    : { XDG_CACHE_HOME: dir };
}
function cliEnv(overrides: Record<string, string>): Record<string, string> {
  const drop = new Set([
    "XDG_CACHE_HOME",
    "LOCALAPPDATA",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "node_use_env_proxy",
  ]);
  const entries = Object.entries(process.env).filter(
    ([k, v]) => v !== undefined && !k.startsWith("CODEMAP_") && !drop.has(k),
  );
  const fallback = cacheEnv(tmp("codemap-pin-default-cache-"));
  return {
    ...Object.fromEntries(entries),
    MARKER: "pin-env",
    ...fallback,
    ...overrides,
  };
}

async function runCli(
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    entry?: string;
    runner?: string;
  },
) {
  const proc = Bun.spawn(
    [opts.runner ?? bunBin, opts.entry ?? indexTs, ...args],
    {
      cwd: opts.cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.stdin === undefined ? "ignore" : "pipe",
      env: opts.env,
    },
  );
  if (opts.stdin !== undefined) {
    proc.stdin?.write(opts.stdin);
    proc.stdin?.end();
  }
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

function makeProject(pinContent: string | null): string {
  const project = tmp("codemap-pin-project-");
  if (pinContent !== null) {
    mkdirSync(join(project, ".codemap"), { recursive: true });
    writeFileSync(join(project, ".codemap", "version"), pinContent);
  }
  return project;
}

function platformCacheKey(): string {
  const goos = process.platform === "win32" ? "windows" : process.platform;
  const goarch = process.arch === "x64" ? "amd64" : process.arch;
  return `${goos}-${goarch}`;
}

function platformVersionsDir(cacheHome: string): string {
  return join(cacheHome, "codemap", "versions", platformCacheKey());
}

function seedCache(cacheHome: string, version: string): void {
  writeFakeInstall(join(platformVersionsDir(cacheHome), version));
}

function cacheLeftovers(cacheHome: string): string[] {
  const dir = platformVersionsDir(cacheHome);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(
    (n) => n.startsWith(".stage-") || n.startsWith(".download-"),
  );
}
function failureLines(err: string): string[] {
  return err
    .trim()
    .split("\n")
    .filter((l) => !l.includes("downloading it once"));
}
function cacheEntryPath(cacheHome: string, version: string): string {
  return join(
    platformVersionsDir(cacheHome),
    version,
    "lib",
    "dist",
    "index.mjs",
  );
}

async function startMcp(opts: { cwd: string; env: Record<string, string> }) {
  const proc = Bun.spawn([bunBin, indexTs, "mcp"], {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: opts.env,
  });
  procs.push(proc as unknown as { kill: (signal?: string) => void });
  let buf = "";
  let resolveReady!: (value: string) => void;
  const readyP = new Promise<string>((resolveReady_) => {
    resolveReady = resolveReady_;
  });
  const pump = (async () => {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value);
      if (buf.includes("mcp-ready")) resolveReady(buf);
    }
  })();
  await Promise.race([readyP, pump]);
  if (!buf.includes("mcp-ready")) {
    throw new Error("pinned mcp never became ready");
  }
  return {
    ready: buf,
    output: () => buf,
    kill: async (signal: "SIGTERM" | "SIGINT" = "SIGTERM") => {
      proc.kill(signal);
      return proc.exited;
    },
    stderr: () => new Response(proc.stderr).text(),
  };
}

function writeShim(entryDir: string): string {
  mkdirSync(entryDir, { recursive: true });
  const entry = join(entryDir, "index.mjs");
  const mainTs = join(repoRoot, "src", "cli", "main.ts");
  writeFileSync(
    entry,
    `import { main } from "${pathToFileURL(mainTs).href}";\nawait main();\n`,
  );
  return entry;
}

const posixIt = process.platform === "win32" ? it.skip : it;

describe("codemap version pin", () => {
  it("no pin and same-version pin run this version", async () => {
    const cache = tmp("codemap-pin-cache-");
    const env = cliEnv({ ...cacheEnv(cache) });
    for (const pin of [null, `  v${realVersion}\n`]) {
      const res = await runCli(["--version"], {
        cwd: makeProject(pin),
        env,
      });
      expect(res.exitCode, res.err).toBe(0);
      expect(res.out.trim()).toBe(realVersion);
    }
  }, 30000);

  it("bad pin files exit 1 and name the file", async () => {
    const env = cliEnv(cacheEnv(tmp("codemap-pin-cache-")));
    for (const content of [
      "^1.2.3",
      "latest",
      "9.9.9\n8.8.8",
      "../9.9.9",
      "V9.9.9",
      "",
    ]) {
      const project = makeProject(content);
      const res = await runCli(["--version"], { cwd: project, env });
      expect(res.exitCode, res.err).toBe(1);
      expect(res.err).toContain(join(project, ".codemap", "version"));
      expect(res.out).toBe("");
    }
  }, 60000);

  it("cached pinned version gets same args, env, stdin and exit code", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const env = cliEnv({
      ...cacheEnv(cache),
      CODEMAP_DOWNLOAD_URL: "http://127.0.0.1:1",
    });
    const version = await runCli(["--version"], { cwd: project, env });
    expect(version.exitCode, version.err).toBe(0);
    expect(version.out.trim()).toBe(pinVersion);
    const exit = await runCli(["__exit", "7"], { cwd: project, env });
    expect(exit.exitCode, exit.err).toBe(7);
    expect(exit.out).toContain("fake-9.9.9");
    expect(exit.out).toContain("env:pin-env");
    const special = ["%auth%", "^x$", "a&b", "with space", '"quoted"'];
    const specialRun = await runCli(["__exit", "3", ...special], {
      cwd: project,
      env,
    });
    expect(specialRun.exitCode, specialRun.err).toBe(3);
    for (const arg of special) expect(specialRun.out).toContain(arg);
    const cat = await runCli(["__cat"], {
      cwd: project,
      env,
      stdin: "hello-pin\n",
    });
    expect(cat.exitCode, cat.err).toBe(0);
    expect(cat.out).toContain("hello-pin");
  }, 60000);

  it("finds the pin via --state-dir and CODEMAP_ROOT", async () => {
    const project = makeProject(null);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const stateDir = join(project, "custom-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "version"), pinVersion);
    const byFlag = await runCli(["--state-dir", stateDir, "--version"], {
      cwd: project,
      env: cliEnv({ ...cacheEnv(cache) }),
    });
    expect(byFlag.exitCode, byFlag.err).toBe(0);
    expect(byFlag.out).toContain(`fake-${pinVersion}`);

    mkdirSync(join(project, ".codemap"), { recursive: true });
    writeFileSync(join(project, ".codemap", "version"), pinVersion);
    const byRoot = await runCli(["--version"], {
      cwd: tmp("codemap-pin-elsewhere-"),
      env: cliEnv({ ...cacheEnv(cache), CODEMAP_ROOT: project }),
    });
    expect(byRoot.exitCode, byRoot.err).toBe(0);
    expect(byRoot.out.trim()).toBe(pinVersion);
  }, 60000);

  it("project node_modules install runs itself despite a different pin", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const entry = writeShim(
      join(project, "node_modules", "@stainless-code", "codemap", "dist"),
    );
    const res = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({ ...cacheEnv(cache) }),
      entry,
    });
    expect(res.exitCode, res.err).toBe(0);
    expect(res.out.trim(), `root=${project} entry=${entry}`).toBe(realVersion);
  }, 30000);

  it("hoisted node_modules above the root runs itself; a global-style install does not", async () => {
    const mono = tmp("codemap-pin-mono-");
    const pkg = join(mono, "packages", "a");
    mkdirSync(join(pkg, ".codemap"), { recursive: true });
    writeFileSync(join(pkg, ".codemap", "version"), pinVersion);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const env = cliEnv({ ...cacheEnv(cache) });
    const hoisted = writeShim(
      join(mono, "node_modules", "@stainless-code", "codemap", "dist"),
    );
    const hoistedRun = await runCli(["--version"], {
      cwd: pkg,
      env,
      entry: hoisted,
    });
    expect(hoistedRun.exitCode, hoistedRun.err).toBe(0);
    expect(hoistedRun.out.trim(), `root=${pkg} entry=${hoisted}`).toBe(
      realVersion,
    );

    const globalDir = tmp("codemap-pin-global-");
    const globalEntry = writeShim(
      join(
        globalDir,
        "lib",
        "node_modules",
        "@stainless-code",
        "codemap",
        "dist",
      ),
    );
    const globalRun = await runCli(["--version"], {
      cwd: pkg,
      env,
      entry: globalEntry,
    });
    expect(globalRun.exitCode, globalRun.err).toBe(0);
    expect(globalRun.out.trim()).toBe(pinVersion);
  }, 60000);

  it.skipIf(process.platform !== "win32")(
    "node_modules entry differing only in case runs itself (win32)",
    async () => {
      const project = makeProject(pinVersion);
      const cache = tmp("codemap-pin-cache-");
      seedCache(cache, pinVersion);
      const entry = writeShim(
        join(project, "node_modules", "@stainless-code", "codemap", "dist"),
      );
      const altRoot = project.toUpperCase();
      const altEntry = entry.toUpperCase();
      expect(altRoot === project, `root=${altRoot} entry=${altEntry}`).toBe(
        false,
      );
      const res = await runCli(["--version"], {
        cwd: altRoot,
        env: cliEnv(cacheEnv(cache)),
        entry: altEntry,
      });
      expect(
        res.exitCode,
        `root=${altRoot} entry=${altEntry} err=${res.err}`,
      ).toBe(0);
      expect(res.out.trim(), `root=${altRoot} entry=${altEntry}`).toBe(
        realVersion,
      );
    },
    30000,
  );

  posixIt(
    "root reached through a symlink runs itself",
    async () => {
      const project = makeProject(pinVersion);
      const cache = tmp("codemap-pin-cache-");
      seedCache(cache, pinVersion);
      writeShim(
        join(project, "node_modules", "@stainless-code", "codemap", "dist"),
      );
      const alias = join(tmp("codemap-pin-alias-"), "link");
      symlinkSync(project, alias, "dir");
      const aliasEntry = join(
        alias,
        "node_modules",
        "@stainless-code",
        "codemap",
        "dist",
        "index.mjs",
      );
      const res = await runCli(["--root", alias, "--version"], {
        cwd: tmp("codemap-pin-elsewhere-"),
        env: cliEnv(cacheEnv(cache)),
        entry: aliasEntry,
      });
      expect(
        res.exitCode,
        `root=${alias} entry=${aliasEntry} err=${res.err}`,
      ).toBe(0);
      expect(res.out.trim(), `root=${alias} entry=${aliasEntry}`).toBe(
        realVersion,
      );
    },
    30000,
  );

  it("fetches a missing pinned version once, then needs no network", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    const seededVersions = platformVersionsDir(cache);
    mkdirSync(join(seededVersions, ".stage-old"), { recursive: true });
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    utimesSync(join(seededVersions, ".stage-old"), twoDaysAgo, twoDaysAgo);
    mkdirSync(join(seededVersions, ".stage-fresh"), { recursive: true });
    const stopped = Bun.spawn(["git", "--version"], { stdout: "ignore" });
    await stopped.exited;
    const orphan = join(seededVersions, `.stage-${stopped.pid}`);
    mkdirSync(orphan);
    const server = await startServer(makeReleaseDir());
    const env = cliEnv({
      ...cacheEnv(cache),
      CODEMAP_DOWNLOAD_URL: server.url,
    });
    const first = await runCli(["--version"], { cwd: project, env });
    expect(first.exitCode, first.err).toBe(0);
    expect(first.out.trim()).toBe(pinVersion);
    expect(first.err).toContain(
      `codemap: this project pins ${pinVersion}; downloading it once…`,
    );
    expect(server.requests()).toContain(platformFile(pinVersion).file);
    expect(existsSync(join(seededVersions, ".stage-old"))).toBe(false);
    expect(existsSync(join(seededVersions, ".stage-fresh"))).toBe(true);
    expect(existsSync(orphan)).toBe(false);
    expect(cacheLeftovers(cache)).toEqual([".stage-fresh"]);
    expect(cacheEntryPath(cache, pinVersion)).toContain(platformCacheKey());
    expect(existsSync(join(cache, "codemap", "versions", pinVersion))).toBe(
      false,
    );
    server.stop();
    const second = await runCli(["--version"], { cwd: project, env });
    expect(second.exitCode, second.err).toBe(0);
    expect(second.out.trim()).toBe(pinVersion);
    expect(second.err).not.toContain("downloading");
  }, 60000);

  it("two starts at once both run the fetched version", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir(), 400);
    const env = cliEnv({
      ...cacheEnv(cache),
      CODEMAP_DOWNLOAD_URL: server.url,
    });
    const [a, b] = await Promise.all([
      runCli(["--version"], { cwd: project, env }),
      runCli(["--version"], { cwd: project, env }),
    ]);
    server.stop();
    for (const res of [a, b]) {
      expect(res.exitCode, res.err).toBe(0);
      expect(res.out.trim()).toBe(pinVersion);
    }
    expect(existsSync(cacheEntryPath(cache, pinVersion))).toBe(true);
  }, 60000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a temporary folder that can't be removed stops nothing",
    async () => {
      const cache = tmp("codemap-pin-cache-");
      const server = await startServer(makeReleaseDir());
      const { exitCode, out, err } = await runCli(["--version"], {
        cwd: makeProject(pinVersion),
        env: cliEnv({
          ...cacheEnv(cache),
          CODEMAP_DOWNLOAD_URL: server.url,
          FAKE_HELD_FOLDER: "1",
        }),
      });
      server.stop();
      const [stage] = cacheLeftovers(cache);
      chmodSync(join(platformVersionsDir(cache), stage!, "held"), 0o755);
      expect(exitCode, err).toBe(0);
      expect(out.trim()).toBe(pinVersion);
    },
    60000,
  );

  it("wrong checksum and missing archive exit 1 with no fallback", async () => {
    const badCache = tmp("codemap-pin-cache-");
    const badServer = await startServer(makeReleaseDir({ badChecksum: true }));
    const bad = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(badCache),
        CODEMAP_DOWNLOAD_URL: badServer.url,
      }),
    });
    badServer.stop();
    expect(bad.exitCode, bad.err).toBe(1);
    expect(bad.err).toContain("checksum");
    expect(bad.out).toBe("");
    expect(existsSync(cacheEntryPath(badCache, pinVersion))).toBe(false);
    expect(cacheLeftovers(badCache)).toEqual([]);

    const emptyCache = tmp("codemap-pin-cache-");
    const emptyServer = await startServer(tmp("codemap-pin-release-"));
    const missing = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(emptyCache),
        CODEMAP_DOWNLOAD_URL: emptyServer.url,
      }),
    });
    emptyServer.stop();
    expect(missing.exitCode, missing.err).toBe(1);
    expect(missing.err).toContain(`pins ${pinVersion}`);
    expect(missing.err).toContain(
      `npm i -D @stainless-code/codemap@${pinVersion}`,
    );
    expect(missing.out).toBe("");
    expect(cacheLeftovers(emptyCache)).toEqual([]);

    const memberCache = tmp("codemap-pin-cache-");
    const memberServer = await startServer(
      makeReleaseDir({ extraMember: true }),
    );
    const member = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(memberCache),
        CODEMAP_DOWNLOAD_URL: memberServer.url,
      }),
    });
    memberServer.stop();
    expect(member.exitCode, member.err).toBe(1);
    expect(member.err).toContain("unexpected");
    expect(existsSync(cacheEntryPath(memberCache, pinVersion))).toBe(false);
    expect(cacheLeftovers(memberCache)).toEqual([]);

    const slowCache = tmp("codemap-pin-cache-");
    const slowServer = await startServer(makeReleaseDir(), 2000);
    const slow = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(slowCache),
        CODEMAP_DOWNLOAD_URL: slowServer.url,
        CODEMAP_DOWNLOAD_TIMEOUT_MS: "300",
      }),
    });
    slowServer.stop();
    expect(slow.exitCode, slow.err).toBe(1);
    expect(slow.err).toContain("timed out");
    expect(slow.err).toContain("CODEMAP_DOWNLOAD_TIMEOUT_MS");
    expect(slow.out).toBe("");
    expect(cacheLeftovers(slowCache)).toEqual([]);

    if (process.platform !== "win32") {
      const muslCache = tmp("codemap-pin-cache-");
      const muslServer = await startServer(
        makeReleaseDir({ bogusInterpreter: true }),
      );
      const musl = await runCli(["--version"], {
        cwd: makeProject(pinVersion),
        env: cliEnv({
          ...cacheEnv(muslCache),
          CODEMAP_DOWNLOAD_URL: muslServer.url,
        }),
      });
      muslServer.stop();
      expect(musl.exitCode, musl.err).toBe(1);
      if (process.platform === "linux") {
        expect(musl.err).toContain("glibc");
      }
      expect(musl.out).toBe("");
      expect(existsSync(cacheEntryPath(muslCache, pinVersion))).toBe(false);
      expect(cacheLeftovers(muslCache)).toEqual([]);
    }

    const corruptCache = tmp("codemap-pin-cache-");
    const corruptServer = await startServer(
      makeReleaseDir({ corruptArchive: true }),
    );
    const corrupt = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(corruptCache),
        CODEMAP_DOWNLOAD_URL: corruptServer.url,
      }),
    });
    corruptServer.stop();
    expect(corrupt.exitCode, corrupt.err).toBe(1);
    expect(failureLines(corrupt.err)).toHaveLength(1);
    expect(cacheLeftovers(corruptCache)).toEqual([]);

    const noisyCache = tmp("codemap-pin-cache-");
    const noisyServer = await startServer(
      makeReleaseDir({ noisyVersionFail: true }),
    );
    const noisy = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(noisyCache),
        CODEMAP_DOWNLOAD_URL: noisyServer.url,
      }),
    });
    noisyServer.stop();
    expect(noisy.exitCode, noisy.err).toBe(1);
    expect(noisy.err).toContain("line one");
    expect(failureLines(noisy.err)).toHaveLength(1);
    expect(cacheLeftovers(noisyCache)).toEqual([]);

    if (process.platform !== "win32") {
      const slashCache = tmp("codemap-pin-cache-");
      const slashServer = await startServer(
        makeReleaseDir({ backslashMember: true }),
      );
      const slash = await runCli(["--version"], {
        cwd: makeProject(pinVersion),
        env: cliEnv({
          ...cacheEnv(slashCache),
          CODEMAP_DOWNLOAD_URL: slashServer.url,
        }),
      });
      slashServer.stop();
      expect(slash.exitCode, slash.err).toBe(1);
      expect(slash.err).toContain("unexpected");
      expect(cacheLeftovers(slashCache)).toEqual([]);

      const noTarCache = tmp("codemap-pin-cache-");
      const noTarServer = await startServer(makeReleaseDir());
      const noTar = await runCli(["--version"], {
        cwd: makeProject(pinVersion),
        env: cliEnv({
          ...cacheEnv(noTarCache),
          CODEMAP_DOWNLOAD_URL: noTarServer.url,
          PATH: "/nonexistent-pin-test",
        }),
      });
      noTarServer.stop();
      expect(noTar.exitCode, noTar.err).toBe(1);
      expect(noTar.err).not.toContain("glibc");
      expect(noTar.err).toContain("npm i -D");
      expect(failureLines(noTar.err)).toHaveLength(1);
      expect(cacheLeftovers(noTarCache)).toEqual([]);
    }
  }, 90000);

  it("network errors show the cause and proxy guidance with the cache path", async () => {
    const cache = tmp("codemap-pin-cache-");
    const project = makeProject(pinVersion);
    const server = await startServer(makeReleaseDir());
    const url = server.url;
    server.stop();
    await Bun.sleep(50);
    const res = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({
        ...cacheEnv(cache),
        CODEMAP_DOWNLOAD_URL: url,
        HTTPS_PROXY: "http://127.0.0.1:1",
      }),
    });
    expect(res.exitCode).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("download failed");
    expect(res.err).toMatch(/ECONNREFUSED|Unable to connect|connect/i);
    expect(res.err).toContain("HTTPS_PROXY");
    expect(res.err).toContain("NODE_USE_ENV_PROXY");
    expect(res.err).toContain("npm i -D @stainless-code/codemap@9.9.9");
    expect(res.err).toContain(
      join(cache, "codemap", "versions", platformCacheKey(), pinVersion),
    );
    expect(cacheLeftovers(cache)).toEqual([]);
  }, 60000);

  it("proxy guidance is withheld when the request was answered, env proxy is on, NO_PROXY covers the host, or only ALL_PROXY is set", async () => {
    const project = makeProject(pinVersion);
    const emptyServer = await startServer(tmp("codemap-pin-release-"));
    try {
      const notFound = await runCli(["--version"], {
        cwd: project,
        env: cliEnv({
          ...cacheEnv(tmp("codemap-pin-cache-")),
          CODEMAP_DOWNLOAD_URL: emptyServer.url,
          HTTPS_PROXY: "http://127.0.0.1:9",
        }),
      });
      expect(notFound.exitCode, notFound.err).toBe(1);
      expect(notFound.err).toContain("HTTP 404");
      expect(notFound.err).not.toContain("Proxy settings");
      expect(notFound.err).not.toContain("NODE_USE_ENV_PROXY");
    } finally {
      emptyServer.stop();
    }

    const server = await startServer(makeReleaseDir());
    const url = server.url;
    server.stop();
    await Bun.sleep(50);
    const envProxy = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({
        ...cacheEnv(tmp("codemap-pin-cache-")),
        CODEMAP_DOWNLOAD_URL: url,
        HTTP_PROXY: "http://127.0.0.1:9",
        NODE_USE_ENV_PROXY: "1",
      }),
    });
    expect(envProxy.exitCode, envProxy.err).toBe(1);
    expect(envProxy.err).not.toContain("Proxy settings");

    const bypassed = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({
        ...cacheEnv(tmp("codemap-pin-cache-")),
        CODEMAP_DOWNLOAD_URL: url,
        HTTP_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "127.0.0.1",
      }),
    });
    expect(bypassed.exitCode, bypassed.err).toBe(1);
    expect(bypassed.err).not.toContain("Proxy settings");

    const allProxy = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({
        ...cacheEnv(tmp("codemap-pin-cache-")),
        CODEMAP_DOWNLOAD_URL: url,
        ALL_PROXY: "http://127.0.0.1:9",
      }),
    });
    expect(allProxy.exitCode, allProxy.err).toBe(1);
    expect(allProxy.err).not.toContain("Proxy settings");
  }, 90000);

  it("timeouts get the proxy guidance too", async () => {
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir(), 2000);
    const res = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(cache),
        CODEMAP_DOWNLOAD_URL: server.url,
        CODEMAP_DOWNLOAD_TIMEOUT_MS: "300",
        HTTPS_PROXY: "http://127.0.0.1:9",
      }),
    });
    server.stop();
    expect(res.exitCode, res.err).toBe(1);
    expect(res.err).toContain("timed out");
    expect(res.err).toContain("Proxy settings (HTTPS_PROXY)");
    expect(res.err).toContain("NODE_USE_ENV_PROXY");
    expect(cacheLeftovers(cache)).toEqual([]);
  }, 60000);

  it("reads CODEMAP_STATE_DIR with the same empty/whitespace fallback as the resolver", async () => {
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const project = makeProject(null);
    mkdirSync(join(project, ".codemap"), { recursive: true });
    writeFileSync(join(project, ".codemap", "version"), realVersion);
    mkdirSync(join(project, "custom-state"), { recursive: true });
    writeFileSync(join(project, "custom-state", "version"), pinVersion);

    for (const envValue of ["", "   "]) {
      const res = await runCli(["--version"], {
        cwd: project,
        env: cliEnv({
          ...cacheEnv(cache),
          CODEMAP_STATE_DIR: envValue,
        }),
      });
      expect(res.exitCode, res.err).toBe(0);
      expect(res.out.trim()).toBe(realVersion);
    }
    const custom = await runCli(["--version"], {
      cwd: project,
      env: cliEnv({
        ...cacheEnv(cache),
        CODEMAP_STATE_DIR: " custom-state ",
      }),
    });
    expect(custom.exitCode, custom.err).toBe(0);
    expect(custom.out.trim()).toBe(pinVersion);
  }, 60000);

  it.skipIf(!existsSync(distEntry) || nodeBin === "")(
    "Node dist failed download names fetch cause and proxy guidance (and no hint on HTTP 404)",
    async () => {
      const project = makeProject(pinVersion);
      const cache = tmp("codemap-pin-cache-");
      const server = await startServer(makeReleaseDir());
      const url = server.url;
      server.stop();
      await Bun.sleep(50);
      const failed = await runCli(["--version"], {
        cwd: project,
        env: cliEnv({
          ...cacheEnv(cache),
          CODEMAP_DOWNLOAD_URL: url,
          HTTP_PROXY: "http://127.0.0.1:9",
        }),
        runner: nodeBin,
        entry: distEntry,
      });
      expect(failed.exitCode, failed.err).toBe(1);
      expect(failed.out).toBe("");
      expect(failed.err).toContain("download failed for ");
      expect(failed.err).toContain("fetch failed:");
      expect(failed.err).toMatch(/ECONNREFUSED|connect/i);
      expect(failed.err).toContain("HTTP_PROXY");
      expect(failed.err).toContain("NODE_USE_ENV_PROXY");
      expect(failed.err).toContain("npm i -D @stainless-code/codemap@9.9.9");
      expect(failed.err).toContain(
        join(cache, "codemap", "versions", platformCacheKey(), pinVersion),
      );
      expect(cacheLeftovers(cache)).toEqual([]);

      const emptyServer = await startServer(tmp("codemap-pin-release-"));
      try {
        const notFound = await runCli(["--version"], {
          cwd: project,
          env: cliEnv({
            ...cacheEnv(tmp("codemap-pin-cache-")),
            CODEMAP_DOWNLOAD_URL: emptyServer.url,
            HTTP_PROXY: "http://127.0.0.1:9",
          }),
          runner: nodeBin,
          entry: distEntry,
        });
        expect(notFound.exitCode, notFound.err).toBe(1);
        expect(notFound.err).toContain("HTTP 404");
        expect(notFound.err).not.toContain("Proxy settings");
        expect(notFound.err).not.toContain("NODE_USE_ENV_PROXY");
      } finally {
        emptyServer.stop();
      }
    },
    90000,
  );

  it("fetch check is guarded even when cwd pin differs from --root pin", async () => {
    const cwdProject = makeProject("7.7.7");
    const rootProject = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir());
    const res = await runCli(["--root", rootProject, "--version"], {
      cwd: cwdProject,
      env: cliEnv({
        ...cacheEnv(cache),
        CODEMAP_DOWNLOAD_URL: server.url,
        FAKE_READ_PIN: "1",
      }),
    });
    server.stop();
    expect(res.exitCode, res.err).toBe(0);
    expect(res.out).toContain(`fake-${pinVersion}`);
  }, 60000);

  it("the pinned version answers for the project around a subfolder", async () => {
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const project = makeProject(pinVersion);
    writeFileSync(join(project, ".codemap/config.json"), "{}");
    mkdirSync(join(project, "packages/x"), { recursive: true });
    initGitRepository(project);
    const { out, err } = await runCli(["__root"], {
      cwd: join(project, "packages/x"),
      env: cliEnv(cacheEnv(cache)),
    });
    expect(out.trim(), err).toBe(realpathSync(project));
  }, 60000);

  it("pinned child starting codemap again delegates normally", async () => {
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const res = await runCli(["__grandchild"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(cache),
        FAKE_GRANDCHILD_BUN: bunBin,
        FAKE_GRANDCHILD_ENTRY: indexTs,
      }),
    });
    expect(res.exitCode, res.err).toBe(0);
    expect(res.out).toContain(`grandchild:${pinVersion}`);
  }, 60000);

  posixIt(
    "empty or relative XDG_CACHE_HOME counts as unset",
    async () => {
      const home = tmp("codemap-pin-home-");
      seedCache(join(home, ".cache"), pinVersion);
      const project = makeProject(pinVersion);
      for (const xdg of ["", "relative-cache"]) {
        const res = await runCli(["--version"], {
          cwd: project,
          env: cliEnv({ HOME: home, XDG_CACHE_HOME: xdg }),
        });
        expect(res.exitCode, res.err).toBe(0);
        expect(res.out.trim()).toBe(pinVersion);
      }
      expect(
        existsSync(
          join(
            project,
            "relative-cache",
            "codemap",
            "versions",
            platformCacheKey(),
          ),
        ),
      ).toBe(false);
    },
    60000,
  );

  it("half-written cache entry is replaced on fetch", async () => {
    const cache = tmp("codemap-pin-cache-");
    const partial = join(
      cache,
      "codemap",
      "versions",
      pinVersion,
      "lib",
      "dist",
    );
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "index.mjs"), fakeEntry);
    const server = await startServer(makeReleaseDir());
    const res = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        ...cacheEnv(cache),
        CODEMAP_DOWNLOAD_URL: server.url,
      }),
    });
    server.stop();
    expect(res.exitCode, res.err).toBe(0);
    expect(res.out.trim()).toBe(pinVersion);
    expect(cacheLeftovers(cache)).toEqual([]);
  }, 60000);

  posixIt(
    "mcp wrapper ends the pinned child when its own parent dies",
    async () => {
      const cache = tmp("codemap-pin-cache-");
      seedCache(cache, pinVersion);
      const marker = join(tmp("codemap-pin-marker-"), "marker.txt");
      const spawnerPath = join(tmp("codemap-pin-spawner-"), "spawner.mjs");
      writeFileSync(
        spawnerPath,
        [
          'import { spawn } from "node:child_process";',
          'const child = spawn(process.env.FAKE_BUN, [process.env.FAKE_ENTRY, "mcp"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });',
          'child.stdout.on("data", (c) => { if (c.toString().includes("mcp-ready")) { console.log("WRAPPER " + child.pid); process.exit(0); } });',
          "setTimeout(() => process.exit(3), 20000);",
        ].join("\n"),
      );
      const spawner = Bun.spawn([bunBin, spawnerPath], {
        cwd: makeProject(pinVersion),
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        env: cliEnv({
          ...cacheEnv(cache),
          FAKE_BUN: bunBin,
          FAKE_ENTRY: indexTs,
          FAKE_MARKER_FILE: marker,
        }),
      });
      procs.push(spawner as unknown as { kill: (signal?: string) => void });
      const reader = (spawner.stdout as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (!buf.includes("WRAPPER ")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value);
      }
      const wrapperPid = Number(/WRAPPER (\d+)/.exec(buf)?.[1]);
      expect(Number.isInteger(wrapperPid)).toBe(true);
      const deadline = Date.now() + 10000;
      let wrapperDead = false;
      while (Date.now() < deadline) {
        try {
          process.kill(wrapperPid, 0);
        } catch {
          wrapperDead = true;
        }
        if (wrapperDead && existsSync(marker)) break;
        await Bun.sleep(200);
      }
      expect(wrapperDead).toBe(true);
      expect(existsSync(marker)).toBe(true);
    },
    60000,
  );

  posixIt(
    "SIGINT sent only to the parent reaches the pinned process once",
    async () => {
      const cache = tmp("codemap-pin-cache-");
      seedCache(cache, pinVersion);
      const mcp = await startMcp({
        cwd: makeProject(pinVersion),
        env: cliEnv({ ...cacheEnv(cache) }),
      });
      expect(await mcp.kill("SIGINT"), mcp.output()).toBe(42);
      expect(mcp.output()).toContain("ints:1");
    },
    60000,
  );

  posixIt(
    "terminal SIGINT via pseudo-terminal reaches pinned process once",
    async () => {
      const cache = tmp("codemap-pin-cache-");
      seedCache(cache, pinVersion);
      const scriptArgs =
        process.platform === "darwin"
          ? ["-q", "/dev/null", bunBin, indexTs, "mcp"]
          : ["-qec", `${bunBin} ${indexTs} mcp`, "/dev/null"];
      const intFile = join(tmp("codemap-pin-int-"), "ints.txt");
      writeFileSync(intFile, "");
      const child = spawn("script", scriptArgs, {
        cwd: makeProject(pinVersion),
        env: cliEnv({ ...cacheEnv(cache), FAKE_INT_FILE: intFile }),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      if (pid === undefined) throw new Error("spawned script has no pid");
      try {
        let buf = "";
        let resolveReady!: () => void;
        const readyP = new Promise<void>((resolveReady_) => {
          resolveReady = resolveReady_;
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          if (buf.includes("mcp-ready")) resolveReady();
        });
        await Promise.race([
          readyP,
          Bun.sleep(20000).then(() => {
            throw new Error("mcp-ready never arrived");
          }),
        ]);
        const shimPid = Number(
          execFileSync("pgrep", ["-P", String(pid)], {
            encoding: "utf8",
          })
            .trim()
            .split("\n")[0],
        );
        process.kill(-shimPid, "SIGINT");
        await new Promise<void>((resolveClose) => {
          child.on("close", () => resolveClose());
        });
        const deadline = Date.now() + 5000;
        while (
          Date.now() < deadline &&
          readFileSync(intFile, "utf8") !== "1\n"
        ) {
          await Bun.sleep(100);
        }
        expect(readFileSync(intFile, "utf8")).toBe("1\n");
      } finally {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {}
      }
    },
    60000,
  );

  posixIt(
    "mcp keeps stdout clean while downloading, and forwards SIGTERM",
    async () => {
      const cache = tmp("codemap-pin-cache-");
      const server = await startServer(makeReleaseDir());
      const mcp = await startMcp({
        cwd: makeProject(pinVersion),
        env: cliEnv({
          ...cacheEnv(cache),
          CODEMAP_DOWNLOAD_URL: server.url,
        }),
      });
      expect(mcp.ready.startsWith("fake-9.9.9 mcp-ready")).toBe(true);
      expect(await mcp.kill(), mcp.output()).toBe(42);
      expect(await mcp.stderr()).toContain("downloading it once");
      server.stop();
    },
    60000,
  );
});

it.skipIf(process.platform !== "win32")(
  "windows cached install runs lib/runtime/node.exe with lib/dist/index.mjs",
  async () => {
    const cache = tmp("codemap-pin-cache-");
    const seed = join(
      cache,
      "codemap",
      "versions",
      platformCacheKey(),
      pinVersion,
    );
    mkdirSync(join(seed, "lib", "runtime"), { recursive: true });
    mkdirSync(join(seed, "lib", "dist"), { recursive: true });
    copyFileSync(process.execPath, join(seed, "lib", "runtime", "node.exe"));
    writeFileSync(join(seed, "lib", "dist", "index.mjs"), fakeEntry);
    const res = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({ ...cacheEnv(cache) }),
    });
    expect(res.exitCode, res.err).toBe(0);
    expect(res.out.trim()).toBe(pinVersion);
  },
  30000,
);
