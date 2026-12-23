/**
 * Detect strongly-connected components in the import dependency graph
 * via Tarjan's SCC. Files in an SCC of size >= 2 form a cycle. Other SCCs are
 * filtered out — the table only contains cyclic files.
 *
 * Runs after each changed index pass and writes to `module_cycles`. Finding the
 * components is O(V + E); each file in one adds a breadth-first search within it.
 */

import type { CodemapDatabase, ModuleCycleRow } from "../db";
import { insertModuleCycles } from "../db";

const STATIC = 0;
const LAZY = 1;
const TYPE = 2;

/** By rank: from the strongest link to the weakest. */
const LINKS = [
  { kind: "static", arrow: "->" },
  { kind: "lazy", arrow: "-lazy->" },
  { kind: "type", arrow: "-type->" },
] as const;

interface Edge {
  to: number;
  rank: number;
}

export function computeModuleCycles(db: CodemapDatabase): ModuleCycleRow[] {
  const graph = readImportGraph(db);
  const { files } = graph;
  const edges = keepEdgesInCycles(graph.edges);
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

/** The edges of `dependencies` with the strongest link of each, in a stable order. */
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
  const weakRanks = new Map<string, number>();
  for (const { from_path, to_path, is_lazy } of db
    .query<{ from_path: string; to_path: string; is_lazy: number }>(
      `SELECT link.from_path, link.to_path, EXISTS (
         SELECT 1 FROM dynamic_imports lazy
         WHERE lazy.file_path = link.from_path
           AND lazy.resolved_path = link.to_path
       ) AS is_lazy
       FROM (
         SELECT file_path AS from_path, resolved_path AS to_path FROM imports
         WHERE is_type_only = 1 AND resolved_path IS NOT NULL
         UNION
         SELECT file_path, re_export_resolved_path FROM exports
         WHERE is_re_export = 1 AND is_type_only = 1
           AND re_export_resolved_path IS NOT NULL
       ) link
       WHERE NOT EXISTS (
         SELECT 1 FROM imports value
         WHERE value.file_path = link.from_path
           AND value.resolved_path = link.to_path
           AND value.is_type_only = 0
       ) AND NOT EXISTS (
         SELECT 1 FROM exports value
         WHERE value.is_re_export = 1
           AND value.file_path = link.from_path
           AND value.re_export_resolved_path = link.to_path
           AND value.is_type_only = 0
       )`,
    )
    .all()) {
    weakRanks.set(`${from_path}\0${to_path}`, is_lazy ? LAZY : TYPE);
  }
  for (const { from_path, to_path, kind } of db
    .query<{ from_path: string; to_path: string; kind: string }>(
      `SELECT from_path, to_path, kind FROM dependencies
       WHERE from_path <> to_path
       ORDER BY from_path, to_path`,
    )
    .all()) {
    const rank =
      kind === "dynamic"
        ? LAZY
        : (weakRanks.get(`${from_path}\0${to_path}`) ?? STATIC);
    edges[indexOf(from_path)]!.push({ to: indexOf(to_path), rank });
  }
  return { files, edges };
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

  // Iterative DFS with a worklist of (node, iter) frames.
  for (const startNode of edges.keys()) {
    if (idx.has(startNode)) continue;
    const work = [enter(startNode)];

    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const step = frame.iter.next();
      if (step.done) {
        // All successors visited — assign SCC if root.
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
          // Propagate lowlink up.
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

/** The steps of the shortest way from a file back to itself. */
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

export function persistModuleCycles(db: CodemapDatabase) {
  db.run("DELETE FROM module_cycles");
  const rows = computeModuleCycles(db);
  insertModuleCycles(db, rows);
  return rows.length;
}
