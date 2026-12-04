# OdinLink Brain V2, Phase 1: diagnostic precision and unified grounded intelligence (design)

**Status:** Work Package A has been implemented offline and is not deployed. Everything else in this document is design only and
requires separate approval. The baseline is `b6698fe` (live).

**Evidence base:**
- Render logs of the six genuine Telegram turns on 2026-12-03;
- Render CPU and memory metrics for 22:42–23:05 UTC;
- code at `b6698fe`.

Statements marked **(measured)** come from those logs. Statements marked **(hypothesis)** are not established.

---

## 0. Problem statement

OdinLink has one routing brain but two knowledge engines.

| Engine | Used when | Can apply a business rule to the customer's situation? |
|---|---|---|
| Evidence-first v2 (`business-information-answer-plan.ts`) | The Reference Engine is vetoed with `CONFIGURED_POLICY_AUTHORITY`, i.e. any configured service or policy is named | **No.** Extraction is told not to present case-specific calculations ([answer-plan:454](../../src/ai/business-information-answer-plan.ts)). Coverage then requires the question to be answered ([source-exhaustive-coverage:24,74](../../src/ai/source-exhaustive-coverage.ts)). |
| Reference Engine (`src/experimental/knowledge-reference`) | Everything else | Partly. The answer model may write an applied reply. The verifier checks it fact by fact, so a combined applicability conclusion can go missing silently (German). |

That is why Persian (configured duration compared with the customer's free time) failed while Arabic (documentary threshold compared with the
customer's delay) passed **(measured routing; hypothesis for the exact Persian omission)**. The defect is architectural and shared. No
language-specific patch would fix it.

Additional finding: [source-exhaustive-coverage.ts:138-143](../../src/ai/source-exhaustive-coverage.ts) gates compound omissions with a
hard-coded multilingual interrogative word list. This contradicts the "no phrase lists" principle. It is recorded here, not changed.

## 1. Shared grounded reasoning contract (`grounded-reasoning-v1`)

One typed representation is produced and consumed by both engines through thin adapters. It never authorizes an operation.

```ts
type ReasoningFrame = {
  facts:        AuthoritativeFact[];        // A
  premises:     CustomerPremise[];          // B
  conclusions:  DerivedConclusion[];        // C
  recommendations: ConditionalRecommendation[]; // D
  unknowns:     Unknown[];                  // E
  // F: there is deliberately no action field. Operational intent routes to the Booking Engine before Knowledge.
};

type AuthoritativeFact = {
  id: string; origin: 'configured' | 'documentary';
  subject: { serviceId?: string; sourceId?: string };
  attribute: 'price' | 'duration' | 'threshold' | 'permission' | 'requirement' | 'description';
  value: Money | Duration | Threshold | Text;          // typed, unit-normalised
  provenance: { evidenceId: string; span?: [number, number]; catalogRevision?: string };
  verification: 'deterministic' | 'entailed';         // configured = deterministic; documentary = independent entailment
};

type CustomerPremise = {
  id: string; kind: 'available_time' | 'budget' | 'age' | 'arrival_delay' | 'accessibility' | 'party' | 'preference' | 'other';
  value?: Quantity;                                   // e.g. {amount: 30, unit: 'minute'}
  anchor: { span: [number, number] };                 // exact span of the customer's OWN message (validated, as the service anchor is today)
  certainty: 'stated' | 'hedged';                     // "maybe 20 minutes late" is hedged
  authority: 'customer';                              // never promoted to a business fact
};

type DerivedConclusion = {
  id: string; operator: 'fits_within' | 'exceeds' | 'within' | 'meets_minimum' | 'below_maximum' | 'all_of' | 'any_of';
  inputs: { facts: string[]; premises: string[] };
  result: 'yes' | 'no' | 'indeterminate';
  computedBy: 'deterministic' | 'entailed_multi_premise';
  scope: 'theoretical';                               // suitability only: never availability, never a guarantee
};
type ConditionalRecommendation = { id: string; basis: string[]; sourceModality: 'recommended' | 'required'; condition?: string };
type Unknown = { obligationId: string; reason: 'not_in_sources' | 'unverified' | 'premise_missing' | 'combination_undocumented';
                 nextStep: 'contact_business' | 'check_availability' | 'ask_clarification' };
```

**Rules:**
1. **Premises come from the existing Sol calls.** No new paid stage.
   - Routing-v3 (configured path) would propose `premises[]` beside `informationRequest`: `{kind, mention, amount?, unit?}`.
   - The Reference answer stage would return the same structure in its existing JSON output.
   - Deterministic code accepts a premise only when `mention` is a normalised substring of the customer's own words and `amount`
     parses from that mention. The parse uses the existing script-neutral number readers (`numbersIn`, `numerical-constraints.ts`).
   - Validated premises are sealed with the semantic contract.
2. **Comparisons are deterministic** whenever both operands are typed:
   - durations are normalised to minutes;
   - currencies must match exactly, otherwise the result is `indeterminate`;
   - thresholds use the existing `numerical-constraints` comparison parser.

   A model is only consulted for multi-premise *entailment*, i.e. whether rules A and B together permit X. That consultation happens inside
   the existing verifier call.
3. **Conclusions are theoretical.** "A 15-minute service fits into 30 free minutes" never implies an available slot. Availability
   remains the Booking Engine's exclusive authority, and the frame carries no availability claim.
4. **Hedged premises** produce conditional phrasing ("if you arrive 20 minutes late…"), never assertions about the customer.
5. **No action authority.** The frame type has no mutation field. The shared answer path cannot reach booking tools, and that is tested.

### 1.1 Options compared

| Option | Correctness | Migration risk | Duplication | Verdict |
|---|---|---|---|---|
| Shared typed contract only | Shared semantics, but each engine computes conclusions itself | Low | Medium | Necessary, not sufficient |
| Shared deterministic primitives only | Correct arithmetic, but no shared obligation semantics | Low | High (two meanings of "resolved") | Insufficient |
| **Contract + primitives + thin engine adapters** | One meaning of fact, premise and conclusion; one implementation of comparison | **Low–medium, incremental** | **None** | **Recommended** |
| Unified pipeline (full convergence) | Ideal end state | High (rewrite) | None | Later goal, reached by migrating adapters |

**Smallest safe migration:**
1. ship `grounded-reasoning-v1` types and the pure primitives (comparison, unit normalisation, premise anchoring) with tests and no callers;
2. add a v2 adapter for configured attributes (the Persian class), behind a flag, in shadow mode first;
3. add a Reference adapter (applicability segments);
4. converge presentation (section 3).

## 2. Atomic fact and obligation model

- **Facts stay atomic.** Each unit keeps its own ID, provenance, entailment verdict, numerical validation and freshness pin. Price and
  duration are two units even when one sentence expresses both.
- **Conclusions are separate objects** that reference their input fact and premise IDs. A conclusion is never merged into a fact, and
  it is invalid whenever any input is invalid, stale or contradicted.
- **Obligations are typed:**
  - `factual`, which is today's behaviour;
  - `applicability`, which asks whether a premise satisfies a rule;
  - `combined_applicability`, which needs several rules together;
  - `next_step`.

  Coverage lists, per obligation, the supporting facts, the supporting conclusions, or the `Unknown` that closes it.
- **Traceability invariant:** every material claim in a customer reply maps to at least one fact or conclusion ID. Every fact ID maps to
  an evidence span or a configured catalog revision. Every conclusion maps to its inputs and operator.

## 3. Natural composition (no new paid stage, no post-verification rewrite)

**Measured cause of the Swedish repetition:**
- `naturalRequested = !budget.publicationV2 && …` ([server.ts:6617](../../server.ts)) disables natural composition for every durable
  publication-v2 task.
- The `DIRECT_VERIFIED_UNITS` shortcut ([answer-plan:1479-1488](../../src/ai/business-information-answer-plan.ts)) joins standalone units
  verbatim.

**Design: compose before verification, verify the composition within the existing verifier call.**
1. The existing extraction or answer call already returns atomic units. It additionally returns a *composition proposal*:
   - sentences, each an ordered list of spans;
   - each span is either `ref(unitId | conclusionId)`, a realisation of that unit's proposition in the customer's language, or a
     connective drawn from a bounded connective role (`and`, `but`, `so`, `if`).
2. **Deterministic checks** run before the verifier, reusing existing primitives:
   - every unit and conclusion is realised exactly once;
   - the numerals, currencies and durations in each span equal those of the referenced unit (`grounded-knowledge-composition.ts`
     `NUMERICAL_CONSTRAINT` checks);
   - no numeral or entity is left unreferenced;
   - the language matches;
   - the length is bounded.
3. **The existing verifier call** receives the composition next to the atomic units. For each span it returns:
   - `ENTAILED_BY(refs)`;
   - `qualifiersPreserved`;
   - `addsNothing`, meaning the span asserts no proposition beyond its references.

   This adds input bytes (≈ +1–2 KB), not a stage.
4. **Publish the composition only if every span passes.** Otherwise publish today's canonical atomic rendering. The rendered text is
   the verified text, so nothing is rewritten after verification.
5. **Simple questions stay short:** a single unit with no conclusion keeps `direct_single_unit`.

The existing `validated_natural` path is *not* enabled as-is. It adds a separate paid `presentation_verification` call and is excluded
from publication-v2 for budget reasons. The design above reaches the same guarantee inside the existing verifier.

The Reference Engine already authors a reply and verifies its segments, which is structurally the same model. The convergence target is
therefore "authored, span-referenced reply, verified once" for both engines.

## 4. Pragmatic completeness

Six separate states are tracked per obligation:

| State | Meaning |
|---|---|
| `facts_correct` | Every published unit is entailed. |
| `facts_covered` | Every available material fact is present (today's coverage). |
| `question_resolved` | The obligation as asked has a supported answer: `yes`, `no`, or `conditional`. |
| `conclusion_supported` | Deterministic, or entailed from multiple premises with every input cited. |
| `conclusion_uncertain` | The inputs exist, but their combination is not documented. |
| `next_step_offered` | A closed-set next step is attached to every uncertain or unknown obligation. |

**Publication rule:** `complete_*` requires `question_resolved` for every obligation. An obligation that is `facts_covered` but
`conclusion_uncertain` publishes the verified facts plus an explicit "the combination isn't documented" statement and a next step.
It is labelled partial and never `complete`.

**German, measured:** the answer authored a limitation for the combined companion-and-child question. The verifier found the information
available, so the limitation was dropped (`LIMITATION_NOT_VERIFIED_ABSENT`, [pipeline.ts:411-415](../../src/experimental/knowledge-reference/pipeline.ts)).
The individual rules were then published as `complete_units`. Under this design:
- the obligation is `combined_applicability`;
- if the verifier entails the conjunction from both cited rules, the answer states it;
- otherwise it is `conclusion_uncertain` and the reply says the combination isn't documented, with `contact_business`;
- permission is never invented.

## 5. Extraction and answer reliability (Spanish)

**Measured:**
- Answer allowance computed at turn age ≈11.2 s with 48.8 s of compute remaining; provider dispatched at ≈13.1 s.
- Adaptive allowance 25,000 ms (`stage_ceiling`); request 12,325 bytes.
- Provider aborted after 23,033 ms; stage stopped at 25,003 ms.
- `unknown_retained`, maximum $0.1178525. The verifier never ran.
- Successful Reference answers measured 5.1 s (Arabic) and 8.05 s (German).

| Option | Benefit | Risk | Recommendation |
|---|---|---|---|
| Raise the adaptive ceiling toward `remaining − verifierCap − 2·margin` | +3–8 s headroom | A tail can still exceed it; less slack for verification | Only after the latency work frees budget |
| Start the answer stage earlier (cut ≈11–13 s of pre-dispatch overhead, §6) | +6–10 s without touching ceilings | None to authority | **First** |
| Bound authored output for compound questions (output schema limits; reasoning effort) | Shorter tail | May truncate necessary qualifications; needs evidence | Measure first (needs provider-side timing) |
| Per-obligation parallel answer calls | Bounded latency per call | More paid calls; harder reservations; cross-obligation conditions split | Not now |
| Retry after abort | — | Duplicate spend; uncertain financial outcome | **Never** (unchanged) |

The first step is evidence. Record whether aborted calls completed provider-side, plus their output size. Work Package A already logs
the timed-out stage, its request bytes and its latency. Provider-side completion needs a request identifier sent at dispatch (for
example request metadata), which is a separately approved transport change. Evidence coverage is never reduced to gain speed.

## 6. Latency

### 6.1 Measured baseline (Persian turn, 55.8 s from acceptance to Telegram send)

| Segment | ms | Notes |
|---|---|---|
| Acceptance → attachment | ≈9,300 | Routing (Sol) ≈4,300; language resolution (separate Sol call) ≈1,260; ≈1,200 more before language detect; database |
| Claim → planning | ≈2,500 | |
| Freshness checks | 3,171 | 4 checks × ≈790 ms, **each with `sources: []`** |
| Extraction stage | 6,053 | Provider 2,888; pre-dispatch authority 2,305 |
| Verification stage | 13,745 | Provider 10,652; pre-dispatch authority 2,274 |
| Coverage → persist → finalize | ≈7,500 | |
| **Finalize → Telegram API** | **≈11,200** | `delivery_claimed` 5,863 |
| Database operations (worker) | 15,428 | 102 sequential operations, ≈151 ms average |
| Lease renewals | 2,716 | 6 renewals, in the background |

Render CPU peaked at 0.08 of 0.5 and memory at ≈210 of 512 MB. There is no resource saturation: the latency is round-trips.

### 6.2 Sequential dependencies, and what is safe

| Dependency | Observation | Safe change | Estimate |
|---|---|---|---|
| **Delivery authority** | `authorize('send')` runs **three times**: before the claim ([knowledge-runner.ts](../../src/p2/knowledge-runner.ts) `deliverKnowledge`), before the send, and inside the native transport ([native-knowledge-runtime.ts:110-130](../../src/p2/native-knowledge-runtime.ts)). The transport also does two binding resolutions, a task re-read and a turn-currency check. | Authorize once under the delivery lease. Keep the final in-transport check, which is the authority that actually gates the send, and drop the duplicate pre-send check. Fold eligibility and binding into one read. | −4 to −6 s |
| Delivery scheduling | `finalize` → `delivery_started` ≈0.5–0.7 s; claim RPC | Claim inside the finalize transaction (one RPC) | −0.5 to −1 s |
| Freshness checks | 4–5 per turn, ≈0.8 s each even with zero document sources | One batched revalidation before extraction and one immediately before publication (the second is the invariant that matters) | −1.5 to −2.5 s |
| Pre-dispatch authority | ≈2.3 s per paid stage (ownership, reservation, attempt) | One composite RPC per stage. The same checks run atomically. | −2 to −3 s (v2); −3 to −4 s (Reference, 6 ownership checks of 0.6–1.5 s) |
| Checkpoint persistence | One RPC per stage | Piggyback on the next reservation RPC | −0.3 to −0.6 s |
| Lease renewals | Background, every lease/3 | Unchanged (not on the critical path) | 0 |
| Routing and language | Two Sol calls in sequence, plus ≈1.2 s gap | Carry `language` in routing-v3 output, validated against the existing language brain | −1.3 to −2.5 s and one paid call |

**Expected result:** about 12–20 s less, i.e. ≈30–40 s from acceptance to send. The floor is routing plus provider stages (≈18–22 s).
Every authority, freshness, fence and financial check is preserved: checks are combined, never removed, and the last
revalidation before publication and before send stays in place.

## 7. Incremental implementation sequence (each step separately approved)

1. **Deploy Work Package A diagnostics.** Collect the omission positions for the Persian class and the Reference summaries.
2. **Latency step 1:** delivery authority consolidation, with a delivery-path parity test on every real adapter.
3. **Latency step 2:** composite pre-dispatch RPC, plus batched freshness checks.
4. **`grounded-reasoning-v1` types and pure primitives,** with no callers.
5. **Premise proposals in routing-v3.** This is a semantic contract version bump, with genuine Sol validation and shadow mode.
6. **v2 adapter for configured applicability** (Persian class). Coverage receives deterministic conclusions.
7. **Reference adapter:** applicability and combined-applicability obligations, and pragmatic-completeness publication.
8. **Composition proposal plus in-verifier composition verification,** both engines.
9. **Revisit the answer-stage ceiling** with the measured tails.

## 8. Genuine multilingual acceptance criteria

Every language in `{en, sv, de, es, ar, fa}`, on Telegram and on every other real adapter, must meet all of the following:

1. **Applicability, both outcomes.** Every case is *fits/allowed* and also *does not fit/not allowed*, with the same structure:
   - a configured duration against stated free time (e.g. 15 ≤ 30 and 60 > 30);
   - a documentary threshold against a stated delay;
   - a configured price against a stated budget.

   Each case states the conclusion, its inputs, and that it does not confirm availability.
2. **Hedged premises** ("maybe 20 minutes late") produce conditional phrasing.
3. **Combined applicability** (companion and child) states the entailed conclusion with both rules cited, or "not documented" with a
   next step. Never invented permission.
4. **Composition:** multi-fact answers have no repeated subject; every material claim traces to a unit or conclusion ID; a single fact
   stays one sentence.
5. **Negative controls:**
   - contradicted premises;
   - currency mismatch, which must give `indeterminate`;
   - unknown facts, which must not be invented;
   - a booking request inside a knowledge question, which must route to the Booking Engine.
6. **Unchanged invariants:** tenant isolation, freshness at publication and send, entailment, the reservation and unknown-retention
   behaviour, no retry after an uncertain dispatch.
7. **Latency:** median acceptance → send ≤ 35 s; finalize → send ≤ 2 s (from `sinceFinalizeMs`).
8. **Diagnostics:** each turn shows `engine_selected`, `execution_summary`, the Reference `summary` or the v2 coverage record with
   `omissions`, and `sinceFinalizeMs` on its delivery events.
9. **Validation:** paraphrase, indirect and contextual-reference variants of every case, generated by evaluators and not by the
   implementers.
