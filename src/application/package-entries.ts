import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { exportedFiles } from "./own-packages";

interface Manifest {
  name?: unknown;
  exports?: unknown;
  main?: unknown;
  module?: unknown;
  types?: unknown;
  typings?: unknown;
  bin?: unknown;
}

interface Entry {
  kind: "export" | "bin" | "script";
  subpath: string | null;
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
  for (const path of indexed) {
    if (!NAMES_FILES_RE.test(path)) continue;
    // A workflow runs from the root, a config names files from its folder.
    const folder = path.startsWith(".github/") ? "." : posix.dirname(path);
    for (const word of pathWords(readText(join(root, path)))) {
      for (const file of sourcesOf(folder, word, indexed)) {
        if (file !== path) rows.push([path, null, "script", null, file]);
      }
    }
  }
  for (const manifestPath of indexed) {
    if (posix.basename(manifestPath) !== "package.json") continue;
    const manifest = readManifest(join(root, manifestPath));
    if (manifest === undefined) continue;
    const name = typeof manifest.name === "string" ? manifest.name : null;
    const folder = posix.dirname(manifestPath);
    rows.push([manifestPath, name, "package", null, null]);
    for (const { kind, subpath, target } of [
      ...declaredEntries(manifest),
      ...pageScripts(join(root, folder, "index.html")),
    ]) {
      for (const file of sourcesOf(folder, target, indexed)) {
        rows.push([manifestPath, name, kind, subpath, file]);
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

/** Empty for a file that is not there. */
function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The scripts of the HTML page next to a manifest, as a bundler reads it. */
function pageScripts(page: string): Entry[] {
  return [
    ...readText(page).matchAll(/<script\b[^>]*?\ssrc=["']([^"']+)["']/g),
  ].map(([, source]) => ({
    kind: "script",
    subpath: null,
    target: source!.replace(/^\//, ""),
  }));
}

function declaredEntries(manifest: Manifest): Entry[] {
  const entries: Entry[] = [];
  const add = (
    kind: Entry["kind"],
    subpath: string | null,
    value: unknown,
  ): void => {
    for (const target of exportedFiles(value)) {
      entries.push({ kind, subpath, target });
    }
  };
  const { exports, main, module, types, typings, bin } = manifest;
  if (isSubpathMap(exports)) {
    for (const [subpath, value] of Object.entries(exports)) {
      add("export", subpath, value);
    }
  } else {
    add("export", ".", exports);
  }
  for (const value of [main, module, types, typings]) {
    add("export", ".", value);
  }
  add("bin", null, bin);
  // Scripts, git hooks and tool settings name the files they run.
  for (const value of exportedFiles(manifest)) {
    for (const word of pathWords(value)) {
      entries.push({ kind: "script", subpath: null, target: word });
    }
  }
  return entries;
}

/** The words of `text` that can name a code file. */
function pathWords(text: string): string[] {
  return text.split(/[\s"'`=;,&|()[\]{}<>]+/).filter(
    (word) =>
      // A glob such as `src/**/*.ts` says where to look, not what runs.
      !word.includes("*") &&
      (/\.[cm]?[jt]sx?$/.test(word) || /^\.{0,2}\//.test(word)),
  );
}

/** Config files and CI workflows run files that no import names. */
const NAMES_FILES_RE =
  /(?:^|\/)[^/]*\.config\.[cm]?[jt]s$|^\.github\/(?:workflows|actions)\/.*\.ya?ml$/;

function isSubpathMap(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).some((key) => key.startsWith("."))
  );
}

/**
 * The indexed files that `target` of the manifest in `folder` stands for. A
 * build output is not indexed, so its source is looked for under `src/`.
 */
function sourcesOf(
  folder: string,
  target: string,
  indexed: ReadonlySet<string>,
): string[] {
  const relative = posix.normalize(target);
  if (posix.isAbsolute(relative)) return [];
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
    return [...indexed].filter((file) =>
      patterns.some((pattern) => pattern.test(stem(file))),
    );
  }
  for (const path of candidates) {
    const exact = inFolder(path);
    if (indexed.has(exact)) return [exact];
    const base = inFolder(stem(path));
    for (const end of ["", "/index"]) {
      for (const extension of EXTENSIONS) {
        const file = `${base}${end}.${extension}`;
        if (indexed.has(file)) return [file];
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
  return new RegExp(`^${escaped.join(".*")}$`);
}
