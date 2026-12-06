import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const hex = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![-\w])/i;
const colourTokens = new Set(["designTokens.css", "designTokens.ts", "storagePalette.ts"]);

function filesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

test("web styles use colour tokens and keep explicit pixel text at 12px or above", () => {
  const problems: string[] = [];

  for (const path of filesIn(root)) {
    if (!/\.(?:css|tsx?)$/.test(path)) continue;
    const file = relative(root, path);
    const source = readFileSync(path, "utf8");
    if (path.endsWith(".css")) {
      const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const declaration of css.matchAll(/(?<=[{;])\s*([\w-]+)\s*:\s*([^;{}]+)/g)) {
        const property = declaration[1]!.toLowerCase();
        const value = declaration[2]!.replace(/url\([^)]*\)/gi, "").trim();
        if (property === "font-size" || property === "font" || property.startsWith("--text-")) {
          for (const size of value.replace(/\/\s*[\d.]+px\b/gi, "").matchAll(/(-?(?:\d+(?:\.\d+)?|\.\d+))px\b/gi)) {
            if (Number(size[1]) < 12) problems.push(`${file}: ${property}: ${value}`);
          }
        }
        if (!colourTokens.has(file) && hex.test(value)) problems.push(`${file}: use a colour token for ${property}: ${value}`);
      }
      continue;
    }
    if (colourTokens.has(file)) continue;
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && hex.test(node.text)) {
        const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        problems.push(`${file}:${line + 1}: use a colour token for ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }

  assert.deepEqual(problems, []);
});
