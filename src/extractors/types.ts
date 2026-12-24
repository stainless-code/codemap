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

export type ExtractionTierId = string;

export interface ComponentDetector {
  enter(name: string): void;
  current(): string | null;
  exit(): void;
  markJsx(): void;
  recordHook(hookName: string): void;
  hasJsxOrHooks(name: string): boolean;
  hooksFor(name: string): readonly string[];
}

/**
 * `symbolIndex = -1` = anonymous (callbacks, IIFEs) — counted but
 * never persisted so branches don't bleed into the outer scope.
 */
export interface ComplexityTracker {
  pushFor(symbolIndex: number): void;
  popTop(): void;
  increment(): void;
  enterNest(): void;
  exitNest(): void;
  markArrowSymbol(node: object, symbolIndex: number): void;
  getArrowSymbol(node: object): number | undefined;
  cognitiveStructural(position: number): void;
  cognitiveFlat(): void;
  /** Code in `parts` is one level deeper until the paired exit. */
  enterCognitiveNest(parts: Span[]): void;
  exitCognitiveNest(): void;
}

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
  currentCallerName(): string;
  currentCallerSymbol(): number | undefined;
  setSymbol(symbolIndex: number | undefined): void;
  top(): string | undefined;
  /** Whether the scope is a function that only a member name leads to. */
  isMember(localId: number): boolean;
  /** Per-file scope id for declaration ownership. `0` = module scope. */
  currentLocalId(): number;
  /** Per-file scope id at which identifier lookup begins. */
  currentLexicalId(): number;
  finaliseModule(lineEnd: number): void;
  getRecorded(): readonly import("../db").ScopeRow[];
}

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

  moduleHasSideEffects: boolean;

  readonly scopes: ScopeTracker;
  readonly thisClass: ThisClassTracker;
  readonly complexity: ComplexityTracker;
  readonly componentDetector: ComponentDetector;
  /**
   * AST nodes whose scope has been pushed by their owning extractor.
   * Function-shape extractors (Function/Class/Method/named arrow) mark
   * their node here; arrowScopesExtractor uses it to detect orphan
   * callback arrows that still need a scope.
   */
  readonly claimedScopeNodes: WeakSet<object>;
  readonly namedFunctions: WeakMap<object, NamedFunction>;
}

export interface NamedFunction {
  name: string;
  lineStart: number;
  lineEnd: number;
  symbolIndex: number;
  memberKind?: "method" | "getter" | "setter";
  /** A call such as `memo(…)` stands between the name and the function. */
  wrapped?: boolean;
}

export interface TierExtractor {
  readonly tierId: ExtractionTierId;
  register(visitor: VisitorObject, ctx: ExtractContext): void;
  finalize?(ctx: ExtractContext): void;
}
