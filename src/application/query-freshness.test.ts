import { beforeEach, expect, it, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { configureResolver } from "../resolver";
import { getProjectRoot, getTsconfigPath, initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { queryRows } from "./index-engine";
import { readFreshLookup } from "./query-freshness";
import { runCodemapIndex } from "./run-index";
import * as watcher from "./watcher";

installCodemapTestTeardown();

const tempDir = tempDirs();

let root: string;

const write = (path: string, text: string) =>
  writeFileSync(join(root, path), text);

beforeEach(async () => {
  root = tempDir("codemap-query-freshness-");
  write("a.ts", "export const before = 1;\n");
  initCodemap(resolveCodemapConfig(root, undefined));
  configureResolver(getProjectRoot(), getTsconfigPath());
  const db = openDb();
  await runCodemapIndex(db, { mode: "full", quiet: true });
  closeDb(db);
});

it("a lookup looks for itself when the update it waited for failed", async () => {
  write("a.ts", "export const after = 1;\n");
  const isFresh = spyOn(watcher, "isIndexFreshForCall")
    .mockReturnValueOnce(true)
    .mockReturnValue(false);
  try {
    expect(
      await readFreshLookup("show", () =>
        queryRows("SELECT name FROM symbols"),
      ),
    ).toEqual([{ name: "after" }]);
  } finally {
    isFresh.mockRestore();
  }
});
