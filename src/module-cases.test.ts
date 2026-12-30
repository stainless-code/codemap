import { expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

import { settingsOf } from "../rust/tasks/modules/settings";
import { readResolverInputs } from "./application/index-fingerprint";
import { createExternalImportCheck } from "./application/resolution-coverage";
import { runCodemapIndex } from "./application/run-index";
import { resolveCodemapConfig } from "./config";
import type { CodemapUserConfig, ResolvedCodemapConfig } from "./config";
import { NEAREST_TSCONFIG } from "./constants";
import { getMeta } from "./db";
import type { CodemapDatabase } from "./db";
import { configureResolver } from "./resolver";
import { initCodemap } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import { gitRun, initGitRepository } from "./test-helpers/git-repo";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";
import { tempDirs } from "./test-helpers/temp-dirs";
import { canCreateSymlinks } from "./test/symlink-capable";

const TESTS = join(import.meta.dir, "../rust/crates/codemap_modules/tests");
const CASES = join(TESTS, "cases");

type Rows = Record<string, unknown[][]>;
type Settings = Record<string, unknown>;
type SettingsBesidesTheDefault = Settings;

type TextByPath = Record<string, string>;
type TargetByPath = Record<string, string>;
type ImportOfLibrary = [file: string, source: string];

interface Case {
  files: TextByPath;
  links?: TargetByPath;
  config?: CodemapUserConfig;
  isRepository?: boolean;
  given?: SettingsBesidesTheDefault;
  meta?: object;
  libraries?: ImportOfLibrary[];
  rows?: Rows;
}

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const TABLES: Record<string, string[]> = read(join(TESTS, "tables.json"));

installCodemapTestTeardown();
const makeFolder = tempDirs();

function writeProject({ files, links = {} }: Case): string {
  const root = realpathSync(makeFolder("codemap-module-cases-"));
  const place = (path: string): string => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    return join(root, path);
  };
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(place(path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    symlinkSync(join(root, target), place(path), "junction");
  }
  return root;
}

function readRows(db: CodemapDatabase): Rows {
  return Object.fromEntries(
    Object.entries(TABLES).map(([table, columns]) => {
      const list = columns.join(", ");
      const rows = db
        .query<Record<string, unknown>>(
          `SELECT ${list} FROM ${table} ORDER BY ${list}`,
        )
        .all();
      return [table, rows.map((row) => columns.map((name) => row[name]))];
    }),
  );
}

function readLibraries(
  rows: Rows,
  root: string,
  tsconfigPath: string | null,
): ImportOfLibrary[] {
  const isLibrary = createExternalImportCheck({ root, tsconfigPath });
  const [file, source] = ["file_path", "source"].map((name) =>
    TABLES["imports"]!.indexOf(name),
  ) as [number, number];
  return rows["imports"]!.map((row): ImportOfLibrary => [
    row[file] as string,
    row[source] as string,
  ]).filter(([file_path, source]) =>
    isLibrary({ file_path, source, resolved_path: null }),
  );
}

function readSettingsWithPathsBelowProject(
  config: ResolvedCodemapConfig,
): Settings {
  const { tsconfigPath, churn, ...others } = settingsOf(config);
  const isPath = tsconfigPath !== null && tsconfigPath !== NEAREST_TSCONFIG;
  return {
    ...others,
    tsconfigPath: isPath ? relative(config.root, tsconfigPath) : tsconfigPath,
    churn,
  };
}

function readDefaults(root: string): Settings {
  const path = join(TESTS, "default-settings.json");
  const settings = readSettingsWithPathsBelowProject(
    resolveCodemapConfig(root, {}),
  );
  const defaults = { ...settings, gitFiles: [] };
  if (process.env["UPDATE_CASES"]) {
    writeFileSync(path, `${JSON.stringify(defaults, null, 2)}\n`);
  }
  expect(defaults).toEqual(read(path));
  return defaults;
}

const withoutDepthOutside = (folder: string): string =>
  folder.startsWith("..") ? ".." : folder;

const withoutTimesOfInstalled = (fingerprint: string[]): string[] =>
  fingerprint.toSpliced(5, 1);

function readMetaRows(
  db: CodemapDatabase,
  config: ResolvedCodemapConfig,
  { gitFiles }: { gitFiles: string[] },
  hasSettings: boolean,
): object {
  const list = (key: string) => JSON.parse(getMeta(db, key) ?? "null");
  const folders: [string][] = list("import_folders");
  const fingerprint = getMeta(db, "index_fingerprint")!.split(":");
  return {
    resolution_coverage: list("resolution_coverage"),
    import_folders: folders.map(([folder]) => withoutDepthOutside(folder)),
    tsconfig_files: list("tsconfig_files"),
    tracked_manifests: list("tracked_manifests"),
    inputs: readResolverInputs(config, { files: gitFiles }).fingerprint,
    ...(hasSettings && {
      index_fingerprint: withoutTimesOfInstalled(fingerprint),
    }),
  };
}

function printWithOneRowPerLine({
  rows = {},
  libraries = [],
  ...input
}: Case): string {
  const list = (items: readonly unknown[][], indent: string): string => {
    const lines = items.map((item) => `\n${indent}  ${JSON.stringify(item)}`);
    return `[${lines.join()}${lines.length > 0 ? `\n${indent}` : ""}]`;
  };
  const tables = Object.entries(rows).map(
    ([table, items]) =>
      `\n    ${JSON.stringify(table)}: ${list(items, "    ")}`,
  );
  const start = JSON.stringify(input, null, 2).slice(0, -2);
  return `${start},\n  "libraries": ${list(libraries, "  ")},\n  "rows": {${tables.join()}\n  }\n}\n`;
}

test.each(readdirSync(CASES))(
  "the Rust version has to link %s the same",
  async (name) => {
    const path = join(CASES, name);
    const input: Case = read(path);
    if (input.links !== undefined && !canCreateSymlinks()) return;
    const root = writeProject(input);
    if (input.isRepository) {
      initGitRepository(root);
      gitRun(root, "add", "--all", "--force");
    }
    const config = resolveCodemapConfig(root, input.config ?? {});
    initCodemap(config);
    configureResolver(root, config.tsconfigPath);
    const db = openCodemapDatabase(":memory:");
    await runCodemapIndex(db, { mode: "full", quiet: true });
    const rows = readRows(db);
    const settings = readSettingsWithPathsBelowProject(config);
    const defaults = readDefaults(root);
    const given = Object.fromEntries(
      Object.entries(settings).filter(
        ([key, value]) => !Bun.deepEquals(value, defaults[key]),
      ),
    );
    const hasSettings = input.config !== undefined;
    const meta = readMetaRows(db, config, settingsOf(config), hasSettings);
    db.close();
    const libraries = readLibraries(rows, root, config.tsconfigPath);
    if (process.env["UPDATE_CASES"]) {
      writeFileSync(
        path,
        printWithOneRowPerLine({ ...input, given, meta, libraries, rows }),
      );
    }
    const expected: Case = read(path);
    expect(rows).toEqual(expected.rows!);
    expect(given).toEqual(expected.given!);
    expect(meta).toEqual(expected.meta!);
    expect(libraries).toEqual(expected.libraries!);
  },
);
