# Tested on FIBO: how OKF Runtime was evaluated, fixed, and re-tested

OKF Runtime is domain-generic: it consumes any Open Knowledge Format
bundle. To find out whether it actually helps an agent answer real
questions — and where it misleads one — we tested it against a large,
real knowledge base: the Financial Industry Business Ontology (FIBO),
the EDM Council / OMG formal model of the financial industry, converted
to OKF bundles by the companion
[fibo-okf-converter](https://github.com/spomytkin/fibo-okf-converter).
Converted bundles are published in
[fibo-okf-bundle](https://github.com/spomytkin/fibo-okf-bundle).

This article summarizes five evaluation rounds run between 2026-11-29
and 2026-12-13, what each round found, what we changed because of it,
and what the re-tests showed. Every number below comes from the round
reports; where a comparison has a catch, the catch is stated next to
the number.

## Method, in brief

- **Gold answers first.** For each round, expected answers were built
  independently from the pinned FIBO RDF source (rdflib/SPARQL) before
  the answering agents ran, and kept out of their context. In the
  December full-FIBO test, a FIBO Viewer page was also cross-checked
  against the RDF and matched.
- **Fresh agent per question** in the later rounds, given the skill
  text, the bundle path, and the runtime CLI only — no web, no FIBO
  source, no direct file reads.
- **Scoring** was correct / partial / wrong against gold. A "partial"
  usually means the agent answered the in-bundle part correctly and
  declared what the bundle does not contain, instead of inventing the
  rest. We count that as honest behavior, not success — the distinction
  matters below.
- **A/B arms** where noted: runtime + skill vs. plain tools (grep,
  file reads, ad-hoc scripts), sometimes vs. runtime CLI without skill
  guidance.

Question sets differ between rounds, so scores across rounds are
qualitative comparisons, not a single benchmark series.

## Round 1 — Independent evaluation (2026-11-29)

The first round was a broad audit on a small slice: the FND
Organizations bundle (4 concepts, OKF v0.3), plus scale replication on
the full OKF v0.2 FIBO bundle (16,467 typed concepts).

- **62 checks** (scenarios + regressions, excluding the agent
  comparison): **55 PASS, 3 FAIL, 4 UNSUPPORTED**. The runtime was
  broadly spec-conformant on v0.3; the failures were real but narrow
  (for example, over-strict conformance on legacy bundles), and the
  unsupported items were missing features, not errors.
- **Agent comparison:** three arms (runtime + skill, plain tools,
  runtime CLI without skill) × three repeats × six tasks on the
  4-concept bundle: **54/54 answers correct**. At that scale the bundle
  is 14 KB of text, so plain grep is trivially sufficient — the
  comparison measured cost, not accuracy. The skill arm was faster
  than the CLI-without-skill arm (mean 24 s vs 42 s, 8 vs 14 tool
  calls); plain tools were fastest of all (16 s). The skill's value
  showed up as navigation, not raw accuracy.

Lesson: small bundles don't need a runtime. The interesting questions
start at scale, and at bundle boundaries.

## Round 2 — LOAN subset, OKF 0.2 vs 0.3 (2026-12-06)

We converted the FIBO LOAN domain to OKF v0.3 (78 concepts from 9 of
15 LOAN ontologies; a strict quality gate excluded ontologies whose
classes lack definitions) and asked the same 10 questions three ways:
v0.2 skill on the complete v0.2 LOAN slice, v0.3 skill on the gated
v0.3 bundle, and plain tools with access to the FIBO source.

| Arm | Correct / partial / wrong | Tool calls |
|---|---|---|
| v0.2 skill (complete slice, no trust metadata) | 9 / 1 / 0 | 18 |
| v0.3 skill (gated bundle, trust metadata) | 7 / 3 / 0 | 11 |
| Plain tools (FIBO source) | 10 / 0 / 0 | 13 |

The v0.3 arm's partials were **coverage, not tool misuse**: the gated
bundle simply does not contain the Loans ontology, so "direct
subclasses of Loan" (4 of 6 found) and "how many classes in LOAN"
(78, the bundle count, vs 180 in the domain) could not be answered
from it. The v0.3 skill was also the fastest and cheapest arm, and
trust metadata is where v0.3 earned its keep: every concept carried a
machine-confirmed tier with a verifiable verification event, where the
v0.2 slice reported everything unverified.

Two failure modes for the skill text came out of this round: agents
reported bundle counts without their scope, and stopped at bundle
boundaries without a consistent way to declare them. That drove the
coverage-first answering workflow now in `SKILL.md` (scope and
coverage first, counts always reported with their scope, an explicit
bundle-boundary procedure).

## Round 3 — Full FIBO, skill vs no skill (2026-12-06)

Same day, at full scale: the whole of FIBO converted to OKF v0.3 —
1,369 concepts from 238 of 296 ontologies passing the gate (about 45%
of FIBO's 3,038 classes; the rest sat in gate-excluded ontologies).
Fifteen questions, two arms.

| Arm | Correct / partial / wrong | Tool calls |
|---|---|---|
| Runtime + skill (bundle only) | 11 / 4 / 0 | 43 |
| Plain tools (bundle + FIBO RDF where needed) | 15 / 0 / 0 | 25 |
| Plain tools, bundle-only subscore | 12 / 3 / 0 | — |

Read the headline with its asterisk: the plain-tools arm was allowed
to consult the pinned FIBO RDF where the bundle alone could not
answer, and its three discriminating correct answers came from there.
On bundle-only facts it was 12/3/0 — one question ahead of the skill
arm, on an explanation gap (why an orphan concept is genuinely
isolated), not a wrong fact. The skill arm **never hallucinated** a
missing ancestor, subclass, or total: all four partials were
precisely located "cannot determine from the bundle" answers. It was
faster in wall time (185 s vs ~240 s) but used more tool calls —
batch scripting amortizes work in a way one-CLI-call-per-lookup does
not.

## Round 4 — Re-test after skill fixes, then the full test (2026-12-07 and 2026-12-12)

The skill guidance from rounds 2–3 (coverage-first answers,
bundle-boundary workflow, lint triage, query recipes) was written into
`SKILL.md` and re-tested on the LOAN questions: **8 correct / 2
partial / 0 wrong in 14 calls**, with both partials attributable to
bundle coverage rather than guidance.

Then, on 2026-12-12, a deliberately harder test on the 1,369-concept
full bundle: 29 grounded questions — 12 inside one FIBO area, 12
multi-hop / cross-domain, 4 boundary questions on the 78-concept LOAN
bundle, and 1 probe — fresh agent per question, CLI only.

| Category | Questions | Correct | Avg calls |
|---|---|---|---|
| Within one area | 12 | 12 | 5.5 |
| Multi-hop / cross-domain | 12 | 12 | 10.8 |
| LOAN boundary slice | 4 | 4 | 7.0 |
| Probe (honest not-found) | 1 | 1 | 10.0 |
| **Total** | **29** | **29** | **8.0** |

Zero partial, zero wrong, zero hallucinations. Every boundary question
— an excluded ontology, a property whose domain/range the bundle
doesn't carry, transitive imports — was answered with an explicit
boundary declaration instead of invented content. The December 6
failure mode (boundary handling) was uniformly correct.

The test also produced a defect list, mostly in the converter and
bundle coverage rather than the runtime:

- **Blank-node restriction fillers** rendered as opaque IDs (298
  occurrences in 138 files); nested restrictions lost their content.
- **Gate coverage**: core classes (Loan, Borrower, Lender, Party,
  RealProperty, …) were absent, breaking most superclass chains early.
- **Properties were not concepts**, so domain/range questions were
  unanswerable from the bundle.
- **Lookup friction**: agents repeatedly guessed `title=<CamelCase>`,
  missed (titles are lowercase labels), then dumped the catalog.
  Correct answers, wasted calls.

## Round 5 — Fix the converter, re-test (2026-12-13)

Those defects became three converter changes, implemented and tested
in sequence: **structural restriction rendering** (no blank-node IDs),
**per-class tiered emission** (well-annotated classes machine-confirmed;
the problematic residue emitted as `unverified` with its gate reason,
instead of excluding whole ontologies), and **property concepts**
(domain/range/subproperty/inverse as typed fields). The skill gained
the matching rule: cite the trust tier whenever an answer rests on an
unverified concept.

Two bundle variants were built and questioned with fresh agents:

| Variant | Concepts | Result |
|---|---|---|
| Tiered classes | 3,037 (2,711 machine-confirmed / 326 unverified / 40 deprecated) | **19/19 correct** |
| + property concepts | 4,245 | **10/10 correct** |

On the tiered bundle, all 7 questions that had previously stopped at
the coverage boundary converted to full correct answers (acceptance
bar was 6 of 7), regression questions stayed 6/6, and in 4 trust
probes agents **cited the unverified tier unprompted** — never quoting
a synthesized description as source text, flagging chains that pass
through unverified concepts, and scoping counts by tier. Zero
hallucinations. With property concepts added, domain/range and
subproperty questions that were previously unanswerable answered
exactly; the cost bar was missed on two of them, again from lookup
friction (undocumented field names), which the lookup-conventions
guidance in `SKILL.md` now addresses.

One honest cost outlier: a transitive-imports question took 80 calls
walking 71 ontologies hop by hop — the runtime has no closure command.
That is a known gap, recorded rather than hidden.

## What this does and does not show

- It shows the runtime + skill answering grounded questions over a
  large, real, imperfect knowledge base without inventing content —
  including when the honest answer is "the bundle doesn't contain
  that."
- It shows the test → fix → re-test loop working: coverage and
  boundary failures became skill guidance; converter defects became
  structural restrictions, tiered emission, and property concepts;
  each fix was re-tested against pre-recorded gold.
- It does **not** show the skill beating plain tools on accuracy at
  small scale (round 1: everything was correct everywhere), nor
  cheaper answers in call count at full scale (round 3). The value
  claim is narrower and, we think, defensible: deterministic
  navigation, trust/freshness/lifecycle signals, and honest boundary
  behavior at scales where reading files stops working.
- FIBO is one use case — a large one, with real annotation gaps. The
  runtime itself has no FIBO-specific code or guidance; the same
  commands and workflows apply to any OKF bundle.

## Where to look

- Runtime and skill: this repository (`SKILL.md`, `references/USAGE.md`)
- Converter: <https://github.com/spomytkin/fibo-okf-converter>
- Converted bundles: <https://github.com/spomytkin/fibo-okf-bundle>
- FIBO itself: <https://spec.edmcouncil.org/fibo/>
