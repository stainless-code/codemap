import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkAudit,
  computeRuntime,
  parseAuditRun,
  parseBunLock,
  satisfies,
  validateAllowlist,
} from "./check-audit.mjs";

const TODAY = "2026-12-02";

function makeLock() {
  const lock = {
    workspaces: {
      "": {
        dependencies: { zod: "4.6.7", "@modelcontextprotocol/sdk": "1.32.2" },
      },
      "apps/docs": { dependencies: { blume: "2.2.5" } },
    },
    packages: {
      zod: ["zod@4.6.7", "", {}, "sha"],
      "@modelcontextprotocol/sdk": [
        "@modelcontextprotocol/sdk@1.32.2",
        "",
        { dependencies: { ajv: "^8" } },
        "sha",
      ],
      ajv: ["ajv@8.17.1", "", {}, "sha"],
      blume: ["blume@2.2.5", "", { dependencies: { zod: "^4.6.2" } }, "sha"],
      "brace-expansion": ["brace-expansion@5.0.9", "", {}, "sha"],
    },
  };
  return lock;
}

function allowlistEntry(id, pkg = "brace-expansion", extra = {}) {
  return {
    id,
    reason: "docs build-time only, no src reach",
    expires: "2027-03-02",
    package: pkg,
    ...extra,
  };
}

describe("check-audit", () => {
  it("runtime advisory fails even if allowlisted", () => {
    const audit = {
      zod: [
        {
          url: "https://github.com/advisories/GHSA-mrhx-c7xc-m3w5",
          severity: "high",
          vulnerable_versions: "<4.6.6",
          title: "Zod can exhaust memory",
        },
      ],
    };
    const allowlist = [allowlistEntry("GHSA-mrhx-c7xc-m3w5", "zod")];
    const lock = makeLock();
    // Runtime zod is 4.6.7 which does NOT satisfy <4.6.6, so we need a runtime version that DOES satisfy for this test
    // Force runtime version to vulnerable 4.1.11 to simulate runtime advisory
    const runtime = {
      packages: new Set(["zod"]),
      versions: new Map([["zod", "4.1.11"]]),
    };
    const { failures, warnings } = checkAudit(audit, allowlist, runtime, TODAY);
    expect(failures.join(" ")).toContain("GHSA-mrhx-c7xc-m3w5");
    expect(failures.join(" ")).toContain("runtime");
    expect(warnings.length).toBe(0);
    // Also test with plain Set runtime (name only)
    const { failures: f2 } = checkAudit(
      audit,
      allowlist,
      new Set(["zod"]),
      TODAY,
    );
    expect(f2.join(" ")).toContain("runtime");
  });

  it("expired entry fails", () => {
    const audit = {};
    const allowlist = [
      allowlistEntry("GHSA-qhr7-859c-m2p7", "brace-expansion", {
        expires: "2026-12-01",
      }),
    ];
    const runtime = new Set([]);
    const { failures } = checkAudit(audit, allowlist, runtime, TODAY);
    expect(failures.join(" ")).toContain("expired");
  });

  it("missing reason fails", () => {
    const audit = {};
    const allowlist = [
      {
        id: "GHSA-qhr7-859c-m2p7",
        reason: "",
        expires: "2027-03-02",
        package: "brace-expansion",
      },
    ];
    const { failures } = checkAudit(audit, allowlist, new Set([]), TODAY);
    expect(failures.join(" ")).toContain("missing reason");
  });

  it("unknown id warns (not failure)", () => {
    const audit = {
      "brace-expansion": [
        {
          url: "https://github.com/advisories/GHSA-qhr7-859c-m2p7",
          severity: "high",
          vulnerable_versions: ">=4.0.0 <5.0.11",
          title: "brace-expansion DoS",
        },
      ],
    };
    const allowlist = [allowlistEntry("GHSA-qhr7-859c-m2p7")];
    const runtime = new Set([]);
    const { failures, warnings } = checkAudit(audit, allowlist, runtime, TODAY);
    // The known id matches, so no failure and no warning for it
    expect(failures.length).toBe(0);
    expect(warnings.length).toBe(0);

    const { failures: f2, warnings: w2 } = checkAudit(
      {},
      [allowlistEntry("GHSA-zzzz-zzzz-zzzz".replace(/z/g, "a"))],
      new Set([]),
      TODAY,
    );
    expect(f2.length).toBe(0);
    expect(w2.join(" ")).toContain("stale");
  });

  it("bad output fails", () => {
    const { failures } = checkAudit("not an object", [], new Set([]), TODAY);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.join(" ")).toContain("tool failure");

    const { failures: f2 } = checkAudit(
      { x: "not an array" },
      [],
      new Set([]),
      TODAY,
    );
    expect(f2.join(" ")).toContain("shape invalid");
  });

  it("clean tree passes", () => {
    const { failures, warnings } = checkAudit({}, [], new Set([]), TODAY);
    expect(failures.length).toBe(0);
    expect(warnings.length).toBe(0);
  });

  it("docs high without allowlist fails", () => {
    const audit = {
      "brace-expansion": [
        {
          url: "https://github.com/advisories/GHSA-qhr7-859c-m2p7",
          severity: "high",
          vulnerable_versions: ">=4.0.0 <5.0.11",
          title: "brace-expansion DoS",
        },
      ],
    };
    const { failures } = checkAudit(audit, [], new Set([]), TODAY);
    expect(failures.join(" ")).toContain("not in allowlist");
  });

  it("validateAllowlist catches duplicate and bad date", () => {
    const { errors } = validateAllowlist(
      [
        allowlistEntry("GHSA-qhr7-859c-m2p7"),
        allowlistEntry("GHSA-qhr7-859c-m2p7"),
      ],
      TODAY,
    );
    expect(errors.join(" ")).toContain("duplicate");

    const { errors: e2 } = validateAllowlist(
      [
        {
          id: "GHSA-qhr7-859c-m2p7",
          reason: "x",
          expires: "not-a-date",
          package: "brace-expansion",
        },
      ],
      TODAY,
    );
    expect(e2.join(" ")).toContain("bad expires");
  });

  it("satisfies handles simple ranges", () => {
    expect(satisfies("4.6.7", "<4.6.6")).toBe(false);
    expect(satisfies("4.1.11", "<4.6.6")).toBe(true);
    expect(satisfies("4.2.1", ">=4.0.0 <4.2.3")).toBe(true);
    expect(satisfies("4.2.3", ">=4.0.0 <4.2.3")).toBe(false);
    expect(satisfies("4.2.1", ">= 4.0.0 < 4.2.3")).toBe(true);
    expect(satisfies("4.2.3", ">= 4.0.0 < 4.2.3")).toBe(false);
    expect(satisfies("4.2.3", "*")).toBe(true);
  });

  // Round-1 fail-closed tests (issue #290): each fails on the old script.
  const GHSA = "GHSA-aaaa-bbbb-cccc";
  const allowFor = (pkg) => [
    { id: GHSA, reason: "docs only", expires: "2027-03-02", package: pkg },
  ];
  const adv = (range, extra = {}) => ({
    id: 1,
    url: `https://github.com/advisories/${GHSA}`,
    title: "t",
    severity: "high",
    vulnerable_versions: range,
    ...extra,
  });
  const lockOf = (root, pkgs) => ({
    workspaces: { "": { dependencies: root } },
    packages: pkgs,
  });
  const r1 = computeRuntime(
    lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@1.0.0", "", {}],
      },
    ),
  );

  it("nested copy under runtime parent is checked", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@2.5.0", "", {}],
        "a/b": ["b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [adv("<2.0.0")] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.join(" ")).toContain("runtime");
    const r = computeRuntime(lock);
    expect(r.packages.has("b")).toBe(true);
  });

  it("optional dependency is followed", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { optionalDependencies: { b: "^1" } }],
        b: ["b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [adv("<2.0.0")] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
  });

  it("installed peer dependency is followed", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { peerDependencies: { b: "^1" } }],
        b: ["b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [adv("<2.0.0")] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
  });

  it("root peer and optional dependencies count", () => {
    const lock = {
      workspaces: {
        "": {
          dependencies: { a: "^1" },
          peerDependencies: { p: "^1" },
          optionalDependencies: { o: "^1" },
        },
      },
      packages: {
        a: ["a@1.0.0", "", {}],
        p: ["p@1.0.0", "", {}],
        o: ["o@1.0.0", "", {}],
      },
    };
    const r = computeRuntime(lock);
    expect(r.packages.has("p")).toBe(true);
    expect(r.packages.has("o")).toBe(true);
    const { failures: f1 } = checkAudit(
      { p: [adv("<2.0.0")] },
      allowFor("p"),
      r,
      TODAY,
    );
    expect(f1.length).toBeGreaterThan(0);
    const { failures: f2 } = checkAudit(
      { o: [adv("<2.0.0")] },
      allowFor("o"),
      r,
      TODAY,
    );
    expect(f2.length).toBeGreaterThan(0);
  });

  it("aliased dependency uses the real package name", () => {
    const lock = lockOf({ ali: "npm:real@1" }, { ali: ["real@1.0.0", "", {}] });
    const r = computeRuntime(lock);
    expect(r.packages.has("real")).toBe(true);
    const { failures } = checkAudit(
      { real: [adv("<2.0.0")] },
      allowFor("real"),
      r,
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
  });

  it("scoped nested copy is checked", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { "@s/b": "^1" } }],
        "@s/b": ["@s/b@2.5.0", "", {}],
        "a/@s/b": ["@s/b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { "@s/b": [adv("<2.0.0")] },
      allowFor("@s/b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
  });

  it("missing required lock entry fails, optional missing does not", () => {
    expect(() => computeRuntime(lockOf({ a: "^1" }, {}))).toThrow();
    // optional dependency not in lockfile is allowed
    const lock = lockOf(
      { a: "^1" },
      { a: ["a@1.0.0", "", { optionalDependencies: { b: "^1" } }] },
    );
    expect(() => computeRuntime(lock)).not.toThrow();
    expect(computeRuntime(lock).packages.has("b")).toBe(false);
    // optional peer not installed is allowed
    const lock2 = lockOf(
      { a: "^1" },
      {
        a: [
          "a@1.0.0",
          "",
          {
            peerDependencies: { b: "^1" },
            optionalPeers: ["b"],
          },
        ],
      },
    );
    expect(() => computeRuntime(lock2)).not.toThrow();
    // non-optional peer not installed fails
    const lock3 = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { peerDependencies: { b: "^1" } }],
      },
    );
    expect(() => computeRuntime(lock3)).toThrow();
  });

  it("range with || is safe only when every branch is proven safe", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [adv("<0.5.0 || >=1.0.0 <1.2.0")] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
    expect(satisfies("1.0.0", "<0.5.0 || >=1.0.0 <1.2.0")).toBe(true);
    expect(satisfies("0.4.0", "<0.5.0 || >=1.0.0 <1.2.0")).toBe(true);
    expect(satisfies("0.7.0", "<0.5.0 || >=1.0.0 <1.2.0")).toBe(false);
    expect(satisfies("0.7.0", "<0.5.0 || nonsense")).toBe(true);
    expect(satisfies("0.7.0", "<0.5.0 ||")).toBe(true);
  });

  it("missing vulnerable range never reads as safe", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@1.0.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [{ ...adv("<2"), vulnerable_versions: undefined }] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
    expect(satisfies("1.0.0", undefined)).toBe(true);
    expect(satisfies("1.0.0", "")).toBe(true);
    expect(satisfies("1.0.0", "garbage")).toBe(true);
  });

  it("prerelease version never reads as safe", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@1.0.0-beta.1", "", {}],
      },
    );
    const { failures } = checkAudit(
      { b: [adv("<1.0.0")] },
      allowFor("b"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBeGreaterThan(0);
    expect(satisfies("1.0.0-beta.1", "<1.0.0")).toBe(true);
  });

  it("unknown or missing severity fails", () => {
    const { failures: f1 } = checkAudit(
      { b: [adv("<2.0.0", { severity: "severe" })] },
      [],
      r1,
      TODAY,
    );
    expect(f1.join(" ")).toContain('unknown severity "severe"');
    const { failures: f2 } = checkAudit(
      { b: [adv("<2.0.0", { severity: undefined })] },
      [],
      r1,
      TODAY,
    );
    expect(f2.join(" ")).toContain("missing severity");
  });

  it("safe runtime copy plus vulnerable docs copy may be allowlisted", () => {
    const lock = lockOf(
      { a: "^1" },
      {
        a: ["a@1.0.0", "", { dependencies: { b: "^1" } }],
        b: ["b@2.5.0", "", {}],
      },
    );
    const { failures } = checkAudit(
      { d: [adv("<2.0.0")] },
      allowFor("d"),
      computeRuntime(lock),
      TODAY,
    );
    expect(failures.length).toBe(0);
    // safe runtime b does not cover vulnerable docs d; but b safe with its own allowlist passes
    const r = computeRuntime(lock);
    const { failures: f2 } = checkAudit(
      { b: [adv("<2.0.0")] },
      allowFor("b"),
      r,
      TODAY,
    );
    // b@2.5.0 is outside <2.0.0, so no runtime failure; allowlisted advisory passes
    expect(f2.length).toBe(0);
  });

  it("lock parser keeps trailing-comma text inside strings", () => {
    const obj = parseBunLock(
      '{"workspaces": {"": {"dependencies": {"a": "1"}}}, "packages": {"a": ["a@1.0.0", "", {"description": "x,}"}]}}',
    );
    expect(obj.packages.a[2].description).toBe("x,}");
  });

  it("a version number too large to compare is vulnerable", () => {
    expect(satisfies("1.0.0", "<999999999999999999999.0.0")).toBe(true);
    expect(satisfies("999999999999999999999.0.0", "<2.0.0")).toBe(true);
  });

  it("a malformed dependency map is rejected", () => {
    for (const bad of [null, "bad", 0, []]) {
      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ]) {
        expect(() =>
          computeRuntime({
            workspaces: { "": { dependencies: {}, [field]: bad } },
            packages: {},
          }),
        ).toThrow("unexpected bun.lock shape");
        expect(() =>
          computeRuntime({
            workspaces: { "": { dependencies: { a: "1" } } },
            packages: { a: ["a@1.0.0", "", { [field]: bad }] },
          }),
        ).toThrow("unexpected bun.lock shape");
      }
    }
    expect(() =>
      computeRuntime({
        workspaces: { "": { dependencies: { a: "1" } } },
        packages: { a: ["a@1.0.0", "", []] },
      }),
    ).toThrow("unexpected bun.lock shape");
    expect(() =>
      computeRuntime({
        workspaces: { "": { dependencies: { a: "1" } } },
        packages: { a: ["a@1.0.0", "", { optionalPeers: "b" }] },
      }),
    ).toThrow("unexpected bun.lock shape");
  });

  it("only a normal audit exit counts as a result", () => {
    const run = (over) =>
      parseAuditRun({ status: 0, signal: null, stdout: "{}", ...over });
    expect(run({})).toEqual({});
    expect(run({ status: 1, stdout: '{"b":[{}]}' })).toEqual({ b: [{}] });
    expect(() => run({ status: 1, stdout: '{"b":[]}' })).toThrow(
      "no advisories",
    );
    expect(() => run({ status: 2 })).toThrow("bun audit failed");
    expect(() => run({ status: null, signal: "SIGTERM" })).toThrow(
      "bun audit failed",
    );
    expect(() => run({ status: null, error: new Error("ENOENT") })).toThrow(
      "bun audit failed",
    );
    expect(() => run({ status: 1, stdout: "{}" })).toThrow("no advisories");
    expect(() => run({ stdout: "" })).toThrow("no output");
    expect(() => run({ stdout: "[]" })).toThrow("failed to parse");
    expect(() => run({ stdout: "oops" })).toThrow("failed to parse");
  });

  it("a range that is not valid semver is vulnerable", () => {
    for (const range of ["<1.0.0-.", "<1.0.0+.", "<1.0.0-", "<1.0.0-a..b"]) {
      expect(satisfies("1.0.0", range)).toBe(true);
    }
    expect(satisfies("1.0.0", "<1.0.0-beta.1")).toBe(false);
  });

  it("a runtime package that is not a registry entry is rejected", () => {
    for (const entry of [
      ["a@1.0.0"],
      ["a@1.0.0", ""],
      ["a@1.0.0", "", null],
      ["a@github:x/a#abc", { dependencies: { b: "1" } }, "x-a-abc"],
      ["a@./local", { dependencies: { b: "1" } }],
      ["a@workspace:packages/a"],
    ]) {
      expect(() =>
        computeRuntime({
          workspaces: { "": { dependencies: { a: "1" } } },
          packages: { a: entry },
        }),
      ).toThrow("unexpected bun.lock shape");
    }
  });
});

describe("check-audit CLI", () => {
  const ROOT = join(import.meta.dirname, "..");
  const DOCS_ID = "GHSA-aaaa-bbbb-cccc";
  const RUNTIME_ID = "GHSA-dddd-eeee-ffff";
  let dir;
  let lock;
  let allowlist;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "check-audit-"));
    lock = join(dir, "bun.lock");
    allowlist = join(dir, "allowlist.json");
    writeFileSync(
      lock,
      JSON.stringify({
        workspaces: { "": { dependencies: { a: "4" } } },
        packages: { a: ["a@4.6.7", "", {}] },
      }),
    );
    writeFileSync(
      allowlist,
      JSON.stringify([
        allowlistEntry(DOCS_ID, "d"),
        allowlistEntry(RUNTIME_ID, "a"),
      ]),
    );
    writeFileSync(join(dir, "bun"), "#!/bin/sh\necho '{}'\n");
    chmodSync(join(dir, "bun"), 0o755);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "check-audit.mjs"),
        "--today",
        TODAY,
        "--allowlist",
        allowlist,
        ...args,
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      },
    );

  const report = (pkg, id, range) => {
    const path = join(dir, "report.json");
    writeFileSync(
      path,
      JSON.stringify({
        [pkg]: [
          {
            url: `https://github.com/advisories/${id}`,
            severity: "high",
            title: "t",
            vulnerable_versions: range,
          },
        ],
      }),
    );
    return path;
  };

  const check = (pkg, id, range) =>
    cli("--lock", lock, "--audit-json", report(pkg, id, range));

  it("an allowlisted advisory needs a readable version range", () => {
    for (const range of ["<2.0.0", "*", ">= 1.0.0 < 2.0.0"]) {
      expect(check("d", DOCS_ID, range).status).toBe(0);
    }
    for (const range of [
      undefined,
      "",
      "garbage",
      "<2.0.0 ||",
      "<2.0.0-01",
      "<02.0.0",
      ">= ",
    ]) {
      const run = check("d", DOCS_ID, range);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(
        `high ${DOCS_ID} for d has a missing or unreadable version range`,
      );
    }
  });

  it("an invalid prerelease number does not read as safe", () => {
    for (const range of ["<4.6.7-0", "<4.6.7-1a", "<4.6.7-beta.10"]) {
      expect(check("a", RUNTIME_ID, range).status).toBe(0);
    }
    for (const range of ["<4.6.7-01", "<4.6.7-00", "<4.6.7-beta.01"]) {
      const run = check("a", RUNTIME_ID, range);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`runtime high ${RUNTIME_ID} for a`);
    }
  });

  it("--lock and --audit-json need a value", () => {
    const empty = report("d", DOCS_ID, "<2.0.0");
    for (const [flag, ...args] of [
      ["--lock"],
      ["--audit-json"],
      ["--lock", ""],
      ["--lock", "--audit-json", empty],
      ["--audit-json", "--lock", lock],
    ]) {
      const run = cli(flag, ...args);
      expect(run.stderr).toContain(`${flag} needs a value`);
      expect(run.status).toBe(1);
    }
  });

  it.skipIf(process.platform === "win32")(
    "--lock for another file is refused with the live audit",
    () => {
      const run = cli("--lock", lock);
      expect(run.stderr).toContain("--lock needs --audit-json");
      expect(run.status).toBe(1);
      expect(cli("--lock", "bun.lock").status).toBe(0);
      expect(cli("--lock", join(ROOT, "bun.lock")).status).toBe(0);
    },
  );
});
