import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { resolveStateDir } from "../application/state-dir";
import { CODEMAP_VERSION } from "../version";

const PIN_DEPTH_ENV = "CODEMAP_PIN_DEPTH";
const DEFAULT_DOWNLOAD_BASE =
  "https://github.com/stainless-code/codemap/releases/download";
const EXACT_VERSION_RE =
  /^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?(?:\+[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;

function fail(message: string): never {
  console.error(`codemap: ${message}`);
  process.exit(1);
}

function parsePin(raw: string): string | null {
  const trimmed = raw.trim();
  const candidate = trimmed.replace(/^v/i, "");
  if (/[\s]/.test(candidate)) return null;
  return EXACT_VERSION_RE.test(candidate) ? candidate : null;
}

function pathSpellings(path: string): string[] {
  const out = [resolve(path)];
  try {
    out.push(realpathSync(path));
  } catch {}
  return out;
}

function runsFromProjectNodeModules(root: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const entries = pathSpellings(entry);
  const roots = pathSpellings(root);
  const prefixes: string[] = [];
  for (const r of roots) {
    let dir = r;
    for (;;) {
      prefixes.push(join(dir, "node_modules") + sep);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return entries.some((e) => prefixes.some((p) => e.startsWith(p)));
}

function versionsDir(): string {
  const base =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : (process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"));
  return join(resolve(base), "codemap", "versions");
}

function launchPaths(versionDir: string) {
  const runtime = process.platform === "win32" ? "node.exe" : "node";
  return {
    node: join(versionDir, "lib", "runtime", runtime),
    entry: join(versionDir, "lib", "dist", "index.mjs"),
  };
}

function platformArchive(version: string) {
  const goosMap: Record<string, string> = {
    darwin: "darwin",
    linux: "linux",
    win32: "windows",
  };
  const goarchMap: Record<string, string> = { x64: "amd64", arm64: "arm64" };
  const goos = goosMap[process.platform];
  const goarch = goarchMap[process.arch];
  if (!goos || !goarch) return null;
  if (goos === "windows") {
    return goarch === "amd64"
      ? { file: `codemap_${version}_windows_amd64.zip`, binary: "codemap.cmd" }
      : null;
  }
  return {
    file: `codemap_${version}_${goos}_${goarch}.tar.gz`,
    binary: "codemap",
  };
}

function cachedLaunch(version: string) {
  const paths = launchPaths(join(versionsDir(), version));
  return existsSync(paths.node) && existsSync(paths.entry) ? paths : null;
}

function remedy(version: string, pinPath: string): string {
  return `add @stainless-code/codemap@${version} to this project (npm i -D @stainless-code/codemap@${version}), or change the pin in ${pinPath}`;
}

function muslHint(err: unknown): string {
  return (err as { code?: string }).code === "ENOENT" &&
    process.platform === "linux"
    ? "the standalone build needs glibc and does not run on musl systems such as Alpine; "
    : "";
}

const tarBin =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";

async function fetchBytes(url: string): Promise<Buffer> {
  const timeoutMs = Number(process.env.CODEMAP_DOWNLOAD_TIMEOUT_MS) || 60000;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`download failed for ${url} (HTTP ${response.status})`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("download failed")) {
      throw err;
    }
    throw err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError")
      ? new Error(`download timed out after ${timeoutMs}ms: ${url}`)
      : new Error(
          `download failed for ${url} (${err instanceof Error ? err.message : String(err)})`,
        );
  }
}

function expectedChecksum(checksums: string, file: string): string | null {
  for (const line of checksums.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const name = parts[1].startsWith("*") ? parts[1].slice(1) : parts[1];
    if (name === file && /^[0-9a-f]{64}$/i.test(parts[0]))
      return parts[0].toLowerCase();
  }
  return null;
}

function checkNoLinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) checkNoLinks(path);
    else if (stat.isFile()) {
      if (stat.nlink > 1)
        throw new Error(`archive contains a file with hard links: ${name}`);
    } else throw new Error(`archive contains a link or special file: ${name}`);
  }
}

async function fetchPinnedVersion(version: string, pinPath: string) {
  const platform = platformArchive(version);
  if (!platform) {
    fail(
      `this project pins ${version}, but there is no standalone codemap archive for ${process.platform}/${process.arch}; ${remedy(version, pinPath)}`,
    );
  }
  const base = (
    process.env.CODEMAP_DOWNLOAD_URL ?? DEFAULT_DOWNLOAD_BASE
  ).replace(/\/+$/, "");
  const prefix = `${base}/@stainless-code/codemap@${version}`;
  console.error(`codemap: this project pins ${version}; downloading it once…`);
  const versions = versionsDir();
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const stage = join(versions, `.stage-${suffix}`);
  const downloadDir = join(versions, `.download-${suffix}`);
  try {
    mkdirSync(downloadDir, { recursive: true });
    const archiveBytes = await fetchBytes(`${prefix}/${platform.file}`);
    const checksums = (await fetchBytes(`${prefix}/checksums.txt`)).toString(
      "utf8",
    );
    const expected = expectedChecksum(checksums, platform.file);
    if (!expected) {
      throw new Error(`checksums.txt has no entry for ${platform.file}`);
    }
    const actual = createHash("sha256").update(archiveBytes).digest("hex");
    if (actual !== expected) {
      throw new Error(
        `checksum mismatch for ${platform.file} (expected ${expected}, got ${actual})`,
      );
    }
    const archivePath = join(downloadDir, platform.file);
    writeFileSync(archivePath, archiveBytes);
    const listing = execFileSync(tarBin, ["-tf", archivePath], {
      encoding: "utf8",
    });
    const members = listing.split(/\r?\n/).filter((m) => m.length > 0);
    const allowed = new Set([platform.binary, "LICENSE", "README.md", "lib"]);
    const seen = new Set<string>();
    for (const member of members) {
      const top = member.split("/")[0].replace(/^\.\//, "");
      const unsafe =
        isAbsolute(member) ||
        member.startsWith("/") ||
        member.split("/").includes("..") ||
        !allowed.has(top);
      if (unsafe) {
        throw new Error(`archive has unexpected member: ${member}`);
      }
      seen.add(top);
    }
    for (const required of [platform.binary, "lib"]) {
      if (!seen.has(required)) {
        throw new Error(`archive does not contain ${required}`);
      }
    }
    mkdirSync(stage, { recursive: true });
    execFileSync(tarBin, ["-xf", archivePath, "-C", stage]);
    checkNoLinks(stage);
    const staged = launchPaths(stage);
    if (!existsSync(staged.node)) {
      throw new Error("archive does not contain lib/runtime/node");
    }
    if (!existsSync(staged.entry)) {
      throw new Error("archive does not contain lib/dist/index.mjs");
    }
    if (process.platform !== "win32") {
      chmodSync(staged.node, 0o755);
    }
    const reported = execFileSync(staged.node, [staged.entry, "--version"], {
      encoding: "utf8",
      timeout: 15000,
    }).trim();
    if (reported !== version) {
      throw new Error(
        `downloaded codemap reports version ${reported || "(empty)"}, expected ${version}`,
      );
    }
    const targetDir = join(versions, version);
    try {
      renameSync(stage, targetDir);
    } catch {
      if (existsSync(join(targetDir, "lib", "dist", "index.mjs"))) {
        rmSync(stage, { recursive: true, force: true });
      } else {
        rmSync(targetDir, { recursive: true, force: true });
        renameSync(stage, targetDir);
      }
    }
    return launchPaths(targetDir);
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    fail(
      `this project pins ${version}, but downloading it failed (${err instanceof Error ? err.message : String(err)}); ${muslHint(err)}${remedy(version, pinPath)}`,
    );
  } finally {
    rmSync(downloadDir, { recursive: true, force: true });
  }
}

function delegateToPinned(
  launch: { node: string; entry: string },
  version: string,
  pinPath: string,
): Promise<never> {
  return new Promise<never>(() => {
    const depth = Number(process.env[PIN_DEPTH_ENV] ?? "0") || 0;
    const child = spawn(launch.node, [launch.entry, ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, [PIN_DEPTH_ENV]: String(depth + 1) },
      detached: process.platform !== "win32",
    });
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    if (process.platform !== "win32") signals.push("SIGQUIT");
    const forwarders = signals.map((signal) => {
      const forward = () => {
        try {
          child.kill(signal);
        } catch {
          // child already gone
        }
      };
      process.on(signal, forward);
      return [signal, forward] as const;
    });
    child.on("error", (err) => {
      fail(
        `could not start the pinned codemap ${version} (${err.message}); ${muslHint(err)}${remedy(version, pinPath)}`,
      );
    });
    child.on("close", (code, signal) => {
      for (const [sig, forward] of forwarders) process.off(sig, forward);
      if (signal) {
        process.kill(process.pid, signal);
        setTimeout(() => process.exit(1), 500);
        return;
      }
      process.exit(code ?? 1);
    });
  });
}

export async function runVersionPin(opts: {
  root: string;
  stateDir: string | undefined;
}): Promise<void> {
  if (runsFromProjectNodeModules(opts.root)) return;
  const stateDir = resolveStateDir({
    root: opts.root,
    cliFlag: opts.stateDir,
  });
  const pinPath = join(stateDir, "version");
  if (!existsSync(pinPath)) return;
  let raw: string;
  try {
    raw = readFileSync(pinPath, "utf8");
  } catch (err) {
    fail(
      `could not read the version pin in ${pinPath} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const pin = parsePin(raw);
  if (!pin) {
    fail(
      `invalid version pin in ${pinPath}: ${JSON.stringify(raw.trim().slice(0, 60))} is not one exact version (expected e.g. 0.12.0)`,
    );
  }
  if (pin === CODEMAP_VERSION) return;
  const depth = Number(process.env[PIN_DEPTH_ENV] ?? "0") || 0;
  if (depth >= 1) {
    fail(
      `version pin loop: this project pins ${pin} but the running codemap is ${CODEMAP_VERSION}; refusing to delegate again (pin file ${pinPath})`,
    );
  }
  const launch = cachedLaunch(pin) ?? (await fetchPinnedVersion(pin, pinPath));
  await delegateToPinned(launch, pin, pinPath);
}
