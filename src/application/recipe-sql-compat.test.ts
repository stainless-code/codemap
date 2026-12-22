import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const RECIPES_DIR = join(import.meta.dir, "..", "..", "templates", "recipes");
const AGGREGATES = new Set([
  "avg",
  "count",
  "group_concat",
  "json_group_array",
  "json_group_object",
  "max",
  "min",
  "sum",
  "total",
  "string_agg",
]);

function maskSql(sql: string): string {
  const chars = [...sql];
  const out: string[] = chars.map((ch) => (ch === "\n" ? "\n" : " "));
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    const next = chars[i + 1];
    if (ch === "-" && next === "-") {
      while (i < chars.length && chars[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < chars.length && !(chars[i] === "*" && chars[i + 1] === "/"))
        i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < chars.length) {
        if (chars[i] === "\\") {
          i += 2;
          continue;
        }
        if (chars[i] === quote) {
          if (quote === "'" && chars[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join("");
}

function aggregateOrderBy(sql: string): string[] {
  const masked = maskSql(sql);
  const offenders: string[] = [];
  const aggregate = new RegExp(
    `\\b(${[...AGGREGATES].join("|")})\\s*\\(`,
    "gi",
  );
  for (const match of masked.matchAll(aggregate)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < masked.length; i++) {
      if (masked[i] === "(") depth++;
      else if (masked[i] === ")") {
        depth--;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === -1) continue;
    let nested = 0;
    for (let i = open + 1; i < close; i++) {
      if (masked[i] === "(") nested++;
      else if (masked[i] === ")") nested--;
      else if (
        nested === 0 &&
        /^order\s+by\b/i.test(masked.slice(i)) &&
        !/[A-Za-z0-9_$]/.test(masked[i - 1] ?? "")
      ) {
        offenders.push(match[0]);
        break;
      }
    }
  }
  return offenders;
}

describe("bundled recipe SQL is compatible with SQLite 3.43", () => {
  it("has no ORDER BY inside an aggregate call", () => {
    const offenders = readdirSync(RECIPES_DIR)
      .filter((name) => name.endsWith(".sql"))
      .flatMap((name) =>
        aggregateOrderBy(readFileSync(join(RECIPES_DIR, name), "utf8")).map(
          (call) => `${name}: ${call}`,
        ),
      );
    expect(offenders).toEqual([]);
  });
});
