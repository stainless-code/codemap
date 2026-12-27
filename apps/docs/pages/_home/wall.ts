/** Draws the wall and answers the keys, the name field and a press on a dot. */
import type { Answer, WallData } from "./callers";
import { callersCommand, describeAnswer, number, readWall } from "./callers";
import type { questions } from "./questions";

const OFF = "#1f1f1d";
const WHITE = "#ffffff";
const SCREEN = "#0b0b0a";
const LABEL = "#a3a39e";
/** From a direct caller to one that is eight or more steps away. */
const BLUES = [
  "#9db7ff",
  "#84a5ff",
  "#6f95ff",
  "#5f88fb",
  "#4775f7",
  "#3b6cf6",
  "#3160e4",
  "#3059d0",
];
const MARK = [
  ".........",
  ".#######.",
  ".#.##..#.",
  ".#.....#.",
  ".#..##.#.",
  ".#..##.#.",
  ".#.....#.",
  ".#######.",
  ".........",
];
const FLIP = 190;
const OPENING = 1500;

/** Color of a dot and the time after which it flips. */
type Lights = Map<number, { color: string; delay: number }>;

const FOLDERS_OF_EDITOR =
  /^(components|tests|actions|data|renderer|scene|subset|wysiwyg|charts|fonts)$/;
const SMALLEST_ZONE = 200;
const REST = "the rest";

function zoneOf(file: string): string {
  const [top, name, folder] = file.split("/");
  if (top === "excalidraw-app") return "app";
  if (top !== "packages" || !name) return REST;
  if (name !== "excalidraw") return name;
  return folder && FOLDERS_OF_EDITOR.test(folder) ? folder : "editor";
}

/** Dots by folder, the largest first. Small folders share the last zone. */
function zonesOf(files: string[], fileOf: number[]): [string, number[]][] {
  const zones = Object.entries(
    Object.groupBy(fileOf.keys(), (dot) => zoneOf(files[fileOf[dot]!]!)),
  ).map(([name, dots]): [string, number[]] => [name, dots ?? []]);
  const isLarge = ([name, dots]: [string, number[]]) =>
    name !== REST && dots.length > SMALLEST_ZONE;
  const large = zones
    .filter(isLarge)
    .sort(([, a], [, b]) => b.length - a.length);
  const small = zones.filter((zone) => !isLarge(zone));
  const rest = small.flatMap(([, dots]) => dots).sort((a, b) => a - b);
  return [...large, [REST, rest]];
}

function createBoard(canvas: HTMLCanvasElement, zones: [string, number[]][]) {
  const context = canvas.getContext("2d", { alpha: false })!;
  const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const count = zones.reduce((sum, [, dots]) => sum + dots.length, 0);
  const column = new Int16Array(count);
  const row = new Int16Array(count);
  const shown = Array<string>(count).fill(OFF);
  const next = [...shown];
  const flipsAt = new Float64Array(count).fill(-FLIP);
  const flipping = new Set<number>();
  let dotAt: (number | undefined)[] = [];
  let labels: [string, number, number][] = [];
  let pitch = 0;
  let rows = 1;
  let columns = 0;
  let left = 0;
  let top = 0;
  let frame = 0;

  function layOut(): void {
    const { clientWidth: width, clientHeight: height } = canvas;
    const isSmall = width < 700;
    const groups = isSmall
      ? [["", zones.flatMap(([, dots]) => dots)] as [string, number[]]]
      : zones;
    top = isSmall ? 0 : 20;
    for (pitch = 16; pitch > 2; pitch -= 0.1) {
      rows = Math.floor((height - top) / pitch);
      columns = groups.reduce(
        (sum, [, dots]) => sum + Math.ceil(dots.length / rows) + 1,
        -1,
      );
      if (columns * pitch <= width) break;
    }
    left = (width - columns * pitch) / 2;
    dotAt = [];
    labels = [];
    let first = 0;
    for (const [name, dots] of groups) {
      dots.forEach((dot, i) => {
        column[dot] = first + Math.floor(i / rows);
        row[dot] = i % rows;
        dotAt[column[dot]! * rows + row[dot]!] = dot;
      });
      const wide = Math.ceil(dots.length / rows);
      labels.push([name, left + first * pitch, wide * pitch]);
      first += wide + 1;
    }
    const scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.scale(scale, scale);
    drawAll();
  }

  function drawDot(dot: number, now: number): void {
    const progress = isStill
      ? 1
      : Math.min(1, Math.max(0, (now - flipsAt[dot]!) / FLIP));
    const x = left + column[dot]! * pitch;
    const y = top + row[dot]! * pitch;
    const color = (progress < 0.5 ? shown : next)[dot]!;
    const radius = pitch * (color === WHITE ? 0.5 : 0.4);
    context.fillStyle = SCREEN;
    context.fillRect(x, y, pitch, pitch);
    context.fillStyle = color;
    context.beginPath();
    context.ellipse(
      x + pitch / 2,
      y + pitch / 2,
      radius,
      Math.max(radius * Math.abs(1 - 2 * progress), 0.4),
      0,
      0,
      7,
    );
    context.fill();
    if (progress < 1) return;
    shown[dot] = next[dot]!;
    flipping.delete(dot);
  }

  function drawAll(): void {
    context.fillStyle = SCREEN;
    context.fillRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    context.font = getComputedStyle(canvas).font;
    context.fillStyle = LABEL;
    for (const [name, x, width] of labels) {
      if (context.measureText(name).width <= width) {
        context.fillText(name, x + 1, 10);
      }
    }
    const now = performance.now();
    for (let dot = 0; dot < count; dot++) drawDot(dot, now);
  }

  function step(now: number): void {
    for (const dot of flipping) if (now >= flipsAt[dot]!) drawDot(dot, now);
    frame = flipping.size > 0 ? requestAnimationFrame(step) : 0;
  }

  function show(lights: Lights): void {
    const now = performance.now();
    for (let dot = 0; dot < count; dot++) {
      const light = lights.get(dot);
      const color = light?.color ?? OFF;
      if (next[dot] === color) continue;
      next[dot] = color;
      flipsAt[dot] = isStill ? 0 : now + (light?.delay ?? Math.random() * 160);
      flipping.add(dot);
    }
    frame ||= requestAnimationFrame(step);
  }

  layOut();
  const observer = new ResizeObserver(layOut);
  observer.observe(canvas);
  void document.fonts.ready.then(drawAll);

  return {
    isStill,
    show,
    release: () => observer.disconnect(),
    /** The dot under a point of the window. */
    find({ clientX, clientY }: PointerEvent | MouseEvent): number | undefined {
      const box = canvas.getBoundingClientRect();
      const x = Math.floor((clientX - box.left - left) / pitch);
      const y = Math.floor((clientY - box.top - top) / pitch);
      return x < 0 || y < 0 || y >= rows ? undefined : dotAt[x * rows + y];
    },
    /** Middle of a dot, inside of the canvas. */
    middleOf: (dot: number) => ({
      x: left + (column[dot]! + 0.5) * pitch,
      y: top + (row[dot]! + 0.5) * pitch,
    }),
    /** The mark of Codemap, from left to right. */
    mark(): Lights {
      const size = Math.floor(Math.min(columns, rows) / MARK.length);
      const x0 = Math.floor((columns - MARK.length * size) / 2);
      const y0 = Math.floor((rows - MARK.length * size) / 2);
      const lights: Lights = new Map();
      for (let dot = 0; dot < count; dot++) {
        const x = column[dot]! - x0;
        const y = row[dot]! - y0;
        if (MARK[Math.floor(y / size)]?.[Math.floor(x / size)] === "#") {
          lights.set(dot, { color: "#3b6cf6", delay: 100 + x * 8 });
        }
      }
      return lights;
    },
    /** One color for all dots, from left to right. */
    sweep: (dots: number[], color: string): Lights =>
      new Map(
        dots.map((dot) => [
          dot,
          { color, delay: column[dot]! * 4 + Math.random() * 120 },
        ]),
      ),
  };
}

type Key = keyof typeof questions;
/** A key, or a name from the field. */
type Question = Key | { name: string };

/** Puts the board into the panel. The result answers one question after the other. */
function createAnswers(
  panel: HTMLElement,
  data: WallData,
): (question: Question) => void {
  const find = <T extends HTMLElement>(selector: string): T =>
    panel.querySelector<T>(selector)!;
  const wall = readWall(data);
  const canvas = find<HTMLCanvasElement>("canvas");
  const board = createBoard(canvas, zonesOf(wall.files, wall.fileOf));
  const tip = find("[data-tip]");
  const input = find<HTMLInputElement>("[data-find] input");
  const keys = [...panel.querySelectorAll<HTMLElement>("[data-key]")];
  const answers = [...panel.querySelectorAll<HTMLElement>("[data-answer]")];
  let shown: Answer | undefined;
  let opening = 0;

  function open(key: Key): void {
    clearTimeout(opening);
    for (const button of keys) {
      button.setAttribute("aria-pressed", String(button.dataset.key === key));
    }
    for (const answer of answers) {
      answer.toggleAttribute("data-active", answer.dataset.answer === key);
    }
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

  function lightCallers(dot: number): Answer {
    const answer = wall.ask(dot);
    const lights: Lights = new Map(
      answer.own.map((own) => [own, { color: WHITE, delay: 0 }]),
    );
    shown = answer;
    const users = answer.uses.dots.map((user) => [user, 1] as const);
    for (const [caller, distance] of [...users, ...answer.callers]) {
      if (caller >= wall.count) continue;
      lights.set(caller, {
        color: BLUES[Math.min(distance, BLUES.length) - 1]!,
        delay: 70 + distance * 130 + Math.random() * 150,
      });
    }
    board.show(lights);
    return answer;
  }
  function askCallers(dot: number, closestTo?: string): void {
    open("uses");
    const answer = lightCallers(dot);
    const { number: count, text } = describeAnswer(wall, dot, answer);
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
    find("[data-active] [data-command]").textContent = callersCommand(
      wall,
      dot,
      answer.callers.size,
    );
    announce(`It is in ${wall.files[wall.fileOf[dot]!]}.`);
  }

  const start = Number(panel.dataset.start);
  const { tests, changes, unused, error } = data.answers;
  const lightAnswer: Record<Key, () => void> = {
    uses: () => askCallers(start),
    tests: () => board.show(board.sweep(tests.dots, BLUES[3]!)),
    changes: () =>
      board.show(
        new Map([
          ...board.sweep(changes.changedDots, WHITE),
          ...board.sweep(changes.addedDots, BLUES[3]!),
        ]),
      ),
    unused: () => board.show(board.sweep(unused.dots, BLUES[1]!)),
    error: () => board.show(board.sweep(error.dots, WHITE)),
  };
  const hideTip = (): void => {
    tip.hidden = true;
  };
  canvas.addEventListener("pointerleave", hideTip);
  canvas.addEventListener("pointermove", (event) => {
    const dot = board.find(event);
    if (dot === undefined) return hideTip();
    const distance = shown?.callers.get(dot);
    const isUser = shown?.uses.dots.includes(dot);
    const steps =
      distance === undefined
        ? isUser
          ? "\nuses it without a call"
          : ""
        : `\n${distance === 1 ? "direct caller" : `caller, ${distance} steps away`}`;
    tip.textContent = `${wall.labels[dot]}\n${wall.files[wall.fileOf[dot]!]}${steps}`;
    tip.hidden = false;
    const { x, y } = board.middleOf(dot);
    const room = canvas.clientWidth - tip.offsetWidth;
    const above = canvas.offsetTop + y - tip.offsetHeight - 12;
    const below = canvas.offsetTop + y + 12;
    tip.style.left = `${Math.min(room, Math.max(0, x - tip.offsetWidth / 2))}px`;
    tip.style.top = `${above < 0 ? below : above}px`;
  });
  canvas.addEventListener("click", (event) => {
    const dot = board.find(event);
    if (dot !== undefined) askCallers(dot);
  });

  const usersOf = (dot: number): number =>
    wall.edges[dot]!.size + wall.uses[dot]!.lines;
  const byCallers = [...wall.names.keys()].sort(
    (a, b) => usersOf(b) - usersOf(a),
  );
  /** The name as typed, else one that starts with it, else one that has it inside. */
  function dotNamed(text: string): number | undefined {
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
      const found = byCallers.find((dot) =>
        isMatch(wall.labels[dot]!, wall.names[dot]!),
      );
      if (found !== undefined) return found;
    }
    return undefined;
  }
  function askName(text: string): void {
    const dot = dotNamed(text);
    if (dot === undefined) {
      input.setCustomValidity("excalidraw has no function with this name");
      input.reportValidity();
    } else {
      askCallers(dot, wall.labels[dot] === text ? undefined : text);
    }
  }
  const names = new Set(
    byCallers.slice(0, 500).map((dot) => wall.labels[dot]!),
  );
  find("datalist").append(
    ...[...names].map((name) => new Option(undefined, name)),
  );

  if (board.isStill) {
    lightCallers(start);
  } else {
    board.show(board.mark());
    opening = window.setTimeout(() => lightCallers(start), OPENING);
  }
  // The site changes pages without a reload, so nothing else stops these.
  document.addEventListener(
    "astro:before-swap",
    () => {
      clearTimeout(opening);
      board.release();
    },
    { once: true },
  );

  return (question) => {
    if (typeof question === "object") return askName(question.name);
    shown = undefined;
    open(question);
    lightAnswer[question]();
    if (question !== "uses") announce();
  };
}

export async function startWall(panel: HTMLElement): Promise<void> {
  let answer: ((question: Question) => void) | undefined;
  let asked: Question | undefined;
  /** Before the data is there, the last question waits for it. */
  const ask = (question: Question): void => {
    asked = question;
    answer?.(question);
  };
  for (const button of panel.querySelectorAll<HTMLElement>("[data-key]")) {
    button.addEventListener("click", () => ask(button.dataset.key as Key));
  }
  const form = panel.querySelector("form")!;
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
  input.addEventListener("input", (event) => {
    input.setCustomValidity("");
    // A name that is picked from the list comes as one replacement, not as typing.
    const { inputType } = event as InputEvent;
    if (!inputType || inputType === "insertReplacementText") askTyped();
  });

  try {
    const response = await fetch(panel.dataset.src!);
    if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
    const data = (await response.json()) as WallData;
    if (!panel.isConnected) return;
    answer = createAnswers(panel, data);
    if (asked) answer(asked);
  } catch (error) {
    console.error(error);
    delete panel.dataset.live;
  }
}
