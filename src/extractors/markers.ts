import { appendRows } from "../append-rows";
import { extractMarkers } from "../markers";
import type { TierExtractor } from "./types";

export const markersExtractor: TierExtractor = {
  tierId: "markers",
  register() {},
  finalize(ctx) {
    appendRows(ctx.markers, extractMarkers(ctx.source, ctx.relPath));
  },
};
