/**
 * THE EMPLOYEE'S DECLARATION FORM, AS RENDERED.
 *
 * The regime is the one choice on this form that changes what the employee
 * pays every month, and it is offered as two CODE values - NEW and OLD. A
 * person who does not know Indian tax law cannot tell which is which from the
 * code, so the form has to SAY what each one does.
 *
 * The second rule this test pins: a raw enum never reaches a human surface.
 * The codes live in the input's value; the words live in the label.
 */
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeclarationForm } from '../../src/app/self/tax/_components/DeclarationForm';

const markup = renderToStaticMarkup(
  createElement(DeclarationForm, {
    current: null,
    financialYears: ['2026-27', '2025-26'],
    today: '2026-12-22',
    onSaved: () => undefined,
  }),
);

describe('the declaration form', () => {
  it('explains the regime in words, not in codes', () => {
    expect(markup).toContain('The new regime');
    expect(markup).toContain('The old regime');
    // What each one DOES, not what it is called.
    expect(markup).toContain('no Chapter VI-A claims');
    expect(markup).toContain('you can claim Chapter VI-A deductions');
  });

  it('never shows the raw enum to the reader', () => {
    // The codes are still in the markup - they are the values the form posts.
    // They are never the LABEL a person reads.
    expect(markup).not.toMatch(/>\s*NEW\s*</);
    expect(markup).not.toMatch(/>\s*OLD\s*</);
  });

  it('asks when the figures apply, and refuses a day in the future', () => {
    expect(markup).toContain('Applies from');
    expect(markup).toContain('max="2026-12-22"');
    expect(markup).toContain('cannot be in the future');
  });

  it('offers the years it may act on, in words', () => {
    expect(markup).toContain('2026-27 (April to March)');
    expect(markup).toContain('2025-26 (April to March)');
  });
});
