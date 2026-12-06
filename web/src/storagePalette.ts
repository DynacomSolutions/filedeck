// No imports: this module is pure so the tests can exercise it directly.
/*
 * Colours of the storage sunburst. They are copied from the fullscreen dashboards of DynacomSolutions/headlamp-plugins, so the two
 * charts look alike (this repository does not import from that one):
 *   - plugins/dashboards/src/widgets/sunburst/palette.ts: the categorical hues (Okabe-Ito, lighter variants for dark mode), the golden
 *     angle hues after the eighth, and `childShade` (the same hue, 0, 14 and 26 percent towards black or white, in turn).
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

/** Find the first integer mix with 3:1 contrast. The upper bound must pass. */
function visibleMix(from: string, to: string, surface: string, low: number, high: number): number {
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (contrast(mix(from, to, middle), surface) >= 3) high = middle;
    else low = middle;
  }
  return high;
}

function visibleColour(colour: string, mode: Mode): string {
  const surface = SURFACE[mode];
  if (contrast(colour, surface) >= 3) return colour;
  const adjusted = mode === "light" ? LIGHT_ADJUSTMENTS[colour] : undefined;
  if (adjusted) return adjusted;
  const ink = mode === "light" ? "#000000" : "#ffffff";
  return mix(colour, ink, visibleMix(colour, ink, surface, 0, 100));
}

/** Shade the original hue for each key before adjusting any colour that fails. */
export function nodeColour(index: number, mode: Mode, sibling = 0): string {
  const base = mode === "dark" ? DARK : LIGHT_HUES;
  if (index < base.length) return visibleColour(childShade(base[index]!, sibling, mode), mode);
  const n = index - base.length;
  const hue = (n * GOLDEN_ANGLE + 20) % 360;
  const lightness = mode === "dark" ? [66, 78, 56][n % 3]! : [42, 56, 34][n % 3]!;
  return visibleColour(childShade(hslToHex(hue, 0.62, lightness / 100), sibling, mode), mode);
}

/** A shade of a node's hue for the n-th child: it moves away from the surface (darker in light mode, lighter in dark mode). */
export function childShade(base: string, index: number, mode: Mode): string {
  const amount = SHADES[index % SHADES.length]!;
  return amount === 0 ? base : mix(base, mode === "dark" ? "#ffffff" : "#000000", amount);
}

/**
 * Keep the original pressure bands where they reach 3:1. Space weaker bands between the contrast floor and the first passing band.
 */
const PRESSURE_STRENGTHS = [35, 55, 78, 100] as const;
export function pressureColour(hue: string, band: number, mode: Mode): string {
  const surface = SURFACE[mode];
  const index = Math.max(0, Math.min(PRESSURE_STRENGTHS.length - 1, band));
  const strength = PRESSURE_STRENGTHS[index]!;
  const fill = mix(surface, hue, strength);
  if (contrast(fill, surface) >= 3) return fill;
  const firstVisible = PRESSURE_STRENGTHS.findIndex((step) => contrast(mix(surface, hue, step), surface) >= 3);
  if (firstVisible < 0) return fill;
  const limit = PRESSURE_STRENGTHS[firstVisible]!;
  const floor = visibleMix(surface, hue, surface, strength, limit);
  return mix(surface, hue, floor + (limit - floor) * index / firstVisible);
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
