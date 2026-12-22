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
  "linux-x64":
    "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
};

const REPO_ROOT = resolve(import.meta.dirname, "..");

const GOARCH: Record<string, string> = { arm64: "arm64", x64: "amd64" };

export function standaloneTarget(platform: string, arch: string) {
  const archive = contract.archives.find(
    (entry) => entry.goos === platform && entry.goarch === GOARCH[arch],
  );
  const nodeTarget = `${platform}-${arch}`;
  const nodeSha256 = NODE_SHA256[nodeTarget];
  if (archive === undefined || nodeSha256 === undefined) {
    throw new Error(`No standalone build for ${nodeTarget}.`);
  }
  return { ...archive, nodeTarget, nodeSha256 };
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

async function addNodeRuntime(
  { nodeTarget, nodeSha256 }: { nodeTarget: string; nodeSha256: string },
  workDir: string,
  libDir: string,
): Promise<void> {
  const nodeName = `node-v${NODE_VERSION}-${nodeTarget}`;
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${nodeName}.tar.gz`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Download failed: ${url} (HTTP ${response.status}).`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  assertSha256(url, bytes, nodeSha256);

  const archive = join(workDir, "node.tar.gz");
  writeFileSync(archive, bytes);
  await $`tar -xzf ${archive} -C ${workDir} ${nodeName}/bin/node ${nodeName}/LICENSE`;
  const runtimeDir = join(libDir, "runtime");
  mkdirSync(runtimeDir);
  copyFileSync(join(workDir, nodeName, "bin/node"), join(runtimeDir, "node"));
  copyFileSync(join(workDir, nodeName, "LICENSE"), join(runtimeDir, "LICENSE"));
}

async function addProductionDependencies(
  workDir: string,
  libDir: string,
): Promise<void> {
  const installDir = join(workDir, "install");
  const workspaceManifests = new Glob("apps/*/package.json").scanSync(
    REPO_ROOT,
  );
  for (const file of ["bun.lock", "package.json", ...workspaceManifests]) {
    cpSync(join(REPO_ROOT, file), join(installDir, file));
  }
  await $`bun install --production --frozen-lockfile --ignore-scripts --linker hoisted --filter ${packageJson.name}`.cwd(
    installDir,
  );
  cpSync(join(installDir, "node_modules"), join(libDir, "node_modules"), {
    recursive: true,
    filter: (source) => basename(source) !== ".bin",
  });
}

async function buildStandalone(outDir: string): Promise<string> {
  const target = standaloneTarget(process.platform, process.arch);
  const fileName = archiveFileName(target.file, packageJson.version);
  const workDir = mkdtempSync(join(tmpdir(), "codemap-standalone-"));
  try {
    const appDir = join(workDir, "app");
    const libDir = join(appDir, "lib");
    mkdirSync(libDir, { recursive: true });

    await $`bun run build`.cwd(REPO_ROOT);
    copyFileSync(
      join(import.meta.dirname, "standalone/codemap"),
      join(appDir, contract.binary),
    );
    for (const entry of ["LICENSE", "README.md"]) {
      copyFileSync(join(REPO_ROOT, entry), join(appDir, entry));
    }
    for (const entry of ["package.json", ...packageJson.files]) {
      cpSync(join(REPO_ROOT, entry), join(libDir, entry), { recursive: true });
    }
    await addProductionDependencies(workDir, libDir);
    await addNodeRuntime(target, workDir, libDir);

    mkdirSync(outDir, { recursive: true });
    const archive = join(outDir, fileName);
    await $`tar -czf ${archive} -C ${appDir} ${target.members}`.env({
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
    console.error("usage: bun scripts/build-standalone.ts <out-dir>");
    process.exit(1);
  }
  console.log(await buildStandalone(resolve(outDir)));
}
