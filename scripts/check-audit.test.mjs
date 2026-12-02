import { describe, expect, it } from "bun:test";

import {
  checkAudit,
  computeRuntime,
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
  });
});
