import { describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDiskSpelling } from "./disk-spelling";

describe("createDiskSpelling", () => {
  it("a new spelling object per run sees the disk as it is now", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-spelling-"));
    try {
      mkdirSync(join(root, "SRC"), { recursive: true });
      writeFileSync(join(root, "SRC", "a.ts"), "");
      const first = createDiskSpelling(root);
      if (first === undefined) return;
      expect(first("src/a.ts")).toBe("SRC/a.ts");

      renameSync(join(root, "SRC"), join(root, "Src"));
      expect(first("src/a.ts")).toBe("SRC/a.ts");

      const second = createDiskSpelling(root);
      expect(second?.("src/a.ts")).toBe("Src/a.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
