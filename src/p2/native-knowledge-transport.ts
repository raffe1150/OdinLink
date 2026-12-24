import { knowledgeOperation, knowledgeOperationDeadline, KNOWLEDGE_OPERATION_LIMITS, KnowledgeProviderUnavailable } from './knowledge-operation';
import { runOptionalDiagnostic } from '../ai/business-information-timing';
import { telegramPreflightFailed, type ProviderRejection, type TelegramPreflightMethod, type TelegramPreflightRead } from './knowledge-preflight-diagnostic';
import type { ResolvedChannelConnection } from '../channels/connections/contracts';
import type { DeliveryOutcome, KnowledgeTask, KnowledgeScope } from './knowledge-lifecycle';
import { NativeKnowledgeBindings, validNativeRecipient } from './native-knowledge-binding';

const VERSION='v25.0'; // Match existing native send helpers, not a provider-version migration.
const messageId=(v:unknown):v is string=>typeof v==='string' && /^[A-Za-z0-9:_.=+/-]{1,256}$/u.test(v);
const unsent=(retryable=false,retryAfterMs?:number):DeliveryOutcome=>({kind:'DEFINITIVELY_UNSENT',retryable,...(retryAfterMs!==undefined?{retryAfterMs}:{})});
const ambiguous=():DeliveryOutcome=>({kind:'AMBIGUOUS'});
const FIRST_READ_MS = 2000;
/** Read-only provider checks only, never a send. One interrupted connection, stalled
 * response or server error is asked once more inside the caller's unchanged
 * deadline. A rate limit is left to the durable backoff, and an actual provider
 * answer is never retried. */
async function providerRead(reportUnavailable:boolean,fetcher:typeof fetch,url:URL,token:string,signal:AbortSignal,read?:TelegramPreflightRead):Promise<any|null>{
  const first = new AbortController();
  const timer = setTimeout(() => first.abort(), FIRST_READ_MS);
  try { return await readOnce(fetcher, url, token, AbortSignal.any([signal, first.signal]), read); }
  catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof KnowledgeProviderUnavailable && error.reason === 'rate_limit') {
      if (reportUnavailable) throw error;
      return null;
    }
  }
  finally { clearTimeout(timer); }
  if (read) { delete read.httpStatus; delete read.failure; delete read.bodyError; }
  try { return await readOnce(fetcher, url, token, signal, read); }
  catch (error) {
    if (!reportUnavailable && error instanceof KnowledgeProviderUnavailable) return null;
    throw error;
  }
}
async function readOnce(fetcher:typeof fetch,url:URL,token:string,signal:AbortSignal,read?:TelegramPreflightRead):Promise<any|null>{
  if(signal.aborted)throw new Error('knowledge_operation_stopped');
  const response=await fetcher(url,{method:'GET',redirect:'error',headers:{Authorization:`Bearer ${token}`},signal});
  if (read) read.httpStatus = response.status;
  if (!response.ok) {
    if (read) read.failure = 'provider_rejection';
    if (response.status === 429) throw new KnowledgeProviderUnavailable('rate_limit');
    if (response.status >= 500) throw new KnowledgeProviderUnavailable('provider_status');
    return null;
  }
  const data = await response.json().catch(error => {
    if (signal.aborted) throw error;
    if (read) read.bodyError = error;
    return null;
  });
  if (read && (data?.error || data?.ok === false)) read.failure = 'provider_rejection';
  return data?.error ? null : data;
}
const pendingWhatsAppDisplayName =
  'Your display name has not been approved yet. Your message limit will increase after the display name is approved.';
const healthObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const noHealthReasons = (value: unknown) => value === undefined || Array.isArray(value) && value.length === 0;
const onlyHealthError = (value: unknown, code: number) =>
  Array.isArray(value) && value.length === 1 && healthObject(value[0]) && value[0].error_code === code &&
  ['error_description', 'possible_solution'].every(field => value[0][field] === undefined || typeof value[0][field] === 'string');

function limitedWhatsAppTextReplyAllowed(health: unknown, ids: {
  PHONE_NUMBER: string; WABA: string; BUSINESS: string; APP: string;
}): boolean {
  if (!healthObject(health) || health.can_send_message !== 'LIMITED' ||
      !noHealthReasons(health.errors) || !noHealthReasons(health.additional_info) ||
      !Array.isArray(health.entities) || health.entities.length !== 4 || !health.entities.every(healthObject)) return false;

  const entities: Record<string, unknown>[] = health.entities;
  const phone = entities.find(entity => entity.entity_type === 'PHONE_NUMBER' && entity.id === ids.PHONE_NUMBER);
  const waba = entities.find(entity => entity.entity_type === 'WABA' && entity.id === ids.WABA);
  const business = entities.find(entity => entity.entity_type === 'BUSINESS' && entity.id === ids.BUSINESS);
  const app = entities.find(entity => entity.entity_type === 'APP' && entity.id === ids.APP);
  if (!phone || !waba || !business || !app || waba.can_send_message !== 'AVAILABLE' ||
      app.can_send_message !== 'AVAILABLE' || waba.can_receive_call_sip !== undefined ||
      business.can_receive_call_sip !== undefined || !noHealthReasons(waba.errors) ||
      ![waba, business, app].every(entity => noHealthReasons(entity.additional_info))) return false;

  // Meta reports SIP failures in the same entity error list as messaging failures.
  // Match each code to its entity and explicit SIP capability.
  const knownSipHealth = (entity: Record<string, unknown>, code: number) =>
    entity.can_receive_call_sip === 'AVAILABLE' && noHealthReasons(entity.errors) ||
    entity.can_receive_call_sip === 'BLOCKED' && onlyHealthError(entity.errors, code);
  if (!knownSipHealth(phone, 138024) || !knownSipHealth(app, 138025)) return false;

  const phoneLimited = phone.can_send_message === 'LIMITED';
  const businessLimited = business.can_send_message === 'LIMITED';
  const phoneAllowed = phoneLimited
    ? Array.isArray(phone.additional_info) && phone.additional_info.length === 1 &&
      phone.additional_info[0] === pendingWhatsAppDisplayName
    : phone.can_send_message === 'AVAILABLE' && noHealthReasons(phone.additional_info);
  const businessAllowed = businessLimited
    ? onlyHealthError(business.errors, 141010)
    : business.can_send_message === 'AVAILABLE' && noHealthReasons(business.errors);
  return (phoneLimited || businessLimited) && phoneAllowed && businessAllowed;
}

export function messengerReplyWindowOpen(eventAt: number | null): boolean {
  const now = Date.now();
  return eventAt !== null && eventAt <= now && now - eventAt < 86_400_000;
}

/** fetch reports transport failures as a TypeError and an interrupted read as AbortError/TimeoutError. */
const networkFailure = (error: unknown) => error instanceof TypeError && error.message === 'fetch failed' ||
  ['AbortError', 'TimeoutError'].includes((error as Error)?.name);

const telegramId = (id: unknown) => typeof id === 'string' || typeof id === 'number';
/** Fresh, read-only provider capability checks. No AI call or send. Unknown
 * response shapes/unsupported account products fail closed. No permission cache.
 */
export async function nativeProviderEligible(bindings:NativeKnowledgeBindings,task:KnowledgeTask,fetcher:typeof fetch=fetch,
  signal:AbortSignal=AbortSignal.timeout(5000), expected?:ResolvedChannelConnection, rejected?:(reason:ProviderRejection)=>unknown,
  options: { diagnoseTelegram?: boolean; allowLimitedWhatsAppReply?: boolean;
    /** Delivery authority must tell "could not ask" from "not allowed". Other callers keep the plain refusal. */
    reportUnavailable?: boolean } = {}):Promise<boolean>{
  const callerSignal=signal;
  const jsonRead=(...args:[typeof fetch,URL,string,AbortSignal,TelegramPreflightRead?])=>providerRead(options.reportUnavailable===true,...args);
  const startedAt = Date.now();
  let deadlineAt = startedAt + KNOWLEDGE_OPERATION_LIMITS.eligibilityMs;
  let telegramRead: TelegramPreflightRead | undefined;
  try { return await knowledgeOperation(async boundedSignal=>{
  signal=boundedSignal;
  deadlineAt = knowledgeOperationDeadline() ?? deadlineAt;
  const reject=(reason:ProviderRejection):false=>{runOptionalDiagnostic(()=>rejected?.(reason));return false;};
  const resolved=await bindings.resolve(task.scope);if(!resolved)return reject('BINDING_OR_CONNECTION');
  const {binding:b,connection:c}=resolved;
  if(expected && (expected.id!==c.id || expected.credential.accessToken!==c.credential.accessToken || expected.providerAccountId!==c.providerAccountId))return reject('CONNECTION_CHANGED');
  const token=c.credential.accessToken;
  const eventAt=await bindings.eventTime(task);if(eventAt===null || eventAt>Date.now())return reject('EVENT_TIME');
  if(b.channel==='telegram'){
    // Ordinary private bot conversations only; business connections/groups need
    // their own rights/identity contract and are not silently treated as bots.
    if(c.providerConnectionId)return reject('TELEGRAM_CONNECTION_MODE');
    const api=(method:string,params:Record<string,string>={})=>{const u=new URL(`https://api.telegram.org/bot${token}/${method}`);for(const[k,v]of Object.entries(params))u.searchParams.set(k,v);return u;};
    const check = async (method: TelegramPreflightMethod, reason: ProviderRejection, params: Record<string, string>,
      eligible: (data: any) => boolean, wellFormed: (result: any) => boolean) => {
      const read: TelegramPreflightRead | undefined = options.diagnoseTelegram ? { method } : undefined;
      telegramRead = read;
      const data = await jsonRead(fetcher, api(method, params), token, signal, read);
      const allowed = eligible(data);
      // Leave the in-flight method available to the outer deadline race.
      if (read && !signal.aborted && Date.now() < deadlineAt) {
        if (!allowed) runOptionalDiagnostic(() => telegramPreflightFailed(task.turnId, read, startedAt, deadlineAt,
          read.failure ?? (data?.ok === true && wellFormed(data.result) ? 'eligibility_denial' : 'malformed_response'), read.bodyError));
        telegramRead = undefined;
      }
      return allowed || reject(reason);
    };
    if (!await check('getMe', 'TELEGRAM_BOT_IDENTITY', {},
      me => me?.ok === true && String(me.result?.id) === b.account && me.result?.is_bot === true,
      result => telegramId(result?.id) && typeof result?.is_bot === 'boolean')) return false;
    if (!await check('getChat', 'TELEGRAM_PRIVATE_CHAT', { chat_id: b.recipient },
      chat => chat?.ok === true && String(chat.result?.id) === b.recipient && chat.result?.type === 'private',
      result => telegramId(result?.id) && typeof result?.type === 'string')) return false;
    return await check('getChatMember', 'TELEGRAM_MEMBERSHIP', { chat_id: b.recipient, user_id: b.account },
      member => member?.ok === true && String(member.result?.user?.id) === b.account && ['member', 'administrator', 'creator'].includes(member.result?.status),
      result => telegramId(result?.user?.id) && typeof result?.status === 'string');
  }
  if(Date.now()-eventAt>=86400000)return reject('RESPONSE_WINDOW'); // Only standard customer-response windows; no tags/templates/extensions.
  const host=b.channel==='instagram'?'graph.instagram.com':'graph.facebook.com';
  const url=(path:string,params:Record<string,string>={})=>{const u=new URL(`https://${host}/${VERSION}/${path}`);for(const[k,v]of Object.entries(params))u.searchParams.set(k,v);return u;};
  if(b.channel==='whatsapp'){
    const id=(v:unknown):v is string=>typeof v==='string' && /^[1-9][0-9]{0,31}$/u.test(v);
    const sameConnection=(other:ResolvedChannelConnection)=>other.businessId===c.businessId && other.provider===c.provider && other.id===c.id &&
      other.providerAccountId===c.providerAccountId && other.providerConnectionId===c.providerConnectionId &&
      other.credential.accessToken===token && other.status===c.status && other.reconnectRequired===c.reconnectRequired &&
      other.tokenExpiresAt===c.tokenExpiresAt && JSON.stringify(other.grantedScopes)===JSON.stringify(c.grantedScopes);
    if(expected && !sameConnection(expected))return reject('CONNECTION_CHANGED');
    if(!id(c.providerConnectionId) || !id(b.account) || !c.grantedScopes.includes('whatsapp_business_messaging'))return reject('WHATSAPP_CONNECTION_OR_SCOPE');
    // Trusted server configuration only; never infer an allowed app from a token.
    // No fallback to the shared OAuth/webhook app identity.
    const expectedApp=process.env.META_WHATSAPP_APP_ID||'';
    if(!/^[1-9][0-9]{0,31}$/u.test(expectedApp))return reject('WHATSAPP_APP_CONFIGURATION');
    const debug=await jsonRead(fetcher,url('debug_token',{input_token:token}),token,signal);const d=debug?.data;
    if(d?.app_id!==expectedApp)return reject('WHATSAPP_TOKEN_APP');
    if(d?.is_valid!==true)return reject('WHATSAPP_TOKEN_VALIDITY');
    if(!Array.isArray(d.scopes) || d.scopes.some((s:unknown)=>typeof s!=='string') ||
      !['whatsapp_business_messaging','whatsapp_business_management'].every(s=>d.scopes.includes(s)))return reject('WHATSAPP_TOKEN_SCOPE');
    const unexpired=()=>['expires_at','data_access_expires_at'].every(k=>Number.isSafeInteger(d[k]) && d[k]>=0 && (d[k]===0 || d[k]*1000>Date.now()));
    if(!unexpired())return reject('WHATSAPP_TOKEN_EXPIRY');
    // Omitted targets are not a grant. Explicit exclusions/malformed entries
    // fail; live asset/assignment evidence below is required on every check.
    if(d.granular_scopes!==undefined && (!Array.isArray(d.granular_scopes) || d.granular_scopes.some((g:any)=>
      !g || typeof g!=='object' || Array.isArray(g) || typeof g.scope!=='string' ||
      ['whatsapp_business_messaging','whatsapp_business_management'].includes(g.scope) && Object.prototype.hasOwnProperty.call(g,'target_ids') &&
      (!Array.isArray(g.target_ids) || g.target_ids.some((v:unknown)=>!id(v)) || !g.target_ids.includes(c.providerConnectionId)))))return reject('WHATSAPP_GRANULAR_SCOPE');
    if(!id(d.user_id))return reject('WHATSAPP_WABA_ASSIGNMENT');
    // Same read contracts and conservative MANAGE policy as onboarding; avoid
    // its unrelated provisioning work and never trust a diagnostic snapshot.
    const waba=await jsonRead(fetcher,url(c.providerConnectionId,{fields:'id,owner_business_info'}),token,signal);
    if(waba?.id!==c.providerConnectionId || !id(waba.owner_business_info?.id))return reject('WHATSAPP_WABA_IDENTITY');
    const users=await jsonRead(fetcher,url(`${c.providerConnectionId}/assigned_users`,{business:waba.owner_business_info.id,fields:'id,tasks',limit:'100'}),token,signal);
    if(!Array.isArray(users?.data) || users.paging?.next || users.data.some((u:any)=>!id(u?.id)))return reject('WHATSAPP_WABA_ASSIGNMENT');
    const assignments=users.data.filter((u:any)=>u.id===d.user_id);
    if(assignments.length!==1 || !Array.isArray(assignments[0].tasks) || assignments[0].tasks.some((t:unknown)=>typeof t!=='string') ||
      !assignments[0].tasks.includes('MANAGE'))return reject('WHATSAPP_WABA_ASSIGNMENT');
    const phones=await jsonRead(fetcher,url(`${encodeURIComponent(c.providerConnectionId)}/phone_numbers`,{fields:'id',limit:'100'}),token,signal);
    if(!Array.isArray(phones?.data) || phones.paging?.next || phones.data.some((p:any)=>!id(p?.id)) || phones.data.filter((p:any)=>p.id===b.account).length!==1)return reject('WHATSAPP_PHONE_MEMBERSHIP');
    const phone=await jsonRead(fetcher,url(b.account,{fields:'id,health_status'}),token,signal);
    if (phone?.id !== b.account || Date.now() - eventAt >= 86400000) return reject('WHATSAPP_PHONE_HEALTH_OR_WINDOW');
    const health = phone.health_status;
    if (health?.can_send_message !== 'AVAILABLE' &&
        !(options.allowLimitedWhatsAppReply && limitedWhatsAppTextReplyAllowed(health, {
          PHONE_NUMBER: b.account, WABA: c.providerConnectionId, BUSINESS: waba.owner_business_info.id, APP: expectedApp,
        }))) return reject('WHATSAPP_PHONE_HEALTH_OR_WINDOW');
    const current=await bindings.resolve(task.scope);
    if(!current || !sameConnection(current.connection) || current.binding.recipient!==b.recipient)return reject('CONNECTION_CHANGED');
    if(!unexpired())return reject('WHATSAPP_TOKEN_EXPIRY');
    return !signal.aborted && Date.now()-eventAt<86400000 || reject('WHATSAPP_PHONE_HEALTH_OR_WINDOW');
  }
  if (b.channel === 'messenger') {
    const permission = 'pages_messaging';
    // The original error can carry the token-bearing URL; only its kind leaves here.
    const unreadable = () => {
      if (options.reportUnavailable && !signal.aborted) throw new KnowledgeProviderUnavailable('network');
      return null;
    };
    if (!c.grantedScopes.includes(permission)) return reject('META_SAVED_SCOPE');
    const appId = (process.env.META_APP_ID || '').trim();
    const appSecret = (process.env.META_APP_SECRET || '').trim();
    if (!validNativeRecipient('messenger', appId) || !appSecret) return reject('META_IDENTITY');

    // Inspect the Page token with the issuing app's credentials. Never report
    // fetch errors here, since they can include the token-bearing request URL.
    const debug = await jsonRead(fetcher, url('debug_token', { input_token: token }), `${appId}|${appSecret}`, signal).catch(unreadable);
    const page = debug?.data;
    const unexpired = () => [page?.expires_at, page?.data_access_expires_at].every(
      expiry => Number.isSafeInteger(expiry) && expiry >= 0 && (expiry === 0 || expiry > Date.now() / 1000));
    if (page?.is_valid !== true || Object.hasOwn(page, 'error') || page.type !== 'PAGE' ||
        page.app_id !== appId || page.profile_id !== b.account || !unexpired() ||
        !Array.isArray(page.scopes) || page.scopes.some((scope: unknown) => typeof scope !== 'string') ||
        !page.scopes.includes(permission)) return reject('META_IDENTITY');

    // An omitted target list supplies no asset evidence. The verified Page
    // profile and live Page-scoped conversation must independently bind it.
    if (page.granular_scopes !== undefined &&
        (!Array.isArray(page.granular_scopes) || page.granular_scopes.some((grant: any) =>
          !grant || typeof grant.scope !== 'string' || Object.hasOwn(grant, 'target_ids') &&
          (!Array.isArray(grant.target_ids) ||
            grant.target_ids.some((id: unknown) => !validNativeRecipient('messenger', id)) ||
            grant.scope === permission && !grant.target_ids.includes(b.account))))) return reject('META_IDENTITY');

    const conversations = await jsonRead(fetcher, url(`${b.account}/conversations`, {
      platform: 'messenger', user_id: b.recipient, fields: 'id,participants,can_reply', limit: '20',
    }), token, signal).catch(unreadable);
    if (!Array.isArray(conversations?.data) || conversations.paging?.next || b.account === b.recipient ||
        conversations.data.length !== 1) return reject('META_CONVERSATION_OR_WINDOW');
    const thread = conversations.data[0];
    const participants = thread?.participants?.data;
    if (!messageId(thread?.id) || thread.can_reply !== true || thread.participants?.paging?.next ||
        !Array.isArray(participants) || participants.length !== 2 ||
        !participants.some(p => p?.id === b.account) || !participants.some(p => p?.id === b.recipient))
      return reject('META_CONVERSATION_OR_WINDOW');

    const current = await bindings.resolve(task.scope);
    if (!current || current.binding.mac !== b.mac || current.connection.id !== c.id ||
        current.connection.credential.accessToken !== token || current.connection.tokenExpiresAt !== c.tokenExpiresAt ||
        current.connection.providerConnectionId !== c.providerConnectionId ||
        JSON.stringify(current.connection.grantedScopes) !== JSON.stringify(c.grantedScopes)) return reject('CONNECTION_CHANGED');
    if (!unexpired()) return reject('META_IDENTITY');
    return !signal.aborted && messengerReplyWindowOpen(eventAt) || reject('META_CONVERSATION_OR_WINDOW');
  }
  if(!c.grantedScopes.includes('instagram_business_manage_messages'))return reject('META_SAVED_SCOPE');
  const rawIdentity=await jsonRead(fetcher,url('me',{fields:'user_id'}),token,signal);
  const identity=Array.isArray(rawIdentity?.data)?rawIdentity.data[0]:rawIdentity;
  if((identity?.user_id||identity?.id)!==b.account)return reject('META_IDENTITY');
  // Reading conversations requires current messaging access, rather than only
  // trusting the scopes saved during onboarding. Read participant IDs only.
  const conversations=await jsonRead(fetcher,url(`${b.account}/conversations`,{platform:'instagram',
    user_id:b.recipient,fields:'participants',limit:'20'}),token,signal);
  return Array.isArray(conversations?.data) && conversations.data.some((c:any)=>{
    const ids=c.participants?.data?.map((p:any)=>p.id);
    return Array.isArray(ids) && ids.includes(b.recipient) && ids.includes(b.account);
  }) && Date.now()-eventAt<86400000 || reject('META_CONVERSATION_OR_WINDOW');
  },{signal,timeoutMs:KNOWLEDGE_OPERATION_LIMITS.eligibilityMs});
  } catch(error) {
    const stopped = callerSignal.aborted || (error as Error)?.message === 'knowledge_operation_stopped';
    if (telegramRead) telegramPreflightFailed(task.turnId, telegramRead, startedAt, deadlineAt,
      stopped ? (Date.now() >= deadlineAt ? 'timeout' : 'cancelled') : 'unexpected_exception', error);
    if (stopped) {
      if (options.reportUnavailable && !callerSignal.aborted) throw new KnowledgeProviderUnavailable('timeout');
      return false;
    }
    if (options.reportUnavailable && networkFailure(error)) throw new KnowledgeProviderUnavailable('network');
    throw error;
  }
}

/** The provider acknowledgement contract of one native text send (Telegram sendMessage, WhatsApp Cloud, Messenger/Instagram Send
 * API): accepted only with the provider's message id for exactly this recipient; an HTTP 200 alone never establishes acceptance. */
export function classifyNativeSendResponse(provider:string,recipient:string,response:Response,data:any):DeliveryOutcome{
  if(response.ok && !data?.error){
    if(provider==='telegram' && data?.ok===true && Number.isSafeInteger(data.result?.message_id) && data.result.message_id>0 && String(data.result.chat?.id)===recipient)
      return {kind:'API_ACCEPTED',providerMessageId:String(data.result.message_id)};
    if(provider==='whatsapp' && messageId(data?.messages?.[0]?.id) && /^wamid\./u.test(data.messages[0].id) && data.contacts?.[0]?.wa_id===recipient)
      return {kind:'API_ACCEPTED',providerMessageId:data.messages[0].id};
    if(['instagram','messenger'].includes(provider) && messageId(data?.message_id) && data.recipient_id===recipient)
      return {kind:'API_ACCEPTED',providerMessageId:data.message_id};
  }
  const code=provider==='telegram'?data?.error_code:data?.error?.code;
  const retryHeader=response.headers.get('retry-after');
  const retrySeconds=retryHeader?(Number.isFinite(Number(retryHeader))?Number(retryHeader):(Date.parse(retryHeader)-Date.now())/1000):Number(data?.parameters?.retry_after);
  // Never shorten a provider-mandated wait to fit our retry cap. A longer
  // wait is a terminal unsent disposition within this bounded task budget.
  const retryAllowed=!(Number.isFinite(retrySeconds)&&retrySeconds>60);
  const retryAfterMs=retryAllowed&&Number.isFinite(retrySeconds)&&retrySeconds>0?Math.max(1000,Math.ceil(retrySeconds*1000)):undefined;
  if(response.status>=400 && response.status<500 && response.status!==408 && Number.isInteger(code))return unsent(response.status===429&&retryAllowed,response.status===429?retryAfterMs:undefined);
  if(provider==='telegram' && data?.ok===false && Number.isInteger(code) && code>=400 && code<500 && code!==408)return unsent(code===429&&retryAllowed,code===429?retryAfterMs:undefined);
  return ambiguous();
}
/** Exactly one raw provider POST; never call foreground boolean helpers. No
 * logging of URLs/tokens/recipients/body/errors. Network/parse/5xx ambiguity is
 * quarantined by the lifecycle; an HTTP 200 alone does not establish acceptance.
 */
export async function sendNativeKnowledge(c:ResolvedChannelConnection,recipient:string,text:string,signal:AbortSignal,fetcher:typeof fetch=fetch,canDispatch:()=>boolean=()=>true):Promise<DeliveryOutcome>{
  if(signal.aborted || !validNativeRecipient(c.provider,recipient) || !text.trim() || text.length>6000 || !c.credential.accessToken)return unsent();
  const token=c.credential.accessToken;let url:string;let body:any;
  if(c.provider==='telegram'){url=`https://api.telegram.org/bot${token}/sendMessage`;body={chat_id:recipient,text};}
  else if(c.provider==='whatsapp'){url=`https://graph.facebook.com/${VERSION}/${c.providerAccountId}/messages`;
    body={messaging_product:'whatsapp',recipient_type:'individual',to:recipient,type:'text',text:{preview_url:false,body:text}};}
  else {url=`https://${c.provider==='instagram'?'graph.instagram.com':'graph.facebook.com'}/${VERSION}/${c.provider==='instagram'?'me':c.providerAccountId}/messages`;
    body={recipient:{id:recipient},...(c.provider==='messenger'?{messaging_type:'RESPONSE'}:{}),message:{text}};}
  let requested=false;
  try{
    return await knowledgeOperation(async boundedSignal=>{
    if (boundedSignal.aborted || !canDispatch()) return unsent();
    requested=true;
    const response=await fetcher(url,{method:'POST',redirect:'error',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:boundedSignal});
    return classifyNativeSendResponse(c.provider,recipient,response,await response.json().catch(()=>null));
    },{signal,timeoutMs:KNOWLEDGE_OPERATION_LIMITS.sendMs,factualResult:true});
  }catch{return requested?ambiguous():unsent(true);}
}
