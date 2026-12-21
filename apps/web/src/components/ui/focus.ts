/**
 * The focus trap, as arithmetic plus one DOM query.
 *
 * A dialog that does not keep focus inside it is a dialog a keyboard user
 * falls out of into the page behind; one that does not give focus back is a
 * dialog that strands them at the top of the document. Both halves are
 * tested - the pure part here, the real browser behaviour in e2e/ui-kit.
 */

/** Everything a browser will let a person tab to. */
export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

/** The focusable elements inside a container, in tab order, skipping invisible ones. */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.getClientRects().length > 0,
  );
}

/**
 * Where Tab (or Shift+Tab) goes next.
 *
 * `current` is the focused element's index in the list, or -1 when focus is
 * somewhere else (the dialog container itself, or outside the dialog). The
 * result always wraps: the trap has no exits.
 */
export function nextTrapIndex(current: number, count: number, backwards = false): number {
  if (count <= 0) return -1;
  if (backwards) return current <= 0 ? count - 1 : current - 1;
  return current < 0 || current >= count - 1 ? 0 : current + 1;
}
