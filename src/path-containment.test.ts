import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import { indexablePathStat, isWithinProjectRoot } from "./path-containment";
import { canCreateSymlinks } from "./test/symlink-capable";

describe("isWithinProjectRoot", () => {
  it("rejects a sibling that only shares a string prefix with the root", () => {
    const root = resolve(sep, "repo", "app");
    expect(
      isWithinProjectRoot(root, resolve(sep, "repo", "application", "file.ts")),
    ).toBe(false);
    expect(isWithinProjectRoot(root, join(root, "file.ts"))).toBe(true);
    expect(isWithinProjectRoot(root, root)).toBe(true);
  });
});

describe("indexablePathStat", () => {
  it.skipIf(!canCreateSymlinks())(
    "returns null for a path reached through a symbolic link",
    () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-contain-"));
      const outside = mkdtempSync(join(tmpdir(), "codemap-contain-out-"));
      try {
        writeFileSync(join(outside, "a.ts"), "");
        symlinkSync(outside, join(root, "linked"), "dir");
        expect(indexablePathStat(root, "linked/a.ts", new Set())).toBeNull();
        expect(indexablePathStat(root, "linked", new Set())).toBeNull();
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("returns the stat inside the root and null for a missing path", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-contain-"));
    try {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "a.ts"), "x");
      expect(indexablePathStat(root, "src/a.ts", new Set())?.isFile()).toBe(
        true,
      );
      expect(indexablePathStat(root, "src/missing.ts", new Set())).toBeNull();
      expect(indexablePathStat(root, "../a.ts", new Set())).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
