import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { readUtf8WithinProjectRoot } from "../path-containment";
import { getProjectRoot } from "../runtime";
import { getQueryRecipeCatalogEntry } from "./query-recipes";
import { childNodes, isAstNode, parseSource } from "./rename-source";
import type { AstNode } from "./rename-source";
import { createImportUses, removeFromStatement } from "./stale-import-rows";

export interface HydrateEditRowsOpts {
  recipeId?: string | null | undefined;
  mode?: "output" | "apply";
  root?: string;
}

type EditRecipe =
  | "stale-imports"
  | "add-jsdoc-deprecated"
  | "migrate-import-source"
  | "replace-marker-kind";

interface ImportSpecifier {
  name: string;
  kind: "named" | "default";
  start: number;
  end: number;
  unused: boolean;
}

interface LineInfo {
  text: string;
  eol: "\n" | "\r\n";
}

const EDIT_RECIPES: ReadonlySet<string> = new Set([
  "stale-imports",
  "add-jsdoc-deprecated",
  "migrate-import-source",
  "replace-marker-kind",
]);

const REQUIRED_COLUMNS: Record<EditRecipe, readonly string[]> = {
  "stale-imports": ["edit_kind", "edit_payload"],
  "add-jsdoc-deprecated": ["edit_kind", "edit_column_start", "edit_prefix"],
  "migrate-import-source": ["before_pattern"],
  "replace-marker-kind": ["column_start"],
};

const STALE_BEFORE = "\u0000codemap-stale-row";

/** Whether the rows of this recipe are filled from the files on disk. */
export function isEditRecipe(recipeId: string | null | undefined): boolean {
  return editRecipe(recipeId) !== undefined;
}

function editRecipe(
  recipeId: string | null | undefined,
): EditRecipe | undefined {
  if (
    recipeId === null ||
    recipeId === undefined ||
    !EDIT_RECIPES.has(recipeId) ||
    getQueryRecipeCatalogEntry(recipeId)?.source !== "bundled"
  ) {
    return undefined;
  }
  return recipeId as EditRecipe;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasInternalColumns(
  rows: readonly unknown[],
  recipe: EditRecipe,
): boolean {
  if (rows.length === 0) return false;
  const required = REQUIRED_COLUMNS[recipe];
  return rows.every(
    (row) => isRecord(row) && required.every((column) => column in row),
  );
}

function nonEditColumns(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (!key.startsWith("edit_")) out[key] = value;
  }
  return out;
}

function hydratedRow(
  row: Record<string, unknown>,
  before: string,
  after: string,
): Record<string, unknown> {
  return {
    ...nonEditColumns(row),
    before_pattern: before,
    after_pattern: after,
  };
}

function conflictRow(
  row: Record<string, unknown>,
  lineStart: number,
  line: string | undefined,
): Record<string, unknown> {
  return {
    ...nonEditColumns(row),
    line_start: lineStart,
    before_pattern: line !== undefined && line.length > 0 ? line : STALE_BEFORE,
    after_pattern: "",
  };
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function fileEol(source: string): LineInfo["eol"] {
  const newline = source.indexOf("\n");
  return newline > 0 && source[newline - 1] === "\r" ? "\r\n" : "\n";
}

function lineAt(source: string, lineNumber: number): LineInfo | undefined {
  const raw = source.split("\n")[lineNumber - 1];
  if (raw === undefined) return undefined;
  if (raw.endsWith("\r")) {
    return { text: raw.slice(0, -1), eol: "\r\n" };
  }
  return { text: raw, eol: fileEol(source) };
}

function jsdocAfter(
  lineInfo: LineInfo,
  row: Record<string, unknown>,
): string | null {
  if (row.edit_kind !== "jsdoc") return null;
  const prefix = row.edit_prefix;
  const column = row.edit_column_start;
  if (
    typeof prefix !== "string" ||
    prefix.length === 0 ||
    /[\r\n]/.test(prefix) ||
    (prefix.endsWith(" */") ? prefix.slice(0, -3) : prefix).includes("*/") ||
    typeof column !== "number" ||
    !Number.isInteger(column) ||
    column < 0 ||
    column > lineInfo.text.length
  ) {
    return null;
  }
  const bom = lineInfo.text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const content = bom === "" ? lineInfo.text : lineInfo.text.slice(1);
  const contentColumn = column - bom.length;
  if (contentColumn < 0 || contentColumn > content.length) return null;
  const beforeName = content
    .slice(0, contentColumn)
    .replace(/^[ \t]*/, "")
    .trimEnd();
  if (
    !/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*$/.test(
      beforeName,
    )
  ) {
    return null;
  }
  const indent = /^[ \t]*/.exec(content)?.[0] ?? "";
  return `${bom}${indent}${prefix}${lineInfo.eol}${content}`;
}

function parseSpecifiers(
  value: unknown,
  lineLength: number,
  spansLines: boolean,
): ImportSpecifier[] | null {
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const specs: ImportSpecifier[] = [];
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.name !== "string") return null;
    const name = item.name;
    const kind = item.kind;
    const start = item.start;
    const end = item.end;
    const unused = item.unused;
    if (kind !== "named" && kind !== "default") return null;
    if (
      typeof start !== "number" ||
      !Number.isInteger(start) ||
      typeof end !== "number" ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > lineLength
    ) {
      return null;
    }
    if (unused !== 0 && unused !== 1 && unused !== true && unused !== false) {
      return null;
    }
    specs.push({
      name,
      kind,
      start,
      end,
      unused: unused === 1 || unused === true,
    });
  }
  if (spansLines) return specs;
  specs.sort((a, b) => a.start - b.start);
  for (let i = 1; i < specs.length; i++) {
    if (specs[i]!.start < specs[i - 1]!.end) return null;
  }
  return specs;
}

function importStatementAloneOnLine(line: string): boolean {
  let i = line.startsWith("\uFEFF") ? 1 : 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (!line.startsWith("import", i)) return false;
  const afterKeyword = line[i + 6];
  if (afterKeyword !== undefined && /[A-Za-z0-9_$]/.test(afterKeyword)) {
    return false;
  }
  i += 6;
  let depth = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "/" && (line[i + 1] === "/" || line[i + 1] === "*")) {
      return false;
    }
    if (ch === "'" || ch === '"') return false;
    if (ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      if (depth < 0) return false;
      i++;
      continue;
    }
    if (
      depth === 0 &&
      line.startsWith("from", i) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!)) &&
      (line[i + 4] === undefined || !/[A-Za-z0-9_$]/.test(line[i + 4]!))
    ) {
      i += 4;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
      const quote = line[i];
      if (quote !== '"' && quote !== "'") return false;
      i++;
      let closed = false;
      while (i < line.length) {
        const current = line[i]!;
        if (current === "\\") {
          i += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return false;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
      const attributeKeyword = ["with", "assert"].find((keyword) => {
        if (!line.startsWith(keyword, i)) return false;
        const after = line[i + keyword.length];
        return after === undefined || !/[A-Za-z0-9_$]/.test(after);
      });
      if (attributeKeyword !== undefined) {
        i += attributeKeyword.length;
        while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
        if (line[i] !== "{") return false;
        i++;
        let attributeDepth = 1;
        while (i < line.length && attributeDepth > 0) {
          const chInAttributes = line[i]!;
          if (chInAttributes === '"' || chInAttributes === "'") {
            i++;
            let attributeClosed = false;
            while (i < line.length) {
              if (line[i] === "\\") {
                i += 2;
                continue;
              }
              if (line[i] === chInAttributes) {
                attributeClosed = true;
                i++;
                break;
              }
              i++;
            }
            if (!attributeClosed) return false;
            continue;
          }
          if (/^\/[/*]/.test(line.slice(i, i + 2))) return false;
          if (chInAttributes === "{") attributeDepth++;
          if (chInAttributes === "}") attributeDepth--;
          i++;
        }
        if (attributeDepth !== 0) return false;
        while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
      }
      if (line[i] === ";") i++;
      while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
      return i === line.length;
    }
    i++;
  }
  return false;
}

function removeImportSpecifiers(
  line: string,
  specs: readonly ImportSpecifier[],
): string | null {
  const defaults = specs.filter((spec) => spec.kind === "default");
  const named = specs.filter((spec) => spec.kind === "named");
  if (defaults.length > 1) return null;
  const unusedDefault = defaults.find((spec) => spec.unused);
  const keptDefault = defaults.find((spec) => !spec.unused);
  const keptNamed = named.filter((spec) => !spec.unused);
  const unusedNamed = named.filter((spec) => spec.unused);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  if (unusedDefault !== undefined) {
    if (keptNamed.length === 0) return null;
    let comma = unusedDefault.end;
    while (
      comma < line.length &&
      (line[comma] === " " || line[comma] === "\t")
    ) {
      comma++;
    }
    if (line[comma] !== ",") return null;
    let end = comma + 1;
    while (end < line.length && (line[end] === " " || line[end] === "\t")) {
      end++;
    }
    edits.push({ start: unusedDefault.start, end, text: "" });
  }

  if (unusedNamed.length > 0) {
    if (named.length === 0) return null;
    const firstNamed = named[0]!;
    const lastNamed = named[named.length - 1]!;
    if (keptNamed.length === 0) {
      if (keptDefault === undefined) return null;
      const open = line.lastIndexOf("{", firstNamed.start);
      const close = line.indexOf("}", lastNamed.end);
      if (open === -1 || close === -1) return null;
      const comma = line.lastIndexOf(",", open);
      if (comma === -1 || comma < keptDefault.end) return null;
      if (!/^[ \t]*$/.test(line.slice(keptDefault.end, comma))) return null;
      if (!/^[ \t]*$/.test(line.slice(comma + 1, open))) return null;
      const replacement =
        close + 1 < line.length && !/[ \t]/.test(line[close + 1]!) ? " " : "";
      edits.push({ start: comma, end: close + 1, text: replacement });
    } else {
      const open = line.lastIndexOf("{", firstNamed.start);
      const close = line.indexOf("}", lastNamed.end);
      if (open === -1 || close === -1) return null;
      const innerStart = open + 1;
      const inner = line.slice(innerStart, close);
      const leading = inner.slice(0, firstNamed.start - innerStart);
      const trailing = inner.slice(lastNamed.end - innerStart);
      let separator = ", ";
      if (named.length > 1) {
        const gap = line.slice(named[0]!.end, named[1]!.start);
        const match = /^[ \t]*,[ \t]*/.exec(gap);
        if (match !== null) separator = match[0];
        else if (gap.includes(",")) separator = ",";
      }
      const keptText = keptNamed
        .map((spec) => line.slice(spec.start, spec.end))
        .join(separator);
      edits.push({
        start: innerStart,
        end: close,
        text: `${leading}${keptText}${trailing}`,
      });
    }
  }

  let out = line;
  edits.sort((a, b) => b.start - a.start);
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function staleImportsAfter(
  line: string,
  specs: readonly ImportSpecifier[],
): string | null {
  if (!importStatementAloneOnLine(line)) return null;
  if (specs.every((spec) => spec.unused)) {
    return line.startsWith("\uFEFF") ? "\uFEFF" : "";
  }
  const after = removeImportSpecifiers(line, specs);
  return after === line ? null : after;
}

/**
 * The rows of one import statement. A name that only a `{@link}` uses stays in
 * the statement; with nothing else to remove, the row reports it and has no
 * edit, so apply passes it by.
 */
function staleImportRows(
  row: Record<string, unknown>,
  lineStart: number,
  text: string,
  filePath: string,
  uses: ReturnType<typeof createImportUses>,
): Record<string, unknown>[] {
  const lineEnd = positiveInteger(row.line_end);
  const lineInfo = lineAt(text, lineStart);
  if (lineEnd === undefined || lineInfo === undefined) return [];
  const isStatement = row.edit_kind === "statement";
  const specs = parseSpecifiers(
    row.edit_payload,
    isStatement ? Number.MAX_SAFE_INTEGER : lineInfo.text.length,
    isStatement,
  );
  if (specs === null) return [];

  const forJsx = uses.jsxNames(filePath, text);
  const linked = uses.linkedNames(filePath, text);
  const unused = specs.filter((spec) => spec.unused && !forJsx.has(spec.name));
  if (unused.length === 0) return [];
  const names = (list: readonly ImportSpecifier[]) =>
    JSON.stringify(list.map((spec) => spec.name).sort());
  const base = {
    ...nonEditColumns(row),
    unused_names: names(unused),
    link_only_names: names(unused.filter((spec) => linked.has(spec.name))),
  };
  const removed = new Set(
    unused.filter((spec) => !linked.has(spec.name)).map((spec) => spec.name),
  );
  if (removed.size === 0) return [base];
  const location = (isWholeLine: boolean) =>
    isWholeLine ? "import_line" : "import_specifier";

  if (!isStatement) {
    const marked = specs.map((spec) => ({
      ...spec,
      unused: removed.has(spec.name),
    }));
    const after = staleImportsAfter(lineInfo.text, marked);
    if (after === null) return [];
    return [
      {
        ...base,
        location_kind: location(removed.size === specs.length),
        before_pattern: lineInfo.text,
        after_pattern: after,
      },
    ];
  }
  const parsed = uses.parsedOf(filePath, text);
  const edits =
    parsed &&
    removeFromStatement(filePath, parsed, [lineStart, lineEnd], removed);
  return (edits ?? []).map((edit) => ({
    ...base,
    line_start: edit.line,
    line_end: edit.line,
    location_kind: location(edit.after.trim() === ""),
    before_pattern: edit.before,
    after_pattern: edit.after,
  }));
}

interface SourcePlace {
  line: number;
  column: number;
}

/** Module names of `import`, `export … from` and `require`, by statement line. */
function findImportSources(
  filePath: string,
  text: string,
): Map<string, SourcePlace[]> {
  const places = new Map<string, SourcePlace[]>();
  const source = parseSource(filePath, text);
  if (!source || !isAstNode(source.program)) return places;
  const add = (statement: AstNode, name: unknown) => {
    if (!isAstNode(name) || typeof name.value !== "string") return;
    const key = `${source.lineOf(statement.start)}:${name.value}`;
    const line = source.lineOf(name.start);
    const place = { line, column: name.start + 1 - source.offsetOf(line, 0) };
    places.set(key, [...(places.get(key) ?? []), place]);
  };
  const visit = (node: AstNode) => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration"
    ) {
      add(node, node.source);
    }
    if (
      node.type === "CallExpression" &&
      isAstNode(node.callee) &&
      node.callee.name === "require" &&
      Array.isArray(node.arguments) &&
      node.arguments.length === 1
    ) {
      add(node, node.arguments[0]);
    }
    childNodes(node).forEach(visit);
  };
  visit(source.program);
  return places;
}

/** Where a stylesheet's `@import` on this line names the file, when it is clear. */
function findStylesheetSource(
  text: string,
  line: number,
  name: string,
): SourcePlace | undefined {
  const content = lineAt(text, line)?.text ?? "";
  const quoted = ['"', "'"].flatMap((quote) =>
    content.split(`${quote}${name}${quote}`).length === 2
      ? [content.indexOf(`${quote}${name}${quote}`) + 1]
      : [],
  );
  const [column] = quoted;
  return quoted.length === 1 && column !== undefined
    ? { line, column }
    : undefined;
}

/** In code only a comment holds a marker: `const TODO = 1` is a name. */
function createMarkerFilter(filePath: string, text: string) {
  const source = parseSource(filePath, text);
  return (line: number, column: number): boolean => {
    if (!source) return true;
    const offset = source.offsetOf(line, column);
    return source.comments.some(
      (comment) => comment.start <= offset && offset < comment.end,
    );
  };
}

/** Fill hydrated edit rows from indexed files and current disk source, keyed by recipe. */
export function hydrateEditRows<T>(
  rows: T[],
  db: CodemapDatabase,
  opts: HydrateEditRowsOpts = {},
): T[] {
  const recipe = editRecipe(opts.recipeId);
  if (recipe === undefined || !hasInternalColumns(rows, recipe)) return rows;
  const mode = opts.mode ?? "output";
  const root = opts.root ?? getProjectRoot();
  const indexedHashes = new Map<string, string | null>();
  const files = new Map<
    string,
    { kind: "source"; source: string; hash: string } | { kind: "other" }
  >();
  const importSources = new Map<string, Map<string, SourcePlace[]>>();
  const markerFilters = new Map<
    string,
    ReturnType<typeof createMarkerFilter>
  >();
  const importUses =
    recipe === "stale-imports" ? createImportUses(db, root) : undefined;
  const out: T[] = [];

  for (const entry of rows) {
    if (!isRecord(entry)) continue;
    const row = entry as Record<string, unknown>;
    const filePath = typeof row.file_path === "string" ? row.file_path : "";
    const lineStart = positiveInteger(row.line_start);
    if (filePath.length === 0 || lineStart === undefined) continue;

    let indexedHash = indexedHashes.get(filePath);
    if (indexedHash === undefined) {
      try {
        const found = db
          .query<{ content_hash: string }>(
            "SELECT content_hash FROM files WHERE path = ?",
          )
          .get(filePath);
        indexedHash = found?.content_hash ?? null;
      } catch {
        indexedHash = null;
      }
      indexedHashes.set(filePath, indexedHash);
    }
    if (indexedHash === null) continue;

    let file = files.get(filePath);
    if (file === undefined) {
      const read = readUtf8WithinProjectRoot(root, filePath);
      file = read.ok
        ? {
            kind: "source",
            source: read.content,
            hash: hashContent(read.content),
          }
        : { kind: "other" };
      files.set(filePath, file);
    }
    if (file.kind !== "source") {
      if (mode === "apply")
        out.push(conflictRow(row, lineStart, undefined) as T);
      continue;
    }
    if (file.hash !== indexedHash) {
      if (mode === "apply") {
        const line = lineAt(file.source, lineStart)?.text;
        out.push(conflictRow(row, lineStart, line) as T);
      }
      continue;
    }
    if (recipe === "replace-marker-kind") {
      let isMarker = markerFilters.get(filePath);
      if (!isMarker) {
        isMarker = createMarkerFilter(filePath, file.source);
        markerFilters.set(filePath, isMarker);
      }
      if (isMarker(lineStart, Number(row.column_start))) out.push(entry);
      continue;
    }
    if (importUses) {
      out.push(
        ...(staleImportRows(
          row,
          lineStart,
          file.source,
          filePath,
          importUses,
        ) as T[]),
      );
      continue;
    }
    if (recipe === "migrate-import-source") {
      let sources = importSources.get(filePath);
      if (!sources) {
        sources = findImportSources(filePath, file.source);
        importSources.set(filePath, sources);
      }
      const name = String(row.before_pattern);
      const found = sources.get(`${lineStart}:${name}`);
      // Statements on one line share their `export … from` row.
      const places =
        row.location_kind === "export_source"
          ? (found?.splice(0) ?? [])
          : [found?.shift()];
      for (const place of places.length > 0 ? places : [undefined]) {
        const at = place ?? findStylesheetSource(file.source, lineStart, name);
        out.push({
          ...row,
          line_start: at?.line ?? lineStart,
          line_end: at?.line ?? lineStart,
          // Column 0 never holds a module name, so apply refuses the row.
          column_start: at?.column ?? 0,
        } as T);
      }
      continue;
    }
    const lineInfo = lineAt(file.source, lineStart);
    if (lineInfo === undefined || lineInfo.text.length === 0) {
      if (mode === "apply")
        out.push(conflictRow(row, lineStart, undefined) as T);
      continue;
    }
    const after = jsdocAfter(lineInfo, row);
    if (after === null) continue;
    out.push(hydratedRow(row, lineInfo.text, after) as T);
  }
  return out;
}
