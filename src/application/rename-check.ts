import type { CodemapDatabase } from "../db";
import type { ApplyInputRow } from "./apply-engine";
import { loadRenameExports } from "./rename-exports";
import type { RenameExports } from "./rename-exports";
import type { RenameSource } from "./rename-source";

export interface RenameRequest {
  oldName: string;
  newName: string;
  kind: string | null;
  includeTests: boolean;
  defineIn: string | null;
}

interface TargetSymbol {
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

export type RenameCheck = { exports: RenameExports } | { refusal: string };

const RESERVED_WORDS = new Set(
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

function findTargets(
  db: CodemapDatabase,
  request: RenameRequest,
  kind: string | null,
): TargetSymbol[] {
  return db
    .query<TargetSymbol>(
      `SELECT s.file_path, s.kind, s.line_start, s.name_column_start,
              s.signature, s.parent_name, s.scope_local_id, s.is_exported,
              sc.kind AS scope_kind,
              (SELECT m.signature FROM symbols m
               WHERE m.file_path = s.file_path AND m.kind = 'namespace'
                 AND m.name = sc.owner_symbol_name AND m.line_start = sc.line_start
              ) AS module_signature
       FROM symbols s
       LEFT JOIN scopes sc
         ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
       WHERE s.name = ?
         AND s.file_path = COALESCE(?, s.file_path)
         AND s.kind = COALESCE(?, s.kind)
         AND (? OR (s.file_path NOT LIKE '%test.%' AND s.file_path NOT LIKE '%spec.%'))
       ORDER BY s.file_path, s.line_start`,
    )
    .all(request.oldName, request.defineIn, kind, request.includeTests ? 1 : 0);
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
  const { oldName, defineIn, kind } = request;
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
  const where = defineIn === null ? "" : ` in ${defineIn}`;
  const other = kind === null ? undefined : findTargets(db, request, null)[0];
  if (other) {
    return `no ${kind} named "${oldName}"${where}. ${place(other)} has a ${other.kind} with that name.`;
  }
  return `no symbol named "${oldName}"${where}.${broken ? ` ${broken}` : ""}`;
}

/** Symbols whose uses codemap can't follow, so a rename would be incomplete. */
function unsupportedTargetProblem(
  targets: readonly TargetSymbol[],
  sourceOf: (file: string) => RenameSource | undefined,
): string | undefined {
  const isModule = (signature: string | null) =>
    /^(declare )?module ["']/.test(signature ?? "");
  const names = targets.filter(
    (target) => !MEMBER_KINDS.has(target.kind) && !isModule(target.signature),
  );
  const [first] = targets;
  if (names.length === 0 && first) {
    return isModule(first.signature)
      ? `${place(first)} is the name of a module, not a symbol.`
      : `${place(first)} is a ${first.kind} of ${first.parent_name ?? "a class"}. codemap can't find every use of a class member, so it does not rename it.`;
  }
  const outside = names.filter((name) => isModule(name.module_signature));
  if (outside.length === names.length && outside[0]) {
    return `${place(outside[0])} is declared inside ${outside[0].module_signature}. Rename the original declaration.`;
  }
  for (const target of names) {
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

interface ScopedName {
  line_start: number;
  scope_local_id: number;
}

/** Where `newName` already means something else for one of the edited names. */
function collisionProblem(
  db: CodemapDatabase,
  { oldName, newName }: RenameRequest,
  targets: readonly TargetSymbol[],
  editedFiles: readonly string[],
): string | undefined {
  const importsOld = db.query(
    `SELECT 1 FROM import_specifiers WHERE file_path = ? AND kind = 'named'
     AND imported_name = ? AND local_name = imported_name`,
  );
  const imports = db.query<{ line_start: number }>(
    "SELECT line AS line_start FROM import_specifiers WHERE file_path = ? AND local_name = ?",
  );
  const declarations = db.query<ScopedName>(
    `SELECT line_start, scope_local_id FROM symbols
     WHERE file_path = ? AND name = ?
       AND kind NOT IN ('method', 'property', 'getter', 'setter')`,
  );
  const uses = db.query<
    ScopedName & { unindexed_scope_local_id: number | null }
  >(
    `SELECT line_start, scope_local_id, unindexed_scope_local_id
     FROM "references" WHERE file_path = ? AND name = ? AND kind != 'member'`,
  );
  const scopes = db.query<{ local_id: number; parent_local_id: number | null }>(
    "SELECT local_id, parent_local_id FROM scopes WHERE file_path = ?",
  );

  for (const file of editedFiles) {
    const homes = new Set(
      targets
        .filter((target) => target.file_path === file)
        .map((target) => target.scope_local_id),
    );
    if (importsOld.get(file, oldName)) homes.add(0);
    if (homes.size === 0) continue;

    const taken = declarations.all(file, newName);
    const newUses = uses.all(file, newName);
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
    const oldUses = uses.all(file, oldName);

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
  db: CodemapDatabase,
  { oldName, newName }: RenameRequest,
  exports: RenameExports,
  definitionFiles: ReadonlySet<string>,
): string | undefined {
  const barrels = db
    .query<{ from_file: string }>(
      "SELECT from_file FROM re_export_chains WHERE from_name = ? AND to_name = from_name",
    )
    .all(oldName);
  for (const file of [
    ...definitionFiles,
    ...barrels.map((barrel) => barrel.from_file),
  ]) {
    const taken = exports.publishes(file)
      ? exports.exportPlace(file, newName)
      : undefined;
    if (taken) return taken;
  }
  return undefined;
}

/** Refuse a rename that would break code or that codemap can't follow. */
export function checkRename(
  db: CodemapDatabase,
  request: RenameRequest,
  rows: readonly Pick<ApplyInputRow, "file_path">[],
  context: {
    brokenFiles: readonly string[];
    sourceOf: (file: string) => RenameSource | undefined;
  },
): RenameCheck {
  const refuse = (message: string): RenameCheck => ({
    refusal: `codemap rename: ${message}`,
  });
  const nameProblem = newNameProblem(request);
  if (nameProblem) return refuse(nameProblem);

  const targets = findTargets(db, request, request.kind);
  if (targets.length === 0) {
    return refuse(missingTargetProblem(db, request, context.brokenFiles));
  }
  const problem =
    brokenFileProblem(
      db,
      targets.map((target) => target.file_path),
    ) ?? unsupportedTargetProblem(targets, context.sourceOf);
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
      .filter((target) => target.scope_local_id === 0)
      .map((target) => target.file_path),
  );
  const exports = loadRenameExports(db, request.oldName, definitionFiles);
  const taken =
    exportCollision(db, request, exports, definitionFiles) ??
    collisionProblem(db, request, renamed, [
      ...new Set(rows.map((row) => row.file_path)),
    ]);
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
  return { exports };
}
