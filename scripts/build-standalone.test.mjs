import { describe, expect, it } from "bun:test";

import contract from "../release/contract.json" with { type: "json" };
import {
  archiveFileName,
  assertSha256,
  standaloneTarget,
} from "./build-standalone.ts";

describe("standalone archive build", () => {
  it("names the archive by version, OS and CPU", () => {
    const { file } = standaloneTarget("linux", "x64");

    expect(archiveFileName(file, "1.2.3")).toBe(
      "codemap_1.2.3_linux_amd64.tar.gz",
    );
  });

  it("has a pinned Node runtime for every platform in the contract", () => {
    const nodeArch = { amd64: "x64", arm64: "arm64" };

    for (const { goos, goarch } of contract.archives) {
      expect(() => standaloneTarget(goos, nodeArch[goarch])).not.toThrow();
    }
  });

  it("refuses a platform that the contract does not list", () => {
    expect(() => standaloneTarget("sunos", "x64")).toThrow(
      "No standalone build for sunos-x64",
    );
  });

  it("refuses a download whose bytes do not match the pinned checksum", () => {
    const abc = new TextEncoder().encode("abc");
    const abcSha256 =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    expect(() => assertSha256("node", abc, abcSha256)).not.toThrow();
    expect(() =>
      assertSha256("node", new TextEncoder().encode("abd"), abcSha256),
    ).toThrow("Checksum mismatch for node");
  });
});
