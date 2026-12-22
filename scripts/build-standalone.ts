#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { $, Glob } from "bun";

import packageJson from "../package.json" with { type: "json" };
import contract from "../release/contract.json" with { type: "json" };

const NODE_VERSION = "24.24.0";

/** From https://nodejs.org/dist/v24.24.0/SHASUMS256.txt */
const NODE_SHA256: Record<string, string> = {
  "darwin-arm64":
    "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  "darwin-x64":
    "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
  "linux-arm64":
    "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  "linux-x64":
    "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  "win-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
};

const REPO_ROOT = resolve(import.meta.dirname, "..");

/** Git for Windows can put GNU tar first on PATH, and GNU tar has no zip support. */
const TAR =
  process.platform === "win32"
    ? `${process.env.SystemRoot}\\System32\\tar.exe`
    : "tar";

const GOOS: Record<string, string> = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
};
const GOARCH: Record<string, string> = { arm64: "arm64", x64: "amd64" };

interface HostTarget {
  platform: string;
  arch: string;
}

/** `darwin_arm64` (names of the contract) as Node names them; without a name, this machine. */
export function requestedTarget(name?: string): HostTarget {
  if (name === undefined) {
    return { platform: process.platform, arch: process.arch };
  }
  const [goos, goarch, ...rest] = name.split("_");
  const platform = Object.keys(GOOS).find((key) => GOOS[key] === goos);
  const arch = Object.keys(GOARCH).find((key) => GOARCH[key] === goarch);
  if (platform === undefined || arch === undefined || rest.length > 0) {
    throw new Error(`Unknown target ${name}; expected e.g. darwin_arm64.`);
  }
  // Windows needs its own tar for zip files, and can't store executable bits for the others.
  if ((platform === "win32") !== (process.platform === "win32")) {
    throw new Error(`${name} can't be built on ${process.platform}.`);
  }
  return { platform, arch };
}

export function standaloneTarget(platform: string, arch: string) {
  const archive = contract.archives.find(
    (entry) => entry.goos === GOOS[platform] && entry.goarch === GOARCH[arch],
  );
  const nodeTarget = `${platform === "win32" ? "win" : platform}-${arch}`;
  const nodeSha256 = NODE_SHA256[nodeTarget];
  if (archive === undefined || nodeSha256 === undefined) {
    throw new Error(`No standalone build for ${platform}-${arch}.`);
  }
  return { ...archive, nodeTarget, nodeSha256 };
}

const SQLITE_SOURCES = ["deps", "src"].map((dir) =>
  join("node_modules", "better-sqlite3", dir),
);

export function runsOnTarget(
  path: string,
  platform: string,
  arch: string,
): boolean {
  if (path.endsWith(".node")) {
    const own = new RegExp(`(^|\\.)${platform}-${arch}(-gnu|-msvc)?\\.node$`);
    return own.test(basename(path));
  }
  return !SQLITE_SOURCES.some((dir) => path.endsWith(dir));
}

export function archiveFileName(template: string, version: string): string {
  return template.replace("{version}", version);
}

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertSha256(
  name: string,
  bytes: Uint8Array,
  expected: string,
): void {
  const actual = sha256Of(bytes);
  if (actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${name}: expected ${expected}, got ${actual}.`,
    );
  }
}

/** Waits between download attempts: 4 tries in all. */
export const DOWNLOAD_RETRY_DELAYS_MS = [2000, 5000, 15000] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Download `url`, retrying network errors, 408/429 and 5xx responses with
 * growing waits. Any other 4xx (including 404) fails at once — retrying
 * cannot publish what a release does not contain.
 */
export async function fetchBytesWithRetry(
  url: string,
  fetcher: typeof fetch = fetch,
  delaysMs: readonly number[] = DOWNLOAD_RETRY_DELAYS_MS,
): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    const wait = delaysMs[attempt];
    try {
      const response = await fetcher(url);
      if (!response.ok) {
        if (
          (response.status >= 500 ||
            response.status === 408 ||
            response.status === 429) &&
          wait !== undefined
        ) {
          await sleep(wait);
          continue;
        }
        throw new Error(`Download failed: ${url} (HTTP ${response.status}).`);
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Download failed:")
      )
        throw error;
      if (wait === undefined)
        throw new Error(
          `Download failed: ${url} (${error instanceof Error ? error.message : String(error)}).`,
        );
      await sleep(wait);
    }
  }
}

async function addNodeRuntime(
  { nodeTarget, nodeSha256 }: { nodeTarget: string; nodeSha256: string },
  workDir: string,
  libDir: string,
): Promise<void> {
  const isWindows = nodeTarget.startsWith("win-");
  const nodeBinary = isWindows ? "node.exe" : "bin/node";
  const nodeName = `node-v${NODE_VERSION}-${nodeTarget}`;
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${nodeName}.${isWindows ? "zip" : "tar.gz"}`;
  const bytes = await fetchBytesWithRetry(url);
  assertSha256(url, bytes, nodeSha256);

  const archive = join(workDir, basename(url));
  writeFileSync(archive, bytes);
  await $`${TAR} -xf ${archive} -C ${workDir} ${nodeName}/${nodeBinary} ${nodeName}/LICENSE`;
  const runtimeDir = join(libDir, "runtime");
  mkdirSync(runtimeDir);
  copyFileSync(
    join(workDir, nodeName, nodeBinary),
    join(runtimeDir, basename(nodeBinary)),
  );
  copyFileSync(join(workDir, nodeName, "LICENSE"), join(runtimeDir, "LICENSE"));
}

async function addProductionDependencies(
  workDir: string,
  libDir: string,
  { platform, arch }: HostTarget,
): Promise<void> {
  const installDir = join(workDir, "install");
  const workspaceManifests = new Glob("apps/*/package.json").scanSync(
    REPO_ROOT,
  );
  for (const file of ["bun.lock", "package.json", ...workspaceManifests]) {
    cpSync(join(REPO_ROOT, file), join(installDir, file));
  }
  const firewall = Bun.which("sfw");
  const bun = firewall ? [firewall, "bun"] : ["bun"];
  // No retry here: a frozen-lockfile mismatch fails the same way every
  // time, and calling it a download failure would hide that.
  // Nothing is compiled here: the native parts are prebuilt packages, so an
  // archive for another platform only needs that platform's packages.
  const forTarget =
    platform === process.platform && arch === process.arch
      ? []
      : [`--os=${platform}`, `--cpu=${arch}`];
  await $`${bun} install --production --frozen-lockfile --ignore-scripts --linker hoisted ${forTarget} --filter ${packageJson.name}`.cwd(
    installDir,
  );
  cpSync(join(installDir, "node_modules"), join(libDir, "node_modules"), {
    recursive: true,
    filter: (source) =>
      basename(source) !== ".bin" && runsOnTarget(source, platform, arch),
  });
}

async function buildStandalone(
  outDir: string,
  host: HostTarget,
): Promise<string> {
  const target = standaloneTarget(host.platform, host.arch);
  const fileName = archiveFileName(target.file, packageJson.version);
  const workDir = mkdtempSync(join(tmpdir(), "codemap-standalone-"));
  try {
    const appDir = join(workDir, "app");
    const libDir = join(appDir, "lib");
    mkdirSync(libDir, { recursive: true });

    await $`bun run build`.cwd(REPO_ROOT);
    const launcher =
      target.goos === "windows" ? `${contract.binary}.cmd` : contract.binary;
    copyFileSync(
      join(import.meta.dirname, "standalone", launcher),
      join(appDir, launcher),
    );
    for (const entry of ["LICENSE", "README.md"]) {
      copyFileSync(join(REPO_ROOT, entry), join(appDir, entry));
    }
    for (const entry of ["package.json", ...packageJson.files]) {
      cpSync(join(REPO_ROOT, entry), join(libDir, entry), { recursive: true });
    }
    await addProductionDependencies(workDir, libDir, host);
    await addNodeRuntime(target, workDir, libDir);

    mkdirSync(outDir, { recursive: true });
    const archive = join(outDir, fileName);
    await $`${TAR} -acf ${archive} -C ${appDir} ${target.members}`.env({
      ...process.env,
      COPYFILE_DISABLE: "1",
    });
    writeFileSync(
      join(outDir, contract.checksums),
      `${sha256Of(readFileSync(archive))}  ${fileName}\n`,
    );
    return archive;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error(
      "usage: bun scripts/build-standalone.ts <out-dir> [<goos>_<goarch>]",
    );
    process.exit(1);
  }
  console.log(
    await buildStandalone(resolve(outDir), requestedTarget(process.argv[3])),
  );
}
