import type { CodemapDatabase, ModuleCycleRow } from "../db";
import { insertModuleCycles } from "../db";
import type { FileChange } from "./file-surface";
import { findLoadingLinks, linkKey } from "./loading-links";

const STATIC = 0;
const LAZY = 1;
const TYPE = 2;

const LINKS = [
  { kind: "static", arrow: "->" },
  { kind: "lazy", arrow: "-lazy->" },
  { kind: "type", arrow: "-type->" },
] as const;

interface Edge {
  to: number;
  rank: number;
}

function computeModuleCycles(
  db: CodemapDatabase,
  keepsTypeImports: (file: string) => boolean,
): ModuleCycleRow[] {
  const graph = readImportGraph(db);
  const { files } = graph;
  const edges = keepEdgesInCycles(graph.edges);
  rankTypeLinks(db, files, edges, keepsTypeImports);
  const rows: ModuleCycleRow[] = [];
  const listed = new Set<number>();
  let cycleId = 0;
  for (const [rank, { kind }] of LINKS.entries()) {
    for (const component of findComponents(edges, rank)) {
      if (component.length < 2) continue;
      const members = new Set(component);
      const added = component.filter((file) => !listed.has(file));
      if (added.length === 0) continue;
      cycleId++;
      for (const file of added) {
        listed.add(file);
        rows.push({
          file_path: files[file]!,
          cycle_id: cycleId,
          cycle_size: component.length,
          kind,
          path: shortestCycle(edges, file, members, rank)
            .map(({ to, rank }) => ` ${LINKS[rank]!.arrow} ${files[to]}`)
            .reduce((path, step) => path + step, files[file]!),
        });
      }
    }
  }
  return rows;
}

function readImportGraph(db: CodemapDatabase): {
  files: string[];
  edges: Edge[][];
} {
  const files: string[] = [];
  const edges: Edge[][] = [];
  const indexes = new Map<string, number>();
  const indexOf = (file: string): number => {
    let index = indexes.get(file);
    if (index === undefined) {
      index = files.push(file) - 1;
      edges.push([]);
      indexes.set(file, index);
    }
    return index;
  };
  for (const { from_path, to_path, kind } of db
    .query<{ from_path: string; to_path: string; kind: string }>(
      `SELECT from_path, to_path, kind FROM dependencies
       WHERE from_path <> to_path
       ORDER BY from_path, to_path`,
    )
    .all()) {
    const rank = kind === "dynamic" ? LAZY : STATIC;
    edges[indexOf(from_path)]!.push({ to: indexOf(to_path), rank });
  }
  return { files, edges };
}

function rankTypeLinks(
  db: CodemapDatabase,
  files: readonly string[],
  edges: Edge[][],
  keepsTypeImports: (file: string) => boolean,
): void {
  const links = edges.flatMap((outgoing, from) =>
    outgoing
      .filter(({ rank }) => rank === STATIC)
      .map((edge) => ({ edge, key: linkKey(files[from]!, files[edge.to]!) })),
  );
  if (links.length === 0) return;
  const loading = findLoadingLinks(
    db,
    new Set(links.map(({ key }) => key)),
    keepsTypeImports,
  );
  const typeLinks = links.filter(({ key }) => !loading.has(key));
  if (typeLinks.length === 0) return;
  const lazy = new Set(
    db
      .query<{ file_path: string; resolved_path: string }>(
        `SELECT DISTINCT file_path, resolved_path FROM dynamic_imports
         WHERE source_kind != 'type' AND resolved_path IS NOT NULL`,
      )
      .all()
      .map(({ file_path, resolved_path }) => linkKey(file_path, resolved_path)),
  );
  for (const { edge, key } of typeLinks)
    edge.rank = lazy.has(key) ? LAZY : TYPE;
}

/** Most files are in no cycle, and stronger cycles lie within weaker ones. */
function keepEdgesInCycles(edges: Edge[][]): Edge[][] {
  const kept: Edge[][] = edges.map(() => []);
  for (const component of findComponents(edges, TYPE)) {
    if (component.length < 2) continue;
    const members = new Set(component);
    for (const file of component) {
      kept[file] = edges[file]!.filter(({ to }) => members.has(to));
    }
  }
  return kept;
}

/** Tarjan's SCC over links up to `maxRank` — iterative, as graphs are deep. */
function findComponents(edges: Edge[][], maxRank: number): number[][] {
  let index = 0;
  const idx = new Map<number, number>();
  const lowlink = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const sccs: number[][] = [];

  const enter = (node: number) => {
    idx.set(node, index);
    lowlink.set(node, index);
    index++;
    stack.push(node);
    onStack.add(node);
    return { node, iter: edges[node]![Symbol.iterator]() };
  };

  for (const startNode of edges.keys()) {
    if (idx.has(startNode)) continue;
    const work = [enter(startNode)];

    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const step = frame.iter.next();
      if (step.done) {
        if (lowlink.get(frame.node) === idx.get(frame.node)) {
          const scc: number[] = [];
          let popped: number;
          do {
            popped = stack.pop()!;
            onStack.delete(popped);
            scc.push(popped);
          } while (popped !== frame.node);
          sccs.push(scc);
        }
        work.pop();
        const parent = work[work.length - 1];
        if (parent) {
          const childLow = lowlink.get(frame.node)!;
          const parentLow = lowlink.get(parent.node)!;
          if (childLow < parentLow) lowlink.set(parent.node, childLow);
        }
        continue;
      }
      const { to: next, rank } = step.value;
      if (rank > maxRank) continue;
      if (!idx.has(next)) {
        work.push(enter(next));
      } else if (onStack.has(next)) {
        const cur = lowlink.get(frame.node)!;
        const target = idx.get(next)!;
        if (target < cur) lowlink.set(frame.node, target);
      }
    }
  }
  return sccs;
}

function shortestCycle(
  edges: Edge[][],
  start: number,
  component: ReadonlySet<number>,
  maxRank: number,
): Edge[] {
  const cameBy = new Map<number, { from: number; edge: Edge }>();
  const queue = [start];
  for (const from of queue) {
    for (const edge of edges[from]!) {
      if (edge.rank > maxRank || !component.has(edge.to)) continue;
      if (cameBy.has(edge.to)) continue;
      cameBy.set(edge.to, { from, edge });
      if (edge.to !== start) {
        queue.push(edge.to);
        continue;
      }
      const steps: Edge[] = [];
      let step = cameBy.get(start);
      while (step !== undefined) {
        steps.unshift(step.edge);
        step = step.from === start ? undefined : cameBy.get(step.from);
      }
      return steps;
    }
  }
  throw new Error("cycles: a file of a component has no way back to itself");
}

export function persistModuleCycles(
  db: CodemapDatabase,
  keepsTypeImports: (file: string) => boolean,
) {
  db.run("DELETE FROM module_cycles");
  const rows = computeModuleCycles(db, keepsTypeImports);
  insertModuleCycles(db, rows);
  return rows.length;
}

export function canTypeLinksChange(
  db: CodemapDatabase,
  changes: readonly (Pick<FileChange, "broughtChanged" | "movedOrRetyped"> & {
    path: string;
  })[],
): boolean {
  const importers = changes.filter(({ broughtChanged }) => broughtChanged);
  const names = changes.flatMap(({ movedOrRetyped }) => [...movedOrRetyped]);
  if (importers.length + names.length === 0) return false;
  const found = db
    .query<{ can_change: number }>(
      `WITH importer(file_path) AS (SELECT value FROM json_each(?)),
       changed(name) AS (SELECT value FROM json_each(?))
       SELECT EXISTS (
         SELECT 1 FROM importer JOIN module_cycles USING (file_path)
       ) OR EXISTS (
         SELECT 1 FROM changed
         CROSS JOIN import_specifiers s ON s.imported_name = changed.name
         JOIN module_cycles USING (file_path)
       ) OR (
         EXISTS (SELECT 1 FROM module_cycles) AND EXISTS (
           SELECT 1 FROM exports
           WHERE is_re_export = 1
             AND re_export_imported_name IN (SELECT name FROM changed)
         )
       ) AS can_change`,
    )
    .get(
      JSON.stringify(importers.map(({ path }) => path)),
      JSON.stringify(names),
    );
  return found?.can_change === 1;
}
