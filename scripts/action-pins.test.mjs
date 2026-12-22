/**
 * Every remote `uses:` in `.github/**` and `action.yml` must pin a 40-hex
 * commit SHA with a trailing version comment (e.g. `owner/repo@<sha> # v7`).
 *
 * Tags and branches are mutable, so an unpinned action can change under us
 * without review. Local (`./`) references are exempt; `docker://` images must
 * pin an immutable `@sha256:` digest.
 *
 * Files are parsed with `Bun.YAML` so multiline scalars (`- uses:` on one line,
 * the ref on the next) and reusable-workflow `jobs.*.uses` are covered. Version
 * comments are read from the raw line that carries each value, and the count of
 * raw `uses:` entries must match the parsed walk — unsupported syntax (e.g. a
 * flow mapping) fails instead of being skipped.
 *
 * Runs as part of `bun run test:scripts` (CI `test` job), so an unpinned
 * `uses:` fails CI.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SHA_REF = /^[^@\s]+@[0-9a-f]{40}$/;
const EXEMPT_PREFIXES = ["./", "../"];
const DOCKER_DIGEST_REF = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;

/**
 * @typedef {object} RawUses
 * @property {number} line 1-based line carrying the ref
 * @property {string} ref
 * @property {string | null} comment trailing `# ...` comment, if any
 */

/**
 * Ordered `uses:` occurrences, inline or multiline, skipping comment lines.
 * @param {string} text
 * @returns {RawUses[]}
 */
function rawUses(text) {
  const lines = text.split("\n");
  /** @type {RawUses[]} */
  const out = [];
  /** Indent of the key that opened a `|` / `>` block scalar, or -1 outside one. */
  let blockIndent = -1;
  for (const [index, line] of lines.entries()) {
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== -1) {
      // Block scalar content (e.g. a `run: |` heredoc) is text, not YAML keys.
      if (line.trim() === "" || indent > blockIndent) continue;
      blockIndent = -1;
    }
    if (/^\s*(?:-\s+)?[\w-]+:\s*[|>][-+0-9]*\s*(?:#.*)?$/.test(line)) {
      blockIndent = indent;
      continue;
    }
    if (line.trimStart().startsWith("#")) continue;
    const match = /^\s*(?:-\s+)?uses:\s*(.*)$/.exec(line);
    if (!match) continue;

    let rest = match[1].trim();
    let lineNumber = index + 1;
    if (rest === "" || rest.startsWith("#")) {
      let next = index + 1;
      while (next < lines.length && lines[next].trim() === "") next++;
      if (next < lines.length && !lines[next].trimStart().startsWith("#")) {
        rest = lines[next].trim();
        lineNumber = next + 1;
      }
    }

    /** @type {string | null} */
    let comment = null;
    const hash = rest.search(/\s#/);
    if (hash !== -1) {
      comment = rest
        .slice(hash + 1)
        .replace(/^#\s*/, "")
        .trim();
      rest = rest.slice(0, hash).trim();
    } else if (rest.startsWith("#")) {
      comment = rest.replace(/^#\s*/, "").trim();
      rest = "";
    }
    // Quoted scalars parse to the unquoted ref.
    const quoted = /^(["'])(.*)\1$/.exec(rest);
    if (quoted) rest = quoted[2];
    out.push({ line: lineNumber, ref: rest, comment });
  }
  return out;
}

/**
 * Every `uses:` value the workflow/action schema can carry, in document order:
 * step refs plus reusable-workflow `jobs.<id>.uses`.
 * @param {unknown} doc
 * @returns {string[]}
 */
function parsedUses(doc) {
  /** @type {string[]} */
  const values = [];
  /** @param {unknown} steps */
  const walkSteps = (steps) => {
    if (!Array.isArray(steps)) return;
    for (const step of steps) {
      if (step && typeof step === "object" && "uses" in step) {
        values.push(String(step.uses));
      }
    }
  };

  if (doc && typeof doc === "object") {
    const root = /** @type {{ runs?: { steps?: unknown } }} */ (doc);
    walkSteps(root.runs?.steps);

    const jobs = /** @type {{ jobs?: Record<string, unknown> }} */ (doc).jobs;
    for (const job of Object.values(jobs ?? {})) {
      if (!job || typeof job !== "object") continue;
      if ("uses" in job) values.push(String(job.uses));
      walkSteps(/** @type {{ steps?: unknown }} */ (job).steps);
    }
  }
  return values;
}

/**
 * @param {string} text
 * @returns {Array<{ line: number; ref: string; reason: string }>}
 */
export function findUnpinnedUses(text) {
  const parsed = parsedUses(Bun.YAML.parse(text));
  const raw = rawUses(text);
  /** @type {Array<{ line: number; ref: string; reason: string }>} */
  const violations = [];

  if (parsed.length !== raw.length) {
    return [
      {
        line: 0,
        ref: raw.map((entry) => entry.ref).join(", ") || "(none)",
        reason: `found ${raw.length} raw uses: entries for ${parsed.length} parsed ones`,
      },
    ];
  }

  for (const [index, expected] of parsed.entries()) {
    const { line, ref, comment } = raw[index];
    if (ref !== expected) {
      violations.push({
        line,
        ref,
        reason: `raw/parsed mismatch (parsed \`${expected}\`)`,
      });
      continue;
    }
    if (EXEMPT_PREFIXES.some((prefix) => ref.startsWith(prefix))) continue;
    if (ref.startsWith("docker://")) {
      if (!DOCKER_DIGEST_REF.test(ref)) {
        violations.push({
          line,
          ref,
          reason: "docker image not pinned to a sha256 digest",
        });
      }
      continue;
    }
    if (!SHA_REF.test(ref)) {
      violations.push({ line, ref, reason: "not a 40-hex commit SHA" });
      continue;
    }
    if (!comment || !/^v?\d/.test(comment)) {
      violations.push({
        line,
        ref,
        reason: "missing `# <version>` comment",
      });
    }
  }
  return violations;
}

/** @param {string} dir @returns {string[]} */
function collectYaml(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectYaml(full));
    else if (/\.ya?ml$/.test(entry.name)) files.push(full);
  }
  return files;
}

const TARGETS = [
  ...collectYaml(join(ROOT, ".github")),
  join(ROOT, "action.yml"),
];

describe("GitHub Actions pins", () => {
  it("flags tag, branch, and uncommented refs", () => {
    const fixture = [
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v7",
      "      - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7",
      "      - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
      "      - uses: ./.github/actions/setup",
      "      - uses: docker://alpine:3.20",
      `      - uses: docker://alpine@sha256:${"a".repeat(64)}`,
      "      # - uses: actions/checkout@v4",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([
      {
        line: 5,
        ref: "actions/checkout@v7",
        reason: "not a 40-hex commit SHA",
      },
      {
        line: 7,
        ref: "actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
        reason: "missing `# <version>` comment",
      },
      {
        line: 9,
        ref: "docker://alpine:3.20",
        reason: "docker image not pinned to a sha256 digest",
      },
    ]);
  });

  it("accepts quoted pinned refs and ignores uses: text inside run blocks", () => {
    const fixture = [
      "jobs:",
      "  test:",
      "    steps:",
      '      - uses: "actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0" # v7',
      "      - run: |",
      "          cat <<'EOF'",
      "          uses: example/not-a-step@v1",
      "          EOF",
      "      - uses: actions/checkout@v7",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([
      {
        line: 9,
        ref: "actions/checkout@v7",
        reason: "not a 40-hex commit SHA",
      },
    ]);
  });

  it("flags a tag on the continuation line of a multiline uses:", () => {
    const fixture = [
      "jobs:",
      "  test:",
      "    steps:",
      "      - uses:",
      "          actions/checkout@v7",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([
      {
        line: 5,
        ref: "actions/checkout@v7",
        reason: "not a 40-hex commit SHA",
      },
    ]);
  });

  it("accepts a pinned multiline uses: with a version comment", () => {
    const fixture = [
      "jobs:",
      "  test:",
      "    steps:",
      "      - uses:",
      "          actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([]);
  });

  it("flags unpinned reusable-workflow jobs.<id>.uses", () => {
    const fixture = [
      "jobs:",
      "  call-unpinned:",
      "    uses: owner/repo/.github/workflows/ci.yml@v1",
      "  call-pinned:",
      "    uses: owner/repo/.github/workflows/ci.yml@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v1",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([
      {
        line: 3,
        ref: "owner/repo/.github/workflows/ci.yml@v1",
        reason: "not a 40-hex commit SHA",
      },
    ]);
  });

  it("fails on flow-style steps instead of skipping them", () => {
    const fixture = [
      "jobs:",
      "  test:",
      "    steps: [{uses: actions/checkout@v7}]",
    ].join("\n");

    const violations = findUnpinnedUses(fixture);
    expect(violations.length).toBe(1);
    expect(violations[0].reason).toContain("raw uses");
  });

  it("runs every setup-node at a version that satisfies engines.node", () => {
    // Codemap refuses to start below its engines floor (Node 22.12/22.13
    // crash its SQLite module), so an Action pinning an older Node would
    // break every run after publish.
    const engines = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
      .engines?.node;
    const floor = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(engines ?? "");
    expect(
      floor,
      `engines.node "${engines}" must be a >= floor`,
    ).not.toBeNull();
    const floorParts = floor.slice(1).map(Number);
    const atLeastFloor = (pin) => {
      const parts = pin
        .split(".")
        .map((part) => Number.parseInt(part, 10) || 0);
      while (parts.length < 3) parts.push(0);
      for (let i = 0; i < 3; i++) {
        if (parts[i] !== floorParts[i]) return parts[i] > floorParts[i];
      }
      return true;
    };
    const violations = [];
    for (const file of TARGETS) {
      const rel = file.slice(ROOT.length + 1);
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        const match = /^\s*node-version:\s*["']?([^"'\s#]+)["']?\s*$/.exec(
          line,
        );
        if (match && !atLeastFloor(match[1])) {
          violations.push(`${rel}:${index + 1} pins Node ${match[1]}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("pins every remote uses: to a SHA with a version comment", () => {
    /** @type {Array<{ file: string; line: number; ref: string; reason: string }>} */
    const violations = [];
    for (const file of TARGETS) {
      const rel = file.slice(ROOT.length + 1);
      for (const violation of findUnpinnedUses(readFileSync(file, "utf8"))) {
        violations.push({ file: rel, ...violation });
      }
    }
    expect(violations).toEqual([]);
  });
});
