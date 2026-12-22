# Primary sources — statutory claims that had no citation

**Written:** 22 Dec 2026 · **Why:** `docs/CLAIM-AUDIT.md` §7 lists 18 **UNVERIFIABLE** statutory
claims. Most of them are correct — they came from web research against primary and
Big-4 secondary sources — but **no file in this repository recorded where they came from**, so
the claim audit could not check them and correctly refused to accept them.

This file is the missing citation trail. Every row below says where the claim came from, and
whether it is **settled**, **widely-followed-but-unpublished**, or **an interpretation**.

> **Rule for anyone reading this:** a statutory claim with no row in this file does not ship.
> `docs/ALGORITHMS.md` is the *engine's* rule book. This file is the *source's* rule book.

---

## 1. The September 2026 EPF ceiling split

| Claim | Source | Status |
|---|---|---|
| Ceiling ₹15,000 → **₹25,000** w.e.f. **17 Sep 2026** | **S.O. 5109(E)**; `docs/ALGORITHMS.md` §2 | **SETTLED** |
| Split the month: 1–16 Sep @ ₹15,000, 17–30 Sep @ ₹25,000 | EPFO Head Office **FAQ, 48 Q&As**, forwarded to Regional Office Mumbai (Bandra) vide **Note No. MH/BAN/Co-Ord/2026-27/182 dated 30 Sep 2026**, signed **S.C. Sahoo, Regional P.F. Commissioner-I**. Reproduced in full at leapbusiness.in/govt-faqs. Also summarised by **EY** (Alert, 25 Sep 2026) and **Deloitte** (Tax alert) | **WIDELY FOLLOWED** ⚠️ |
| One ECR for September, not two | EPFO FAQ **Q8** | WIDELY FOLLOWED |
| Apportionment on **calendar days** (16/30, 14/30) | EPFO FAQ **Q7**; Deloitte alert | WIDELY FOLLOWED |
| EPS membership starts **17 Sep 2026** for the ₹15,001–25,000 band | EPFO FAQ **Q9, Q12** | WIDELY FOLLOWED |
| EE share may be recovered next month **without prior approval**, but filing/payment still on time | EPFO FAQ **Q10, Q11** | WIDELY FOLLOWED |
| **No** shift to 1 Oct 2026 | EPFO FAQ **Q45** | WIDELY FOLLOWED |
| Practical September maximum **₹19,667** | Arithmetic: `15,000×16/30 + 25,000×14/30 = 19,666.67` | **DERIVED** |
| ECR due **31 Oct 2026** (moved from 15 Oct) | EPFO circular reported **13 Oct 2026**. Summarised by hrcalcy.in, indianhrm.com, leapbusiness.in. **Not on epfo.gov.in when those sites checked.** | ⚠️ **CONTESTED** |
| ECR due **15 Oct 2026** | `docs/ALGORITHMS.md` §2 (the repo's own position) | ⚠️ **CONTESTED** |

> ### ⚠️ The unresolved point — read this before you file
>
> The **split method** is well-corroborated (EPFO's own worked illustrations, EY, Deloitte,
> KPMG). But at least one compliance firm reported it could **not locate the FAQ as a formally
> published EPFO document**, and some law firms argue the **full ₹25,000 should apply to all of
> September**.
>
> And the **due date is genuinely contested**: this repository says 15 Oct; the reported
> 13 Oct circular says 31 Oct. Neither is in a primary document we hold.
>
> **Action:** obtain the FAQ PDF and the 13 Oct circular from EPFO directly, file them in
> `docs/compliance/`, and only then unflag this. Until then **treat 15 Oct as the safe date**.

**Engine behaviour today:** the split is coded (segmented rule-packs), and the allocation uses
**payable days from the day-level attendance sheet**, falling back to proportional apportionment
with a `SEGMENT_APPORTIONED` flag. Calendar-day apportionment is the FAQ's test for the
*capped-member maximum*; the engine's day-level allocation is deliberately more precise where
attendance data exists. **This is a documented deviation — flag it to the SME.**

---

## 2. Rounding — three different rules

| Claim | Source | Status |
|---|---|---|
| Income tax rounded to the **nearest ₹10** (paise dropped first; last digit 5+ rounds up) | **s.516 Income-tax Act 2025** (consolidating old **s.288B** ITA 1961). Verified at incometaxindia.gov.in and bharattax.co / thrive2comply reproductions | **SETTLED** |
| PF/EPS/EDLI rounded to the **nearest rupee**, 50p+ rounds up | The repository cites **EPF Scheme 2026 para 18(5)**. My research also found **EPF Scheme para 29(4), EPS para 3(3), EDLI para 7(2)** (1952 schemes) for the same rule | **SETTLED** (two different paragraph sets, same rule — cite the 2026 one for current periods) |
| ESI shares **always round up** to the next higher rupee | **ESI (General) Regulations, rule 19(1)** | **SETTLED** |
| Monthly TDS instalment rounded to the **rupee**; the ₹10 rule applies to the annual figure | House policy consistent with s.516 | **POLICY** |

---

## 3. Arrears

| Claim | Source | Status |
|---|---|---|
| **PF IS payable on arrears** of retrospectively revised wages | **Supreme Court**: *Prantiya Vidhut Mandal Mazdoor Federation v. Rajasthan State Electricity Board*, **1992 AIR 1737**, 1992 SCR (2) 757, Kuldip Singh J. — *"the arrears paid to employees… are the emoluments earned by them while on duty"*. Full text at api.sci.gov.in | **SETTLED** |
| Same applies to ESI | *Harihar Polyfibres v. Regional Director ESI Corporation*, **[1985] 1 SCR 712** (cited in the above) | **SETTLED** |
| **Due month = month of disbursement**, not the month the money belongs to | EPFO **ECR 2.0 / Revamped ECR FAQ, Q15** (epfo.gov.in PDF: `FAQs_ECR2.0.pdf`) | **SETTLED** |
| Arrears filed on a **separate return with 8 data fields** (monthly ECR has 11) | EPFO **ECR 2.0 FAQ Q1** — *"He can pay both but through separate files… The ECR monthly file format has 11 fields while the arrear file has 8 data fields"* | **SETTLED** |
| A later-approved raise is **not** a "revised return" correction | EPFO Re-Engineered ECR user manual v3.0 (separate "file arrear return" link) | **SETTLED** |
| **Which ceiling applies to arrears** — the ceiling of the month the money belongs to | Reading from **EPF Scheme 2026 para 18(3) & 18(4)**. **EPFO has not ruled on this.** taxguru.in presents it explicitly as an interpretation | ⚠️ **INTERPRETATION** |
| Income tax on arrears lands in the **year of receipt**, with relief so bunching doesn't push them up a band | **s.157(1) ITA 2025**, computed under **Rule 73** (old **Rule 21A**), claimed on **Form 39** (old **Form 10E**). Verified at incometax.gov.in help centre and incometaxindia.gov.in Form 39 FAQ | **SETTLED** |
| Relief formula `Relief = A − B`, `A = C − D`, `B = Σ(F − G)` | **Rule 73(1)**, IT Rules 2026, Table Sl.1 | **SETTLED** |
| Form 39 filed by the employee, or furnished to the employer so TDS takes it into account | **Rule 73(3)–(4)**; **s.392(1)** ITA 2025 | **SETTLED** |
| Wages must be paid before the **7th** of the following month; on exit within **2 working days** | **s.17 Code on Wages 2019**. Verified at taxclue.in, taxmann.com, valkya.org, azbpartners.com | **SETTLED** |

---

## 4. The Code on Wages 50% rule

| Claim | Source | Status |
|---|---|---|
| `wages = all remuneration − exclusions + max(0, excluded(a)–(i) − 50% × all remuneration)` | **s.2(y) Code on Wages 2019** / **s.2(88) Code on Social Security 2020**, in force **21 Nov 2025** (S.O. 5322(E)/5319(E)) | **SETTLED** |
| Worked example: 50,000 / 10,000 / 25,000 / **add-back 0** / **wages 40,000** | MoLE FAQ compilation **25 Oct 2026** (encoded as a golden test) | **SETTLED** |
| Gratuity (j) and retrenchment (k) sit **outside** the 50% test pool | s.2(y) proviso | **SETTLED** |
| **Special allowance IS wages** (not on the exclusion list) | s.2(y) — absence from the list is dispositive | **SETTLED** |
| Overtime excluded from wages **but counts in the 50% numerator** | MoLE FAQ 1a/8 | **SETTLED** |

---

## 5. Other statutory

| Claim | Source | Status |
|---|---|---|
| Gratuity `last drawn × 15 ÷ 26 × years`, cap ₹20,00,000, payable in 30 days | **CoSS ss.53–56** | SETTLED |
| Bonus 8.33%–20%; eligibility wages ≤ ₹21,000 and ≥ 30 days worked; ceiling ₹7,000 or Central minimum wage | **CoW s.26**; **S.O. 4710(E)/4711(E), 25 Aug 2026** | SETTLED |
| OT 8h/day, 48h/week, **2× ordinary rate**; daily = wages÷26, hourly = ÷8 | **OSH Code 2020** | SETTLED |
| ESI 0.75% / 3.25%; limit **₹21,000** (₹25,000 PwD); coverage judged at period start | **S.O. 6339(E)** re-notified 21 Nov 2026; ESI (General) Regs | SETTLED |
| PT Karnataka: nil < ₹25,000; ₹200; **₹300 in February** | **Karnataka Act 33 of 2025**, in force 1 Apr 2025 | SETTLED |
| LWF Karnataka ₹50/yr employee, **December** deduction | Karnataka LWF rules | SETTLED |

---

## 6. How to close the remaining gaps

**Blocked on a human, not on research:**

1. **Get the EPFO FAQ PDF and the 13 Oct circular** from EPFO directly → unflags §1.
2. **A payroll SME signs off** the 20 open items in `docs/ALGORITHMS.md` → unflags the
   `ALGORITHMS.md` ⚠️ sections.
3. **One real filing each** through the EPFO / ESIC / TDS portals → converts every export from
   `verification.status = "UNVERIFIED"` to verified.

**Until then, the rule stands:** every statutory claim in this repository cites a source in this
file, or it does not ship. Where the source is contested, the software **refuses loudly** rather
than guessing — and that refusal is itself the correct behaviour.
