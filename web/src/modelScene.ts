// The three.js scene of the 3D viewer. This file is the lazy chunk: ModelView imports it only when a model is opened.
import {
  ACESFilmicToneMapping,
  AmbientLight,
  Box3,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Sphere,
  Vector3,
  WebGLRenderer,
  type Material,
  type Mesh,
  type Object3D,
  type Texture,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { modelStats, type ModelStats } from "./modelStats";

/** The computed colour of a CSS variable on an element, as red, green, blue (0 to 255) and alpha. */
function cssRgba(el: HTMLElement, name: string): [number, number, number, number] | null {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  probe.style.display = "none";
  el.appendChild(probe);
  const css = getComputedStyle(probe).color;
  probe.remove();
  const m = /^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(css);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  return [Number(m[1]), Number(m[2]), Number(m[3]), a];
}

/** A colour of the app's theme as a three.js colour. A see-through theme colour is mixed over the panel's surface colour, so the grid reads the same in dark and light. */
function themeColour(el: HTMLElement, name: string, fallback: number): Color {
  const c = cssRgba(el, name);
  if (!c) return new Color(fallback);
  const under = cssRgba(el, "--surface") ?? [128, 128, 128, 1];
  const mix = (i: 0 | 1 | 2) => Math.round(c[i] * c[3] + under[i] * (1 - c[3]));
  return new Color(`rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`);
}

const eachMaterial = (o: Object3D, fn: (m: Material) => void) => {
  const mesh = o as Mesh;
  if (!mesh.material) return;
  for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) fn(m);
};

/** Free the geometries, materials and textures of a loaded model. */
export function disposeObject(root: Object3D): void {
  root.traverse((o) => {
    (o as Mesh).geometry?.dispose?.();
    eachMaterial(o, (m) => {
      for (const v of Object.values(m)) if (v && typeof v === "object" && (v as Texture).isTexture) (v as Texture).dispose();
      m.dispose();
    });
  });
}

export interface ModelScene {
  /** replace the shown model; returns what it is made of */
  show(model: Object3D): ModelStats;
  setWireframe(on: boolean): void;
  setGrid(on: boolean): void;
  /** frame the whole model again */
  fit(): void;
  /** re-read the theme colours (after a theme change) */
  retheme(): void;
  resize(): void;
  dispose(): void;
}

/** Throws when this browser has no WebGL. */
export function createScene(container: HTMLElement): ModelScene {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: "low-power", preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  renderer.setClearColor(0x000000, 0); // the panel's own background shows through, so the theme decides it
  renderer.domElement.className = "mv-canvas";
  container.appendChild(renderer.domElement);

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const env: Texture = pmrem.fromScene(room, 0.04).texture;
  scene.environment = env;
  scene.environmentIntensity = 0.55;
  room.dispose();
  scene.add(new HemisphereLight(0xffffff, 0x8890a0, 0.3));
  scene.add(new AmbientLight(0xffffff, 0.12));

  const camera = new PerspectiveCamera(40, 1, 0.01, 1000);
  const key = new DirectionalLight(0xffffff, 1.1); // rides with the camera: the side you look at stays lit
  key.position.set(0.6, 1, 0.8);
  camera.add(key);
  scene.add(camera);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false;
  controls.screenSpacePanning = true;
  controls.listenToKeyEvents(container);

  let model: Object3D | null = null;
  let grid: GridHelper | null = null;
  let gridOn = true;
  let wire = false;
  let sphere = new Sphere(new Vector3(), 1);
  let floor = 0;
  let raf = 0;

  const draw = () => {
    raf = 0;
    renderer.render(scene, camera);
  };
  const render = () => {
    if (!raf) raf = requestAnimationFrame(draw);
  };
  controls.addEventListener("change", render);

  const buildGrid = () => {
    if (grid) {
      scene.remove(grid);
      grid.geometry.dispose();
      (grid.material as Material).dispose();
      grid = null;
    }
    const span = Math.max(sphere.radius * 4, 1e-3);
    // cells of 1, 2 or 5 times a power of ten, about a dozen across, so the lines fall on tidy values
    const raw = span / 12;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = mag * (raw / mag < 2 ? 1 : raw / mag < 5 ? 2 : 5);
    const cells = Math.max(6, Math.min(200, Math.round(span / step)));
    const g = new GridHelper(cells * step, cells, themeColour(container, "--muted", 0x808080), themeColour(container, "--border", 0x404040));
    g.position.set(sphere.center.x, floor, sphere.center.z);
    const mats = Array.isArray(g.material) ? g.material : [g.material];
    for (const m of mats) {
      m.transparent = true;
      m.opacity = 0.7;
    }
    g.visible = gridOn;
    scene.add(g);
    grid = g;
  };

  const fit = () => {
    const dist = (sphere.radius / Math.sin((camera.fov * Math.PI) / 360)) * 1.05;
    const dir = new Vector3(1, 0.7, 1).normalize();
    camera.position.copy(sphere.center).addScaledVector(dir, dist);
    camera.near = Math.max(dist / 1000, 1e-4);
    camera.far = dist * 100;
    camera.updateProjectionMatrix();
    controls.target.copy(sphere.center);
    controls.maxDistance = dist * 20;
    controls.update();
    render();
  };

  const disposeModel = () => {
    if (!model) return;
    scene.remove(model);
    disposeObject(model);
    model = null;
  };

  const size = () => {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    render();
  };

  return {
    show(next) {
      disposeModel();
      model = next;
      scene.add(next);
      const stats = modelStats(next);
      const box = new Box3().setFromObject(next);
      sphere = box.isEmpty() ? new Sphere(new Vector3(), 1) : box.getBoundingSphere(new Sphere());
      if (!(sphere.radius > 0)) sphere.radius = 1;
      floor = box.isEmpty() ? 0 : box.min.y;
      next.traverse((o) => eachMaterial(o, (m) => ((m as Material & { wireframe?: boolean }).wireframe = wire)));
      buildGrid();
      fit();
      return stats;
    },
    setWireframe(on) {
      wire = on;
      model?.traverse((o) => eachMaterial(o, (m) => ((m as Material & { wireframe?: boolean }).wireframe = on)));
      render();
    },
    setGrid(on) {
      gridOn = on;
      if (grid) grid.visible = on;
      render();
    },
    fit,
    retheme() {
      buildGrid();
      render();
    },
    resize: size,
    dispose() {
      if (raf) cancelAnimationFrame(raf);
      controls.dispose();
      disposeModel();
      if (grid) {
        grid.geometry.dispose();
        (grid.material as Material).dispose();
      }
      env.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
