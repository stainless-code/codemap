import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApplyJsonPayload } from "./apply-engine";
import { gitCommitAfterApplyIfEligible } from "./apply-run";

function payload(overrides: Partial<ApplyJsonPayload> = {}): ApplyJsonPayload {
  return {
    mode: "apply",
    applied: true,
    files: [{ file_path: "src/a.ts", rows_applied: 1 }],
    conflicts: [],
    summary: {
      files: 1,
      files_modified: 1,
      rows: 1,
      rows_applied: 1,
      conflicts: 0,
      files_with_conflicts: 0,
    },
    ...overrides,
  };
}

describe("gitCommitAfterApplyIfEligible", () => {
  test("skips when not applied", () => {
    expect(
      gitCommitAfterApplyIfEligible({
        projectRoot: "/tmp",
        message: "m",
        payload: payload({ applied: false }),
      }),
    ).toBeUndefined();
  });

  test("rejects fixpoint cap", () => {
    const err = gitCommitAfterApplyIfEligible({
      projectRoot: "/tmp",
      message: "m",
      payload: payload({ terminated_by: "cap", passes: 1 }),
    });
    expect(err).toContain('terminated_by "empty"');
    expect(err).toContain("cap");
  });

  test("ignores GIT_DIR from the environment when committing", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-apply-commit-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    try {
      git("init", "--quiet", "--template=");
      git("config", "user.name", "Codemap Test");
      git("config", "user.email", "test@codemap.test");
      git("config", "commit.gpgsign", "false");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "a.ts"), "export const value = 1;\n");
      git("add", "--", "src/a.ts");
      git("commit", "-m", "initial");
      writeFileSync(join(root, "src", "a.ts"), "export const value = 2;\n");

      const previousGitDir = process.env.GIT_DIR;
      process.env.GIT_DIR = join(root, "does-not-exist");
      try {
        expect(
          gitCommitAfterApplyIfEligible({
            projectRoot: root,
            message: "apply edits",
            payload: payload(),
          }),
        ).toBeUndefined();
      } finally {
        if (previousGitDir === undefined) {
          delete process.env.GIT_DIR;
        } else {
          process.env.GIT_DIR = previousGitDir;
        }
      }
      expect(git("show", "HEAD:src/a.ts")).toBe("export const value = 2;");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allows single-pass apply without terminated_by", () => {
    expect(
      gitCommitAfterApplyIfEligible({
        projectRoot: "/tmp/nonexistent-root-for-git",
        message: "m",
        payload: payload(),
      }),
    ).toContain("git");
  });

  test.each(
    (
      [
        [
          "commits only applied files and preserves unrelated staged changes",
          true,
          "src/my module.ts",
          "notes.txt",
        ],
        [
          "commits applied files with no unrelated staged changes",
          false,
          "src/my module.ts",
          "notes.txt",
        ],
        // Without --literal-pathspecs, `src/*.ts` is a glob that also matches the
        // unrelated staged `src/other.ts` and sweeps it into the commit.
        [
          "treats a glob-named applied file literally",
          true,
          "src/*.ts",
          "src/other.ts",
        ],
      ] as const
    ).filter(
      // Windows filenames cannot contain `*`.
      ([, , filePath]) =>
        process.platform !== "win32" || !filePath.includes("*"),
    ),
  )("%s", (_name, stageUnrelated, filePath, unrelatedPath) => {
    const root = mkdtempSync(join(tmpdir(), "codemap-apply-commit-"));
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    try {
      git("init", "--quiet", "--template=");
      git("config", "user.name", "Codemap Test");
      git("config", "user.email", "test@codemap.test");
      git("config", "commit.gpgsign", "false");
      mkdirSync(join(root, ".git", "hooks"));
      git("config", "core.hooksPath", ".git/hooks");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, filePath), "export const value = 1;\n");
      git("add", "--", filePath);
      git("commit", "-m", "initial");

      const hookPath = join(root, ".git", "hooks", "pre-commit");
      writeFileSync(hookPath, "#!/bin/sh\nprintf ran > .git/apply-hook-ran\n");
      chmodSync(hookPath, 0o755);
      if (stageUnrelated) {
        writeFileSync(join(root, unrelatedPath), "staged notes\n");
        git("add", "--", unrelatedPath);
        writeFileSync(join(root, unrelatedPath), "unstaged notes\n");
      }
      writeFileSync(join(root, filePath), "export const value = 2;\n");

      expect(
        gitCommitAfterApplyIfEligible({
          projectRoot: root,
          message: "apply edits",
          payload: payload({
            files: [{ file_path: filePath, rows_applied: 1 }],
          }),
        }),
      ).toBeUndefined();
      expect(
        git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"),
      ).toBe(filePath);
      expect(git("show", `HEAD:${filePath}`)).toBe("export const value = 2;");
      expect(git("diff", "--cached", "--name-only")).toBe(
        stageUnrelated ? unrelatedPath : "",
      );
      if (stageUnrelated) {
        expect(git("show", `:${unrelatedPath}`)).toBe("staged notes");
        expect(readFileSync(join(root, unrelatedPath), "utf8")).toBe(
          "unstaged notes\n",
        );
      }
      expect(readFileSync(join(root, ".git", "apply-hook-ran"), "utf8")).toBe(
        "ran",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
