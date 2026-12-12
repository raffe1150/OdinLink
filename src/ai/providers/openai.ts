import { metaOwnerCanarySpendActive, requireManagedOwnerCanarySpend, runMetaCanaryPaidStage } from '../owner-canary-spend';
import {trialEnforced,assertTrialProvider,denyTrialAction,controlledTrialSource,controlledTrialSignal} from '../../runtime/controlled-knowledge-trial';
import {executeTrialRequest} from '../controlled-trial-admission';
import OpenAI, { toFile } from "openai";
import type { EmbeddingVector } from "../embeddings";
import { buildOpenAiFailureDiagnostic } from "./openai-diagnostic";
import { normalizeOpenAiToolSchema } from "./openai-tool-schema";
import { executeKnowledgeGeneration, type KnowledgeUsage } from '../knowledge-model-policy';
import { hasDurableTrace, trackDurableProviderWork } from '../../p2/durable-knowledge-trace';
import { isKnowledgeStageSchema, modelDescriptor, modelStageFor, RESERVATION_REQUIRED_STAGES, routeDefaultModel, type ModelRoute } from '../model-routing';
import { consumeNaturalAdmission } from '../natural-composer-budget';
import type {
  UnifiedAiGenerationRequest,
  UnifiedAiGenerationResponse,
  UnifiedAiTranscriptionRequest,
  UnifiedAiTranscriptionResponse,
} from "./provider";

export function toOpenAiTools(tools?: any[]): any[] | undefined {
  const declarations = tools?.[0]?.functionDeclarations;
  if (!Array.isArray(declarations) || declarations.length === 0) {
    return undefined;
  }

  return declarations.map((fn: any) => ({
    type: "function",
    name: fn.name,
    description: fn.description,
    strict: false,
    parameters: fn.parameters ? normalizeOpenAiToolSchema(fn.parameters) : {
      type: "object",
      properties: {},
      additionalProperties: true,
    },
  }));
}

export function toOpenAiInput(messages: any[]): any[] {
  return messages.map((m: any) => {
    if (m.role === "tool") {
      return {
        type: "function_call_output",
        call_id: m.id,
        output: String(m.content ?? ""),
      };
    }

    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const items: any[] = [];

      if (typeof m.content === "string" && m.content.trim()) {
        items.push({
          role: "assistant",
          content: m.content,
        });
      }

      for (const call of m.tool_calls) {
        items.push({
          type: "function_call",
          call_id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }

      return items;
    }

    if (Array.isArray(m.content)) {
      throw new Error("OpenAI text generation does not accept provider-specific inline audio content");
    }

    return {
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    };
  }).flat();
}

/** Routing inputs only; no message content. */
export type OpenAiRouteContext = Pick<UnifiedAiGenerationRequest, 'routingStage' | 'tools' | 'structuredOutput' | 'knowledgeExecution'>;

/** Explicit, trusted code-level model pins (e.g. a Knowledge permit's model)
 * are kept unchanged; otherwise the validated default model is used. */
export function routeOpenAiRequest(requestedModel: string | undefined, context: OpenAiRouteContext = {}): ModelRoute {
  const requested = String(requestedModel || "").trim();
  const stage = context.routingStage ?? modelStageFor(undefined, context.structuredOutput?.name);
  if (requested && !requested.toLowerCase().startsWith("gemini-")) {
    return Object.freeze({ model: requested, stage, selected: requested });
  }
  return routeDefaultModel(stage, !!context.knowledgeExecution);
}

export function resolveOpenAiTextModel(requestedModel?: string, context: OpenAiRouteContext = {}): string {
  return routeOpenAiRequest(requestedModel, context).model;
}

/** Pre-routing reasoning scope, unchanged: Luna honours an explicit low effort;
 * Sol only for the exact strict Knowledge contracts it was qualified on. */
function legacyReasoningScope(request: UnifiedAiGenerationRequest, model: string): boolean {
  return request.reasoningEffort === 'low' && (model === 'gpt-5.6-luna' ||
    model === 'gpt-6.1-sol' && request.structuredOutput?.strict === true &&
    (request.structuredOutput.name === 'odinlink_knowledge_verification_v2' ||
      request.model === 'gpt-6.1-sol' && request.structuredOutput.name === 'odinlink_knowledge_extraction_v2'));
}

/** Capability-aware reasoning control. A Knowledge permit's exact model,
 * effort and schema are re-validated by executeKnowledgeGeneration before any
 * dispatch, so its requested low effort is always forwarded (this is what lets
 * a managed source-exhaustive-v2 verifier run on Sol). Outside Knowledge stage
 * contracts a catalogued model that supports low effort honours the caller's
 * explicit request. Unknown models never receive unverified controls. */
export function openAiReasoningEnabled(request: UnifiedAiGenerationRequest, route: ModelRoute): boolean {
  if (request.reasoningEffort !== 'low') return false;
  if (request.knowledgeExecution) return true;
  if (legacyReasoningScope(request, route.model)) return true;
  return !isKnowledgeStageSchema(request.structuredOutput?.name) &&
    modelDescriptor(route.model)?.capabilities.reasoningEffortLow === true;
}

// Only documented non-reasoning Responses models accept temperature in this
// runtime. Unknown models and snapshots omit temperature and unverified controls.
const OPENAI_TEMPERATURE_MODELS = new Set([
  "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4o", "gpt-4o-mini",
  "gpt-4.1-2025-04-14", "gpt-4.1-mini-2025-04-14", "gpt-4.1-nano-2025-04-14",
  "gpt-4o-2024-08-06", "gpt-4o-mini-2024-07-18",
]);

export function normalizeOpenAiGenerationResponse(
  response: any,
): UnifiedAiGenerationResponse {
  const functionCalls = Array.isArray(response?.output)
    ? response.output
        .filter((item: any) => item?.type === "function_call")
        .map((item: any) => ({
          id: item.call_id || item.id,
          function: {
            name: item.name,
            arguments: item.arguments || "{}",
          },
        }))
    : [];

  return {
    text: String(response?.output_text || ""),
    functionCalls,
    ...(Array.isArray(response?.output)&&response.output.some((item:any)=>Array.isArray(item?.content)&&item.content.some((part:any)=>part?.type==='refusal')) ? { structuredFailure:'REFUSAL' as const }
      : response?.status==='incomplete' ? { structuredFailure:'TRUNCATED' as const }
      : response?.status==='failed' || response?.status==='cancelled' ? { structuredFailure:'BLOCKED' as const } : {}),
    ...(Number.isSafeInteger(response?.usage?.input_tokens) && Number.isSafeInteger(response?.usage?.output_tokens)
      ? { usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens } } : {}),
    ...providerReceiptOf(response),
  };
}
/** Exact billing receipt for durable settlement. Every component must be an explicit non-negative integer
 * (no defaulted cache or reasoning counts); otherwise no receipt and the reservation stays unknown. */
function providerReceiptOf(response: any): { providerReceipt?: NonNullable<UnifiedAiGenerationResponse['providerReceipt']> } {
  const u = response?.usage, input = u?.input_tokens, output = u?.output_tokens, cached = u?.input_tokens_details?.cached_tokens,
    writes = u?.input_tokens_details?.cache_write_tokens, reasoning = u?.output_tokens_details?.reasoning_tokens ?? 0,
    ttl = u?.input_tokens_details?.cache_write_tokens_details;
  const n = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  // Same billing-identity rules as the Knowledge receipts: default service tier, explicit cache breakdown, no 12h cache writes.
  if (typeof response?.id !== 'string' || !/^resp_[A-Za-z0-9_-]+$/u.test(response.id) || typeof response?.model !== 'string' ||
      response?.service_tier !== 'default' || (ttl && typeof ttl === 'object' && ttl.ttl_12h_tokens) ||
      ![input, output, cached, writes, reasoning].every(n) || cached + writes > input || reasoning > output) return {};
  return { providerReceipt: Object.freeze({ responseId: response.id, model: response.model, inputTokens: input, outputTokens: output,
    cachedTokens: cached, cacheWriteTokens: writes, reasoningTokens: reasoning }) };
}

export function getOpenAiApiKey(): string | undefined {
  return process.env.OPENAI_API_KEY;
}

export async function generateWithOpenAi(
  request: UnifiedAiGenerationRequest,
): Promise<UnifiedAiGenerationResponse> {
  requireManagedOwnerCanarySpend(Boolean(request.knowledgeExecution));
  // Tier B: no single-use pre-dispatch admission => no dispatch (checked before
  // credentials, trial routing or any SDK construction; never retried).
  const naturalQuote = request.naturalComposerAdmission || (request.routingStage && RESERVATION_REQUIRED_STAGES.has(request.routingStage)) ? consumeNaturalAdmission(request) : undefined;
  if (request.maxOutputTokens !== undefined && !(Number.isSafeInteger(request.maxOutputTokens) && request.maxOutputTokens > 0))
    throw new Error('invalid_max_output_tokens');
  if(trialEnforced())assertTrialProvider('openai',request.knowledgeExecution ? (request.knowledgeExecution.stage==='extraction'?'knowledge_units_extraction':request.knowledgeExecution.stage==='verification'?'knowledge_units_verification':undefined) : request.controlledTrialStage==='language'?'semantic_language_resolution':undefined);
  const trialSignal=controlledTrialSignal();
  if(trialSignal)request={...request,signal:AbortSignal.any([trialSignal,...(request.signal?[request.signal]:[])])};
  const apiKey = getOpenAiApiKey();

  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured");
  }

  const client = new OpenAI({
    apiKey,
    maxRetries: 0,
    ...(request.knowledgeExecution || trialEnforced() ? { baseURL: 'https://api.openai.com/v1' } : {}),
  });

  const route = routeOpenAiRequest(request.model, request);
  const model = route.model;
  // Financial fallbacks are exceptional and logged; the planner's latency route is by design.
  if (route.fallbackReason === 'financial_control_unavailable') console.warn('[AiModelRouting]', { stage: route.stage, selected: route.selected, model,
    reason: route.fallbackReason, correlationId: request.diagnosticContext?.correlationId });
  const tools = toOpenAiTools(request.tools);
  const params = {
    model,
    instructions: request.systemInstruction,
    input: toOpenAiInput(request.messages),
    tools,
    // Inherited models never opt Knowledge contracts into Sol: the router
    // already sent permit-less financially controlled stages to the fallback.
    ...(openAiReasoningEnabled(request, route) ? { reasoning: { effort: 'low' as const } } : {}),
    ...(request.structuredOutput ? {
      text: {
        format: {
          type: "json_schema",
          name: request.structuredOutput.name,
          schema: request.structuredOutput.schema,
          ...(request.structuredOutput.description
            ? { description: request.structuredOutput.description }
            : {}),
          ...(request.structuredOutput.strict !== undefined
            ? { strict: request.structuredOutput.strict }
            : {}),
        },
      },
    } : {}),
    // Responses API: max_output_tokens bounds visible AND reasoning output.
    ...(request.maxOutputTokens !== undefined ? { max_output_tokens: request.maxOutputTokens } : {}),
    ...(request.temperature !== undefined && OPENAI_TEMPERATURE_MODELS.has(model)
      ? { temperature: request.temperature }
      : {}),
  };
  let response;
  let projectVerified: string | undefined;
  let knowledgeUsage: KnowledgeUsage | undefined;
  try {
    if (request.knowledgeExecution) {
      if (process.env.OPENAI_BASE_URL && process.env.OPENAI_BASE_URL.replace(/\/$/u, '') !== 'https://api.openai.com/v1')
        throw new Error('knowledge_sol_endpoint_mismatch');
      const clientRequestId = request.diagnosticContext?.correlationId;
      const correlate = hasDurableTrace() && clientRequestId && /^[a-f0-9-]{36}$/u.test(clientRequestId);
      const execute = () => executeKnowledgeGeneration(request, params, async (wire, signal, timeout, projectId) => {
        const pending = client.responses.create(wire as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming, { signal, timeout, maxRetries: 0,
          ...(projectId || correlate ? { headers: { ...(projectId ? { 'OpenAI-Project': projectId } : {}),
            ...(correlate ? { 'X-Client-Request-Id': clientRequestId } : {}) } } : {}) });
        if (!metaOwnerCanarySpendActive()) return pending;
        const { data, response } = await pending.withResponse();
        if (!projectId || response.headers.get('openai-project') !== projectId) throw new Error('meta_canary_project_mismatch');
        return data;
      });
      const result = await trackDurableProviderWork(metaOwnerCanarySpendActive() ? runMetaCanaryPaidStage(execute) : execute());
      response = result.response; knowledgeUsage = result.usage;
    } else if(trialEnforced()) response=await executeTrialRequest('language',params,{signal:request.signal,timeoutMs:20000},
      (wire,signal,timeout,project)=>client.responses.create(wire as unknown as OpenAI.Responses.ResponseCreateParamsNonStreaming,{signal,timeout,maxRetries:0,headers:{'OpenAI-Project':project}}));
    else if (naturalQuote?.providerProjectId) {
      // Durable Tier B: bill the owner's project and prove the provider answered for it (header verified before use).
      const { data, response: raw } = await client.responses.create(params as any, { ...(request.signal ? { signal: request.signal } : {}), maxRetries: 0,
        headers: { 'OpenAI-Project': naturalQuote.providerProjectId } }).withResponse();
      if (raw.headers.get('openai-project') !== naturalQuote.providerProjectId) throw new Error('tierb_provider_project_mismatch');
      response = data;
      projectVerified = naturalQuote.providerProjectId;
    }
    else response = await client.responses.create(params as any, request.signal ? { signal: request.signal } : undefined);
  } catch (error) {
    console.error("[OpenAIProviderFailure]", buildOpenAiFailureDiagnostic(error, {
      model,
      toolCount: tools?.length || 0,
      correlationId: request.diagnosticContext?.correlationId,
    }));
    throw error;
  }

  const normalized = normalizeOpenAiGenerationResponse(response);
  return { ...normalized, ...(normalized.providerReceipt && projectVerified ? { providerReceipt: Object.freeze({ ...normalized.providerReceipt, providerProjectId: projectVerified }) } : {}),
    ...(knowledgeUsage ? { knowledgeUsage } : {}) };
}

const transcriptionPrompt =
  "Transcribe exactly in the spoken language; never translate. Preserve names and spoken digits exactly. " +
  "Never guess unclear names, phone numbers, dates, or times; write [unclear] for an unclear segment. " +
  "Return only the transcript without a label, explanation, markdown, or quotation marks.";

function audioFileExtension(mimeType: string): string {
  const extensions: Record<string, string> = {
    "audio/flac": "flac",
    "audio/mp3": "mp3",
    "audio/mp4": "mp4",
    "audio/mpeg": "mp3",
    "audio/mpga": "mpga",
    "audio/m4a": "m4a",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/wave": "wav",
    "audio/x-m4a": "m4a",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
  };
  return extensions[mimeType] || "audio";
}

export async function buildOpenAiTranscriptionParams(
  request: UnifiedAiTranscriptionRequest,
  fileFactory: typeof toFile = toFile,
): Promise<any> {
  const { audio } = request;
  const file = await fileFactory(
    Buffer.from(audio.data, "base64"),
    `voice-message.${audioFileExtension(audio.mimeType)}`,
    { type: audio.mimeType },
  );

  return {
    file,
    model: request.model || process.env.OPENAI_TRANSCRIPTION_MODEL || "gpt-4o-mini-transcribe",
    prompt: transcriptionPrompt,
    response_format: "json",
  };
}

export function normalizeOpenAiTranscriptionResponse(
  response: unknown,
): UnifiedAiTranscriptionResponse {
  return {
    text: typeof (response as any)?.text === "string"
      ? (response as any).text
      : "",
  };
}

export async function transcribeWithOpenAi(
  request: UnifiedAiTranscriptionRequest,
): Promise<UnifiedAiTranscriptionResponse> {
  denyTrialAction();
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");

  const client = new OpenAI({ apiKey, maxRetries: 0 });
  const response = await client.audio.transcriptions.create(
    await buildOpenAiTranscriptionParams(request),
  );

  return normalizeOpenAiTranscriptionResponse(response);
}

// Separate from the conversation model: the database's existing vector width is 768.
export async function embedWithOpenAi(texts: string[], options?: import("../embeddings").EmbeddingRequestOptions): Promise<EmbeddingVector[]> {
  if (!texts.length || texts.some((text) => !text.trim())) {
    throw new Error("Embedding input must contain non-empty text.");
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");
  const client = new OpenAI({ apiKey, maxRetries: 0, timeout: 20_000, ...(trialEnforced()?{baseURL:'https://api.openai.com/v1'}:{}) });
  const model = "text-embedding-3-small";
  const dimensions = 768;
  options?.signal?.throwIfAborted();
  const wire={model,input:texts,dimensions,encoding_format:'float' as const};
  const send=(body:Record<string,unknown>,signal:AbortSignal,timeout:number,project:string)=>client.embeddings.create(
    body as unknown as OpenAI.EmbeddingCreateParams,{signal,timeout,maxRetries:0,headers:{'OpenAI-Project':project}});
  const response=trialEnforced()? await executeTrialRequest(controlledTrialSource()?'source_index':'query_embedding',wire,
    {signal:options?.signal,timeoutMs:Math.min(20000,options?.timeoutMs??20000)},send)
    : await client.embeddings.create(wire,{signal:options?.signal,timeout:Math.min(20000,options?.timeoutMs??20000)});
  if (!Array.isArray(response.data) || response.data.length !== texts.length) {
    throw new Error("Embedding provider returned an unexpected result count.");
  }
  const ordered = [...response.data].sort((a, b) => a.index - b.index);
  return ordered.map((item, index) => {
    if (item.index !== index || !Array.isArray(item.embedding) ||
        item.embedding.length !== dimensions || item.embedding.some((value) => !Number.isFinite(value))) {
      throw new Error("Embedding provider returned an invalid vector.");
    }
    return { values: item.embedding, provider: "openai", model, dimensions, version: 1 };
  });
}
