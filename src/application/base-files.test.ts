import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { CodemapUserConfig } from "../config";
import {
  commitProjectFiles,
  deterministicGitEnv,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { populateWorktree, writeWholeCommit } from "./base-cache";
import { createBaseFiles } from "./base-files";
import { readCommit } from "./commit-files";

const CLI = join(import.meta.dir, "../index.ts");
const makeFolder = tempDirs();

type State = "contents" | "empty" | "absent";

function commitOf(files: Record<string, string>, links = {}) {
  const top = makeFolder("base-files-");
  initGitRepository(top);
  writeProjectFiles(top, files);
  for (const [path, target] of Object.entries<string>(links)) {
    symlinkSync(target, join(top, path));
  }
  return readCommit(top, commitProjectFiles(top, "base"));
}

function writeBase(
  files: Record<string, string>,
  {
    userConfig = {},
    projectFolder = "",
    links = {},
    prepare = () => {},
    withAllFiles,
  }: {
    userConfig?: CodemapUserConfig;
    projectFolder?: string;
    links?: Record<string, string>;
    prepare?: (destRoot: string) => void;
    withAllFiles?: boolean;
  } = {},
) {
  const commit = commitOf(files, links);
  const destRoot = join(commit.gitTop, ".codemap", "base");
  mkdirSync(destRoot, { recursive: true });
  prepare(destRoot);
  const base = createBaseFiles({
    commit,
    projectFolder,
    destRoot,
    userConfig,
    withAllFiles,
  });
  base.writeKnownFiles();
  base.writeFilesNamedByOthers([]);
  const stateOf = (path: string): State => {
    const stat = lstatSync(join(destRoot, path), { throwIfNoEntry: false });
    if (stat === undefined) return "absent";
    return stat.size === 0 ? "empty" : "contents";
  };
  return {
    destRoot,
    states: Object.fromEntries(
      Object.keys(files).map((path) => [path, stateOf(path)]),
    ),
    stateOf,
    forbidden: base.forbiddenPaths().toSorted(),
  };
}

function expectStates(
  expected: Record<string, readonly [content: string, state: State]>,
  options?: Parameters<typeof writeBase>[1],
) {
  const base = writeBase(
    Object.fromEntries(
      Object.entries(expected).map(([path, [content]]) => [path, content]),
    ),
    options,
  );
  expect(base.states).toEqual(
    Object.fromEntries(
      Object.entries(expected).map(([path, [, state]]) => [path, state]),
    ),
  );
  return base;
}

describe("the files that an index reads", () => {
  it("have their contents by the default settings, and the others are empty", () => {
    expectStates({
      "src/a.ts": ["export {};", "contents"],
      "src/a.css": [".a {}", "contents"],
      "src/A.vue": ["<template />", "contents"],
      "README.md": ["# a", "contents"],
      ".github/workflows/ci.yml": ["on: push", "contents"],
      "src/a.scss": ["$a: 1;", "empty"],
      "src/logo.svg": ["<svg/>", "empty"],
      "src/photo.png": ["png", "empty"],
      "notes.txt": ["text", "empty"],
      ".vscode/logo.png": ["png", "empty"],
      "vendor/jquery.min.js": ["var a;", "empty"],
    });
  });

  it.each([
    ["a folder", ["lib"]],
    ["a pattern", ["lib/**/*.ts"]],
    ["patterns with braces and an exclusion", ["{lib,x}/**/*.ts", "!x/**"]],
  ])("follow an include with %s", (_, include) => {
    expectStates(
      {
        "lib/deep/a.ts": ["export {};", "contents"],
        "x/b.ts": ["export {};", "empty"],
        "c.ts": ["export {};", "empty"],
      },
      { userConfig: { include } },
    );
  });

  it("follow excluded folders and the setting for bundled files", () => {
    expectStates(
      {
        "src/a.ts": ["export {};", "contents"],
        "src/generated/b.ts": ["export {};", "empty"],
        "vendor/jquery.min.js": ["var a;", "contents"],
      },
      {
        userConfig: {
          excludeDirNames: ["generated"],
          skipBundledFiles: false,
        },
      },
    );
  });

  it("are all files of the project for a search of the text", () => {
    expectStates(
      {
        "app/a.ts": ["export {};", "contents"],
        "app/notes.txt": ["text", "contents"],
        "app/.vscode/logo.png": ["png", "contents"],
        "other.txt": ["text", "absent"],
      },
      { projectFolder: "app", withAllFiles: true },
    );
  });

  it("include manifests and lock files, whatever the include says, also above the project", () => {
    expectStates(
      {
        "package.json": ["{}", "contents"],
        "tsconfig.json": ["{}", "contents"],
        "pnpm-workspace.yaml": ["packages: []", "contents"],
        "pnpm-lock.yaml": ["lockfileVersion: 9", "contents"],
        "yarn.lock": ["# yarn", "contents"],
        "other/a.ts": ["export {};", "absent"],
        "other/logo.png": ["png", "absent"],
        "other/package.json": ["{}", "contents"],
        "app/package.json": ["{}", "contents"],
        "app/package-lock.json": ["{}", "contents"],
        "app/data.json": ["{}", "empty"],
        "app/a.ts": ["export {};", "contents"],
      },
      { projectFolder: "app", userConfig: { include: ["**/*.ts"] } },
    );
  });
});

describe("the tsconfig files", () => {
  it("have their contents along a chain of extends and references", () => {
    expectStates(
      {
        "tsconfig.json": [
          '{"extends":"./.config/base.json","references":[{"path":"./tsconfig.lib.json"}]}',
          "contents",
        ],
        ".config/base.json": ['{"extends":"../configs/strict"}', "contents"],
        ".config/unused.json": ["{}", "empty"],
        "configs/strict.json": ["{}", "contents"],
        "configs/unused.json": ["{}", "empty"],
        "tsconfig.lib.json": ["{}", "contents"],
      },
      { userConfig: { include: ["**/*.ts"] } },
    );
  });

  it("have their contents when the setting names one with another name", () => {
    expectStates(
      {
        "build/ts.paths.json": ['{"extends":"./ts.base.json"}', "contents"],
        "build/ts.base.json": ["{}", "contents"],
        "build/other.json": ["{}", "empty"],
      },
      {
        userConfig: {
          include: ["**/*.ts"],
          tsconfigPath: "build/ts.paths.json",
        },
      },
    );
  });

  it("have their contents above the project", () => {
    expectStates(
      {
        "tsconfig.base.json": ["{}", "contents"],
        "tsconfig.other.json": ["{}", "absent"],
        "app/tsconfig.json": [
          '{"extends":"../tsconfig.base.json"}',
          "contents",
        ],
      },
      { projectFolder: "app" },
    );
  });
});

describe("a link in the commit", () => {
  it.skipIf(process.platform === "win32")(
    "stays a link, and its target can be read",
    () => {
      const { destRoot } = expectStates(
        {
          "configs/ts.json": ["{}", "contents"],
          "assets/logo.png": ["png", "contents"],
          "assets/other.png": ["png", "empty"],
        },
        {
          userConfig: { include: ["**/*.ts"] },
          links: {
            "tsconfig.json": "configs/ts.json",
            "logo.png": "assets/logo.png",
          },
        },
      );
      expect(lstatSync(join(destRoot, "tsconfig.json")).isSymbolicLink()).toBe(
        true,
      );
      expect(readFileSync(join(destRoot, "tsconfig.json"), "utf8")).toBe("{}");
      expect(lstatSync(join(destRoot, "logo.png")).isSymbolicLink()).toBe(true);
    },
  );
});

const canForbid = process.platform !== "win32" && process.getuid?.() !== 0;

describe.skipIf(!canForbid)("a folder that the system forbids", () => {
  const locked: string[] = [];
  const lock = (folder: string) => (destRoot: string) => {
    const path = join(destRoot, folder);
    mkdirSync(path, { recursive: true });
    chmodSync(path, 0o555);
    locked.push(path);
  };
  afterEach(() => {
    for (const path of locked.splice(0)) chmodSync(path, 0o755);
  });

  it("is named, and all other files are written", () => {
    const { forbidden } = expectStates(
      {
        ".vscode/deep/tasks.json": ["{}", "absent"],
        ".vscode/logo.png": ["png", "absent"],
        ".vscode/settings.json": ["{}", "absent"],
        ".zed/settings.json": ["{}", "contents"],
        "a.ts": ["export {};", "contents"],
        "z.ts": ["export {};", "contents"],
      },
      { prepare: lock(".vscode") },
    );
    expect(forbidden).toEqual([
      ".vscode/deep/tasks.json",
      ".vscode/logo.png",
      ".vscode/settings.json",
    ]);
  });
});

describe("a commit with names that differ only in case", () => {
  function commitTree(entries: [mode: string, path: string, text: string][]) {
    const root = makeFolder("base-names-");
    initGitRepository(root);
    writeProjectFiles(root, { blob: "" });
    for (const [mode, path, text] of entries) {
      writeFileSync(join(root, "blob"), text);
      const blob = gitRun(root, "hash-object", "-w", "blob");
      const info = `${mode},${blob},${path}`;
      gitRun(root, "update-index", "--add", "--cacheinfo", info);
    }
    gitRun(root, "commit", "-q", "-m", "names", "--no-gpg-sign");
    return { root, sha: gitRun(root, "rev-parse", "HEAD") };
  }

  async function writeAll(root: string, sha: string) {
    const stateDir = join(root, ".codemap");
    const entry = await populateWorktree({
      projectRoot: root,
      stateDir,
      sha,
      reindex: async (path) => {
        mkdirSync(join(path, ".codemap"), { recursive: true });
      },
    });
    if ("error" in entry) throw new Error(entry.error);
    const baseRoot = entry.worktreePath;
    const all = writeWholeCommit({
      projectRoot: root,
      stateDir,
      sha,
      baseRoot,
    });
    return { baseRoot, all };
  }

  it("never writes through a link out of the cache", async () => {
    const outside = makeFolder("base-outside-");
    const { root, sha } = commitTree([
      ["100644", "Tsconfig.json/x.txt", "text"],
      ["100644", "Tsconfig.json/deep/y.txt", "text"],
      ["100644", "a.ts", "export {};"],
      ["120000", "tsconfig.json", outside],
    ]);
    const { all } = await writeAll(root, sha);
    expect(all.unwritten).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("writes one of two files that the disk takes for the same", async () => {
    const { root, sha } = commitTree([
      ["100644", "NOTES.txt", "text"],
      ["100644", "notes.txt", "text"],
    ]);
    const { baseRoot, all } = await writeAll(root, sha);
    expect(all).toEqual({ paths: ["NOTES.txt", "notes.txt"], unwritten: [] });
    expect(readFileSync(join(baseRoot, "notes.txt"), "utf8")).toBe("text");
  });
});

describe.skipIf(!existsSync("/usr/bin/sandbox-exec"))(
  "a comparison in a sandbox",
  () => {
    const EDITORS = [".idea", ".vscode"];
    const FILES_GATE = {
      name: "files",
      sql: "SELECT path AS file_path FROM files",
      scope: "introduced",
      level: "error",
    };
    const TEXT_GATE = {
      name: "text",
      recipe: "find-text",
      params: { text: "needle" },
      scope: "introduced",
      level: "error",
    };

    function project(
      gates: object[],
      configFile = ".codemap/config.json",
      before = "",
    ) {
      const root = makeFolder("base-sandbox-");
      const configWith = (list: object[]) => ({
        [configFile]: `${before}${JSON.stringify({ gates: list })}`,
      });
      initGitRepository(root);
      commitProjectFiles(root, "base", {
        ".gitignore": ".codemap/*\n!.codemap/config.*\n",
        "a.ts": "export const a = 1;\n",
        ".idea/notes.txt": "needle\n",
        ".vscode/logo.png": "png",
        ".vscode/settings.json": '{ "a": 1 }\n',
        "notes.txt": "needle\n",
        ...configWith(gates),
      });
      writeProjectFiles(root, { "a.ts": "export const a = 2;\n" });
      const run = (forbidden: string[], command: string) => {
        const rules = forbidden.map(
          (name) => `(deny file-write* (regex #"/\\${name}(/|$)"))`,
        );
        const profile = `(version 1)(allow default)${rules.join("")}`;
        const { status, stdout, stderr } = spawnSync(
          "sandbox-exec",
          ["-p", profile, process.execPath, CLI].concat([
            "--root",
            root,
            command,
            "--base",
            "HEAD",
          ]),
          { cwd: root, encoding: "utf8", env: deterministicGitEnv() },
        );
        expect(status, stdout + stderr).toBe(0);
        return /doesn't allow writing .* out: (.*)\. A sandbox/.exec(
          stderr,
        )?.[1];
      };
      const useGates = (list: object[]) =>
        writeProjectFiles(root, configWith(list));
      return { run, useGates };
    }

    it("goes on without the files, and names them each time", () => {
      const { run } = project([FILES_GATE]);
      for (const _ of ["first", "from the cache"]) {
        expect(run(EDITORS, "changes")).toBe(
          ".idea/notes.txt, .vscode/logo.png, .vscode/settings.json",
        );
      }
    });

    it("has each file as soon as that one can be written", () => {
      const { run } = project([FILES_GATE]);
      run(EDITORS, "changes");
      expect(run([".idea"], "changes")).toBe(".idea/notes.txt");
      expect(run([], "changes")).toBeUndefined();
    });

    it.each([
      [".codemap/config.json", ""],
      [".codemap/config.js", "export default "],
    ])(
      "has no gate in %s that counts a missing file as new",
      (configFile, before) => {
        const gates = [FILES_GATE, TEXT_GATE];
        const { run } = project(gates, configFile, before);
        expect(run(EDITORS, "gate")).toContain(".vscode/settings.json");
        expect(run([], "gate")).toBeUndefined();
      },
    );

    it("searches a file that was forbidden once it can be written", () => {
      const { run, useGates } = project([TEXT_GATE]);
      useGates([]);
      expect(run([], "changes")).toBeUndefined();
      useGates([TEXT_GATE]);
      expect(run([".idea"], "gate")).toBe(".idea/notes.txt");
      expect(run([], "gate")).toBeUndefined();
    });
  },
);
