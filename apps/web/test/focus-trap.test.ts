/**
 * The arithmetic half of the dialog focus trap.
 *
 * The browser half - focus moves in, Escape closes, focus comes back to the
 * trigger - is proved in e2e/ui-kit.spec.ts, because it needs a real DOM and
 * a real keyboard. What can be proved without one is the wrapping rule that
 * makes the trap a trap: Tab off the last element goes to the first, Shift+Tab
 * off the first goes to the last, and focus that is outside the list is pulled
 * back in.
 */
import { describe, expect, it } from 'vitest';
import { nextTrapIndex } from '../src/components/ui/focus';

describe('the dialog focus trap', () => {
  it('moves forward through the list', () => {
    expect(nextTrapIndex(0, 3)).toBe(1);
    expect(nextTrapIndex(1, 3)).toBe(2);
  });

  it('wraps from the last element to the first', () => {
    expect(nextTrapIndex(2, 3)).toBe(0);
  });

  it('wraps backwards from the first element to the last', () => {
    expect(nextTrapIndex(0, 3, true)).toBe(2);
    expect(nextTrapIndex(2, 3, true)).toBe(1);
  });

  it('pulls focus into the list when it is on the dialog itself', () => {
    // -1 is "focus is not on a focusable child".
    expect(nextTrapIndex(-1, 3)).toBe(0);
    expect(nextTrapIndex(-1, 3, true)).toBe(2);
  });

  it('has nowhere to go in an empty dialog', () => {
    expect(nextTrapIndex(-1, 0)).toBe(-1);
    expect(nextTrapIndex(0, 0, true)).toBe(-1);
  });
});
