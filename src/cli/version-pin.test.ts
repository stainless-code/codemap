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
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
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

afterEach(() => {
  for (const p of procs.splice(0)) {
    try {
      p.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
  for (const dir of tmpDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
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
const v = "${pinVersion}";
const a = process.argv.slice(2);
if (a[0] === "--version" || a[0] === "-V" || a[0] === "version") { console.log(v); process.exit(0); }
if (a[0] === "__exit") { console.log("fake-" + v + " exit:" + a[1] + " env:" + process.env.MARKER + " args:" + a.join(" ")); process.exit(Number(a[1] ?? 7)); }
if (a[0] === "__cat") { console.log("fake-" + v + " env:" + process.env.MARKER); process.stdin.pipe(process.stdout); }
else if (a[0] === "mcp") {
  console.log("fake-" + v + " mcp-ready");
  let ints = 0;
  process.on("SIGINT", () => { ints++; setTimeout(() => { console.log("ints:" + ints); process.exit(42); }, 150); });
  process.on("SIGTERM", () => process.exit(42));
  setInterval(() => {}, 1000);
} else console.log("fake-" + v + " " + a.join(" "));
`;

function writeFakeInstall(
  dir: string,
  opts: { bogusInterpreter?: boolean } = {},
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
  writeFileSync(join(dir, "lib", "dist", "index.mjs"), fakeEntry);
  writeFileSync(
    join(dir, "codemap"),
    '#!/bin/sh\nexec "$(dirname "$0")/lib/runtime/node" "$(dirname "$0")/lib/dist/index.mjs" "$@"\n',
  );
  if (process.platform !== "win32") chmodSync(join(dir, "codemap"), 0o755);
}

function makeReleaseDir(
  opts: {
    badChecksum?: boolean;
    extraMember?: boolean;
    bogusInterpreter?: boolean;
  } = {},
): string {
  const release = tmp("codemap-pin-release-");
  const stage = tmp("codemap-pin-stage-");
  writeFakeInstall(stage, opts);
  writeFileSync(join(stage, "LICENSE"), "MIT\n");
  writeFileSync(join(stage, "README.md"), "codemap\n");
  const { file } = platformFile(pinVersion);
  const members = ["codemap", "LICENSE", "README.md", "lib"];
  if (opts.extraMember) {
    writeFileSync(join(stage, "evil.txt"), "evil\n");
    members.push("evil.txt");
  }
  const archivePath = join(release, file);
  execFileSync("tar", ["-czf", archivePath, "-C", stage, ...members]);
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

function cliEnv(overrides: Record<string, string>): Record<string, string> {
  const drop = new Set(["XDG_CACHE_HOME", "LOCALAPPDATA"]);
  const entries = Object.entries(process.env).filter(
    ([k, v]) => v !== undefined && !k.startsWith("CODEMAP_") && !drop.has(k),
  );
  return { ...Object.fromEntries(entries), MARKER: "pin-env", ...overrides };
}

async function runCli(
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    entry?: string;
  },
) {
  const proc = Bun.spawn([bunBin, opts.entry ?? indexTs, ...args], {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    env: opts.env,
  });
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

function seedCache(cacheHome: string, version: string): void {
  writeFakeInstall(join(cacheHome, "codemap", "versions", version));
}

function cacheEntryPath(cacheHome: string, version: string): string {
  return join(
    cacheHome,
    "codemap",
    "versions",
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
    `import { main } from "file://${mainTs}";\nawait main();\n`,
  );
  return entry;
}

const posixDescribe = process.platform === "win32" ? describe.skip : describe;

posixDescribe("codemap version pin", () => {
  it("no pin and same-version pin run this version", async () => {
    const cache = tmp("codemap-pin-cache-");
    const env = cliEnv({ XDG_CACHE_HOME: cache });
    for (const pin of [null, `  v${realVersion}\n`]) {
      const res = await runCli(["--version"], {
        cwd: makeProject(pin),
        env,
      });
      expect(res.exitCode).toBe(0);
      expect(res.out.trim()).toBe(realVersion);
    }
  }, 30000);

  it("bad pin files exit 1 and name the file", async () => {
    const env = cliEnv({ XDG_CACHE_HOME: tmp("codemap-pin-cache-") });
    for (const content of [
      "^1.2.3",
      "latest",
      "9.9.9\n8.8.8",
      "../9.9.9",
      "",
    ]) {
      const project = makeProject(content);
      const res = await runCli(["--version"], { cwd: project, env });
      expect(res.exitCode).toBe(1);
      expect(res.err).toContain(join(project, ".codemap", "version"));
      expect(res.out).toBe("");
    }
  }, 60000);

  it("cached pinned version gets same args, env, stdin and exit code", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const env = cliEnv({
      XDG_CACHE_HOME: cache,
      CODEMAP_DOWNLOAD_URL: "http://127.0.0.1:1",
    });
    const version = await runCli(["--version"], { cwd: project, env });
    expect(version.exitCode).toBe(0);
    expect(version.out.trim()).toBe(pinVersion);
    const exit = await runCli(["__exit", "7"], { cwd: project, env });
    expect(exit.exitCode).toBe(7);
    expect(exit.out).toContain("fake-9.9.9");
    expect(exit.out).toContain("env:pin-env");
    const special = ["%auth%", "^x$", "a&b", "with space", '"quoted"'];
    const specialRun = await runCli(["__exit", "3", ...special], {
      cwd: project,
      env,
    });
    expect(specialRun.exitCode).toBe(3);
    for (const arg of special) expect(specialRun.out).toContain(arg);
    const cat = await runCli(["__cat"], {
      cwd: project,
      env,
      stdin: "hello-pin\n",
    });
    expect(cat.exitCode).toBe(0);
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
      env: cliEnv({ XDG_CACHE_HOME: cache }),
    });
    expect(byFlag.exitCode).toBe(0);
    expect(byFlag.out).toContain(`fake-${pinVersion}`);

    mkdirSync(join(project, ".codemap"), { recursive: true });
    writeFileSync(join(project, ".codemap", "version"), pinVersion);
    const byRoot = await runCli(["--version"], {
      cwd: tmp("codemap-pin-elsewhere-"),
      env: cliEnv({ XDG_CACHE_HOME: cache, CODEMAP_ROOT: project }),
    });
    expect(byRoot.exitCode).toBe(0);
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
      env: cliEnv({ XDG_CACHE_HOME: cache }),
      entry,
    });
    expect(res.exitCode).toBe(0);
    expect(res.out.trim()).toBe(realVersion);
  }, 30000);

  it("hoisted node_modules above the root runs itself; a global-style install does not", async () => {
    const mono = tmp("codemap-pin-mono-");
    const pkg = join(mono, "packages", "a");
    mkdirSync(join(pkg, ".codemap"), { recursive: true });
    writeFileSync(join(pkg, ".codemap", "version"), pinVersion);
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const env = cliEnv({ XDG_CACHE_HOME: cache });
    const hoisted = writeShim(
      join(mono, "node_modules", "@stainless-code", "codemap", "dist"),
    );
    const hoistedRun = await runCli(["--version"], {
      cwd: pkg,
      env,
      entry: hoisted,
    });
    expect(hoistedRun.exitCode).toBe(0);
    expect(hoistedRun.out.trim()).toBe(realVersion);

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
    expect(globalRun.exitCode).toBe(0);
    expect(globalRun.out.trim()).toBe(pinVersion);
  }, 60000);

  it("fetches a missing pinned version once, then needs no network", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir());
    const env = cliEnv({
      XDG_CACHE_HOME: cache,
      CODEMAP_DOWNLOAD_URL: server.url,
    });
    const first = await runCli(["--version"], { cwd: project, env });
    expect(first.exitCode).toBe(0);
    expect(first.out.trim()).toBe(pinVersion);
    expect(first.err).toContain(
      `codemap: this project pins ${pinVersion}; downloading it once…`,
    );
    expect(server.requests()).toContain(platformFile(pinVersion).file);
    server.stop();
    const second = await runCli(["--version"], { cwd: project, env });
    expect(second.exitCode).toBe(0);
    expect(second.out.trim()).toBe(pinVersion);
    expect(second.err).not.toContain("downloading");
  }, 60000);

  it("two starts at once both run the fetched version", async () => {
    const project = makeProject(pinVersion);
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir(), 400);
    const env = cliEnv({
      XDG_CACHE_HOME: cache,
      CODEMAP_DOWNLOAD_URL: server.url,
    });
    const [a, b] = await Promise.all([
      runCli(["--version"], { cwd: project, env }),
      runCli(["--version"], { cwd: project, env }),
    ]);
    server.stop();
    for (const res of [a, b]) {
      expect(res.exitCode).toBe(0);
      expect(res.out.trim()).toBe(pinVersion);
    }
    expect(existsSync(cacheEntryPath(cache, pinVersion))).toBe(true);
  }, 60000);

  it("wrong checksum and missing archive exit 1 with no fallback", async () => {
    const badCache = tmp("codemap-pin-cache-");
    const badServer = await startServer(makeReleaseDir({ badChecksum: true }));
    const bad = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: badCache,
        CODEMAP_DOWNLOAD_URL: badServer.url,
      }),
    });
    badServer.stop();
    expect(bad.exitCode).toBe(1);
    expect(bad.err).toContain("checksum");
    expect(bad.out).toBe("");
    expect(existsSync(cacheEntryPath(badCache, pinVersion))).toBe(false);

    const emptyCache = tmp("codemap-pin-cache-");
    const emptyServer = await startServer(tmp("codemap-pin-release-"));
    const missing = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: emptyCache,
        CODEMAP_DOWNLOAD_URL: emptyServer.url,
      }),
    });
    emptyServer.stop();
    expect(missing.exitCode).toBe(1);
    expect(missing.err).toContain(`pins ${pinVersion}`);
    expect(missing.err).toContain(
      `npm i -D @stainless-code/codemap@${pinVersion}`,
    );
    expect(missing.out).toBe("");

    const memberCache = tmp("codemap-pin-cache-");
    const memberServer = await startServer(
      makeReleaseDir({ extraMember: true }),
    );
    const member = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: memberCache,
        CODEMAP_DOWNLOAD_URL: memberServer.url,
      }),
    });
    memberServer.stop();
    expect(member.exitCode).toBe(1);
    expect(member.err).toContain("unexpected");
    expect(existsSync(cacheEntryPath(memberCache, pinVersion))).toBe(false);

    const slowCache = tmp("codemap-pin-cache-");
    const slowServer = await startServer(makeReleaseDir(), 2000);
    const slow = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: slowCache,
        CODEMAP_DOWNLOAD_URL: slowServer.url,
        CODEMAP_DOWNLOAD_TIMEOUT_MS: "300",
      }),
    });
    slowServer.stop();
    expect(slow.exitCode).toBe(1);
    expect(slow.err).toContain("timed out");
    expect(slow.out).toBe("");

    const muslCache = tmp("codemap-pin-cache-");
    const muslServer = await startServer(
      makeReleaseDir({ bogusInterpreter: true }),
    );
    const musl = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: muslCache,
        CODEMAP_DOWNLOAD_URL: muslServer.url,
      }),
    });
    muslServer.stop();
    expect(musl.exitCode).toBe(1);
    if (process.platform === "linux") {
      expect(musl.err).toContain("glibc");
    }
    expect(musl.out).toBe("");
    expect(existsSync(cacheEntryPath(muslCache, pinVersion))).toBe(false);
  }, 90000);

  it("SIGINT sent only to the parent reaches the pinned process once", async () => {
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const mcp = await startMcp({
      cwd: makeProject(pinVersion),
      env: cliEnv({ XDG_CACHE_HOME: cache }),
    });
    expect(await mcp.kill("SIGINT")).toBe(42);
    expect(mcp.output()).toContain("ints:1");
  }, 60000);

  it("terminal SIGINT to the process group reaches the pinned process once", async () => {
    const cache = tmp("codemap-pin-cache-");
    seedCache(cache, pinVersion);
    const child = spawn(bunBin, [indexTs, "mcp"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({ XDG_CACHE_HOME: cache }),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error("spawned CLI has no pid");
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
      process.kill(-pid, "SIGINT");
      const code = await new Promise<number | null>((resolveExit) => {
        child.on("close", (closeCode) => resolveExit(closeCode));
      });
      expect(code).toBe(42);
      expect(buf).toContain("ints:1");
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // group already gone
      }
    }
  }, 60000);

  it("mcp keeps stdout clean while downloading, and forwards SIGTERM", async () => {
    const cache = tmp("codemap-pin-cache-");
    const server = await startServer(makeReleaseDir());
    const mcp = await startMcp({
      cwd: makeProject(pinVersion),
      env: cliEnv({
        XDG_CACHE_HOME: cache,
        CODEMAP_DOWNLOAD_URL: server.url,
      }),
    });
    expect(mcp.ready.startsWith("fake-9.9.9 mcp-ready")).toBe(true);
    expect(await mcp.kill()).toBe(42);
    expect(await mcp.stderr()).toContain("downloading it once");
    server.stop();
  }, 60000);
});

it.skipIf(process.platform !== "win32")(
  "windows cached install runs lib/runtime/node.exe with lib/dist/index.mjs",
  async () => {
    const cache = tmp("codemap-pin-cache-");
    const seed = join(cache, "codemap", "versions", pinVersion);
    mkdirSync(join(seed, "lib", "runtime"), { recursive: true });
    mkdirSync(join(seed, "lib", "dist"), { recursive: true });
    copyFileSync(process.execPath, join(seed, "lib", "runtime", "node.exe"));
    writeFileSync(join(seed, "lib", "dist", "index.mjs"), fakeEntry);
    const res = await runCli(["--version"], {
      cwd: makeProject(pinVersion),
      env: cliEnv({ LOCALAPPDATA: cache }),
    });
    expect(res.exitCode).toBe(0);
    expect(res.out.trim()).toBe(pinVersion);
  },
  30000,
);
