import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import contract from "../release/contract.json" with { type: "json" };
import { programFile } from "./platforms";
import type { Platform } from "./platforms";

const ROOT = join(import.meta.dirname, "..");
export const LICENCES_FILE = "THIRD-PARTY-LICENSES.txt";

const windows = contract.archives.find(({ goos }) => goos === "windows")!;
/** The release of 0.18.1 builds what the contract names, and has no such program. */
const windowsOnArm = {
  ...windows,
  goarch: "arm64",
  file: windows.file.replace("amd64", "arm64"),
};
export const ARCHIVES = [...contract.archives, windowsOnArm];

export interface Archive {
  file: string;
  sha256: string;
}

export function archiveFile({ archive, os }: Platform, version: string) {
  return `${contract.binary}_${version}_${archive}.${os === "win32" ? "zip" : "tar.gz"}`;
}

/**
 * The same names and members as the archives of the TypeScript version, because
 * the installers check them.
 */
export function writeArchive(
  platform: Platform,
  program: string,
  licences: string,
  version: string,
  outDir: string,
): Archive {
  const file = archiveFile(platform, version);
  const folder = mkdtempSync(join(tmpdir(), "codemap-archive-"));
  try {
    mkdirSync(join(folder, "lib"));
    writeFileSync(join(folder, "lib", LICENCES_FILE), licences);
    for (const text of ["LICENSE", "README.md"]) {
      copyFileSync(join(ROOT, text), join(folder, text));
    }
    const isWindows = platform.os === "win32";
    const at = join(folder, isWindows ? "lib" : "", programFile(platform));
    copyFileSync(program, at);
    chmodSync(at, 0o755);
    if (isWindows) {
      writeFileSync(
        join(folder, "codemap.cmd"),
        `@"%~dp0lib\\${programFile(platform)}" %*\r\n`,
      );
    }
    const members = [isWindows ? "codemap.cmd" : "codemap", "LICENSE"];
    members.push("README.md", "lib");
    const path = join(outDir, file);
    const command = isWindows
      ? ["zip", "-qrX", path, ...members]
      : ["tar", "-czf", path, ...members];
    const { success, stderr } = Bun.spawnSync(command, {
      cwd: folder,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (!success) throw new Error(`${file}: ${stderr.toString()}`);
    return { file, sha256: sha256Of(path) };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export function writeChecksums(archives: readonly Archive[], outDir: string) {
  const lines = archives.map(({ file, sha256 }) => `${sha256}  ${file}\n`);
  writeFileSync(join(outDir, contract.checksums), lines.join(""));
}

function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
