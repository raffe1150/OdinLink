import test from 'node:test';
import assert from 'node:assert/strict';
import { metaRolloutConfiguration, readMetaOwnerCanaries, validateMetaRolloutConfiguration } from './meta-owner-canary';
import { readSemanticRoutingConfig } from './understanding/routing/runtime';
import { referenceEngineConfig } from '../p2/reference-knowledge-executor';

const WA = { account: '10001', recipient: '46700000001', uuid: 'dbc761bc-45a1-4f4f-9923-433dec37283d' };
const MS = { account: '40001', recipient: '7000000000000001', uuid: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b' };
const TG = { chat: '555000111', uuid: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d' };
const canary = (t = 3, c = WA, ch = 'whatsapp') => `${t}:${ch}:${c.account}:${c.recipient}:${c.uuid}`;
const owner = {
  ODINLINK_SEMANTIC_ROUTING_MODE: 'owner', ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v4', ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '3',
  ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'owner', ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '3',
};
// Today's production shape: Telegram owner conversation only.
const telegramOnly = { ...owner, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `3:telegram:${TG.chat}`,
  ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `3:telegram:${TG.uuid}` };
const valid = {
  ...owner,
  ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${canary()},${canary(3, MS, 'messenger')}`,
  ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `3:telegram:${TG.chat},3:whatsapp:${WA.recipient},3:messenger:${MS.recipient}`,
  ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `3:telegram:${TG.uuid},3:whatsapp:${WA.uuid},3:messenger:${MS.uuid}`,
};
const codes = (env: Record<string, string | undefined>) => validateMetaRolloutConfiguration(env).issues.map(issue => issue.code);
const ownerWa = { businessId: 3, channel: 'whatsapp', recipient: WA.recipient };
const ownerMsUuid = { businessId: 3, channel: 'messenger', conversationId: MS.uuid };

test('disabled rollout: nothing configured is valid, protects nobody and blocks nobody', () => {
  const r = validateMetaRolloutConfiguration({});
  assert.equal(r.valid, true);
  assert.deepEqual([r.targets.length, r.activated, r.issues.length], [0, 0, 0]);
  assert.equal(r.blocks(ownerWa), false);
});

test('Telegram owner configuration is unaffected and remains valid', () => {
  const r = validateMetaRolloutConfiguration(telegramOnly);
  assert.equal(r.valid, true);
  assert.equal(r.targets.length, 0);
  assert.equal(r.blocks({ businessId: 3, channel: 'telegram', recipient: TG.chat }), false);
  // Existing Telegram parsers read the same values unchanged.
  assert.ok(readSemanticRoutingConfig(valid).ownerConversations.has(`3:telegram:${TG.chat}`));
  assert.ok(referenceEngineConfig(valid).ownerConversations.has(`3:telegram:${TG.uuid}`));
});

test('valid owner-scoped Meta configuration activates exactly the declared conversations', () => {
  const r = validateMetaRolloutConfiguration(valid);
  assert.deepEqual(r.issues, []);
  assert.equal(r.valid, true);
  assert.equal(r.targets.length, 2);
  assert.equal(r.activated, 2);
  assert.equal(r.blocks(ownerWa), false);
  assert.deepEqual(r.targets.map(t => t.channel), ['whatsapp', 'messenger']);
});

test('malformed entries in any list invalidate the Meta rollout and fail closed for the named conversations', () => {
  for (const env of [
    { ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: valid.ODINLINK_META_OWNER_CANARY_CONVERSATIONS + ',' },
    { ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: canary().replace(WA.uuid, 'not-a-uuid') + ',' + canary(3, MS, 'messenger') },
    { ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: canary().replace('whatsapp', 'telegram') + ',' + canary(3, MS, 'messenger') },
    { ...valid, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: valid.ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS + ',3:whatsapp:bad id' },
    { ...valid, ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: valid.ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS + ',3:messenger:zz' },
  ]) {
    const r = validateMetaRolloutConfiguration(env);
    assert.equal(r.valid, false);
    assert.ok(r.issues.some(issue => issue.code === 'entry_malformed'));
    assert.equal(r.targets.length, 0, 'an invalid rollout never reports partial protection as active');
    assert.equal(r.activated, 0);
    assert.equal(r.blocks(ownerMsUuid), true);
    assert.equal(r.blocks({ businessId: 3, channel: 'messenger', recipient: MS.recipient }), true);
    // Unrelated traffic: other customers, other tenants and Telegram stay ordinary.
    assert.equal(r.blocks({ businessId: 3, channel: 'whatsapp', recipient: '46799999999' }), false);
    assert.equal(r.blocks({ businessId: 4, channel: 'messenger', recipient: MS.recipient }), false);
    assert.equal(r.blocks({ businessId: 3, channel: 'telegram', recipient: TG.chat }), false);
  }
  // A malformed but recoverable identity is still refused.
  const typo = validateMetaRolloutConfiguration({ ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `3:whatsapp:${WA.account}:${WA.recipient}:${WA.uuid}x` });
  assert.equal(typo.valid, false);
  assert.equal(typo.blocks(ownerWa), true);
});

test('duplicate, ambiguous and conflicting identities are rejected', () => {
  assert.ok(codes({ ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${canary()},${canary()}` }).includes('entry_duplicate'));
  assert.ok(codes({ ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${canary()},${canary(3, { ...WA, account: '10002' })}` }).includes('entry_duplicate'),
    'one durable conversation cannot be declared twice');
  assert.ok(codes({ ODINLINK_META_OWNER_CANARY_CONVERSATIONS:
    `${canary()},${canary(3, { ...WA, account: '10002', uuid: '1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d' })}` }).includes('entry_ambiguous'));
  assert.ok(codes({ ...valid, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: valid.ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS + `,3:whatsapp:${WA.recipient}` })
    .includes('entry_duplicate'));
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: valid.ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS + `,3:whatsapp:${WA.uuid}` })
    .includes('entry_duplicate'));
  // The pre-existing strict reader keeps its contract.
  assert.throws(() => readMetaOwnerCanaries(`${canary()},${canary()}`), /meta_canary_configuration_invalid/);
});

test('missing managed-only financial authorization blocks routing and Reference activation', () => {
  const noCanary = { ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: canary(3, MS, 'messenger') };
  const r = validateMetaRolloutConfiguration(noCanary);
  assert.equal(r.valid, false);
  assert.deepEqual(new Set(r.issues.map(i => i.code)), new Set(['routing_without_managed_protection', 'reference_without_managed_protection']));
  assert.equal(r.blocks(ownerWa), true);
  assert.equal(r.blocks({ businessId: 3, channel: 'whatsapp', conversationId: WA.uuid }), true);
  const unset = validateMetaRolloutConfiguration({ ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: undefined });
  assert.equal(unset.valid, false);
  assert.equal(unset.blocks(ownerWa), true);
});

test('partial activation is rejected: routing without Reference, Reference without routing', () => {
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `3:telegram:${TG.uuid},3:messenger:${MS.uuid}` })
    .includes('routing_without_reference'));
  assert.ok(codes({ ...valid, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `3:telegram:${TG.chat},3:messenger:${MS.recipient}` })
    .includes('reference_without_routing'));
  // Modes: Meta activation only under owner routing-v4 and owner Reference for the one tenant.
  assert.ok(codes({ ...valid, ODINLINK_SEMANTIC_ROUTING_MODE: 'shadow' }).includes('routing_mode_not_owner'));
  assert.ok(codes({ ...valid, ODINLINK_SEMANTIC_ROUTING_CONTRACT: 'routing-v3' }).includes('routing_contract_not_v4'));
  assert.ok(codes({ ...valid, ODINLINK_SEMANTIC_ROUTING_BUSINESS_IDS: '4' }).includes('routing_tenant_mismatch'));
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_REFERENCE_ENGINE: 'active' }).includes('reference_mode_not_owner'));
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_REFERENCE_TENANTS: '' }).includes('reference_tenant_mismatch'));
  // Meta mixed Reference is default-off. A Telegram scope is outside this validator.
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `3:whatsapp:${WA.uuid}` }).includes('mixed_reference_not_permitted'));
  assert.equal(validateMetaRolloutConfiguration({ ...valid, ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `3:telegram:${TG.uuid}` }).valid, true);
});

test('Phase 1 WhatsApp scope requires the same managed, routed, publication-v2 conversation', () => {
  const phase = { ...valid,
    ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `3:whatsapp:${WA.uuid}`,
    ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true',
    ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true',
    ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true',
  };
  assert.equal(validateMetaRolloutConfiguration(phase).valid, true);
  for (const mismatch of [
    { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: undefined },
    { ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: undefined },
    { ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: undefined },
    { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `4:whatsapp:${WA.uuid}` },
    { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: `3:messenger:${MS.uuid}` },
    { ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `3:telegram:${TG.uuid}` },
    { ODINLINK_META_OWNER_CANARY_CONVERSATIONS: undefined },
    { ODINLINK_SEMANTIC_ROUTING_MODE: 'active' },
  ]) assert.equal(validateMetaRolloutConfiguration({ ...phase, ...mismatch }).valid, false, JSON.stringify(mismatch));
});

test('a shared Telegram and WhatsApp mixed list keeps every WhatsApp condition, whatever its position', () => {
  const flags = { ODINLINK_KNOWLEDGE_MIXED_REFERENCE_META_PHASE1: 'true', ODINLINK_ASYNC_KNOWLEDGE_PUBLICATION_V2: 'true', ODINLINK_KNOWLEDGE_SEMANTIC_CARRIAGE: 'true' };
  const tg = `3:telegram:${TG.uuid}`, wa = `3:whatsapp:${WA.uuid}`;
  const check = (mixed: string, env: Record<string, string | undefined> = {}) =>
    validateMetaRolloutConfiguration({ ...valid, ...flags, ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION: mixed, ...env });
  for (const mixed of [`${tg},${wa}`, `${wa},${tg}`, `${tg}, ${wa}`]) assert.deepEqual(check(mixed).issues, [], mixed);
  // WhatsApp in second place is checked too, and a refused conversation is blocked rather than downgraded.
  for (const env of [...Object.keys(flags).map(key => ({ [key]: undefined })), { ODINLINK_META_OWNER_CANARY_CONVERSATIONS: canary(3, MS, 'messenger') }]) {
    const r = check(`${tg},${wa}`, env);
    assert.equal(r.valid, false, JSON.stringify(env));
    assert.ok(r.issues.some(i => i.code === 'mixed_reference_not_permitted' && i.entry === 1), JSON.stringify(env));
    assert.equal(r.blocks(ownerWa), true);
  }
  for (const damaged of [`${tg},${wa},`, `${wa},${wa}`, `${tg},${wa},*`, `${tg},3:whatsapp:bad`, `${tg},${wa},3:messenger:${MS.uuid}`])
    assert.equal(check(damaged).valid, false, damaged);
  assert.equal(check(`${tg},`).valid, true, 'a damaged Telegram-only list selects nobody and leaves Meta alone');
});

test('cross-tenant and cross-account mismatches are rejected without blocking the other tenant', () => {
  const crossTenant = { ...valid, ODINLINK_SEMANTIC_ROUTING_OWNER_CONVERSATIONS: `3:telegram:${TG.chat},4:whatsapp:${WA.recipient},3:messenger:${MS.recipient}` };
  const r = validateMetaRolloutConfiguration(crossTenant);
  assert.equal(r.valid, false);
  assert.ok(r.issues.some(i => i.code === 'routing_without_managed_protection'));
  assert.ok(r.issues.some(i => i.code === 'tenant_mismatch'));
  // Reference names the WhatsApp conversation under the Messenger channel: no matching protection.
  assert.ok(codes({ ...valid, ODINLINK_KNOWLEDGE_REFERENCE_OWNER_CONVERSATIONS: `3:messenger:${WA.uuid},3:messenger:${MS.uuid}` })
    .includes('reference_without_managed_protection'));
  // Canary for another tenant with tenant-3 routing/Reference.
  assert.ok(codes({ ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: `${canary(4)},${canary(3, MS, 'messenger')}` })
    .includes('routing_without_managed_protection'));
});

test('rollback: removing activation keeps protection; removing everything restores the disabled state', () => {
  const protectedOnly = { ...telegramOnly, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: valid.ODINLINK_META_OWNER_CANARY_CONVERSATIONS };
  const p = validateMetaRolloutConfiguration(protectedOnly);
  assert.equal(p.valid, true);
  assert.deepEqual([p.targets.length, p.activated], [2, 0]);
  const removed = validateMetaRolloutConfiguration(telegramOnly);
  assert.deepEqual([removed.valid, removed.targets.length, removed.activated], [true, 0, 0]);
  // Rollback that leaves activation behind without protection is refused, never silently unmanaged.
  const half = validateMetaRolloutConfiguration({ ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: '' });
  assert.equal(half.valid, false);
  assert.equal(half.blocks(ownerWa), true);
});

test('diagnostics are sanitized and emitted once per distinct configuration', () => {
  const reports: string[] = [];
  const bad = { ...valid, ODINLINK_META_OWNER_CANARY_CONVERSATIONS: canary() + ',' };
  for (let i = 0; i < 3; i++) metaRolloutConfiguration(bad, d => reports.push(JSON.stringify(d)));
  metaRolloutConfiguration({}, d => reports.push(JSON.stringify(d)));
  metaRolloutConfiguration(valid, d => reports.push(JSON.stringify(d)));
  assert.equal(reports.length, 2, 'invalid once, valid-protected once; disabled is silent');
  for (const text of reports) for (const secret of [WA.account, WA.recipient, WA.uuid, MS.recipient, MS.uuid, TG.chat])
    assert.ok(!text.includes(secret), 'no identifiers in diagnostics');
  assert.match(reports[0], /"valid":false/);
  let attempted = false;
  assert.doesNotThrow(() => metaRolloutConfiguration({ ...bad, ODINLINK_SEMANTIC_ROUTING_MODE: 'shadow' }, () => { attempted = true; throw new Error('logger down'); }));
  assert.equal(attempted, true, 'a failing logger cannot break configuration evaluation');
});
