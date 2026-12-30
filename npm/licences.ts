import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PLATFORMS } from "./platforms";

const RUST = join(import.meta.dirname, "../rust");
const OWN = join(import.meta.dirname, "licences");
const LICENCE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)/i;

interface Crate {
  id: string;
  name: string;
  version: string;
  license: string | null;
  repository: string | null;
  source: string | null;
  manifest_path: string;
}

interface Metadata {
  packages: Crate[];
  resolve: {
    nodes: {
      id: string;
      deps: { pkg: string; dep_kinds: { kind: string | null }[] }[];
    }[];
  };
}

/** The crates that end up in the program, on any platform. */
function linkedCrates(): Crate[] {
  const targets = PLATFORMS.flatMap(({ target }) => [
    "--filter-platform",
    target,
  ]);
  const { stdout, stderr, success } = Bun.spawnSync(
    ["cargo", "metadata", "--format-version", "1", "--locked", ...targets],
    { cwd: RUST },
  );
  if (!success) throw new Error(`cargo metadata: ${stderr.toString()}`);
  const { packages, resolve }: Metadata = JSON.parse(stdout.toString());
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
  const program = packages.find(({ name }) => name === "codemap")!;
  const linked = new Set([program.id]);
  for (const id of linked) {
    for (const { pkg, dep_kinds } of nodes.get(id)!.deps) {
      if (dep_kinds.some(({ kind }) => kind === null)) linked.add(pkg);
    }
  }
  return packages.filter(({ id, source }) => source && linked.has(id));
}

function textsOf(crate: Crate, all: readonly Crate[]): string[] {
  const folder = dirname(crate.manifest_path);
  const files = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENCE_FILE.test(entry.name))
    .map((entry) => join(folder, entry.name));
  if (files.length > 0) {
    return files.map((file) => readFileSync(file, "utf8").trim());
  }
  const owner = crate.repository?.split("/")[3] ?? "";
  const own = join(OWN, `${owner}.txt`);
  if (existsSync(own)) return [readFileSync(own, "utf8").trim()];
  const sibling = all.find(
    (other) =>
      other.repository === crate.repository &&
      other.license === crate.license &&
      readdirSync(dirname(other.manifest_path)).some((name) =>
        LICENCE_FILE.test(name),
      ),
  );
  if (sibling) return textsOf(sibling, all);
  throw new Error(
    `${crate.name} ${crate.version} has no licence text; add npm/licences/${owner}.txt`,
  );
}

export function thirdPartyLicences(): string {
  const crates = linkedCrates();
  const users = new Map<string, string[]>();
  for (const crate of crates) {
    const user = `${crate.name} ${crate.version} (${crate.license}) ${crate.repository ?? ""}`;
    for (const text of textsOf(crate, crates)) {
      users.set(text, [...(users.get(text) ?? []), user.trim()]);
    }
  }
  users.set(readFileSync(join(OWN, "musl.txt"), "utf8").trim(), [
    "musl (MIT) https://musl.libc.org, in the programs for Linux with musl",
  ]);
  const parts = [...users].map(
    ([text, names]) => `${names.join("\n")}\n\n${text}`,
  );
  return `codemap contains code of these projects.\n\n${"=".repeat(80)}\n${parts.join(`\n\n${"=".repeat(80)}\n`)}\n`;
}
