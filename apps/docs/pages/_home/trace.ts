/**
 * The answer as places in the code: who calls a function, and what it calls itself. The
 * build and the page write the same HTML with it.
 */
import type { Answer, Wall, WallData } from "./callers";
import { callersCommand, number } from "./callers";

const SHOWN = 7;
const PICKS = [
  "hashContent",
  "findSymbolsByName",
  "runCodemapIndex",
  "resolveRecipeParams",
];
const REPOSITORY = "https://github.com/stainless-code/codemap";

const escape = (text: string): string =>
  text.replace(
    /[&<>"]/g,
    (sign) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[sign]!,
  );

export function createTrace(wall: Wall, data: WallData) {
  const siteOf = new Map<string, number>();
  const callsOf = new Map<number, number[]>();
  for (const site of data.sites.split(" ")) {
    const [callee, caller, line] = site
      .split(".")
      .map((part) => Number.parseInt(part, 36)) as [number, number, number];
    siteOf.set(`${callee}.${caller}`, line);
    callsOf.set(caller, [...(callsOf.get(caller) ?? []), callee]);
  }
  /** Behind the functions come the fields of classes, then every file for its top level. */
  const fileOf = (node: number): string =>
    (node < wall.count
      ? wall.files[wall.fileOf[node]!]
      : wall.files[node - wall.edges.length]) ?? "";
  const isTest = (node: number): boolean =>
    /\.test\.|test-helpers/.test(fileOf(node));
  const lineOfCall = (own: number[], caller: number): number =>
    own.map((callee) => siteOf.get(`${callee}.${caller}`)).find(Boolean) ??
    data.lines[caller]!;

  const place = (index: number, line: number): string =>
    `<li><button data-pin="${index}" type="button"><b>${escape(wall.labels[index]!)}</b><span>${escape(fileOf(index).replace(/^src\//, ""))}<i>:${line}</i></span></button></li>`;
  const list = (rows: string[]): string =>
    rows.length > 0 ? `<ul>${rows.join("")}</ul>` : "";

  function callers({ own, callers: all }: Answer): string {
    const direct = [...all].flatMap(([node, steps]) =>
      steps === 1 ? [node] : [],
    );
    const shown = direct
      .filter((node) => node < wall.count)
      .toSorted((a, b) => Number(isTest(a)) - Number(isTest(b)) || a - b)
      .slice(0, SHOWN);
    const rest = direct.filter((node) => !shown.includes(node));
    const tests = rest.filter(isTest).length;
    const files = new Set(direct.map(fileOf).filter(Boolean)).size;
    const title =
      direct.length === 0
        ? "No callers found"
        : `${number(direct.length)} direct ${direct.length === 1 ? "caller" : "callers"} in ${files} ${files === 1 ? "file" : "files"}`;
    const inTests =
      tests === 0
        ? ""
        : tests === rest.length
          ? ", all in tests"
          : `, ${number(tests)} of them in tests`;
    return `<div class="from"><h3>${title}</h3>${list(shown.map((node) => place(node, lineOfCall(own, node))))}${rest.length > 0 ? `<p>and ${number(rest.length)} more${inTests}</p>` : ""}</div>`;
  }

  function middle(index: number, ends: string): string {
    const file = fileOf(index);
    const line = data.lines[index]!;
    const length = data.lengths[index]!;
    return `<div class="fn${ends}"><span>Function, ${number(length)} ${length === 1 ? "line" : "lines"}</span><b>${escape(wall.labels[index]!)}</b><a href="${REPOSITORY}/blob/${data.commit}/${escape(file)}#L${line}" rel="noopener" target="_blank">${escape(file)}:${line}</a></div>`;
  }

  const calledBy = ({ own }: Answer): number[] =>
    [...new Set(own.flatMap((node) => callsOf.get(node) ?? []))].filter(
      (node) => !own.includes(node),
    );
  function calls(answer: Answer): string {
    const all = calledBy(answer);
    const shown = all.slice(0, SHOWN);
    return `<div class="to"><h3>It calls</h3>${list(shown.map((node) => place(node, data.lines[node]!)))}${all.length === 0 ? "<p>Nothing else in this project.</p>" : all.length > shown.length ? `<p>and ${number(all.length - shown.length)} more</p>` : ""}</div>`;
  }

  const picks = PICKS.map((name) => [name, wall.names.indexOf(name)] as const);

  return {
    fileOf,
    /** The way from a caller to the function you ask about, one call after the other. */
    chain({ own, callers: all }: Answer, from: number): number[] {
      const path = [from];
      for (let steps = all.get(from) ?? 0; steps > 0; steps--) {
        const here = path.at(-1)!;
        const next = (
          steps === 1
            ? own
            : [...all].flatMap(([node, far]) =>
                far === steps - 1 ? [node] : [],
              )
        ).find((node) => wall.edges[node]?.has(here));
        if (next === undefined) return [];
        path.push(next);
      }
      return path;
    },
    html(index: number, answer: Answer): string {
      const more = wall.mayMissCallers(index)
        ? ". There may be more, and the answer lists where to look"
        : "";
      // A function without callers, or without calls of its own, has no wire on that side.
      const ends = [
        [...answer.callers].some(
          ([node, steps]) => steps === 1 && node < wall.count,
        )
          ? ""
          : " no-from",
        calledBy(answer).length > 0 ? "" : " no-to",
      ].join("");
      const buttons = picks
        .map(
          ([name, pin]) =>
            `<button aria-pressed="${pin === index}" data-pin="${pin}" type="button">${name}</button>`,
        )
        .join("");
      return `<div class="picks"><span>You change</span><span aria-label="Function" role="group">${buttons}</span></div><div class="map">${callers(answer)}${middle(index, ends)}${calls(answer)}</div><div class="command"><code>${escape(callersCommand(wall, index, answer.callers.size))}</code><span>${number(answer.callers.size)} ${answer.callers.size === 1 ? "caller" : "callers"} in all${more}.</span></div>`;
    },
  };
}
