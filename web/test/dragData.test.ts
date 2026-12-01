import assert from "node:assert/strict";
import test from "node:test";
import { DRAG_MIME, getDrag, setDrag } from "../src/DragData.ts";

const event = () => {
  const data = new Map<string, string>();
  const dataTransfer = { effectAllowed: "uninitialized", setData: (k: string, v: string) => void data.set(k, v), getData: (k: string) => data.get(k) ?? "" };
  return { dataTransfer } as unknown as import("react").DragEvent;
};

test("a drag from a read-only node allows only copy; any other drag allows copy and move", () => {
  const frozen = event();
  setDrag(frozen, { node: "hoarddb", paths: ["/a"] }, true);
  assert.equal(frozen.dataTransfer.effectAllowed, "copy");
  const open = event();
  setDrag(open, { node: "n1", paths: ["/a"] });
  assert.equal(open.dataTransfer.effectAllowed, "copyMove");
  assert.deepEqual(getDrag(frozen), { node: "hoarddb", paths: ["/a"] });
  assert.equal(frozen.dataTransfer.getData(DRAG_MIME).includes("hoarddb"), true);
});
