import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";

import type { CodemapUserConfig } from "../config";
import {
  commitProjectFiles,
  deterministicGitEnv,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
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
  base.writeNamedFiles([]);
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
    "stays a link, and its target can be read when the link is read",
    () => {
      const { destRoot } = expectStates(
        {
          "configs/ts.json": ["{}", "contents"],
          "assets/logo.png": ["png", "empty"],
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

describe("a file in a hidden folder that an index can only look for", () => {
  it("is left out when nothing names the folder", () => {
    expectStates({
      "src/a.ts": ["export {};", "contents"],
      ".vscode/logo.png": ["png", "absent"],
      "app/.idea/icon.svg": ["<svg/>", "absent"],
      "README.md": ["Settings are in .vscode", "contents"],
    });
  });

  it.each([
    ["an import", "src/a.ts", 'import "../.assets/logo.png";'],
    ["another spelling", "src/a.ts", 'import "../.Assets/logo.png";'],
    ["a file with a large extension", "src/a.TS", 'import "../.assets/a.svg"'],
    ["a component", "src/A.vue", '<script>import "../.assets/a.svg"</script>'],
    ["a manifest", "package.json", '{"files":[".assets"]}'],
    ["code in the folder", ".assets/a.ts", 'import "./logo.png";'],
  ])("is there when %s names it", (_, path, content) => {
    expectStates({
      [path]: [content, "contents"],
      ".assets/logo.png": ["png", "empty"],
      ".other/logo.png": ["png", "absent"],
    });
  });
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
      ".vscode/settings.json",
    ]);
  });

  it("is named for a file that can only be looked for, when code asks for it", () => {
    const { forbidden } = expectStates(
      {
        "a.ts": ['import "./.vscode/logo.png";', "contents"],
        ".vscode/logo.png": ["png", "absent"],
      },
      { prepare: lock(".vscode") },
    );
    expect(forbidden).toEqual([".vscode/logo.png"]);
  });
});

describe.skipIf(!existsSync("/usr/bin/sandbox-exec"))(
  "a comparison in a sandbox that forbids .vscode",
  () => {
    const RULES =
      '(version 1)(allow default)(deny file-write* (regex #"/\\.vscode(/|$)"))';
    const WARNING =
      "Warning: the system doesn't allow writing 1 file of the base commit, so the comparison leaves it out: .vscode/settings.json.";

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
      initGitRepository(root);
      commitProjectFiles(root, "base", {
        ".gitignore": ".codemap/*\n!.codemap/config.*\n",
        "a.ts": "export const a = 1;\n",
        ".vscode/settings.json": '{ "a": 1 }\n',
        ".vscode/logo.png": "png",
        "notes.txt": "needle\n",
        [configFile]: `${before}${JSON.stringify({ gates })}`,
      });
      writeProjectFiles(root, { "a.ts": "export const a = 2;\n" });
      const command = [process.execPath, CLI, "--root", root];
      return (isSandboxed: boolean, ...args: string[]) => {
        const [program, ...rest] = [
          ...(isSandboxed ? ["sandbox-exec", "-p", RULES] : []),
          ...command,
          ...args,
        ];
        return spawnSync(program!, rest, {
          cwd: root,
          encoding: "utf8",
          env: deterministicGitEnv(),
        });
      };
    }

    it("goes on without the file, says so each time, and has it once it can be written", () => {
      const run = project([FILES_GATE]);
      for (const turn of ["first", "from the cache"]) {
        const changes = run(true, "changes", "--base", "HEAD");
        expect(changes.status, `${turn}: ${changes.stderr}`).toBe(0);
        expect(changes.stderr).toContain(WARNING);
        expect(changes.stderr).not.toContain("logo.png");
      }
      const outside = run(false, "changes", "--base", "HEAD");
      expect(outside.status).toBe(0);
      expect(outside.stderr).not.toContain("doesn't allow writing");
    });

    it.each([
      [".codemap/config.json", ""],
      [".codemap/config.js", "export default "],
    ])(
      "has no gate in %s that counts the missing file as new",
      (configFile, before) => {
        const run = project([FILES_GATE, TEXT_GATE], configFile, before);
        for (const isSandboxed of [true, false]) {
          const gate = run(isSandboxed, "gate", "--base", "HEAD");
          expect(gate.status, gate.stdout + gate.stderr).toBe(0);
          expect(
            gate.stderr.includes(
              "leaves them out: .vscode/logo.png, .vscode/settings.json.",
            ),
          ).toBe(isSandboxed);
        }
      },
    );
  },
);
