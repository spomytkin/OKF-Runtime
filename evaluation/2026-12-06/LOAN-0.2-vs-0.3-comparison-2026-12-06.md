# LOAN 0.2 vs 0.3 comparison — 2026-12-06

FIBO source: `edmcouncil/fibo` master, commit `33a92cd34285d532c158da97bb42add089f135d3`
(2026-10-27; latest at clone time). 0.2 reference: `spomytkin/fibo-okf`
okf-converter branch, commit `633fdb1a2ed75ff23f38a60f69907f5a7270ae9d`
(full FIBO as OKF 0.2, 2026-07-01 build, 16,467 typed concepts).
Converter: fibo-okf-compiler 0.2.0, unmodified. Runtimes: v0.2 main `3ab082c`,
v0.3 codex/okf-v0.3-consumer `3988729` (local musework tree-identical).

## 1. The new 0.3 LOAN bundle

Location (local only, not pushed): `hidden_files/loans-0.3/fibo-loan/`

- **78 concepts** from 9 of 15 LOAN ontologies.
- Validation: **PASS** — upstream validate.py 0 errors / 0 warnings / 0 info;
  runtime conformance true; trust 78 machine-confirmed / 0 stale;
  lint-links 0 issues; okf-schema exit 0. provenance.json + validation.json
  in the bundle.
- The evaluation's self-import flaw did **not** reproduce here: 0 of 78
  concepts list their own ontology IRI in `x-fibo-imports`. It looks
  module-specific to Organizations, not a systematic compiler behavior.

### Gate results (per ontology, fresh FIBO)

| Ontology | Result | Concepts |
|---|---|---|
| CardAccounts | PASS | 30 |
| GreenLoans | PASS | 21 |
| Mortgages | PASS | 7 |
| HomeMortgageDisclosureActCoveredMortgages | PASS | 9 |
| ConsumerLoans | PASS | 5 |
| StudentLoans | PASS | 3 |
| CommercialLoans | PASS | 1 |
| ConstructionLoans | PASS | 1 |
| MarineFinance | PASS | 1 |
| LoanApplications | FAIL — 5 classes without definition | 0 |
| LoanEvents | FAIL — 4 classes without definition | 0 |
| LoanProducts | FAIL — 12 classes without definition | 0 |
| LoansRegulatory | FAIL — 7 classes without definition | 0 |
| MortgageOrigination | FAIL — 1 class (GovernmentSponsoredLoan) without definition | 0 |
| Loans | FAIL — 1 problem | 0 |

30 classes blocked in total. The missing definitions are genuine upstream
annotation gaps (spot-verified: MortgageProduct appears nowhere in the FIBO
tree with a definition; GovernmentSponsoredLoan has a label but no
definition). One exception:

- **Loans (19 classes) is blocked by a compiler limitation, not bad
  annotations.** SecuredLoan has a label and a definition; its subclass is
  an anonymous `owl:Class` with `owl:unionOf` of two well-formed
  restrictions. The compiler treats any non-URIRef `subClassOf` as a
  restriction and fails when it has no `owl:onProperty`. Teaching the
  compiler to handle `unionOf` (or to skip non-restriction blank nodes)
  would unblock the whole Loans ontology.

### The one-ontology-per-invocation finding

The 0.2.0 compiler takes the **first** `owl:Ontology` subject in the module
directory as the module namespace and emits only classes under it. A LOAN
module directory holds several ontologies, so a plain per-module build emits
a fraction of each module (LoansSpecific: 30 of 79 classes; RealEstateLoans:
1 of 31; LoansGeneral: gate-fails on LoanApplications). The producer worked
around this without modifying the compiler: one `.rdf` file staged per
directory, compiler run once per ontology (15 runs), passing outputs merged
flat into one bundle. The merged bundle records this in its index.md and
provenance.json. A real fix belongs in the converter (multi-namespace
support or a per-ontology driver); until then, per-ontology staging is the
documented producer procedure.

## 2. What differs between the 0.2 and 0.3 LOAN content

| | 0.2 LOAN slice | 0.3 LOAN bundle |
|---|---|---|
| Concepts | 352 records | 78 |
| Classes | 180 | 78 |
| Individuals / properties / definitions | 91 / 61 / 20 | none emitted (compiler emits classes only) |
| Missing classes vs the other | — | 102 (exactly the 6 gated ontologies) |
| Frontmatter | OWL annotation dump (`owl:`), no trust fields | type/title/description/resource/tags/sources/generated/verified/status/stale_after/`x-fibo-*` |
| Trust | all `unverified` / stable (v0.2 runtime default) | all `machine-confirmed` / stable, `verified: process:owl-consistency-check` |
| Links | bundle-root-absolute (`/concepts/fibo/...`) | flat relative filenames |
| Broken relative links | 0 (gold check) | 0 |
| `x-fibo-imports` | 23 for CardAccounts (matches gold) | 23 for CardAccounts, no self-import |

The 0.3 bundle is a stricter, cleaner subset: fewer records, but every
record carries a label, a definition, provenance, and a trust verdict. The
0.2 bundle is complete for LOAN (180 classes) but carries no trust
metadata and mixes classes, individuals, properties, and definitions.

## 3. Comparison — same 10 questions, three arms

Gold answers built independently from the pinned FIBO RDF (rdflib/SPARQL);
gold was kept out of the arm agents' contexts. Scoring: correct / partial /
wrong, against gold (Q4 chain = 7 ancestors; Q5 = 6 subclasses; Q6 = 30;
Q7 = 180; Q8 = 0 broken; Q10 = 23 imports).

| Q | Arm A: v0.2 skill | Arm B: v0.3 skill | Arm C: plain tools |
|---|---|---|---|
| Q1 card-account definition | ✓ | ✓ | ✓ |
| Q2 CardAccount superclass | ✓ | ✓ | ✓ |
| Q3 GreenLoan by IRI | ✓ | ✓ | ✓ |
| Q4 full chain of CreditCardAccount | partial (stops at bundle boundary) | partial (stops at bundle boundary) | ✓ (all 7) |
| Q5 direct subclasses of Loan | ✓ (6) | partial (4 of 6) | ✓ (6) |
| Q6 CardAccounts class count | ✓ (30) | ✓ (30) | ✓ (30) |
| Q7 LOAN domain class count | ✓ (180) | partial (78 = bundle only) | ✓ (180) |
| Q8 broken links | ✓ (0, after diagnosing 1,066 false positives) | ✓ (0) | ✓ (0) |
| Q9 trust tier / status | ✓ (unverified/stable) | ✓ (machine-confirmed/stable) | ✓ (machine-confirmed/stable) |
| Q10 CardAccounts imports | ✓ (23) | ✓ (23) | ✓ (23) |
| **Correct / partial / wrong** | **9 / 1 / 0** | **7 / 3 / 0** | **10 / 0 / 0** |
| Tool calls | 18 | 11 | 13 |
| Elapsed | 66 s | 22 s | ~82 s |

### What the arms actually found

- **Q4 (chain): neither skill arm can answer it fully.** Both correctly
  found CreditCardAccount's two direct parents (CardAccount,
  LoanOrCreditAccount) and the chain inside LOAN, then stopped at the bundle
  boundary: CustomerAccount, Account, FinancialRecord, Collection, Record
  all live outside LOAN (FBC / FND / OMG Commons). Only arm C, walking the
  raw FIBO source with rdflib, got all 7 ancestors. The chain itself:
  CreditCardAccount → {CardAccount → CustomerAccount, LoanOrCreditAccount}
  → Account → FinancialRecord → {Collection, Record}. A bundle that only
  contains one domain cannot answer cross-domain chains — that is a coverage
  fact, not a runtime bug. The 0.2 slice has the same boundary (its
  ancestors exist in the full 0.2 bundle, but not in the LOAN slice as
  given).
- **Q5/Q7: the 0.3 bundle's coverage gap is the whole story.** Arm B found
  4 of Loan's 6 subclasses and counted 78 classes for the "whole domain"
  because the Loans ontology (SecuredLoan, UnsecuredLoan) is gate-excluded.
  Arm A, on the complete 0.2 slice, got 6 and 180. Arm C got both from the
  source — but only by leaving the bundle.
- **Q8: the v0.2 linter misleads on a slice.** Run with the LOAN slice as
  root, v0.2 `lint-links` reports 1,066 "broken" warnings. Arm A checked
  and none is a genuinely dangling link: 362 point at
  `/concepts/fibo/LOAN/...` targets that exist in the slice but fail because
  the links are absolute from the full-bundle root; the rest point at
  FBC/FND concepts outside the slice or external OMG/W3C URLs. True
  in-domain dangling count is 0 (gold agrees). The v0.3 linter on the 0.3
  bundle returned an empty list. Lesson: run v0.2 lint-links against the
  full bundle root, not a slice.
- **Q9: trust is where 0.3 earns its keep.** The 0.2 concepts carry no trust
  metadata at all (runtime reports all `unverified`); the 0.3 concepts all
  carry `machine-confirmed` / stable with a verifiable
  `process:owl-consistency-check` event.
- **Cost: the 0.3 skill was fastest and cheapest** (11 calls, 22 s), the
  0.2 skill slowest by calls (18, 66 s — mostly the Q8 diagnosis), and the
  ad-hoc arm slowest by time (~82 s, 13 calls — the Q4 chain walk needed an
  iterative rdflib script after a first grep attempt failed on RDF/XML
  entity references). On this scale the skill's edge is navigation speed,
  not accuracy: arm C got everything right, just slower and with more
  hand-rolled code.
- **Arm C nuance on Q7:** per-file declarations total 184, but 4 classes
  are re-declared in a second file (Loan and LoanProductRepresentations
  also in LoanProducts.rdf; MortgageLoanPurpose also in
  MortgageOrigination.rdf; LoanSecuredByRealEstate also in Mortgages.rdf),
  so 180 unique classes is the right count.

## 4. Verdicts

- The 0.3 LOAN bundle is valid, substantial (78 concepts), and honest about
  what it excludes — but it is **not** a full LOAN domain bundle. A user
  asking domain-wide questions (Q5, Q7) gets partial answers from it.
- Unblocking full LOAN needs two changes: (a) upstream FIBO annotations —
  29 classes across 5 ontologies genuinely lack definitions; (b) the
  converter — `unionOf` handling would unblock Loans (19 classes), and
  multi-namespace support (or a per-ontology driver) would remove the
  staging workaround.
- The 0.2 bundle remains the complete LOAN reference (180 classes +
  individuals/properties), but with no trust metadata and no gate — it
  includes classes the 0.3 gate rejects.
- For cross-domain questions (chains, imports, subclasses spanning
  domains), a single-domain bundle of either version is insufficient; the
  full-FIBO bundle (0.2, 16,467 concepts) or a multi-domain 0.3 build is
  the right scope.

## 5. Deliverables and evidence

- 0.3 LOAN bundle: `hidden_files/loans-0.3/fibo-loan/` (78 concepts,
  provenance.json, validation.json — verdict pass)
- This report: `files/LOAN-0.2-vs-0.3-comparison-2026-12-06.md`
- Machine-readable results: `files/LOAN-0.2-vs-0.3-comparison-2026-12-06.json`
- Work dir: `hidden_files/loan-0.3-comparison/` — clones (`fibo-latest`
  33a92cd34; `fibo-okf-converter-branch` 633fdb1a), gate logs, per-ontology
  outputs, merge script, gold answers (`gold/`), arm results (`arms/`),
  usage log (`usage-log-2026-12-06.md`)
- Nothing pushed to any public repo; frozen evaluation checkouts untouched.
