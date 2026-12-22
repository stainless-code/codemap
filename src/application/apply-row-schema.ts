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

const anchoredRowSchema = z
  .object({
    row: applyRowSchema,
    signal_id: z.string().optional(),
    evidence_hash: z.unknown(),
  })
  .passthrough();

export const applyRowsInputSchema = z
  .array(z.union([applyRowSchema, anchoredRowSchema]))
  .min(1);
