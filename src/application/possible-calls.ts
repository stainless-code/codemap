import type { CodemapDatabase } from "../db";
import { findCallsThroughKeys, KNOWN_KEY_SQL } from "./calls-through-keys";
import { placeOf } from "./impact-notes";
import { findModuleObjectUses } from "./module-object-uses";
import type { NamedUse, Use } from "./module-object-uses";
import { NOT_CLOSING_TAG_SQL, NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";
import { findTestFiles } from "./test-files";
import { findCallsThroughUnnamedInterfaces } from "./unnamed-interfaces";
import type { StepCall } from "./unnamed-interfaces";

const MAX_PLACES = 10;
const MAX_CHARS_OF_MORE_PLACES = 4500;
const MAX_NAMES = 3;
const MAX_FUNCTIONS = 3;
const MAX_COUNTED_USES = 100;
const FEW_USES = 5;

export interface WalkStep {
  ids: number[];
  is_target: boolean;
  name: string;
  holder?: string | undefined;
  file_path: string;
  is_in_namespace: boolean;
  may_replace_others: boolean;
}

export interface PossibleCallPlace {
  caller_name: string;
  callee_name: string;
  file_path: string;
  line_start: number;
  calls: number;
  may_call: string[];
}

export interface PossibleCalls {
  total: number;
  direct: number;
  places: PossibleCallPlace[];
  more_places?: string[];
}

interface PassedOn {
  name: string;
  first_use: string;
  uses: number;
  only_tests?: true;
}

interface ModulePassedOn {
  name: string;
  uses: number;
  places: string[];
  more_uses?: number;
  only_tests?: true;
}

export type UseWithoutCall = Omit<NamedUse, "id">;

export interface NotChecked {
  same_name?: { name: string; uses: number; more_uses?: true }[];
  more_same_name?: number;
  passed_on?: PassedOn[];
  more_passed_on?: number;
  module_passed_on?: ModulePassedOn[];
  more_module_passed_on?: number;
  creators?: { name: string; file_path: string; line_start: number }[];
  more_creators?: number;
  own_versions?: {
    name: string;
    file_path: string;
    line_start: number;
    calls: number;
    first_call: string;
  }[];
  more_own_versions?: number;
  in_components?: { name: string; first_import: string; files: number }[];
  more_in_components?: number;
}

export type UnknownBareCalls = Map<
  number,
  { name: string; isFromObject: boolean }
>;

export interface OpenCalls {
  steps: readonly WalkStep[];
  namedBaseMembers: ReadonlySet<number>;
  otherVariables: ReadonlySet<number>;
  unknownBareCalls: UnknownBareCalls;
  isCaller: (
    call: Pick<PlaceRow, "file_path" | "caller_name" | "caller_symbol_id">,
  ) => boolean;
  creators: NonNullable<NotChecked["creators"]>;
  ownVersions: NonNullable<NotChecked["own_versions"]>;
}

interface FindPossibleCallsOptions {
  isListCut: boolean;
}

export const CALLS_ON_UNKNOWN_CLASS_SQL = `
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = wanted.value AND r.kind = 'member'
  CROSS JOIN calls c ON c.file_path = r.file_path
    AND c.line_start = r.line_start AND c.column_start = r.column_start
    AND c.callee_symbol_id IS NULL AND c.provenance = 'ast'`;

const PASSED_ON_SQL = `
  WITH steps AS MATERIALIZED (SELECT key, value FROM json_each(?))
  SELECT step.key AS step, r.file_path, r.line_start, r.kind = 'jsx' AS is_jsx,
         MIN(r.column_start) AS column_start, r.name, id.value AS symbol_id
  FROM steps step
  CROSS JOIN json_each(step.value, '$.ids') id
  CROSS JOIN bindings b ON b.resolved_symbol_id = id.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.kind IN ('value', 'jsx') AND r.is_write = 0
    AND NOT EXISTS (
      SELECT 1 FROM calls c
      WHERE c.file_path = r.file_path AND c.line_start = r.line_start
        AND c.column_start = r.column_start)
    AND NOT EXISTS (
      SELECT 1 FROM type_heritage h
      WHERE h.base_symbol_id = id.value AND h.child_file_path = r.file_path
        AND h.child_line_start = r.line_start)
    AND NOT EXISTS (
      SELECT 1 FROM symbols own
      CROSS JOIN "references" m ON m.file_path = own.file_path
        AND m.line_start = r.line_start AND m.column_start = r.column_end + 1
        AND m.kind = 'member' AND m.is_write = 1
      WHERE own.id = id.value AND own.file_path = r.file_path)
    AND ${NOT_IMPORT_OR_EXPORT_SQL}
    AND ${NOT_CLOSING_TAG_SQL}
  GROUP BY step.key, r.file_path, r.line_start, id.value
  UNION ALL
  -- \`exports.save = function () {}\`: an import of it isn't followed.
  SELECT step.key, s.file_path, s.name_line, 0, s.name_column_start, s.name, s.id
  FROM steps step
  CROSS JOIN json_each(step.value, '$.unnamed_ids') id
  CROSS JOIN symbols s ON s.id = id.value
  CROSS JOIN "references" e ON e.file_path = s.file_path AND e.line_start = s.name_line
    AND e.column_end + 1 = s.name_column_start AND e.name = 'exports'
  ORDER BY 1, 2, 3`;

const CALLED_REFERENCES_SQL = `
  SELECT r.id, c.id AS call_id, c.callee_symbol_id
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.id = wanted.value
  CROSS JOIN calls c ON c.file_path = r.file_path AND c.line_start = r.line_start
    AND c.column_start = r.column_start`;

const OBJECTS_AROUND_SQL = `
  SELECT step.value ->> 'step' AS step, object.id
  FROM json_each(?) step
  CROSS JOIN json_each(step.value, '$.ids') id
  CROSS JOIN symbols s ON s.id = id.value
  CROSS JOIN symbols object ON object.file_path = s.file_path
    AND object.kind IN ('const', 'let', 'var', 'namespace')
    AND object.line_start <= s.line_start AND object.line_end >= s.line_end`;

const isBeforeMemberSql = (reference: string): string => `EXISTS (
      SELECT 1 FROM "references" m
      WHERE m.file_path = ${reference}.file_path AND m.line_start = ${reference}.line_start
        AND m.column_start = ${reference}.column_end + 1 AND m.kind = 'member')`;

const READ_AS_LIST_SQL = `
  WITH uses(object, reference_id) AS (
    SELECT value, b.reference_id
    FROM json_each(?) CROSS JOIN bindings b ON b.resolved_symbol_id = value
    UNION
    SELECT value ->> 'symbol_id', value ->> 'id' FROM json_each(?)
  )
  SELECT DISTINCT u.object, r.file_path, r.line_start
  FROM uses u
  CROSS JOIN "references" r ON r.id = u.reference_id AND r.is_write = 0
  CROSS JOIN calls c ON c.file_path = r.file_path
    AND c.callee_name IN ('Object.assign', 'Object.entries', 'Object.values')
    AND (c.line_start, c.column_start) < (r.line_start, r.column_start)
  WHERE NOT ${isBeforeMemberSql("r")}
    AND NOT EXISTS (
      SELECT 1 FROM "references" earlier
      WHERE earlier.file_path = r.file_path AND earlier.kind != 'type'
        AND earlier.line_start BETWEEN c.line_start AND r.line_start
        AND (earlier.line_start, earlier.column_start) > (c.line_start, c.column_start)
        AND (earlier.line_start, earlier.column_start) < (r.line_start, r.column_start)
        AND NOT ${isBeforeMemberSql("earlier")})`;

const LINES_OF_CALLS_SQL = `
  SELECT DISTINCT c.callee_symbol_id AS symbol_id, c.file_path, c.line_start
  FROM json_each(?) wanted CROSS JOIN calls c ON c.callee_symbol_id = wanted.value`;

const IMPORTED_IN_COMPONENTS_SQL = `
  WITH wanted AS MATERIALIZED (SELECT key AS step, value FROM json_each(?)),
  files(file_path) AS (SELECT DISTINCT value ->> 'file_path' FROM wanted),
  offered(file_path, module) AS (
    SELECT file_path, file_path FROM files
    UNION
    SELECT r.to_file, r.from_file
    FROM files f CROSS JOIN re_export_chains r ON r.to_file = f.file_path
  ),
  loaded(module) AS MATERIALIZED (
    SELECT o.module
    FROM (SELECT DISTINCT module FROM offered) o
    WHERE EXISTS (
      SELECT 1 FROM imports i
      CROSS JOIN import_only_files f ON f.path = i.file_path
      WHERE i.resolved_path = o.module)
  ),
  steps AS MATERIALIZED (
    SELECT step, value FROM wanted
    WHERE value ->> 'file_path' IN (
      SELECT o.file_path FROM offered o WHERE o.module IN (SELECT module FROM loaded))
  ),
  imported(step, symbol_id) AS (
    SELECT step, id.value
    FROM steps CROSS JOIN json_each(steps.value, '$.ids') id
    WHERE steps.value ->> 'holder' IS NULL
    UNION
    SELECT step, s.id
    FROM steps CROSS JOIN symbols s ON s.name = steps.value ->> 'holder'
      AND s.file_path = steps.value ->> 'file_path' AND s.scope_local_id = 0
  ),
  uses AS MATERIALIZED (
    SELECT i.step, u.file_path, u.line_start
    FROM imported i CROSS JOIN import_only_uses u ON u.symbol_id = i.symbol_id
  )
  SELECT step, file_path, MIN(line_start) AS line_start
  FROM uses
  GROUP BY step, file_path
  ORDER BY step, file_path`;

const IS_OF_REPLACEABLE_MEMBER_SQL = `EXISTS (
          SELECT 1 FROM symbols m
          CROSS JOIN symbols own ON own.name = m.parent_name
            AND own.file_path = m.file_path AND own.class_scope_id = m.class_scope_id
          WHERE m.id = c.callee_symbol_id AND (own.kind = 'interface' OR EXISTS (
            SELECT 1 FROM type_heritage h WHERE h.base_symbol_id = own.id)))`;

const USES_OF_NAME_SQL = `
  SELECT wanted.key AS name, (
    SELECT json_group_array(call_id) FROM (
      SELECT c.id AS call_id FROM "references" r
      LEFT JOIN calls c ON c.file_path = r.file_path
        AND c.line_start = r.line_start AND c.column_start = r.column_start
      WHERE r.name = wanted.key AND r.kind = 'member' AND r.is_write = 0
        AND (c.callee_symbol_id IS NULL
          OR wanted.value AND ${IS_OF_REPLACEABLE_MEMBER_SQL})
        AND (c.id IS NOT NULL OR r.id NOT IN (SELECT value FROM json_each(?)))
      LIMIT ${MAX_COUNTED_USES + 1}
    )
  ) AS call_ids
  FROM json_each(?) wanted`;

const CALLS_THROUGH_OPEN_KEYS_SQL = `
  WITH steps(id, file_path) AS MATERIALIZED (
    SELECT value ->> 'step', value ->> 'file_path' FROM json_each(?)
  ),
  key_calls(id, file_path) AS MATERIALIZED (
    SELECT c.id, c.file_path FROM calls c
    WHERE c.callee_resolution_kind = 'key' AND ${KNOWN_KEY_SQL} IS NULL
      AND (c.receiver_symbol_id IS NULL OR EXISTS (
        SELECT 1 FROM symbols object
        WHERE object.id = c.receiver_symbol_id
          AND json_type(object.value_type) = 'array'))
  ),
  open_keys(call_id, module) AS MATERIALIZED (
    SELECT id, file_path FROM key_calls
    UNION
    SELECT c.id, d.to_path
    FROM key_calls c CROSS JOIN dependencies d ON d.from_path = c.file_path
  ),
  offered(file_path, module) AS MATERIALIZED (
    SELECT file_path, file_path FROM steps
    UNION
    SELECT r.to_file, r.from_file
    FROM (SELECT DISTINCT file_path FROM steps) s
    CROSS JOIN re_export_chains r ON r.to_file = s.file_path
    WHERE EXISTS (SELECT 1 FROM key_calls)
  )
  SELECT s.id AS step, k.call_id
  FROM steps s
  CROSS JOIN offered o ON o.file_path = s.file_path
  CROSS JOIN open_keys k ON k.module = o.module
  GROUP BY s.id, k.call_id`;

const PLACES_SQL = `
  WITH RECURSIVE
  params(holders, steps, passed_on, calls, found_calls) AS MATERIALIZED (SELECT ?, ?, ?, ?, ?),
  holders(id, name, file_path, is_class, is_in_objects) AS MATERIALIZED (
    SELECT key, value ->> 'name', value ->> 'file_path', value ->> 'is_class',
           value ->> 'is_in_objects'
    FROM params CROSS JOIN json_each(params.holders)
  ),
  steps(id, name, holder, is_in_objects, has_few_uses, is_listed, may_replace_others) AS MATERIALIZED (
    SELECT key, value ->> 'name', value ->> 'holder', h.is_in_objects,
           value ->> 'has_few_uses', value ->> 'is_listed', value ->> 'may_replace_others'
    FROM params CROSS JOIN json_each(params.steps) CROSS JOIN holders h ON h.id = value ->> 'holder'
  ),
  owners(holder, name, file_path) AS (
    SELECT id, name, file_path FROM holders
    UNION
    SELECT o.holder, h.child_name, h.child_file_path
    FROM owners o
    CROSS JOIN holders own ON own.id = o.holder AND own.is_class
    CROSS JOIN type_heritage h
      ON h.base_simple_name = o.name AND h.base_file_path = o.file_path
  ),
  modules(holder, file_path) AS MATERIALIZED (
    SELECT holder, file_path FROM owners
    UNION
    SELECT o.holder, r.from_file
    FROM owners o
    CROSS JOIN re_export_chains r ON r.to_file = o.file_path AND r.to_name = o.name
  ),
  candidates(step, call_id, file_path, object) AS MATERIALIZED (
    SELECT s.id, c.id, c.file_path,
           rtrim(substr(c.callee_name, 1, instr(c.callee_name, '.') - 1), '()')
    FROM params CROSS JOIN json_each(params.calls) named
    CROSS JOIN steps s ON s.name = named.key
    CROSS JOIN json_each(named.value) call
    CROSS JOIN calls c ON c.id = call.value
      AND (c.callee_symbol_id IS NULL OR s.may_replace_others
        OR instr(c.callee_name, '.') = 0)
  ),
  asked(holder, file_path) AS MATERIALIZED (
    SELECT s.holder, a.file_path
    FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
    UNION
    SELECT s.holder, i.resolved_path
    FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
    CROSS JOIN import_specifiers p ON p.local_name = a.object
      AND p.file_path = a.file_path AND p.is_type_only = 0
    CROSS JOIN imports i ON i.id = p.import_id
  ),
  knows(holder, file_path) AS MATERIALIZED (
    SELECT m.holder, d.file_path
    FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
    UNION
    SELECT m.holder, i.file_path
    FROM modules m
    CROSS JOIN holders h ON h.id = m.holder
    CROSS JOIN imports i ON i.resolved_path = m.file_path
    WHERE h.is_in_objects OR i.kind = 'require' OR EXISTS (
      SELECT 1 FROM import_specifiers p
      WHERE p.import_id = i.id AND p.kind = 'namespace')
    UNION
    SELECT m.holder, p.file_path
    FROM modules m
    CROSS JOIN dependencies d ON d.to_path = m.file_path
    CROSS JOIN exports e ON e.file_path = d.from_path AND e.is_re_export = 1
      AND e.re_export_resolved_path = m.file_path
      AND e.re_export_imported_name IS NULL AND e.name != '*'
    CROSS JOIN import_specifiers p ON p.imported_name = e.name
    UNION
    SELECT o.holder, p.file_path
    FROM owners o
    CROSS JOIN holders h ON h.id = o.holder AND h.is_in_objects
    CROSS JOIN import_specifiers p ON p.imported_name = o.name
    WHERE o.holder IN (SELECT holder FROM steps WHERE NOT is_listed)
    UNION
    SELECT a.holder, a.file_path
    FROM asked a
    CROSS JOIN owners o ON o.holder = a.holder
    CROSS JOIN import_specifiers p ON p.imported_name = o.name AND p.file_path = a.file_path
    UNION
    SELECT o.holder, o.file_path
    FROM owners o CROSS JOIN holders h ON h.id = o.holder AND h.is_in_objects
    UNION
    SELECT h.id, d.file_path
    FROM holders h CROSS JOIN (
      SELECT DISTINCT file_path FROM dynamic_imports WHERE source_kind IN ('template', 'expression')) d
    WHERE NOT h.is_class AND EXISTS (
      SELECT 1 FROM exports e WHERE e.file_path = h.file_path AND e.name = h.name)
    UNION
    SELECT value ->> 'holder', value ->> 'file_path' FROM params CROSS JOIN json_each(params.passed_on)
    UNION
    SELECT value ->> 'holder', i.file_path
    FROM params CROSS JOIN json_each(params.passed_on) CROSS JOIN imports i ON i.resolved_path = value ->> 'file_path'
  ),
  possible(step, call_id) AS (
    SELECT value ->> 'step', value ->> 'call_id'
    FROM params CROSS JOIN json_each(params.found_calls)
    UNION
    SELECT a.step, a.call_id
    FROM candidates a CROSS JOIN steps s ON s.id = a.step AND s.has_few_uses
    UNION
    SELECT a.step, a.call_id
    FROM candidates a
    CROSS JOIN steps s ON s.id = a.step
    CROSS JOIN knows k ON k.holder = s.holder AND k.file_path = a.file_path
    UNION
    SELECT a.step, a.call_id
    FROM candidates a
    CROSS JOIN steps s ON s.id = a.step AND s.is_in_objects
    CROSS JOIN import_specifiers p ON p.local_name = a.object
      AND p.file_path = a.file_path AND p.is_type_only = 0
    CROSS JOIN imports i ON i.id = p.import_id
    CROSS JOIN knows k ON k.holder = s.holder AND k.file_path = i.resolved_path
    UNION
    SELECT s.id, c.id
    FROM steps s
    CROSS JOIN knows k ON k.holder = s.holder
    CROSS JOIN "references" r
      ON r.name = s.name AND r.file_path = k.file_path AND r.kind = 'member'
    CROSS JOIN calls c ON c.file_path = r.file_path
      AND c.line_start = r.line_start AND c.column_start = r.column_start
      AND c.callee_symbol_id IS NULL
    WHERE NOT s.is_listed
    UNION
    -- \`import { save as store }\` from a package that can't be followed.
    SELECT s.id, c.id
    FROM steps s
    CROSS JOIN holders h ON h.id = s.holder AND NOT h.is_class
    CROSS JOIN import_specifiers p
      ON p.imported_name = s.name AND p.local_name != s.name
    CROSS JOIN calls c ON c.callee_name = p.local_name AND c.file_path = p.file_path
      AND c.callee_symbol_id IS NULL
      AND c.callee_resolution_kind IN ('imported', 're-exported')
  )
  SELECT p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name,
         MIN(c.line_start) AS line_start, COUNT(*) AS calls,
         EXISTS (SELECT 1 FROM test_suites t WHERE t.file_path = c.file_path) AS is_test
  FROM possible p CROSS JOIN calls c ON c.id = p.call_id
  GROUP BY p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name`;

const PASSED_ON_FROM_OBJECT_SQL = `
  SELECT s.name, COUNT(DISTINCT r.id) AS uses
  FROM json_each(?) wanted
  CROSS JOIN symbols s ON s.name = wanted.value AND s.signature = s.name
    AND s.kind IN ('const', 'let', 'var', 'param')
    AND s.id NOT IN (SELECT value FROM json_each(?))
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  CROSS JOIN "references" r ON r.id = b.reference_id AND r.kind = 'value' AND r.is_write = 0
  WHERE (r.line_start, r.column_start) != (s.name_line, s.name_column_start)
    AND NOT EXISTS (
      SELECT 1 FROM calls c
      WHERE c.file_path = r.file_path AND c.line_start = r.line_start
        AND c.column_start = r.column_start)
  GROUP BY s.name`;

const IS_NAME_USED_ELSEWHERE_SQL = `
  SELECT 1 FROM json_each(?) wanted
  WHERE EXISTS (
      SELECT 1 FROM "references" r WHERE r.name = wanted.value AND r.kind = 'member')
    OR EXISTS (
      SELECT 1 FROM import_specifiers p
      WHERE p.imported_name = wanted.value AND p.local_name != p.imported_name)
  LIMIT 1`;

interface PlaceRow {
  step: number;
  file_path: string;
  caller_name: string;
  caller_symbol_id: number | null;
  callee_name: string;
  line_start: number;
  calls: number;
  is_test: number;
}

interface StepUse {
  step: number;
  file_path: string;
  line_start: number;
}

type StepUseWithoutCall = StepUse & UseWithoutCall;

interface PassedOnRow extends StepUseWithoutCall {
  is_jsx: number;
}

type Rank = [
  isBehindTarget: number,
  isTest: number,
  isOtherName: number,
  usesOfName: number,
];

interface RankedCaller extends PossibleCallPlace {
  rank: Rank;
}

const isInObject = ({ holder, is_in_namespace }: WalkStep): boolean =>
  holder !== undefined || is_in_namespace;

const labelOf = ({ holder, name }: WalkStep): string =>
  holder ? `${holder}.${name}` : name;

function isNamedLikeHolder(calleeName: string, { holder }: WalkStep): boolean {
  const receiver = calleeName.split(".").at(-2)?.replace("()", "");
  return receiver?.toLowerCase() === holder?.toLowerCase();
}

export function findPossibleCalls(
  db: CodemapDatabase,
  {
    steps,
    namedBaseMembers,
    otherVariables,
    unknownBareCalls,
    isCaller,
    creators,
    ownVersions,
  }: OpenCalls,
  { isListCut }: FindPossibleCallsOptions,
): {
  possible_calls?: PossibleCalls;
  not_checked?: NotChecked;
  uses: UseWithoutCall[];
} {
  const passedOn = db.query<PassedOnRow>(PASSED_ON_SQL).all(
    JSON.stringify(
      steps.map(({ holder, ids }) => ({
        ids: holder === undefined ? ids : [],
        unnamed_ids: holder === "" ? ids : [],
      })),
    ),
  );
  const asValue = passedOn.filter(({ is_jsx }) => is_jsx === 0);
  const stepsInObjects = new Set(asValue.map(({ step }) => step));
  steps.forEach((step, index) => {
    if (isInObject(step)) stepsInObjects.add(index);
  });
  const throughModule = findUsesThroughModule(
    db,
    steps,
    ({ is_target }) => is_target || !isListCut,
    passedOn,
  );
  const usesOfName = findUsesOfNames(
    db,
    [...stepsInObjects].map((step) => steps[step]!),
    unknownBareCalls,
    throughModule.references,
  );
  const members = steps.flatMap((step, index) =>
    step.holder === undefined ? [] : [{ ...step, step: index }],
  );
  const stepsOfObjects = steps
    .map((step, index) => ({ ...step, step: index }))
    .filter(isInObject);
  const foundCalls = [
    ...findCallsThroughUnnamedInterfaces(
      db,
      members.filter(({ may_replace_others }) => !may_replace_others),
      namedBaseMembers,
    ),
    ...findCallsThroughKeys(db, stepsOfObjects),
    ...findFewCallsFromObjects(steps, usesOfName, unknownBareCalls),
    ...throughModule.openCalls,
  ];
  const rows = findPlaceRows(db, {
    steps,
    stepsInObjects,
    usesOfName,
    asValue,
    foundCalls: [
      ...foundCalls,
      ...findCallsThroughOpenKeys(db, stepsOfObjects),
    ],
  });
  for (const { step, call_id } of foundCalls) {
    const known = usesOfName.get(steps[step]!.name);
    if (known === undefined || known.calls.includes(call_id)) continue;
    known.calls.push(call_id);
    known.uses += 1;
  }
  const { possible_calls, placedCalls } = rankPlaces(
    rows,
    steps,
    usesOfName,
    isCaller,
  );
  const { ofTarget = [], ofOthers = [] } = Object.groupBy(
    [...passedOn, ...throughModule.uses],
    ({ step }) => (steps[step]!.is_target ? "ofTarget" : "ofOthers"),
  );
  const firstOf = createFirstOf(steps);
  const not_checked: NotChecked = {
    ...firstOf(
      "same_name",
      listOtherUses(
        usesOfName,
        placedCalls,
        countPassedOnFromObject(
          db,
          steps.filter(({ is_target }) => is_target),
        ),
      ),
    ),
    ...firstOf(
      "passed_on",
      groupPassedOn(db, ofOthers, steps).map(describePassedOn),
    ),
    ...firstOf(
      "module_passed_on",
      groupPassedOn(db, throughModule.unclear, steps).map(
        describeModulePassedOn,
      ),
    ),
    ...firstOf("creators", creators),
    ...firstOf("own_versions", ownVersions),
    ...firstOf("in_components", listComponents(db, steps)),
  };
  return {
    ...(possible_calls.places.length > 0 && { possible_calls }),
    ...(Object.keys(not_checked).length > 0 && { not_checked }),
    uses: [
      ...new Map(
        ofTarget
          .filter(({ symbol_id }) => !otherVariables.has(symbol_id))
          .map((use) => [placeOf(use), use]),
      ).values(),
    ],
  };
}

const createFirstOf = (steps: readonly WalkStep[]) => {
  const targetNames = new Set(
    steps.filter(({ is_target }) => is_target).map(({ name }) => name),
  );
  return <Key extends string, Item extends { name: string }>(
    key: Key,
    items: readonly Item[],
  ) => ({
    ...(items.length > 0 && {
      [key]: items
        .toSorted(
          (a, b) =>
            Number(targetNames.has(b.name)) - Number(targetNames.has(a.name)),
        )
        .slice(0, MAX_NAMES),
    }),
    ...(items.length > MAX_NAMES && {
      [`more_${key}`]: items.length - MAX_NAMES,
    }),
  });
};

function findCallsThroughOpenKeys(
  db: CodemapDatabase,
  steps: readonly (WalkStep & { step: number })[],
): StepCall[] {
  if (steps.length === 0) return [];
  return db
    .query<StepCall>(CALLS_THROUGH_OPEN_KEYS_SQL)
    .all(
      JSON.stringify(steps.map(({ step, file_path }) => ({ step, file_path }))),
    );
}

function findFewCallsFromObjects(
  steps: readonly WalkStep[],
  usesOfName: UsesOfNames,
  unknownBareCalls: UnknownBareCalls,
): StepCall[] {
  const calls = Map.groupBy(
    [...unknownBareCalls].filter(([, { isFromObject }]) => isFromObject),
    ([, { name }]) => name,
  );
  return steps.flatMap(({ name }, step) =>
    (usesOfName.get(name)?.uses ?? 0) > FEW_USES
      ? []
      : (calls.get(name) ?? []).map(([call_id]) => ({ step, call_id })),
  );
}

interface CalledReference {
  id: number | undefined;
  call_id: number;
  callee_symbol_id: number | null;
}

interface UsesThroughModule {
  uses: StepUseWithoutCall[];
  unclear: StepUse[];
  openCalls: StepCall[];
  references: number[];
}

function findUsesThroughModule(
  db: CodemapDatabase,
  steps: readonly WalkStep[],
  isAsked: (step: WalkStep) => boolean,
  knownUses: readonly StepUse[],
): UsesThroughModule {
  const stepOf = new Map(
    steps.flatMap((walkStep, step) =>
      walkStep.holder === undefined && isAsked(walkStep)
        ? walkStep.ids.map((id) => [id, step] as const)
        : [],
    ),
  );
  const symbolIds = [...stepOf.keys()];
  const objects = findObjectsAround(db, steps, isAsked);
  const all = findModuleObjectUses(db, [...symbolIds, ...objects.keys()]);
  const readAsList = findObjectsReadAsList(db, objects, all.uses);
  const isOfStep = ({ symbol_id }: Use) => stepOf.has(symbol_id);
  const found = {
    uses: all.uses.filter(isOfStep),
    unclear: all.unclear.filter(isOfStep),
  };
  if (found.uses.length + found.unclear.length + readAsList.length === 0) {
    return { uses: [], unclear: [], openCalls: [], references: [] };
  }
  const withStep = <Place extends Use>(place: Place) => ({
    ...place,
    step: stepOf.get(place.symbol_id)!,
  });
  const lineOf = ({ step, file_path, line_start }: StepUse): string =>
    `${step} ${line_start} ${file_path}`;
  const references = found.uses.flatMap(({ id }) => id ?? []);
  const callAt = new Map(
    db
      .query<CalledReference>(CALLED_REFERENCES_SQL)
      .all(JSON.stringify(references))
      .map((call) => [call.id, call]),
  );
  const calls = db
    .query<Use>(LINES_OF_CALLS_SQL)
    .all(JSON.stringify(symbolIds));
  const linesOfCalls = new Set(calls.map(withStep).map(lineOf));
  const uses = found.uses
    .filter(({ id, is_closing_tag }) => !callAt.has(id) && !is_closing_tag)
    .map(withStep)
    .filter((use) => use.id !== undefined || !linesOfCalls.has(lineOf(use)));
  const seen = new Set([
    ...linesOfCalls,
    ...[...knownUses, ...uses].map(lineOf),
  ]);
  const unclear = [...found.unclear.map(withStep), ...readAsList].filter(
    (place) => !seen.has(lineOf(place)),
  );
  const openCalls = found.uses.map(withStep).flatMap((use) => {
    const call = callAt.get(use.id);
    return call === undefined || call.callee_symbol_id === use.symbol_id
      ? []
      : { step: use.step, call_id: call.call_id };
  });
  return { uses, unclear, openCalls, references };
}

function findObjectsAround(
  db: CodemapDatabase,
  steps: readonly WalkStep[],
  isAsked: (step: WalkStep) => boolean,
): Map<number, number[]> {
  const inObjects = steps.flatMap((walkStep, step) =>
    (walkStep.holder === "" || walkStep.is_in_namespace) && isAsked(walkStep)
      ? { step, ids: walkStep.ids }
      : [],
  );
  const found = new Map<number, number[]>();
  if (inObjects.length === 0) return found;
  for (const { id, step } of db
    .query<{ id: number; step: number }>(OBJECTS_AROUND_SQL)
    .all(JSON.stringify(inObjects))) {
    found.set(id, [...(found.get(id) ?? []), step]);
  }
  return found;
}

function findObjectsReadAsList(
  db: CodemapDatabase,
  stepsOfObject: ReadonlyMap<number, readonly number[]>,
  usesThroughModule: readonly NamedUse[],
): StepUse[] {
  if (stepsOfObject.size === 0) return [];
  return db
    .query<Omit<StepUse, "step"> & { object: number }>(READ_AS_LIST_SQL)
    .all(
      JSON.stringify([...stepsOfObject.keys()]),
      JSON.stringify(
        usesThroughModule.flatMap(({ symbol_id, id }) =>
          id !== undefined && stepsOfObject.has(symbol_id)
            ? { symbol_id, id }
            : [],
        ),
      ),
    )
    .flatMap(({ object, ...place }) =>
      stepsOfObject.get(object)!.map((step) => ({ step, ...place })),
    );
}

type UsesOfNames = Map<string, { uses: number; calls: number[] }>;

function findUsesOfNames(
  db: CodemapDatabase,
  steps: readonly WalkStep[],
  unknownBareCalls: UnknownBareCalls,
  knownReferences: readonly number[],
): UsesOfNames {
  const found: UsesOfNames = new Map();
  const wanted = new Map<string, boolean>();
  for (const { name, may_replace_others } of steps) {
    wanted.set(name, may_replace_others || wanted.get(name) === true);
  }
  for (const { name, call_ids } of db
    .query<{ name: string; call_ids: string }>(USES_OF_NAME_SQL)
    .all(
      JSON.stringify(knownReferences),
      JSON.stringify(Object.fromEntries(wanted)),
    )) {
    const ids = JSON.parse(call_ids) as (number | null)[];
    found.set(name, {
      uses: ids.length,
      calls: ids.filter((id) => id !== null),
    });
  }
  for (const [id, { name, isFromObject }] of unknownBareCalls) {
    let known = found.get(name);
    if (known === undefined) {
      known = { uses: 0, calls: [] };
      found.set(name, known);
    }
    known.calls.push(id);
    if (isFromObject || wanted.has(name)) known.uses += 1;
  }
  return found;
}

function findPlaceRows(
  db: CodemapDatabase,
  open: {
    steps: readonly WalkStep[];
    stepsInObjects: ReadonlySet<number>;
    usesOfName: UsesOfNames;
    asValue: readonly PassedOnRow[];
    foundCalls: readonly StepCall[];
  },
): PlaceRow[] {
  const { steps, stepsInObjects, usesOfName, asValue, foundCalls } = open;
  const hasCalls =
    foundCalls.length > 0 ||
    [...usesOfName.values()].some(({ calls }) => calls.length > 0);
  const names = JSON.stringify(steps.map(({ name }) => name));
  if (!hasCalls && db.query(IS_NAME_USED_ELSEWHERE_SQL).get(names) == null) {
    return [];
  }
  const holderIds = new Map<string, number>();
  const holders: object[] = [];
  const stepRows = steps.map((step, index) => {
    const { holder, name, file_path, may_replace_others } = step;
    const isClass = holder !== undefined;
    const key = `${isClass} ${holder ?? name}\0${file_path}`;
    let id = holderIds.get(key);
    if (id === undefined) {
      id = holders.push({
        name: holder ?? name,
        file_path,
        is_class: Number(isClass),
        is_in_objects: Number(stepsInObjects.has(index)),
      });
      id -= 1;
      holderIds.set(key, id);
    }
    const uses = usesOfName.get(name)?.uses ?? 0;
    return {
      name,
      holder: id,
      has_few_uses: Number(stepsInObjects.has(index) && uses <= FEW_USES),
      is_listed: Number(stepsInObjects.has(index) && uses <= MAX_COUNTED_USES),
      may_replace_others: Number(may_replace_others),
    };
  });
  return db.query<PlaceRow>(PLACES_SQL).all(
    JSON.stringify(holders),
    JSON.stringify(stepRows),
    JSON.stringify(
      asValue.map(({ step, file_path }) => ({
        holder: stepRows[step]!.holder,
        file_path,
      })),
    ),
    JSON.stringify(
      Object.fromEntries(
        [...usesOfName].map(([name, { calls }]) => [name, calls]),
      ),
    ),
    JSON.stringify(foundCalls),
  );
}

function rankPlaces(
  rows: readonly PlaceRow[],
  steps: readonly WalkStep[],
  usesOfName: UsesOfNames,
  isCaller: OpenCalls["isCaller"],
): { possible_calls: PossibleCalls; placedCalls: Map<string, number> } {
  const callers = new Map<string, RankedCaller>();
  const placedCalls = new Map<string, number>();
  const seen = new Set<string>();
  const ranked = rows
    .map((row) => {
      const step = steps[row.step]!;
      const rank: Rank = [
        Number(!step.is_target),
        row.is_test,
        Number(!isNamedLikeHolder(row.callee_name, step)),
        row.callee_name.endsWith("]")
          ? 0
          : (usesOfName.get(step.name)?.uses ?? 0),
      ];
      return { ...row, step, index: row.step, rank };
    })
    .sort(
      (a, b) =>
        compareRanks(a.rank, b.rank) ||
        a.line_start - b.line_start ||
        a.index - b.index,
    );
  for (const { step, index: _index, rank, ...row } of ranked) {
    const { caller_name, callee_name, file_path, line_start, calls } = row;
    const caller = `${file_path}\0${row.caller_symbol_id ?? caller_name}`;
    const written = `${caller}\0${callee_name}`;
    const isNew = !seen.has(written);
    if (!seen.has(`${written}\0${step.name}`)) {
      placedCalls.set(step.name, (placedCalls.get(step.name) ?? 0) + calls);
    }
    seen.add(written).add(`${written}\0${step.name}`);
    if (isCaller(row)) continue;
    const known = callers.get(caller);
    if (known === undefined) {
      callers.set(caller, {
        caller_name,
        callee_name,
        file_path,
        line_start,
        calls,
        may_call: [labelOf(step)],
        rank,
      });
      continue;
    }
    if (isNew) known.calls += calls;
    const label = labelOf(step);
    if (
      known.may_call.length < MAX_FUNCTIONS &&
      !known.may_call.includes(label)
    ) {
      known.may_call.push(label);
    }
  }
  const places = [...callers.values()].sort(
    (a, b) =>
      compareRanks(a.rank, b.rank) ||
      a.file_path.localeCompare(b.file_path) ||
      a.line_start - b.line_start,
  );
  return { placedCalls, possible_calls: listPlaces(places) };
}

function listPlaces(callers: readonly RankedCaller[]): PossibleCalls {
  const places = callers
    .slice(0, MAX_PLACES)
    .map(({ rank: _rank, ...place }) => place);
  const { named } = namePlaces(callers.slice(MAX_PLACES));
  return {
    total: callers.length,
    direct: callers.filter(({ rank: [isBehindTarget] }) => !isBehindTarget)
      .length,
    places,
    ...(named.length > 0 && { more_places: named }),
  };
}

function namePlaces(
  places: readonly Pick<StepUse, "file_path" | "line_start">[],
): { named: string[]; left: number } {
  const named: string[] = [];
  let left = places.length;
  let chars = 0;
  for (const [file_path, inFile] of Map.groupBy(
    places,
    (place) => place.file_path,
  )) {
    const lines = inFile.map(({ line_start }) => line_start).join();
    chars += file_path.length + lines.length;
    if (chars > MAX_CHARS_OF_MORE_PLACES) break;
    named.push(`${file_path}:${lines}`);
    left -= inFile.length;
  }
  return { named, left };
}

function compareRanks(a: Rank, b: Rank): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
}

const countPassedOnFromObject = (
  db: CodemapDatabase,
  targets: readonly WalkStep[],
): ReadonlyMap<string, number> =>
  new Map(
    db
      .query<{ name: string; uses: number }>(PASSED_ON_FROM_OBJECT_SQL)
      .all(
        JSON.stringify([
          ...new Set(targets.filter(isInObject).map(({ name }) => name)),
        ]),
        JSON.stringify(targets.flatMap(({ ids }) => ids)),
      )
      .map(({ name, uses }) => [name, uses]),
  );

function listOtherUses(
  usesOfName: UsesOfNames,
  placedCalls: ReadonlyMap<string, number>,
  passedOn: ReadonlyMap<string, number>,
) {
  return [...usesOfName].flatMap(([name, { uses }]) => {
    if (uses > MAX_COUNTED_USES) {
      return { name, uses: MAX_COUNTED_USES, more_uses: true as const };
    }
    const others =
      uses - (placedCalls.get(name) ?? 0) + (passedOn.get(name) ?? 0);
    return others > 0 ? { name, uses: others } : [];
  });
}

const comparePlaces = (a: StepUse, b: StepUse): number =>
  a.file_path.localeCompare(b.file_path) || a.line_start - b.line_start;

const groupByName = (uses: readonly StepUse[], steps: readonly WalkStep[]) =>
  [
    ...Map.groupBy(
      uses.toSorted((a, b) => a.step - b.step),
      ({ step }) => steps[step]!.name,
    ),
  ].map(([name, found]) => {
    const places = new Map(found.map((use) => [placeOf(use), use]));
    return { name, places: [...places.values()].sort(comparePlaces) };
  });

function groupPassedOn(
  db: CodemapDatabase,
  uses: readonly StepUse[],
  steps: readonly WalkStep[],
) {
  const names = groupByName(uses, steps);
  const tests = findTestFiles(
    db,
    uses.map(({ file_path }) => file_path),
  );
  return names.map(({ name, places }) => ({
    name,
    places,
    ...(places.every(({ file_path }) => tests.has(file_path)) && {
      only_tests: true as const,
    }),
  }));
}

const describePassedOn = ({
  places,
  ...use
}: ReturnType<typeof groupPassedOn>[number]): PassedOn => ({
  ...use,
  first_use: placeOf(places[0]!),
  uses: places.length,
});

function describeModulePassedOn({
  places,
  ...use
}: ReturnType<typeof groupPassedOn>[number]): ModulePassedOn {
  const { named, left } = namePlaces(places);
  return {
    ...use,
    uses: places.length,
    places: named,
    ...(left > 0 && { more_uses: left }),
  };
}

function listComponents(db: CodemapDatabase, steps: readonly WalkStep[]) {
  const imports = db
    .query<StepUse>(IMPORTED_IN_COMPONENTS_SQL)
    .all(JSON.stringify(steps));
  return groupByName(imports, steps).map(({ name, places }) => ({
    name,
    first_import: placeOf(places[0]!),
    files: places.length,
  }));
}
