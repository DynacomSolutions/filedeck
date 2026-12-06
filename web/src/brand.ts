/** Branding written into index.html by the hub (see server/src/brand.ts); these defaults apply in `vite dev`. */
export interface Brand {
  name: string;
  title: string;
  icon: string;
  themeKey: string;
}
const APP_NAME = "FileDeck";

const DEFAULT: Brand = { name: APP_NAME, title: APP_NAME, icon: "/favicon.svg", themeKey: "filedeck-theme" };
export const brand: Brand = { ...DEFAULT, ...((globalThis as { __FILEDECK__?: Partial<Brand> }).__FILEDECK__ ?? {}) };
