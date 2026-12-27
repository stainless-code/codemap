import { spawn, execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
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
import { isAbsolute, join, resolve, sep } from "node:path";
import { isatty } from "node:tty";

import { STDIO_PARENT_POLL_MS } from "../application/session-lifecycle";
import {
  readVersionPin,
  resolveVersionPinPath,
} from "../application/version-pin";
import { isProcessAlive } from "../process-alive";
import { CODEMAP_VERSION } from "../version";

const PIN_ENV = "CODEMAP_PIN_RESOLVED";

function fail(message: string): never {
  console.error(`codemap: ${message}`);
  process.exit(1);
}

function runsFromProjectNodeModules(root: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const spellings = (path: string): string[] => [
    ...new Set([resolve(path), nativeRealPathOrResolved(path)]),
  ];
  const fold = (p: string): string =>
    process.platform === "win32" ? p.toLowerCase() : p;
  for (const spelling of spellings(entry)) {
    const parts = spelling.split(sep);
    const idx = parts.findIndex((seg) =>
      process.platform === "win32"
        ? seg.toLowerCase() === "node_modules"
        : seg === "node_modules",
    );
    if (idx === -1) continue;
    const owner = fold(parts.slice(0, idx).join(sep) || sep);
    for (const r of spellings(root)) {
      const foldedRoot = fold(r);
      if (
        owner === foldedRoot ||
        foldedRoot.startsWith(owner + sep) ||
        owner.startsWith(foldedRoot + sep)
      )
        return true;
    }
  }
  return false;
}

function versionsDir(): string {
  const absolute = (name: string) => {
    const v = process.env[name];
    return v && isAbsolute(v) ? v : undefined;
  };
  const base =
    process.platform === "win32"
      ? (absolute("LOCALAPPDATA") ?? join(homedir(), "AppData", "Local"))
      : (absolute("XDG_CACHE_HOME") ?? join(homedir(), ".cache"));
  return join(resolve(base), "codemap", "versions");
}

function platformNames(): { goos: string; goarch: string } | null {
  const goos =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin" || process.platform === "linux"
        ? process.platform
        : null;
  const goarch = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[
    process.arch
  ];
  return goos && goarch ? { goos, goarch } : null;
}

function platformCacheKey(): string {
  const names = platformNames();
  return names
    ? `${names.goos}-${names.goarch}`
    : `${process.platform}-${process.arch}`;
}

function versionCachePath(version: string): string {
  return join(versionsDir(), platformCacheKey(), version);
}

function launchPaths(versionDir: string) {
  const runtime = process.platform === "win32" ? "node.exe" : "node";
  return {
    node: join(versionDir, "lib", "runtime", runtime),
    entry: join(versionDir, "lib", "dist", "index.mjs"),
  };
}

type Launch = ReturnType<typeof launchPaths>;

function launchIn(versionDir: string) {
  const paths = launchPaths(versionDir);
  return existsSync(paths.node) && existsSync(paths.entry) ? paths : null;
}

function platformArchive(version: string) {
  const names = platformNames();
  if (!names) return null;
  const { goos, goarch } = names;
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

function failureHint(
  err: unknown,
  runtime: boolean,
  v: string,
  pin: string,
): string {
  const musl =
    runtime &&
    err != null &&
    (err as { code?: string }).code === "ENOENT" &&
    process.platform === "linux"
      ? "the standalone build needs glibc and does not run on musl systems such as Alpine; "
      : "";
  return `${musl}add @stainless-code/codemap@${v} to this project (npm i -D @stainless-code/codemap@${v}), or change the pin in ${pin}`;
}

const tarBin =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const nested = (err as { errors?: unknown }).errors;
    if (Array.isArray(nested) && nested.length > 0) {
      const first = formatErrorDetail(nested[0]);
      return err.message ? `${err.message}: ${first}` : `${err.name}: ${first}`;
    }
    return err.message || err.name;
  }
  if (
    err !== null &&
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    return (err as { message: string }).message;
  }
  return String(err);
}

function formatErrorDetail(err: unknown): string {
  const base = errorText(err);
  const cause =
    err !== null && typeof err === "object" && "cause" in err
      ? (err as { cause?: unknown }).cause
      : undefined;
  if (cause === undefined) return base;
  const causeText = formatErrorDetail(cause);
  const code =
    cause !== null && typeof cause === "object" && "code" in cause
      ? (cause as { code?: unknown }).code
      : undefined;
  const suffix =
    typeof code === "string" && !causeText.includes(code) ? ` (${code})` : "";
  return `${base}: ${causeText}${suffix}`;
}

/** External: Node's built-in env proxy reads HTTP_PROXY / HTTPS_PROXY / NO_PROXY, not ALL_PROXY. */
function proxyEnvName(): string | undefined {
  for (const name of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
  ]) {
    const value = process.env[name];
    if (value !== undefined && value.trim() !== "") return name;
  }
  return undefined;
}

function nodeUseEnvProxySet(): boolean {
  return process.env.NODE_USE_ENV_PROXY === "1";
}

function splitNoProxyEntry(entry: string): {
  host: string;
  port?: string | undefined;
} {
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end !== -1) {
      const host = entry.slice(1, end);
      const rest = entry.slice(end + 1);
      return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
    }
  }
  const firstColon = entry.indexOf(":");
  if (firstColon > 0 && firstColon === entry.lastIndexOf(":")) {
    return {
      host: entry.slice(0, firstColon),
      port: entry.slice(firstColon + 1),
    };
  }
  return { host: entry };
}

function noProxyCovers(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port =
    parsed.port ||
    (parsed.protocol === "https:"
      ? "443"
      : parsed.protocol === "http:"
        ? "80"
        : "");
  const raw = [process.env.NO_PROXY, process.env.no_proxy]
    .filter((value): value is string => value !== undefined)
    .join(",");
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    if (entry === "*") return true;
    const parsedEntry = splitNoProxyEntry(entry);
    if (
      parsedEntry.port !== undefined &&
      parsedEntry.port !== "" &&
      parsedEntry.port !== port
    ) {
      continue;
    }
    const pattern = parsedEntry.host
      .toLowerCase()
      .replace(/^\./, "")
      .replace(/^\[|\]$/g, "");
    if (pattern === "") continue;
    if (host === pattern || host.endsWith(`.${pattern}`)) return true;
  }
  return false;
}

type DownloadFailureKind = "http" | "timeout" | "network";

class DownloadError extends Error {
  readonly kind: DownloadFailureKind;

  constructor(kind: DownloadFailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

async function fetchBytes(url: string): Promise<Buffer> {
  const timeoutMs = Number(process.env.CODEMAP_DOWNLOAD_TIMEOUT_MS) || 300000;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new DownloadError(
        "http",
        `download failed for ${url} (HTTP ${response.status})`,
      );
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (err) {
    if (err instanceof DownloadError) throw err;
    const timedOut =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    throw new DownloadError(
      timedOut ? "timeout" : "network",
      timedOut
        ? `download timed out after ${timeoutMs}ms: ${url} (set CODEMAP_DOWNLOAD_TIMEOUT_MS to change the limit)`
        : `download failed for ${url} (${formatErrorDetail(err).replace(/\s+/g, " ").trim()})`,
    );
  }
}

type WrappedErr = Error & { code?: string; runtimeStart?: boolean };

function execOut(
  file: string,
  args: string[],
  opts: {
    maxBuffer?: number;
    timeout?: number;
    env?: NodeJS.ProcessEnv;
    runtimeStart?: boolean;
  } = {},
): string {
  const { runtimeStart, ...rest } = opts;
  try {
    return execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...rest,
    });
  } catch (err) {
    const e = err as { code?: string; stdout?: unknown; stderr?: unknown };
    const joined =
      [e.stderr, e.stdout].filter(Boolean).map(String).join("\n") ||
      (err instanceof Error ? err.message : String(err));
    const line =
      joined
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)[0] ?? "command failed";
    const wrapped = new Error(line.slice(0, 300)) as WrappedErr;
    wrapped.code = e.code;
    wrapped.runtimeStart = runtimeStart;
    throw wrapped;
  }
}

function cleanStaleDownloads(versions: string): void {
  if (!existsSync(versions)) return;
  const cutoff = Date.now() - 86_400_000;
  for (const name of readdirSync(versions)) {
    if (!name.startsWith(".stage-") && !name.startsWith(".download-")) continue;
    const path = join(versions, name);
    const stagePid = /^\.stage-(\d+)$/.exec(name)?.[1];
    const stopped = stagePid !== undefined && !isProcessAlive(Number(stagePid));
    removeStageIfStale(path, stopped, cutoff);
  }
}

async function downloadVerifiedArchive(
  prefix: string,
  file: string,
  tmpRoot: string,
): Promise<string> {
  mkdirSync(tmpRoot, { recursive: true });
  const archivePath = join(tmpRoot, file);
  writeFileSync(archivePath, await fetchBytes(`${prefix}/${file}`));
  let expected: string | null = null;
  for (const line of (await fetchBytes(`${prefix}/checksums.txt`))
    .toString("utf8")
    .split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    const name = parts[1]?.startsWith("*") ? parts[1].slice(1) : parts[1];
    if (
      parts.length >= 2 &&
      name === file &&
      /^[0-9a-f]{64}$/i.test(parts[0])
    ) {
      expected = parts[0].toLowerCase();
      break;
    }
  }
  if (!expected) throw new Error(`checksums.txt has no entry for ${file}`);
  const actual = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  if (actual !== expected)
    throw new Error(
      `checksum mismatch for ${file} (expected ${expected}, got ${actual})`,
    );
  return archivePath;
}

function checkArchiveMembers(
  archivePath: string,
  platform: { binary: string },
): void {
  const members = execOut(tarBin, ["-tf", archivePath], {
    maxBuffer: 64 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .filter((m) => m.length > 0);
  const allowed = new Set([platform.binary, "LICENSE", "README.md", "lib"]);
  const seen = new Set<string>();
  for (const member of members) {
    const top = member.split("/")[0].replace(/^\.\//, "");
    const unsafe =
      isAbsolute(member) ||
      member.includes("\\") ||
      /^[A-Za-z]:/.test(member) ||
      member.split("/").includes("..") ||
      !allowed.has(top);
    if (unsafe) throw new Error(`archive has unexpected member: ${member}`);
    seen.add(top);
  }
  for (const required of [platform.binary, "lib"]) {
    if (!seen.has(required))
      throw new Error(`archive does not contain ${required}`);
  }
}

function unpackArchive(archivePath: string, stage: string): Launch {
  mkdirSync(stage, { recursive: true });
  execOut(tarBin, ["-xf", archivePath, "-C", stage]);
  const pending = [stage];
  while (pending.length > 0) {
    const dir = pending.pop() as string;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) pending.push(path);
      else if (!stat.isFile())
        throw new Error(`archive contains a link or special file: ${name}`);
      else if (stat.nlink > 1)
        throw new Error(`archive contains a file with hard links: ${name}`);
    }
  }
  const staged = launchPaths(stage);
  if (!existsSync(staged.node))
    throw new Error("archive does not contain lib/runtime/node");
  if (!existsSync(staged.entry))
    throw new Error("archive does not contain lib/dist/index.mjs");
  if (process.platform !== "win32") chmodSync(staged.node, 0o755);
  return staged;
}

function tryStagedVersion(staged: Launch, version: string): void {
  const reported = execOut(staged.node, [staged.entry, "--version"], {
    timeout: 15000,
    env: { ...process.env, [PIN_ENV]: "1" },
    runtimeStart: true,
  }).trim();
  if (reported !== version)
    throw new Error(
      `downloaded codemap reports version ${reported || "(empty)"}, expected ${version}`,
    );
}

async function moveIntoCache(
  stage: string,
  versions: string,
  version: string,
): Promise<Launch> {
  const targetDir = join(versions, version);
  // External: Windows can hold the files of a program for a moment after it ended.
  const deadline = Date.now() + (process.platform === "win32" ? 5000 : 0);
  for (;;) {
    try {
      renameSync(stage, targetDir);
      break;
    } catch {
      if (launchIn(targetDir)) break;
    }
    try {
      rmSync(targetDir, { recursive: true, force: true });
      renameSync(stage, targetDir);
      break;
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  return launchPaths(targetDir);
}

async function fetchPinnedVersion(version: string, pinPath: string) {
  const platform = platformArchive(version);
  if (!platform)
    fail(
      `this project pins ${version}, but there is no standalone codemap archive for ${process.platform}/${process.arch}; ${failureHint(null, false, version, pinPath)}`,
    );
  const rawBase = (process.env.CODEMAP_DOWNLOAD_URL ?? "").trim();
  const base = (
    rawBase || "https://github.com/stainless-code/codemap/releases/download"
  ).replace(/\/+$/, "");
  const prefix = `${base}/@stainless-code/codemap@${version}`;
  console.error(`codemap: this project pins ${version}; downloading it once…`);
  const platformDir = join(versionsDir(), platformCacheKey());
  cleanStaleDownloads(platformDir);
  const tmpRoot = join(platformDir, `.stage-${process.pid}`);
  const stage = join(tmpRoot, "app");
  let failure: unknown = null;
  let result: Launch | null = null;
  try {
    const archivePath = await downloadVerifiedArchive(
      prefix,
      platform.file,
      tmpRoot,
    );
    checkArchiveMembers(archivePath, platform);
    const staged = unpackArchive(archivePath, stage);
    tryStagedVersion(staged, version);
    result = await moveIntoCache(stage, platformDir, version);
  } catch (err) {
    failure = err;
  }
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // External: Still in use, as Windows can report. A later download removes it.
  }
  if (failure) {
    const proxyVar = proxyEnvName();
    const networkFailure =
      failure instanceof DownloadError &&
      (failure.kind === "network" || failure.kind === "timeout");
    const downloadUrl = `${prefix}/${platform.file}`;
    const proxyHint =
      proxyVar !== undefined &&
      networkFailure &&
      !nodeUseEnvProxySet() &&
      !noProxyCovers(downloadUrl)
        ? ` Proxy settings (${proxyVar}) are set but Node's fetch did not use them; set NODE_USE_ENV_PROXY=1 on Node 22.21+ (standalone archives include Node 24), or download ${platform.file} from ${prefix} and extract it into ${versionCachePath(version)}.`
        : "";
    fail(
      `this project pins ${version}, but downloading it failed (${failure instanceof Error ? failure.message : String(failure)}); ${failureHint(failure, (failure as { runtimeStart?: boolean }).runtimeStart === true, version, pinPath)}${proxyHint}`,
    );
  }
  return result as Launch;
}

function delegateToPinned(
  launch: Launch,
  version: string,
  pinPath: string,
  isMcp: boolean,
): Promise<never> {
  return new Promise<never>(() => {
    const child = spawn(launch.node, [launch.entry, ...process.argv.slice(2)], {
      stdio: "inherit",
      env: { ...process.env, [PIN_ENV]: "1" },
    });
    // External: in Node, `process.stdin` makes a pipe non-blocking, also for the child that reads it.
    const isTty = isatty(0) || isatty(1);
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    if (process.platform !== "win32") signals.push("SIGHUP", "SIGQUIT");
    const forwarders: [NodeJS.Signals, () => void][] = [];
    for (const signal of signals) {
      const handler = () => {
        const forward =
          signal === "SIGTERM" || (process.platform !== "win32" && !isTty);
        if (forward) signalChildBestEffort(child, signal);
      };
      process.on(signal, handler);
      forwarders.push([signal, handler]);
    }
    const originalPpid = process.ppid;
    const parentWatch = isMcp
      ? setInterval(() => {
          if (!isProcessAlive(originalPpid)) child.kill("SIGTERM");
        }, STDIO_PARENT_POLL_MS)
      : undefined;
    child.on("error", (err) =>
      fail(
        `could not start the pinned codemap ${version} (${err.message}); ${failureHint(err, true, version, pinPath)}`,
      ),
    );
    child.on("close", (code, signal) => {
      if (parentWatch) clearInterval(parentWatch);
      for (const [sig, handler] of forwarders) process.off(sig, handler);
      if (signal) process.kill(process.pid, signal);
      else process.exit(code ?? 1);
      setTimeout(() => process.exit(1), 500);
    });
  });
}

export async function runVersionPin(opts: {
  root: string;
  stateDir: string | undefined;
  isMcp: boolean;
}): Promise<void> {
  if (process.env[PIN_ENV] !== undefined) {
    delete process.env[PIN_ENV];
    return;
  }
  if (runsFromProjectNodeModules(opts.root)) return;
  const pinPath = resolveVersionPinPath(opts.root, {
    stateDir: opts.stateDir,
    env: process.env.CODEMAP_STATE_DIR,
  });
  let pin: string | undefined;
  try {
    pin = readVersionPin(pinPath);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (pin === undefined) return;
  if (pin === CODEMAP_VERSION) return;
  const launch =
    launchIn(versionCachePath(pin)) ?? (await fetchPinnedVersion(pin, pinPath));
  await delegateToPinned(launch, pin, pinPath, opts.isMcp);
}

function nativeRealPathOrResolved(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function removeStageIfStale(
  path: string,
  stopped: boolean,
  cutoff: number,
): void {
  try {
    if (stopped || lstatSync(path).mtimeMs < cutoff)
      rmSync(path, { recursive: true, force: true });
  } catch {}
}

function signalChildBestEffort(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  try {
    child.kill(signal);
  } catch {}
}
