import { beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { runtimeIndexContext } from "./index-engine";
import { inspectIndex } from "./index-inspection";
import { runCodemapIndex } from "./run-index";

installCodemapTestTeardown();
const makeFolder = tempDirs();

const files = (
  folder: string,
  count: number,
  bytes: number,
  text = "a",
): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `${folder}/${i}.ts`,
      `//${text.repeat(bytes - 2)}`,
    ]),
  );

let root: string;

beforeEach(() => {
  root = makeFolder("codemap-new-index-choice-");
  initGitRepository(root);
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, null);
});

async function modeAfter(
  before: Record<string, string>,
  change: () => void,
): Promise<string> {
  writeProjectFiles(root, before);
  commitProjectFiles(root, "before");
  const db = openCodemapDatabase();
  try {
    await runCodemapIndex(db, { mode: "full", quiet: true });
    change();
    const beforeQuery = await inspectIndex(db, runtimeIndexContext());
    const run = await runCodemapIndex(db, { quiet: true });
    expect(beforeQuery.mode).toBe(run.mode as "full" | "incremental");
    return run.mode;
  } finally {
    db.close();
  }
}

describe("after many files changed, codemap", () => {
  it("updates when the changed files hold less than a tenth", async () => {
    const before = { ...files("small", 60, 100), ...files("large", 20, 4000) };
    const change = () => writeProjectFiles(root, files("small", 60, 100, "b"));
    expect(await modeAfter(before, change)).toBe("incremental");
  });

  it("makes a new index when they hold more, however few files that is", async () => {
    const before = {
      ...files("large", 50, 1000),
      ...files("small", 1000, 100),
    };
    const change = () => writeProjectFiles(root, files("large", 50, 1000, "b"));
    expect(await modeAfter(before, change)).toBe("full");
  });

  it("always updates fewer than 50 files", async () => {
    const change = () => writeProjectFiles(root, files("a", 49, 100, "b"));
    expect(await modeAfter(files("a", 49, 100), change)).toBe("incremental");
  });

  it("counts deleted files with their size, and new ones with the average", async () => {
    const before = { ...files("old", 25, 100), ...files("kept", 475, 100) };
    const swap = (count: number) => () => {
      rmSync(join(root, "old"), { recursive: true });
      writeProjectFiles(root, files("new", count, 100));
    };
    expect(await modeAfter(before, swap(24))).toBe("incremental");
    writeProjectFiles(root, before);
    rmSync(join(root, "new"), { recursive: true });
    expect(await modeAfter(before, swap(25))).toBe("full");
  });
});
