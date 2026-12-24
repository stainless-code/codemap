import { describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  bundledPackageNames,
  writeThirdPartyLicences,
} from "./write-third-party-licences.ts";

describe("writeThirdPartyLicences", () => {
  it("lists the bundled packages from the tsdown config", () => {
    expect(bundledPackageNames()).toEqual(["zod"]);
  });

  it("copies each bundled package licence into dist", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-licences-"));
    try {
      mkdirSync(join(root, "node_modules", "zod"), { recursive: true });
      writeFileSync(
        join(root, "node_modules", "zod", "LICENSE"),
        "MIT License\n\nCopyright (c) 2025 Colin McDonnell\n",
      );
      const written = writeThirdPartyLicences(root);
      expect(written).toEqual([
        join(root, "dist", "third-party-licenses", "zod.txt"),
      ]);
      expect(readFileSync(written[0], "utf8")).toContain(
        "Copyright (c) 2025 Colin McDonnell",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
