// No imports: this module is pure so the tests can exercise it directly.
/*
 * Colours of the storage sunburst. They are copied from the fullscreen dashboards of DynacomSolutions/headlamp-plugins, so the two
 * charts look alike (this repository does not import from that one):
 *   - plugins/dashboards/src/widgets/sunburst/palette.ts: the categorical hues (Okabe-Ito, lighter variants for dark mode), the golden
 *     angle hues after the eighth, and the original shade steps of 0, 14 and 26 percent towards black or white.
 *   - plugins/dashboards/src/widgets/panels/tokens.ts: the surface mixes (tracks, lines) that follow the mode; the pressure bands mix a node's
 *     hue into the surface the same way.
 * The chart follows the node-first sunburst of that dashboard (widgets/sunburst/NodeRing.tsx, NodeSunburstChart.tsx): the node ring is
 * the text colour at a faint tone (two tones in turn), the drive ring is coloured by the sorted drive key (the same drive name has the same
 * hue on every node), the group ring has shades of its drive's hue, what is not attributed is a faint crosshatch on no fill, and what the
 * account has no access to is a stripe pattern. Colour is never the only code: the legend, the detail card and the title of every slice name it.
 */
export type Mode = "light" | "dark";

const LIGHT_HUES = ["#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00", "#6A51A3", "#8A6D3B"] as const;
const LIGHT_ADJUSTMENTS: Readonly<Record<string, string>> = { "#E69F00": "#BF8400", "#56B4E9": "#4999C6" };
export const DARK = ["#56B4E9", "#F5B841", "#2FBF9B", "#E59BC4", "#8FD0F5", "#F07F3C", "#B39DDB", "#C9A66B"] as const;

const GOLDEN_ANGLE = 137.508;
const SHADES = [0, 14, 26] as const;
const MIN_FILL_CONTRAST = 3;
const MIN_STEP_CONTRAST = 1.15;
/** the slice and track surface of each mode (the app's own --surface) */
export const SURFACE = { light: "#ffffff", dark: "#1c1c1c" } as const;
/** a slice with no sample, no size or no attribution: a flat grey that reads in both modes */
export const NEUTRAL = { light: "#5f6b7a", dark: "#8794a3" } as const;

export type Rgb = [number, number, number];

export function parseHex(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toHex = (rgb: Rgb) => "#" + rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("");

/** `amount` percent of `towards` mixed into `hex` (the sRGB mix `color-mix(in srgb, …)` makes) */
export function mix(hex: string, towards: string, amount: number): string {
  const a = parseHex(hex);
  const b = parseHex(towards);
  return toHex(a.map((v, i) => v + (b[i]! - v) * amount / 100) as Rgb);
}

function hslToHex(h: number, s: number, l: number): string {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return toHex([f(0) * 255, f(8) * 255, f(4) * 255]);
}

/** Alternate the node tones so adjacent nodes stay distinct. */
export const nodeTone = (index: number, mode: Mode): number =>
  index % 2 === 0 ? 0.42 : mode === "dark" ? 0.34 : 0.54;

/** Move a fill away from the surface by the smallest whole percentage that meets the contrast target. */
function ensureContrast(fill: string, mode: Mode, minimum: number): string {
  const surface = SURFACE[mode];
  if (contrast(fill, surface) >= minimum) return fill;
  const endpoint = mode === "light" ? "#000000" : "#ffffff";
  let low = 0;
  let high = 100;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (contrast(mix(fill, endpoint, middle), surface) >= minimum) high = middle;
    else low = middle;
  }
  return mix(fill, endpoint, high);
}

function visibleColour(colour: string, mode: Mode): string {
  const surface = SURFACE[mode];
  const adjusted = mode === "light" ? LIGHT_ADJUSTMENTS[colour] : undefined;
  let fill = ensureContrast(adjusted ?? colour, mode, MIN_FILL_CONTRAST);
  // Reserve room for two sibling steps and for rounding to whole sRGB values.
  const endpoint = mode === "light" ? "#000000" : "#ffffff";
  const ceiling = contrast(endpoint, surface) / (MIN_STEP_CONTRAST + 0.03) ** (SHADES.length - 1);
  for (let amount = 1; contrast(fill, surface) > ceiling; amount++) {
    fill = mix(colour, surface, amount);
  }
  return fill;
}

/** Keep the original steps where they meet the surface and adjacent contrast targets. */
function rampColour(candidates: readonly number[], index: number, mode: Mode, from: string, to: string): string {
  let minimum = MIN_FILL_CONTRAST;
  let fill = from;
  for (let step = 0; step <= index; step++) {
    fill = ensureContrast(mix(from, to, candidates[step]!), mode, minimum);
    minimum = contrast(fill, SURFACE[mode]) * MIN_STEP_CONTRAST;
  }
  return fill;
}

export function nodeColour(index: number, mode: Mode, sibling = 0): string {
  const base = mode === "dark" ? DARK : LIGHT_HUES;
  if (index < base.length) return childShade(base[index]!, sibling, mode);
  const n = index - base.length;
  const hue = (n * GOLDEN_ANGLE + 20) % 360;
  const lightness = mode === "dark" ? [66, 78, 56][n % 3]! : [42, 56, 34][n % 3]!;
  return childShade(hslToHex(hue, 0.62, lightness / 100), sibling, mode);
}

/** Shade all siblings from the same contrast-adjusted hue. */
export function childShade(base: string, index: number, mode: Mode): string {
  const fill = visibleColour(base, mode);
  const step = index % SHADES.length;
  if (step === 0) return fill;
  const endpoint = mode === "light" ? "#000000" : "#ffffff";
  return rampColour(SHADES, step, mode, fill, endpoint);
}

const PRESSURE_STRENGTHS = [35, 55, 78, 100] as const;
export function pressureColour(hue: string, band: number, mode: Mode): string {
  const index = Math.max(0, Math.min(PRESSURE_STRENGTHS.length - 1, band));
  return rampColour(PRESSURE_STRENGTHS, index, mode, SURFACE[mode], hue);
}

const channel = (v: number) => {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
export const luminance = (hex: string) => {
  const [r, g, b] = parseHex(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};
/** WCAG contrast ratio of two colours, 1 to 21 */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

export const LIGHT = LIGHT_HUES.map((hue) => visibleColour(hue, "light"));

const INK = { dark: "#000000", light: "#ffffff" } as const;
/** The label ink on a fill (the one with the higher contrast), and the halo around it: the other ink. */
export function labelInk(fill: string): { ink: string; halo: string; ratio: number } {
  const onDark = contrast(fill, INK.dark);
  const onLight = contrast(fill, INK.light);
  return onDark >= onLight ? { ink: INK.dark, halo: INK.light, ratio: onDark } : { ink: INK.light, halo: INK.dark, ratio: onLight };
}
