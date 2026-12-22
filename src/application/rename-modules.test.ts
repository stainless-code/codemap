import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ownPackagesOnDisk } from "./rename-modules";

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
  expect([...ownPackagesOnDisk(root).keys()]).toEqual(["before"]);
  write("after");
  expect([...ownPackagesOnDisk(root).keys()]).toEqual(["after"]);
});
