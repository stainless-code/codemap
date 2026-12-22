import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ownImportLacksSourceEdge, ownPackagesOnDisk } from "./rename-modules";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-own-packages-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("sees a package that changes while the process runs", () => {
  const write = (name: string) =>
    writeFileSync(join(root, "package.json"), JSON.stringify({ name }));
  write("before");
  expect([...ownPackagesOnDisk(root, ["package.json"]).keys()]).toEqual([
    "before",
  ]);
  write("after");
  expect([...ownPackagesOnDisk(root, ["package.json"]).keys()]).toEqual([
    "after",
  ]);
});

it("counts an unresolved import below a package without `exports` as a gap", () => {
  const directory = "packages/lib";
  const gap = (exports: unknown, specifier: string) =>
    ownImportLacksSourceEdge({ directory, exports }, specifier, null);
  expect(gap(undefined, "@me/lib/util/dates")).toBe(true);
  expect(gap({ ".": "./dist/index.js" }, "@me/lib/util/dates")).toBe(false);
});
