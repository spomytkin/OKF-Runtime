# LOAN 0.2-vs-0.3 skill comparison — 2026-12-06

Runtime-skill evaluation evidence: the same 10 LOAN questions (gold answers
built from FIBO RDF) answered in three arms.

- **0.3 LOAN bundle**: built from FIBO master `33a92cd34285` (2026-10-27)
  with fibo-okf-compiler 0.2.0 — 78 concepts, validation PASS. Gate: 9 of
  15 LOAN ontologies passed; 6 failed (30 classes, upstream gaps — classes
  without definitions); Loans (19 classes) blocked by a compiler
  `owl:unionOf` limitation.
- **Arm A, v0.2 skill**: 9 correct / 1 partial, 18 calls, 66 s
- **Arm B, v0.3 skill**: 7 correct / 3 partial, 11 calls, 22 s
- **Arm C, plain tools**: 10 correct, 13 calls, ~82 s

Both skill arms stop at the bundle boundary on the full superclass chain
(Q4 — the 7 ancestors live in FBC/FND/OMG Commons); only the source-clone
walk got all 7. The 0.3 bundle covers 78 classes vs gold 180 for the whole
domain — the coverage gap is the story.

Files: `LOAN-0.2-vs-0.3-comparison-2026-12-06.md` (full report),
`LOAN-0.2-vs-0.3-comparison-2026-12-06.json` (machine-readable results).
The generated 0.3 LOAN bundle itself lives in the fibo-okf-bundle repo
(`bundles/fibo-loan/`, branch `test/LOANeval`).
