# UI system

The design system every screen of this product is built from. It is not a
style guide: it is the set of decisions a lane has to make the same way the
last lane did, written down so "one kit, one nav, one period, one vocabulary"
is checkable rather than aspirational.

Read this before writing UI. If something here is wrong for the task, change
it here in the same commit and say why - do not fork it in a page.

## 1. What the product is trying to look like

**A payroll control room for the operator; a calm pocket app for the
employee.** Same tokens, same kit, same honesty rules - two shells.

The aesthetic is *provable correctness*. The product's brand is the trace, the
rule-pack version, the maker-checker pair, the audit chain, "your data stays
in India". Surface those at the moments of doubt (sign in, approve, release,
payslip). No decorative gradients, no glassmorphism, no stock illustrations.

## 2. State honesty (the rules that are tested)

1. **Never a success tone on zero, empty or unknown.** `Stat` enforces it: a
   zero-like value or `empty` is neutral, and a `success` tone is downgraded.
2. **Deltas render only with a named baseline.** `Stat.delta` requires
   `baseline`; a delta without one is not rendered.
3. **"No results" is not "passed".** An empty state is neutral and names the
   next action. Reconciliation says nothing about agreement until a compare
   has run.
4. **A stepper shows the true state.** `RunStatusStepper` draws DRAFT and
   COMPUTING as their own step (with the start time when it has one), FAILED
   and VOIDED as a stop, and an unknown status as itself.
5. **Every async surface says when it started and what to do if it stalls.**
6. **Humans never see raw enums, UUIDs, diff punctuation or internal paths.**
   Resolve names (`StatusBadge`, `statusLabel`, `actionLabel`), show the month,
   render before -> after as labelled fields.
7. **A disabled control says why** (`Button.disabledReason`).
8. **No dead links.** A nav item whose route does not exist yet is `ready:
   false` and is not rendered.

## 3. Tokens (`apps/web/src/app/globals.css`)

All colour lives in CSS variables; **no component may contain a hex literal.**

| Token | Value | Use |
|---|---|---|
| `--background` | `#f7f8fa` | page |
| `--surface` | `#ffffff` | cards, bars |
| `--border` | `#e4e7ec` | hairlines |
| `--text` / `--muted` | `#101828` / `#667085` | copy |
| `--accent` | `#1a63e8` | one accent, 4.95:1 on the page background |
| `--info-bg/-border/-text` | `#eff8ff` / `#b2ddff` / `#175cd3` | informational |
| `--success-*` | `#ecfdf3` / `#abefc6` / `#067647` | done, verified |
| `--warning-*` | `#fffaeb` / `#fedf89` / `#b54708` | needs a person |
| `--danger-*` | `#fef3f2` / `#fecdca` / `#b42318` | refused, failed |
| `--neutral-*` | surface / border / muted | nothing to say |
| `--radius-sm/md/lg` | 8 / 10 / 14 px | |
| `--space-1..8` | 4..32 px | a 4px grid |
| `--shadow-1/2` | two elevations | |
| `--focus-ring` | 2px accent, 2px offset | every focusable thing |
| `--motion-fast/base`, `--ease-out` | 120ms / 180ms | |

The danger red is `#b42318`, not `#d92d20`: the old one was 4.44:1 on the
danger badge's own background and axe caught it. Every ratio above was
measured; do not "tidy" a value without re-measuring.

Dark mode is deferred. The token layer is ready for it; adding a hex outside
the layer is not.

## 4. Type

- **Inter** (latin, 400/500/600/700) and **Noto Sans Devanagari** (400/500/600),
  self-hosted from `apps/web/src/app/fonts/` (OFL, licences beside the files)
  through `next/font/local` in `app/layout.tsx`. `display: swap`,
  `adjustFontFallback: 'Arial'`; Devanagari is loaded but not preloaded.
- Scale: 12 / 13 / 14 / 16 / 20 / 24 / 30 (`--text-*`).
- Money, counts, codes and hashes: `font-variant-numeric: tabular-nums`
  (`.mono`, `.num`). Indian grouping always (`rupees()`, `rupeesCompact()`).
- One `<h1>` per page. Body line length <= 75ch.

## 5. Icons

`lucide-react`, **static per-icon imports** (`components/layout/nav-icons.ts`
shows the pattern). 16px inline, 20px nav, 24px empty state, stroke 1.75.
`aria-hidden` unless the icon is the only label, in which case the control
carries `aria-label`. Icons accompany colour and text; they never replace them.
No emoji or unicode glyphs as icons (`☰`, `✓`, `▲` are gone).

## 6. Motion

120-180ms ease-out for hover, dialog and toast (`.dialog-enter`). Skeleton
pulse stays. `prefers-reduced-motion` disables all of it (one rule, top of
`globals.css`). Long computes show elapsed time and step progress, and a
"taking longer than expected" state past a threshold. Lock and release get a
quiet confirmation (a check and a count), never confetti.

## 7. Data visualisation

One accent plus semantic tones. Sparklines in `Stat` (hand-rolled SVG, no
chart library). Attendance month heatmap using the existing status chip
language. Variance as a diverging bar list, never a pie. Every chart has a
text or table alternative.

## 8. The kit (`apps/web/src/components/ui`)

| Component | Contract |
|---|---|
| `Button` | `variant`, `size` sm/md/lg, `loading`, `icon`, `disabledReason` (focusable wrapper explains a disabled button) |
| `Badge` | `tone`, optional `icon`, `className`; tones from variables |
| `StatusBadge` | one product-wide tone vocabulary + humanised label + icon where it adds meaning; unknown status is neutral |
| `Alert` | `tone` with an icon, optional `title`, `action`, opt-in `role` |
| `ErrorBanner` | message + retry |
| `Card` | `title`, `subtitle`, `actions`, `flush`, `density`, `footer`; the title is an **h2** (a card is a section of the page, and an h3 under the page's h1 skipped a level - axe flagged it) |
| `ConfirmDialog` | alertdialog; `confirmWord` for irreversible money actions |
| `Modal` | focus-trap stack + restore, `size` md/lg/xl, 180ms enter |
| `EmptyState` | neutral, `icon` slot, one action |
| `Field` | label + error + hint, `required` marker, character count, children-clone (load-bearing) |
| `Select` | native select, our chevron |
| `MoneyField` | rupee in, paise out, live paise echo; never a float |
| `MonthPicker` | the one month control |
| `FileDropzone` | keyboard-operable, chosen-file chip, inline type/size refusal |
| `FilterBar` | grid + `activeFilters` chips + `onClearAll`; `SearchInput` |
| `Pagination` | "Showing x-y of n", optional page-size select |
| `PageHeader` | one H1, `breadcrumbs` or back link, actions |
| `RolePicker` | described checkboxes |
| `RunStatusStepper` | truthful (see 2.4), `aria-current="step"` |
| `Skeleton` | block, card, `SkeletonRows`, `SkeletonChart` |
| `Stat` | value, tone, `sparkline`, `delta` (baseline required), `empty`, `dense` |
| `Table` | scroll container (`relative`), `density`, `maxHeight` + sticky head, `totals` row, `align` on TH/TD |
| `Toast` | live region, errors last twice as long, optional `action` |
| `focus.ts`, `useFocusTrap` | do not touch except to test |

**There is exactly one kit.** `apps/web/src/app/payroll/_components/ui.tsx` is
a second, older one still used by TraceDrawer, LineTable, ExceptionList and
ExportMenu - its `danger` variant renders as primary. Deleting it is the first
task of the payroll lane. `app/employees/_components/ui.tsx` only re-exports
the shared kit and is fine.

## 9. Layout (`apps/web/src/components/layout`)

- **`AppShell`** chooses the shell from the path (`shellFor` in `nav.ts`):
  everything under `/self` is the employee shell, everything else the admin
  shell. It keeps the skip link, the SSR-honest children, the public-path
  exactness and the single PeriodContext.
- **`Sidebar`** (admin): role-filtered from the session, hidden below 1024px,
  icon rail 1024-1279px, full at 1280px.
- **`TopBar`** (admin): one period control, the account menu, and the menu
  button below 1024px. The tenant name is not repeated here.
- **`EmployeeShell`**: no admin link, ever. Rail on desktop, bottom tab bar
  under 768px (44px targets), More for the rest.
- **`nav.ts`** is the one navigation source: `shell`, `icon`, `roles`, `group`,
  `ready`, `tab`. Unknown roles render no admin links.
- **`SessionContext`** reads `GET /v1/auth/me` (roles, name, email, scope).
  The API remains the only authority; the context is presentation, and its
  failure direction is "anonymous", never "administrator".
- **`PeriodContext`** is the single period source; page-level month controls
  are removed or bound to it read-only.
- **`BrandingContext`** / **`BrandMark`**: one provider, one mark, logomark
  fallback when the tenant has no logo.
- **`UserMenu`**: name, email, roles, sign out.

## 10. Tables and forms

Tables: money and counts right-aligned with tabular numerals; sticky header
inside a table that has its own scroll area; a totals row where the domain
sums; sortable headers are buttons only where sorting exists; row click-through
where a detail exists; below 900px the run list and employee list become
stacked cards.

Forms: sectioned cards with a section nav on long forms; inline validation on
blur and an error summary on submit; every disabled submit states its reason;
Cmd/Ctrl+Enter saves where the form is the page's purpose.

## 11. Budgets

- WCAG 2.2 AA, axe-core clean on every route; contrast >= 4.5:1 text.
- Horizontal overflow 0 at 360 / 390 / 768 / 1024 / 1280 / 1440.
- Lighthouse >= 90 performance, >= 95 accessibility on `/`, `/payroll`, `/self`;
  CLS < 0.02; shell route JS <= 180 KB gzipped.

## 12. What a lane must not do

- Introduce a second kit, a second nav, a second period source or a second
  status vocabulary.
- Add a hex literal, a raw enum, a raw UUID or a success tone on an empty
  state to a human surface.
- Add a link to a route that does not exist.
- Regress the accessibility behaviour the kit already has (focus trap and
  restore, `aria-current`, alertdialog, live region, skip link).
- Edit outside its lane's files; if a shared kit change is needed, report it
  instead of forking it.

## 13. Where design research comes from

Two sources, and the rule for both is the same - **patterns, never copies**.

- `docs/design/UX-PATTERNS.md` - our own specification of the fourteen
  patterns, with the states, the data source, the honest fallback and the
  acceptance assertions for each.
- `docs/design/COMPETITOR-UX-NOTES.md` - clean-room notes on what the market
  does, every claim tied to a URL, with what could NOT be verified marked as
  unverified.
- **MotionUIKit** (the `motionuikit` MCP server, configured in the GLOBAL
  OpenCode config, not in this repository) - its sections, components and
  templates are a **motion and layout reference**: what a transition can
  carry, how a section can be composed, which patterns read as "payroll
  operator" rather than "generic admin". Anything taken from it lands in our
  own tokens and our own components, with our own copy - the way the
  competitors' patterns were adopted. It is a source of ideas and of motion
  specs, never of code or of wording.

Our own kit already carries the motion rules: 120-180ms ease-out, a
reduced-motion switch-off, and the truthfulness rules above (a locked run does
not celebrate, a release confirmation says how many payslips cannot be
unsent). A motion that contradicts those rules does not ship.

