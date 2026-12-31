#!/usr/bin/env bun
/**
 * Publishes what npm/pack.ts made: the packages of the platforms, then the main
 * one as soon as npm serves all of them. Whoever installs in between would get a
 * launcher without a program. Without `--for-real` it only asks npm what would
 * happen. A second start goes on where the first one stopped.
 *
 *   bun npm/publish.ts <out of npm/pack.ts> --tag next [--for-real]
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { PACKAGE } from "./platforms";

const NPM = "https://registry.npmjs.org";
const USAGE =
  "usage: bun npm/publish.ts <out of npm/pack.ts> --tag <next | latest> [--for-real]";

interface Manifest {
  name: string;
  version: string;
  optionalDependencies?: Record<string, string>;
}

interface Packed {
  folder: string;
  manifest: Manifest;
}

export interface Release {
  /** The folder with one folder for each package. */
  packages: string;
  tag: string;
  isReal: boolean;
  registry?: string;
  /** More arguments for `npm publish`. */
  args?: string[];
  say?: (line: string) => void;
  /** Between two looks whether npm serves a package. */
  pauseMs?: number;
  longestMs?: number;
}

function read(packages: string): Packed[] {
  return readdirSync(packages)
    .map((name) => join(packages, name))
    .filter((folder) => existsSync(join(folder, "package.json")))
    .map((folder) => ({
      folder,
      manifest: JSON.parse(readFileSync(join(folder, "package.json"), "utf8")),
    }));
}

/** The platforms first, the main package last. */
export function inOrder(packed: readonly Packed[]): Packed[] {
  const main = packed.find(({ manifest }) => manifest.name === PACKAGE);
  if (!main) throw new Error(`${PACKAGE} isn't there`);
  const { version, optionalDependencies: wanted = {} } = main.manifest;
  const platforms = packed.filter((one) => one !== main);
  const found = platforms.map(({ manifest }) => manifest);
  const wrong = [
    ...Object.keys(wanted).filter(
      (name) => !found.some((one) => one.name === name),
    ),
    ...found
      .filter((one) => one.version !== version || wanted[one.name] !== version)
      .map((one) => `${one.name}@${one.version}`),
  ];
  if (wrong.length > 0) {
    throw new Error(
      `these don't belong to ${PACKAGE}@${version}: ${wrong.join(", ")}`,
    );
  }
  return [...platforms, main];
}

/** A preview never becomes what everybody gets, and a release isn't hidden. */
export function checkTag(version: string, tag: string) {
  const isPreview = version.includes("-");
  if (isPreview !== (tag !== "latest")) {
    throw new Error(
      `${version} is ${isPreview ? "a preview" : "a release"}, so its tag can't be ${tag}`,
    );
  }
}

/** Its page lists a version before its file can be loaded. */
async function isServed(registry: string, { name, version }: Manifest) {
  // Neither this program nor npm's servers may answer from memory.
  const options = { headers: { "cache-control": "no-cache" } };
  const page = await fetch(`${registry}/${name.replace("/", "%2f")}`, options);
  if (!page.ok) return false;
  const { versions } = (await page.json()) as {
    versions?: Record<string, { dist: { tarball: string } }>;
  };
  const tarball = versions?.[version]?.dist.tarball;
  if (!tarball) return false;
  return (await fetch(tarball, { ...options, method: "HEAD" })).ok;
}

export async function publish(release: Release) {
  const { tag, isReal, registry = NPM, args = [], say = console.log } = release;
  const { pauseMs = 10_000, longestMs = 20 * 60_000 } = release;
  const packed = inOrder(read(release.packages));
  const { version } = packed.at(-1)!.manifest;
  checkTag(version, tag);

  async function waitFor(manifests: Manifest[]) {
    const end = Date.now() + longestMs;
    let missing = manifests;
    while (missing.length > 0) {
      const served = await Promise.all(
        missing.map((one) => isServed(registry, one)),
      );
      missing = missing.filter((_, at) => !served[at]);
      if (missing.length === 0) return;
      const names = missing.map(({ name }) => name).join(", ");
      if (Date.now() > end) {
        throw new Error(
          `npm still doesn't serve ${names}. Start this again later`,
        );
      }
      say(`waiting for npm: ${names}`);
      await Bun.sleep(pauseMs);
    }
  }

  for (const { folder, manifest } of packed) {
    const { name } = manifest;
    if (await isServed(registry, manifest)) {
      say(`${name}@${version} is there already`);
      continue;
    }
    if (isReal && name === PACKAGE) {
      await waitFor(packed.slice(0, -1).map((one) => one.manifest));
    }
    const command = ["npm", "publish", "--tag", tag, "--access", "public"];
    if (!isReal) command.push("--dry-run");
    const child = Bun.spawn(
      [...command, "--registry", `${registry}/`, ...args],
      { cwd: folder, stdin: "inherit", stdout: "pipe", stderr: "pipe" },
    );
    const [out, errors, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    if (code !== 0) {
      throw new Error(`npm publish ${name}: ${`${out}${errors}`.trim()}`);
    }
    say(`${isReal ? "published" : "would publish"} ${name}@${version}`);
  }
  if (isReal) await waitFor([packed.at(-1)!.manifest]);
  say(
    isReal
      ? `done: npm install ${PACKAGE}@${tag}`
      : `nothing was published. ${packed.length} packages are ready for the tag ${tag}`,
  );
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      tag: { type: "string" },
      "for-real": { type: "boolean", default: false },
    },
  });
  const [out] = positionals;
  if (!out || !values.tag) {
    console.error(USAGE);
    process.exit(1);
  }
  await publish({
    packages: join(resolve(out), "npm"),
    tag: values.tag,
    isReal: values["for-real"],
  });
}
