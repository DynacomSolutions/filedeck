import assert from "node:assert/strict";
import test from "node:test";
import { LABELED_BTN, PHONE_BTN, phoneActionsFit, selectionBarLayout } from "../src/phoneBar";

test("the phone bar keeps room for More and Clear, and shows the other actions that fit", () => {
  assert.equal(phoneActionsFit(PHONE_BTN * 2 + 60, 60, 4), 0);
  assert.equal(phoneActionsFit(PHONE_BTN * 3 + 60, 60, 4), 1);
  assert.equal(phoneActionsFit(PHONE_BTN * 6 + 60, 60, 4), 4);
  assert.equal(phoneActionsFit(PHONE_BTN * 20, 60, 4), 4);
});

test("a wide count is capped and a tiny bar never gives a negative number", () => {
  assert.equal(phoneActionsFit(PHONE_BTN * 4 + 88, 300, 4), 2);
  assert.equal(phoneActionsFit(40, 60, 4), 0);
});

test("selectionBarLayout hides labels first at narrower widths before moving overflow into More", () => {
  const countWidth = 80;
  const total = 7;

  // Wide desktop (1024, 1280): all actions show with labels.
  assert.deepEqual(selectionBarLayout(1280, countWidth, total), { hideLabels: false, fit: total });
  assert.deepEqual(selectionBarLayout(1024, countWidth, total), { hideLabels: false, fit: total });

  // Medium widths (701, 768, 820): labels hide first, all 7 icon buttons still fit without overflowing into More.
  for (const w of [701, 768, 820]) {
    assert.ok(countWidth + total * LABELED_BTN + PHONE_BTN * 2 > w);
    const layout = selectionBarLayout(w, countWidth, total);
    assert.equal(layout.hideLabels, true, `width ${w} should hide labels first`);
    assert.equal(layout.fit, total, `width ${w} should keep all ${total} icon actions visible`);
  }

  // Narrow width (390): labels hidden and overflow actions move into More.
  const phone = selectionBarLayout(390, countWidth, total, true);
  assert.equal(phone.hideLabels, true);
  assert.ok(phone.fit > 0 && phone.fit < total);
});
