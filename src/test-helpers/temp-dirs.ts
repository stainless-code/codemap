import { afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "./remove-tree";

export function tempDirs(): (prefix: string) => string {
  const made: string[] = [];
  afterAll(async () => {
    for (const dir of made.splice(0)) await removeTree(dir);
  }, 60_000);
  return (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
}
