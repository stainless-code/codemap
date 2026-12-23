import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { exportedFiles } from "../own-packages";

interface Manifest {
  name?: unknown;
  exports?: unknown;
  main?: unknown;
  module?: unknown;
  types?: unknown;
  typings?: unknown;
}

interface Entry {
  subpath: string;
  target: string;
}

const EXTENSIONS = [
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
] as const;
const BUILD_FOLDERS = /^(?:dist|build|lib|out|esm|cjs)\//;

/** Truncates and rewrites `package_entries` from the indexed manifests. */
export function persistPackageEntries(db: CodemapDatabase, root: string): void {
  const indexed = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map(({ path }) => path),
  );
  const rows: (string | null)[][] = [];
  for (const manifestPath of indexed) {
    if (posix.basename(manifestPath) !== "package.json") continue;
    const manifest = readManifest(join(root, manifestPath));
    if (manifest === undefined) continue;
    const name = typeof manifest.name === "string" ? manifest.name : null;
    const folder = posix.dirname(manifestPath);
    rows.push([manifestPath, name, "package", null, null]);
    for (const { subpath, target } of declaredEntries(manifest)) {
      for (const { file, star } of sourcesOf(folder, target, indexed)) {
        // `./icons/*` is stored as the subpaths it stands for: `./icons/home`.
        const own =
          star === undefined ? subpath : subpath.replaceAll("*", () => star);
        rows.push([manifestPath, name, "export", own, file]);
      }
    }
  }
  db.transaction(() => {
    db.run("DELETE FROM package_entries");
    for (const row of rows) {
      db.run(
        "INSERT INTO package_entries (declared_in, package_name, kind, subpath, file_path) VALUES (?, ?, ?, ?, ?)",
        row,
      );
    }
  })();
}

function readManifest(file: string): Manifest | undefined {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(file, "utf8").replace(/^\uFEFF/, ""),
    );
    return typeof manifest === "object" && manifest !== null
      ? manifest
      : undefined;
  } catch {
    // The index run reports a JSON file it cannot parse.
    return undefined;
  }
}

function declaredEntries(manifest: Manifest): Entry[] {
  const entries: Entry[] = [];
  const add = (subpath: string, value: unknown): void => {
    for (const target of exportedFiles(value)) {
      entries.push({ subpath, target });
    }
  };
  const { exports, main, module, types, typings } = manifest;
  if (isSubpathMap(exports)) {
    for (const [subpath, value] of Object.entries(exports)) add(subpath, value);
  } else {
    add(".", exports);
  }
  for (const value of [main, module, types, typings]) add(".", value);
  return entries;
}

function isSubpathMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).some((key) => key.startsWith("."))
  );
}

/**
 * The indexed files that `target` of the manifest in `folder` stands for. A
 * build output is not indexed, so its source is looked for under `src/`. `star`
 * is what a `*` in `target` stands for.
 */
function sourcesOf(
  folder: string,
  target: string,
  indexed: ReadonlySet<string>,
): { file: string; star?: string }[] {
  const relative = posix.normalize(target);
  if (relative.startsWith("..") || posix.isAbsolute(relative)) return [];
  const inFolder = (path: string): string => posix.join(folder, path);
  const candidates = [relative];
  if (BUILD_FOLDERS.test(relative)) {
    candidates.push(
      relative.replace(BUILD_FOLDERS, "src/"),
      relative.replace(BUILD_FOLDERS, ""),
    );
  }
  if (relative.includes("*")) {
    const patterns = candidates.map((path) => wildcard(inFolder(stem(path))));
    return [...indexed].flatMap((file) => {
      for (const pattern of patterns) {
        const star = pattern.exec(stem(file))?.[1];
        if (star !== undefined) return [{ file, star }];
      }
      return [];
    });
  }
  for (const path of candidates) {
    const exact = inFolder(path);
    if (indexed.has(exact)) return [{ file: exact }];
    const base = inFolder(stem(path));
    for (const end of ["", "/index"]) {
      for (const extension of EXTENSIONS) {
        const file = `${base}${end}.${extension}`;
        if (indexed.has(file)) return [{ file }];
      }
    }
  }
  return [];
}

function stem(path: string): string {
  return path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, "");
}

function wildcard(path: string): RegExp {
  const escaped = path
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  // Every further `*` stands for the same text as the first.
  const [first, second, ...more] = escaped;
  return new RegExp(`^${[`${first}(.*)${second}`, ...more].join("\\1")}$`);
}
