/** Brain V2 Phase 2, Work Package A: evidence-reference integrity for source-exhaustive omission records.
 * DETERMINISTIC and offline. Every verifier certificate below is SCRIPTED (not a genuine provider judgment). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequestedFacets, type AnswerUnit, type Evidence, type Facet } from './business-information-answer-plan';
import { evidenceIntegrityEnabled, omissionRecordShape, sourceCoverageCompletenessAllowed, sourceExhaustiveSchema, SOURCE_EXHAUSTIVE_V2_PROTOCOL } from './source-exhaustive-coverage';
import { assessSourceCoverageDetailed, boundSourceCoverageRecord, SOURCE_COVERAGE_DECISION_MAX_BYTES } from './source-coverage-decision-record';
import { knowledgeStructuredOutput } from './knowledge-answer-protocol';

const question = 'What does the massage include and how long does it take?';
const evidence: Evidence[] = [
  { id: 'e1', businessId: 3, sourceId: 's1', chunkId: 'c1', version: 'r1', text: 'The massage includes a warm foot bath.' },
  { id: 'e2', businessId: 3, sourceId: 's2', chunkId: 'c2', version: 'r1', text: 'The massage takes 50 minutes.' },
];
const facets: Facet[] = parseRequestedFacets([{ subject: 'massage', attribute: 'contents and duration', questionType: 'description',
  obligations: [{ description: question, questionType: 'description' }] }]).facets;
const obligationId = facets[0].obligations[0].id;
const units: AnswerUnit[] = [{ id: 'u1', facetIds: [facets[0].id], subject: 'massage', predicate: 'includes', value: 'warm foot bath', verification: 'ENTAILED',
  modality: 'descriptive', negation: false, scope: 'massage', qualifiers: [], language: 'en', text: 'The massage includes a warm foot bath.',
  evidenceRefs: [{ evidenceId: 'e1', sourceId: 's1', chunkId: 'c1', version: 'r1', exactQuote: 'The massage includes a warm foot bath.' }] }];
const cited = { obligationId, requestedAspect: 'how long does it take?', evidenceId: 'e2', exactQuote: 'The massage takes 50 minutes.',
  classification: 'INDEPENDENT', affectedUnitIds: [] as string[] };
const assessment = (records: unknown[]) => ({ availableMaterialFactsComplete: false,
  obligations: [{ facetId: facets[0].id, obligationId, state: 'INDEPENDENT_REQUESTED_FACT_OMITTED' }], omissions: { complete: true, records } });
const allowed = (records: unknown[]) => sourceCoverageCompletenessAllowed(assessment(records), facets, units, evidence, SOURCE_EXHAUSTIVE_V2_PROTOCOL, question);

test('baseline: a cited, located, turn-scoped independent omission is accepted in both the legacy and the integrity form', () => {
  assert.equal(allowed([cited]), true);
  assert.equal(allowed([{ ...cited, basis: 'CITED_EVIDENCE' }]), true);
  assert.equal(omissionRecordShape(cited), 'legacy');
  assert.equal(omissionRecordShape({ ...cited, basis: 'CITED_EVIDENCE' }), 'integrity');
});

test('strict references: out-of-inventory IDs, context keys, the typed NONE and unlocated quotes never certify completeness', () => {
  for (const evidenceId of ['e9', 'structured_business_config', 'business_system_prompt', 'NONE', '', 'configured-services'])
    assert.equal(allowed([{ ...cited, evidenceId }]), false, evidenceId);
  assert.equal(allowed([{ ...cited, exactQuote: 'The massage fits into your 50 free minutes.' }]), false, 'a derived sentence is not a source span');
  assert.equal(allowed([{ ...cited, basis: 'CITED_EVIDENCE', evidenceId: 'NONE' }]), false);
});

test('uncitable context and derived conclusions are representable but never certify completeness or become citable', () => {
  for (const basis of ['UNCITABLE_CONTEXT', 'DERIVED_CONCLUSION'])
    for (const evidenceId of ['NONE', 'e2'])
      assert.equal(allowed([{ ...cited, basis, evidenceId }]), false, `${basis}/${evidenceId}`);
});

test('malformed records fail closed: never silently dropped, never repaired', () => {
  for (const bad of [{ ...cited, basis: 'GUESS' }, { ...cited, basis: null }, { ...cited, extra: 1 }, (({ evidenceId, ...r }) => r)(cited), 'junk', null])
    assert.equal(allowed([bad]), false, JSON.stringify(bad));
  // One malformed record beside a valid one denies the whole certificate (no dropping to gain publication).
  assert.equal(allowed([cited, { ...cited, basis: 'GUESS' }]), false);
});

test('schema: the integrity form is opt-in, v2 only, and keeps valid uncertainty expressible', () => {
  const base = knowledgeStructuredOutput('verification', false, undefined, 6, 'v2').schema;
  const legacy = sourceExhaustiveSchema(base, SOURCE_EXHAUSTIVE_V2_PROTOCOL, ['e1', 'e2']) as any;
  const strict = sourceExhaustiveSchema(base, SOURCE_EXHAUSTIVE_V2_PROTOCOL, ['e1', 'e2'], { evidenceIntegrity: true }) as any;
  const item = (s: any) => s.properties.sourceCoverage.properties.omissions.properties.records.items;
  assert.deepEqual(item(legacy).properties.evidenceId, { type: 'string', minLength: 1, maxLength: 32 });
  assert.equal(item(legacy).properties.basis, undefined);
  // A bare enum of evidence IDs would force an uncitable or derived omission to point at the only available ID (mislabel) or be dropped;
  // the typed NONE plus an explicit basis keeps that uncertainty representable while making out-of-inventory references inexpressible.
  assert.deepEqual(item(strict).properties.evidenceId.enum, ['e1', 'e2', 'NONE']);
  assert.deepEqual(item(strict).properties.basis.enum, ['CITED_EVIDENCE', 'UNCITABLE_CONTEXT', 'DERIVED_CONCLUSION']);
  assert.deepEqual(item(strict).required.sort(), [...item(legacy).required, 'basis'].sort());
  // v1 has no omission records and no inventory: the option is inert.
  assert.deepEqual(sourceExhaustiveSchema(base, 'source-exhaustive-v1', undefined, { evidenceIntegrity: true }), sourceExhaustiveSchema(base, 'source-exhaustive-v1'));
  // Without a bound inventory (non-OpenAI path) the option is inert as well; the validator still accepts either record form.
  assert.deepEqual(sourceExhaustiveSchema(base, SOURCE_EXHAUSTIVE_V2_PROTOCOL, undefined, { evidenceIntegrity: true }), sourceExhaustiveSchema(base, SOURCE_EXHAUSTIVE_V2_PROTOCOL));
  assert.equal(evidenceIntegrityEnabled({}), false);
  assert.equal(evidenceIntegrityEnabled({ ODINLINK_KNOWLEDGE_EVIDENCE_INTEGRITY: 'true' }), true);
});

// ---- content-free diagnostics ----
const certificate = (records: unknown[]) => ({ decisions: [{ unitId: 'u1', relation: 'ENTAILED', facetIds: [facets[0].id], meaningPreserved: true,
  modalityPreserved: true, qualifiersPreserved: true, relevant: true, languageCorrect: true, explicitAbsenceEvidence: false, negativeAbsence: false }],
  coverage: [{ facetId: facets[0].id, requestAligned: true, materialFactsComplete: false, incompletenessReason: 'MISSING_RELEVANT_FACT', materialUnitIds: ['u1'],
    obligations: [{ obligationId, status: 'UNRESOLVED', unitIds: ['u1'] }] }],
  sourceCoverage: { protocol: SOURCE_EXHAUSTIVE_V2_PROTOCOL, requestAligned: true, availableMaterialFactsComplete: false, conditionsPreserved: true, conflictsAbsent: true,
    evidenceIdsReviewed: ['e1', 'e2'], acceptedUnitIdsReviewed: ['u1'], obligations: [{ facetId: facets[0].id, obligationId, state: 'AVAILABLE_SOURCE_FACT_OMITTED' }],
    omissions: { complete: true, records } } });
const describe = (records: unknown[]) => assessSourceCoverageDetailed(certificate(records), facets, units, evidence, 3, SOURCE_EXHAUSTIVE_V2_PROTOCOL, question);

test('diagnostics distinguish an omitted source fact, an unlocated quote, uncitable context, a derived conclusion and an invalid reference', () => {
  const linked = { ...cited, classification: 'LINKED', affectedUnitIds: ['u1'] };
  const rows = [
    [linked, 'LEGACY', 'IN_INVENTORY', 'SOURCE_FACT_OMITTED'],
    [{ ...linked, exactQuote: 'The massage fits into your 50 minutes.' }, 'LEGACY', 'IN_INVENTORY', 'QUOTE_NOT_LOCATED'],
    // The confirmed production shape (retest 4fcfe8ac): evidence:null, quoteLocated:null, LINKED. It is an INVALID reference, now named as such.
    [{ ...linked, evidenceId: 'svc-classic-duration' }, 'LEGACY', 'UNRESOLVED', 'INVALID_REFERENCE'],
    [{ ...linked, evidenceId: 'structured_business_config' }, 'LEGACY', 'CONTEXT_KEY', 'UNCITABLE_CONTEXT'],
    [{ ...linked, evidenceId: 'NONE', basis: 'UNCITABLE_CONTEXT' }, 'UNCITABLE_CONTEXT', 'NONE_DECLARED', 'UNCITABLE_CONTEXT'],
    [{ ...linked, evidenceId: 'NONE', basis: 'DERIVED_CONCLUSION' }, 'DERIVED_CONCLUSION', 'NONE_DECLARED', 'DERIVED_CONCLUSION'],
    [{ ...linked, evidenceId: 'e2', basis: 'DERIVED_CONCLUSION' }, 'DERIVED_CONCLUSION', 'IN_INVENTORY', 'INVALID_REFERENCE'],
    [{ ...linked, evidenceId: 'NONE', basis: 'CITED_EVIDENCE' }, 'CITED_EVIDENCE', 'NONE_DECLARED', 'INVALID_REFERENCE'],
    [{ ...linked, basis: 'GUESS' }, 'INVALID', 'IN_INVENTORY', 'INVALID_REFERENCE'],
    [(({ evidenceId, ...r }) => r)(linked), 'INVALID', 'ABSENT', 'INVALID_REFERENCE'],
  ] as const;
  for (const [record, basis, resolution, referenceClass] of rows) {
    const { assessment: a, record: r } = describe([record]);
    assert.equal(a.state, 'DENIED');
    const o = r.omissions!.records[0];
    assert.deepEqual([o.basis, o.evidenceResolution, o.referenceClass], [basis, resolution, referenceClass], JSON.stringify(record));
    assert.deepEqual(r.omissions!.evidenceKinds, { configured: 0, document: 2 });
    const json = JSON.stringify(r);
    for (const secret of ['svc-classic-duration', 'fits into your', 'how long does it take']) assert.ok(!json.includes(secret), secret);
  }
});

test('diagnostics stay bounded: six integrity records fit under the record cap without truncation', () => {
  const six = Array.from({ length: 6 }, () => ({ ...cited, classification: 'LINKED', affectedUnitIds: ['u1'], evidenceId: 'NONE', basis: 'DERIVED_CONCLUSION' }));
  const { record } = describe(six);
  assert.equal(record.omissions!.records.length, 6);
  assert.equal(record.truncated, false);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= SOURCE_COVERAGE_DECISION_MAX_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(boundSourceCoverageRecord(record))) <= SOURCE_COVERAGE_DECISION_MAX_BYTES);
});
