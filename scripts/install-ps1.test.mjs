import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";

import contract from "../release/contract.json" with { type: "json" };

const { existsSync, mkdirSync, mkdtempSync, readFileSync } = fs;
const { readdirSync, rmSync, writeFileSync } = fs;
const INSTALL_PS1 = join(import.meta.dirname, "install.ps1");
const SHELL = process.env.CODEMAP_TEST_SHELL || "pwsh";
const probe = spawnSync(SHELL, ["-NoProfile", "-Command", "exit 0"]);
const describePwsh = probe.status === 0 ? describe : describe.skip;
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
function fakeCmd(version, { broken = false, report } = {}) {
  if (broken) return "@echo off\r\necho broken >&2\r\nexit /b 1\r\n";
  return `@echo off\r\nif "%1"=="--version" echo ${report ?? version}\r\n`;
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
const archiveNameFor = (v) => winRow.file.replace("{version}", v);

let serveRoot,
  server,
  downloadBase,
  latestVersion = "1.2.3";
function publish(version, opts = {}) {
  const name = archiveNameFor(version);
  const bytes = zipBytes(opts.members ?? goodEntries(version, opts));
  const dir = join(serveRoot, "@stainless-code", `codemap@${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  const hash = opts.corrupt ? "0".repeat(64) : sha256(bytes);
  const sums = opts.missingEntry ? `${hash}  x.zip\n` : `${hash}  ${name}\n`;
  writeFileSync(join(dir, "checksums.txt"), sums);
  return { archivePath: join(dir, name) };
}
beforeAll(async () => {
  serveRoot = mkdtempSync(join(tmpdir(), "codemap-ps-serve-"));
  server = createServer((req, res) => {
    const send = (code, body = "", head = {}) => {
      res.writeHead(code, head);
      res.end(body);
    };
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    if (path.endsWith("/latest")) {
      return send(302, "", {
        location: `/releases/tag/@stainless-code%2Fcodemap@${latestVersion}`,
      });
    }
    if (path.startsWith("/releases/tag/")) return send(200);
    if (!path.startsWith("/releases/download/")) return send(404, "not found");
    const rel = decodeURIComponent(path.slice("/releases/download/".length));
    try {
      return send(200, readFileSync(join(serveRoot, rel)));
    } catch {
      return send(404, "not found");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  downloadBase = `http://127.0.0.1:${server.address().port}/releases/download`;
});
afterAll(() => server?.close());

function baseEnv() {
  const root = mkdtempSync(join(tmpdir(), "codemap-ps-home-"));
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
  }).stdout.trim();
const readAt = (p) => readFileSync(p, "utf8");
const receiptOf = (dir) => readAt(join(dir, ".codemap-installer"));

it("matches release/contract.json for windows/amd64 and stays under 350 lines", () => {
  const script = readFileSync(INSTALL_PS1, "utf8");
  const grab = (name) => {
    const m = script.match(new RegExp(`\\$${name} = '([^']*)'`));
    expect(m, name).not.toBeNull();
    return m[1];
  };
  expect(grab("TagPrefix")).toBe(contract.tagPrefix);
  expect(grab("Checksums")).toBe(contract.checksums);
  expect(grab("Members").split(" ")).toEqual(winRow.members);
  expect(grab("ArchiveTemplate").replace("{version}", "1.2.3")).toBe(
    archiveNameFor("1.2.3"),
  );
  expect(`${grab("RepoBase")}/${contract.tagPrefix}{version}`).toBe(
    contract.urls.releaseBase,
  );
  const lines = script.split("\n").length - (script.endsWith("\n") ? 1 : 0);
  expect(lines).toBeLessThan(350);
  expect(script.trimEnd().split("\n").at(-1)).toBe("Invoke-CodemapInstaller");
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
    latestVersion = "1.2.3";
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
    expect(readAt(ctx.pathFile)).toBe(SEED_PATH);
    rmSync(ctx.install, { recursive: true, force: true });
    ok(runInstaller({ ctx, args: ["-Uninstall"] }));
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

  it("handles ARM64, other architectures and non-Windows", () => {
    publish("1.2.3");
    const ctx = baseEnv();
    const arm = runInstaller({
      ctx,
      env: { CODEMAP_VERSION: "1.2.3", PROCESSOR_ARCHITECTURE: "ARM64" },
    });
    ok(arm);
    const lines = arm.out.split(/\r?\n/).filter((l) => l.includes("ARM64"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("emulation");
    expect(shimVersion(ctx.install)).toBe("1.2.3");
    const x86 = runInstaller({
      ctx: baseEnv(),
      env: { CODEMAP_VERSION: "1.2.3", PROCESSOR_ARCHITECTURE: "x86" },
    });
    expect(x86.status, x86.out).toBe(1);
    expect(x86.out).toContain(NPM_HINT);
    expect(existsSync(x86.install)).toBe(false);
    const notWindows = runInstaller({
      ctx: baseEnv(),
      env: { CODEMAP_VERSION: "1.2.3", OS: undefined },
    });
    expect(notWindows.status, notWindows.out).toBe(1);
    expect(notWindows.out).toContain(NPM_HINT);
    expect(existsSync(notWindows.install)).toBe(false);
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
      env: { CODEMAP_INSTALL: join(ctx.root, "a", "..", "b") },
    });
    expect(dotDot.out).toContain("must not contain ..");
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
      { encoding: "utf8", env },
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
    const installed = runIex(ctx, `${body}codemap --version; 'after-iex'`, {
      CODEMAP_VERSION: "1.2.3",
    });
    expect(installed.status, installed.out).toBe(0);
    expect(installed.out).toContain("1.2.3");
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
});
