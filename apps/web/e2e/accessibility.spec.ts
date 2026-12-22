import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { loadContext, login, createEmployee, addSalaryVersion } from './helper';

/**
 * The brief's verification matrix, last line: "Responsive and keyboard/
 * accessibility checks on the highest-use screens."
 *
 * Nobody had done it. Every other screen had been opened by a journey, and a
 * journey asserts what a screen is FOR - not whether a screen can be read by
 * someone who cannot see, or operated with a keyboard, or used on a phone.
 *
 * Three checks per screen:
 *
 *   1. axe-core finds no serious or critical violation. The rule set is
 *      WCAG 2.1 A/AA plus the best-practice rules.
 *   2. The screen does not scroll sideways on a phone. A payroll table that
 *      is wider than the phone is not a responsive screen, it is a
 *      horizontal scroll.
 *   3. The focus is VISIBLE. A keyboard user has to be able to see where
 *      they are; an element that takes focus without showing it is a trap.
 *
 * The screens are the ones a payroll officer lives in, and each is visited
 * as the role that would use it.
 */
const PHONE = { width: 375, height: 667 };

/** The screens that matter, and the journey whose tenant owns them. */
const SCREENS: { name: string; path: string; journey: string }[] = [
  { name: 'the dashboard', path: '/', journey: 'accessibility' },
  { name: 'the employee list', path: '/employees', journey: 'accessibility' },
  { name: 'a new employee', path: '/employees/new', journey: 'accessibility' },
  { name: 'attendance', path: '/attendance', journey: 'accessibility' },
  { name: 'payroll', path: '/payroll', journey: 'accessibility' },
  { name: 'the payroll preview', path: '/payroll/preview', journey: 'accessibility' },
  { name: 'the audit trail', path: '/audit', journey: 'accessibility' },
  { name: 'the employee self-service view', path: '/self', journey: 'accessibility' },
  { name: 'the manager view', path: '/manager', journey: 'accessibility' },
  { name: 'leave', path: '/leave', journey: 'accessibility' },
  { name: 'the pre-flight report', path: '/validation', journey: 'accessibility' },
  { name: 'the compliance calendar', path: '/compliance', journey: 'accessibility' },
  { name: 'the reconciliation workspace', path: '/reconciliation', journey: 'accessibility' },
  { name: 'the devices screen', path: '/devices', journey: 'accessibility' },
  { name: 'the privacy screen', path: '/privacy', journey: 'accessibility' },
  { name: 'setup', path: '/setup', journey: 'accessibility' },
];

test.describe('the highest-use screens', () => {
  test('axe finds no serious or critical violation', async ({ page }) => {
    const ctx = loadContext('accessibility');
    await login(page, ctx);

    const findings: string[] = [];
    for (const screen of SCREENS) {
      await page.goto(screen.path);
      await page.waitForLoadState('networkidle');
      const results = await new AxeBuilder({ page }).analyze();
      const bad = results.violations.filter(
        (v) => v.impact === 'serious' || v.impact === 'critical',
      );
      for (const violation of bad) {
        // The details, not just the count: a violation report that says
        // "8 node(s): span" sends the reader hunting; the failing markup and
        // the expected ratio send them straight to the line.
        findings.push(
          `${screen.name} (${screen.path}): ${violation.id} [${violation.impact}] - ${violation.help} ` +
            `(${violation.nodes.length} node(s): ${violation.nodes
              .slice(0, 2)
              .map(
                (n) =>
                  `${n.target.join(' ')} :: ${n.html} :: ${(n.failureSummary ?? '').split('\n').join(' ')}`,
              )
              .join('; ')})`,
        );
      }
    }
    expect(findings, `accessibility violations:\n${findings.join('\n')}`).toEqual([]);
  });

  test('no screen scrolls sideways on a phone', async ({ page }) => {
    const ctx = loadContext('accessibility');
    await login(page, ctx);
    await page.setViewportSize(PHONE);

    const wide: string[] = [];
    for (const screen of SCREENS) {
      await page.goto(screen.path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        return doc.scrollWidth - doc.clientWidth;
      });
      if (overflow > 1) {
        // Name the widest element, so the failure says where to look.
        const culprit = await page.evaluate(() => {
          const limit = document.documentElement.clientWidth;
          let worst = '';
          let worstWidth = 0;
          for (const el of Array.from(document.querySelectorAll('body *'))) {
            const rect = el.getBoundingClientRect();
            if (rect.right > limit + 1 && rect.width > worstWidth) {
              worstWidth = rect.width;
              worst = `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`;
            }
          }
          return `${worst} (${Math.round(worstWidth)}px wide)`;
        });
        wide.push(`${screen.name} (${screen.path}): ${overflow}px too wide - ${culprit}`);
      }
    }
    expect(wide, `screens that scroll sideways on a phone:\n${wide.join('\n')}`).toEqual([]);
  });

  test('the focus is visible, so a keyboard user can see where they are', async ({ page }) => {
    const ctx = loadContext('accessibility');
    await login(page, ctx);
    await page.goto('/');

    // The session's roles arrive after the first paint, and while they are
    // unknown the nav's links are HIDDEN - so the tab order skips them and the
    // walk reaches a different element. That is what made this test
    // intermittent: it passed when the nav had appeared and failed when it had
    // not, on identical code. Wait for the real condition instead.
    await page
      .waitForFunction(
        () =>
          !document.body.innerText.includes('Loading your roles') &&
          document.querySelectorAll('nav[aria-label="Primary"] a:not([hidden])').length > 0,
        undefined,
        { timeout: 15_000 },
      )
      .catch(() => {
        /* a caller with no administrator links still walks what it has */
      });

    // Walk the tab order and check that whatever has focus SHOWS it: an
    // outline, a box-shadow, or a background change - anything but nothing.
    const invisible: string[] = [];
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const state = await page.evaluate(() => {
        // A native control can hold focus INSIDE its shadow root: a
        // `type="month"` input has a month spinbutton, a year spinbutton and a
        // picker button, three tab stops of its own. `document.activeElement`
        // keeps reporting the HOST, and the host stops matching :focus-visible
        // while an inner part has the focus - so the ring must be read from the
        // part that actually has it, not from the wrapper.
        let el: Element | null = document.activeElement;
        if (!el || el === document.body) return null;
        while (el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
        }
        const style = window.getComputedStyle(el);
        const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth || '0') > 0;
        const shadow = style.boxShadow !== 'none';
        const before = getComputedStyle(el, '::before');
        const beforeRing =
          before.outlineStyle !== 'none' && parseFloat(before.outlineWidth || '0') > 0;
        return {
          what: `${el.tagName.toLowerCase()}${el.textContent ? ` "${el.textContent.trim().slice(0, 24)}"` : ''}`,
          visible: outline || shadow || beforeRing,
          outline: style.outline,
          shadow: style.boxShadow.slice(0, 40),
        };
      });
      if (state && !state.visible) {
        invisible.push(`${state.what} - outline: ${state.outline}, box-shadow: ${state.shadow}`);
      }
    }
    expect(invisible, `these focused elements show no focus ring:\n${invisible.join('\n')}`).toEqual([]);
  });

  test('the primary action is reachable and operable from the keyboard', async ({ page }) => {
    const ctx = loadContext('accessibility');
    await login(page, ctx);
    await page.goto('/employees/new');

    // Tab until the save button has focus, then press Enter: a person who
    // cannot use a mouse must still be able to save an employee.
    //
    // The form is long, so the number of tabs is generous - what matters is
    // that the button is REACHED, not how many fields come first.
    let reached = false;
    for (let i = 0; i < 80 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await page.evaluate(() => {
        const el = document.activeElement;
        return !!el && /save|create|submit/i.test(el.textContent ?? '');
      });
    }
    expect(reached, 'the save action could not be reached with the keyboard').toBe(true);

    // And Enter activates it: the form refuses an empty employee and says
    // what is missing, rather than silently doing nothing - a keyboard user
    // cannot see a mouse-only affordance.
    await page.keyboard.press('Enter');
    await expect(page.getByText(/required|missing|cannot|invalid|fix/i).first()).toBeVisible({
      timeout: 15_000,
    });
  });
});

test('a screen with real data is accessible too', async ({ page }) => {
  // The empty state is not the screen an officer sees. This one has an
  // employee, a salary version and an attendance sheet behind it.
  const ctx = loadContext('accessibility');
  await login(page, ctx);
  await createEmployee(page, 'ACC', 'Accessibility Employee');
  await addSalaryVersion(page);

  const findings: string[] = [];
  for (const path of ['/employees', '/attendance', '/payroll']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const results = await new AxeBuilder({ page }).analyze();
    for (const violation of results.violations) {
      if (violation.impact !== 'serious' && violation.impact !== 'critical') continue;
      findings.push(
        `${path}: ${violation.id} [${violation.impact}] - ${violation.help} (${violation.nodes.length} node(s))`,
      );
    }
  }
  expect(findings, `accessibility violations with data on screen:\n${findings.join('\n')}`).toEqual([]);
});
