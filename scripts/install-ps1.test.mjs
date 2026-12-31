import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import contract from "../release/contract.json" with { type: "json" };
import { tempDirs } from "../src/test-helpers/temp-dirs";

const tempDir = tempDirs();

const { existsSync, mkdirSync, readFileSync } = fs;
const { readdirSync, rmSync, writeFileSync } = fs;
const INSTALL_PS1 = join(import.meta.dirname, "install.ps1");
const SHELL = process.env.CODEMAP_TEST_SHELL || "pwsh";
const IS_WINDOWS = process.platform === "win32";
const TIMEOUT_MS = 120000;
setDefaultTimeout(TIMEOUT_MS);
const probe = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"], {
  timeout: 30000,
});
const HAS_SHELL = probe.status === 0;
const describePwsh = IS_WINDOWS && HAS_SHELL ? describe : describe.skip;
const describeNonWindowsPwsh =
  !IS_WINDOWS && HAS_SHELL ? describe : describe.skip;
const NPM_HINT = "npm install -g @stainless-code/codemap";
const SEED_PATH = "%SystemRoot%\\System32;seed-entry";
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

function zipBytes(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const nameBuf = Buffer.from(name);
    const crc = crc32(body);
    const local = Buffer.alloc(30);
    const dir = Buffer.alloc(46);
    const len = body.length;
    for (const [v, o] of [
      [0x04034b50, 0],
      [20, 4],
      [0x21, 12],
      [crc, 14],
    ]) {
      local.writeUInt32LE(v, o);
    }
    for (const [v, o] of [
      [len, 18],
      [len, 22],
      [nameBuf.length, 26],
    ]) {
      local.writeUInt32LE(v, o);
    }
    chunks.push(local, nameBuf, body);
    for (const [v, o] of [
      [0x02014b50, 0],
      [20, 4],
      [20, 6],
      [0x21, 14],
    ]) {
      dir.writeUInt32LE(v, o);
    }
    for (const [v, o] of [
      [crc, 16],
      [len, 20],
      [len, 24],
      [nameBuf.length, 28],
    ]) {
      dir.writeUInt32LE(v, o);
    }
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    central.reduce((n, b) => n + b.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}
function fakeCmd(version, { broken = false, report, exitCode } = {}) {
  if (broken) return "@echo off\r\necho broken >&2\r\nexit /b 1\r\n";
  const lines = [
    "@echo off",
    `if "%1"=="--version" echo ${report ?? version}`,
    'if "%1"=="--version" exit /b 0',
    'echo %*>"%FAKE_ARGS_FILE%"',
    `exit /b ${exitCode ?? 0}`,
    "",
  ];
  return lines.join("\r\n");
}
function goodEntries(version, opts) {
  return [
    { name: "codemap.cmd", data: fakeCmd(version, opts) },
    { name: "LICENSE", data: "fake license\n" },
    { name: "README.md", data: "# fake\n" },
    { name: "lib/dist/index.mjs", data: "// fake\n" },
    { name: "lib/runtime/node.exe", data: "fake node\n" },
  ];
}
const winRow = contract.archives.find(
  (e) => e.goos === "windows" && e.goarch === "amd64",
);
const archiveNameFor = (v, arch = "amd64") =>
  winRow.file.replace("{version}", v).replace("amd64", arch);

let serveRoot, serverProcess, downloadBase;
let failArmed = false;
function setLatest(version) {
  failArmed = false;
  writeFileSync(
    join(serveRoot, "control.json"),
    JSON.stringify({ latestVersion: version }),
  );
}
function setFailure(status, contains) {
  writeFileSync(
    join(serveRoot, "control.json"),
    JSON.stringify({
      latestVersion: "1.2.3",
      failStatus: status,
      failContains: contains,
    }),
  );
  failArmed = true;
}
function actAsProxyOnlyFor(login) {
  writeFileSync(
    join(serveRoot, "control.json"),
    JSON.stringify({ latestVersion: "1.2.3", proxyLogin: login }),
  );
  failArmed = true;
}
async function refusedBase() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}/releases/download`;
}
function publish(version, opts = {}) {
  const name = archiveNameFor(version, opts.arch);
  const bytes = zipBytes(opts.members ?? goodEntries(version, opts));
  const dir = join(serveRoot, "@stainless-code", `codemap@${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  const hash = opts.corrupt ? "0".repeat(64) : sha256(bytes);
  const sums = opts.missingEntry ? `${hash}  x.zip\n` : `${hash}  ${name}\n`;
  const list = join(dir, "checksums.txt");
  const others =
    opts.arch && existsSync(list) ? readFileSync(list, "utf8") : "";
  writeFileSync(list, others + sums);
  return { archivePath: join(dir, name) };
}
beforeAll(async () => {
  serveRoot = tempDir("codemap-ps-serve-");
  setLatest("1.2.3");
  const serverScript = join(serveRoot, "server.mjs");
  writeFileSync(
    serverScript,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const root = process.env.SERVE_ROOT;
const server = createServer((req, res) => {
  try {
  const send = (code, body, head) => { res.writeHead(code, head || {}); res.end(body); };
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const c = JSON.parse(readFileSync(join(root, 'control.json'), 'utf8'));
  if (c.proxyLogin) {
    const login = 'Basic ' + Buffer.from(c.proxyLogin).toString('base64');
    if (!req.url.startsWith('http://files.invalid/')) return send(500, 'not asked as a proxy');
    if (req.headers['proxy-authorization'] !== login) return send(407, null, { 'proxy-authenticate': 'Basic realm="proxy"' });
  }
  if (c.failStatus && path.includes(c.failContains || '')) return send(c.failStatus, 'injected failure');
  if (path.endsWith('/latest')) {
    return send(302, null, { location: '/releases/tag/@stainless-code%2Fcodemap@' + c.latestVersion });
  }
  if (path.startsWith('/releases/tag/')) return send(200);
  if (!path.startsWith('/releases/download/')) return send(404, 'not found');
  const rel = decodeURIComponent(path.slice('/releases/download/'.length));
  try { return send(200, readFileSync(join(root, rel))); } catch { return send(404, 'not found'); }
  } catch { try { res.writeHead(500); res.end('server error'); } catch {} }
});
server.on('connect', (req, socket) => {
  writeFileSync(join(root, 'connected.txt'), req.url);
  socket.end('HTTP/1.1 502 Bad Gateway\\r\\n\\r\\n');
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`,
  );
  serverScriptPath = serverScript;
  await startServer();
});

let serverScriptPath;
async function startServer() {
  serverProcess = spawn(process.execPath, [serverScriptPath], {
    env: { ...process.env, SERVE_ROOT: serveRoot },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((res, rej) => {
    serverProcess.stdout.once("data", (c) => res(c.toString().trim()));
    serverProcess.once("error", rej);
    serverProcess.once("exit", (code) =>
      rej(new Error(`helper server exited with ${code}`)),
    );
  });
  downloadBase = `http://127.0.0.1:${port}/releases/download`;
}

beforeEach(async () => {
  if (failArmed) setLatest("1.2.3");
  if (serverProcess && serverProcess.exitCode === null && !serverProcess.killed)
    return;
  await startServer();
});

afterAll(() => serverProcess?.kill());

function baseEnv() {
  const root = tempDir("codemap-ps-home-");
  const install = join(root, "codemap-cli");
  const pathFile = join(root, "user-path.txt");
  writeFileSync(pathFile, SEED_PATH);
  const env = { ...process.env };
  for (const k of ["CODEMAP_VERSION", "CODEMAP_NO_MODIFY_PATH"]) delete env[k];
  for (const k of ["CODEMAP_UNINSTALL", "PROCESSOR_ARCHITEW6432"])
    delete env[k];
  env.CODEMAP_INSTALL = install;
  env.CODEMAP_DOWNLOAD_URL = downloadBase;
  env.CODEMAP_TEST_USER_PATH_FILE = pathFile;
  env.PROCESSOR_ARCHITECTURE = "AMD64";
  return { root, install, pathFile, env };
}
function mergedEnv(base, over = {}) {
  const env = { ...base, ...over };
  for (const k in over) if (over[k] === undefined) delete env[k];
  return env;
}
function runInstaller(o = {}) {
  const ctx = o.ctx ?? baseEnv();
  const head = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File";
  const result = spawnSync(
    SHELL,
    [...head.split(" "), INSTALL_PS1, ...(o.args ?? [])],
    {
      encoding: "utf8",
      env: mergedEnv(ctx.env, o.env),
      timeout: TIMEOUT_MS,
    },
  );
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return { ...ctx, result, status: result.status, out };
}
const runPinned = (ctx, version, over = {}) =>
  runInstaller({
    ctx,
    ...over,
    env: { CODEMAP_VERSION: version, ...over.env },
  });
const ok = (r) => expect(r.status, r.out).toBe(0);
const shimVersion = (install) =>
  spawnSync("cmd.exe", ["/c", join(install, "codemap.cmd"), "--version"], {
    encoding: "utf8",
    timeout: TIMEOUT_MS,
  }).stdout.trim();
const readAt = (p) => readFileSync(p, "utf8");
const receiptOf = (dir) => readAt(join(dir, ".codemap-installer"));

it("matches release/contract.json for windows/amd64", () => {
  const script = readFileSync(INSTALL_PS1, "utf8");
  const grab = (name) => {
    const m = script.match(new RegExp(`\\$${name} = '([^']*)'`));
    expect(m, name).not.toBeNull();
    return m[1];
  };
  expect(grab("TagPrefix")).toBe(contract.tagPrefix);
  expect(grab("Checksums")).toBe(contract.checksums);
  expect(grab("Members").split(" ")).toEqual(winRow.members);
  const file = grab("ArchiveTemplate").replace("{version}", "1.2.3");
  expect(file.replace("{arch}", "amd64")).toBe(archiveNameFor("1.2.3"));
  expect(`${grab("RepoBase")}/${contract.tagPrefix}{version}`).toBe(
    contract.urls.releaseBase,
  );
  expect(
    script.trimEnd().split("\n").at(-1).startsWith("Invoke-CodemapInstaller"),
  ).toBe(true);
});

it("finds a PowerShell shell on Windows", () => {
  if (IS_WINDOWS) expect(HAS_SHELL, `${SHELL} not found on Windows`).toBe(true);
});

describePwsh("install.ps1", () => {
  it("installs pinned and latest, and a local archive with -NoModifyPath", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const pinned = runPinned(ctx, "1.2.3");
    ok(pinned);
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
    expect(readAt(join(ctx.install, "codemap.cmd"))).toContain(
      "versions\\1.2.3\\codemap.cmd",
    );
    expect(readdirSync(join(ctx.install, "versions"))).toEqual(["1.2.3"]);
    expect(readAt(ctx.pathFile)).toBe(`${SEED_PATH};${ctx.install}`);
    setLatest("1.2.3");
    const latestCtx = baseEnv();
    const latest = runPinned(latestCtx, "latest");
    ok(latest);
    expect(latest.out).toContain("installed codemap 1.2.3");
    const rel = publish("1.3.0");
    const localCtx = baseEnv();
    const local = runInstaller({
      ctx: localCtx,
      args: ["-Archive", rel.archivePath, "-NoModifyPath"],
    });
    ok(local);
    expect(shimVersion(localCtx.install)).toBe("1.3.0");
    expect(readAt(localCtx.pathFile)).toBe(SEED_PATH);
    expect(local.out).toContain("PATH not modified (-NoModifyPath)");
  });

  // The download-failure wording, exercised here so it also runs under
  // Windows PowerShell 5.1, whose WebException shape differs from PS 7.
  it("reports a 404 archive download as a missing archive", () => {
    const r = runPinned(baseEnv(), "8.8.8");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(
      "no standalone archive for codemap 8.8.8 (windows/amd64) yet",
    );
    expect(r.out).toContain(NPM_HINT);
  });

  it("reports a 500 archive download as a failed download, not a missing archive", () => {
    publish("1.2.3");
    setFailure(500, ".zip");
    const r = runPinned(baseEnv(), "1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain(".zip");
    expect(r.out).toContain("HTTP 500");
    expect(r.out).not.toContain("no standalone archive for codemap 1.2.3");
    expect(r.out).toContain(NPM_HINT);
  });

  it("reports a refused archive download as a failed download", async () => {
    publish("1.2.3");
    const r = runPinned(baseEnv(), "1.2.3", {
      env: { CODEMAP_DOWNLOAD_URL: await refusedBase() },
    });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain(".zip");
    expect(r.out).not.toContain("no standalone archive for codemap 1.2.3");
  });

  it("reports a 500 checksums download as a failed download", () => {
    publish("1.2.3");
    setFailure(500, "checksums.txt");
    const r = runPinned(baseEnv(), "1.2.3");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("checksums.txt");
    expect(r.out).toContain("HTTP 500");
  });

  it("reports a 500 latest lookup as a failed download", () => {
    setFailure(500, "/latest");
    const r = runPinned(baseEnv(), "latest");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("/latest");
    expect(r.out).toContain("HTTP 500");
    expect(r.out).not.toContain("latest did not redirect");
    expect(r.out).not.toContain("no standalone archive");
  });

  it("reports a refused latest lookup as a failed download", async () => {
    const r = runPinned(baseEnv(), "latest", {
      env: { CODEMAP_DOWNLOAD_URL: await refusedBase() },
    });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("/latest");
    expect(r.out).not.toContain("no standalone archive");
  });

  it("reports a 404 latest lookup like a missing archive", () => {
    setFailure(404, "/latest");
    const r = runPinned(baseEnv(), "latest");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(
      "no standalone archive for codemap (latest release) yet",
    );
    expect(r.out).toContain(NPM_HINT);
  });

  describe("behind a proxy", () => {
    const proxyWith = (login) =>
      `http://${login}@${new URL(downloadBase).host}`;
    const outside = (scheme) => `${scheme}://files.invalid/releases/download`;

    it.each(["1.2.3", "latest"])(
      "installs %s through HTTP_PROXY",
      (version) => {
        publish("1.2.3");
        actAsProxyOnlyFor("me:p@ss");
        const r = runPinned(baseEnv(), version, {
          env: {
            CODEMAP_DOWNLOAD_URL: outside("http"),
            HTTP_PROXY: proxyWith("me:p%40ss"),
          },
        });
        ok(r);
        expect(shimVersion(r.install)).toBe("1.2.3");
      },
    );

    it("asks HTTPS_PROXY for https, and shows no password", () => {
      const r = runPinned(baseEnv(), "1.2.3", {
        env: {
          CODEMAP_DOWNLOAD_URL: outside("https"),
          HTTPS_PROXY: proxyWith("me:secret"),
        },
      });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("download failed:");
      expect(r.out).not.toContain("secret");
      expect(readAt(join(serveRoot, "connected.txt"))).toBe(
        "files.invalid:443",
      );
    });

    it("shows no password of an address that is none", () => {
      const r = runPinned(baseEnv(), "1.2.3", {
        env: {
          CODEMAP_DOWNLOAD_URL: outside("http"),
          HTTP_PROXY: "http://me:secret@",
        },
      });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("HTTP_PROXY is not the address of a proxy");
      expect(r.out).not.toContain("secret");
    });

    it("goes past it for NO_PROXY", async () => {
      publish("1.2.3");
      const r = runPinned(baseEnv(), "1.2.3", {
        env: {
          HTTP_PROXY: new URL(await refusedBase()).origin,
          NO_PROXY: "example.com, 127.0.0.1",
        },
      });
      ok(r);
    });
  });

  it("the shim passes arguments and exit code through unchanged", () => {
    publish("4.0.0", { exitCode: 7 });
    const ctx = baseEnv();
    ok(runPinned(ctx, "4.0.0"));
    expect(shimVersion(ctx.install)).toBe("4.0.0");
    const argsFile = join(ctx.root, "args.txt");
    const run = spawnSync(
      "cmd.exe",
      [
        "/c",
        join(ctx.install, "codemap.cmd"),
        "%auth%",
        "src/%",
        "^foo$ bar",
        "plain",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, FAKE_ARGS_FILE: argsFile },
        timeout: TIMEOUT_MS,
      },
    );
    expect(run.status, `${run.stdout ?? ""}${run.stderr ?? ""}`).toBe(7);
    const seen = readAt(argsFile);
    for (const token of ["%auth%", "src/%", "^foo$ bar", "plain"]) {
      expect(seen).toContain(token);
    }
  });

  it("defaults the install folder under LOCALAPPDATA", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const localApp = join(ctx.root, "LocalApp");
    const r = runInstaller({
      ctx,
      env: {
        CODEMAP_VERSION: "1.2.3",
        CODEMAP_INSTALL: undefined,
        LOCALAPPDATA: localApp,
      },
    });
    ok(r);
    const install = join(localApp, "codemap-cli");
    expect(shimVersion(install)).toBe("1.2.3");
    expect(readAt(ctx.pathFile)).toContain(install);
  });

  const good = goodEntries("3.0.0");
  const bad = (name) => ({ members: [...good, { name, data: "x" }] });
  const noLib = { members: good.filter((m) => !m.name.startsWith("lib/")) };
  const refusals = [
    ["corrupt checksum", "9.9.9", { corrupt: true }, /SHA-256 mismatch/],
    ["missing entry", "9.9.9", { missingEntry: true }, /no entry for/],
    ["unexpected member", "3.0.0", bad("extra.txt"), /unexpected member/],
    ["absolute member", "3.0.0", bad("/evil.txt"), /escapes/],
    ["dot-dot member", "3.0.0", bad("../evil.txt"), /escapes/],
    ["drive member", "3.0.0", bad("C:/evil.txt"), /escapes/],
    ["missing lib", "3.0.0", noLib, /does not contain lib/],
  ];
  it.each(refusals)(
    "refuses %s before unpacking a good install",
    (_l, v, opts, pattern) => {
      publish(v, opts);
      const ctx = baseEnv();
      const r = runPinned(ctx, v);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(pattern);
      expect(existsSync(ctx.install)).toBe(false);
    },
  );

  it("keeps the old version when staging fails, and updates cleanly afterwards", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    publish("2.0.0", { broken: true });
    const broken = runPinned(ctx, "2.0.0");
    expect(broken.status, broken.out).toBe(1);
    expect(broken.out).toContain("does not answer --version");
    publish("2.0.0", { report: "9.9.9" });
    const wrong = runPinned(ctx, "2.0.0");
    expect(wrong.out).toContain("reports version 9.9.9, expected 2.0.0");
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
    expect(existsSync(join(ctx.install, "versions", "2.0.0"))).toBe(false);
    for (const v of ["2.0.0", "3.0.0"]) {
      publish(v);
      ok(runPinned(ctx, v));
    }
    expect(shimVersion(ctx.install)).toBe("3.0.0");
    expect(readdirSync(join(ctx.install, "versions")).sort()).toEqual([
      "2.0.0",
      "3.0.0",
    ]);
    const entries = readAt(ctx.pathFile).split(";").filter(Boolean);
    expect(entries.filter((e) => e === ctx.install)).toHaveLength(1);
  });

  it("never replaces or removes a foreign codemap.cmd", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    mkdirSync(ctx.install, { recursive: true });
    const mine = join(ctx.install, "codemap.cmd");
    writeFileSync(mine, "mine\r\n");
    const install = runPinned(ctx, "1.2.3");
    expect(install.status, install.out).toBe(1);
    expect(install.out).toContain("was not installed by this script");
    expect(readAt(mine)).toBe("mine\r\n");
    expect(readdirSync(ctx.install)).toEqual(["codemap.cmd"]);
    writeFileSync(ctx.pathFile, `${SEED_PATH};${ctx.install}`);
    const uninstall = runInstaller({ ctx, args: ["-Uninstall"] });
    expect(uninstall.status, uninstall.out).toBe(1);
    expect(uninstall.out).toContain("refusing to remove");
    expect(readAt(mine)).toBe("mine\r\n");
    expect(readAt(ctx.pathFile)).toBe(`${SEED_PATH};${ctx.install}`);
    rmSync(ctx.install, { recursive: true, force: true });
    ok(runInstaller({ ctx, args: ["-Uninstall"] }));
    expect(readAt(ctx.pathFile)).toBe(`${SEED_PATH};${ctx.install}`);
  });

  it("uninstall removes the PATH entry only when the installer added it", () => {
    publish("1.2.3");
    publish("2.0.0");
    const preExisting = baseEnv();
    writeFileSync(preExisting.pathFile, `${SEED_PATH};${preExisting.install}`);
    ok(runPinned(preExisting, "1.2.3"));
    expect(receiptOf(preExisting.install)).toContain('"path_added":false');
    ok(runInstaller({ ctx: preExisting, args: ["-Uninstall"] }));
    expect(readAt(preExisting.pathFile)).toBe(
      `${SEED_PATH};${preExisting.install}`,
    );
    const noModify = baseEnv();
    ok(
      runInstaller({
        ctx: noModify,
        args: ["-NoModifyPath"],
        env: { CODEMAP_VERSION: "1.2.3" },
      }),
    );
    expect(receiptOf(noModify.install)).toContain('"path_added":false');
    writeFileSync(noModify.pathFile, `${SEED_PATH};${noModify.install}`);
    ok(runInstaller({ ctx: noModify, args: ["-Uninstall"] }));
    expect(readAt(noModify.pathFile)).toBe(`${SEED_PATH};${noModify.install}`);
    const updated = baseEnv();
    ok(runPinned(updated, "1.2.3"));
    expect(receiptOf(updated.install)).toContain('"path_added":true');
    ok(runPinned(updated, "2.0.0"));
    expect(receiptOf(updated.install)).toContain('"path_added":true');
    ok(runInstaller({ ctx: updated, args: ["-Uninstall"] }));
    expect(readAt(updated.pathFile)).toBe(SEED_PATH);
  });

  it("refuses a versions folder that is not ours", () => {
    publish("9.9.9");
    const ctx = baseEnv();
    const foreignDir = join(ctx.install, "versions", "9.9.9");
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, "keep.txt"), "keep\n");
    const r = runPinned(ctx, "9.9.9");
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("was not installed by this script");
    expect(readAt(join(foreignDir, "keep.txt"))).toBe("keep\n");
    expect(existsSync(join(ctx.install, "codemap.cmd"))).toBe(false);
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
  });

  it("preserves empty PATH segments on add and on uninstall", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    writeFileSync(ctx.pathFile, "a;;b;");
    ok(runPinned(ctx, "1.2.3"));
    expect(readAt(ctx.pathFile)).toBe(`a;;b;;${ctx.install}`);
    ok(runInstaller({ ctx, args: ["-Uninstall"] }));
    expect(readAt(ctx.pathFile)).toBe("a;;b;");
  });

  it("normalises mixed slashes so uninstall finds the same PATH entry", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const slashInstall = ctx.install.replaceAll("\\", "/");
    ok(
      runInstaller({
        ctx,
        env: { CODEMAP_VERSION: "1.2.3", CODEMAP_INSTALL: slashInstall },
      }),
    );
    expect(readAt(ctx.pathFile)).toBe(`${SEED_PATH};${ctx.install}`);
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    ok(runInstaller({ ctx, args: ["-Uninstall"] }));
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
  });

  it("uninstall via CODEMAP_UNINSTALL=1 removes only what the installer made", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    writeFileSync(join(ctx.install, "notes.txt"), "foreign\n");
    const r = runInstaller({ ctx, env: { CODEMAP_UNINSTALL: "1" } });
    ok(r);
    expect(existsSync(join(ctx.install, "codemap.cmd"))).toBe(false);
    expect(existsSync(join(ctx.install, ".codemap-installer"))).toBe(false);
    expect(existsSync(join(ctx.install, "versions"))).toBe(false);
    expect(readdirSync(ctx.install)).toEqual(["notes.txt"]);
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
    const again = runInstaller({ ctx, env: { CODEMAP_UNINSTALL: "1" } });
    ok(again);
    expect(again.out).toContain("nothing to uninstall");
  });

  it("handles ARM64 and other Windows architectures", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const arm = runInstaller({
      ctx,
      env: { CODEMAP_VERSION: "1.2.3", PROCESSOR_ARCHITECTURE: "ARM64" },
    });
    ok(arm);
    expect(arm.out).toContain("no program for ARM64");
    expect(arm.out).toContain("emulation");
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    publish("1.4.0");
    const own = publish("1.4.0", { arch: "arm64" });
    const native = runPinned(ctx, "1.4.0", {
      env: { PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_ARCHITEW6432: "ARM64" },
    });
    ok(native);
    expect(native.out).toContain("windows/arm64");
    expect(native.out).not.toContain("emulation");
    expect(shimVersion(ctx.install)).toBe("1.4.0");
    const local = runInstaller({
      ctx,
      args: ["-Archive", own.archivePath],
      env: { PROCESSOR_ARCHITECTURE: "ARM64" },
    });
    ok(local);
    if (process.arch === "x64") {
      const wrong = runInstaller({ args: ["-Archive", own.archivePath] });
      expect(wrong.status, wrong.out).toBe(1);
      expect(wrong.out).toContain("is for Windows on ARM");
    }
    const armUninstall = runInstaller({
      ctx,
      args: ["-Uninstall"],
      env: { PROCESSOR_ARCHITECTURE: "ARM64" },
    });
    ok(armUninstall);
    expect(armUninstall.out).not.toContain("emulation");
    const x86 = runInstaller({
      ctx: baseEnv(),
      env: { CODEMAP_VERSION: "1.2.3", PROCESSOR_ARCHITECTURE: "x86" },
    });
    expect(x86.status, x86.out).toBe(1);
    expect(x86.out).toContain(NPM_HINT);
    expect(existsSync(x86.install)).toBe(false);
  });

  it("refuses a bad version and unsafe install folders; -Help hides the seam", () => {
    const ctx = baseEnv();
    const badVersion = runPinned(ctx, "..");
    expect(badVersion.status, badVersion.out).toBe(1);
    expect(badVersion.out).toContain("bad version");
    const relative = runInstaller({
      ctx,
      env: { CODEMAP_INSTALL: "relative/path" },
    });
    expect(relative.status, relative.out).toBe(1);
    expect(relative.out).toContain("must be an absolute path");
    const dotDot = runInstaller({
      ctx,
      env: { CODEMAP_INSTALL: `${ctx.root}\\a\\..\\b` },
    });
    expect(dotDot.out).toContain("must not contain ..");
    expect(existsSync(ctx.install)).toBe(false);
    const semicolon = runInstaller({
      ctx,
      env: { CODEMAP_INSTALL: `${ctx.root}\\my;tools` },
    });
    expect(semicolon.status, semicolon.out).toBe(1);
    expect(semicolon.out).toContain("must not contain ';'");
    expect(existsSync(join(ctx.root, "my;tools"))).toBe(false);
    for (const badPath of ["C:codemap", "\\codemap"]) {
      const badRoot = runInstaller({ ctx, env: { CODEMAP_INSTALL: badPath } });
      expect(badRoot.status, badRoot.out).toBe(1);
      expect(badRoot.out).toContain("must be an absolute path");
    }
    const unknown = runInstaller({ ctx, args: ["-Unistall"] });
    expect(unknown.status, unknown.out).toBe(1);
    expect(unknown.out).toContain("usage:");
    expect(unknown.out).toContain("unknown parameter");
    expect(existsSync(ctx.install)).toBe(false);
    const help = runInstaller({ args: ["-Help"] });
    ok(help);
    for (const knob of ["CODEMAP_VERSION", "CODEMAP_INSTALL", "-Uninstall"]) {
      expect(help.out).toContain(knob);
    }
    expect(help.out).toContain("-Archive");
    expect(help.out).not.toContain("CODEMAP_TEST");
  });

  function runIex(ctx, body, extraEnv = {}) {
    const env = mergedEnv(ctx.env, { CODEMAP_PS1: INSTALL_PS1, ...extraEnv });
    const result = spawnSync(
      SHELL,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        body,
      ],
      { encoding: "utf8", env, timeout: TIMEOUT_MS },
    );
    return {
      status: result.status,
      out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    };
  }

  it("runs through iex and a truncated iex installs nothing", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const body = "iex ([IO.File]::ReadAllText($env:CODEMAP_PS1)); ";
    const installed = runIex(
      ctx,
      `${body}('ver=' + (codemap --version)); 'after-iex'`,
      {
        CODEMAP_VERSION: "1.2.3",
      },
    );
    expect(installed.status, installed.out).toBe(0);
    expect(installed.out).toContain("ver=1.2.3");
    expect(installed.out).toContain("after-iex");
    publish("2.0.0", { corrupt: true });
    const failed = runIex(ctx, `${body}'after-iex'`, {
      CODEMAP_VERSION: "2.0.0",
    });
    expect(failed.status, failed.out).toBe(0);
    expect(failed.out).toContain("SHA-256 mismatch");
    expect(failed.out).toContain("after-iex");
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    const truncBody =
      "iex ([IO.File]::ReadAllText($env:CODEMAP_PS1).Substring(0, 300))";
    const truncCtx = baseEnv();
    runIex(truncCtx, truncBody, { CODEMAP_VERSION: "1.2.3" });
    expect(existsSync(truncCtx.install)).toBe(false);
  });

  let holdCounter = 0;
  async function holdLock(ctx, path, share) {
    const ready = join(ctx.root, `held-${++holdCounter}.flag`);
    const script = [
      `$f = [IO.File]::Open($env:HOLD_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::${share})`,
      "[IO.File]::WriteAllText($env:HOLD_READY, 'held')",
      "Start-Sleep -Seconds 120",
    ].join("; ");
    let err = "";
    const holder = spawn(
      SHELL,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        env: { ...process.env, HOLD_PATH: path, HOLD_READY: ready },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    holder.stderr.on("data", (c) => {
      err += c;
    });
    for (let i = 0; i < 200 && !existsSync(ready); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(existsSync(ready), err).toBe(true);
    return async () => {
      holder.kill();
      await Promise.race([
        new Promise((r) => holder.once("exit", r)),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
    };
  }

  it("a failed switch rolls back receipt, PATH and version folders", async () => {
    publish("1.2.3");
    publish("2.0.0");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    const pathBefore = readAt(ctx.pathFile);
    const release = await holdLock(
      ctx,
      join(ctx.install, "codemap.cmd"),
      "Read",
    );
    try {
      const r = runPinned(ctx, "2.0.0");
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("could not switch");
      expect(readAt(ctx.pathFile)).toBe(pathBefore);
      expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
      expect(readdirSync(join(ctx.install, "versions"))).toEqual(["1.2.3"]);
      expect(readdirSync(ctx.install).sort()).toEqual([
        ".codemap-installer",
        "codemap.cmd",
        "versions",
      ]);
    } finally {
      await release();
    }
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    ok(runPinned(ctx, "2.0.0"));
    expect(shimVersion(ctx.install)).toBe("2.0.0");
  });

  it("reinstalling the same version rolls back when the switch fails", async () => {
    publish("1.2.3");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    const pathBefore = readAt(ctx.pathFile);
    const release = await holdLock(
      ctx,
      join(ctx.install, "codemap.cmd"),
      "Read",
    );
    try {
      const r = runPinned(ctx, "1.2.3");
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("could not switch");
      expect(readAt(ctx.pathFile)).toBe(pathBefore);
      expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
      expect(readdirSync(join(ctx.install, "versions"))).toEqual(["1.2.3"]);
      expect(readdirSync(ctx.install).sort()).toEqual([
        ".codemap-installer",
        "codemap.cmd",
        "versions",
      ]);
    } finally {
      await release();
    }
    expect(shimVersion(ctx.install)).toBe("1.2.3");
  });

  it("uninstall fails while codemap is still running and changes nothing", async () => {
    publish("1.2.3");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    const pathBefore = readAt(ctx.pathFile);
    const releaseShim = await holdLock(
      ctx,
      join(ctx.install, "codemap.cmd"),
      "None",
    );
    try {
      const r = runInstaller({ ctx, args: ["-Uninstall"] });
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("codemap is still running");
      expect(readAt(ctx.pathFile)).toBe(pathBefore);
      expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
    } finally {
      await releaseShim();
    }
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    expect(readdirSync(join(ctx.install, "versions"))).toEqual(["1.2.3"]);
    const ctx2 = baseEnv();
    ok(runPinned(ctx2, "1.2.3"));
    const pathBefore2 = readAt(ctx2.pathFile);
    const heldFile = join(ctx2.install, "versions", "1.2.3", "codemap.cmd");
    const releaseFile = await holdLock(ctx2, heldFile, "None");
    try {
      const r2 = runInstaller({ ctx: ctx2, args: ["-Uninstall"] });
      expect(r2.status, r2.out).toBe(1);
      expect(r2.out).toContain("codemap is still running");
      expect(readAt(ctx2.pathFile)).toBe(pathBefore2);
      expect(receiptOf(ctx2.install)).toContain('"version":"1.2.3"');
    } finally {
      await releaseFile();
    }
    expect(shimVersion(ctx2.install)).toBe("1.2.3");
    expect(readdirSync(join(ctx2.install, "versions"))).toEqual(["1.2.3"]);
    ok(runInstaller({ ctx: ctx2, args: ["-Uninstall"] }));
    expect(readAt(ctx2.pathFile)).toBe(SEED_PATH);
    ok(runInstaller({ ctx, args: ["-Uninstall"] }));
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
    expect(existsSync(ctx.install)).toBe(false);
  });

  it("an update while codemap.cmd is held open fails and keeps the old version", async () => {
    publish("1.2.3");
    publish("2.0.0");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    const pathBefore = readAt(ctx.pathFile);
    const shim = join(ctx.install, "codemap.cmd");
    const ready = join(ctx.root, "held.flag");
    const holdScript = [
      "$f = [IO.File]::Open($env:HOLD_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)",
      "[IO.File]::WriteAllText($env:HOLD_READY, 'held')",
      "Start-Sleep -Seconds 120",
    ].join("; ");
    let holderErr = "";
    const holder = spawn(
      SHELL,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        holdScript,
      ],
      {
        env: { ...process.env, HOLD_PATH: shim, HOLD_READY: ready },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    holder.stderr.on("data", (c) => {
      holderErr += c;
    });
    try {
      for (let i = 0; i < 200 && !existsSync(ready); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(existsSync(ready), holderErr).toBe(true);
      const locked = runPinned(ctx, "2.0.0");
      expect(locked.status, locked.out).toBe(1);
      expect(locked.out).toMatch(
        /cannot read|cannot access|being used by another process/i,
      );
      expect(readAt(ctx.pathFile)).toBe(pathBefore);
      expect(receiptOf(ctx.install)).toContain('"version":"1.2.3"');
      expect(readdirSync(join(ctx.install, "versions"))).toEqual(["1.2.3"]);
      expect(readdirSync(ctx.install).sort()).toEqual([
        ".codemap-installer",
        "codemap.cmd",
        "versions",
      ]);
    } finally {
      holder.kill();
      await Promise.race([
        new Promise((r) => holder.once("exit", r)),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
    }
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    ok(runPinned(ctx, "2.0.0"));
    expect(shimVersion(ctx.install)).toBe("2.0.0");
  });

  it("uninstall waits out a briefly locked file and fails once a lock lasts", async () => {
    publish("1.2.3");
    const ctx = baseEnv();
    ok(runPinned(ctx, "1.2.3"));
    const heldFile = join(ctx.install, "versions", "1.2.3", "codemap.cmd");
    const ready = join(ctx.root, "brief-held.flag");
    const script = [
      "$f = [IO.File]::Open($env:HOLD_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)",
      "[IO.File]::WriteAllText($env:HOLD_READY, 'held')",
      "Start-Sleep -Milliseconds 1500",
      "$f.Close()",
    ].join("; ");
    let holderErr = "";
    const holder = spawn(
      SHELL,
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
      ],
      {
        env: { ...process.env, HOLD_PATH: heldFile, HOLD_READY: ready },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    holder.stderr.on("data", (c) => {
      holderErr += c;
    });
    for (let i = 0; i < 200 && !existsSync(ready); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(existsSync(ready), holderErr).toBe(true);
    const brief = runInstaller({ ctx, args: ["-Uninstall"] });
    ok(brief);
    await Promise.race([
      new Promise((r) => holder.once("exit", r)),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
    expect(existsSync(ctx.install)).toBe(false);
    const ctx2 = baseEnv();
    ok(runPinned(ctx2, "1.2.3"));
    const pathBefore2 = readAt(ctx2.pathFile);
    const release = await holdLock(
      ctx2,
      join(ctx2.install, "versions", "1.2.3", "codemap.cmd"),
      "None",
    );
    try {
      const locked = runInstaller({ ctx: ctx2, args: ["-Uninstall"] });
      expect(locked.status, locked.out).toBe(1);
      expect(locked.out).toContain("codemap is still running");
      expect(readAt(ctx2.pathFile)).toBe(pathBefore2);
      expect(receiptOf(ctx2.install)).toContain('"version":"1.2.3"');
      expect(readdirSync(join(ctx2.install, "versions"))).toEqual(["1.2.3"]);
    } finally {
      await release();
    }
    expect(shimVersion(ctx2.install)).toBe("1.2.3");
    ok(runInstaller({ ctx: ctx2, args: ["-Uninstall"] }));
    expect(readAt(ctx2.pathFile)).toBe(SEED_PATH);
  });
});

describeNonWindowsPwsh("install.ps1 on non-Windows", () => {
  it("is refused with the npm hint and writes nothing", () => {
    const ctx = baseEnv();
    const r = runInstaller({ ctx, env: { CODEMAP_VERSION: "1.2.3" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(NPM_HINT);
    expect(existsSync(ctx.install)).toBe(false);
  });

  // The download paths sit behind the Windows checks, so spoof just enough
  // of Windows to reach them: OS env, a Windows-style install path, and a
  // C: drive defined by a temp-home profile (the path checks need it).
  // Every test here fails at a download, before anything installs.
  function runSpoofedInstall(over = {}) {
    const ctx = over.ctx ?? baseEnv();
    const fakeHome = tempDir("codemap-ps-fake-home-");
    const fakeRoot = join(fakeHome, "croot");
    mkdirSync(fakeRoot, { recursive: true });
    const profileDir = join(fakeHome, ".config", "powershell");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, "Microsoft.PowerShell_profile.ps1"),
      `New-PSDrive -Name C -PSProvider FileSystem -Root '${fakeRoot.replaceAll("'", "''")}' | Out-Null\n`,
    );
    const env = mergedEnv(ctx.env, {
      HOME: fakeHome,
      XDG_CONFIG_HOME: join(fakeHome, ".config"),
      OS: "Windows_NT",
      CODEMAP_INSTALL: "C:/codemap-cli",
      ...over.env,
    });
    const result = spawnSync(SHELL, ["-NonInteractive", "-File", INSTALL_PS1], {
      encoding: "utf8",
      env,
      timeout: TIMEOUT_MS,
    });
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    return { ...ctx, result, status: result.status, out };
  }

  it("reports a 404 archive download as a missing archive", () => {
    const r = runSpoofedInstall({ env: { CODEMAP_VERSION: "8.8.8" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(
      "no standalone archive for codemap 8.8.8 (windows/amd64) yet",
    );
    expect(r.out).toContain(NPM_HINT);
  });

  it("reports a 500 archive download as a failed download, not a missing archive", () => {
    publish("1.2.3");
    setFailure(500, ".zip");
    const r = runSpoofedInstall({ env: { CODEMAP_VERSION: "1.2.3" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain(".zip");
    expect(r.out).toContain("HTTP 500");
    expect(r.out).not.toContain("no standalone archive for codemap 1.2.3");
    expect(r.out).toContain(NPM_HINT);
  });

  it("reports a refused archive download as a failed download", async () => {
    const r = runSpoofedInstall({
      env: {
        CODEMAP_VERSION: "1.2.3",
        CODEMAP_DOWNLOAD_URL: await refusedBase(),
      },
    });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain(".zip");
    expect(r.out).not.toContain("no standalone archive for codemap 1.2.3");
  });

  it("reports a 500 checksums download as a failed download", () => {
    publish("1.2.3");
    setFailure(500, "checksums.txt");
    const r = runSpoofedInstall({ env: { CODEMAP_VERSION: "1.2.3" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("checksums.txt");
    expect(r.out).toContain("HTTP 500");
  });

  it("reports a refused latest lookup as a failed download", async () => {
    const r = runSpoofedInstall({
      env: {
        CODEMAP_VERSION: "latest",
        CODEMAP_DOWNLOAD_URL: await refusedBase(),
      },
    });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("/latest");
    expect(r.out).not.toContain("no standalone archive");
  });

  it("reports a 500 latest lookup as a failed download", () => {
    setFailure(500, "/latest");
    const r = runSpoofedInstall({ env: { CODEMAP_VERSION: "latest" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("download failed:");
    expect(r.out).toContain("/latest");
    expect(r.out).toContain("HTTP 500");
    expect(r.out).not.toContain("latest did not redirect");
    expect(r.out).not.toContain("no standalone archive");
  });

  it("reports a 404 latest lookup like a missing archive", () => {
    setFailure(404, "/latest");
    const r = runSpoofedInstall({ env: { CODEMAP_VERSION: "latest" } });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(
      "no standalone archive for codemap (latest release) yet",
    );
    expect(r.out).toContain(NPM_HINT);
  });
});
