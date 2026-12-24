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
  enterModuleRoot(): () => void;
  innermostScopeName(): string | null;
  scopePath(): string;
  currentCallerName(): string;
  currentCallerSymbol(): number | undefined;
  setSymbol(symbolIndex: number | undefined): void;
  top(): string | undefined;
  isMemberFunction(localId: number): boolean;
  declarationScopeId(): number;
  lookupScopeId(): number;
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
  readonly nodesWithPushedScope: WeakSet<object>;
  readonly namedFunctions: WeakMap<object, NamedFunction>;
}

export interface NamedFunction {
  name: string;
  lineStart: number;
  lineEnd: number;
  symbolIndex: number;
  memberKind?: "method" | "getter" | "setter";
  insideWrapperCall?: boolean;
}

export interface TierExtractor {
  readonly tierId: ExtractionTierId;
  register(visitor: VisitorObject, ctx: ExtractContext): void;
  finalize?(ctx: ExtractContext): void;
}
