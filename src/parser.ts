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
import { functionResultsExtractor } from "./extractors/function-results";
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
  asyncCalls: import("./extractors/behavioral").ParsedAsyncCall[];
  tryCatchRows: import("./extractors/behavioral").ParsedTryCatch[];
  decorators: import("./extractors/behavioral").ParsedDecorator[];
  hasSideEffects: number;
  cloneTokens?: CloneTokenStream;
}

export type ScriptLang = "ts" | "tsx" | "js" | "jsx";

export interface ExtractFileOptions {
  lang?: ScriptLang;
  extractors?: readonly TierExtractor[];
  collectCloneTokens?: boolean;
  captureEditPositions?: boolean;
}

export function buildMultiplexedVisitor(
  extractors: readonly TierExtractor[],
  ctx: ExtractContext,
): VisitorObject {
  type Handler = (node: Node) => void;
  const merged: Record<string, Handler[]> = {};
  for (const extractor of extractors) {
    const scratch: VisitorObject = {};
    extractor.register(scratch, ctx);
    for (const [key, fn] of Object.entries(scratch)) {
      if (typeof fn !== "function") continue;
      (merged[key] ??= []).push(fn as Handler);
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
        for (const fn of fns) fn(node);
      },
    });
  }
  return out;
}

const PROBE_DROP = new Set((process.env.CODEMAP_PROBE_DROP ?? "").split(","));
const PROBE_TIERS: Record<string, string> = {
  references: "uses",
  jsx: "jsx",
  behavioral: "behaviour",
  "runtime-markers": "behaviour",
  components: "components",
  markers: "notes",
  tests: "tests",
};
const EXTRACTORS_IN_CALL_ORDER: readonly TierExtractor[] = [
  symbolsExtractor,
  thisClassExtractor,
  functionResultsExtractor,
  scopesExtractor,
  complexityExtractor,
  bodyHashExtractor,
  callsExtractor,
  componentsExtractor,
  referencesExtractor,
  jsxExtractor,
  dynamicImportsExtractor,
  commonjsRequireExtractor,
  behavioralExtractor,
  moduleSideEffectsExtractor,
  runtimeMarkersExtractor,
  testsExtractor,
  markersExtractor,
]
  .filter(
    (e) => !(process.env.CODEMAP_PROBE_ADD === "1" && e.tierId === "body-hash"),
  )
  .filter(
    (e) =>
      (process.env.CODEMAP_PROBE_FLAG === "1" && e.tierId === "references") ||
      !PROBE_DROP.has(PROBE_TIERS[e.tierId] ?? "never"),
  );

function markUsedInFile(
  exports: ExportRow[],
  symbols: readonly SymbolRow[],
  references: readonly ReferenceRow[],
  scopes: readonly ScopeRow[],
): void {
  const own = exports.filter((e) => !e.is_re_export);
  if (own.length === 0) return;
  const localNames = new Set(
    own.map((e) => e.re_export_imported_name ?? e.name),
  );
  const declared = new Map<string, SymbolRow[]>();
  const TYPES = new Set(["type", "interface", "type-param"]);
  const MEMBERS = new Set(["method", "property", "getter", "setter"]);
  const BOTH = new Set(["class", "enum", "namespace"]);
  const fits = (kind: string, ref: string) =>
    BOTH.has(kind) || TYPES.has(kind) === (ref === "type");
  const lines = new Map<string, [number, number][]>();
  for (const s of symbols) {
    if (!localNames.has(s.name) || MEMBERS.has(s.kind)) continue;
    const scope = s.scope_local_id ?? 0;
    if (s.parent_name === null && scope === 0) {
      const ranges = lines.get(s.name) ?? [];
      ranges.push([s.line_start, s.line_end]);
      lines.set(s.name, ranges);
    }
    const same = declared.get(s.name);
    if (same === undefined) declared.set(s.name, [s]);
    else same.push(s);
  }
  const atExport = new Set<string>();
  for (const e of own) {
    atExport.add(`${e.local_line}:${e.local_column}`);
    atExport.add(`${e.line_start}:${e.column_start}`);
  }
  const used = new Set<string>();
  for (const r of references) {
    if (r.is_write || r.kind === "member" || used.has(r.name)) continue;
    const ranges = lines.get(r.name);
    if (ranges === undefined) continue;
    if (!ranges.some(([a, b]) => r.line_start < a || r.line_start > b))
      continue;
    if (atExport.has(`${r.line_start}:${r.column_start}`)) continue;
    const at = declared.get(r.name)!;
    let scope: number | null = r.scope_local_id;
    while (scope !== null) {
      if (scope === r.unindexed_scope_local_id) break;
      if (
        at.some(
          (s) => (s.scope_local_id ?? 0) === scope && fits(s.kind, r.kind),
        )
      ) {
        if (scope === 0) used.add(r.name);
        break;
      }
      scope = scopes[scope]?.parent_local_id ?? null;
    }
  }
  for (const e of own) {
    e.used_in_file = used.has(e.re_export_imported_name ?? e.name) ? 1 : 0;
  }
}

export function extractFileData(
  filePath: string,
  source: string,
  relPath: string,
  options: ExtractFileOptions = {},
): ExtractedData {
  const ext = extname(filePath).toLowerCase();
  const {
    extractors = EXTRACTORS_IN_CALL_ORDER,
    lang = ext === ".tsx"
      ? "tsx"
      : ext === ".jsx"
        ? "jsx"
        : ext === ".ts" || ext === ".mts" || ext === ".cts"
          ? "ts"
          : "js",
  } = options;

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
  const asyncCalls: import("./extractors/behavioral").ParsedAsyncCall[] = [];
  const tryCatchRows: import("./extractors/behavioral").ParsedTryCatch[] = [];
  const decorators: import("./extractors/behavioral").ParsedDecorator[] = [];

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
      // External: oxc points relayed default exports at the original import binding.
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
    relPath,
    source,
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
    asyncCalls,
    tryCatchRows,
    decorators,
    scopes: createScopeTracker(relPath),
    thisClass: createThisClassTracker(),
    complexity: createComplexityTracker(symbols),
    componentDetector: createComponentDetector(),
    nodesWithPushedScope: new WeakSet(),
    namedFunctions: new WeakMap(),
    valuesOfThenCallbacks: new WeakMap(),
    moduleHasSideEffects: false,
  };

  const multiplexedVisitor = new (oxcParser().Visitor)(
    buildMultiplexedVisitor(extractors, ctx),
  );
  multiplexedVisitor.visit(result.program);

  for (const extractor of extractors) {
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

  let cloneTokens: CloneTokenStream | undefined;
  if (options.collectCloneTokens === true) {
    cloneTokens = { tokens: [], lines: [] };
    new (oxcParser().Visitor)(cloneTokenVisitor(lineMap, cloneTokens)).visit(
      result.program,
    );
  }

  for (const s of symbols) s.visibility = extractVisibility(s.doc_comment);

  if (process.env.CODEMAP_PROBE_FLAG === "1") {
    markUsedInFile(exports, symbols, references, ctx.scopes.getRecorded());
    if (PROBE_DROP.has("uses")) references.length = 0;
  }
  if (PROBE_DROP.has("calls")) calls.length = 0;
  if (PROBE_DROP.has("types")) {
    typeMembers.length = 0;
    typeHeritage.length = 0;
    functionParams.length = 0;
  }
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
    scopes: PROBE_DROP.has("uses") ? [] : [...ctx.scopes.getRecorded()],
    references,
    fileMetrics: computeFileMetrics(relPath, source, lineMap, symbols, exports),
    functionParams,
    runtimeMarkers,
    testSuites,
    dynamicImports,
    jsxElements,
    jsxAttributes,
    asyncCalls,
    tryCatchRows,
    decorators,
    hasSideEffects: ctx.moduleHasSideEffects ? 1 : 0,
    ...(cloneTokens !== undefined ? { cloneTokens } : {}),
  };
}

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
    isTypeOnly = false;
  }

  return {
    file_path: filePath,
    source: imp.moduleRequest.value,
    resolved_path: null,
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
    const tokenStart = imp.moduleRequest.start;
    const tokenEnd = imp.moduleRequest.end;
    const line = offsetToLine(lineMap, tokenStart);
    const lineStartOffset = lineMap[line - 1] ?? 0;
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
      kind = "named";
      importedName = entry.importName.name ?? entry.localName.value;
    }
    const localName = entry.localName.value;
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
  const isStar = exportName.kind === ("None" as ExportExportNameKind);
  const name = isDefault
    ? "default"
    : isStar
      ? "*"
      : (exportName.name ?? entry.localName.name ?? "unknown");

  let kind = "value";
  if (entry.isType) kind = "type";
  if (entry.moduleRequest) kind = "re-export";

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
    statement_line_start: entry.moduleRequest
      ? offsetToLine(lineMap, statementStart)
      : null,
    is_re_export: entry.moduleRequest ? 1 : 0,
    is_type_only: entry.isType ? 1 : 0,
  };
}
