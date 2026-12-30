import type { CssColor, SelectorList, TokenOrValue } from "lightningcss";

import { appendRows } from "./append-rows";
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

/** One `@import` of a stylesheet. */
export interface CssImportRow {
  source: string;
  /** 1-based, and never 0: SARIF, annotations and Code Climate need a line that exists. */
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
  const starts = lineStarts(source);
  const astImportOffsets = new Set<number>();
  const astImportLineSources = new Map<string, number>();
  const addImport = (source: string, lineNumber: number) => {
    const trimmed = source.trim();
    if (trimmed === "") return;
    importSources.push({ source: trimmed, line_number: lineNumber });
  };
  const isModule = relPath.endsWith(".module.css");
  const seenClasses = new Set<string>();

  // External: Lightning CSS gives a custom property no `loc`, and visits it after its rule.
  const varLines = customPropertyLines(source, starts);
  let ruleLine = 1;
  const nextVarLine = new Map<string, number>();
  // External: Lightning CSS reports a `@theme` declaration twice, in its rule and on its own.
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

  const { transform } = lightningcss();
  try {
    transform({
      filename: filePath,
      code: Buffer.from(source),
      errorRecovery: true,
      customAtRules: {
        theme: { body: "declaration-list" },
      },
      visitor: {
        Declaration: {
          custom(property) {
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
            const located = importStatementLocation(starts, rule.value);
            if (located !== undefined) {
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
    const lines = splitAtCssLineBreaks(source);
    extractCssVariablesRegex(lines, relPath, variables);
    extractCssClassesRegex(lines, relPath, isModule, classes, seenClasses);
    extractCssKeyframesRegex(lines, relPath, keyframes);
  }

  extractImportSources(source, starts, addImport, {
    offsets: astImportOffsets,
    lineSources: astImportLineSources,
  });

  appendRows(markers, extractMarkers(source, relPath));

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
  if (token.type === "var") return `var(${token.value.name.ident})`;
  if (token.type === "env") {
    const { name } = token.value;
    return `env(${name.type === "custom" ? name.ident : name.value})`;
  }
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

function locationLine(value: unknown): number {
  if (!hasLocation(value)) return 1;
  const { loc } = value as { loc: { line: number } };
  return loc.line + 1;
}

/** External: in Lightning CSS, `loc.line` is 0-based and `loc.column` is the 1-based character column. */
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

/** External: Lightning CSS gives the URL of an `@import` unescaped, the raw source does not. */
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
      return continuation !== undefined ? "" : (ch ?? "");
    },
  );
}

const UNQUOTED_URL_RE = /(?<![\w\\-])url\((?!\s*["'])/iy;

const ESCAPABLE_RE = /^[^\r\n\f]/;

function blankCommentsStringsAndUrls(source: string): string {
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
    if (ch === "\\") {
      chars[i] = " ";
      const next = chars[i + 1];
      if (next === undefined) continue;
      if (next === "\r" || next === "\n" || next === "\f") {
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

const IDENT_CHAR_RE = /[A-Za-z0-9_-]/;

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

function customPropertyLines(
  source: string,
  starts: readonly number[],
): Map<string, number[]> {
  const lines = new Map<string, number[]>();
  const clean = blankCommentsStringsAndUrls(source);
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

const IMPORT_RE = /@import\s*(url\()?/gi;
const SPACES_RE = /\s*/y;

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

function splitAtCssLineBreaks(source: string): string[] {
  return source.split(/\r\n|[\r\n\f]/);
}

interface AstImportIndex {
  offsets: Set<number>;
  lineSources: Map<string, number>;
}

interface CssImportName {
  statementStart: number;
  start: number;
  escapedName: string;
  isQuoted: boolean;
}

function findImportNames(source: string): CssImportName[] {
  const clean = blankCommentsStringsAndUrls(source);
  const names: CssImportName[] = [];
  for (const { 0: found, 1: url, index: statementStart } of clean.matchAll(
    IMPORT_RE,
  )) {
    SPACES_RE.lastIndex = statementStart + found.length;
    SPACES_RE.test(source);
    const open = SPACES_RE.lastIndex;
    const quote = /["']/.exec(source.charAt(open))?.[0];
    if (quote === undefined && url === undefined) continue;
    const start = quote === undefined ? open : open + 1;
    const end = clean.indexOf(quote ?? ")", start);
    if (end === -1 || clean.slice(start, end).trim() !== "") continue;
    const escapedName = source.slice(start, end).trimEnd();
    const isQuoted = quote !== undefined;
    names.push({ statementStart, start, escapedName, isQuoted });
  }
  return names;
}

const nameOf = ({ escapedName }: CssImportName): string =>
  unescapeCssUrl(escapedName).trim();

export const findStylesheetImports = (source: string): string[] =>
  findImportNames(source).map(nameOf);

export function findImportNamesByRow(
  source: string,
): Map<`${number}:${string}`, CssImportName[]> {
  const starts = lineStarts(source);
  return Map.groupBy(
    findImportNames(source),
    (name) =>
      `${lineAtOffset(starts, name.statementStart)}:${nameOf(name)}` as const,
  );
}

function extractImportSources(
  source: string,
  starts: readonly number[],
  addImport: (source: string, lineNumber: number) => void,
  ast: AstImportIndex,
) {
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
    addImport(unescaped, line);
  };
  for (const { escapedName, statementStart } of findImportNames(source)) {
    add(escapedName, statementStart);
  }
}
