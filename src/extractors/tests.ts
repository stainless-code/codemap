/**
 * Test-suite metadata extractor: every describe/it/test/suite block with
 * its skip/only/todo flags + hierarchy.
 *
 * Framework detected from the file's static imports — if multiple test
 * frameworks are imported (rare), priority is vitest > jest > bun-test >
 * node-test > mocha. Files with no test-framework import default to
 * 'unknown' and still emit rows when patterns match (mocha-style global
 * describe with no imports is common in older codebases).
 */

import type { Argument, Expression, VisitorObject } from "oxc-parser";

import { offsetToLine } from "./offsets";
import type { ExtractContext, TierExtractor } from "./types";

type CallNode = Parameters<NonNullable<VisitorObject["CallExpression"]>>[0];
type CallExitNode = Parameters<
  NonNullable<VisitorObject["CallExpression:exit"]>
>[0];

type TestKind = "describe" | "it" | "test" | "suite" | "context";
type Framework =
  | "vitest"
  | "jest"
  | "bun-test"
  | "node-test"
  | "mocha"
  | "unknown";

function isTestKind(value: string): value is TestKind {
  return (
    value === "describe" ||
    value === "it" ||
    value === "test" ||
    value === "suite" ||
    value === "context"
  );
}

function detectFramework(ctx: ExtractContext): Framework {
  const sources = new Set<string>();
  for (const imp of ctx.imports) sources.add(imp.source);
  if (sources.has("vitest")) return "vitest";
  if (sources.has("@jest/globals") || sources.has("jest")) return "jest";
  if (sources.has("bun:test")) return "bun-test";
  if (sources.has("node:test") || sources.has("test")) return "node-test";
  if (sources.has("mocha")) return "mocha";
  return "unknown";
}

type Flag = "skip" | "only" | "todo" | "conditional";

const MODIFIERS = new Map<string, Flag | null>([
  ["skip", "skip"],
  ["fixme", "skip"],
  ["only", "only"],
  ["todo", "todo"],
  ["skipIf", "conditional"],
  ["runIf", "conditional"],
  ["each", null],
  ["for", null],
  ["concurrent", null],
  ["sequential", null],
  ["serial", null],
  ["parallel", null],
  ["shuffle", null],
]);

/** These return the function that declares the test. */
const FACTORIES = new Set(["each", "for", "skipIf", "runIf"]);

const SKIPPING_ALIASES = new Map<string, TestKind>([
  ["xit", "it"],
  ["xtest", "test"],
  ["xdescribe", "describe"],
]);

/** Names that a test framework offers without an import. */
export const TEST_GLOBALS: ReadonlySet<string> = new Set([
  "describe",
  "it",
  "test",
  "suite",
  "context",
  ...SKIPPING_ALIASES.keys(),
  "fdescribe",
  "fit",
  "before",
  "after",
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach",
  "expect",
  "bench",
]);

interface TestCallee {
  kind: TestKind;
  flags: ReadonlySet<Flag>;
  last: string | null;
}

function parseTestCallee(callee: Expression): TestCallee | null {
  if (callee.type === "Identifier") {
    const skipped = SKIPPING_ALIASES.get(callee.name);
    if (skipped) {
      return { kind: skipped, flags: new Set<Flag>(["skip"]), last: null };
    }
    return isTestKind(callee.name)
      ? { kind: callee.name, flags: new Set(), last: null }
      : null;
  }
  if (callee.type === "CallExpression") {
    const factory = parseTestCallee(callee.callee);
    return factory?.last && FACTORIES.has(factory.last)
      ? { ...factory, last: null }
      : null;
  }
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  if (callee.property.type !== "Identifier") return null;
  const base = parseTestCallee(callee.object);
  if (!base) return null;
  const name = callee.property.name;
  if (name === "describe") {
    return base.kind === "test" && base.last === null
      ? { ...base, kind: "describe", last: name }
      : null;
  }
  const flag = MODIFIERS.get(name);
  if (flag === undefined) return null;
  return {
    kind: base.kind,
    flags: flag ? new Set([...base.flags, flag]) : base.flags,
    last: name,
  };
}

const TEST_PATH =
  /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/|(?:^|[/._-])(?:test|spec|e2e|cy)\.[cm]?[jt]sx?$/;

/** A test by the file's name or folder, or by the framework it imports. */
function isTestFile(ctx: ExtractContext, framework: Framework): boolean {
  return (
    TEST_PATH.test(ctx.relPath) ||
    framework !== "unknown" ||
    ctx.imports.some((imp) => imp.source === "@playwright/test")
  );
}

function isFunction(arg: Argument): boolean {
  return (
    arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression"
  );
}

/**
 * A title that is not a string counts only in a test file, next to an inline
 * function or a modifier such as `.skip`. Playwright's
 * `test.skip(condition, reason)` inside a test body declares nothing.
 */
function extractName(
  node: CallNode,
  source: string,
  test: TestCallee,
  inTestFile: boolean,
): string | null {
  const [title, ...rest] = node.arguments;
  if (!title || title.type === "SpreadElement") return null;
  if (title.type === "Literal" && typeof title.value === "string") {
    return title.value;
  }
  if (title.type === "TemplateLiteral") {
    // Use the cooked text of all quasis joined; expressions become `${…}`
    // markers so the audit row is human-readable.
    const parts: string[] = [];
    const quasis = title.quasis ?? [];
    const exprs = title.expressions ?? [];
    for (let i = 0; i < quasis.length; i++) {
      parts.push(quasis[i].value?.cooked ?? "");
      if (i < exprs.length) parts.push("${…}");
    }
    return parts.join("");
  }
  if (!inTestFile) return null;
  if (!rest.some(isFunction)) {
    const [reason] = rest;
    const isAnnotation =
      test.kind === "test" &&
      test.flags.has("skip") &&
      (reason === undefined ||
        reason.type === "TemplateLiteral" ||
        (reason.type === "Literal" && typeof reason.value === "string"));
    if (test.flags.size === 0 || isFunction(title) || isAnnotation) return null;
  }
  return source.slice(title.start, title.end).replace(/\s+/g, " ");
}

export const testsExtractor: TierExtractor = {
  tierId: "tests",
  register(visitor, ctx) {
    const framework = detectFramework(ctx);
    const inTestFile = isTestFile(ctx, framework);
    const rows = ctx.testSuites;
    // The describe calls around the current node, outermost first.
    const open: { start: number; end: number; index: number }[] = [];

    Object.assign(visitor, {
      CallExpression(node: CallNode) {
        const test = parseTestCallee(node.callee);
        if (!test || (test.last && FACTORIES.has(test.last))) return;
        const name = extractName(node, ctx.source, test, inTestFile);
        if (name === null) return;
        const index = rows.length;
        rows.push({
          file_path: ctx.relPath,
          name,
          kind: test.kind,
          line_start: offsetToLine(ctx.lineMap, node.start),
          line_end: offsetToLine(ctx.lineMap, node.end),
          parent_index: open[open.length - 1]?.index ?? null,
          is_skipped: test.flags.has("skip") ? 1 : 0,
          is_only: test.flags.has("only") ? 1 : 0,
          is_todo: test.flags.has("todo") ? 1 : 0,
          is_conditional: test.flags.has("conditional") ? 1 : 0,
          framework,
        });
        // Only `describe` / `suite` / `context` can host children.
        if (
          test.kind === "describe" ||
          test.kind === "suite" ||
          test.kind === "context"
        ) {
          open.push({ start: node.start, end: node.end, index });
        }
      },
      "CallExpression:exit"(node: CallExitNode) {
        const top = open[open.length - 1];
        if (top?.start === node.start && top.end === node.end) open.pop();
      },
    });
  },
};
