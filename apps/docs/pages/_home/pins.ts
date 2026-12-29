/** Answers the keys, the name field and a press on a pin or on a name in the trace. */
import { DRAWINGS } from "../../components/brand/drawings";
import type { Block, Light, Lights } from "./block";
import type { Answer, WallData } from "./callers";
import {
  callersCommand,
  describeAnswer,
  describePlace,
  number,
  readWall,
  shortAnswer,
} from "./callers";
import { commandHtml } from "./command";
import { createGrid } from "./grid";
import type { Grid } from "./grid";
import { BLUES, callerLights, lightsOf, WHITE } from "./lights";
import type { questions } from "./questions";
import { createTrace } from "./trace";

/** Seconds until the logo gives way to the first answer. */
const OPENING = 2.3;
/** Seconds until the picture of the block is gone: see `Pins.astro`. */
const SWAP = 0.2;
/** How far the page scrolls while the block turns, in heights of the window. */
const TURN = { from: 0.06, over: 1.02 };

type Key = keyof typeof questions;
/** A key, a name from the field, or a pin. */
type Question = Key | { name: string } | { pin: number };

/** Seven blocks of steel, and the one in the middle that is the answer: `drawings.ts`. */
function logo({ columns, rows }: Grid): Lights {
  const size = 40;
  const left = Math.floor((columns - size) / 2);
  const top = Math.floor((rows - size) / 2);
  const { body, answer } = DRAWINGS.codemap;
  const lights = new Map<number, Light>();
  for (const shape of [...body, answer]) {
    if (shape.kind !== "polygon") continue;
    const [[x0, y0], , [x1, y1]] = shape.points as [
      [number, number],
      unknown,
      [number, number],
    ];
    const isAnswer = shape === answer;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        lights.set((top + y - 4) * columns + left + x - 4, {
          at: isAnswer
            ? SWAP + 0.62 + (x - x0) * 0.006
            : SWAP + x * 0.007 + y * 0.004,
          color: "#4373fb",
          glow: isAnswer ? 1.15 : 0,
          height: isAnswer ? 7.2 : 4.6,
        });
      }
    }
  }
  return lights;
}

function createAnswers(
  root: HTMLElement,
  traceRoot: HTMLElement | null,
  data: WallData,
  createBlock: typeof import("./block").createBlock,
  signal: AbortSignal,
): (question: Question) => void {
  const find = <T extends HTMLElement>(selector: string): T =>
    root.querySelector<T>(selector)!;
  const wall = readWall(data);
  const trace = createTrace(wall, data);
  const grid = createGrid(wall.files, wall.fileOf);
  const canvas = find<HTMLCanvasElement>("canvas");
  const tip = find("[data-tip]");
  const flag = find("[data-flag]");
  const inputs = [...root.querySelectorAll<HTMLInputElement>("form input")];
  const keys = [...root.querySelectorAll<HTMLElement>("[data-key]")];
  const answers = [...root.querySelectorAll<HTMLElement>("[data-answer]")];
  const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isDark = (): boolean =>
    document.documentElement.dataset.theme === "dark";
  let shown: Answer | undefined;
  /** The pin with a name above it. */
  let named: number | undefined;
  let opening = 0;

  const block: Block = createBlock(canvas, {
    columns: grid.columns,
    isDark: isDark(),
    isStill,
    rows: grid.rows,
    onFrame() {
      // Only now the canvas has something to show in place of the picture.
      if (root.dataset.ready === undefined) {
        root.dataset.ready = "";
        setTimeout(() => (root.dataset.settled = ""), SWAP * 1000);
      }
      const top =
        named === undefined ? undefined : block.topOf(grid.cellOf[named]!);
      flag.hidden = top === undefined;
      if (top) {
        flag.style.transform = `translate(${top.x}px, ${top.y}px) translate(-50%, calc(-100% - 14px))`;
      }
    },
  });

  function open(key: Key): void {
    clearTimeout(opening);
    for (const button of keys) {
      button.setAttribute("aria-pressed", String(button.dataset.key === key));
    }
    for (const answer of answers) {
      answer.toggleAttribute("data-active", answer.dataset.answer === key);
    }
    find("[data-change]").hidden = key !== "uses";
    find("[data-place]").hidden = key !== "uses";
    const asked = find("[data-asked]");
    asked.hidden = key === "uses";
    asked.textContent = find("[data-active] [data-question]").textContent;
  }
  /** The answer once more at the top of the page, where the block lies on the table. */
  function sayAbove(value: string, text: string): void {
    find("[data-say-number]").textContent = value;
    find("[data-say-text]").textContent = text;
  }
  /** Reads the open question and its answer to a screen reader, in one piece. */
  function announce(note = ""): void {
    const parts = ["[data-question]", "[data-number]", "[data-text]"].map(
      (part) => find(`[data-active] ${part}`).textContent,
    );
    find("[data-status]").textContent = [...parts, note]
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
  function lightCallers(pin: number): Answer {
    const answer = wall.ask(pin);
    shown = answer;
    named = answer.own[0]!;
    flag.textContent = wall.labels[pin]!;
    block.show(callerLights(answer, wall, grid));
    return answer;
  }
  function askCallers(pin: number, closestTo?: string): void {
    open("uses");
    const answer = lightCallers(pin);
    const { number: count, text } = describeAnswer(wall, pin, answer);
    const [before, name, after] = text;
    const bold = document.createElement("b");
    bold.textContent = name;
    find("[data-active] [data-number]").textContent = number(count);
    find("[data-active] [data-text]").replaceChildren(
      before,
      bold,
      after,
      closestTo ? ` This is the closest match to “${closestTo}”.` : "",
    );
    find("[data-active] [data-command]").innerHTML = commandHtml(
      callersCommand(wall, pin, answer.callers.size),
    );
    const short = shortAnswer(answer);
    sayAbove(number(short.number), short.text);
    find("[data-place]").textContent = describePlace(wall, data, pin);
    for (const input of inputs) {
      input.setCustomValidity("");
      input.value = wall.labels[pin]!;
    }
    if (traceRoot) traceRoot.innerHTML = trace.html(pin, answer);
    announce(`It is in ${trace.fileOf(pin)}.`);
  }

  const start = Number(root.dataset.start);
  const { tests, changes, unused, error } = data.answers;
  /** All in one color, from left to right. */
  const sweep = (pins: number[], light: Light): [number, Light][] =>
    pins.map((pin) => [
      pin,
      {
        at: (grid.cellOf[pin]! % grid.columns) * 0.006 + Math.random() * 0.25,
        ...light,
      },
    ]);
  const lightAnswer: Record<Exclude<Key, "uses">, () => void> = {
    tests: () =>
      block.show(
        lightsOf(grid, sweep(tests.dots, { color: BLUES[0]!, height: 4.5 })),
      ),
    changes: () =>
      block.show(
        lightsOf(grid, [
          ...sweep(changes.changedDots, { color: WHITE, height: 4 }),
          ...sweep(changes.addedDots, { color: BLUES[4]!, height: 5.5 }),
        ]),
      ),
    unused: () =>
      block.show(
        lightsOf(grid, sweep(unused.dots, { color: BLUES[4]!, height: 3.5 })),
      ),
    error: () => {
      block.show(
        lightsOf(
          grid,
          sweep(error.dots, { color: WHITE, glow: 1.5, height: 10.5 }),
        ),
      );
      named = error.dots[0];
      flag.textContent = error.name;
    },
  };

  // ---- the mouse
  const on = <Type extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: Type,
    listener: (event: HTMLElementEventMap[Type]) => void,
  ): void => target.addEventListener(type, listener, { signal });
  const pinUnder = (event: MouseEvent): number | undefined => {
    const pin = grid.pinAt[block.cellUnder(event) ?? -1] ?? -1;
    return pin === -1 ? undefined : pin;
  };
  const putDown = (): void => {
    tip.hidden = true;
    block.lift(undefined);
  };
  on(canvas, "pointerleave", putDown);
  on(canvas, "pointermove", (event) => {
    if (event.pointerType === "touch") return;
    const pin = pinUnder(event);
    if (pin === undefined) return putDown();
    block.lift(grid.cellOf[pin]);
    const steps = shown?.callers.has(pin)
      ? trace.chain(shown, pin).slice(1)
      : [];
    tip.textContent = [
      wall.labels[pin],
      `${trace.fileOf(pin)}:${data.lines[pin]}`,
      ...steps.map((next) => `calls ${wall.labels[next]}`),
      ...(shown?.uses.dots.includes(pin) ? ["uses it without a call"] : []),
    ].join("\n");
    tip.hidden = false;
    const box = canvas.getBoundingClientRect();
    const [x, y] = [event.clientX - box.left, event.clientY - box.top];
    tip.style.left = `${Math.min(box.width - tip.offsetWidth - 12, x + 18)}px`;
    tip.style.top = `${Math.min(box.height - tip.offsetHeight - 12, y + 20)}px`;
  });
  on(canvas, "click", (event) => {
    const pin = pinUnder(event);
    if (pin !== undefined) askCallers(pin);
  });

  // ---- the name field
  const usersOf = (pin: number): number =>
    wall.edges[pin]!.size + wall.uses[pin]!.lines;
  const byCallers = [...wall.names.keys()].sort(
    (a, b) => usersOf(b) - usersOf(a),
  );
  /** The name as typed, else one that starts with it, else one that has it inside. */
  function pinNamed(text: string): number | undefined {
    const typed = text.toLowerCase();
    const matches: ((label: string, name: string) => boolean)[] = [
      (label) => label === text,
      (_, name) => name === text,
      (label, name) =>
        label.toLowerCase().startsWith(typed) ||
        name.toLowerCase().startsWith(typed),
      (label) => label.toLowerCase().includes(typed),
    ];
    for (const isMatch of matches) {
      const found = byCallers.find((pin) =>
        isMatch(wall.labels[pin]!, wall.names[pin]!),
      );
      if (found !== undefined) return found;
    }
    return undefined;
  }
  function askName(text: string): void {
    const pin = pinNamed(text);
    if (pin !== undefined) {
      const isExact = wall.labels[pin] === text || wall.names[pin] === text;
      askCallers(pin, isExact ? undefined : text);
      return;
    }
    const input =
      inputs.find((field) => field === document.activeElement) ??
      inputs.find((field) => field.checkVisibility()) ??
      inputs[0]!;
    input.setCustomValidity("Codemap’s code has no function with this name");
    input.reportValidity();
  }
  const names = new Set(
    byCallers.slice(0, 500).map((pin) => wall.labels[pin]!),
  );
  find("datalist").append(
    ...[...names].map((name) => new Option(undefined, name)),
  );

  // ---- the page: the block turns while it scrolls, and follows the theme
  const header = document.querySelector<HTMLElement>("[data-blume-header]");
  const view = find("[data-view]");
  const follow = (): void => {
    const isWide = innerWidth >= 751;
    const scrolled = scrollY / innerHeight;
    const smooth = Math.min(1, Math.max(0, (scrolled - TURN.from) / TURN.over));
    const progress = !isWide ? 0 : isStill ? Math.round(smooth) : smooth;
    block.turn(progress);
    const table = Math.max(0, 1 - progress * 3.2);
    root.style.setProperty("--table", String(table));
    root.toggleAttribute("data-off-table", table === 0);
    root.style.setProperty(
      "--facing",
      String(isWide ? Math.max(0, (progress - 0.78) / 0.22) : 1),
    );
    root.toggleAttribute("data-facing", progress > 0.8);
    // Once the block scrolls away, it goes behind the header, which then has to be solid.
    header?.toggleAttribute(
      "data-over-pins",
      isWide && view.getBoundingClientRect().top > -1,
    );
    if (!tip.hidden) putDown();
  };
  addEventListener("scroll", follow, { passive: true, signal });
  addEventListener("resize", follow, { signal });
  const themes = new MutationObserver(() => block.setDark(isDark()));
  themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  signal.addEventListener("abort", () => {
    clearTimeout(opening);
    themes.disconnect();
    header?.removeAttribute("data-over-pins");
    block.dispose();
  });
  follow();
  if (isStill || scrollY > innerHeight / 2) {
    lightCallers(start);
  } else {
    block.show(logo(grid));
    opening = window.setTimeout(() => lightCallers(start), OPENING * 1000);
  }

  return (question) => {
    if (typeof question === "object") {
      if ("name" in question) askName(question.name);
      else askCallers(question.pin);
      return;
    }
    if (question === "uses") return askCallers(start);
    shown = undefined;
    named = undefined;
    open(question);
    lightAnswer[question]();
    sayAbove(
      find("[data-active] [data-number]").textContent.trim(),
      find<HTMLElement>("[data-active]").dataset.short!,
    );
    announce();
  };
}

export async function startPins(
  root: HTMLElement,
  traceRoot: HTMLElement | null,
): Promise<void> {
  const page = new AbortController();
  const { signal } = page;
  // The site changes pages without a reload, so nothing else stops the block.
  document.addEventListener("astro:before-swap", () => page.abort(), {
    once: true,
  });
  const noticeScroll = (): void => {
    const isReady = root.dataset.ready !== undefined;
    if (!isReady && scrollY > TURN.from * innerHeight) root.dataset.early = "";
  };
  addEventListener("scroll", noticeScroll, { passive: true, signal });
  noticeScroll();
  let answer: ((question: Question) => void) | undefined;
  let asked: Question | undefined;
  /** Before the data is there, the last question waits for it. */
  const ask = (question: Question): void => {
    asked = question;
    answer?.(question);
  };
  for (const button of root.querySelectorAll<HTMLElement>("[data-key]")) {
    button.addEventListener("click", () => ask(button.dataset.key as Key));
  }
  traceRoot?.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-pin]");
    if (button) ask({ pin: Number(button.dataset.pin) });
  });
  for (const form of root.querySelectorAll("form")) {
    const input = form.querySelector("input")!;
    const askTyped = (): void => {
      const name = input.value.trim();
      if (name !== "") ask({ name });
    };
    form.noValidate = true;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      askTyped();
    });
    input.addEventListener("focus", () => input.select());
    // In Safari, Enter closes the list of suggestions and sends nothing.
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      askTyped();
    });
    input.addEventListener("input", (event) => {
      input.setCustomValidity("");
      // A name that is picked from the list comes as one replacement, not as typing.
      const { inputType } = event as InputEvent;
      if (!inputType || inputType === "insertReplacementText") askTyped();
    });
  }

  try {
    const { fontFamily } = getComputedStyle(document.body);
    const [response, { createBlock }] = await Promise.all([
      fetch(root.dataset.src!),
      import("./block"),
      // For the name on the edge of the block.
      document.fonts.load(`700 82px ${fontFamily}`),
    ]);
    if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
    const data = (await response.json()) as WallData;
    if (signal.aborted) return;
    answer = createAnswers(root, traceRoot, data, createBlock, signal);
    if (asked) answer(asked);
  } catch (error) {
    // No WebGL or no data: the picture and the list of answers stay.
    console.error(error);
    delete root.dataset.live;
  }
}
