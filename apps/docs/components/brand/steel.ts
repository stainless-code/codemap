/**
 * The logos in real 3D steel, for the stage on /brand.
 *
 * Loaded with a dynamic import, so three.js only reaches that page. It draws a
 * frame when something moves and stops when it settles. The pictures in
 * `public/brand/` are renders of the same scene.
 */
import * as THREE from "three";

import { CORNER, DRAWINGS, roundedCorners, STEEL_COLORS } from "./drawings";
import type { Mark, Shape, ToolMark } from "./drawings";

export type Finish = "engraved" | "black" | "milled" | "tinted";

export interface SteelStage {
  show: (mark: Mark, finish: Finish) => void;
  play: () => void;
  /** The current view as a transparent PNG data URL. */
  snapshot: (size: number) => string;
  dispose: () => void;
}

interface Part {
  mesh: THREE.Mesh;
  home: THREE.Vector3;
  /** Middle of the part, so it can shrink in place. */
  center: THREE.Vector3;
  order: number;
  role: "body" | "answer" | "fixed";
  /** Turns with the company mark's dial. */
  dial?: boolean;
  /** Sits in an engraving and can light up. */
  light?: THREE.MeshPhysicalMaterial;
}

type SteelOptions = THREE.MeshPhysicalMaterialParameters;

const STEEL = "#d8d7d2";
const BLACK_STEEL = "#5a5a58";
const PLATE_HALF = 31;
const REST_TILT = { x: 0.32, y: -0.43 };
/** Longest motion, in seconds. */
const MOTION = 2.4;

const easeOut = (t: number): number =>
  t <= 0 ? 0 : t >= 1 ? 1 : 1 - (1 - t) ** 4;
const overshoot = (t: number): number =>
  t <= 0 ? 0 : t >= 1 ? 1 : 1 + 2.4 * (t - 1) ** 3 + 1.4 * (t - 1) ** 2;
const pulse = (t: number, length: number): number =>
  t <= 0 || t >= length ? 0 : Math.sin((t / length) * Math.PI);

/** Seeded, so the brushing looks the same on every visit. */
const seededRandom = (seed: number) => () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
};

/** Long fine scratches, for the roughness and bump maps and for the color. */
const brushedTexture = (
  random: () => number,
  use: "surface" | "color",
): THREE.CanvasTexture => {
  const color = use === "color";
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color ? "#f2f2f2" : "#8a8a8a";
  context.fillRect(0, 0, 1024, 1024);
  for (let i = 0; i < 15000; i++) {
    const tone = color ? (random() < 0.5 ? 120 : 255) : random() * 255;
    const alpha = color ? 0.02 + random() * 0.055 : 0.05 + random() * 0.16;
    context.fillStyle = `rgba(${tone | 0},${tone | 0},${tone | 0},${alpha})`;
    context.fillRect(
      random() * 1400 - 200,
      random() * 1024,
      120 + random() * 900,
      random() < 0.9 ? 1 : 2,
    );
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / 72, 1 / 72);
  texture.offset.set(0.5, 0.5);
  texture.anisotropy = 16;
  if (color) {
    texture.colorSpace = THREE.SRGBColorSpace;
  }
  return texture;
};

/** What the metal reflects: soft boxes where each face looks, dark in between. */
const photoStudio = (
  renderer: THREE.WebGLRenderer,
): THREE.WebGLRenderTarget => {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#b4b6b8");
  // width, height, x, y, z, color, brightness
  const boxes = [
    [13, 7, -1, 10, 2, "#ffffff", 3.2],
    [9, 5.5, -8.2, -2.8, 5.4, "#ffffff", 3],
    [5, 5, -10, 3, 3, "#8d8f91", 0.7],
    [8, 3, -4, -8.5, 5, "#7b7d7f", 0.6],
    [1.6, 14, -10.5, 2, -1, "#ffffff", 4],
    [2, 13, 10.5, 1, 2, "#fffaf2", 2.6],
    [15, 4, 0, 3.6, 10.5, "#ffffff", 2.5],
    [15, 3, 0, -3.6, 11, "#85878a", 0.8],
    [5, 8, 9, -3, 7, "#ffffff", 1.25],
  ] as const;
  for (const [width, height, x, y, z, color, brightness] of boxes) {
    const box = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color).multiplyScalar(brightness),
        side: THREE.DoubleSide,
      }),
    );
    box.position.set(x, y, z);
    box.lookAt(0, 0, 0);
    scene.add(box);
  }
  const generator = new THREE.PMREMGenerator(renderer);
  const target = generator.fromScene(scene, 0.03);
  generator.dispose();
  scene.traverse((node) => {
    if (node instanceof THREE.Mesh) {
      node.geometry.dispose();
      node.material.dispose();
    }
  });
  return target;
};

/** From the 48 grid, y down, to the scene, y up and centered. */
const toScene = (x: number, y: number): [number, number] => [x - 24, 24 - y];

const toShape = (drawn: Shape): THREE.Shape => {
  const shape = new THREE.Shape();
  if (drawn.kind === "disc") {
    const [x, y] = toScene(drawn.x, drawn.y);
    shape.absarc(x, y, drawn.r, 0, Math.PI * 2);
    return shape;
  }
  if (drawn.kind === "bowl") {
    const [left, top] = toScene(drawn.left, drawn.top);
    const [x, y] = toScene(drawn.x, drawn.y);
    const bottom = top - 2 * drawn.outer;
    shape.moveTo(left + CORNER, top);
    shape.lineTo(x, top);
    shape.absarc(x, y, drawn.outer, Math.PI / 2, -Math.PI / 2, true);
    shape.lineTo(left + CORNER, bottom);
    shape.quadraticCurveTo(left, bottom, left, bottom + CORNER);
    shape.lineTo(left, top - CORNER);
    shape.quadraticCurveTo(left, top, left + CORNER, top);
    const hole = new THREE.Path();
    hole.absarc(x, y, drawn.inner, 0, Math.PI * 2);
    shape.holes.push(hole);
    return shape;
  }
  roundedCorners(drawn.points).forEach(([start, corner, end], index) => {
    const from = toScene(start[0], start[1]);
    if (index === 0) {
      shape.moveTo(...from);
    } else {
      shape.lineTo(...from);
    }
    shape.quadraticCurveTo(
      ...toScene(corner[0], corner[1]),
      ...toScene(end[0], end[1]),
    );
  });
  shape.closePath();
  return shape;
};

const scaledPoints = (path: THREE.Path, scale: number): THREE.Vector2[] =>
  path.getPoints(48).map((point) => point.multiplyScalar(scale));

const roundPath = (x: number, y: number, r: number): THREE.Path => {
  const path = new THREE.Path();
  path.absarc(x, y, r, 0, Math.PI * 2);
  return path;
};

const plateShape = (radius: number, edge = PLATE_HALF): THREE.Shape => {
  const inner = edge - radius;
  const shape = new THREE.Shape();
  shape.moveTo(-inner, -edge);
  shape.lineTo(inner, -edge);
  shape.absarc(inner, -inner, radius, -Math.PI / 2, 0);
  shape.lineTo(edge, inner);
  shape.absarc(inner, inner, radius, 0, Math.PI / 2);
  shape.lineTo(-inner, edge);
  shape.absarc(-inner, inner, radius, Math.PI / 2, Math.PI);
  shape.lineTo(-edge, -inner);
  shape.absarc(-inner, -inner, radius, Math.PI, Math.PI * 1.5);
  return shape;
};

const solid = (
  shape: THREE.Shape,
  height: number,
  bevel = 0.45,
  segments = 4,
): THREE.ExtrudeGeometry => {
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: height - 2 * bevel,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelOffset: -bevel,
    bevelSegments: segments,
    curveSegments: 48,
  });
  geometry.translate(0, 0, bevel);
  return geometry;
};

/** Throws when the browser has no WebGL. The page then keeps its picture. */
export const createSteelStage = (canvas: HTMLCanvasElement): SteelStage => {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
  });
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(24, 1, 10, 600);
  const rig = new THREE.Group();
  scene.add(rig);

  const key = new THREE.DirectionalLight("#ffffff", 1.15);
  key.position.set(-34, 60, 70);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 7;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 0.05;
  Object.assign(key.shadow.camera, {
    left: -55,
    right: 55,
    top: 55,
    bottom: -55,
    near: 1,
    far: 220,
  });
  scene.add(key);

  const studio = photoStudio(renderer);
  const envMap = studio.texture;
  const random = seededRandom(77);
  const surface = brushedTexture(random, "surface");
  const streaks = brushedTexture(random, "color");

  /**
   * Brushed metal. A flat face reflects one flat tone, and real plate is never
   * perfectly flat, so the shader leans its normals out a little.
   */
  const metal = (
    color: string,
    options: SteelOptions = {},
  ): THREE.MeshPhysicalMaterial => {
    const material = new THREE.MeshPhysicalMaterial({
      envMap,
      map: streaks,
      color,
      metalness: 1,
      roughness: 0.42,
      roughnessMap: surface,
      bumpMap: surface,
      bumpScale: 0.6,
      anisotropy: 0.6,
      envMapIntensity: 1.85,
      ...options,
    });
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vLean;")
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\nvLean = normalMatrix * vec3(position.xy * 0.011, 0.0) * smoothstep(0.7, 1.0, abs(normal.z));",
        );
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vLean;")
        .replace(
          "#include <normal_fragment_maps>",
          "#include <normal_fragment_maps>\nnormal = normalize(normal + vLean);",
        );
    };
    return material;
  };

  const matte = (color: string): THREE.MeshStandardMaterial =>
    new THREE.MeshStandardMaterial({
      envMap,
      envMapIntensity: 0.3,
      color,
      roughness: 0.85,
    });

  let parts: Part[] = [];
  let glow: THREE.MeshBasicMaterial | null = null;
  let current: { mark: Mark; finish: Finish } = {
    mark: "stainless",
    finish: "engraved",
  };

  const add = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    part: Partial<Part> = {},
  ): THREE.Mesh => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    rig.add(mesh);
    parts.push({
      mesh,
      home: new THREE.Vector3(),
      center: new THREE.Vector3(),
      order: 0,
      role: "fixed",
      ...part,
    });
    return mesh;
  };

  const addScrew = (x: number, y: number, radius: number, black: boolean) => {
    const head = add(
      new THREE.CylinderGeometry(radius, radius, 1.6, 40).rotateX(Math.PI / 2),
      metal(black ? "#8c8c89" : "#bdbcb7", {
        roughness: 0.44,
        anisotropy: 0,
        envMapIntensity: 1.05,
      }),
    );
    head.position.set(x, y, 4.9);
    const slot = add(
      new THREE.BoxGeometry(radius * 1.5, 0.66, 0.5),
      matte("#161616"),
    );
    slot.position.set(x, y, 5.62);
    slot.rotation.z = x * y > 0 ? 0.7 : -0.5;
  };

  /**
   * Closes an engraved plate from behind: a steel cover, and the dark floor you
   * see through the cuts. Every face gets a depth of its own. Two at the same
   * depth flicker.
   */
  const addBack = (radius: number, steel: THREE.Material, floor: string) => {
    const inset = 1.6;
    const cover = add(
      solid(plateShape(radius - inset, PLATE_HALF - inset), 1.5, 0.3, 3),
      steel,
    );
    cover.position.z = -0.6;
    const floorMesh = add(new THREE.BoxGeometry(51, 51, 1), matte(floor));
    floorMesh.position.z = 1;
  };

  /** Light spilling over the edges of the lit part, never over the part. */
  const addGlow = (
    color: string,
    height: number,
    draw: (context: CanvasRenderingContext2D) => void,
  ): THREE.Mesh => {
    const picture = document.createElement("canvas");
    picture.width = 512;
    picture.height = 512;
    const context = picture.getContext("2d")!;
    context.fillStyle = color;
    for (const [blur, alpha] of [
      [32, 0.7],
      [13, 0.6],
    ]) {
      context.filter = `blur(${blur}px)`;
      context.globalAlpha = alpha!;
      draw(context);
    }
    context.filter = "none";
    context.globalAlpha = 1;
    context.globalCompositeOperation = "destination-out";
    draw(context);
    const map = new THREE.CanvasTexture(picture);
    map.colorSpace = THREE.SRGBColorSpace;
    glow = new THREE.MeshBasicMaterial({
      map,
      transparent: true,
      depthWrite: false,
      opacity: 0,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PLATE_HALF * 2, PLATE_HALF * 2),
      glow,
    );
    mesh.position.z = height;
    rig.add(mesh);
    return mesh;
  };

  const fillShape = (
    context: CanvasRenderingContext2D,
    shape: THREE.Shape,
    scale = 1,
  ) => {
    const unit = 512 / (PLATE_HALF * 2);
    context.beginPath();
    scaledPoints(shape, scale).forEach((point, index) => {
      const x = 256 + point.x * unit;
      const y = 256 - point.y * unit;
      if (index === 0) {
        context.moveTo(x, y);
      } else {
        context.lineTo(x, y);
      }
    });
    context.fill();
  };

  const buildEngraved = (mark: ToolMark, black: boolean) => {
    const drawing = DRAWINGS[mark];
    const color = STEEL_COLORS[mark].answer;
    const scale = 0.84;
    const plate = plateShape(14);
    const cut = (drawn: Shape) => {
      const shape = toShape(drawn);
      return {
        outline: scaledPoints(shape, scale),
        islands: shape.holes.map((hole) => scaledPoints(hole, scale)),
      };
    };

    // The ring inside the P is steel left standing in the engraving.
    const posts: THREE.Shape[] = [];
    for (const drawn of drawing.body) {
      const { outline, islands } = cut(drawn);
      plate.holes.push(new THREE.Path(outline));
      posts.push(...islands.map((island) => new THREE.Shape(island)));
    }
    (posts[0] ?? plate).holes.push(new THREE.Path(cut(drawing.answer).outline));
    const corner = 23.4;
    for (const x of [-corner, corner]) {
      for (const y of [-corner, corner]) {
        plate.holes.push(roundPath(x, y, 2.5));
        addScrew(x, y, 2.2, black);
      }
    }

    const steel = metal(black ? BLACK_STEEL : STEEL, {
      roughness: black ? 0.46 : 0.4,
    });
    add(solid(plate, 7, 0.42, 5), steel);
    for (const post of posts) {
      add(solid(post, 7, 0.42, 5), steel);
    }
    addBack(14, steel, "#1b1b1a");

    const inlay = (drawn: Shape, order: number, role: "body" | "answer") => {
      const { outline, islands } = cut(drawn);
      const shape = new THREE.Shape(outline);
      shape.holes.push(...islands.map((island) => new THREE.Path(island)));
      const answer = role === "answer";
      const material = new THREE.MeshPhysicalMaterial({
        envMap,
        color: answer ? color : black ? "#070707" : "#1b1b1a",
        roughness: answer ? 0.4 : 0.6,
        metalness: answer ? 0 : 0.2,
        clearcoat: answer ? 0.35 : 0.15,
        clearcoatRoughness: answer ? 0.3 : 0,
        emissive: color,
        emissiveIntensity: 0,
        envMapIntensity: answer ? 0.62 : black ? 0.18 : 0.35,
      });
      const mesh = add(solid(shape, answer ? 4.6 : 2.6, 0.12, 2), material, {
        order,
        role,
        light: material,
      });
      mesh.position.z = 1.4;
    };
    drawing.body.forEach((drawn, order) => inlay(drawn, order, "body"));
    inlay(drawing.answer, drawing.body.length, "answer");

    const lit = toShape(drawing.answer);
    addGlow(color, 7.08, (context) => fillShape(context, lit, scale));
  };

  const buildBlocks = (mark: ToolMark, tinted: boolean) => {
    const drawing = DRAWINGS[mark];
    const colors = STEEL_COLORS[mark];
    drawing.body.forEach((drawn, order) => {
      add(
        solid(toShape(drawn), 10),
        tinted
          ? metal(colors.body, { envMapIntensity: 1.75, metalness: 0.9 })
          : metal(STEEL),
        { order, role: "body" },
      );
    });
    add(
      solid(toShape(drawing.answer), 13),
      metal(colors.answer, {
        roughness: 0.4,
        metalness: 0.8,
        envMapIntensity: 1.65,
      }),
      { order: drawing.body.length, role: "answer" },
    );
  };

  /** The company mark: the same plate with a dial, and a white pointer. */
  const buildDial = (finish: Finish) => {
    const engraved = finish === "engraved" || finish === "black";
    const black = finish === "black" || finish === "tinted";
    // The mark is 40 units wide and the plate 62.
    const unit = (PLATE_HALF * 2) / 40;
    const radius = 7.25 * unit;
    const slot = 1.25 * unit;
    const corner = 13 * unit;

    const plate = plateShape(10 * unit);
    plate.holes.push(roundPath(0, 0, 9.75 * unit));
    for (const x of [-corner, corner]) {
      for (const y of [-corner, corner]) {
        plate.holes.push(roundPath(x, y, engraved ? 2.9 : 2 * unit));
        if (engraved) {
          addScrew(x, y, 2.6, black);
        }
      }
    }

    const top = Math.sqrt(radius ** 2 - slot ** 2);
    const start = Math.atan2(top, slot);
    const knob = new THREE.Shape();
    knob.moveTo(slot, top);
    knob.absarc(0, 0, radius, start, Math.PI - start, true);
    knob.lineTo(-slot, 0);
    knob.absarc(0, 0, slot, Math.PI, Math.PI * 2, false);
    knob.lineTo(slot, top);

    const half = slot - 0.02;
    const pointer = new THREE.Shape();
    pointer.moveTo(half, radius - 0.5);
    pointer.lineTo(half, 0);
    pointer.absarc(0, 0, half, 0, -Math.PI, true);
    pointer.lineTo(-half, radius - 0.5);
    pointer.closePath();

    const inkSteel = "#4c4c4a";
    const steel = metal(black ? (engraved ? BLACK_STEEL : inkSteel) : STEEL, {
      roughness: black ? 0.46 : 0.4,
    });
    add(solid(plate, engraved ? 7 : 10, 0.42, 5), steel);
    if (engraved) {
      addBack(10 * unit, steel, "#0c0c0c");
    }
    const base = engraved ? 1.5 : 0;
    const knobColor = black ? (engraved ? "#8f8f8b" : inkSteel) : "#343433";
    const knobMesh = add(
      solid(knob, engraved ? 7.2 : 13, 0.4, 5),
      metal(knobColor),
      { dial: true },
    );
    knobMesh.position.z = base;
    const white = new THREE.MeshPhysicalMaterial({
      envMap,
      color: engraved ? "#8a8a86" : "#f4f4f1",
      roughness: 0.4,
      clearcoat: 0.4,
      emissive: "#ffffff",
      emissiveIntensity: engraved ? 0 : 0.35,
      envMapIntensity: 0.4,
    });
    const pointerMesh = add(
      solid(pointer, engraved ? 6.3 : 12.4, 0.12, 2),
      white,
      { dial: true, role: "answer", light: engraved ? white : undefined },
    );
    pointerMesh.position.z = base;
    if (engraved) {
      const mesh = addGlow("#ffffff", 8.8, (context) =>
        fillShape(context, pointer),
      );
      parts.push({
        mesh,
        home: new THREE.Vector3(),
        center: new THREE.Vector3(),
        order: 0,
        role: "fixed",
        dial: true,
      });
    }
  };

  const clear = () => {
    rig.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        node.geometry.dispose();
        node.material.dispose();
      }
    });
    glow?.map?.dispose();
    glow = null;
    rig.clear();
    parts = [];
  };

  // ------------------------------------------------------------- motion --
  let startedAt = Number.NEGATIVE_INFINITY;
  let light = 0;
  let tilt = { ...REST_TILT };
  let lean = { x: 0, y: 0 };
  const shown = { ...REST_TILT };

  /** Each logo moves the way its tool works. */
  const pose = (seconds: number) => {
    const { mark, finish } = current;
    const moving = seconds >= 0 && seconds <= MOTION;
    const time = moving ? seconds : -1;

    if (mark === "stainless") {
      let turns = 0;
      for (let click = 0; click < 5; click++) {
        turns += easeOut((time - 0.05 - click * 0.2) * 6) / 5;
      }
      for (const part of parts) {
        if (part.dial) {
          part.mesh.rotation.z = -turns * Math.PI * 2;
        }
      }
    }

    if (finish === "engraved" || finish === "black") {
      for (const { light: material, order, role } of parts) {
        if (!material) {
          continue;
        }
        const at = time - order * 0.07;
        material.emissiveIntensity =
          role === "answer"
            ? light * 0.8
            : 0.6 * easeOut(at * 3) * (1 - easeOut((at - 0.28) * 2.2));
      }
      if (glow) {
        glow.opacity = light * 0.8;
      }
      return;
    }

    for (const { mesh, home, center, order, role } of parts) {
      mesh.position.copy(home);
      mesh.scale.set(1, 1, 1);
      if (!moving || mark === "stainless") {
        continue;
      }
      const answer = role === "answer";
      if (mark === "codemap") {
        const delay = [0, 0.08, 0.16, 0.08, 0.16, 0.24, 0.32][order] ?? 0;
        mesh.position.z += answer
          ? 9 * pulse(time - 0.62, 0.9)
          : -5 * pulse(time - delay, 0.45);
      } else if (mark === "persist" && answer) {
        const gone =
          time < 0.75
            ? easeOut(time / 0.35)
            : 1 - overshoot((time - 0.75) / 0.6);
        const size = Math.max(0.001, 1 - gone);
        mesh.scale.setScalar(size);
        mesh.position.x += center.x * (1 - size);
        mesh.position.y += center.y * (1 - size);
        mesh.position.z += 11 * gone;
      } else if (mark === "layers") {
        if (answer) {
          mesh.position.x += 34 * (1 - overshoot(time / 0.75));
        } else {
          mesh.position.y += 3.5 * pulse(time - 0.42 - (1 - order) * 0.07, 0.4);
        }
      } else if (mark === "lossless") {
        if (answer) {
          const width = 1 - 0.8 * pulse(time, 1.3);
          mesh.scale.x = width;
          // Folds toward its right edge.
          mesh.position.x += 20 * (1 - width);
        }
        mesh.position.z += 4 * pulse(time - 0.18 * (3 - order), 0.6);
      } else if (mark === "verdict") {
        if (answer) {
          const above = 1 - easeOut((time - 0.32) * 2.6);
          mesh.position.y += 11 * above;
          mesh.position.z += 13 * above;
        } else {
          mesh.position.y += 7 * (1 - easeOut(time * 3));
        }
      }
    }
  };

  const frameCamera = (width: number, height: number) => {
    const plate = current.finish === "engraved" || current.finish === "black";
    camera.aspect = width / height;
    camera.position.z =
      (plate || current.mark === "stainless" ? 176 : 148) *
      Math.max(1, height / width);
    camera.updateProjectionMatrix();
  };

  const render = () => {
    rig.rotation.set(shown.x, shown.y, 0);
    renderer.render(scene, camera);
  };

  // --------------------------------------------------------------- loop --
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  let drag: { x: number; y: number; from: typeof tilt } | null = null;

  const step = (now: number) => {
    frame = 0;
    const speed = calm.matches ? 1 : 0.12;
    shown.x += (tilt.x + lean.x - shown.x) * speed;
    shown.y += (tilt.y + lean.y - shown.y) * speed;
    light += (1 - light) * (calm.matches ? 1 : 0.14);
    const seconds = (now - startedAt) / 1000;
    pose(seconds);
    render();
    const settled =
      seconds > MOTION &&
      1 - light < 0.002 &&
      Math.abs(tilt.x + lean.x - shown.x) < 0.0005 &&
      Math.abs(tilt.y + lean.y - shown.y) < 0.0005;
    if (!settled) {
      wake();
    }
  };
  const wake = () => {
    if (!frame) {
      frame = requestAnimationFrame(step);
    }
  };

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) {
      return;
    }
    renderer.setPixelRatio(Math.min(2, devicePixelRatio));
    renderer.setSize(width, height, false);
    frameCamera(width, height);
    render();
  };

  const play = () => {
    startedAt = performance.now();
    wake();
  };

  const events = new AbortController();
  const { signal } = events;
  canvas.addEventListener(
    "pointerdown",
    (event) => {
      drag = { x: event.clientX, y: event.clientY, from: { ...tilt } };
      canvas.setPointerCapture(event.pointerId);
    },
    { signal },
  );
  canvas.addEventListener(
    "pointermove",
    (event) => {
      if (drag) {
        const x = drag.from.x + (event.clientY - drag.y) * 0.009;
        tilt = {
          x: Math.max(-1.2, Math.min(1.2, x)),
          y: drag.from.y + (event.clientX - drag.x) * 0.009,
        };
      } else if (event.pointerType === "mouse" && !calm.matches) {
        const box = canvas.getBoundingClientRect();
        lean = {
          x: ((event.clientY - box.top) / box.height - 0.5) * 0.4,
          y: ((event.clientX - box.left) / box.width - 0.5) * 0.5,
        };
      }
      wake();
    },
    { signal },
  );
  for (const type of ["pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, () => (drag = null), { signal });
  }
  canvas.addEventListener(
    "pointerenter",
    (event) => {
      if (event.pointerType === "mouse" && !calm.matches) {
        play();
      }
    },
    { signal },
  );
  canvas.addEventListener(
    "pointerleave",
    () => {
      lean = { x: 0, y: 0 };
      wake();
    },
    { signal },
  );
  const resizes = new ResizeObserver(resize);
  resizes.observe(canvas);

  return {
    show(mark, finish) {
      clear();
      current = { mark, finish };
      if (mark === "stainless") {
        buildDial(finish);
      } else if (finish === "engraved" || finish === "black") {
        buildEngraved(mark, finish === "black");
      } else {
        buildBlocks(mark, finish === "tinted");
      }
      for (const part of parts) {
        part.home.copy(part.mesh.position);
        part.mesh.geometry.computeBoundingBox();
        part.mesh.geometry.boundingBox?.getCenter(part.center);
      }
      resize();
      if (calm.matches) {
        wake();
      } else {
        play();
      }
    },
    play,
    snapshot(size) {
      renderer.setPixelRatio(1);
      renderer.setSize(size, size, false);
      frameCamera(size, size);
      render();
      // Read back in the same task: the buffer is cleared afterwards.
      const image = canvas.toDataURL("image/png");
      resize();
      return image;
    },
    dispose() {
      cancelAnimationFrame(frame);
      frame = -1;
      events.abort();
      resizes.disconnect();
      clear();
      surface.dispose();
      streaks.dispose();
      studio.dispose();
      renderer.dispose();
    },
  };
};
