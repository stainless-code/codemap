import type { Comment, Span, VisitorObject } from "oxc-parser";

import type {
  CallRow,
  ComponentRow,
  DynamicImportRow,
  ExportRow,
  FunctionParamRow,
  ImportRow,
  ImportSpecifierRow,
  MarkerRow,
  ReferenceRow,
  RuntimeMarkerRow,
  ScopeRow,
  SymbolRow,
  TestSuiteRow,
  TypeMemberRow,
  TypeHeritageRow,
} from "../db";
import type {
  ParsedAsyncCall,
  ParsedDecorator,
  ParsedJsdocTag,
  ParsedTryCatch,
} from "./behavioral";
import type { ParsedEventedCall } from "./evented-calls";
import type { ParsedJsxAttribute, ParsedJsxElement } from "./jsx";
import type { ThisClassTracker } from "./this-class";

/**
 * Tier opt-out config key per [R.15](../../docs/plans/substrate-extraction.md).
 * Typed as `string` (not a union) so tier PRs extend the set without
 * coupling to a single literal type; the Zod schema in `config.ts` is the
 * runtime validator.
 */
export type ExtractionTierId = string;

/**
 * `symbolsExtractor`'s enter handlers call `enter(name)` for PascalCase
 * candidates; `componentsExtractor` owns JSX + hook recording and emits
 * the `ComponentRow` at exit.
 */
export interface ComponentDetector {
  enter(name: string): void;
  current(): string | null;
  exit(): void;
  markJsx(): void;
  recordHook(hookName: string): void;
  hasJsxOrHooks(name: string): boolean;
  /** Insertion-ordered hook names recorded for `name`. */
  hooksFor(name: string): readonly string[];
}

/**
 * Cyclomatic complexity (McCabe: CC = 1 + #decision points).
 *
 * `pushFor(symbolIndex)` on function-shape enter; `increment()` per
 * branch; `popTop()` on exit writes back to `symbols[symbolIndex]`.
 * `symbolIndex = -1` = anonymous (callbacks, IIFEs) — counted but
 * never persisted so branches don't bleed into the outer scope.
 *
 * `markArrowSymbol(node, idx)` / `getArrowSymbol(node)` O(1) symbol index
 * by function-shaped AST node (WeakMap). Arrows: row at `VariableDeclaration`,
 * counter at `ArrowFunctionExpression`. `FunctionDeclaration`: row at enter,
 * hash at exit — same map after `pushParams` would make `length - 1` wrong.
 */
export interface ComplexityTracker {
  pushFor(symbolIndex: number): void;
  popTop(): void;
  increment(): void;
  /** Enter a nesting-bearing block (if/for/while/ternary/try). Updates current+max depth. */
  enterNest(): void;
  /** Exit a nesting-bearing block. */
  exitNest(): void;
  markArrowSymbol(node: object, symbolIndex: number): void;
  getArrowSymbol(node: object): number | undefined;
  /** Sonar structural break at `position`: +1 and the nesting around it. */
  cognitiveStructural(position: number): void;
  /** Flat +1 (`else`, labelled jump, operator run) — no nesting penalty. */
  cognitiveFlat(): void;
  /** Code in `parts` is one level deeper until the paired exit. */
  enterCognitiveNest(parts: Span[]): void;
  /** Exit cognitive nesting scope. */
  exitCognitiveNest(): void;
}

/**
 * Lexical scope stack (parent_name in `symbols`, caller_scope in `calls`,
 * scope_local_id in `references`). `scopesExtractor` owns MethodDefinition;
 * other extractors call `push`/`pop` inline. Records each push as a `ScopeRow`.
 */
export interface ScopeTracker {
  push(
    name: string,
    kind?: Exclude<ScopeRow["kind"], "module">,
    lineStart?: number,
    lineEnd?: number,
    isMember?: boolean,
  ): void;
  pop(): void;
  /** Place declarations at module scope while preserving lexical ancestry. */
  enterModuleRoot(): () => void;
  /** Innermost named scope, or `null` at module top level. */
  currentParent(): string | null;
  /** Dot-joined path outermost→innermost, e.g. `"OuterClass.method.foo"`. */
  currentScope(): string;
  /**
   * Name of the nearest enclosing named function, arrow, method or class
   * owner, or `<module>` when there is none. Used by `calls` and
   * `evented_calls` rows.
   */
  currentCallerName(): string;
  /** That caller's index in `symbols`; `undefined` when it has no row. */
  currentCallerSymbol(): number | undefined;
  /** Links the current scope to the symbol that opened it. */
  setSymbol(symbolIndex: number | undefined): void;
  top(): string | undefined;
  /** Whether the scope is a function that only a member name leads to. */
  isMember(localId: number): boolean;
  /** Per-file scope id for declaration ownership. `0` = module scope. */
  currentLocalId(): number;
  /** Per-file scope id at which identifier lookup begins. */
  currentLexicalId(): number;
  /** Set the module-scope owner once the file's last line is known. */
  finaliseModule(lineEnd: number): void;
  /** All recorded scope rows for the file, in insertion order. */
  getRecorded(): readonly import("../db").ScopeRow[];
}

/**
 * Per-file context passed to every extractor's `register()`. Inputs are
 * immutable; output sinks are appended by visitor handlers. Per-extractor
 * state lives in each extractor's own closure — only state genuinely
 * shared across extractors lives here.
 */
export interface ExtractContext {
  readonly filePath: string;
  readonly relPath: string;
  readonly source: string;
  readonly lang: "ts" | "tsx" | "js" | "jsx";
  readonly isTsx: boolean;
  readonly lineMap: number[];
  readonly comments: readonly Comment[];
  readonly exportedNames: ReadonlySet<string>;
  readonly defaultExportedNames: ReadonlySet<string>;

  readonly symbols: SymbolRow[];
  readonly imports: ImportRow[];
  /** Per-specifier import rows — local binding names + kind. */
  readonly importSpecifiers: ImportSpecifierRow[];
  readonly exports: ExportRow[];
  readonly components: ComponentRow[];
  readonly markers: MarkerRow[];
  readonly typeMembers: TypeMemberRow[];
  readonly typeHeritage: TypeHeritageRow[];
  readonly calls: CallRow[];
  readonly references: ReferenceRow[];
  readonly functionParams: FunctionParamRow[];
  readonly runtimeMarkers: RuntimeMarkerRow[];
  readonly testSuites: TestSuiteRow[];
  readonly dynamicImports: DynamicImportRow[];

  readonly jsxElements: ParsedJsxElement[];
  readonly jsxAttributes: ParsedJsxAttribute[];
  readonly eventedCalls: ParsedEventedCall[];
  readonly asyncCalls: ParsedAsyncCall[];
  readonly tryCatchRows: ParsedTryCatch[];
  readonly decorators: ParsedDecorator[];
  readonly jsdocTags: ParsedJsdocTag[];

  /** When true, module-level CallExpression / AssignmentExpression seen. */
  moduleHasSideEffects: boolean;

  readonly scopes: ScopeTracker;
  readonly thisClass: ThisClassTracker;
  readonly complexity: ComplexityTracker;
  // Named `componentDetector` (not `components`) to avoid clashing with
  // the `components: ComponentRow[]` output array.
  readonly componentDetector: ComponentDetector;
  /**
   * AST nodes whose scope has been pushed by their owning extractor.
   * Function-shape extractors (Function/Class/Method/named arrow) mark
   * their node here; arrowScopesExtractor uses it to detect orphan
   * callback arrows that still need a scope.
   */
  readonly claimedScopeNodes: WeakSet<object>;
  /** Functions named by where they are stored: scope pushes on enter. */
  readonly namedFunctions: WeakMap<object, NamedFunction>;
}

export interface NamedFunction {
  name: string;
  lineStart: number;
  lineEnd: number;
  symbolIndex: number;
  /** Set for an object property, a class field and `x.y = function`. */
  memberKind?: "method" | "getter" | "setter";
  /** A call such as `memo(…)` stands between the name and the function. */
  wrapped?: boolean;
}

/**
 * One file per tier under `src/extractors/`. `register()` attaches
 * node-type handlers + sets up per-file state in its closure. Multiple
 * extractors on the same node type chain in registration order. Optional
 * `finalize()` runs after the visit — used by `markersExtractor` for the
 * regex pass over raw source.
 */
export interface TierExtractor {
  readonly tierId: ExtractionTierId;
  register(visitor: VisitorObject, ctx: ExtractContext): void;
  finalize?(ctx: ExtractContext): void;
}
