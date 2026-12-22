import type { ParsedFile } from "../parsed-types";

/**
 * Input for a {@link LanguageAdapter}. Paths are absolute / project-relative as noted.
 */
export interface ParseContext {
  /**
   * Absolute path on disk (for parsers that need a real `filename`).
   */
  absPath: string;
  /**
   * Path relative to project root (stored in DB rows).
   */
  relPath: string;
  source: string;
  /**
   * Emit the normalised clone-detection token stream (`clones.enabled`).
   * Default off — no tokenisation, no `clone_token_streams` rows.
   */
  collectCloneTokens?: boolean;
  /** Capture exact source lines and specifier spans for edit recipes. */
  captureLineText?: boolean;
}

/**
 * Partial parse result merged into {@link ParsedFile} after `fileRow` is built.
 * Set `parseError` when extraction fails but the file should still be indexed.
 */
export type ParsedFilePayload = Pick<
  ParsedFile,
  | "category"
  | "symbols"
  | "imports"
  | "exports"
  | "components"
  | "markers"
  | "suppressions"
  | "typeMembers"
  | "typeHeritage"
  | "calls"
  | "importSpecifiers"
  | "scopes"
  | "references"
  | "fileMetrics"
  | "functionParams"
  | "runtimeMarkers"
  | "testSuites"
  | "dynamicImports"
  | "hasSideEffects"
  | "jsxElements"
  | "jsxAttributes"
  | "eventedCalls"
  | "asyncCalls"
  | "tryCatchRows"
  | "decorators"
  | "jsdocTags"
  | "cssVariables"
  | "cssClasses"
  | "cssKeyframes"
  | "cssImportSources"
  | "cssImports"
  | "parseErrors"
  | "parseError"
  | "cloneTokens"
>;

/**
 * Pluggable extractor for a set of file extensions.
 *
 * @remarks
 * Built-ins: {@link BUILTIN_ADAPTERS}. Future optional packages can register
 * additional adapters (or replace built-ins) once a public registration API exists.
 */
export interface LanguageAdapter {
  readonly id: string;
  /**
   * Extensions with leading dot, e.g. `.ts`, `.tsx`.
   */
  readonly extensions: readonly string[];
  parse(ctx: ParseContext): ParsedFilePayload;
}
