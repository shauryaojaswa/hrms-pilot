/**
 * The state-honesty rules, as rendered.
 *
 * docs/design/UI-SYSTEM.md §2 says these rules are tested, not remembered.
 * Each test renders the component and checks the rule the component is
 * supposed to enforce on callers:
 *
 *  1. a zero, a dash or an explicit `empty` is NEVER painted as a success;
 *  2. a delta renders only when it names the baseline it compares with;
 *  3. a run stepper shows the TRUE state - COMPUTING is its own step, FAILED
 *     is a stop and not a step, and an unknown status is shown as itself;
 *  4. an unknown status badge is neutral, never guessed at.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Stat } from '../src/components/ui/Stat';
import { RunStatusStepper } from '../src/components/ui/RunStatusStepper';
import { StatusBadge } from '../src/components/ui/StatusBadge';

describe('a number with a label cannot lie about state', () => {
  it('never paints zero as a success', () => {
    const markup = renderToStaticMarkup(
      createElement(Stat, { label: 'Net', value: '₹0', tone: 'success' }),
    );
    expect(markup).not.toContain('--success-text');
    // ...and it is not "nothing happened" either: the number is still there.
    expect(markup).toContain('₹0');
  });

  it('never paints an explicit empty as a success', () => {
    const markup = renderToStaticMarkup(
      createElement(Stat, { label: 'Gross', value: '—', tone: 'success' }),
    );
    expect(markup).not.toContain('--success-text');
  });

  it('renders a delta only when the baseline is named', () => {
    const withBaseline = renderToStaticMarkup(
      createElement(Stat, {
        label: 'Gross',
        value: '₹7,416.66',
        delta: { value: '+₹1,200', direction: 'up', baseline: 'vs October 2026' },
      }),
    );
    expect(withBaseline).toContain('vs October 2026');

    // A delta object WITHOUT a baseline is the exact shape that once printed
    // "+Rs 7,416.66 vs previous" above a panel saying there was no previous
    // run. It renders nothing.
    const withoutBaseline = renderToStaticMarkup(
      createElement(Stat, {
        label: 'Gross',
        value: '₹7,416.66',
        delta: { value: '+₹7,416.66', direction: 'up', baseline: '' } as any,
      }),
    );
    expect(withoutBaseline).not.toContain('+₹7,416.66');
    expect(withoutBaseline).not.toContain('▲');
  });
});

describe('a run stepper shows the state the run is in', () => {
  it('shows COMPUTING as its own step, with a clock when it has one', () => {
    const markup = renderToStaticMarkup(
      createElement(RunStatusStepper, {
        status: 'COMPUTING',
        startedAt: '2026-12-19T10:00:00.000Z',
      }),
    );
    expect(markup).toContain('Computing');
    expect(markup).toContain('aria-current="step"');
    // No step of the path is done or current while it computes: the old
    // stepper highlighted "1 Computed" for a run that had computed nothing.
    expect(markup).not.toMatch(/aria-current="step"[^>]*>[^<]*Computed/);
    expect(markup).toContain('since');
  });

  it('shows FAILED as a stop, and no step as current', () => {
    const markup = renderToStaticMarkup(createElement(RunStatusStepper, { status: 'FAILED' }));
    expect(markup).toContain('Failed');
    expect(markup).not.toContain('aria-current="step"');
  });

  it('shows an unknown status as itself rather than as nothing', () => {
    const markup = renderToStaticMarkup(createElement(RunStatusStepper, { status: 'SOMETHING_NEW' }));
    expect(markup).toContain('Something new');
    expect(markup).not.toContain('aria-current="step"');
  });
});

describe('an unknown status badge is neutral', () => {
  it('does not guess a tone it does not know', () => {
    const markup = renderToStaticMarkup(createElement(StatusBadge, { status: 'NEVER_SEEN' }));
    expect(markup).toContain('--neutral-text');
    expect(markup).not.toContain('--success-text');
    expect(markup).not.toContain('--danger-text');
  });
});
