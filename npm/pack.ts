#!/usr/bin/env bun
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import root from "../package.json" with { type: "json" };
import { LICENCES_FILE, writeArchive, writeChecksums } from "./archives";
import { renderFormula } from "./formula";
import { thirdPartyLicences } from "./licences";
import { PACKAGE, PLATFORMS, packageName, programFile } from "./platforms";
import type { Platform } from "./platforms";

const ROOT = join(import.meta.dirname, "..");

const USAGE = `usage: bun npm/pack.ts <programs> <out> [--version <x.y.z>] [--partial] [--small]

  <programs>  a folder with one folder per target: <programs>/<target>/codemap
  <out>       gets npm/, archives/ and codemap.rb; must be empty
  --partial   allow that required platforms are missing
  --small     only the platforms that every release has`;

interface Release {
  programs: string;
  out: string;
  version: string;
  isPartial: boolean;
  /** Only the platforms that every release has. */
  isSmall?: boolean;
}

/** What all packages say about themselves. */
function common(version: string) {
  const { license, homepage, bugs, repository, publishConfig } = root;
  return { version, license, homepage, bugs, repository, publishConfig };
}

function writeJson(path: string, value: object) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writePlatformPackage(
  platform: Platform,
  program: string,
  licences: string,
  { out, version }: Release,
) {
  const name = packageName(platform);
  const folder = join(out, "npm", name.replace("@stainless-code/", ""));
  mkdirSync(folder, { recursive: true });
  const file = programFile(platform);
  copyFileSync(program, join(folder, file));
  // Artifacts of GitHub Actions lose the right to run.
  chmodSync(join(folder, file), 0o755);
  copyFileSync(join(ROOT, "LICENSE"), join(folder, "LICENSE"));
  writeFileSync(join(folder, LICENCES_FILE), licences);
  const system = [platform.os, platform.cpu, platform.libc].filter(Boolean);
  writeFileSync(
    join(folder, "README.md"),
    `# ${name}\n\nThe program of [${PACKAGE}](https://www.npmjs.com/package/${PACKAGE}) for ${system.join(" ")}. Install that package instead: it brings the right one.\n`,
  );
  writeJson(join(folder, "package.json"), {
    name,
    description: `codemap for ${system.join(" ")}`,
    ...common(version),
    files: [file, LICENCES_FILE],
    os: [platform.os],
    cpu: [platform.cpu],
    ...(platform.libc && { libc: [platform.libc] }),
    // Yarn can't start a program inside of a zip.
    preferUnplugged: true,
  });
}

function writeMainPackage(
  built: readonly Platform[],
  { out, version }: Release,
) {
  const folder = join(out, "npm", "codemap");
  cpSync(join(import.meta.dirname, "codemap"), folder, { recursive: true });
  for (const file of ["LICENSE", "README.md", "CHANGELOG.md"]) {
    copyFileSync(join(ROOT, file), join(folder, file));
  }
  const { description, keywords } = root;
  writeJson(join(folder, "package.json"), {
    name: PACKAGE,
    description,
    keywords,
    ...common(version),
    bin: { codemap: "bin/codemap.js" },
    // `default`, so that a config in CommonJS can load it too.
    exports: {
      ".": { types: "./index.d.mts", default: "./index.mjs" },
      "./answers.schema.json": "./types/answers.schema.json",
      "./config.schema.json": "./types/config.schema.json",
      // Bundlers and version checks of others read it.
      "./package.json": "./package.json",
    },
    files: ["bin", "types", "index.mjs", "index.d.mts", "CHANGELOG.md"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(
      built.map((platform) => [packageName(platform), version]),
    ),
  });
}

export function pack(release: Release): Platform[] {
  const { programs, out, version, isPartial, isSmall } = release;
  if (existsSync(out) && readdirSync(out).length > 0) {
    throw new Error(`${out} is not empty`);
  }
  const at = (platform: Platform) =>
    join(programs, platform.target, programFile(platform));
  const built = PLATFORMS.filter(
    (platform) => existsSync(at(platform)) && (platform.required || !isSmall),
  );
  const missing = PLATFORMS.filter(
    (platform) => platform.required && !built.includes(platform),
  );
  if (built.length === 0 || (missing.length > 0 && !isPartial)) {
    const names = missing.map(({ target }) => target).join(", ");
    throw new Error(`${programs} has no program for ${names}`);
  }

  const licences = thirdPartyLicences();
  for (const platform of built) {
    writePlatformPackage(platform, at(platform), licences, release);
  }
  writeMainPackage(built, release);

  const archiveDir = join(out, "archives");
  mkdirSync(archiveDir);
  const archives = built
    .filter(({ archive }) => archive)
    .map((one) => writeArchive(one, at(one), licences, version, archiveDir));
  writeChecksums(archives, archiveDir);
  if (missing.length === 0) {
    const formula = renderFormula(built, archives, version);
    writeFileSync(join(out, "codemap.rb"), formula);
  }
  return built;
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "string", default: root.version },
      partial: { type: "boolean", default: false },
      small: { type: "boolean", default: false },
    },
  });
  const [programs, out] = positionals;
  if (!programs || !out) {
    console.error(USAGE);
    process.exit(1);
  }
  const built = pack({
    programs: resolve(programs),
    out: resolve(out),
    version: values.version,
    isPartial: values.partial,
    isSmall: values.small,
  });
  const left = PLATFORMS.filter((platform) => !built.includes(platform));
  console.log(`packed ${built.length} platforms into ${resolve(out)}`);
  for (const { target } of left) console.log(`left out: ${target}`);
}
