/**
 * Every remote `uses:` in `.github/**` and `action.yml` must pin a 40-hex
 * commit SHA with a trailing version comment (e.g. `owner/repo@<sha> # v7`).
 *
 * Tags and branches are mutable, so an unpinned action can change under us
 * without review. Local (`./`) and `docker://` references are exempt.
 *
 * Runs as part of `bun run test:scripts` (CI `test` job), so an unpinned
 * `uses:` fails CI.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SHA_REF = /^[^@\s]+@[0-9a-f]{40}$/;
const USES_LINE = /(?:^|\s)uses:\s*(\S+)(?:\s+#\s*(.+?))?\s*$/;
const EXEMPT_PREFIXES = ["./", "../", "docker://"];

/**
 * @param {string} text
 * @returns {Array<{ line: number; ref: string; reason: string }>}
 */
export function findUnpinnedUses(text) {
  const violations = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) continue; // prose / commented-out examples
    const match = USES_LINE.exec(line);
    if (!match) continue;
    const [, ref, comment] = match;
    if (EXEMPT_PREFIXES.some((prefix) => ref.startsWith(prefix))) continue;
    if (!SHA_REF.test(ref)) {
      violations.push({
        line: index + 1,
        ref,
        reason: "not a 40-hex commit SHA",
      });
      continue;
    }
    if (!comment || !/^v?\d/.test(comment)) {
      violations.push({
        line: index + 1,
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
      "steps:",
      "  - uses: actions/checkout@v7",
      "  - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7",
      "  - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
      "  - uses: ./.github/actions/setup",
      "  - uses: docker://alpine:3.20",
      "  # - uses: actions/checkout@v4",
    ].join("\n");

    expect(findUnpinnedUses(fixture)).toEqual([
      {
        line: 2,
        ref: "actions/checkout@v7",
        reason: "not a 40-hex commit SHA",
      },
      {
        line: 4,
        ref: "actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
        reason: "missing `# <version>` comment",
      },
    ]);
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
