import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const hex = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})(?![-\w])/i;
const pixels = /(-?(?:\d+(?:\.\d+)?|\.\d+))px\b/gi;
const colourTokens = new Set(["designTokens.css", "designTokens.ts", "storagePalette.ts"]);

function hasSmallPixelSize(value: string): boolean {
  // A pixel offset in a calculation does not give the resulting text size.
  const explicit = value.replace(/\bcalc\(\s*(?:([+-]?(?:\d+(?:\.\d+)?|\.\d+)px)\s*|[^()]*)\)/gi, (_, size) => size ?? "");
  return Array.from(explicit.matchAll(pixels)).some((size) => Number(size[1]) < 12);
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

test("the text size check ignores offsets and detects explicit pixel sizes", () => {
  assert.equal(hasSmallPixelSize("calc(1rem - 2px)"), false);
  assert.equal(hasSmallPixelSize("10px"), true);
  assert.equal(hasSmallPixelSize("calc(10px)"), true);
  assert.equal(hasSmallPixelSize("max(10px, calc(1rem - 2px))"), true);
});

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
        const fontValue = property === "font" ? value.replace(/\/\s*[\d.]+px\b/gi, "") : value;
        if ((property === "font-size" || property === "font" || property.startsWith("--text-")) && hasSmallPixelSize(fontValue)) {
          problems.push(`${file}: ${property}: ${value}`);
        }
        if (!colourTokens.has(file) && hex.test(value)) problems.push(`${file}: use a colour token for ${property}: ${value}`);
      }
      continue;
    }
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (!colourTokens.has(file) && (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && hex.test(node.text)) {
        const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        problems.push(`${file}:${line + 1}: use a colour token for ${node.text}`);
      }
      if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === "fontSize") {
        const value = node.initializer;
        if ((ts.isNumericLiteral(value) && Number(value.text) < 12) || (ts.isStringLiteralLike(value) && hasSmallPixelSize(value.text))) {
          const { line } = ast.getLineAndCharacterOfPosition(value.getStart(ast));
          problems.push(`${file}:${line + 1}: fontSize: ${value.getText(ast)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }

  assert.deepEqual(problems, []);
});
