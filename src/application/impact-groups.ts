import type { ImpactNode, ImpactTarget } from "./impact-engine";

const GROUP_OF_EDGE = {
  called_by: "certain",
  called_via_base: "via_base",
  called_by_name: "by_name",
  created_by: "holders",
  extended_by: "subtypes",
  implemented_by: "subtypes",
  depended_on_by: "importers",
  imported_by: "importers",
  used_by: "uses",
  calls: "callees",
  creates: "callees",
  depends_on: "imports",
  imports: "imports",
} as const satisfies Record<ImpactNode["edge"], string>;

export type ImpactGroup = (typeof GROUP_OF_EDGE)[ImpactNode["edge"]];

const HEADINGS: Record<ImpactGroup, { direct: string; behind: string }> = {
  certain: { direct: "Direct callers", behind: "Callers" },
  via_base: {
    direct: "Through an interface or a base class, may run another class",
    behind: "Callers",
  },
  by_name: {
    direct: "Only the name fits, may call something else",
    behind: "Callers",
  },
  holders: { direct: "Creates the object that holds it", behind: "Callers" },
  subtypes: {
    direct: "Extend or implement it",
    behind: "Extend or implement one of those",
  },
  importers: { direct: "Imported in", behind: "Imported in" },
  uses: { direct: "Used without a call", behind: "Used without a call" },
  callees: { direct: "Calls", behind: "Calls" },
  imports: { direct: "Imports", behind: "Imports" },
};

export const groupOf = ({ edge }: Pick<ImpactNode, "edge">): ImpactGroup =>
  GROUP_OF_EDGE[edge];

export function headingOf(
  row: Pick<ImpactNode, "depth" | "edge" | "by_name">,
  { property_kind }: Pick<ImpactTarget, "property_kind">,
): string {
  if (property_kind !== undefined && groupOf(row) === "uses") {
    return row.by_name
      ? "Only the name fits, may use another one"
      : "Uses this one";
  }
  const { direct, behind } = HEADINGS[groupOf(row)];
  return row.depth === 1 ? direct : `${behind}, step ${row.depth}`;
}

export type DirectRows<Row> = Partial<Record<ImpactGroup, Row[]>>;

export const groupDirectRows = <Row extends ImpactNode>(
  rows: readonly Row[],
): DirectRows<Row> =>
  Object.groupBy(
    rows.filter(({ depth }) => depth === 1),
    groupOf,
  );
