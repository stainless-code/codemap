/**
 * The block of steel pins, in three.js. It knows cells, heights and lights, and nothing
 * about functions: `pins.ts` says which cells stand up.
 */
import {
  AdditiveBlending,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  ExtrudeGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  LatheGeometry,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NeutralToneMapping,
  Path,
  PCFSoftShadowMap,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PMREMGenerator,
  Points,
  PointsMaterial,
  Raycaster,
  RepeatWrapping,
  Scene,
  Shape,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type { Material, Texture } from "three";

import { answerPath, bodyPath } from "../../components/brand/drawings";

/** How a pin stands. `at` is the time in seconds until it moves. */
export interface Light {
  height: number;
  color: string;
  /** 0 is bare steel, 1 is lit. The pin you ask about is brighter. */
  glow?: number;
  at?: number;
}
export type Lights = ReadonlyMap<number, Light>;

export interface Block {
  /** Every pin that isn't in `lights` goes down. */
  show(lights: Lights): void;
  /** Lifts the pins around a cell, like a hand under the block. */
  lift(cell: number | undefined): void;
  cellUnder(point: { clientX: number; clientY: number }): number | undefined;
  /** The top of a pin inside of the canvas, once it stands up, or if it rose this high. */
  topOf(cell: number, rise?: number): { x: number; y: number } | undefined;
  /** 0 is the block on the table, 1 is the block that faces you. */
  turn(progress: number): void;
  setDark(isDark: boolean): void;
  dispose(): void;
}

interface Options {
  columns: number;
  rows: number;
  isDark: boolean;
  /** Without motion, pins jump and don't spring. */
  isStill: boolean;
  onFrame(): void;
  /** On a wide screen, the part of the canvas on the left that has text on it. */
  textWidth?: number;
  /** For `scripts/pin-pictures.ts`: this part of the view and nothing else. */
  picture?: Picture;
}

/**
 * The size of the block depends on this unit: the height of the canvas, or 1/1.6 of its
 * width if that is less. A picture is measured in it, from the middle of the block, so
 * that the page can lay it exactly under the pins. `Pins.astro` has the same numbers.
 */
export interface Picture {
  view: "wide" | "phone";
  left: number;
  top: number;
  width: number;
  height: number;
}

const FIELD_OF_VIEW = 26;
/** Where the middle of the block lies on the table, in parts of the canvas from its middle. */
const TABLE = { wide: { x: 0.165, y: -0.055 }, phone: { x: 0.12, y: 0 } };
const WIDEST = 1.6;
/** Room for the header, and for the answer and the keys below the block. */
export const ROOM = { top: 72, bottom: 226, side: 48 };
const WIDE = 751;
const PIN = { radius: 0.43, length: 5.4 };
const FRAME = { rim: 2.4, lip: 1.75, corner: 3.2, depth: 5.6 };
const SPRING = { pull: 150, brake: 15 };
const HAND = { reach: 6, height: 1.5 };
/** Slower than this for a while, and the block goes without shadows and in low resolution. */
const SLOW_FRAME = 45;

function pinShape(): LatheGeometry {
  const { radius, length } = PIN;
  const profile = [new Vector2(0, 0)];
  for (let i = 0; i <= 3; i++) {
    const angle = (i / 3) * (Math.PI / 2);
    profile.push(
      new Vector2(
        Math.sin(angle) * radius * 0.55 + (i ? radius * 0.45 : 0),
        -(1 - Math.cos(angle)) * 0.26,
      ),
    );
  }
  profile.push(new Vector2(radius, -length));
  return new LatheGeometry(profile.reverse(), 11);
}

function canvasTexture(
  width: number,
  height: number,
  draw: (context: CanvasRenderingContext2D) => void,
): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext("2d")!);
  return new CanvasTexture(canvas);
}

/** The same scratches on every visit, and in the pictures. */
const seededRandom = (seed: number) => (): number => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

const brushedSteel = (): CanvasTexture => {
  const random = seededRandom(7);
  const texture = canvasTexture(1024, 1024, (context) => {
    context.fillStyle = "#808080";
    context.fillRect(0, 0, 1024, 1024);
    for (let i = 0; i < 9000; i++) {
      const grey = Math.floor(random() * 255);
      const [x, y] = [random() * 1024, random() * 1024];
      const length = 200 + random() * 700;
      context.fillStyle = `rgba(${grey},${grey},${grey},0.16)`;
      context.fillRect(x, y, length, 1);
      context.fillRect(x - 1024, y, length, 1);
    }
  });
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.repeat.set(1 / 90, 1 / 26);
  texture.anisotropy = 8;
  return texture;
};

const softDot = (): CanvasTexture =>
  canvasTexture(64, 64, (context) => {
    const light = context.createRadialGradient(32, 32, 0, 32, 32, 32);
    light.addColorStop(0, "rgba(255,255,255,.55)");
    light.addColorStop(0.35, "rgba(255,255,255,.16)");
    light.addColorStop(1, "rgba(255,255,255,0)");
    context.fillStyle = light;
    context.fillRect(0, 0, 64, 64);
  });

const softShadow = (): CanvasTexture =>
  canvasTexture(1024, 512, (context) => {
    // Safari has no `filter` for a canvas, so the blur is a shadow of a shape outside.
    context.shadowColor = "#000";
    context.shadowOffsetX = 2048;
    for (const [blur, alpha, inset] of [
      [68, 1, 0],
      [24, 0.55, 8],
    ] as const) {
      context.shadowBlur = blur;
      context.globalAlpha = alpha;
      context.beginPath();
      context.roundRect(
        150 + inset - 2048,
        130 + inset,
        724 - 2 * inset,
        252 - 1.5 * inset,
        28,
      );
      context.fill();
    }
  });

/** Soft boxes around the block, for the metal to reflect. */
function studio(renderer: WebGLRenderer, isDark: boolean): Texture {
  const scene = new Scene();
  scene.background = new Color(isDark ? 0x08080a : 0x3a3a3c);
  const boxes: [
    size: [number, number],
    at: [number, number, number],
    number,
  ][] = [
    [[70, 16], [-6, 40, -34], isDark ? 7 : 11],
    [[10, 60], [-50, 18, 6], isDark ? 3 : 7],
    [[6, 46], [52, 16, -14], isDark ? 2.4 : 6],
    [[120, 7], [0, 10, 70], isDark ? 4.5 : 3.2],
    [[40, 40], [14, 60, 16], isDark ? 0.25 : 1.5],
    // The floor. Seen from above, the side of the block reflects it: without it, that side is
    // black on black in the dark.
    [[200, 200], [0, -40, 0], isDark ? 0.23 : 0.35],
  ];
  for (const [size, at, brightness] of boxes) {
    const box = new Mesh(
      new PlaneGeometry(...size),
      new MeshBasicMaterial({
        color: new Color(brightness, brightness, brightness),
        side: DoubleSide,
      }),
    );
    box.position.set(...at);
    box.lookAt(0, 0, 0);
    scene.add(box);
  }
  const generator = new PMREMGenerator(renderer);
  const { texture } = generator.fromScene(scene, 0.02);
  generator.dispose();
  disposeAll(scene);
  return texture;
}

function disposeAll(root: Scene): void {
  root.traverse((node) => {
    if (!(node instanceof Mesh || node instanceof Points)) return;
    node.geometry.dispose();
    for (const material of [node.material].flat() as Material[]) {
      for (const value of Object.values(material)) {
        if (value instanceof CanvasTexture) value.dispose();
      }
      material.dispose();
    }
  });
}

/** Steel that lights up from the inside, a color for each pin. */
function litSteel(): {
  material: MeshStandardMaterial;
  dark: { value: number };
} {
  const dark = { value: 0 };
  const material = new MeshStandardMaterial({ metalness: 1, roughness: 0.2 });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDark = dark;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute float aGlow; attribute vec3 aColor;
        varying float vGlow; varying vec3 vLight; varying float vAlong; varying float vUp;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vGlow = aGlow; vLight = aColor; vAlong = position.y;
        vUp = (instanceMatrix * vec4(position, 1.0)).y;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying float vGlow; varying vec3 vLight; varying float vAlong; varying float vUp;
        uniform float uDark;`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        diffuseColor.rgb *= mix(0.05, 1.0, smoothstep(-1.6, 0.15, vUp));
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vLight * 1.15, vGlow * 0.92);`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
        float cap = smoothstep(-0.34, -0.05, vAlong);
        float side = smoothstep(-5.0, 0.0, vAlong);
        totalEmissiveRadiance += vLight * vGlow
          * (cap * mix(0.5, 1.05, uDark) + side * mix(0.2, 0.32, uDark));`,
      );
  };
  return { material, dark };
}

function frameShape(halfWidth: number, halfDepth: number): Shape {
  const { corner: r, lip } = FRAME;
  const [left, right] = [-halfWidth, halfWidth];
  const [bottom, top] = [-halfDepth, halfDepth];
  const shape = new Shape();
  shape.moveTo(left + r, bottom);
  shape.lineTo(right - r, bottom);
  shape.absarc(right - r, bottom + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(right, top - r);
  shape.absarc(right - r, top - r, r, 0, Math.PI / 2, false);
  shape.lineTo(left + r, top);
  shape.absarc(left + r, top - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(left, bottom + r);
  shape.absarc(left + r, bottom + r, r, Math.PI, Math.PI * 1.5, false);
  const hole = new Path();
  hole.moveTo(left + lip, bottom + lip);
  hole.lineTo(left + lip, top - lip);
  hole.lineTo(right - lip, top - lip);
  hole.lineTo(right - lip, bottom + lip);
  hole.closePath();
  shape.holes.push(hole);
  return shape;
}

/** Throws where there is no WebGL. */
export function createBlock(
  canvas: HTMLCanvasElement,
  { columns, rows, isDark, isStill, onFrame, picture, textWidth = 0 }: Options,
): Block {
  const renderer = new WebGLRenderer({
    canvas,
    alpha: true,
    antialias: true,
    powerPreference: "high-performance",
  });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;
  renderer.toneMapping = NeutralToneMapping;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 1, 600);
  const block = new Group();
  scene.add(block);

  const count = columns * rows;
  const xOf = (cell: number) => (cell % columns) - (columns - 1) / 2;
  const zOf = (cell: number) => Math.floor(cell / columns) - (rows - 1) / 2;
  const halfWidth = columns / 2 + FRAME.rim;
  const halfDepth = rows / 2 + FRAME.rim;

  // ---- the pins, and a soft light above each lit one for the dark theme
  const shape = pinShape();
  const glows = new InstancedBufferAttribute(new Float32Array(count), 1);
  const colors = new InstancedBufferAttribute(new Float32Array(count * 3), 3);
  shape.setAttribute("aGlow", glows);
  shape.setAttribute("aColor", colors);
  const { material: steel, dark } = litSteel();
  const pins = new InstancedMesh(shape, steel, count);
  pins.castShadow = pins.receiveShadow = true;
  pins.frustumCulled = false;
  block.add(pins);

  const halos = new BufferGeometry();
  const haloAt = new BufferAttribute(new Float32Array(count * 3), 3);
  const haloColor = new BufferAttribute(new Float32Array(count * 3), 3);
  halos.setAttribute("position", haloAt);
  halos.setAttribute("color", haloColor);
  const halo = new Points(
    halos,
    new PointsMaterial({
      blending: AdditiveBlending,
      depthWrite: false,
      map: softDot(),
      opacity: 0.5,
      size: 5.2,
      transparent: true,
      vertexColors: true,
    }),
  );
  halo.frustumCulled = false;
  block.add(halo);

  // ---- the steel around them
  const brush = brushedSteel();
  const frameSteel = new MeshPhysicalMaterial({
    anisotropy: 0.5,
    bumpMap: brush,
    bumpScale: 0.35,
    metalness: 1,
    roughness: 0.52,
    roughnessMap: brush,
  });
  frameSteel.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying float vDeep;")
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvDeep = position.z;",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying float vDeep;")
      .replace(
        "#include <color_fragment>",
        "#include <color_fragment>\ndiffuseColor.rgb *= mix(1.0, 0.62, smoothstep(0.2, 6.0, vDeep));",
      );
  };
  const frame = new Mesh(
    new ExtrudeGeometry(frameShape(halfWidth, halfDepth), {
      bevelEnabled: true,
      bevelSegments: 5,
      bevelSize: 0.3,
      bevelThickness: 0.3,
      curveSegments: 20,
      depth: FRAME.depth,
    }),
    frameSteel,
  );
  frame.rotation.x = Math.PI / 2;
  frame.position.y = 0.15;
  frame.castShadow = frame.receiveShadow = true;
  block.add(frame);

  const screwSteel = new MeshStandardMaterial({
    color: 0xb9b9b6,
    metalness: 1,
    roughness: 0.3,
  });
  const slotInk = new MeshBasicMaterial({ color: 0x1a1a1a });
  const screwShape = new CylinderGeometry(0.5, 0.5, 0.24, 28);
  const slotShape = new BoxGeometry(0.78, 0.05, 0.13);
  for (const [x, z, turn] of [
    [-1, -1, 0.5],
    [-1, 1, 1.2],
    [1, -1, 1.6],
    [1, 1, 2.3],
  ] as const) {
    const screw = new Mesh(screwShape, screwSteel);
    screw.position.set(x * (halfWidth - 1.32), 0.5, z * (halfDepth - 1.32));
    screw.castShadow = true;
    const slot = new Mesh(slotShape, slotInk);
    slot.position.copy(screw.position);
    slot.position.y += 0.11;
    slot.rotation.y = turn;
    block.add(screw, slot);
  }

  /** The logo, cut into the front edge. */
  const plate = canvasTexture(4096, 192, () => {});
  plate.colorSpace = SRGBColorSpace;
  plate.anisotropy = 16;
  const engraving = new Mesh(
    new PlaneGeometry(halfWidth * 2, (halfWidth * 2 * 192) / 4096),
    new MeshBasicMaterial({ map: plate, toneMapped: false, transparent: true }),
  );
  engraving.position.set(0, -2.6, halfDepth + 0.33);
  block.add(engraving);
  let isNight = isDark;
  function engrave(): void {
    const context = (plate.image as HTMLCanvasElement).getContext("2d")!;
    const ink = isNight ? "rgba(214,215,220,.62)" : "rgba(16,16,16,.62)";
    context.clearRect(0, 0, 4096, 192);
    context.save();
    context.translate(1500, 40);
    context.scale(2.35, 2.35);
    context.fillStyle = ink;
    context.fill(new Path2D(bodyPath("codemap")));
    context.fillStyle = isNight ? "#7ea2ff" : "#2f62f0";
    context.fill(new Path2D(answerPath("codemap")));
    context.restore();
    context.fillStyle = ink;
    context.font = `700 82px ${getComputedStyle(document.body).fontFamily}`;
    context.textBaseline = "middle";
    context.fillText("Codemap", 1622, 100);
    plate.needsUpdate = true;
    draw();
  }

  const floor = new Mesh(
    new PlaneGeometry(columns + 2, rows + 2),
    new MeshStandardMaterial({
      color: 0x050506,
      metalness: 0.2,
      roughness: 0.9,
    }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.7;
  floor.receiveShadow = true;
  block.add(floor);
  const groundInk = new MeshBasicMaterial({
    color: 0x000000,
    depthWrite: false,
    map: softShadow(),
    toneMapped: false,
    transparent: true,
  });
  const ground = new Mesh(
    new PlaneGeometry(columns * 1.41, rows * 2.03),
    groundInk,
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(3, -6.6, 3);
  block.add(ground);

  const sun = new DirectionalLight(0xffffff, 2);
  sun.position.set(-46, 70, -34);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, {
    bottom: -60,
    far: 190,
    left: -85,
    near: 10,
    right: 85,
    top: 60,
  });
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  sun.shadow.radius = 5;
  scene.add(sun);

  function setDark(value: boolean): void {
    isNight = value;
    scene.environment?.dispose();
    scene.environment = studio(renderer, value);
    scene.environmentIntensity = 0.95;
    steel.color.set(value ? 0x9a9ba1 : 0xe2e2e0);
    steel.roughness = value ? 0.24 : 0.2;
    frameSteel.envMapIntensity = value ? 1.9 : 1.75;
    frameSteel.color.set(value ? 0x9b9ca3 : 0xc6c6c3);
    sun.intensity = value ? 1.3 : 1.9;
    groundInk.opacity = value ? 0.9 : 0.62;
    renderer.toneMappingExposure = value ? 1.05 : 1;
    dark.value = value ? 1 : 0;
    halo.visible = value;
    engrave();
  }

  // ---- movement: each pin is a spring with its own start
  const height = new Float32Array(count);
  const speed = new Float32Array(count);
  const goal = new Float32Array(count);
  const glowGoal = new Float32Array(count);
  const startsAt = new Float32Array(count);
  const hand = new Float32Array(count);
  const isResting = new Uint8Array(count);
  const place = new Matrix4();
  const color = new Color();
  let clock = 0;
  let last = 0;
  let request = 0;
  let isDirty = true;
  let isGone = false;
  /** The pins are lower when the block faces you, so that they don't hide each other. */
  let scale = 1;
  let slowFrames = 0;
  let isLight = false;

  function draw(): void {
    isDirty = true;
    if (!isGone) request ||= requestAnimationFrame(step);
  }
  function setPin(cell: number): void {
    place.makeTranslation(xOf(cell), height[cell]! * scale, zOf(cell));
    pins.setMatrixAt(cell, place);
    haloAt.setXYZ(cell, xOf(cell), height[cell]! * scale + 0.1, zOf(cell));
    const lit = Math.min(1, glows.getX(cell));
    haloColor.setXYZ(
      cell,
      colors.getX(cell) * lit,
      colors.getY(cell) * lit,
      colors.getZ(cell) * lit,
    );
  }
  /** Moves one pin on. The result says whether it goes on moving. */
  function movePin(cell: number, time: number): boolean {
    const isWaiting = clock < startsAt[cell]!;
    // A pin on its way down doesn't wait for the next answer.
    const target =
      (isWaiting && goal[cell]! > 0 ? height[cell]! : goal[cell]!) +
      hand[cell]!;
    const light = isWaiting ? 0 : glowGoal[cell]!;
    const glow = glows.getX(cell);
    if (isStill) {
      height[cell] = target;
      glows.setX(cell, light);
      return isWaiting;
    }
    speed[cell]! +=
      ((target - height[cell]!) * SPRING.pull - speed[cell]! * SPRING.brake) *
      time;
    height[cell]! += speed[cell]! * time;
    glows.setX(cell, glow + (light - glow) * Math.min(1, time * 9));
    return (
      isWaiting ||
      Math.abs(speed[cell]!) > 0.002 ||
      Math.abs(target - height[cell]!) > 0.002 ||
      Math.abs(light - glow) > 0.004
    );
  }
  function step(now: number): void {
    request = 0;
    const passed = now - last;
    const time = Math.min(0.033, passed / 1000);
    last = now;
    clock += time;
    let isMoving = false;
    for (let cell = 0; cell < count; cell++) {
      if (isResting[cell] && !isDirty) continue;
      const goesOn = movePin(cell, time);
      isResting[cell] = goesOn ? 0 : 1;
      isMoving ||= goesOn;
      setPin(cell);
    }
    pins.instanceMatrix.needsUpdate = true;
    glows.needsUpdate = colors.needsUpdate = true;
    haloAt.needsUpdate = haloColor.needsUpdate = true;
    isDirty = false;
    renderer.render(scene, camera);
    onFrame();
    if (!isMoving) return;
    if (!isLight && passed < 1000) {
      slowFrames = passed > SLOW_FRAME ? slowFrames + 1 : 0;
      if (slowFrames > 12) goLight();
    }
    request ||= requestAnimationFrame(step);
  }
  function wake(): void {
    if (request === 0) last = performance.now();
    draw();
  }
  function goLight(): void {
    isLight = true;
    sun.castShadow = false;
    resize();
  }

  // ---- the camera
  let progress = 0;
  function look(): void {
    const { clientWidth: width, clientHeight: depth } = canvas;
    if (width === 0 || depth === 0) return;
    const isWide = picture ? picture.view === "wide" : innerWidth >= WIDE;
    const p = isWide ? progress : 0;
    const eased = p * p * (3 - 2 * p);
    const between = (from: number, to: number) => from + (to - from) * eased;
    camera.aspect = picture ? WIDEST : width / depth;
    // Beside a text there are no keys below the block.
    const bottom = textWidth > 0 ? ROOM.side : ROOM.bottom;
    const room = depth - ROOM.top - bottom;
    const pixels = Math.min(
      (width * (1 - textWidth) - 2 * ROOM.side) / (halfWidth * 2),
      room / (halfDepth * 2),
    );
    const half = Math.tan((FIELD_OF_VIEW / 2) * (Math.PI / 180));
    const facing = width / pixels / (2 * half * camera.aspect) + 3;
    const distance = isWide ? between(170, facing) : 172;
    const angle = isWide ? between(0.7, 1.5) : 0.8;
    block.rotation.y = isWide ? between(-0.5, 0) : -0.62;
    camera.position.set(
      0,
      Math.sin(angle) * distance,
      Math.cos(angle) * distance,
    );
    camera.lookAt(isWide ? between(-4, 0) : 0, 0, 0);
    // Smaller, not further away: that would change the perspective, and the picture with it.
    camera.zoom = isWide ? between(Math.min(1, camera.aspect / WIDEST), 1) : 1;
    const middle = (ROOM.top + room / 2) / depth;
    const { x, y } = isWide ? TABLE.wide : TABLE.phone;
    if (picture) {
      const unit = depth / picture.height;
      camera.setViewOffset(
        WIDEST * unit,
        unit,
        (WIDEST / 2 + picture.left) * unit,
        (0.5 + picture.top) * unit,
        width,
        depth,
      );
    } else {
      camera.setViewOffset(
        width,
        depth,
        -width * between(x + textWidth * 0.36, textWidth / 2),
        depth * between(-y, isWide ? 0.5 - middle : 0),
        width,
        depth,
      );
    }
    camera.updateProjectionMatrix();
    scale = 1 - 0.68 * eased;
    wake();
  }
  function resize(): void {
    renderer.setPixelRatio(isLight ? 1 : Math.min(devicePixelRatio, 2));
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    look();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  const ray = new Raycaster();
  const surface = new Plane(new Vector3(0, 1, 0), -1.2);
  const point = new Vector3();

  setDark(isDark);
  resize();
  void document.fonts.ready.then(() => {
    if (!isGone) engrave();
  });

  return {
    setDark,
    show(lights) {
      for (let cell = 0; cell < count; cell++) {
        const light = lights.get(cell);
        isResting[cell] = 0;
        goal[cell] = light?.height ?? 0;
        glowGoal[cell] = light ? (light.glow ?? 1) : 0;
        startsAt[cell] =
          clock + (isStill ? 0 : (light?.at ?? Math.random() * 0.15));
        if (light) color.set(light.color).toArray(colors.array, cell * 3);
      }
      wake();
    },
    lift(cell) {
      const { reach, height: up } = HAND;
      hand.fill(0);
      if (cell !== undefined && !isStill) {
        const [column, row] = [cell % columns, Math.floor(cell / columns)];
        for (let y = Math.max(0, row - reach); y <= row + reach; y++) {
          for (let x = Math.max(0, column - reach); x <= column + reach; x++) {
            const away = Math.hypot(x - column, y - row);
            if (x >= columns || y >= rows || away >= reach) continue;
            hand[y * columns + x] =
              (up * (Math.cos((away / reach) * Math.PI) + 1)) / 2;
          }
        }
      }
      isResting.fill(0);
      wake();
    },
    cellUnder({ clientX, clientY }) {
      const box = canvas.getBoundingClientRect();
      ray.setFromCamera(
        new Vector2(
          ((clientX - box.left) / box.width) * 2 - 1,
          1 - ((clientY - box.top) / box.height) * 2,
        ),
        camera,
      );
      if (!ray.ray.intersectPlane(surface, point)) return undefined;
      block.worldToLocal(point);
      const column = Math.round(point.x + (columns - 1) / 2);
      const row = Math.round(point.z + (rows - 1) / 2);
      const isInside =
        column >= 0 && row >= 0 && column < columns && row < rows;
      return isInside ? row * columns + column : undefined;
    },
    topOf(cell, rise = height[cell]!) {
      if (rise < 3) return undefined;
      point.set(xOf(cell), rise * scale + 0.2, zOf(cell));
      block.localToWorld(point).project(camera);
      return {
        x: ((point.x + 1) / 2) * canvas.clientWidth,
        y: ((1 - point.y) / 2) * canvas.clientHeight,
      };
    },
    turn(value) {
      if (value === progress) return;
      progress = value;
      look();
    },
    dispose() {
      isGone = true;
      cancelAnimationFrame(request);
      observer.disconnect();
      scene.environment?.dispose();
      disposeAll(scene);
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
