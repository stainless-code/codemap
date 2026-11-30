import { transform } from "lightningcss";
import type { CssColor, SelectorList, TokenOrValue } from "lightningcss";

import type {
  CssVariableRow,
  CssClassRow,
  CssKeyframeRow,
  MarkerRow,
} from "./db";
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
  // One row per `(line, source)` — Lightning CSS and the raw-source scan must
  // not double-report the same `@import`.
  const seenImports = new Set<string>();
  const addImport = (source: string, lineNumber: number) => {
    const trimmed = source.trim();
    if (trimmed === "") return;
    const line = lineNumber > 0 ? lineNumber : 1;
    const key = `${line}\u0000${trimmed}`;
    if (seenImports.has(key)) return;
    seenImports.add(key);
    importSources.push({ source: trimmed, line_number: line });
  };
  const isModule = relPath.endsWith(".module.css");
  const seenClasses = new Set<string>();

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
            variables.push({
              file_path: relPath,
              name: property.name,
              value: stringifyCssValue(property.value),
              scope: ":root",
              line_number: locationLine(property),
            });
            return undefined;
          },
        },
        Rule: {
          import(rule) {
            // The AST carries the real `@import` line; the raw-source scan
            // below only fills in rules Lightning CSS dropped. Its `loc.line`
            // is 0-based, so +1 makes the row 1-based.
            const locLine = rule.value.loc?.line;
            addImport(rule.value.url, locLine === undefined ? 0 : locLine + 1);
            return undefined;
          },
          style(rule) {
            const line = rule.value.loc?.line ?? 0;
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
            const name = rule.value.name;
            if (typeof name === "string") {
              keyframes.push({
                file_path: relPath,
                name,
                line_number: rule.value.loc?.line ?? 0,
              });
            } else if (name && typeof name === "object" && "value" in name) {
              keyframes.push({
                file_path: relPath,
                name: name.value,
                line_number: rule.value.loc?.line ?? 0,
              });
            }
            return undefined;
          },
          custom: {
            theme(rule) {
              const decls = rule.body?.value;
              if (decls && typeof decls === "object") {
                if (!("declarations" in decls)) return undefined;
                const declarations = decls.declarations;
                for (const decl of declarations) {
                  if (!isThemeDeclaration(decl)) continue;
                  variables.push({
                    file_path: relPath,
                    name: decl.value.name,
                    value: stringifyCssValue(decl.value.value),
                    scope: "@theme",
                    line_number: locationLine(decl.value),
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
    const lines = source.split("\n");
    extractCssVariablesRegex(lines, relPath, variables);
    extractCssClassesRegex(lines, relPath, isModule, classes, seenClasses);
    extractCssKeyframesRegex(lines, relPath, keyframes);
  }

  // Extract @import sources from raw source (more reliable with Tailwind syntax)
  extractImportSources(source, addImport);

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

function locationLine(value: unknown): number {
  if (!value || typeof value !== "object" || !("loc" in value)) return 0;
  const { loc } = value;
  return loc &&
    typeof loc === "object" &&
    "line" in loc &&
    typeof loc.line === "number"
    ? loc.line
    : 0;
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
const IMPORT_URL_UNQUOTED_RE = /@import\s+url\(\s*([^'")][^)]*)\s*\)/g;

/** 1-based line of a byte offset in `source`. */
function lineAtOffset(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function extractImportSources(
  source: string,
  addImport: (source: string, lineNumber: number) => void,
) {
  let match: RegExpExecArray | null;
  IMPORT_QUOTED_RE.lastIndex = 0;
  while ((match = IMPORT_QUOTED_RE.exec(source)) !== null) {
    addImport(match[1], lineAtOffset(source, match.index));
  }
  IMPORT_URL_UNQUOTED_RE.lastIndex = 0;
  while ((match = IMPORT_URL_UNQUOTED_RE.exec(source)) !== null) {
    addImport(match[1].trim(), lineAtOffset(source, match.index));
  }
}
