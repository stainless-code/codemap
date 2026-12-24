import { extractMarkers } from "../markers";
import type { TierExtractor } from "./types";

export const markersExtractor: TierExtractor = {
  tierId: "markers",
  register() {},
  finalize(ctx) {
    ctx.markers.push(...extractMarkers(ctx.source, ctx.relPath));
  },
};
