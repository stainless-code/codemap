import { healthy } from "./healthy";
import "./missing-a";
import "./missing-b.js";
import "./missing-c";
import "@/missing-alias";
import "react";
import "node:fs";

import "codemap-unresolvable-fixture/missing";

export const entry = healthy;
