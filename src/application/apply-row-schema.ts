import { z } from "zod";

/**
 * One apply row. Unknown keys pass through: a flattened decision-surface row
 * carries its extra recipe columns (`name`, …) at the top level, and those
 * are part of its evidence hash (`checkEvidence` recomputes over them). A
 * non-passthrough schema would strip them on the MCP/HTTP transports and a
 * sound row would be refused `evidence stale` — a false refusal the CLI,
 * which reads `--rows` JSON directly, never sees.
 */
export const applyRowSchema = z
  .object({
    file_path: z.string().min(1),
    line_start: z.number().int().positive(),
    before_pattern: z.string().min(1),
    after_pattern: z.string(),
    if_hash: z
      .string()
      .optional()
      .describe("SHA-256 hex of the file contents when the row was computed"),
    signal_id: z
      .string()
      .optional()
      .describe(
        "`signal_id` of the decision-surface row this edit came from (reporting only)",
      ),
    evidence_hash: z
      .string()
      .optional()
      .describe(
        "`evidence_hash` of the decision-surface row; when present the row is refused if its evidence no longer matches the index",
      ),
  })
  .passthrough();

export const applyRowsArraySchema = z.array(applyRowSchema).min(1);

export const anchoredRowSchema = z
  .object({
    row: applyRowSchema,
    signal_id: z.string().optional(),
    evidence_hash: z.unknown(),
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (
      !Object.prototype.hasOwnProperty.call(value, "evidence_hash") ||
      value.evidence_hash === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence_hash"],
        message: "Required",
      });
    }
  });

/** Return a field-naming validation error for CLI `--rows`, or `undefined`. */
export function applyRowsError(rows: unknown): string | undefined {
  if (!Array.isArray(rows)) return "rows: expected an array";
  if (rows.length === 0) return "rows: expected a non-empty array";
  const issues: string[] = [];
  for (const [index, row] of rows.entries()) {
    const flat = applyRowSchema.safeParse(row);
    if (flat.success) continue;
    const obj =
      row !== null && typeof row === "object" && !Array.isArray(row)
        ? (row as Record<string, unknown>)
        : undefined;
    const usesAnchored =
      obj !== undefined && "row" in obj && !("file_path" in obj);
    const result = usesAnchored ? anchoredRowSchema.safeParse(row) : flat;
    if (result.success) continue;
    for (const issue of result.error.issues) {
      issues.push(
        `${index}.${issue.path.join(".") || "(root)"}: ${issue.message}`,
      );
    }
  }
  return issues.length > 0 ? issues.join("; ") : undefined;
}
