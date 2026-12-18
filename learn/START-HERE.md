# How this learning run works

You are learning the architecture of the HRMS in this repo (`hrms/`). We go **lesson by lesson**.
Each lesson has the same four beats:

```
TEACH  →  RESOURCE  →  TEST  →  (I grade)  →  NEXT LESSON
```

I never move you forward until you have shown me you got it. That is the point: reading is not
learning, retrieval is.

---

## The ADHD protocol (how we work)

Your brain does not have a storage problem, it has a **loading-screen** problem. So:

| Rule | What it means in practice |
|------|---------------------------|
| **One idea per block** | Every section is a single idea. If a section has two ideas, it is two sections. |
| **Never more than ~8 minutes of reading without a decision point** | I put a `✋ STOP` marker when you should write something down, not just read. |
| **The "why" comes before the "what"** | No technology is explained until you know the failure it prevents. You will never be asked to memorise a choice without being told what breaks without it. |
| **Visible progress** | `PROGRESS.md` shows exactly where you are. You never have to hold the map in your head. |
| **Test first, not later** | The quiz is not a formality. It is where the memory forms. |
| **Big things get split** | If a topic is too big for one sitting, it gets its own file and its own lesson slot. |
| **Resume is a first-class command** | Say `resume` and I'll re-anchor you in 30 seconds. |
| **Nothing is lost** | Every lesson and every quiz is written to `learn/phases/`. Close the chat, come back later, it's all there. |

### Commands you can use any time

- `resume` — re-orient: where we are, what was last, what's next
- `deeper` — I go 2 levels deeper on the last thing I taught
- `example` — I walk one concrete end-to-end example (real numbers) through the last concept
- `why` — I justify the last decision with the tradeoff table and the failure it prevents
- `quiz harder` — I give you a harder version of the last quiz
- `skip` — I'll note what was skipped and move on; it stays on the review list
- `explain like I'm 5` — I re-teach the last idea with zero jargon
- `resend resources` — I re-give the links for the current lesson

---

## The map (12 lessons)

```
L0  Orientation ............................. DONE (you are here)
L1  High-level design — the map ............. ← YOU ARE HERE
L2  The stack & the "pattern vs product" discipline
L3  Multi-tenancy — making leaks impossible
L4  Money & time — the two hardest problems
L5  The payroll engine (the crown jewel)
L6  Attendance → salary — the math
L7  Statutory & TDS — law as data
L8  The platform — API, events, worker, idempotency
L9  Security, DPDP & privacy
L10 Infrastructure, cost & scaling triggers
L11 Functional perspective — end-to-end journeys + gates
```

Each lesson ends with a graded test. Total: ~12 lessons. Each lesson ≈ 25–40 minutes of your
time. You can stop and resume at any point.

---

## Where the source material lives

Everything I teach comes from this repo — not from my memory. When I make a claim, you can
check it against a file:

| Topic | File |
|-------|------|
| The full architecture | `hrms/ARCHITECTURE.md` |
| The 16 ADRs | `hrms/docs/architecture/adr/` |
| The 5 delivery phases + gates | `hrms/docs/DELIVERY-PLAN.md` |
| Verified statutory rules | `hrms/docs/ALGORITHMS.md` |
| API + event contracts | `hrms/docs/architecture/API-CONTRACT.md`, `EVENT-CONTRACTS.md` |
| System design | `hrms/docs/architecture/ECOSYSTEM-DESIGN.md` |
| Current state of the build | `hrms/docs/CONTINUATION.md`, `hrms/docs/FEATURE-MATRIX.md` |
| Competitive research | `hrms/docs/research/` |

**Your job in this learning run:** become able to (a) explain any architectural decision to
someone else, (b) predict what breaks when you change something, and (c) spot a wrong decision
if one shows up in a pull request.

---

## The single most important idea (read it before L1)

> An HRMS is **not a database with screens**.
> It is **one deterministic function** that turns *facts about time* into *rupees*,
> wrapped in machinery that makes that function **correct, explainable, and irreversible**.
>
> The screens exist to feed facts in and to show rupees out.

If you remember only that, you will never be lost in this codebase.
