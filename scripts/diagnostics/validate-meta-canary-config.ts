import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateMetaRolloutConfiguration } from '../../src/ai/meta-owner-canary';
import { nativeAsyncControls } from '../../src/p2/native-knowledge-runtime';
import { readSemanticRoutingConfig } from '../../src/ai/understanding/routing/runtime';
import { referenceEngineConfig } from '../../src/p2/reference-knowledge-executor';

export function validateMetaCanaryDeployment(env: NodeJS.ProcessEnv): string[] {
  const issues = new Set<string>();
  const rollout = validateMetaRolloutConfiguration(env);
  for (const issue of rollout.issues) issues.add(`${issue.list}:${issue.code}`);
  if (!rollout.targets.length || rollout.activated !== rollout.targets.length) issues.add('every_meta_owner_requires_routing_and_reference');
  if (env.ODINLINK_SEMANTIC_ROUTING_MODE !== 'owner' || env.ODINLINK_SEMANTIC_ROUTING_CONTRACT !== 'routing-v4' ||
      env.ODINLINK_KNOWLEDGE_REFERENCE_ENGINE !== 'owner' || env.ODINLINK_BRAIN_V2_TENANT_AUTHORITY?.trim())
    issues.add('require_owner_modes_without_global_activation');
  const routing = readSemanticRoutingConfig(env), reference = referenceEngineConfig(env);
  if (routing.mode !== 'owner' || reference.mode !== 'owner' || rollout.targets.some(target =>
    !routing.ownerConversations.has(`${target.businessId}:${target.channel}:${target.recipient}`) ||
    !reference.ownerConversations.has(`${target.businessId}:${target.channel}:${target.conversationId}`)))
    issues.add('runtime_owner_selection_mismatch');
  if (env.ODINLINK_KNOWLEDGE_MIXED_REFERENCE_OWNER_CONVERSATION?.trim()) issues.add('mixed_reference_must_be_disabled');
  if (env.ODINLINK_SEMANTIC_ROUTING_MONEY_STAGE !== 'sol-routing-v1' ||
      !env.ODINLINK_AI_MONEY_ACCOUNT?.trim() || !env.ODINLINK_AI_MONEY_APPROVAL?.trim() ||
      !env.OPENAI_API_KEY?.trim() || env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.replace(/\/$/u,'') !== 'https://api.openai.com/v1')
    issues.add('managed_money_configuration_required');
  try {
    const controls = nativeAsyncControls(env);
    const channels = controls.admissionChannels!;
    if (!env.ODINLINK_ASYNC_KNOWLEDGE_ADMISSION_CHANNELS?.trim() || channels.has('instagram'))
      issues.add('explicit_admission_channels_must_exclude_instagram');
    const targetChannels = new Set(rollout.targets.map(target => target.channel));
    if ([...channels].some(channel => channel !== 'telegram' && !targetChannels.has(channel as 'whatsapp' | 'messenger')) ||
        [...targetChannels].some(channel => channel === 'instagram' || !channels.has(channel)))
      issues.add('admission_channels_must_match_canaries');
    if (!controls.admission || !controls.processing || !controls.delivery || !controls.publicationV2 ||
        !controls.admissionTenants || rollout.targets.some(target => !controls.admissionTenants!.has(target.businessId)) ||
        [...controls.admissionTenants].some(id => !rollout.targets.some(target => target.businessId === id)))
      issues.add('durable_publication_v2_requires_exact_canary_tenant');
  } catch {
    issues.add('invalid_durable_configuration');
  }
  return [...issues];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Read a proposed environment object from stdin. Never echo values or read
  // the current host environment as a substitute for the proposed deployment.
  let issues = ['invalid_configuration_json'];
  try {
    const env: unknown = JSON.parse(readFileSync(0, 'utf8'));
    if (env && typeof env === 'object' && !Array.isArray(env) && Object.values(env).every(value => typeof value === 'string'))
      issues = validateMetaCanaryDeployment(env as NodeJS.ProcessEnv);
  } catch { /* Reject without disclosing input. */ }
  console.log(JSON.stringify({ valid: issues.length === 0, issues }));
  if (issues.length) process.exitCode = 1;
}
