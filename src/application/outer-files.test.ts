import { afterEach, beforeEach, expect, it } from "bun:test";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";
import { createOuterFiles } from "./outer-files";
import type { OuterFiles } from "./outer-files";

const tempDir = tempDirs();
const LATER = Date.now() + 60_000;

let folder: string;
let changes: number;
let outerFiles: OuterFiles;

const at = (name: string) => join(folder, name);

const changesSeenAfter = (edit: () => void): number => {
  edit();
  changes = 0;
  outerFiles.look();
  return changes;
};

beforeEach(() => {
  folder = tempDir("codemap-outer-files-");
  changes = 0;
  writeFileSync(at("always"), "1");
  outerFiles = createOuterFiles([at("always"), at("missing")], () => changes++);
});

afterEach(() => outerFiles.stop());

it("reports a file once when it appears, changes or goes", () => {
  expect(changesSeenAfter(() => {})).toBe(0);
  expect(changesSeenAfter(() => writeFileSync(at("missing"), "1"))).toBe(1);
  expect(changesSeenAfter(() => writeFileSync(at("always"), "22"))).toBe(1);
  expect(changesSeenAfter(() => rmSync(at("always")))).toBe(1);
  expect(changesSeenAfter(() => {})).toBe(0);
});

it("looks by itself every few seconds until it stops", async () => {
  writeFileSync(at("always"), "22");
  const deadline = Date.now() + 20_000;
  while (changes === 0 && Date.now() < deadline) await Bun.sleep(20);
  expect(changes).toBe(1);
  outerFiles.stop();
  writeFileSync(at("always"), "333");
  await Bun.sleep(2_500);
  expect(changes).toBe(1);
}, 30_000);

it("reports a file that another one of the same size replaces", () => {
  writeFileSync(at("other"), "2");
  expect(changesSeenAfter(() => renameSync(at("other"), at("always")))).toBe(1);
});

it("keeps what it knew about a file when it follows others", () => {
  writeFileSync(at("always"), "22");
  outerFiles.follow([], LATER);
  expect(changesSeenAfter(() => {})).toBe(1);
});

it("reports a new file that changed while the index was made", () => {
  writeFileSync(at("new"), "1");
  outerFiles.follow([at("new")], Math.floor(statSync(at("new")).ctimeMs));
  expect(changesSeenAfter(() => {})).toBe(1);
  expect(changesSeenAfter(() => {})).toBe(0);
});

it("reports a new file that went while the index was made", () => {
  outerFiles.follow([at("gone")], LATER);
  expect(changesSeenAfter(() => {})).toBe(1);
  outerFiles.follow([at("gone")], LATER);
  expect(changesSeenAfter(() => {})).toBe(0);
});

it("follows only the files of the last list", () => {
  writeFileSync(at("new"), "1");
  outerFiles.follow([at("new")], LATER);
  expect(changesSeenAfter(() => {})).toBe(0);
  expect(changesSeenAfter(() => writeFileSync(at("new"), "22"))).toBe(1);
  outerFiles.follow([], LATER);
  expect(changesSeenAfter(() => writeFileSync(at("new"), "333"))).toBe(0);
});
