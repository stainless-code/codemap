import type { CssColor, SelectorList, TokenOrValue } from "lightningcss";

import type {
  CssVariableRow,
  CssClassRow,
  CssKeyframeRow,
  MarkerRow,
} from "./db";
import { lightningcss } from "./lazy-packages";
import { extractMarkers } from "./markers";

interface CssExtractedData {
  variables: CssVariableRow[];
  classes: CssClassRow[];
  keyframes: CssKeyframeRow[];
  markers: MarkerRow[];
  importSources: CssImportRow[];
}

/**
 * One `@import` of a stylesheet. `line_number` is 1-based: Lightning CSS's rule
 * location when the rule reached the AST, else the position of the raw-source
 * match — never 0, because SARIF / annotations / codeclimate need placeable
 * locations.
 */
export interface CssImportRow {
  source: string;
  line_number: number;
}

export function extractCssData(
  filePath: string,
  source: string,
  relPath: string,
): CssExtractedData {
  const variables: CssVariableRow[] = [];
  const classes: CssClassRow[] = [];
  const keyframes: CssKeyframeRow[] = [];
  const markers: MarkerRow[] = [];
  const importSources: CssImportRow[] = [];
  // One offset table for the whole extraction: the raw-source scans below
  // place every fallback row on the line Lightning CSS would report for it,
  // and the `@import` visitor maps its (line, column) location to an offset.
  const starts = lineStarts(source);
  // Statements the AST already reported. The raw-source scan is a fallback for
  // rules Lightning CSS dropped, so it must not re-report a statement the AST
  // saw — even when the two disagree on the URL text, because the AST
  // unescapes it (`@import "./a\\.css"` arrives as `./a.css`).
  //
  // Identity is by statement, not by line: several `@import`s can share one
  // line (and a later one can be nested in a rule Lightning exposes as
  // unknown), so dedup keys on the statement offset first and on
  // (line, unescaped source) second. This also covers the AST's column
  // semantics if they ever diverge from this table.
  const astImportOffsets = new Set<number>();
  const astImportLineSources = new Map<string, number>();
  // AST imports with no usable location: deferred, not emitted at a
  // fabricated line — the raw-source scan emits each exactly once at its
  // real line (or they are dropped when it also cannot find them).
  const pendingImportSources: string[] = [];
  const addImport = (source: string, lineNumber: number) => {
    const trimmed = source.trim();
    if (trimmed === "") return;
    const line = lineNumber > 0 ? lineNumber : 1;
    importSources.push({ source: trimmed, line_number: line });
  };
  const isModule = relPath.endsWith(".module.css");
  const seenClasses = new Set<string>();

  // Custom-property declarations carry no `loc` in Lightning CSS, so their
  // line comes from the raw source: the declared `--name`s (comments and
  // strings blanked, so `--x: 1` inside either is not an occurrence). Each
  // visit claims the next occurrence at or after the rule it belongs to.
  // `ruleLine` is the 1-based line of the rule most recently visited —
  // Lightning fires a rule's declarations after the rule itself.
  const varLines = customPropertyLines(source, starts);
  let ruleLine = 1;
  const nextVarLine = new Map<string, number>();
  // A `@theme` declaration is reported twice: by the `theme` rule visitor
  // and again by the declaration visitor. The rule visitor queues the line
  // it claimed so the second row reuses the same declaration.
  const sharedThemeLines = new Map<string, number[]>();
  const lineForCustomProperty = (name: string): number => {
    const lines = varLines.get(name);
    if (lines === undefined || lines.length === 0) return ruleLine;
    let next = nextVarLine.get(name) ?? 0;
    while (next < lines.length && lines[next] < ruleLine) next++;
    if (next < lines.length) {
      nextVarLine.set(name, next + 1);
      return lines[next];
    }
    next = lines.findIndex((line) => line >= ruleLine);
    return next >= 0 ? lines[next] : ruleLine;
  };

  // Not in the `try`, which is for broken CSS.
  const { transform } = lightningcss();
  try {
    transform({
      filename: filePath,
      code: Buffer.from(source),
      errorRecovery: true,
      customAtRules: {
        // Tailwind v4 @theme blocks
        theme: { body: "declaration-list" },
      },
      visitor: {
        Declaration: {
          custom(property) {
            // A `@theme` row already claimed this same declaration's line —
            // reuse it instead of consuming the next occurrence.
            const shared = sharedThemeLines.get(property.name);
            const line =
              shared !== undefined && shared.length > 0 && shared[0] >= ruleLine
                ? shared.shift()!
                : lineForCustomProperty(property.name);
            variables.push({
              file_path: relPath,
              name: property.name,
              value: stringifyCssValue(property.value),
              scope: ":root",
              line_number: line,
            });
            return undefined;
          },
        },
        Rule: {
          import(rule) {
            // The AST carries the real `@import` line; the raw-source scan
            // below only fills in rules Lightning CSS dropped. Without a
            // usable location the statement is deferred to that scan — it
            // is never recorded at a fabricated line 1.
            const located = importStatementLocation(starts, rule.value);
            if (located === undefined) {
              if (rule.value.url.trim() !== "") {
                pendingImportSources.push(rule.value.url);
              }
            } else {
              if (located.offset !== undefined) {
                astImportOffsets.add(located.offset);
              }
              const key = `${located.line}:${rule.value.url.trim()}`;
              astImportLineSources.set(
                key,
                (astImportLineSources.get(key) ?? 0) + 1,
              );
              addImport(rule.value.url, located.line);
            }
            return undefined;
          },
          style(rule) {
            const line = locationLine(rule.value);
            ruleLine = line;
            extractClassNames(
              rule.value.selectors,
              relPath,
              isModule,
              line,
              classes,
              seenClasses,
            );
            return undefined;
          },
          keyframes(rule) {
            ruleLine = locationLine(rule.value);
            const name = rule.value.name;
            if (typeof name === "string") {
              keyframes.push({
                file_path: relPath,
                name,
                line_number: locationLine(rule.value),
              });
            } else if (name && typeof name === "object" && "value" in name) {
              keyframes.push({
                file_path: relPath,
                name: name.value,
                line_number: locationLine(rule.value),
              });
            }
            return undefined;
          },
          custom: {
            theme(rule) {
              ruleLine = locationLine(rule);
              const decls = rule.body?.value;
              if (decls && typeof decls === "object") {
                if (!("declarations" in decls)) return undefined;
                const declarations = decls.declarations;
                for (const decl of declarations) {
                  if (!isThemeDeclaration(decl)) continue;
                  const line = lineForCustomProperty(decl.value.name);
                  // The declaration visitor will report this same
                  // declaration again — hand it the line just claimed.
                  const queued = sharedThemeLines.get(decl.value.name);
                  if (queued === undefined) {
                    sharedThemeLines.set(decl.value.name, [line]);
                  } else {
                    queued.push(line);
                  }
                  variables.push({
                    file_path: relPath,
                    name: decl.value.name,
                    value: stringifyCssValue(decl.value.value),
                    scope: "@theme",
                    line_number: line,
                  });
                }
              }
              return undefined;
            },
          },
        },
      },
    });
  } catch {
    // If Lightning CSS can't parse the file at all, fall back to regex
    const lines = splitLines(source);
    extractCssVariablesRegex(lines, relPath, variables);
    extractCssClassesRegex(lines, relPath, isModule, classes, seenClasses);
    extractCssKeyframesRegex(lines, relPath, keyframes);
  }

  // Extract @import sources from raw source (more reliable with Tailwind syntax)
  extractImportSources(source, starts, addImport, {
    offsets: astImportOffsets,
    lineSources: astImportLineSources,
    pending: pendingImportSources,
  });

  markers.push(...extractMarkers(source, relPath));

  return { variables, classes, keyframes, markers, importSources };
}

interface ThemeDeclaration {
  property: "custom";
  value: { name: string };
}

export function isThemeDeclaration(value: unknown): value is ThemeDeclaration {
  if (!value || typeof value !== "object" || !("property" in value)) {
    return false;
  }
  if (value.property !== "custom" || !("value" in value)) return false;
  const customValue = value.value;
  return (
    !!customValue &&
    typeof customValue === "object" &&
    "name" in customValue &&
    typeof customValue.name === "string" &&
    customValue.name.length > 0
  );
}

function stringifyCssValue(value: TokenOrValue[] | string): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((v) => stringifyToken(v)).join(" ");
  }
  return JSON.stringify(value);
}

function stringifyToken(token: TokenOrValue): string {
  if (!token) return "";
  if (typeof token === "string") return token;
  if (token.type === "length") {
    return `${token.value.value}${token.value.unit}`;
  }
  if (token.type === "color") return stringifyColor(token.value);
  if (token.type === "token") {
    const t = token.value;
    if (t?.type === "ident") return t.value;
    if (t?.type === "number") return String(t.value);
    if (t?.type === "dimension") return `${t.value}${t.unit ?? ""}`;
    if (t?.type === "comma") return ",";
    if (t?.type === "string") return `"${t.value}"`;
    return "value" in t ? String(t.value) : "";
  }
  if (token.type === "var") return `var(${token.value.name})`;
  if (token.type === "env") return `env(${token.value.name})`;
  return "";
}

function stringifyColor(color: CssColor): string {
  if (typeof color !== "string" && color.type === "rgb") {
    return `rgb(${color.r}, ${color.g}, ${color.b})`;
  }
  if (isLegacyRgbaColor(color)) {
    return `rgba(${color.r}, ${color.g}, ${color.b}, ${color.alpha})`;
  }
  return JSON.stringify(color);
}

interface LegacyRgbaColor {
  type: "rgba";
  r: number;
  g: number;
  b: number;
  alpha: number;
}

function isLegacyRgbaColor(value: unknown): value is LegacyRgbaColor {
  return (
    !!value &&
    typeof value === "object" &&
    "type" in value &&
    value.type === "rgba" &&
    "r" in value &&
    typeof value.r === "number" &&
    "g" in value &&
    typeof value.g === "number" &&
    "b" in value &&
    typeof value.b === "number" &&
    "alpha" in value &&
    typeof value.alpha === "number"
  );
}

/** `true` when Lightning CSS attached a source location to `value`. */
function hasLocation(value: unknown): boolean {
  if (!value || typeof value !== "object" || !("loc" in value)) return false;
  const { loc } = value;
  return (
    !!loc &&
    typeof loc === "object" &&
    "line" in loc &&
    typeof loc.line === "number"
  );
}

/**
 * 1-based line of a Lightning CSS node, or `1` when it carries no location.
 *
 * @remarks
 * Every node's `loc.line` is 0-based, so this is the single place that shifts
 * it. Only rule nodes (style / keyframes / custom at-rules) come through here,
 * and the binding always locates them. Custom-property declarations
 * (`UnparsedProperty`) have no `loc` in the binding at all — they are placed
 * by `customPropertyLines` in `extractCssData`, never by this fallback.
 */
function locationLine(value: unknown): number {
  if (!hasLocation(value)) return 1;
  const { loc } = value as { loc: { line: number } };
  return loc.line + 1;
}

/**
 * Usable location of one `@import` rule value: its 1-based line and the
 * 0-based character offset of the statement, or `undefined` when the binding
 * supplied none.
 *
 * @remarks
 * `loc.line` is 0-based and `loc.column` is the 1-based character column, so
 * the offset is `starts[line] + column - 1` and matches the `index` the
 * raw-source scan reports for the same statement. When either is missing the
 * caller defers to that scan instead of recording a fabricated line.
 */
function importStatementLocation(
  starts: readonly number[],
  value: unknown,
): { line: number; offset?: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (!hasLocation(value)) return undefined;
  const { loc } = value as { loc: { line: number; column?: unknown } };
  const result: { line: number; offset?: number } = { line: loc.line + 1 };
  if (typeof loc.column === "number" && starts[loc.line] !== undefined) {
    result.offset = starts[loc.line] + (loc.column - 1);
  }
  return result;
}

/**
 * Unescape a CSS URL the way Lightning CSS's AST does: `\.` becomes `.`, and
 * a hex escape (`\61`, up to 6 hex digits plus an optional whitespace
 * terminator) becomes its code point, so `@import "./\61.css"` and
 * `@import "./a.css"` agree when the raw scan meets the AST.
 */
function unescapeCssUrl(value: string): string {
  return value.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
    (
      _matched,
      hex: string | undefined,
      continuation: string | undefined,
      ch: string | undefined,
    ) => {
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
          ? "\uFFFD"
          : String.fromCodePoint(cp);
      }
      // `\<newline>` is a line continuation, not a literal newline.
      return continuation !== undefined ? "" : (ch ?? "");
    },
  );
}

/** `url(` without a quoted argument: CSS reads it as one token, up to `)`. */
const UNQUOTED_URL_RE = /(?<![\w\\-])url\((?!\s*["'])/iy;

const ESCAPABLE_RE = /^[^\r\n\f]/;

/**
 * `source` with comments, string contents and unquoted `url()` contents
 * blanked to spaces, preserving every line break and the overall length. A
 * custom-property occurrence is only real outside all three
 * (`/* --x: 1 *\/` declares nothing). Outside them, an escaped character is
 * masked too: it is part of a name, never a quote, bracket or comment opener.
 */
function blankCssNoise(source: string): string {
  const chars = source.split("");
  let mode: "code" | "string" | "comment" | "url" = "code";
  let quote = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (mode === "code") {
      if (ch === "/" && chars[i + 1] === "*") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i++;
        mode = "comment";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        mode = "string";
      } else if (ch === "\\" && ESCAPABLE_RE.test(source.charAt(i + 1))) {
        chars[++i] = "\\";
      } else if (ch === "(") {
        UNQUOTED_URL_RE.lastIndex = i - 3;
        if (UNQUOTED_URL_RE.test(source)) mode = "url";
      }
      continue;
    }
    if (ch === "\r" || ch === "\n" || ch === "\f") {
      // An unescaped line break ends a string (CSS "bad string"); an
      // escaped one never reaches here — it is consumed in string mode.
      if (mode === "string") mode = "code";
      continue;
    }
    if (mode === "comment") {
      if (ch === "*" && chars[i + 1] === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i++;
        mode = "code";
      } else {
        chars[i] = " ";
      }
      continue;
    }
    if (mode === "url") {
      if (ch === ")") {
        mode = "code";
        continue;
      }
      chars[i] = " ";
      if (ch === "\\" && ESCAPABLE_RE.test(source.charAt(i + 1))) {
        chars[++i] = " ";
      }
      continue;
    }
    // string mode
    if (ch === "\\") {
      chars[i] = " ";
      const next = chars[i + 1];
      if (next === undefined) continue;
      if (next === "\r" || next === "\n" || next === "\f") {
        // Escaped line break: the string continues on the next line, so
        // stay in string mode and consume the break (and its CRLF pair)
        // without blanking the break itself, keeping offsets aligned.
        if (next === "\r" && chars[i + 2] === "\n") i++;
        i++;
        continue;
      }
      chars[i + 1] = " ";
      i++;
      continue;
    }
    if (ch === quote) {
      mode = "code";
      continue;
    }
    chars[i] = " ";
  }
  return chars.join("");
}

const CUSTOM_PROPERTY_RE = /(--[\w-]+)\s*:/g;

/** Identifier character that may not directly precede a `--name` occurrence. */
const IDENT_CHAR_RE = /[A-Za-z0-9_-]/;

/**
 * Brace and parenthesis depth before every offset of the noise-blanked
 * source. Braces and parens inside comments and strings are already blanked,
 * so the counts describe real code structure only.
 */
function enclosureDepths(source: string): {
  braces: number[];
  parens: number[];
} {
  // oxlint-disable-next-line no-new-array -- up to ten times faster on Node than `Array.from`
  const braces = new Array<number>(source.length + 1).fill(0);
  // oxlint-disable-next-line no-new-array -- up to ten times faster on Node than `Array.from`
  const parens = new Array<number>(source.length + 1).fill(0);
  let brace = 0;
  let paren = 0;
  for (let i = 0; i < source.length; i++) {
    braces[i] = brace;
    parens[i] = paren;
    const ch = source[i];
    if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
  }
  braces[source.length] = brace;
  parens[source.length] = paren;
  return { braces, parens };
}

/**
 * 1-based declaration lines of every custom property in `source`, by name, in
 * source order. Comments and strings are blanked first so a `--name:` inside
 * either is not mistaken for a declaration, and a match counts only at a
 * declaration position: inside a rule block (`{` … `}`), outside parentheses
 * (so an at-rule condition like `@media (--x: 1)` is not a declaration), and
 * not directly after an identifier character (so the pseudo-class colon in
 * `.btn--primary:hover` is not one either). There is no rule-span lookup to
 * consult: Lightning's `loc` pairs every rule with `source_index: 0`, so the
 * enclosing block's own braces are the proven window.
 */
function customPropertyLines(
  source: string,
  starts: readonly number[],
): Map<string, number[]> {
  const lines = new Map<string, number[]>();
  const clean = blankCssNoise(source);
  const depths = enclosureDepths(clean);
  CUSTOM_PROPERTY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CUSTOM_PROPERTY_RE.exec(clean)) !== null) {
    const index = match.index;
    if (depths.braces[index] < 1) continue;
    if (depths.parens[index] > 0) continue;
    if (index > 0 && IDENT_CHAR_RE.test(clean[index - 1])) continue;
    const occurrence = lines.get(match[1]);
    const value = lineAtOffset(starts, index);
    if (occurrence === undefined) lines.set(match[1], [value]);
    else occurrence.push(value);
    if (match[0] === "") CUSTOM_PROPERTY_RE.lastIndex++;
  }
  return lines;
}

function extractClassNames(
  selectors: SelectorList,
  filePath: string,
  isModule: boolean,
  line: number,
  classes: CssClassRow[],
  seen: Set<string>,
) {
  if (!selectors) return;
  for (const selector of selectors) {
    for (const component of selector) {
      if (component.type === "class" && !seen.has(component.name)) {
        seen.add(component.name);
        classes.push({
          file_path: filePath,
          name: component.name,
          is_module: isModule ? 1 : 0,
          line_number: line,
        });
      }
    }
  }
}

const CSS_VAR_RE = /^\s*(--[\w-]+)\s*:\s*(.+?)\s*;/gm;

function extractCssVariablesRegex(
  lines: string[],
  filePath: string,
  variables: CssVariableRow[],
) {
  for (let i = 0; i < lines.length; i++) {
    CSS_VAR_RE.lastIndex = 0;
    const match = CSS_VAR_RE.exec(lines[i]);
    if (match) {
      variables.push({
        file_path: filePath,
        name: match[1],
        value: match[2],
        scope: "unknown",
        line_number: i + 1,
      });
    }
  }
}

const CSS_CLASS_RE = /\.([a-zA-Z_][\w-]*)/g;

function extractCssClassesRegex(
  lines: string[],
  filePath: string,
  isModule: boolean,
  classes: CssClassRow[],
  seen: Set<string>,
) {
  for (let i = 0; i < lines.length; i++) {
    CSS_CLASS_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CSS_CLASS_RE.exec(lines[i])) !== null) {
      if (!seen.has(match[1])) {
        seen.add(match[1]);
        classes.push({
          file_path: filePath,
          name: match[1],
          is_module: isModule ? 1 : 0,
          line_number: i + 1,
        });
      }
    }
  }
}

const KEYFRAMES_RE = /@keyframes\s+([\w-]+)/g;

function extractCssKeyframesRegex(
  lines: string[],
  filePath: string,
  keyframes: CssKeyframeRow[],
) {
  for (let i = 0; i < lines.length; i++) {
    KEYFRAMES_RE.lastIndex = 0;
    const match = KEYFRAMES_RE.exec(lines[i]);
    if (match) {
      keyframes.push({
        file_path: filePath,
        name: match[1],
        line_number: i + 1,
      });
    }
  }
}

const IMPORT_QUOTED_RE = /@import\s+(?:url\()?['"]([^'"]+)['"]\)?/g;
const IMPORT_URL_UNQUOTED_START_RE = /@import\s+url\(\s*(?=[^\s'")])/g;
const UNQUOTED_URL_BODY_RE = /[^)\\]*(?:\\.[^)\\]*)*/y;

/**
 * Offsets at which each 1-based line starts, counted once per line break.
 *
 * @remarks
 * CR, LF, CRLF and form feed all end a line — the same set the CSS tokenizer
 * behind Lightning CSS uses — so a raw-scan row lands on the line the AST
 * reports for the same statement.
 */
function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code === 13) {
      if (source.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    } else if (code === 10 || code === 12) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** 1-based line of an offset in `source`, from the table `lineStarts` built. */
function lineAtOffset(starts: readonly number[], index: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** `source` split on every line break the CSS tokenizer counts. */
function splitLines(source: string): string[] {
  return source.split(/\r\n|[\r\n\f]/);
}

interface AstImportIndex {
  /** Exact statement offsets the AST reported. */
  offsets: Set<number>;
  /** AST-reported statements by `line:source`, counted per statement. */
  lineSources: Map<string, number>;
  /** AST-reported statements without a usable location, to resolve here. */
  pending: string[];
}

function extractImportSources(
  source: string,
  starts: readonly number[],
  addImport: (source: string, lineNumber: number) => void,
  ast: AstImportIndex,
) {
  // Noise-blanked twin of the source: a raw match whose `@import` no longer
  // reads as text there sits inside a comment or a string, which declares
  // nothing. String contents and comments are blanked, so a commented-out
  // import can never surface as a phantom import row.
  const clean = blankCssNoise(source);
  // One consumption per AST statement: matching a raw statement against an
  // already-reported one removes it from the set/count, so a second,
  // genuinely distinct import that happens to share a line or a source is
  // still emitted.
  const consumeLineSource = (key: string) => {
    const count = ast.lineSources.get(key);
    if (count === undefined || count <= 0) return false;
    if (count === 1) ast.lineSources.delete(key);
    else ast.lineSources.set(key, count - 1);
    return true;
  };
  const add = (rawSource: string, index: number) => {
    const line = lineAtOffset(starts, index);
    const unescaped = unescapeCssUrl(rawSource);
    const key = `${line}:${unescaped}`;
    if (ast.offsets.has(index)) {
      ast.offsets.delete(index);
      consumeLineSource(key);
      return;
    }
    if (consumeLineSource(key)) return;
    // A location-less AST statement the raw scan just found: emit it once at
    // its real line, in the AST's unescaped spelling.
    const pendingIndex = ast.pending.indexOf(unescaped);
    if (pendingIndex >= 0) {
      ast.pending.splice(pendingIndex, 1);
      addImport(unescaped, line);
      return;
    }
    // Not reported by the AST at all (nested in an unknown rule, after
    // another statement, or otherwise dropped): emit at its real line, in
    // the same unescaped spelling the AST would have used.
    addImport(unescaped, line);
  };
  let match: RegExpExecArray | null;
  IMPORT_QUOTED_RE.lastIndex = 0;
  while ((match = IMPORT_QUOTED_RE.exec(source)) !== null) {
    if (!clean.startsWith("@import", match.index)) continue;
    add(match[1], match.index);
  }
  IMPORT_URL_UNQUOTED_START_RE.lastIndex = 0;
  while ((match = IMPORT_URL_UNQUOTED_START_RE.exec(source)) !== null) {
    UNQUOTED_URL_BODY_RE.lastIndex = IMPORT_URL_UNQUOTED_START_RE.lastIndex;
    const body = UNQUOTED_URL_BODY_RE.exec(source)![0];
    // Go on after this URL, closed or not, so that no text is read twice.
    IMPORT_URL_UNQUOTED_START_RE.lastIndex += body.length;
    if (source[IMPORT_URL_UNQUOTED_START_RE.lastIndex] !== ")") continue;
    if (!clean.startsWith("@import", match.index)) continue;
    add(body.trim(), match.index);
  }
  // Any deferred statement this scan did not find is dropped: searching the
  // raw text for its URL could land on a comment, an unrelated declaration,
  // or a statement already emitted — a wrong fact is worse than a missing
  // one.
  ast.pending.splice(0);
}
