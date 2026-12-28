/**
 * The pictures of the pins, which the home page shows until the pins are there:
 *
 *   bun run docs:build
 *   bun apps/docs/scripts/pin-pictures.ts <folder>
 *
 * It writes a page into the folder. Open the page in a browser with WebGL and wait for
 * its title "done": each canvas on it is one picture, and `data-name` is its name. Save
 * them as `public/pins/<name>.avif`, the phone ones on a screen with two pixels per point,
 * and the wide ones on both kinds of screens, with `-2x` behind the name for the second.
 *
 * `rest` is the block before the first answer, `answer` is the first answer. A picture
 * lies exactly under the pins, so take them again after a change in `block.ts`.
 */
import { join } from "node:path";

const [folder] = process.argv.slice(2);
if (!folder) throw new Error("usage: pin-pictures.ts <folder>");

const home = join(import.meta.dirname, "../pages/_home");
const source = `
import { createBlock } from "${home}/block";
import { createGrid } from "${home}/grid";
import { opening, wall } from "${home}/opening";
import { callerLights } from "${home}/lights";
import { PICTURES } from "${home}/pictures";
await document.fonts.load('700 82px "Inter Tight"');
const grid = createGrid(wall.files, wall.fileOf);
for (const [view, picture] of Object.entries(PICTURES)) {
  for (const theme of ["light", "dark"]) {
    for (const state of ["rest", "answer"]) {
      const canvas = document.createElement("canvas");
      canvas.dataset.name = [view, state, theme].join("-");
      canvas.style.cssText = \`display:block;width:\${picture.width * picture.unit}px;height:\${picture.height * picture.unit}px\`;
      document.body.append(canvas);
      const block = createBlock(canvas, { ...grid, isDark: theme === "dark", isStill: true, onFrame() {}, picture: { view, ...picture } });
      if (state === "answer") block.show(callerLights(opening, wall, grid));
      await new Promise((done) => setTimeout(done, 700));
    }
  }
}
document.title = "done";
`;
const entry = join(folder, "pin-pictures.entry.ts");
await Bun.write(entry, source);
/** The font of the site, for the name on the edge of the block. */
const dist = join(import.meta.dirname, "../dist");
const fontFile =
  /"Inter Tight-[^}]*?url\("\/codemap\/([^"]+)"\)[^}]*U\+0000-00FF[^}]*font-style:normal/.exec(
    (await Bun.file(join(dist, "index.html")).text()).replaceAll("}@", "}\n@"),
  )?.[1];
if (!fontFile) throw new Error("run `bun run docs:build` first");
const font = (await Bun.file(join(dist, fontFile)).bytes()).toBase64();

const { outputs } = await Bun.build({
  entrypoints: [entry],
  target: "browser",
});
const script = (await outputs[0]!.text()).replaceAll("</script", "<\\/script");
const page = join(folder, "pin-pictures.html");
await Bun.write(
  page,
  `<!doctype html><meta charset="utf-8"><title>drawing</title><style>@font-face{font-family:"Inter Tight";font-weight:400 900;src:url(data:font/woff2;base64,${font})}body{margin:0;font-family:"Inter Tight",sans-serif}</style><script type="module">${script}</script>`,
);
console.log(page);
