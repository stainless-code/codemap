import type {
  FileRow,
  SymbolRow,
  ImportRow,
  ImportSpecifierRow,
  ExportRow,
  ComponentRow,
  MarkerRow,
  SuppressionRow,
  CssVariableRow,
  CssClassRow,
  CssKeyframeRow,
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
import type { PackedRows } from "./packed-rows";

/**
 * One indexed file's extracted data; workers return arrays of these and
 * `LanguageAdapter`s populate a {@link ParsedFilePayload} subset.
 */
export interface ParsedFile {
  /** Path relative to project root. */
  relPath: string;
  /** `true` when the file couldn't be read from disk (distinct from `parseError`). */
  error?: boolean;
  /** Read failure reason (`EACCES: permission denied, ...`) when `error` is set. */
  readError?: string;
  /** Parser threw but the file was read; the `files` row is still inserted. */
  parseError?: string;
  parseErrors?: import("./db").ParseErrorRow[];
  fileRow: FileRow;
  /** Extraction path: `ts` (oxc), `css` (lightningcss), or `text` (markers-only). */
  category: "ts" | "css" | "text";
  /** Worker-side parse wall-clock; surfaced by `--performance`. */
  parseMs?: number;
  symbols?: SymbolRow[];
  imports?: ImportRow[];
  importSpecifiers?: ImportSpecifierRow[];
  exports?: ExportRow[];
  components?: ComponentRow[];
  markers?: MarkerRow[];
  suppressions?: SuppressionRow[];
  typeMembers?: TypeMemberRow[];
  typeHeritage?: TypeHeritageRow[];
  calls?: CallRow[];
  scopes?: ScopeRow[];
  references?: ReferenceRow[];
  /** What a worker sends in place of `references` and `calls`. */
  packedReferences?: PackedRows;
  packedCalls?: PackedRows;
  fileMetrics?: FileMetricsRow;
  functionParams?: FunctionParamRow[];
  runtimeMarkers?: RuntimeMarkerRow[];
  testSuites?: TestSuiteRow[];
  dynamicImports?: DynamicImportRow[];
  jsxElements?: import("./extractors/jsx").ParsedJsxElement[];
  jsxAttributes?: import("./extractors/jsx").ParsedJsxAttribute[];
  eventedCalls?: import("./extractors/evented-calls").ParsedEventedCall[];
  asyncCalls?: import("./extractors/behavioral").ParsedAsyncCall[];
  tryCatchRows?: import("./extractors/behavioral").ParsedTryCatch[];
  decorators?: import("./extractors/behavioral").ParsedDecorator[];
  jsdocTags?: import("./extractors/behavioral").ParsedJsdocTag[];
  hasSideEffects?: number;
  /**
   * Normalised clone-detection token stream — populated by the worker only
   * when `WorkerInput.clonesEnabled`; the indexer writes it to
   * `clone_token_streams`. Absent keeps worker→main serialization cost zero.
   */
  cloneTokens?: import("./extractors/clone-tokens").CloneTokenStream;
  /** CSS-only fields (populated when `category === "css"`). */
  cssVariables?: CssVariableRow[];
  cssClasses?: CssClassRow[];
  cssKeyframes?: CssKeyframeRow[];
  /** Raw `@import` sources; main thread converts these to `imports` rows. */
  cssImportSources?: string[];
  /**
   * Raw `@import` rows (source + 1-based line); main thread converts these to
   * `imports` rows. Same statements as {@link ParsedFile.cssImportSources},
   * which keeps its original `string[]` shape for existing consumers.
   */
  cssImports?: import("./css-parser").CssImportRow[];
  /**
   * Verbatim file source — populated by the worker only when
   * `WorkerInput.fts5Enabled`; indexer writes to `source_fts`. Default-OFF
   * keeps worker→main serialization cost zero.
   */
  content?: string;
}
