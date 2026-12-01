import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

function loadVersion(): string {
  if (process.env.FILEDECK_VERSION?.trim()) return process.env.FILEDECK_VERSION.trim();
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(path.resolve(here, rel), "utf8")) as { version?: unknown };
      if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
    } catch {
      /* try next candidate */
    }
  }
  return "unknown";
}

export const APP_VERSION = loadVersion();
