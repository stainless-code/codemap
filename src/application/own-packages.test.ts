import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOwnPackages } from "./own-packages";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-own-packages-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(folder: string, manifest: string): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "package.json"), manifest);
}

const namesAround = (folder: string) =>
  createOwnPackages(root)
    .packagesAround(folder)
    .map(({ name }) => name);

it("sees a package that changes while the process runs", () => {
  write(".", '{ "name": "before" }');
  expect(namesAround(".")).toEqual(["before"]);
  write(".", '{ "name": "after" }');
  expect(namesAround(".")).toEqual(["after"]);
});

it("lists the packages that hold a folder, innermost first", () => {
  write(".", '{ "name": "root" }');
  write("packages/lib", '{ "name": "@me/lib" }');
  write("packages/lib/esm", '{ "type": "module" }');
  write("packages/broken", "{");
  expect(namesAround("packages/lib/esm/deep")).toEqual(["@me/lib", "root"]);
  expect(namesAround("packages/broken")).toEqual(["root"]);
});

it("finds no own package outside the project or among installed ones", () => {
  write(".", '{ "name": "root" }');
  write("node_modules/left-pad", '{ "name": "left-pad" }');
  expect(namesAround("node_modules/left-pad/lib")).toEqual([]);
  expect(namesAround("../elsewhere")).toEqual([]);
  expect(namesAround("/elsewhere")).toEqual([]);
});
