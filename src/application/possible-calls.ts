import type { CodemapDatabase } from "../db";

const MAX_PLACES = 30;
const MAX_STEPS = 10;
const MAX_COUNTED_CALLS = 100;

export interface WalkStep {
  name: string;
  owner?: string | undefined;
  file_path: string;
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
  places: PossibleCallPlace[];
  more_places?: number;
  steps: {
    name: string;
    file_path: string;
    calls: number;
    more_calls?: true;
    places: number;
  }[];
  more_steps?: number;
}

const UNKNOWN_CLASS_SQL = `
  CROSS JOIN calls c ON c.file_path = r.file_path
    AND c.line_start = r.line_start AND c.column_start = r.column_start
    AND c.callee_symbol_id IS NULL AND c.provenance = 'ast'`;

export const CALLS_ON_UNKNOWN_CLASS_SQL = `
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = wanted.value AND r.kind = 'member'
  ${UNKNOWN_CLASS_SQL}`;

const PLACES_SQL = `
  WITH steps(id, name, owner, file_path) AS MATERIALIZED (
    SELECT key, value ->> 'name', COALESCE(value ->> 'owner', value ->> 'name'),
           value ->> 'file_path'
    FROM json_each(?)
  ),
  knows(step, file_path) AS MATERIALIZED (
    SELECT s.id, i.file_path
    FROM steps s CROSS JOIN import_specifiers i ON i.imported_name = s.owner
    UNION
    SELECT s.id, i.file_path
    FROM steps s CROSS JOIN imports i ON i.resolved_path = s.file_path
    UNION
    SELECT s.id, d.file_path
    FROM steps s CROSS JOIN dynamic_imports d ON d.resolved_path = s.file_path
    UNION
    SELECT id, file_path FROM steps
  ),
  possible(step, call_id) AS (
    SELECT s.id, c.id
    FROM steps s
    CROSS JOIN knows k ON k.step = s.id
    CROSS JOIN "references" r
      ON r.name = s.name AND r.file_path = k.file_path AND r.kind = 'member'
    ${UNKNOWN_CLASS_SQL}
    UNION
    SELECT s.id, c.id
    FROM json_each(?) bare
    CROSS JOIN calls c ON c.id = bare.value
    CROSS JOIN steps s ON s.name = c.callee_name
    CROSS JOIN knows k ON k.step = s.id AND k.file_path = c.file_path
  )
  SELECT p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name,
         MIN(c.line_start) AS line_start, COUNT(*) AS calls,
         EXISTS (SELECT 1 FROM test_suites t WHERE t.file_path = c.file_path) AS is_test
  FROM possible p CROSS JOIN calls c ON c.id = p.call_id
  GROUP BY p.step, c.file_path, c.caller_name, c.caller_symbol_id, c.callee_name`;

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

interface RankedPlace extends PossibleCallPlace {
  rank: [isTest: number, isOtherName: number, callsOfName: number];
}

const labelOf = ({ owner, name }: WalkStep): string =>
  owner === undefined ? name : `${owner}.${name}`;

function isNamedLikeOwner(calleeName: string, { owner }: WalkStep): boolean {
  const receiver = calleeName.split(".").at(-2)?.replace("()", "");
  return receiver?.toLowerCase() === owner?.toLowerCase();
}

export function findPossibleCalls(
  db: CodemapDatabase,
  {
    steps,
    unknownBareCalls,
    isCaller,
  }: {
    steps: readonly WalkStep[];
    unknownBareCalls: ReadonlyMap<number, string>;
    isCaller: (call: PlaceRow) => boolean;
  },
): PossibleCalls | undefined {
  const callsByName = countCallsByName(db, steps, unknownBareCalls);
  const stepsWithoutOverloads = new Map(
    steps.map((step) => [`${labelOf(step)}\0${step.file_path}`, step]),
  );
  const open = [...stepsWithoutOverloads.values()].filter(({ name }) =>
    callsByName.has(name),
  );
  if (open.length === 0) return undefined;

  const places = new Map<string, RankedPlace>();
  const placesOfStep = open.map(() => 0);
  for (const row of db
    .query<PlaceRow>(PLACES_SQL)
    .all(JSON.stringify(open), JSON.stringify([...unknownBareCalls.keys()]))) {
    if (isCaller(row)) continue;
    const step = open[row.step]!;
    placesOfStep[row.step]! += 1;
    const rank: RankedPlace["rank"] = [
      row.is_test,
      Number(!isNamedLikeOwner(row.callee_name, step)),
      callsByName.get(step.name)!,
    ];
    const { caller_name, callee_name, file_path, line_start, calls } = row;
    const key = `${file_path}\0${row.caller_symbol_id ?? caller_name}\0${callee_name}`;
    const known = places.get(key);
    places.set(key, {
      caller_name,
      callee_name,
      file_path,
      line_start,
      calls,
      may_call: [...(known?.may_call ?? []), labelOf(step)],
      rank: known && compareRanks(known.rank, rank) <= 0 ? known.rank : rank,
    });
  }

  const ranked = [...places.values()].sort(
    (a, b) =>
      compareRanks(a.rank, b.rank) ||
      a.file_path.localeCompare(b.file_path) ||
      a.line_start - b.line_start,
  );
  const listedSteps = open
    .map((step, index) => ({
      name: labelOf(step),
      file_path: step.file_path,
      calls: Math.min(callsByName.get(step.name)!, MAX_COUNTED_CALLS),
      ...(callsByName.get(step.name)! > MAX_COUNTED_CALLS && {
        more_calls: true as const,
      }),
      places: placesOfStep[index]!,
    }))
    .sort((a, b) => Number(a.places === 0) - Number(b.places === 0));
  return {
    places: ranked
      .slice(0, MAX_PLACES)
      .map(({ rank: _rank, ...place }) => place),
    ...(ranked.length > MAX_PLACES && {
      more_places: ranked.length - MAX_PLACES,
    }),
    steps: listedSteps.slice(0, MAX_STEPS),
    ...(listedSteps.length > MAX_STEPS && {
      more_steps: listedSteps.length - MAX_STEPS,
    }),
  };
}

function countCallsByName(
  db: CodemapDatabase,
  steps: readonly WalkStep[],
  unknownBareCalls: ReadonlyMap<number, string>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { name, count } of db
    .query<{ name: string; count: number }>(
      `SELECT wanted.value AS name, (
         SELECT COUNT(*) FROM (
           SELECT 1 FROM "references" r ${UNKNOWN_CLASS_SQL}
           WHERE r.name = wanted.value AND r.kind = 'member'
           LIMIT ${MAX_COUNTED_CALLS + 1}
         )
       ) AS count
       FROM json_each(?) wanted`,
    )
    .all(JSON.stringify([...new Set(steps.map(({ name }) => name))]))) {
    if (count > 0) counts.set(name, count);
  }
  for (const name of unknownBareCalls.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

function compareRanks(a: RankedPlace["rank"], b: RankedPlace["rank"]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function missingCallersWarning(
  possible: PossibleCalls | undefined,
  objectCreators: number,
): string | undefined {
  if (possible === undefined && objectCreators === 0) return undefined;
  const sentences = ["Callers may be missing from this list."];
  const [first, ...others] = possible?.places ?? [];
  if (first !== undefined) {
    const more = others.length + (possible?.more_places ?? 0);
    sentences.push(
      `codemap can't tell what \`${first.callee_name}\` calls in ${first.file_path}:${first.line_start}${more === 0 ? "" : more === 1 ? ", and 1 more place is like it" : `, and ${more} more places are like it`}.`,
      "Read the places in `possible_calls`. Where one calls a function of the list, run impact for its `caller_name` too.",
    );
  } else if (possible !== undefined) {
    sentences.push(
      "Some calls have the name of a function of the list, on an object that codemap doesn't know: `possible_calls` counts them. In files that import the function, its class or its file, they add no caller.",
    );
  }
  if (objectCreators > 0) {
    sentences.push(
      `${objectCreators === 1 ? "One function creates" : `${objectCreators} functions create`} an object that holds a function of the list (\`created_by\`). Who uses the object isn't listed: run impact for the creator.`,
    );
  }
  return sentences.join(" ");
}
