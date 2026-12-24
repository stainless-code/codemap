import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { parsePrCommentRest, runPrCommentCmd } from "./cmd-pr-comment";

installCodemapTestTeardown();
const makeTempDir = tempDirs();

describe("parsePrCommentRest", () => {
  it("parses input path and flags", () => {
    expect(parsePrCommentRest(["pr-comment", "audit.json", "--json"])).toEqual({
      kind: "run",
      inputPath: "audit.json",
      shape: undefined,
      json: true,
    });
  });

  it("errors on missing input file", () => {
    expect(parsePrCommentRest(["pr-comment"])).toMatchObject({
      kind: "error",
    });
  });
});

describe("runPrCommentCmd stdin guard", () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  it("rejects - when stdin is a TTY", async () => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const desc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });
    try {
      await runPrCommentCmd({
        root: process.cwd(),
        configFile: undefined,
        inputPath: "-",
        shape: undefined,
        json: false,
      });
      expect(stderr.mock.calls[0]?.[0]).toContain("stdin is a TTY");
      expect(process.exitCode).toBe(1);
      // External: Bun ignores `process.exitCode = undefined`; reset to 0 explicitly.
      process.exitCode = 0;
    } finally {
      stderr.mockRestore();
      if (desc) Object.defineProperty(process.stdin, "isTTY", desc);
      else Reflect.deleteProperty(process.stdin, "isTTY");
    }
  });

  it("names the expected shape when --shape audit gets SARIF input", async () => {
    const root = makeTempDir("codemap-pr-comment-");
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      writeFileSync(
        join(root, "findings.sarif"),
        JSON.stringify({ version: "2.1.0", runs: [] }),
      );
      await runPrCommentCmd({
        root,
        configFile: undefined,
        inputPath: join(root, "findings.sarif"),
        shape: "audit",
        json: false,
      });
      expect(process.exitCode).toBe(1);
      const message = String(stderr.mock.calls[0]?.[0] ?? "");
      expect(message).toContain(
        'expected an audit envelope with a "deltas" object',
      );
      expect(message).not.toContain("Object.entries");
      process.exitCode = 0;
    } finally {
      stderr.mockRestore();
    }
  });
});
