import type { CodemapDatabase } from "../db";
import { loadRenameExports } from "./rename-exports";
import type { RenameExports } from "./rename-exports";
import type { ModuleLookup } from "./rename-modules";
import { isModuleSource } from "./rename-source";
import type { RenameSource, TextRange } from "./rename-source";

export interface RenameRequest {
  oldName: string;
  newName: string;
  kind: string | null;
  includeTests: boolean;
  defineIn: string | null;
  defineLine: number | null;
}

interface TargetSymbol {
  id: number;
  name: string;
  file_path: string;
  kind: string;
  line_start: number;
  name_column_start: number;
  signature: string;
  parent_name: string | null;
  scope_local_id: number;
  is_exported: number;
  scope_kind: string | null;
  module_signature: string | null;
}

export interface RenameRow {
  file_path: string;
  line_start?: unknown;
  column_start?: unknown;
  location_kind?: unknown;
}

export type RenameCheck =
  | { exports: RenameExports; isMeant: (row: RenameRow) => boolean }
  | { refusal: string };

export const RESERVED_WORDS = new Set(
  `arguments await break case catch class const continue debugger default delete
  do else enum eval export extends false finally for function if implements
  import in instanceof interface let new null package private protected public
  return static super switch this throw true try typeof undefined var void
  while with yield`.split(/\s+/),
);
const TYPE_NAMES = new Set(
  "any bigint boolean never number object string symbol unknown".split(" "),
);
const TYPE_KINDS = new Set([
  "class",
  "enum",
  "interface",
  "type",
  "type-param",
]);
const MEMBER_KINDS = new Set(["method", "property", "getter", "setter"]);

const place = (at: { file_path: string; line_start: number }) =>
  `${at.file_path}:${at.line_start}`;

function newNameProblem({ oldName, newName }: RenameRequest) {
  if (!/^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(newName)) {
    return `"${newName}" is not a valid name.`;
  }
  if (RESERVED_WORDS.has(newName)) {
    return `"${newName}" is a reserved word.`;
  }
  if (newName === oldName) return `"${newName}" is already the name.`;
  return undefined;
}

/** Signature of the namespace or module block a symbol `s` in scope `sc` sits in. */
const MODULE_SIGNATURE_SQL = `(SELECT m.signature FROM symbols m
  WHERE m.file_path = s.file_path AND m.kind = 'namespace'
    AND m.name = sc.owner_symbol_name AND m.line_start = sc.line_start)`;

function findTargets(
  db: CodemapDatabase,
  request: RenameRequest,
  kind: string | null,
): TargetSymbol[] {
  return db
    .query<TargetSymbol>(
      `SELECT s.id, s.name, s.file_path, s.kind, s.name_line AS line_start, s.name_column_start,
              s.signature, s.parent_name, s.scope_local_id, s.is_exported,
              sc.kind AS scope_kind,
              ${MODULE_SIGNATURE_SQL} AS module_signature
       FROM symbols s
       LEFT JOIN scopes sc
         ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
       WHERE s.name = ?
         AND s.file_path = COALESCE(?, s.file_path)
         AND s.kind = COALESCE(?, s.kind)
         AND s.name_line = COALESCE(?, s.name_line)
         AND (? OR (s.file_path NOT LIKE '%test.%' AND s.file_path NOT LIKE '%spec.%'))
       ORDER BY s.file_path, s.name_line`,
    )
    .all(
      request.oldName,
      request.defineIn,
      kind,
      request.defineLine,
      request.includeTests ? 1 : 0,
    );
}

/**
 * Everything the recipe renames: `kind` and `--define-line` pick one
 * declaration, and the others of its scope and block go with it.
 */
function withNeighbours(
  db: CodemapDatabase,
  request: RenameRequest,
  matched: readonly TargetSymbol[],
  blockStart: (target: TargetSymbol) => number | undefined,
): readonly TargetSymbol[] {
  const names = matched.filter((target) => !MEMBER_KINDS.has(target.kind));
  const isPicked = request.kind !== null || request.defineLine !== null;
  if (!isPicked || names.length === 0) return matched;
  return findTargets(db, { ...request, defineLine: null }, null).filter(
    (target) =>
      !MEMBER_KINDS.has(target.kind) &&
      names.some(
        (name) =>
          name.file_path === target.file_path &&
          name.scope_local_id === target.scope_local_id &&
          // Without --define-in the recipe renames every block's declaration.
          (request.defineIn === null ||
            blockStart(name) === blockStart(target)),
      ),
  );
}

function brokenFileProblem(
  db: CodemapDatabase,
  files: readonly string[],
): string | undefined {
  const find = db.query<{ line: number }>(
    "SELECT line FROM parse_errors WHERE file_path = ? ORDER BY line LIMIT 1",
  );
  for (const file of files) {
    const error = find.get(file);
    if (error) {
      return `${file}:${error.line} has a syntax error. Fix it first, codemap can't see everything in that file.`;
    }
  }
  return undefined;
}

function missingTargetProblem(
  db: CodemapDatabase,
  request: RenameRequest,
  brokenFiles: readonly string[],
): string {
  const { oldName, defineIn, defineLine, kind } = request;
  if (
    defineIn !== null &&
    !db.query("SELECT 1 FROM files WHERE path = ?").get(defineIn)
  ) {
    return `"${defineIn}" is not an indexed file.`;
  }
  const broken = brokenFileProblem(
    db,
    defineIn === null ? brokenFiles : [defineIn],
  );
  const on = defineLine === null ? "" : ` on line ${defineLine}`;
  const where = defineIn === null ? "" : ` in ${defineIn}${on}`;
  const other = kind === null ? undefined : findTargets(db, request, null)[0];
  if (other) {
    return `no ${kind} named "${oldName}"${where}. ${place(other)} has a ${other.kind} with that name.`;
  }
  return `no symbol named "${oldName}"${where}.${broken ? ` ${broken}` : ""}`;
}

interface Meant {
  /** A `let`, `const`, class or function of a block: nothing else sees it. */
  isBlockLocal: boolean;
  isMeant: (row: RenameRow) => boolean;
}

/**
 * `--define-in` means one definition: declarations of one scope and block share
 * it. Returns why that is not clear, or which rows belong to it.
 */
function meantDefinition(
  db: CodemapDatabase,
  request: RenameRequest,
  matched: readonly TargetSymbol[],
  source: RenameSource | undefined,
): Meant | { problem: string } {
  const all: Meant = { isBlockLocal: false, isMeant: () => true };
  const { oldName, defineIn } = request;
  if (defineIn === null) return all;
  const blockOf = (target: TargetSymbol) =>
    source?.blockOf(target.line_start, target.name_column_start);
  const names = matched.filter((target) => !MEMBER_KINDS.has(target.kind));
  const [first] = names;
  if (!source || !first) return all;
  const keys = new Set(
    names.map((t) => `${t.scope_local_id}:${blockOf(t)?.start}`),
  );
  if (keys.size > 1) {
    const list = names.map((t) => `${place(t)} (${t.kind})`).join(", ");
    return {
      problem: `${defineIn} has more than one definition of "${oldName}": ${list}. Add --define-line <line> (define_line), or --kind when only one of them has that kind.`,
    };
  }
  const block = blockOf(first);
  const isInside = (inner: TextRange) =>
    !block || (block.start < inner.start && inner.end <= block.end);
  /** Blocks further in that declare the name again: their uses are their own. */
  const shadowed = findTargets(db, { ...request, defineLine: null }, null)
    .filter((t) => t.scope_local_id === first.scope_local_id)
    .flatMap((t) => {
      const inner = blockOf(t);
      return inner && isInside(inner) ? [inner] : [];
    });
  if (!block && shadowed.length === 0) return all;
  return {
    isBlockLocal: block !== undefined,
    isMeant: (row) => {
      if (row.file_path !== defineIn) return !block;
      const at = source.offsetOf(
        Number(row.line_start),
        Number(row.column_start),
      );
      const has = (range: TextRange) => range.start <= at && at < range.end;
      return (!block || has(block)) && !shadowed.some(has);
    },
  };
}

function isModule(signature: string | null): boolean {
  return /^(declare )?module ["']/.test(signature ?? "");
}

/** `declare module "./a" { interface T {} }` follows only when `./a` declares `T` too. */
function foreignModuleProblem(
  targets: readonly TargetSymbol[],
  exports: RenameExports,
  { resolve }: ModuleLookup,
): string | undefined {
  for (const target of targets) {
    if (!isModule(target.module_signature)) continue;
    const name = /["'](.*)["']/.exec(target.module_signature ?? "")?.[1];
    const file = resolve(target.file_path, name)?.file;
    if (!file || !exports.publishes(file)) {
      return `${place(target)} is declared inside ${target.module_signature}. Rename the original declaration, with --define-in and its file.`;
    }
  }
  return undefined;
}

/** Symbols whose uses codemap can't follow, so a rename would be incomplete. */
function unsupportedTargetProblem(
  targets: readonly TargetSymbol[],
  sourceOf: (file: string) => RenameSource | undefined,
): string | undefined {
  const names = targets.filter(
    (target) => !MEMBER_KINDS.has(target.kind) && !isModule(target.signature),
  );
  const [first] = targets;
  if (names.length === 0 && first) {
    return isModule(first.signature)
      ? `${place(first)} is the name of a module, not a symbol.`
      : `${place(first)} is a ${first.kind} of ${first.parent_name ?? "a class"}. codemap can't find every use of a class member, so it does not rename it.`;
  }
  for (const target of names) {
    if (target.kind === "namespace" && target.name === "JSX") {
      return `${place(target)} is the JSX namespace. TypeScript looks it up by this name.`;
    }
    if (
      target.scope_kind === "namespace" &&
      target.is_exported === 1 &&
      !isModule(target.module_signature)
    ) {
      return `${place(target)} is a member of namespace ${target.parent_name ?? ""}. codemap can't find every use of it, so it does not rename it.`;
    }
    const special = sourceOf(target.file_path)?.declarationContext(
      target.line_start,
      target.name_column_start,
    );
    if (special === "parameter-property") {
      return `${place(target)} is a constructor parameter that is also a class property. codemap can't find every use of a class member, so it does not rename it.`;
    }
    if (special === "global") {
      return `${place(target)} is a global declaration. codemap can't find every use of it, so it does not rename it.`;
    }
  }
  return undefined;
}

/** Every declaration of a merged interface or class must use the same type parameters. */
function mergedTypeParameterProblem(
  db: CodemapDatabase,
  targets: readonly TargetSymbol[],
): string | undefined {
  const declarationsOf = db.query<{
    file_path: string;
    module_signature: string | null;
  }>(
    `SELECT s.file_path, ${MODULE_SIGNATURE_SQL} AS module_signature
     FROM symbols s
     LEFT JOIN scopes sc
       ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
     WHERE s.name = ? AND s.kind IN ('interface', 'class')`,
  );
  for (const target of targets) {
    if (target.kind !== "type-param" || !target.parent_name) continue;
    if (!/^(interface|class)$/.test(target.scope_kind ?? "")) continue;
    const declarations = declarationsOf.all(target.parent_name);
    const inFile = declarations.filter(
      (at) => at.file_path === target.file_path,
    );
    const isExtended = declarations.some((at) => isModule(at.module_signature));
    if (inFile.length > 1 || (isExtended && declarations.length > 1)) {
      return `${place(target)} is a type parameter of ${target.parent_name}, which has more than one declaration. All of them must use the same names.`;
    }
  }
  return undefined;
}

interface ScopedName {
  line_start: number;
  scope_local_id: number;
  kind: string;
}

/** Whether a symbol or a reference of this kind names a value, a type or both. */
function spacesOf(kind: string): readonly ("value" | "type")[] {
  if (["class", "enum", "namespace"].includes(kind)) return ["value", "type"];
  return ["interface", "type", "type-param"].includes(kind)
    ? ["type"]
    : ["value"];
}

interface CollisionContext {
  db: CodemapDatabase;
  request: RenameRequest;
  /** Whether something of this kind can clash with the renamed symbol. */
  clashes: (named: { kind: string }) => boolean;
}

const DECLARATIONS_SQL = `SELECT name_line AS line_start, scope_local_id, kind, name_column_start
  FROM symbols WHERE file_path = ? AND name = ?
    AND kind NOT IN ('method', 'property', 'getter', 'setter')`;

/** Where `newName` already means something else for one of the edited names. */
function collisionProblem(
  { db, request: { oldName, newName }, clashes }: CollisionContext,
  targets: readonly TargetSymbol[],
  rows: readonly RenameRow[],
): string | undefined {
  const importsOld = db.query<{ is_type_only: number }>(
    `SELECT is_type_only FROM import_specifiers WHERE file_path = ? AND kind = 'named'
     AND imported_name = ? AND local_name = imported_name`,
  );
  const imports = db.query<{ line_start: number }>(
    "SELECT line AS line_start FROM import_specifiers WHERE file_path = ? AND local_name = ?",
  );
  const declarations = db.query<ScopedName>(DECLARATIONS_SQL);
  const uses = db.query<
    ScopedName & {
      unindexed_scope_local_id: number | null;
      resolved_symbol_id: number | null;
    }
  >(
    `SELECT r.line_start, r.scope_local_id, r.kind, r.unindexed_scope_local_id,
            b.resolved_symbol_id
     FROM "references" r LEFT JOIN bindings b ON b.reference_id = r.id
     WHERE r.file_path = ? AND r.name = ? AND r.kind != 'member'`,
  );
  const renamedIds = new Set(targets.map((target) => target.id));
  const scopes = db.query<{ local_id: number; parent_local_id: number | null }>(
    "SELECT local_id, parent_local_id FROM scopes WHERE file_path = ?",
  );
  const importEdits = new Set(
    rows
      .filter((row) => String(row.location_kind).endsWith("import_specifier"))
      .map((row) => row.file_path),
  );

  for (const file of new Set(rows.map((row) => row.file_path))) {
    const homes = new Set(
      targets
        .filter((target) => target.file_path === file)
        .map((target) => target.scope_local_id),
    );
    const edited = importEdits.has(file)
      ? importsOld.get(file, oldName)
      : undefined;
    if (edited) homes.add(0);
    // A plain import takes the name for values too, even when it is a type.
    const inTheWay = edited?.is_type_only === 0 ? () => true : clashes;
    if (homes.size === 0) continue;

    const taken = declarations.all(file, newName).filter(inTheWay);
    const newUses = uses.all(file, newName).filter(inTheWay);
    const imported = homes.has(0) ? imports.get(file, newName) : null;
    if (imported) return `${file}:${imported.line_start}`;
    if (taken.length === 0 && newUses.length === 0) continue;

    const parents = new Map(
      scopes.all(file).map((scope) => [scope.local_id, scope.parent_local_id]),
    );
    const pathToHome = (scope: number, home: number): number[] | undefined => {
      const path: number[] = [];
      for (
        let current: number | null | undefined = scope;
        current !== null && current !== undefined;
        current = parents.get(current)
      ) {
        if (current === home) return path;
        path.push(current);
      }
      return undefined;
    };
    const takenScopes = new Map(
      taken.map((name) => [name.scope_local_id, name.line_start]),
    );
    const hiddenScopes = new Map(
      newUses
        .filter((use) => use.unindexed_scope_local_id !== null)
        .toReversed()
        .map((use) => [use.scope_local_id, use.line_start]),
    );
    const oldUses = uses
      .all(file, oldName)
      .filter(inTheWay)
      .filter(({ resolved_symbol_id: id, unindexed_scope_local_id: hidden }) =>
        id === null ? hidden === null : renamedIds.has(id),
      );

    for (const home of homes) {
      const sameScope = takenScopes.get(home);
      if (sameScope !== undefined) return `${file}:${sameScope}`;
      for (const use of newUses) {
        if (use.unindexed_scope_local_id !== null) continue;
        const path = pathToHome(use.scope_local_id, home);
        if (path && !path.some((scope) => takenScopes.has(scope))) {
          return `${file}:${use.line_start}`;
        }
      }
      for (const use of oldUses) {
        const path = pathToHome(use.scope_local_id, home);
        if (!path) continue;
        const line =
          hiddenScopes.get(use.scope_local_id) ??
          path.map((scope) => takenScopes.get(scope)).find((at) => at);
        if (line !== undefined) return `${file}:${line}`;
      }
    }
  }
  return undefined;
}

function exportCollision(
  { db, request: { oldName, newName }, clashes }: CollisionContext,
  { definitionFiles, publishes, exportOf }: RenameExports,
): string | undefined {
  const barrels = db
    .query<{ from_file: string }>(
      "SELECT from_file FROM re_export_chains WHERE from_name = ? AND to_name = from_name",
    )
    .all(oldName);
  const declarations = db.query<ScopedName & { name_column_start: number }>(
    DECLARATIONS_SQL,
  );
  /** `export const total` beside `export type sum`: one name can be both. */
  const isOtherSpace = (file: string, line: number, column: number) => {
    const isDeclaration = (at: ScopedName & { name_column_start: number }) =>
      at.line_start === line && at.name_column_start === column;
    const own = exportOf(file, oldName);
    return (
      definitionFiles.has(file) &&
      own !== undefined &&
      declarations
        .all(file, oldName)
        .some(
          (at) =>
            at.line_start === own.line_start &&
            at.name_column_start === own.column_start,
        ) &&
      declarations
        .all(file, newName)
        .some((at) => isDeclaration(at) && !clashes(at))
    );
  };
  for (const file of [
    ...definitionFiles,
    ...barrels.map((barrel) => barrel.from_file),
  ]) {
    if (!publishes(file)) continue;
    const taken = exportOf(file, newName);
    if (
      taken &&
      !isOtherSpace(taken.file, taken.line_start, taken.column_start)
    ) {
      return `${taken.file}:${taken.line_start}`;
    }
  }
  return undefined;
}

/** TypeScript files without imports and exports share one global scope. */
function scriptCollision({
  db,
  request: { newName },
  clashes,
  definitionFiles,
  sourceOf,
}: CollisionContext & {
  definitionFiles: ReadonlySet<string>;
  sourceOf: (file: string) => RenameSource | undefined;
}) {
  const hasRows = db.query(
    `SELECT 1 FROM imports WHERE file_path = ?
     UNION ALL SELECT 1 FROM exports WHERE file_path = ?`,
  );
  const isScript = (file: string) => {
    if (!/\.[cm]?tsx?$/.test(file) || hasRows.get(file, file)) return false;
    const source = sourceOf(file);
    return !source || !isModuleSource(source);
  };
  if (![...definitionFiles].some(isScript)) return undefined;
  const taken = db
    .query<ScopedName & { file_path: string }>(
      `SELECT file_path, name_line AS line_start, scope_local_id, kind
       FROM symbols
       WHERE name = ? AND scope_local_id = 0
         AND kind NOT IN ('method', 'property', 'getter', 'setter')`,
    )
    .all(newName)
    .find((at) => clashes(at) && isScript(at.file_path));
  return taken && place(taken);
}

/** Refuse a rename that would break code or that codemap can't follow. */
export function checkRename(
  db: CodemapDatabase,
  request: RenameRequest,
  rows: readonly RenameRow[],
  context: {
    lookup: ModuleLookup;
    brokenFiles: readonly string[];
    sourceOf: (file: string) => RenameSource | undefined;
  },
): RenameCheck {
  const refuse = (message: string): RenameCheck => ({
    refusal: `codemap rename: ${message}`,
  });
  if (request.oldName === "this") return refuse('"this" is not a name.');
  const nameProblem = newNameProblem(request);
  if (nameProblem) return refuse(nameProblem);

  if (request.defineLine !== null && request.defineIn === null) {
    return refuse("--define-line needs --define-in with the file.");
  }
  const matched = findTargets(db, request, request.kind);
  const meant = meantDefinition(
    db,
    request,
    matched,
    request.defineIn === null ? undefined : context.sourceOf(request.defineIn),
  );
  if ("problem" in meant) return refuse(meant.problem);
  const targets = withNeighbours(
    db,
    request,
    matched,
    (target) =>
      context
        .sourceOf(target.file_path)
        ?.blockOf(target.line_start, target.name_column_start)?.start,
  );
  if (targets.length === 0) {
    return refuse(missingTargetProblem(db, request, context.brokenFiles));
  }
  const problem =
    brokenFileProblem(
      db,
      targets.map((target) => target.file_path),
    ) ??
    unsupportedTargetProblem(targets, context.sourceOf) ??
    mergedTypeParameterProblem(db, targets);
  if (problem) return refuse(problem);

  if (
    TYPE_NAMES.has(request.newName) &&
    targets.some((target) => TYPE_KINDS.has(target.kind))
  ) {
    return refuse(`"${request.newName}" is a reserved word for types.`);
  }

  const renamed = targets.filter((target) => !MEMBER_KINDS.has(target.kind));
  const definitionFiles = new Set(
    renamed
      .filter((target) => target.scope_local_id === 0 && !meant.isBlockLocal)
      .map((target) => target.file_path),
  );
  const exports = loadRenameExports(
    db,
    request.oldName,
    definitionFiles,
    context.lookup,
  );
  const foreign = foreignModuleProblem(renamed, exports, context.lookup);
  if (foreign) return refuse(foreign);

  const spaces = new Set(renamed.flatMap((target) => spacesOf(target.kind)));
  const collision: CollisionContext = {
    db,
    request,
    clashes: ({ kind }) => spacesOf(kind).some((space) => spaces.has(space)),
  };
  const taken =
    exportCollision(collision, exports) ??
    scriptCollision({
      ...collision,
      definitionFiles,
      sourceOf: context.sourceOf,
    }) ??
    collisionProblem(collision, renamed, rows.filter(meant.isMeant));
  if (taken) {
    return refuse(
      `"${request.newName}" is already used at ${taken}, so the rename would change what the code means. Choose another name.`,
    );
  }
  if (/^\p{Ll}/u.test(request.newName)) {
    const tag = db
      .query<{ file_path: string; line_start: number }>(
        `SELECT r.file_path, r.line_start FROM "references" r
         JOIN bindings b ON b.reference_id = r.id
         JOIN symbols s ON s.id = b.resolved_symbol_id
         WHERE r.name = ? AND r.kind = 'jsx' AND s.name = r.name
           AND s.file_path = COALESCE(?, s.file_path) LIMIT 1`,
      )
      .get(request.oldName, request.defineIn);
    if (tag) {
      return refuse(
        `${place(tag)} uses it as a JSX tag, and a tag that starts with a lowercase letter is an HTML element. Choose a name that starts with a capital letter.`,
      );
    }
  }
  return { exports, isMeant: meant.isMeant };
}
