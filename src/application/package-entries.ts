import { posix } from "node:path";

import type { CodemapDatabase } from "../db";
import { exportedFiles } from "../own-packages";
import type { Manifest } from "./package-manifests";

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

export function insertPackageEntries(
  db: CodemapDatabase,
  { path, fields }: Manifest,
  indexed: ReadonlySet<string>,
): void {
  const name = typeof fields.name === "string" ? fields.name : null;
  const isPrivate = fields.private === true || name === null ? 1 : 0;
  const insert = (
    kind: "package" | "export",
    subpath: string | null,
    file: string | null,
  ): void => {
    db.run(
      "INSERT INTO package_entries (declared_in, package_name, is_private, kind, subpath, file_path) VALUES (?, ?, ?, ?, ?, ?)",
      [path, name, isPrivate, kind, subpath, file],
    );
  };
  insert("package", null, null);
  for (const { subpath, target } of declaredEntries(fields)) {
    for (const { file, star } of sourcesOf(
      posix.dirname(path),
      target,
      indexed,
    )) {
      insert(
        "export",
        star === undefined ? subpath : subpath.replaceAll("*", () => star),
        file,
      );
    }
  }
}

function declaredEntries(fields: Manifest["fields"]): Entry[] {
  const entries: Entry[] = [];
  const add = (subpath: string, value: unknown): void => {
    for (const target of exportedFiles(value)) {
      entries.push({ subpath, target });
    }
  };
  const { exports, main, module, types, typings } = fields;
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
  const [first, second, ...more] = escaped;
  return new RegExp(`^${[`${first}(.*)${second}`, ...more].join("\\1")}$`);
}
