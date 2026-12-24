import type { ResolvedRecipeParamValue } from "../../src/application/recipe-params";
import { estimateTokens, jsonCharLength } from "./metrics";

export function estimateProbeTokens(
  prompt: string,
  payloadChars: number,
): number {
  return estimateTokens(Buffer.byteLength(prompt, "utf-8") + payloadChars);
}

export function mcpOnPayloadChars(
  sql: string,
  rows: unknown[],
  bindValues: ResolvedRecipeParamValue[] = [],
): number {
  return (
    Buffer.byteLength(sql, "utf-8") +
    jsonCharLength(bindValues) +
    jsonCharLength(rows)
  );
}

export function mcpOffPayloadChars(
  bytesRead: number,
  results: unknown[],
): number {
  return bytesRead + jsonCharLength(results);
}
