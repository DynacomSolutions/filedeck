import assert from "node:assert/strict";
import test from "node:test";
import { computeDropdownPosition, scrollItemIntoContainer, shouldCloseOnOutside } from "../src/Dropdown.tsx";

// Minimal Node stand-ins: contains() mirrors the DOM semantics the helper relies on.
const node = (...kids: unknown[]) => ({ contains: (n: unknown) => n === undefined ? false : kids.includes(n) }) as unknown as Node;

test("a pointerdown on the trigger never closes the menu (the click handler toggles it)", () => {
  const trigger = { contains: (n: unknown) => n === trigger } as unknown as Node;
  const menu = node();
  assert.equal(shouldCloseOnOutside(trigger, menu, trigger), false);
});

test("a pointerdown inside the menu keeps it open, anywhere else closes it", () => {
  const item = {} as Node;
  const menu = { contains: (n: unknown) => n === item || n === menu } as unknown as Node;
  const trigger = { contains: (n: unknown) => n === trigger } as unknown as Node;
  assert.equal(shouldCloseOnOutside(item, menu, trigger), false);
  assert.equal(shouldCloseOnOutside({} as Node, menu, trigger), true);
  assert.equal(shouldCloseOnOutside(null, menu, trigger), false);
});

test("scrollItemIntoContainer scrolls only the list container to reveal items above or below", () => {
  // Already visible: unchanged.
  assert.equal(scrollItemIntoContainer({ scrollTop: 40, clientHeight: 160 }, { offsetTop: 80, offsetHeight: 40 }), 40);
  // Above the viewport: scrolls up to item top.
  assert.equal(scrollItemIntoContainer({ scrollTop: 100, clientHeight: 160 }, { offsetTop: 40, offsetHeight: 40 }), 40);
  // Below the viewport: scrolls down so item bottom meets container bottom.
  assert.equal(scrollItemIntoContainer({ scrollTop: 0, clientHeight: 160 }, { offsetTop: 200, offsetHeight: 44 }), 84);
});

test("computeDropdownPosition repositions inside viewport on pane resize", () => {
  const below = computeDropdownPosition({ left: 100, top: 80, bottom: 124, width: 140 }, { width: 160, height: 160 }, { width: 800, height: 600 });
  assert.equal(below.top, 128);
  assert.equal(below.left, 100);

  // Near bottom and right of viewport: flips above trigger and clamps horizontally.
  const above = computeDropdownPosition({ left: 700, top: 520, bottom: 564, width: 90 }, { width: 180, height: 180 }, { width: 800, height: 600 });
  assert.ok(above.top < 520);
  assert.ok(above.left <= 800 - 180 - 4);
});
