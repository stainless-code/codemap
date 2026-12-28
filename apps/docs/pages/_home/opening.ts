/** The first answer on the page. The build writes it into the HTML. */
import type { WallData } from "./callers";
import { readWall } from "./callers";
import { questions } from "./questions";
import { createTrace } from "./trace";
import wallData from "./wall-data.json";

export const data = wallData as unknown as WallData;
export const wall = readWall(data);
export const trace = createTrace(wall, data);
export const start = wall.names.indexOf(questions.uses.name);
export const opening = wall.ask(start);
