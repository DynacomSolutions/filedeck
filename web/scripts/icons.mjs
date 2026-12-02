#!/usr/bin/env node
// Generates the app icons in web/public from the Filedeck mark in web/public/favicon.svg.
// Needs rsvg-convert (librsvg). The PNGs are committed, so a build never runs this.
//
//   node web/scripts/icons.mjs
//
// - icon-192.png, icon-512.png: purpose "any", the mark in light ink on the dark header colour, as before
// - icon-maskable-192.png, icon-maskable-512.png: purpose "maskable", full-bleed background, the mark well inside the
//   central 80 % circle Android keeps for adaptive icons
// - icon-monochrome.png: purpose "monochrome" (Android themed icons), the mark in white on transparent, same safe zone
// - apple-touch-icon.png: 180 px, full bleed (iOS rounds the corners)
// - desktop/ios/.../AppIcon-1024.png: the iOS app icon, 1024 px, full bleed and opaque
// - desktop/android/.../res: the Android launcher icons (legacy, round and adaptive foreground PNGs for every density) and
//   the Android 12 splash icon, on the same dark brand background
// - favicon-16/32/48.png: the mark alone in dark ink, for tabs and bookmarks on a light background
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const src = readFileSync(path.join(pub, "favicon.svg"), "utf8");
const paths = [...src.matchAll(/<path d="([^"]+)"\/>/g)].map((m) => m[1]);
if (paths.length === 0) throw new Error("no paths found in favicon.svg");

const BG = "#151518"; // the dark theme's header (--surface)
const INK = "#e8eaed"; // the dark favicon's ink
const DARK_INK = "#1a1d21"; // the light favicon's ink

// The mark's drawing spans 2..22 of its 24-unit box (path 3..21 plus half the 2-unit stroke): `share` is the part of the
// icon's width the 24-unit box takes, centred.
function svg({ size, share, bg, ink }) {
  const box = size * share;
  const off = (size - box) / 2;
  const scale = box / 24;
  const back = bg ? `<rect width="${size}" height="${size}" fill="${bg}"/>` : "";
  const mark = paths.map((d) => `<path d="${d}"/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${back}<g transform="translate(${off} ${off}) scale(${scale})" fill="none" stroke="${ink}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${mark}</g></svg>`;
}

// `round` clips the whole icon to a circle, for the legacy round launcher icon.
function roundSvg(opts) {
  const { size } = opts;
  const inner = svg(opts).replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><clipPath id="c"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}"/></clipPath><g clip-path="url(#c)">${inner}</g></svg>`;
}

function pngAt(file, opts) {
  const input = opts.round ? roundSvg(opts) : svg(opts);
  execFileSync("rsvg-convert", ["-w", String(opts.size), "-h", String(opts.size), "-o", file], { input });
}

function png(name, opts) {
  pngAt(path.join(pub, name), opts);
  console.log(name);
}

// share 0.6: the drawing (20/24 of the box) is 50 % of the icon, its corners at most 0.354 of the width from the centre.
for (const size of [192, 512]) png(`icon-${size}.png`, { size, share: 0.6, bg: BG, ink: INK });
// share 0.55: the drawing's farthest corner is 0.32 of the width from the centre, inside the 0.4 safe-zone radius.
for (const size of [192, 512]) png(`icon-maskable-${size}.png`, { size, share: 0.55, bg: BG, ink: INK });
png("icon-monochrome.png", { size: 512, share: 0.55, ink: "#ffffff" });
png("apple-touch-icon.png", { size: 180, share: 0.6, bg: BG, ink: INK });
for (const size of [16, 32, 48]) png(`favicon-${size}.png`, { size, share: 1, ink: DARK_INK });
// The iOS app's App Store icon: 1024 px, full bleed, opaque (the App Store refuses transparency).
png("../../desktop/ios/FileDeck/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png", { size: 1024, share: 0.6, bg: BG, ink: INK });

// Android launcher icons. minSdk is 26, so the adaptive icon (res/mipmap-anydpi-v26) is what the launcher draws; the
// legacy PNGs cover launchers that ignore it. Sizes are the dp size times the density: 48 dp for the legacy icon, 108 dp
// for the adaptive layers (the launcher keeps the central 66 dp, so the mark takes share 0.55 of the layer).
const res = path.join(pub, "..", "..", "desktop", "android", "app", "src", "main", "res");
const densities = [["mdpi", 1], ["hdpi", 1.5], ["xhdpi", 2], ["xxhdpi", 3], ["xxxhdpi", 4]];
mkdirSync(path.join(res, "drawable-nodpi"), { recursive: true });
for (const [name, scale] of densities) {
  const dir = path.join(res, `mipmap-${name}`);
  mkdirSync(dir, { recursive: true });
  pngAt(path.join(dir, "ic_launcher.png"), { size: 48 * scale, share: 0.6, bg: BG, ink: INK });
  pngAt(path.join(dir, "ic_launcher_round.png"), { size: 48 * scale, share: 0.6, bg: BG, ink: INK, round: true });
  pngAt(path.join(dir, "ic_launcher_foreground.png"), { size: 108 * scale, share: 0.55, ink: INK });
  pngAt(path.join(dir, "ic_launcher_monochrome.png"), { size: 108 * scale, share: 0.55, ink: "#ffffff" });
  console.log(`android mipmap-${name}`);
}
// The Android 12 splash icon: a transparent mark that fits the circle of two thirds of its box.
pngAt(path.join(res, "drawable-nodpi", "splash_icon.png"), { size: 576, share: 0.6, ink: INK });
console.log("android splash_icon.png");
