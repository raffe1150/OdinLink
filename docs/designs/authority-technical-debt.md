# Authority Readers technical debt

This change set is independently reviewable against the original Authority
Readers candidate. It changes no Knowledge prompt, policy, verification gate,
financial ceiling, stage timeout or release migration.

## Original regression failures

| Baseline failure | Root cause, correction and validation |
|---|---|
| Unavailable descriptive policy versus unresolved mandatory notice | The genuine capture supplies four proposed units. Production exact-quote validation removes two and leaves u3 and u4. The test applied a second positional slice to that already-filtered set. The verifier therefore referenced no accepted unit and the positive check hit GUARD_02. The test now filters by its captured independent verdicts and aligns the retained coverage, checks that the two statuses differ, and retains the negative publication cases. The correction affects only the replay, with no change to publication eligibility. |
| V2 obligation mapping and verifier instructions | The test expected the V1 omission enum in both schemas. V2 additionally exposes INDEPENDENT_REQUESTED_FACT_OMITTED and mandatory omission records so independent verification can report an unplanned requested fact. The test now checks the V2 contract and independently pins the original V1 enum. The correction is test-only. |

## Baseline TypeScript findings

Each row identifies a separate baseline diagnostic.

| Location | Runtime or test effect | Correction and validation |
|---|---|---|
| scripts/knowledge-native-diagnostic-guards.test.ts:7, TS2307 | Guard replay cannot import the missing runner. | Restore the reviewed request guard as an offline-only excerpt of the archived runner. Reject execution mode and exercise all guard tests. |
| src/ai/booking-status-admission.integration.test.ts:198, TS2322 | The scripted text provider omitted required functionCalls. It gave tests a shape the provider interface does not allow. | Supply an empty list in the mock and run the booking admission checks. |
| src/ai/final-three-native-reliability.integration.test.ts:7, TS2307 | Native reliability replays lack their archived retrieval harness. | Restore the original captured source and query material with a local-only replay harness. Run all native reliability controls. |
| src/ai/knowledge-v2-producer-native.integration.test.ts:7, TS2307 | The V2 producer replay fails to load the same helper. | Run native producer controls with the restored harness across all four adapters. |
| src/ai/literal-evidence-native.integration.test.ts:5, TS2307 | The literal evidence source and verifier replay cannot load. | Restore the helper and verify rejection and independently supported partial responses on all four adapters. |
| src/ai/mixed-canonical-inventory.integration.test.ts:236, TS2322 | Both text-only response variants omitted functionCalls and weakened the mock contract. | Supply empty lists and rerun authority and financial reservation controls. |
| src/ai/model-routing.test.ts:10, TS2339 | Truthiness did not narrow the boolean-discriminated result in the current TypeScript configuration. | Branch explicitly on the literal discriminator. Model fallback tests still pass. |
| src/ai/model-routing.ts:89, TS2339 | The OpenAI route failed the type check at the error branch. | Use the explicit literal check for the same runtime branch. |
| src/ai/model-routing.ts:123, TS2339 | The Gemini route had the same error branch issue. | Apply the same explicit branch and rerun the model tests. |
| src/ai/model-routing.ts:150, TS2339 | The general route failed narrowing on the success/fallback expression. | Test the literal success value and rerun the fallback and unknown-provider checks. |
| src/knowledge/candidate-retrieval.postgres.test.ts:5, TS2307 | The PostgreSQL retrieval proof lacked the original fixture helper. | Use the restored capture, canonical chunk generations and fixed vectors in disposable PostgreSQL. |
| tests/helpers/controlled-trial-fixture.ts:3, TS2307 | The trial fixture could not provision its local source/index database. | Use restored source and vector records, and run the trial's identity, hold, replay and receipt controls. |

The only application source edit makes the existing model selection branches
explicit to the compiler. No compiler setting, model, provider or dispatch
condition changed. The restored JSON projections and exact archive file hashes
are documented in the offline fixture provenance note.

## Findings exposed by restoring the fixture

The disposable query adapter lacked the PostgREST neq operation and explicit
count option. Those are needed by the canonical retrieval replay and now have
local SQL semantics, including filtering before pagination and a full matching
count. The archived literal-evidence replay independently rejects its first
claim as irrelevant. The legacy qualified-publication gate in
business-information-answer-plan.ts requires every proposed unit to survive
verification. Tests now assert that the original three proposals reach review
and the replay fails closed on every adapter. Separate tests with the original
two supported propositions and an unresolved fee assert that a qualified
partial is still available. No unsupported claim can acquire authority from an
exact source citation. The controlled source-index trial now supplies a scoped
synthetic key for SDK construction after installing its embedding mock. The
request hash, one-use guard and settlement assertions are unchanged.

The optional genuine Pilot 7 replay is a separate artifact-dependent test
with a pre-existing skip. Its specific saved model response was unavailable
locally. The scripted source-scoped partial controls remain in the broad run.
