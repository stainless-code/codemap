import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  it as anyIt,
  setDefaultTimeout,
} from "bun:test";

setDefaultTimeout(30000);
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";

const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync } = fs;
const { readFileSync, readdirSync, readlinkSync, rmSync } = fs;
const { symlinkSync, writeFileSync } = fs;
import { tmpdir } from "node:os";
import { join } from "node:path";

import contract from "../release/contract.json" with { type: "json" };

const isWindows = process.platform === "win32";
const it = isWindows ? anyIt.skip : anyIt;
const INSTALL_SH = join(import.meta.dirname, "install.sh");
const SYSTEM_PATH = "/usr/bin:/bin";
const NPM_HINT = "npm install -g @stainless-code/codemap";
const shOut = (c) => spawnSync("/bin/sh", ["-c", c]).stdout.toString();
const REAL_MV = isWindows ? "" : shOut("command -v mv").trim();
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const F = (name, arg) => ({ kind: "file", name, arg });
const S = (name, arg) => ({ kind: "symlink", name, arg });
const H = (name, arg) => ({ kind: "hardlink", name, arg });
const D = (name) => ({ kind: "dir", name });

function fakeCodemap(version, { broken = false, report } = {}) {
  if (broken) return "#!/bin/sh\necho broken >&2\nexit 1\n";
  const shown = report ?? version;
  return `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${shown}"; exit 0; fi\necho x "$@"\n`;
}
function writeStage(stage, version, options) {
  mkdirSync(join(stage, "lib", "dist"), { recursive: true });
  mkdirSync(join(stage, "lib", "runtime"), { recursive: true });
  writeFileSync(join(stage, "codemap"), fakeCodemap(version, options), {
    mode: 0o755,
  });
  const files = [
    ["LICENSE", "fake license\n"],
    ["README.md", "# fake\n"],
  ];
  const libs = [
    ["lib/dist/index.mjs", "// fake\n"],
    ["lib/runtime/node", "fake node\n"],
  ];
  for (const [p, c] of [...files, ...libs]) writeFileSync(join(stage, p), c);
}
function tarStage(stage, archivePath) {
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  const members = ["codemap", "LICENSE", "README.md", "lib"];
  const args = ["-czf", archivePath, "-C", stage, ...members];
  const r = spawnSync("tar", args, { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
}
function craftArchive(archivePath, members) {
  const builder = archivePath + ".builder.py";
  writeFileSync(
    builder,
    [
      "import base64, io, sys, tarfile",
      "out, spec = sys.argv[1], sys.argv[2]",
      "with tarfile.open(out, 'w:gz') as tf:",
      "    for line in spec.splitlines():",
      "        kind, name, arg = (line.split('\\t') + ['', ''])[:3]",
      "        arg = base64.b64decode(arg).decode() if arg else ''",
      "        ti = tarfile.TarInfo(name)",
      "        if kind == 'symlink': ti.type = tarfile.SYMTYPE; ti.linkname = arg; tf.addfile(ti)",
      "        elif kind == 'hardlink': ti.type = tarfile.LNKTYPE; ti.linkname = arg; tf.addfile(ti)",
      "        elif kind == 'fifo': ti.type = tarfile.FIFOTYPE; tf.addfile(ti)",
      "        elif kind == 'file':",
      "            data = arg.encode(); ti.size = len(data); ti.mode = 0o755; tf.addfile(ti, io.BytesIO(data))",
      "        else: ti.type = tarfile.DIRTYPE; ti.mode = 0o755; tf.addfile(ti)",
      "",
    ].join("\n"),
  );
  const spec = members
    .map(
      (m) =>
        `${m.kind}\t${m.name}\t${Buffer.from(m.arg ?? "").toString("base64")}`,
    )
    .join("\n");
  const r = spawnSync("python3", [builder, archivePath, spec], {
    encoding: "utf8",
  });
  rmSync(builder, { force: true });
  if (r.status !== 0) throw new Error(`craft failed: ${r.stderr}`);
}
const goodMembers = (v) => [
  F("codemap", fakeCodemap(v)),
  F("LICENSE", "fake license\n"),
  F("README.md", "# fake\n"),
  F("lib/dist/index.mjs", "// fake\n"),
];
const archiveNameFor = (version, os = "linux", arch = "amd64") =>
  contract.archives
    .find((e) => e.goos === os && e.goarch === arch)
    .file.replace("{version}", version);

let serveRoot, serverProcess, downloadBase, fakeBin;
function fakeTool(dir, name, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
let failArmed = false;
function setLatest(version, style = "mixed") {
  failArmed = false;
  const body = { latestVersion: version, latestStyle: style };
  writeFileSync(join(serveRoot, "control.json"), JSON.stringify(body));
}
function setFailure(status, contains) {
  const body = {
    latestVersion: "1.2.3",
    latestStyle: "mixed",
    failStatus: status,
    failContains: contains,
  };
  writeFileSync(join(serveRoot, "control.json"), JSON.stringify(body));
  failArmed = true;
}
async function refusedBase() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return `http://127.0.0.1:${port}/releases/download`;
}
function serveRelease(version, name, bytes, checksums) {
  const dir = join(serveRoot, "@stainless-code", `codemap@${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, "checksums.txt"), checksums);
}
function publish(version, opts = {}) {
  const { corrupt, missingEntry, members } = opts;
  const { os = "linux", arch = "amd64" } = opts;
  const dir = mkdtempSync(join(tmpdir(), "codemap-fake-release-"));
  const name = archiveNameFor(version, os, arch);
  const archivePath = join(dir, name);
  if (members) {
    craftArchive(archivePath, members);
  } else {
    const stage = join(dir, "stage");
    mkdirSync(stage, { recursive: true });
    writeStage(stage, version, opts);
    tarStage(stage, archivePath);
  }
  const bytes = readFileSync(archivePath);
  const hash = corrupt ? "0".repeat(64) : sha256(bytes);
  const entry = missingEntry
    ? `${hash}  codemap_0.0.0_other.tar.gz\n`
    : `${hash}  ${name}\n`;
  writeFileSync(join(dir, "checksums.txt"), entry);
  serveRelease(version, name, bytes, entry);
  return { archivePath };
}

beforeAll(async () => {
  if (isWindows) return;
  serveRoot = mkdtempSync(join(tmpdir(), "codemap-fake-serve-"));
  fakeBin = join(serveRoot, "fakebin");
  fakeTool(
    fakeBin,
    "uname",
    'case "$1" in -m) echo "${FAKE_UNAME_M:-x86_64}";; *) echo "${FAKE_UNAME_S:-Linux}";; esac',
  );
  fakeTool(fakeBin, "sysctl", 'echo "${FAKE_TRANSLATED:-0}"');
  fakeTool(fakeBin, "ldd", '[ "$FAKE_MUSL" = 1 ] && echo musl || echo glibc');
  const serverScript = join(serveRoot, "server.mjs");
  writeFileSync(
    serverScript,
    `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
const root = process.env.SERVE_ROOT;
const server = createServer((req, res) => {
  try {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const send = (code, body, head) => { res.writeHead(code, head); res.end(body); };
  const c = JSON.parse(readFileSync(join(root, 'control.json'), 'utf8'));
  if (c.failStatus && path.includes(c.failContains || '')) return send(c.failStatus, 'injected failure');
  if (path.endsWith('/latest')) {
    const tag = c.latestStyle === 'encoded40' ? '%40stainless-code%2Fcodemap%40' : '@stainless-code%2Fcodemap@';
    return send(302, null, { location: '/releases/tag/' + tag + c.latestVersion });
  }
  if (path.startsWith('/releases/tag/')) return send(200);
  const rel = decodeURIComponent(path.replace('/releases/download/', ''));
  try { send(200, readFileSync(join(root, rel))); } catch { send(404, 'not found'); }
  } catch { try { send(500, 'server error'); } catch {} }
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
`,
  );
  setLatest("1.2.3");
  serverScriptPath = serverScript;
  await startServer();
});

let serverScriptPath;
async function startServer() {
  const env = { ...process.env, SERVE_ROOT: serveRoot };
  serverProcess = spawn(process.execPath, [serverScriptPath], {
    env,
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
  if (isWindows) return;
  if (failArmed) setLatest("1.2.3");
  if (serverProcess && serverProcess.exitCode === null && !serverProcess.killed)
    return;
  await startServer();
});
afterAll(() => serverProcess?.kill());

function makeHome(prefix = "codemap-home-") {
  const home = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(home, ".bashrc"), "# user rc\nexport EDITOR=vim\n");
  return home;
}
function runInstaller(o = {}) {
  const home = o.home ?? makeHome();
  const env = { HOME: home, PATH: o.path ?? `${fakeBin}:${SYSTEM_PATH}` };
  env.SHELL = "/bin/bash";
  env.CODEMAP_DOWNLOAD_URL = downloadBase;
  if (o.install !== undefined) env.CODEMAP_INSTALL = o.install;
  Object.assign(env, o.env);
  const first = o.script === undefined ? INSTALL_SH : "-s";
  const result = spawnSync(o.shell ?? "/bin/sh", [first, ...(o.args ?? [])], {
    input: o.script,
    encoding: "utf8",
    env,
    timeout: 30000,
  });
  return { home, result };
}
const runV = (home, version, over = {}) =>
  runInstaller({
    home,
    ...over,
    env: { CODEMAP_VERSION: version, ...over.env },
  });
const ok = (r) => expect(r.result.status, r.result.stderr).toBe(0);
const readProfile = (home) => readFileSync(join(home, ".bashrc"), "utf8");
const versionOf = (install) =>
  spawnSync(join(install, "codemap"), ["--version"]).stdout.toString().trim();
const receiptOf = (install) =>
  readFileSync(join(install, ".codemap-installer"), "utf8");

it("matches release/contract.json for the four Unix platforms", () => {
  const script = readFileSync(INSTALL_SH, "utf8");
  const grab = (name) => {
    const m = script.match(new RegExp(`${name}='([^']*)'`));
    expect(m, name).not.toBeNull();
    return m[1];
  };
  expect(grab("TAG_PREFIX")).toBe(contract.tagPrefix);
  expect(grab("MEMBERS").split(" ")).toEqual(contract.archives[0].members);
  const unix = contract.archives.filter((e) => e.goos !== "windows");
  const want = unix.map((e) => `${e.goos}/${e.goarch}`);
  expect(grab("RELEASED_PLATFORMS").split(" ")).toEqual(want);
  for (const entry of unix) {
    expect(entry.members).toEqual(contract.archives[0].members);
    const t = grab("ARCHIVE_TEMPLATE");
    const built = t
      .replace("{version}", "1.2.3")
      .replace("{goos}", entry.goos)
      .replace("{goarch}", entry.goarch);
    expect(built).toBe(entry.file.replace("{version}", "1.2.3"));
  }
  expect(`${grab("REPO_BASE")}/${contract.tagPrefix}{version}`).toBe(
    contract.urls.releaseBase,
  );
});

it("explains when no archive exists for the requested version", () => {
  const { result } = runV(makeHome(), "8.8.8");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("no standalone archive for codemap 8.8.8");
  expect(result.stderr).toContain(NPM_HINT);
});

it("reports a 500 archive download as a failed download, not a missing archive", () => {
  publish("1.2.3");
  setFailure(500, ".tar.gz");
  const { result } = runV(makeHome(), "1.2.3");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("download failed:");
  expect(result.stderr).toContain("HTTP 500");
  expect(result.stderr).not.toContain(
    "no standalone archive for codemap 1.2.3",
  );
  expect(result.stderr).toContain(NPM_HINT);
});

it("reports a refused archive download with curl's reason", async () => {
  const { result } = runInstaller({
    env: {
      CODEMAP_VERSION: "1.2.3",
      CODEMAP_DOWNLOAD_URL: await refusedBase(),
    },
  });
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("download failed:");
  expect(result.stderr).toContain("(7)");
  expect(result.stderr).not.toContain(
    "no standalone archive for codemap 1.2.3",
  );
});

it("reports a 404 checksums download like a missing archive", () => {
  publish("1.2.3");
  setFailure(404, "checksums.txt");
  const { result } = runV(makeHome(), "1.2.3");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("no standalone archive for codemap 1.2.3");
  expect(result.stderr).toContain(NPM_HINT);
});

it("reports a 500 checksums download as a failed download", () => {
  publish("1.2.3");
  setFailure(500, "checksums.txt");
  const { result } = runV(makeHome(), "1.2.3");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("download failed:");
  expect(result.stderr).toContain("checksums.txt");
  expect(result.stderr).toContain("HTTP 500");
});

it("reports a 500 latest lookup as a failed download", () => {
  setFailure(500, "/latest");
  const { result } = runV(makeHome(), "latest");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("download failed:");
  expect(result.stderr).toContain("/latest");
  expect(result.stderr).toContain("HTTP 500");
  expect(result.stderr).not.toContain("no standalone archive");
});

it("reports a refused latest lookup with curl's reason", async () => {
  const { result } = runInstaller({
    env: {
      CODEMAP_VERSION: "latest",
      CODEMAP_DOWNLOAD_URL: await refusedBase(),
    },
  });
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain("download failed:");
  expect(result.stderr).toContain("/latest");
  expect(result.stderr).toContain("(7)");
  expect(result.stderr).not.toContain("no standalone archive");
});

it("reports a 404 latest lookup like a missing archive", () => {
  setFailure(404, "/latest");
  const { result } = runV(makeHome(), "latest");
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(
    "no standalone archive for codemap (latest release) yet",
  );
  expect(result.stderr).toContain(NPM_HINT);
});

it("installs from a file:// download base (local mirror)", () => {
  publish("1.2.3");
  const mirror = join(serveRoot, "mirror");
  mkdirSync(join(mirror, "@stainless-code"), { recursive: true });
  symlinkSync(
    join(serveRoot, "@stainless-code", "codemap@1.2.3"),
    join(mirror, "@stainless-code", "codemap@1.2.3"),
  );
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  const { result } = runV(home, "1.2.3", {
    env: { CODEMAP_DOWNLOAD_URL: `file://${mirror}` },
  });
  ok({ result });
  expect(versionOf(install)).toBe("1.2.3");
});

it("installs a pinned version with receipt and one PATH line", () => {
  publish("1.2.3");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  const { result } = runV(home, "1.2.3");
  ok({ result });
  expect(versionOf(install)).toBe("1.2.3");
  expect(receiptOf(install)).toContain('"version":"1.2.3"');
  expect(readProfile(home).match(/# codemap installer/g)).toHaveLength(1);
});

it.each([
  ["mixed", "1.2.3"],
  ["encoded40", "1.2.4"],
])("resolves latest from a %s redirect", (style, version) => {
  publish(version);
  setLatest(version, style);
  const { result } = runV(makeHome(), "latest");
  ok({ result });
  expect(result.stdout).toContain(`installed codemap ${version}`);
});

it("installs a local archive and runs under dash", () => {
  const rel = publish("1.3.0");
  const home = makeHome();
  const local = runInstaller({
    home,
    args: ["--no-modify-path", rel.archivePath],
  });
  ok(local);
  expect(readProfile(home)).not.toContain("# codemap installer");
  if (spawnSync("dash", ["-c", "true"]).status !== 0) return;
  const dashed = runV(makeHome(), "1.3.0", { shell: "dash" });
  ok(dashed);
});

it("updates, keeps previous, drops older and stale stages, one PATH line", () => {
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  const versions = join(install, "versions");
  const stale = join(versions, ".stage.killed");
  for (const v of ["1.0.0", "1.1.0", "1.2.3", "2.0.0", "2.0.0"]) {
    publish(v);
    ok(runV(home, v));
    if (v === "1.1.0") mkdirSync(stale);
  }
  expect(versionOf(install)).toBe("2.0.0");
  expect(readdirSync(versions).sort()).toEqual(["1.2.3", "2.0.0"]);
  expect(existsSync(stale)).toBe(false);
  expect(readProfile(home).match(/# codemap installer/g)).toHaveLength(1);
  publish("1.3.0");
  const script = readFileSync(INSTALL_SH, "utf8");
  for (const cut of [10, 200, script.length - 2, script.length - 20]) {
    const got = runInstaller({
      env: { CODEMAP_VERSION: "1.3.0" },
      script: script.slice(0, cut),
    });
    expect(readdirSync(got.home)).toEqual([".bashrc"]);
    expect(readProfile(got.home)).not.toContain("codemap");
  }
  ok(runInstaller({ env: { CODEMAP_VERSION: "1.3.0" }, script }));
});

function fakeMvFailing(test) {
  const dir = mkdtempSync(join(tmpdir(), "codemap-fake-mv-"));
  const body = 'for a in "$@"; do last="$a"; done';
  fakeTool(
    dir,
    "mv",
    `${body}\ncase "$last" in ${test}) exit 1;; esac\nexec ${REAL_MV} "$@"`,
  );
  return `${dir}:${fakeBin}:${SYSTEM_PATH}`;
}
const roCase = (pick) => (_home, install) => {
  publish("2.0.0");
  const dir = pick(install);
  chmodSync(dir, 0o555);
  return { restore: () => chmodSync(dir, 0o755) };
};
const cases = [
  ["corrupt checksum", () => publish("2.0.0", { corrupt: true })],
  ["binary fails --version", () => publish("2.0.0", { broken: true })],
  ["wrong version reported", () => publish("2.0.0", { report: "9.9.9" })],
  ["versions read-only", roCase((i) => join(i, "versions"))],
  ["install read-only", roCase((i) => i)],
  [
    "fake ln fails",
    () => {
      publish("2.0.0");
      const dir = mkdtempSync(join(tmpdir(), "codemap-fake-ln-"));
      fakeTool(dir, "ln", "exit 1");
      return { path: `${dir}:${fakeBin}:${SYSTEM_PATH}` };
    },
  ],
  [
    "fake mv fails the stage move",
    () => {
      publish("2.0.0");
      return { path: fakeMvFailing("*/versions/2.0.0") };
    },
  ],
  [
    "fake mv fails the receipt",
    (_h, install) => {
      publish("2.0.0");
      return { path: fakeMvFailing(`${install}/.codemap-installer`) };
    },
  ],
];
it.each(cases)("%s", (_name, make) => {
  publish("1.2.3");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  ok(runV(home, "1.2.3"));
  const over = make(home, install) ?? {};
  let result;
  try {
    result = runV(home, "2.0.0", { install, path: over.path }).result;
  } finally {
    over.restore?.();
  }
  expect(result.status, result.stderr).toBe(1);
  expect(versionOf(install)).toBe("1.2.3");
  expect(receiptOf(install)).toContain('"version":"1.2.3"');
  expect(existsSync(join(install, "versions", "2.0.0"))).toBe(false);
});

it("profile folder is read-only", () => {
  publish("1.2.3");
  publish("2.0.0");
  const home = makeHome();
  const elsewhere = mkdtempSync(join(tmpdir(), "codemap-install-elsewhere-"));
  const install = join(elsewhere, ".codemap-cli");
  ok(runV(home, "1.2.3", { install }));
  writeFileSync(join(home, ".bashrc"), "# user rc\nexport EDITOR=vim\n");
  chmodSync(home, 0o555);
  let result;
  try {
    result = runV(home, "2.0.0", { install }).result;
  } finally {
    chmodSync(home, 0o755);
  }
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("profile unchanged");
  expect(versionOf(install)).toBe("1.2.3");
  expect(readProfile(home)).toBe("# user rc\nexport EDITOR=vim\n");
});

function snapshot(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const content = entry.isSymbolicLink()
        ? readlinkSync(path)
        : readFileSync(path, "utf8");
      return `${path}\n${content}`;
    })
    .toSorted();
}
const starts = { fresh: null, update: "1.2.3", reinstall: "2.0.0" };
const steps = {
  "set aside the old folder": ["mv", "*/versions/.old.*"],
  "move the new folder": ["mv", "*/versions/2.0.0"],
  "create the link": ["ln", "*"],
  "write the receipt": ["mv", "*/.codemap-installer"],
  "write the profile": ["mv", "*/.bashrc"],
  switch: ["mv", "*/.codemap-cli/codemap"],
};
const interruptions = Object.keys(starts).flatMap((start) =>
  Object.keys(steps)
    .filter((step) => start === "reinstall" || !step.startsWith("set aside"))
    .flatMap((step) => ["fails", "is killed"].map((how) => [start, step, how])),
);
it.each(interruptions)("%s: %s %s, and nothing changed", (start, step, how) => {
  publish("1.2.3");
  publish("2.0.0");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  if (starts[start] !== null) {
    ok(runV(home, starts[start]));
    writeFileSync(join(home, ".bashrc"), "# my own\n");
  }
  const before = snapshot(home);
  const [tool, pattern] = steps[step];
  const dir = mkdtempSync(join(tmpdir(), "codemap-interrupt-"));
  const act =
    how === "fails"
      ? "exit 1"
      : `/bin/${tool} "$@"; kill -TERM "$PPID"; sleep 0.1; exit 0`;
  fakeTool(
    dir,
    tool,
    `for last; do :; done\n[ -e "${dir}/done" ] || case "$last" in ${pattern}) : > "${dir}/done"; ${act} ;; esac\nexec /bin/${tool} "$@"`,
  );
  const path = `${dir}:${fakeBin}:${SYSTEM_PATH}`;
  const { result } = runV(home, "2.0.0", { path });
  expect(existsSync(join(dir, "done"))).toBe(true);
  expect(result.status, result.stderr).toBe(1);
  if (step === "switch" && how === "is killed") {
    expect(versionOf(install)).toBe("2.0.0");
  } else {
    expect(snapshot(home)).toEqual(before);
  }
  ok(runV(home, "2.0.0"));
  expect(versionOf(install)).toBe("2.0.0");
});

const rows = [
  "Darwin|arm64|0|0|darwin|arm64",
  "Darwin|x86_64|0|0|darwin|amd64",
  "Darwin|x86_64|1|0|darwin|arm64",
  "Linux|aarch64|0|0|linux|arm64",
  "Linux|riscv64|0|0",
  "FreeBSD|x86_64|0|0",
  "MINGW64_NT-10.0|x86_64|0|0",
  "MSYS_NT-10.0|x86_64|0|0",
  "CYGWIN_NT-10.0|x86_64|0|0",
  "Linux|x86_64|0|1",
];
it.each(rows)("%s", (row) => {
  const [s, m, translated, musl, os, arch] = row.split("|");
  if (os) publish("5.0.0", { os, arch });
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  const env = { FAKE_UNAME_S: s, FAKE_UNAME_M: m };
  env.FAKE_TRANSLATED = translated;
  env.FAKE_MUSL = musl;
  const { result } = runV(home, "5.0.0", { env });
  if (os) {
    ok({ result });
    expect(versionOf(install)).toBe("5.0.0");
    if (translated === "1") expect(result.stderr).toContain("Rosetta");
  } else {
    expect(result.status, row).toBe(1);
    expect(result.stderr).toContain(NPM_HINT);
    expect(existsSync(join(install, "codemap"))).toBe(false);
  }
});

it.each([
  ["mismatch", { corrupt: true }, /SHA-256 mismatch/],
  ["no entry", { missingEntry: true }, /no entry for/],
])("refuses a checksum %s before unpacking", (_l, opts, pattern) => {
  publish("9.9.9", opts);
  const home = makeHome();
  const { result } = runV(home, "9.9.9");
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(pattern);
  expect(existsSync(join(home, ".codemap-cli"))).toBe(false);
});

it("refuses when no SHA-256 tool is available", () => {
  const rel = publish("1.2.3");
  const home = makeHome();
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "uname"), readFileSync(join(fakeBin, "uname")), {
    mode: 0o755,
  });
  const { result } = runInstaller({
    home,
    path: bin,
    args: [rel.archivePath],
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("shasum or sha256sum");
});

const good = goodMembers("3.0.0");
const badArchives = [
  ["unexpected member", [...good, F("extra.txt", "x\n")], /unexpected member/],
  [
    "two names in one",
    [...good, F("LICENSE README.md", "x\n")],
    /unexpected member/,
  ],
  [
    "missing lib",
    good.filter((m) => !m.name.startsWith("lib/")),
    /does not contain lib/,
  ],
  ["absolute member", [...good, F("/evil.txt", "x\n")], /escapes/],
  ["dot-dot member", [...good, F("../evil.txt", "x\n")], /escapes/],
  [
    "symlink member",
    [D("lib"), ...good, S("lib/evil", "/etc/passwd")],
    /link or a special/,
  ],
  ["hardlink member", [...good, H("lib/inside", "codemap")], /hard links/],
];
it.each(badArchives)("refuses an archive with %s", (_l, members, pattern) => {
  publish("3.0.0", { members });
  const home = makeHome();
  const { result } = runV(home, "3.0.0");
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toMatch(pattern);
  expect(existsSync(join(home, ".codemap-cli", "codemap"))).toBe(false);
});

it.each(["1.0.0'; touch pwned; #", "..", "-x"])(
  "refuses %p as a version, a foreign local archive, .. installs, unknown flags",
  (v) => {
    const home = makeHome();
    const { result } = runV(home, v);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("bad version");
    expect(existsSync(join(home, ".codemap-cli"))).toBe(false);
    if (v !== "..") return;
    const rel = publish("1.2.3", { os: "darwin", arch: "arm64" });
    const local = runInstaller({ home, args: [rel.archivePath] });
    expect(local.result.status).toBe(1);
    expect(local.result.stderr).toContain("is not the linux/amd64 build");
    const bad = runInstaller({ home, install: `${home}/a/../b` });
    expect(bad.result.status).toBe(1);
    expect(bad.result.stderr).toContain("must not contain ..");
    const flag = runInstaller({ home, args: ["--frobnicate"] });
    expect(flag.result.status).toBe(1);
    expect(flag.result.stderr).toContain("unknown flag");
  },
);

it("uninstall removes install and its PATH line only", () => {
  publish("1.2.3");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  ok(runV(home, "1.2.3"));
  const installed = readProfile(home);
  ok(
    runInstaller({
      home,
      args: ["--uninstall"],
      install: join(home, "typo"),
    }),
  );
  expect(readProfile(home)).toBe(installed);
  ok(runInstaller({ home, args: ["--uninstall", "--no-modify-path"] }));
  expect(readProfile(home)).toBe(installed);
  expect(existsSync(join(install, "codemap"))).toBe(false);
  ok(runInstaller({ home, args: ["--uninstall"] }));
  expect(readProfile(home)).toBe("# user rc\nexport EDITOR=vim\n");
  const again = runInstaller({ home, args: ["--uninstall"] });
  ok(again);
  expect(again.result.stdout + again.result.stderr).toContain(
    "nothing to uninstall",
  );
  expect(readdirSync(home)).toEqual([".bashrc"]);
});

it("without a receipt: refuses foreign files, removes PATH line, handles deletion", () => {
  publish("1.3.0");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  ok(runV(home, "1.3.0"));
  rmSync(join(install, ".codemap-installer"));
  rmSync(join(install, "codemap"));
  writeFileSync(join(install, "codemap"), "#!/bin/sh\necho mine\n", {
    mode: 0o755,
  });
  const { result } = runInstaller({ home, args: ["--uninstall"] });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("refusing to remove");
  expect(readFileSync(join(install, "codemap"), "utf8")).toContain("mine");
  expect(readProfile(home)).not.toContain("# codemap installer");
  rmSync(install, { recursive: true, force: true });
  ok(runInstaller({ home, args: ["--uninstall"] }));
});

it("does not replace a codemap that it did not install", () => {
  publish("1.3.0");
  const home = makeHome();
  const install = join(home, "bin");
  mkdirSync(install);
  const mine = join(install, "codemap");
  for (const put of [
    () => writeFileSync(mine, "mine"),
    () => symlinkSync("/elsewhere/codemap", mine),
  ]) {
    rmSync(mine, { force: true });
    put();
    const { result } = runV(home, "1.3.0", { install });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("was not installed by this script");
    expect(readdirSync(install)).toEqual(["codemap"]);
  }
});

it("installs again when an install died before its receipt", () => {
  publish("1.3.0");
  const home = makeHome();
  const install = join(home, ".codemap-cli");
  ok(runV(home, "1.3.0"));
  rmSync(join(install, ".codemap-installer"));
  ok(runV(home, "1.3.0"));
  expect(versionOf(install)).toBe("1.3.0");
});

it("tells fish users what to run and edits no profile", () => {
  publish("1.3.0");
  const home = makeHome();
  const run = runV(home, "1.3.0", { env: { SHELL: "/usr/bin/fish" } });
  ok(run);
  expect(run.result.stdout).toContain("fish_add_path");
  expect(existsSync(join(home, ".profile"))).toBe(false);
});

it("keeps the last line, the mode, and a symlinked profile a link", () => {
  publish("1.3.0");
  const home = makeHome();
  const rc = join(home, ".bashrc");
  writeFileSync(rc, "export EDITOR=vim");
  chmodSync(rc, 0o640);
  ok(runV(home, "1.3.0"));
  expect(readProfile(home).split("\n")[0]).toBe("export EDITOR=vim");
  expect(lstatSync(rc).mode & 0o777).toBe(0o640);
  ok(runInstaller({ home, args: ["--uninstall"] }));
  expect(readProfile(home).trim()).toBe("export EDITOR=vim");
  expect(lstatSync(rc).mode & 0o777).toBe(0o640);
  const home2 = makeHome();
  const target = join(home2, "real-bashrc");
  writeFileSync(target, "# real\nexport EDITOR=vim\n");
  chmodSync(target, 0o640);
  rmSync(join(home2, ".bashrc"));
  symlinkSync(target, join(home2, ".bashrc"));
  ok(runV(home2, "1.3.0"));
  expect(lstatSync(join(home2, ".bashrc")).isSymbolicLink()).toBe(true);
  expect(readlinkSync(join(home2, ".bashrc"))).toBe(target);
  expect(lstatSync(target).mode & 0o777).toBe(0o640);
  expect(readFileSync(target, "utf8")).toContain("# codemap installer");
  ok(runInstaller({ home: home2, args: ["--uninstall"] }));
  expect(lstatSync(join(home2, ".bashrc")).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("# real\nexport EDITOR=vim\n");
});

it("installs into a path with spaces and uninstalls from it", () => {
  publish("1.2.3");
  const home = makeHome("codemap home with spaces-");
  const install = join(home, "sub folder", ".codemap-cli");
  ok(runV(home, "1.2.3", { install }));
  expect(readProfile(home)).toContain(`export PATH="${install}:$PATH"`);
  ok(runInstaller({ home, install, args: ["--uninstall"] }));
  expect(readProfile(home)).not.toContain("# codemap installer");
});

it("--help lists knobs, hides test overrides, works without HOME", () => {
  const { result } = runInstaller({ args: ["--help"] });
  expect(result.status).toBe(0);
  const knobs = [
    "CODEMAP_VERSION",
    "CODEMAP_INSTALL",
    "--uninstall",
    "--no-modify-path",
  ];
  for (const knob of knobs) expect(result.stdout).toContain(knob);
  expect(result.stdout).not.toContain("CODEMAP_TEST");
  const env = { PATH: SYSTEM_PATH };
  const noHome = spawnSync("/bin/sh", [INSTALL_SH, "--help"], {
    encoding: "utf8",
    env,
  });
  expect(noHome.status).toBe(0);
});
