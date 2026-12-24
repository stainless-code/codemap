import { extname } from "node:path";

import type {
  Node,
  StaticImport,
  StaticExportEntry,
  ExportExportNameKind,
  ImportNameKind,
  VisitorObject,
} from "oxc-parser";

import type {
  SymbolRow,
  ImportRow,
  ImportSpecifierRow,
  ExportRow,
  ComponentRow,
  MarkerRow,
  TypeMemberRow,
  TypeHeritageRow,
  CallRow,
  ScopeRow,
  ReferenceRow,
  FileMetricsRow,
  FunctionParamRow,
  RuntimeMarkerRow,
  TestSuiteRow,
  DynamicImportRow,
} from "./db";
import { behavioralExtractor } from "./extractors/behavioral";
import { bodyHashExtractor } from "./extractors/body-hash";
import { callsExtractor } from "./extractors/calls";
import { cloneTokenVisitor } from "./extractors/clone-tokens";
import type { CloneTokenStream } from "./extractors/clone-tokens";
import { commonjsRequireExtractor } from "./extractors/commonjs-require";
import {
  complexityExtractor,
  createComplexityTracker,
} from "./extractors/complexity";
import {
  componentsExtractor,
  createComponentDetector,
} from "./extractors/components";
import { dynamicImportsExtractor } from "./extractors/dynamic-imports";
import { eventedCallsExtractor } from "./extractors/evented-calls";
import { extractVisibility } from "./extractors/jsdoc";
import { jsxExtractor } from "./extractors/jsx";
import { markersExtractor } from "./extractors/markers";
import { moduleSideEffectsExtractor } from "./extractors/module-side-effects";
import { buildLineMap, offsetToLine } from "./extractors/offsets";
import { referencesExtractor } from "./extractors/references";
import { runtimeMarkersExtractor } from "./extractors/runtime-markers";
import { createScopeTracker, scopesExtractor } from "./extractors/scopes";
import { symbolsExtractor } from "./extractors/symbols";
import { testsExtractor } from "./extractors/tests";
import {
  createThisClassTracker,
  thisClassExtractor,
} from "./extractors/this-class";
import type { ExtractContext, TierExtractor } from "./extractors/types";
import { oxcParser } from "./lazy-packages";

// Re-export for parser.test.ts compatibility — implementation in extractors/jsdoc.ts.
export { extractVisibility };

interface ExtractedData {
  parseErrors: import("./db").ParseErrorRow[];
  symbols: SymbolRow[];
  imports: ImportRow[];
  importSpecifiers: ImportSpecifierRow[];
  exports: ExportRow[];
  components: ComponentRow[];
  markers: MarkerRow[];
  typeMembers: TypeMemberRow[];
  typeHeritage: TypeHeritageRow[];
  calls: CallRow[];
  scopes: ScopeRow[];
  references: ReferenceRow[];
  fileMetrics: FileMetricsRow;
  functionParams: FunctionParamRow[];
  runtimeMarkers: RuntimeMarkerRow[];
  testSuites: TestSuiteRow[];
  dynamicImports: DynamicImportRow[];
  jsxElements: import("./extractors/jsx").ParsedJsxElement[];
  jsxAttributes: import("./extractors/jsx").ParsedJsxAttribute[];
  eventedCalls: import("./extractors/evented-calls").ParsedEventedCall[];
  asyncCalls: import("./extractors/behavioral").ParsedAsyncCall[];
  tryCatchRows: import("./extractors/behavioral").ParsedTryCatch[];
  decorators: import("./extractors/behavioral").ParsedDecorator[];
  jsdocTags: import("./extractors/behavioral").ParsedJsdocTag[];
  hasSideEffects: number;
  /** Normalised token stream — present only when clone detection is enabled. */
  cloneTokens?: CloneTokenStream;
}

export interface ExtractFileOptions {
  /**
   * Emit the normalised token stream for clone detection. Off by default: the
   * tokenisation pass is the whole cost of `clones.enabled`, so a default run
   * never pays it.
   */
  collectCloneTokens?: boolean;
  /** Capture import span + specifier columns for edit recipes. */
  captureEditPositions?: boolean;
}

/**
 * Merge N extractors' visitor handlers into one VisitorObject.
 * Multiple extractors on the same node type chain in registration order.
 * Per [R.17](../docs/plans/substrate-extraction.md).
 */
export function buildMultiplexedVisitor(
  extractors: readonly TierExtractor[],
  ctx: ExtractContext,
): VisitorObject {
  type Handler = (...args: never[]) => void;
  const merged: Record<string, Handler[]> = {};
  for (const extractor of extractors) {
    const scratch: VisitorObject = {};
    extractor.register(scratch, ctx);
    for (const [key, fn] of Object.entries(scratch)) {
      if (typeof fn !== "function") continue;
      (merged[key] ??= []).push(fn);
    }
  }

  const out: VisitorObject = {};
  for (const [key, fns] of Object.entries(merged)) {
    if (fns.length === 1) {
      Object.defineProperty(out, key, {
        value: fns[0],
        enumerable: true,
        writable: true,
        configurable: true,
      });
      continue;
    }
    Object.defineProperty(out, key, {
      enumerable: true,
      writable: true,
      configurable: true,
      value: (node: Node) => {
        for (const fn of fns) Reflect.apply(fn, undefined, [node]);
      },
    });
  }
  return out;
}

// Order = registration order = chained-handler order on shared nodes.
// `symbolsExtractor` first so its pushes + tracker setup precede everything else.
const EXTRACTORS: readonly TierExtractor[] = [
  symbolsExtractor,
  thisClassExtractor,
  scopesExtractor,
  complexityExtractor,
  bodyHashExtractor,
  callsExtractor,
  componentsExtractor,
  referencesExtractor,
  jsxExtractor,
  eventedCallsExtractor,
  dynamicImportsExtractor,
  commonjsRequireExtractor,
  behavioralExtractor,
  moduleSideEffectsExtractor,
  runtimeMarkersExtractor,
  testsExtractor,
  markersExtractor,
];

export function extractFileData(
  filePath: string,
  source: string,
  relPath: string,
  options: ExtractFileOptions = {},
): ExtractedData {
  const ext = extname(filePath).toLowerCase();
  const lang: "ts" | "tsx" | "js" | "jsx" =
    ext === ".tsx"
      ? "tsx"
      : ext === ".jsx"
        ? "jsx"
        : ext === ".ts" || ext === ".mts" || ext === ".cts"
          ? "ts"
          : "js";

  // Plain-JS extensions often carry JSX (React/React Native codebases):
  // the "js" grammar rejects it, so retry as JSX. When both parses fail,
  // keep the one that gets further (later first error, then fewer errors),
  // so the diagnostic points at the real error, not the JSX tag.
  let result = oxcParser().parseSync(filePath, source, {
    lang,
    preserveParens: false,
  });
  let usedJsx = lang === "jsx" || lang === "tsx";
  if (lang === "js" && result.errors.length > 0) {
    const jsxResult = oxcParser().parseSync(filePath, source, {
      lang: "jsx",
      preserveParens: false,
    });
    const firstErrorAt = (r: typeof result): number =>
      r.errors[0]?.labels?.[0]?.start ?? -1;
    const jsAt = firstErrorAt(result);
    const jsxAt = firstErrorAt(jsxResult);
    const keepJsx =
      jsxResult.errors.length === 0 ||
      jsxAt > jsAt ||
      (jsxAt === jsAt && jsxResult.errors.length < result.errors.length);
    if (keepJsx) {
      result = jsxResult;
      usedJsx = true;
    }
  }

  const isTsx = usedJsx;
  const lineMap = buildLineMap(source);
  const mod = result.module;

  const symbols: SymbolRow[] = [];
  const imports: ImportRow[] = [];
  const importSpecifiers: ImportSpecifierRow[] = [];
  const exports: ExportRow[] = [];
  const components: ComponentRow[] = [];
  const markers: MarkerRow[] = [];
  const typeMembers: TypeMemberRow[] = [];
  const typeHeritage: TypeHeritageRow[] = [];
  const calls: CallRow[] = [];
  const references: ReferenceRow[] = [];
  const functionParams: FunctionParamRow[] = [];
  const runtimeMarkers: RuntimeMarkerRow[] = [];
  const testSuites: TestSuiteRow[] = [];
  const dynamicImports: DynamicImportRow[] = [];
  const jsxElements: import("./extractors/jsx").ParsedJsxElement[] = [];
  const jsxAttributes: import("./extractors/jsx").ParsedJsxAttribute[] = [];
  const eventedCalls: import("./extractors/evented-calls").ParsedEventedCall[] =
    [];
  const asyncCalls: import("./extractors/behavioral").ParsedAsyncCall[] = [];
  const tryCatchRows: import("./extractors/behavioral").ParsedTryCatch[] = [];
  const decorators: import("./extractors/behavioral").ParsedDecorator[] = [];
  const jsdocTags: import("./extractors/behavioral").ParsedJsdocTag[] = [];

  const exportedNames = new Set<string>();
  const defaultExportedNames = new Set<string>();

  const defaultImportStarts = new Set<number>();
  for (const imp of mod.staticImports) {
    for (const entry of imp.entries) {
      if (entry.importName.kind === ("Default" as ImportNameKind)) {
        defaultImportStarts.add(entry.localName.start);
      }
    }
    const importIndex = imports.length;
    const importRow = staticImportToRow(relPath, imp, lineMap);
    if (options.captureEditPositions === true) {
      importRow.line_end = offsetToLine(lineMap, imp.end);
    }
    imports.push(importRow);
    importSpecifiers.push(
      ...staticImportSpecifierRows(relPath, imp, lineMap, importIndex),
    );
  }

  // Pre-passes: `exportedNames` / `defaultExportedNames` feed `is_exported`
  // on every downstream symbol push. Imports surface on `mod.staticImports`
  // so the visitor never walks them.
  for (const exp of mod.staticExports) {
    for (const entry of exp.entries) {
      const exportName = entry.exportName;
      if (exportName.kind === ("Default" as ExportExportNameKind)) {
        const localName = entry.localName;
        if (localName.name) defaultExportedNames.add(localName.name);
        defaultExportedNames.add("default");
      } else if (
        exportName.kind === ("Name" as ExportExportNameKind) &&
        exportName.name
      ) {
        exportedNames.add(entry.localName.name ?? exportName.name);
      }

      const row = exportEntryToRow(relPath, entry, lineMap, exp.start);
      // Oxc points relayed default exports at the original import binding.
      if (
        row.is_re_export &&
        entry.importName.start !== null &&
        defaultImportStarts.has(entry.importName.start)
      ) {
        row.re_export_imported_name = "default";
      }
      exports.push(row);
    }
  }
  // `export = name` hands out `name` as `export default name` does.
  for (const node of result.program.body) {
    if (
      node.type === "TSExportAssignment" &&
      node.expression.type === "Identifier"
    ) {
      defaultExportedNames.add(node.expression.name);
      exports.push(
        exportAssignmentRow(relPath, node.start, node.expression, lineMap),
      );
    }
  }

  const ctx: ExtractContext = {
    filePath,
    relPath,
    source,
    lang,
    isTsx,
    lineMap,
    comments: result.comments,
    exportedNames,
    defaultExportedNames,
    symbols,
    imports,
    importSpecifiers,
    exports,
    components,
    markers,
    typeMembers,
    typeHeritage,
    calls,
    references,
    functionParams,
    runtimeMarkers,
    testSuites,
    dynamicImports,
    jsxElements,
    jsxAttributes,
    eventedCalls,
    asyncCalls,
    tryCatchRows,
    decorators,
    jsdocTags,
    scopes: createScopeTracker(relPath),
    thisClass: createThisClassTracker(),
    complexity: createComplexityTracker(symbols),
    componentDetector: createComponentDetector(),
    claimedScopeNodes: new WeakSet(),
    namedFunctions: new WeakMap(),
    moduleHasSideEffects: false,
  };

  const multiplexedVisitor = new (oxcParser().Visitor)(
    buildMultiplexedVisitor(EXTRACTORS, ctx),
  );
  multiplexedVisitor.visit(result.program);

  for (const extractor of EXTRACTORS) {
    extractor.finalize?.(ctx);
  }

  if (options.captureEditPositions === true) {
    for (const row of importSpecifiers) {
      if (row.line !== (row.imported_line ?? row.line)) continue;
      let start =
        row.kind === "named"
          ? (row.imported_column ?? row.column_start)
          : row.column_start;
      if (row.kind === "named" && row.is_type_only === 1) {
        const lineStart = lineMap[row.line - 1] ?? 0;
        const prefix = source.slice(lineStart, lineStart + start);
        const typeMatch = /\btype\s*$/.exec(prefix);
        if (typeMatch !== null) start = typeMatch.index;
      }
      row.specifier_column_start = start;
      row.specifier_column_end = row.column_end;
    }
  }

  // Clone tokens ride the same AST (`result.program`), not a second parse.
  let cloneTokens: CloneTokenStream | undefined;
  if (options.collectCloneTokens === true) {
    cloneTokens = { tokens: [], lines: [] };
    new (oxcParser().Visitor)(cloneTokenVisitor(lineMap, cloneTokens)).visit(
      result.program,
    );
  }

  // `visibility` is a pure function of `doc_comment` — derived in one pass
  // rather than at every push site.
  for (const s of symbols) s.visibility = extractVisibility(s.doc_comment);

  return {
    parseErrors: result.errors.map((error) => {
      const offset = error.labels[0]?.start;
      const line = offset === undefined ? 0 : offsetToLine(lineMap, offset);
      return {
        file_path: relPath,
        line,
        column: offset === undefined ? 0 : offset - lineMap[line - 1] + 1,
        message: error.message,
      };
    }),
    symbols,
    imports,
    importSpecifiers,
    exports,
    components,
    markers,
    typeMembers,
    typeHeritage,
    calls,
    scopes: [...ctx.scopes.getRecorded()],
    references,
    fileMetrics: computeFileMetrics(relPath, source, lineMap, symbols, exports),
    functionParams,
    runtimeMarkers,
    testSuites,
    dynamicImports,
    jsxElements,
    jsxAttributes,
    eventedCalls,
    asyncCalls,
    tryCatchRows,
    decorators,
    jsdocTags,
    hasSideEffects: ctx.moduleHasSideEffects ? 1 : 0,
    ...(cloneTokens !== undefined ? { cloneTokens } : {}),
  };
}

/**
 * Per-file metric aggregation. Pure post-processing — no extra walks.
 * Line classification is regex-light: blank if /^\s*$/, comment if /^\s*(?:\/\/|\/\*|\*|\*\/)/.
 * Imperfect on multi-line strings but cheap and good enough for top-level
 * size signals.
 */
function computeFileMetrics(
  filePath: string,
  source: string,
  lineMap: number[],
  symbols: SymbolRow[],
  exports: ExportRow[],
): FileMetricsRow {
  const totalLines = lineMap.length;
  let blank = 0;
  let comment = 0;
  for (let i = 0; i < lineMap.length; i++) {
    const start = lineMap[i]!;
    const end = i + 1 < lineMap.length ? lineMap[i + 1]! : source.length;
    const line = source.slice(start, end).trim();
    if (line.length === 0) {
      blank++;
    } else if (
      line.startsWith("//") ||
      line.startsWith("/*") ||
      line.startsWith("*") ||
      line.startsWith("*/")
    ) {
      comment++;
    }
  }
  const code = totalLines - blank - comment;
  let fn = 0;
  let cls = 0;
  let iface = 0;
  let constCount = 0;
  let letCount = 0;
  let varCount = 0;
  for (const s of symbols) {
    if (s.kind === "function") fn++;
    else if (s.kind === "class") cls++;
    else if (s.kind === "interface") iface++;
    else if (s.kind === "const") constCount++;
    else if (s.kind === "let") letCount++;
    else if (s.kind === "var") varCount++;
  }
  return {
    file_path: filePath,
    total_lines: totalLines,
    code_lines: code,
    blank_lines: blank,
    comment_lines: comment,
    let_count: letCount,
    const_count: constCount,
    var_count: varCount,
    function_count: fn,
    arrow_count: 0,
    class_count: cls,
    interface_count: iface,
    export_count: exports.length,
  };
}

function staticImportToRow(
  filePath: string,
  imp: StaticImport,
  lineMap: number[],
): ImportRow {
  const specifiers: string[] = [];
  let isTypeOnly = true;

  for (const entry of imp.entries) {
    if (!entry.isType) isTypeOnly = false;
    const importKind = entry.importName.kind;
    if (importKind === ("Default" as ImportNameKind)) {
      specifiers.push(entry.localName.value);
    } else if (importKind === ("NamespaceObject" as ImportNameKind)) {
      specifiers.push(`* as ${entry.localName.value}`);
    } else if (importKind === ("Name" as ImportNameKind)) {
      const original = entry.importName.name!;
      const local = entry.localName.value;
      specifiers.push(
        original === local ? original : `${original} as ${local}`,
      );
    }
  }

  if (imp.entries.length === 0) {
    isTypeOnly = false; // side-effect import `import "mod"`
  }

  return {
    file_path: filePath,
    source: imp.moduleRequest.value,
    resolved_path: null, // filled later by resolver
    specifiers: JSON.stringify(specifiers),
    is_type_only: isTypeOnly ? 1 : 0,
    line_number: offsetToLine(lineMap, imp.start),
  };
}

function staticImportSpecifierRows(
  filePath: string,
  imp: StaticImport,
  lineMap: number[],
  importIndex: number,
): ImportSpecifierRow[] {
  if (imp.entries.length === 0) {
    const line = offsetToLine(lineMap, imp.start);
    const lineStartOffset = lineMap[line - 1] ?? 0;
    const tokenStart = imp.moduleRequest.start;
    const tokenEnd = imp.moduleRequest.end;
    return [
      {
        file_path: filePath,
        source: imp.moduleRequest.value,
        line,
        column_start: tokenStart - lineStartOffset,
        column_end: tokenEnd - lineStartOffset,
        imported_name: "",
        local_name: "",
        kind: "side-effect",
        is_type_only: 0,
        import_index: importIndex,
      },
    ];
  }
  const rows: ImportSpecifierRow[] = [];
  for (const entry of imp.entries) {
    const importKind = entry.importName.kind;
    let kind: "named" | "default" | "namespace";
    let importedName: string;
    if (importKind === ("Default" as ImportNameKind)) {
      kind = "default";
      importedName = "default";
    } else if (importKind === ("NamespaceObject" as ImportNameKind)) {
      kind = "namespace";
      importedName = "*";
    } else {
      // `Name` kind — `import { foo as bar }` puts `foo` on importName.name,
      // `bar` on localName.value.
      kind = "named";
      importedName = entry.importName.name ?? entry.localName.value;
    }
    const localName = entry.localName.value;
    // Position records the local-binding token (`bar` in `foo as bar`) —
    // the rewrite-relevant token per R.6. Record the original `foo` token
    // separately so recipes can distinguish it from reads.
    const tokenStart = entry.localName.start;
    const tokenEnd = entry.localName.end;
    const line = offsetToLine(lineMap, tokenStart);
    const lineStartOffset = lineMap[line - 1] ?? 0;
    const importedStart = kind === "named" ? entry.importName.start : null;
    const importedLine =
      importedStart === null ? null : offsetToLine(lineMap, importedStart);
    rows.push({
      file_path: filePath,
      source: imp.moduleRequest.value,
      line,
      column_start: tokenStart - lineStartOffset,
      column_end: tokenEnd - lineStartOffset,
      imported_name: importedName,
      imported_line: importedLine,
      imported_column:
        importedStart === null || importedLine === null
          ? null
          : importedStart - (lineMap[importedLine - 1] ?? 0),
      local_name: localName,
      kind,
      is_type_only: entry.isType ? 1 : 0,
      import_index: importIndex,
    });
  }
  return rows;
}

function exportAssignmentRow(
  filePath: string,
  statementStart: number,
  local: { name: string; start: number },
  lineMap: number[],
): ExportRow {
  const lineStart = offsetToLine(lineMap, statementStart);
  const columnStart = statementStart - lineMap[lineStart - 1]!;
  const localLine = offsetToLine(lineMap, local.start);
  return {
    file_path: filePath,
    name: "default",
    kind: "value",
    is_default: 1,
    re_export_source: null,
    re_export_imported_name: local.name,
    line_start: lineStart,
    line_end: lineStart,
    column_start: columnStart,
    column_end: columnStart + "export".length,
    local_line: localLine,
    local_column: local.start - lineMap[localLine - 1]!,
    is_re_export: 0,
    statement_line_start: null,
  };
}

function exportEntryToRow(
  filePath: string,
  entry: StaticExportEntry,
  lineMap: number[],
  statementStart: number,
): ExportRow {
  const exportName = entry.exportName;
  const isDefault = exportName.kind === ("Default" as ExportExportNameKind);
  // `export * from "./mod"` has no name token; `*` keeps the star barrel
  // distinguishable from anonymous/default rows (was `unknown`).
  const isStar = exportName.kind === ("None" as ExportExportNameKind);
  const name = isDefault
    ? "default"
    : isStar
      ? "*"
      : (exportName.name ?? entry.localName.name ?? "unknown");

  let kind = "value";
  if (entry.isType) kind = "type";
  if (entry.moduleRequest) kind = "re-export";

  // Position records the exported name token where available (per R.6);
  // falls back to the entry start for default exports of anonymous values
  // (`export default function() {}`) where `exportName.start` is null.
  const nameStart = exportName.start ?? entry.start;
  const nameEnd = exportName.end ?? entry.start + name.length;
  const lineStart = offsetToLine(lineMap, nameStart);
  const lineStartOffset = lineMap[lineStart - 1]!;
  const localName = entry.localName;
  const localStart = entry.moduleRequest
    ? entry.importName.start
    : localName.start;
  const localLine =
    localStart === null ? null : offsetToLine(lineMap, localStart);
  return {
    file_path: filePath,
    name,
    kind,
    is_default: isDefault ? 1 : 0,
    re_export_source: entry.moduleRequest?.value ?? null,
    // The source-side name also identifies the declaration behind a local export alias.
    re_export_imported_name: entry.moduleRequest
      ? entry.importName.name
      : localName.name !== name
        ? localName.name
        : null,
    line_start: lineStart,
    line_end: offsetToLine(lineMap, entry.end),
    column_start: nameStart - lineStartOffset,
    column_end: nameEnd - lineStartOffset,
    local_line: localLine,
    local_column:
      localStart === null || localLine === null
        ? null
        : localStart - lineMap[localLine - 1]!,
    // `export {\n a,\n b,\n} from "mod"` produces one row per name; the
    // statement start is the shared anchor that recipes group and suppress on.
    statement_line_start: entry.moduleRequest
      ? offsetToLine(lineMap, statementStart)
      : null,
    is_re_export: entry.moduleRequest ? 1 : 0,
    is_type_only: entry.isType ? 1 : 0,
  };
}
