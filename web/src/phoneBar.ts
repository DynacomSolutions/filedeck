// Selection bar sizing: hide button words first at narrower widths, then move overflow commands into More.

/** Width of one icon-only action button, in px: the minimum touch target. Keep in step with `.selbar-actions button` in styles.css. */
export const PHONE_BTN = 44;
/** Typical width of one primary action button with its text label visible, in px. */
export const LABELED_BTN = 104;
/** Most room the selection count takes in compact/phone mode, in px. */
export const PHONE_COUNT_MAX = 88;
/**
 * How many of the primary actions fit when buttons are icon-only. Clear and More always show; the count keeps its text
 * (up to `PHONE_COUNT_MAX`); every whole button that still fits is a primary action, and the rest go into the More menu.
 */
export function phoneActionsFit(barWidth: number, countWidth: number, total: number): number {
  const room = barWidth - Math.min(countWidth, PHONE_COUNT_MAX);
  return Math.max(0, Math.min(total, Math.floor(room / PHONE_BTN) - 2));
}

export interface SelectionBarLayout {
  /** Whether primary action buttons hide their text labels (icon-only, keeping aria-label). */
  hideLabels: boolean;
  /** Number of primary actions shown directly in the bar; any remaining actions move into More. */
  fit: number;
}

/**
 * Progressive collapse for the selection bar across all widths (390, 701, 768, 820, 1024, 1280 px):
 * 1. Wide enough for all labeled buttons + More + Clear: show all labels and all actions.
 * 2. Narrower: hide button words first (icon-only) so every primary command stays directly reachable.
 * 3. Narrower still: keep icon-only and move overflow commands into More.
 */
export function selectionBarLayout(barWidth: number, countWidth: number, total: number, forceCompact = false): SelectionBarLayout {
  if (total <= 0) return { hideLabels: forceCompact, fit: 0 };
  const reserved = PHONE_BTN * 2; // More + Clear always remain visible
  const labeledNeed = countWidth + total * LABELED_BTN + reserved;
  if (!forceCompact && barWidth >= labeledNeed) {
    return { hideLabels: false, fit: total };
  }
  const fit = phoneActionsFit(barWidth, countWidth, total);
  return { hideLabels: true, fit };
}
