/** Turns the block and moves its pins while you scroll through their story. */
import type { Block, Light, Lights } from "../_home/block";
import type { WallData } from "../_home/callers";
import { number, readWall, shortAnswer } from "../_home/callers";
import { createGrid } from "../_home/grid";
import { BLUES, callerLights, WHITE } from "../_home/lights";
import { liftAt } from "./hand";

/** For each chapter, how far the block faces you. */
const TURNS: Record<string, number> = {
  start: 0,
  patent: 0.42,
  alone: 0.2,
  others: 0,
  islands: 0.9,
  height: 0.12,
  pull: 0.5,
  end: 0,
};
/** The text is in this part of a wide screen. */
const TEXT_WIDTH = 0.34;

const smooth = (share: number) => share * share * (3 - 2 * share);

/** The same foreign code on every visit. */
const seededRandom = (seed: number) => (): number => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

export const startStory = async (page: HTMLElement): Promise<void> => {
  const stop = new AbortController();
  const { signal } = stop;
  document.addEventListener("astro:before-swap", () => stop.abort(), {
    once: true,
  });
  const { fontFamily } = getComputedStyle(document.body);
  const [response, { createBlock }] = await Promise.all([
    fetch(page.dataset.src!),
    import("../_home/block"),
    document.fonts.load(`700 82px ${fontFamily}`),
  ]);
  if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
  const data = (await response.json()) as WallData;
  if (signal.aborted) return;

  const wall = readWall(data);
  const grid = createGrid(wall.files, wall.fileOf);
  const { columns, rows, cellOf, pinAt } = grid;
  const canvas = page.querySelector("canvas")!;
  const flag = page.querySelector<HTMLElement>("[data-flag]")!;
  const pulled = page.querySelector<HTMLElement>("[data-pulled]")!;
  const chapters = [...page.querySelectorAll<HTMLElement>("[data-chapter]")];
  const marks = [...page.querySelectorAll<HTMLElement>("[data-mark]")];
  const isStill = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isDark = () => document.documentElement.dataset.theme === "dark";
  const start = Number(page.dataset.start);
  const island = Number(page.dataset.island);
  let named: number | undefined;

  const block: Block = createBlock(canvas, {
    columns,
    rows,
    isDark: isDark(),
    isStill,
    textWidth: TEXT_WIDTH,
    onFrame() {
      const top = named === undefined ? undefined : block.topOf(cellOf[named]!);
      flag.hidden = top === undefined;
      if (top)
        flag.style.transform = `translate(${top.x}px, ${top.y}px) translate(-50%, calc(-100% - 14px))`;
    },
  });

  const ofPin = (pin: number): Lights => {
    named = pin;
    flag.textContent = wall.labels[pin]!;
    return callerLights(wall.ask(pin), wall, grid);
  };
  const hand = (): Lights => {
    const lights = new Map<number, Light>();
    for (let cell = 0; cell < columns * rows; cell++) {
      const [column, row] = [cell % columns, Math.floor(cell / columns)];
      const lift = liftAt(column - columns / 2, row - rows / 2 + 1);
      if (lift > 0)
        lights.set(cell, {
          at: 0.1 + (rows - row) * 0.012,
          color: WHITE,
          glow: 0,
          height: 1 + lift * 8,
        });
    }
    return lights;
  };
  const foreign = (): Lights => {
    const random = seededRandom(11);
    const lights = new Map<number, Light>();
    for (let group = 0; group < 26; group++) {
      const [x, y] = [random() * columns, random() * rows];
      for (let pin = 0; pin < 3 + random() * 12; pin++) {
        const column = Math.floor(x + (random() - 0.5) * 9);
        const row = Math.floor(y + (random() - 0.5) * 7);
        if (column < 0 || row < 0 || column >= columns || row >= rows) continue;
        const step = Math.floor(random() * BLUES.length);
        lights.set(row * columns + column, {
          at: random() * 0.4,
          color: BLUES[step]!,
          height: 5.8 - step * 0.6,
        });
      }
    }
    return lights;
  };
  const islands = (): Lights => {
    const folder = wall.files[island]!.replace(/[^/]*$/, "");
    const lights = new Map<number, Light>();
    wall.fileOf.forEach((file, pin) => {
      const isIsland = file === island;
      if (!isIsland && wall.files[file]!.replace(/[^/]*$/, "") !== folder)
        return;
      lights.set(cellOf[pin]!, {
        at: isIsland ? 0.45 : 0.1 + (cellOf[pin]! % columns) * 0.004,
        color: isIsland ? WHITE : BLUES[4]!,
        glow: isIsland ? 1.1 : 0.55,
        height: isIsland ? 6 : 2.2,
      });
    });
    return lights;
  };

  /** What a chapter shows. `isPast` is the second half of it. */
  const show = (name: string, isPast: boolean): void => {
    named = undefined;
    if (name === "patent") block.show(hand());
    else if (name === "alone") {
      named = start;
      flag.textContent = wall.labels[start]!;
      const alone = { at: 0.2, color: WHITE, glow: 1.5, height: 10.5 };
      block.show(new Map([[cellOf[start]!, alone]]));
    } else if (name === "others") block.show(isPast ? ofPin(start) : foreign());
    else if (name === "islands") block.show(islands());
    else block.show(ofPin(start));
  };

  const position = (): number => {
    const middle = innerHeight * (innerWidth > 960 ? 0.5 : 0.74);
    const at = chapters.map((chapter) => {
      const box = chapter.firstElementChild!.getBoundingClientRect();
      return box.top + box.height / 2 - middle;
    });
    const next = at.findIndex((distance) => distance > 0);
    if (next === 0) return 0;
    if (next === -1) return chapters.length - 1;
    const before = at[next - 1]!;
    return next - 1 - before / (at[next]! - before);
  };
  const nameOf = (index: number) =>
    chapters[Math.min(index, chapters.length - 1)]!.dataset.chapter!;

  let shown = "";
  const follow = (): void => {
    const at = position();
    const index = Math.floor(at);
    const way = Math.min(Math.max((at - index - 0.15) / 0.7, 0), 1);
    const share = isStill ? Math.round(way) : smooth(way);
    const [from, to] = [TURNS[nameOf(index)]!, TURNS[nameOf(index + 1)]!];
    block.turn(from + (to - from) * share);
    const now = Math.round(at);
    const state = `${nameOf(now)} ${at >= now}`;
    if (state !== shown) {
      const isSame = shown.split(" ")[0] === nameOf(now);
      shown = state;
      if (!isSame || nameOf(now) === "others") show(nameOf(now), at >= now);
    }
    marks.forEach((mark, order) => {
      mark.toggleAttribute("data-on", order <= now);
      if (order === now) mark.setAttribute("aria-current", "step");
      else mark.removeAttribute("aria-current");
    });
  };
  addEventListener("scroll", follow, { passive: true, signal });
  addEventListener("resize", follow, { signal });
  follow();

  // Pull one yourself, in every chapter.
  const pinUnder = (event: MouseEvent): number | undefined => {
    const pin = pinAt[block.cellUnder(event) ?? -1] ?? -1;
    return pin === -1 ? undefined : pin;
  };
  canvas.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType === "touch") return;
      const pin = pinUnder(event);
      block.lift(pin === undefined ? undefined : cellOf[pin]);
    },
    { signal },
  );
  canvas.addEventListener("pointerleave", () => block.lift(undefined), {
    signal,
  });
  const pull = (pin: number): void => {
    block.show(ofPin(pin));
    const answer = shortAnswer(wall.ask(pin));
    pulled.textContent = `${wall.labels[pin]}: ${number(answer.number)} ${answer.text}`;
  };
  canvas.addEventListener(
    "click",
    (event) => {
      const pin = pinUnder(event);
      if (pin !== undefined) pull(pin);
    },
    { signal },
  );
  const isInView = (cell: number): boolean => {
    const { x, y } = block.topOf(cell, 10)!;
    const { clientWidth: width, clientHeight: height } = canvas;
    const left = innerWidth > 960 ? 0.45 : 0.2;
    return x > width * left && x < width * 0.85 && y > 160 && y < height * 0.8;
  };
  page.querySelector("[data-pull]")!.addEventListener(
    "click",
    () => {
      const inView = [...wall.names.keys()].filter((pin) =>
        isInView(cellOf[pin]!),
      );
      // Most functions have few callers, so it takes some tries.
      for (let tries = 0; tries < 400; tries++) {
        const pin = inView[Math.floor(Math.random() * inView.length)] ?? start;
        if (wall.ask(pin).callers.size > 40) return pull(pin);
      }
      pull(start);
    },
    { signal },
  );

  const themes = new MutationObserver(() => block.setDark(isDark()));
  themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  signal.addEventListener("abort", () => {
    themes.disconnect();
    block.dispose();
  });
};
