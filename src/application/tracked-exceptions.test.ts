import { beforeEach, describe, expect, it } from "bun:test";
import { realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_EXCLUDE_DIR_NAMES, resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { closeDb, openDb } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { changedSettings } from "./gate-changes";
import { runtimeIndexContext } from "./index-engine";
import { inspectIndex } from "./index-inspection";
import { runCodemapIndex } from "./run-index";
import type { RunIndexOptions } from "./run-index";

installCodemapTestTeardown();
const makeDir = tempDirs();

let root: string;

const TRACKED = {
  ".gitignore": ".codemap/\nignored/\n",
  "src/a.ts": 'import { b } from "./build/b";\nexport const a = b;\n',
  "src/build/b.ts": "export const b = 1;\n",
  "src/build/package.json": '{ "name": "nested" }',
  "src/build/tsconfig.json": "{}",
  "packages/x/dist/app.min.js": "var a=1;",
  "node_modules/x/index.js": "module.exports = 1;\n",
};
const UNTRACKED = {
  "build/out.ts": "export const out = 1;\n",
  "src/build/new.ts": "export const fresh = 1;\n",
  "ignored/build/i.ts": "export const i = 1;\n",
};
const INDEXED = [
  "src/a.ts",
  "src/build/b.ts",
  "src/build/package.json",
  "src/build/tsconfig.json",
];

function use(config: CodemapUserConfig = {}): void {
  initCodemap(resolveCodemapConfig(root, config));
  configureResolver(root, null);
}

const letFileTimesPass = () => Bun.sleep(2);

async function index(options: RunIndexOptions = {}) {
  await letFileTimesPass();
  const db = openDb();
  try {
    return await runCodemapIndex(db, { quiet: true, ...options });
  } finally {
    closeDb(db);
  }
}

async function check() {
  const db = openDb();
  try {
    return (await inspectIndex(db, runtimeIndexContext())).mode;
  } finally {
    closeDb(db);
  }
}

function indexed(): string[] {
  const db = openDb();
  try {
    return db
      .query<{ path: string }>("SELECT path FROM files ORDER BY path")
      .all()
      .map(({ path }) => path);
  } finally {
    closeDb(db);
  }
}

function useRepository(): void {
  initGitRepository(root);
  commitProjectFiles(root, "one", TRACKED);
  writeProjectFiles(root, UNTRACKED);
}

beforeEach(() => {
  root = realpathSync(makeDir("codemap-tracked-"));
});

describe("a folder name that is left out by default", () => {
  it("counts for untracked files only", async () => {
    useRepository();
    use();
    await index({ mode: "full" });
    expect(indexed()).toEqual(INDEXED);
    expect(await check()).toBeUndefined();
  });

  it("counts for all files without Git", async () => {
    writeProjectFiles(root, { ...TRACKED, ...UNTRACKED });
    use();
    await index({ mode: "full" });
    expect(indexed()).toEqual(["src/a.ts"]);
  });

  it("counts for tracked files too when the config names it", async () => {
    useRepository();
    use({ excludeDirNames: ["build", "node_modules"] });
    await index({ mode: "full" });
    expect(indexed()).toEqual(["src/a.ts"]);
    expect(await check()).toBeUndefined();
  });

  it("counts for tracked files when the config repeats the default list", async () => {
    useRepository();
    use();
    await index({ mode: "full" });
    const own = { excludeDirNames: [...DEFAULT_EXCLUDE_DIR_NAMES] };
    use(own);
    expect(await check()).toBe("full");
    expect(changedSettings(".", {}, own)).toEqual(["excludeDirNames"]);
  });

  it.each([[["src/**/*.ts"]], [["src/{build,lib}/**/*.ts"]]])(
    "leaves the include patterns as they are (%j)",
    async (include) => {
      useRepository();
      use({ include });
      await index({ mode: "full" });
      expect(indexed().filter((path) => path !== "src/a.ts")).toEqual([
        "src/build/b.ts",
      ]);
    },
  );
});

describe("an update", () => {
  const steps: [string, () => void, string[]][] = [
    [
      "an edit",
      () =>
        writeProjectFiles(root, {
          "src/build/b.ts": "export const other = 1;\n",
        }),
      INDEXED,
    ],
    [
      "`git add` of a new file",
      () => gitRun(root, "add", "src/build/new.ts"),
      [
        "src/a.ts",
        "src/build/b.ts",
        "src/build/new.ts",
        "src/build/package.json",
        "src/build/tsconfig.json",
      ],
    ],
    [
      "`git rm --cached`",
      () => gitRun(root, "rm", "-q", "--cached", "src/build/b.ts"),
      ["src/a.ts", "src/build/package.json", "src/build/tsconfig.json"],
    ],
    [
      "a deleted file",
      () => rmSync(join(root, "src/build/b.ts")),
      ["src/a.ts", "src/build/package.json", "src/build/tsconfig.json"],
    ],
  ];

  it.each(steps)(
    "has the files of a full index after %s",
    async (_, change, files) => {
      useRepository();
      use();
      await index({ mode: "full" });
      change();
      expect(await check()).toBe("incremental");
      await index();
      expect(indexed()).toEqual(files);
      expect(await check()).toBeUndefined();
      await index({ mode: "full" });
      expect(indexed()).toEqual(files);
    },
  );

  it("of one file stays small beside a tracked package.json", async () => {
    useRepository();
    use();
    await index({ mode: "full" });
    writeFileSync(join(root, "src/build/b.ts"), "export const c = 1;\n");
    const { mode } = await index({ mode: "files", files: ["src/build/b.ts"] });
    expect(mode).toBe("files");
    expect(await check()).toBeUndefined();
  });

  it("notices a changed package.json in such a folder", async () => {
    useRepository();
    use();
    await index({ mode: "full" });
    writeProjectFiles(root, {
      "src/build/package.json": '{ "name": "other" }',
    });
    expect(await check()).toBe("full");
  });
});

it.skipIf(process.platform === "linux")(
  "finds a tracked file that Git spells differently than the disk",
  async () => {
    useRepository();
    gitRun(root, "mv", "src/build", "src/moved");
    gitRun(root, "mv", "src/moved", "src/Build");
    gitRun(root, "commit", "-q", "-m", "two");
    renameSync(join(root, "src/Build"), join(root, "src/tmp"));
    renameSync(join(root, "src/tmp"), join(root, "src/build"));
    use();
    await index({ mode: "full" });
    expect(indexed()).toEqual(INDEXED);
    expect(await check()).toBeUndefined();
  },
);
