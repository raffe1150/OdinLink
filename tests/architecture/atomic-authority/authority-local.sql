-- Scratch PostgreSQL migration. The local harness owns this schema.
-- Approved service writers must share the authority row lock before touching any domain row.
BEGIN;
CREATE SCHEMA authority_local;
REVOKE ALL ON SCHEMA authority_local FROM PUBLIC;
SET LOCAL search_path = authority_local, pg_catalog;

CREATE TABLE tenant (
  id bigint PRIMARY KEY,
  catalog jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(catalog) = 'array'),
  catalog_generation bigint NOT NULL DEFAULT 1,
  document_generation bigint NOT NULL DEFAULT 1,
  epoch bigint NOT NULL DEFAULT 1,
  operational jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE source (
  id text PRIMARY KEY,
  tenant_id bigint NOT NULL REFERENCES tenant(id),
  kind text NOT NULL CHECK (kind IN ('text','document','url')),
  status text NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  evidence_metadata jsonb NOT NULL,
  operational jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX source_tenant ON source (tenant_id, id);

CREATE TABLE turn (
  id text PRIMARY KEY,
  tenant_id bigint NOT NULL REFERENCES tenant(id),
  channel text NOT NULL,
  account text NOT NULL,
  conversation text NOT NULL,
  event text NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  language text NOT NULL DEFAULT 'en',
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','verified','finalized')),
  result jsonb,
  digest text,
  result_epoch bigint,
  evidence_epoch bigint,
  seal text,
  withdrawn jsonb,
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '75 seconds'),
  UNIQUE (tenant_id, channel, account, event)
);
CREATE TABLE delivery (
  id text PRIMARY KEY,
  turn_id text NOT NULL UNIQUE REFERENCES turn(id),
  text text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','uncertain','sent','unsent')),
  owner text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1),
  receipt text,
  dispatch_authorized boolean NOT NULL DEFAULT false
);

-- The catalog projection includes identity and resolution dependencies even for fields
-- that the initial price-only envelope does not cite individually.
CREATE FUNCTION catalog_projection(rows jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = authority_local, pg_catalog AS $$
  SELECT coalesce(jsonb_agg(p ORDER BY (p->>'id') COLLATE "C", (p->>'name') COLLATE "C", p::text COLLATE "C"), '[]') FROM (
    SELECT (SELECT jsonb_object_agg(k,v) FROM jsonb_each(row) AS field(k,v)
      WHERE k IN ('id','serviceId','service_id','name','active','bookable','businessId','business_id','price','currency','durationMinutes',
        'duration_minutes','duration','aliases','serviceAliases','service_aliases')) AS p
    FROM jsonb_array_elements(rows) row
  ) entries
$$;

CREATE FUNCTION lock_tenants(ids bigint[]) RETURNS void
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE matched integer;
BEGIN
  PERFORM id FROM tenant WHERE id = ANY(ids) ORDER BY id FOR UPDATE;
  GET DIAGNOSTICS matched = ROW_COUNT;
  IF matched <> (SELECT count(DISTINCT id) FROM unnest(ids) id) THEN
    RAISE EXCEPTION 'authority_tenant_missing';
  END IF;
END $$;

CREATE FUNCTION save_catalog(scope bigint, expected bigint, proposed jsonb) RETURNS boolean
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE changed boolean;
BEGIN
  PERFORM lock_tenants(ARRAY[scope]);
  IF expected IS NULL OR (SELECT catalog_generation FROM tenant WHERE id=scope) <> expected THEN RETURN false; END IF;
  IF jsonb_typeof(proposed) IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(proposed) row WHERE
    jsonb_typeof(row) IS DISTINCT FROM 'object' OR
    coalesce(row->>'id','') !~ '^[A-Za-z0-9:_-]{1,128}$' OR coalesce(btrim(row->>'name'),'')='' OR
    (row->>'serviceId' IS NOT NULL AND row->>'serviceId' <> row->>'id') OR
    (row->>'service_id' IS NOT NULL AND row->>'service_id' <> row->>'id') OR
    (row->>'businessId' IS NOT NULL AND row->>'businessId' <> scope::text) OR
    (row->>'business_id' IS NOT NULL AND row->>'business_id' <> scope::text)
  ) OR (
    SELECT count(*) <> count(DISTINCT row->>'id') FROM jsonb_array_elements(proposed) row
  ) THEN RAISE EXCEPTION 'invalid_catalog_identity'; END IF;
  SELECT catalog_projection(catalog) IS DISTINCT FROM catalog_projection(proposed) INTO changed FROM tenant WHERE id=scope;
  UPDATE tenant SET catalog=proposed, catalog_generation=catalog_generation+changed::int, epoch=epoch+changed::int WHERE id=scope;
  RETURN true;
END $$;

-- Covers text and uploaded Knowledge, imports, processing, deletion, and explicit ownership moves.
-- The trusted service passes the expected owner for existing sources. Insert uses NULL.
CREATE FUNCTION write_source(source_id text, old_owner bigint, new_owner bigint, new_kind text,
  new_status text, new_title text, new_content text, new_metadata jsonb, new_operational jsonb DEFAULT '{}',
  expected_generation bigint DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE prior source%ROWTYPE; replaced boolean;
BEGIN
  IF old_owner IS NULL AND new_owner IS NULL THEN RAISE EXCEPTION 'invalid_source_owners'; END IF;
  PERFORM lock_tenants(array_remove(ARRAY[old_owner,new_owner], NULL));
  IF expected_generation IS NOT NULL AND (SELECT document_generation FROM tenant WHERE id=old_owner)
    IS DISTINCT FROM expected_generation THEN RETURN false; END IF;
  SELECT * INTO prior FROM source WHERE id=source_id AND tenant_id=old_owner FOR UPDATE;
  IF old_owner IS NOT NULL AND NOT FOUND THEN RETURN false; END IF;
  IF old_owner IS NULL THEN
    INSERT INTO source(id,tenant_id,kind,status,title,content,evidence_metadata,operational) VALUES (source_id,new_owner,new_kind,new_status,new_title,new_content,new_metadata,new_operational)
      ON CONFLICT (id) DO NOTHING;
    IF NOT FOUND THEN RETURN false; END IF;
    replaced := true;
  ELSIF new_owner IS NULL THEN
    DELETE FROM source WHERE id=source_id AND tenant_id=old_owner;
    replaced := true;
  ELSE
    replaced := ROW(prior.tenant_id,prior.kind,prior.status,prior.title,prior.content,
      CASE WHEN prior.kind='document' THEN prior.evidence_metadata->'segments' ELSE prior.evidence_metadata END)
      IS DISTINCT FROM ROW(new_owner,new_kind,new_status,new_title,new_content,
      CASE WHEN new_kind='document' THEN new_metadata->'segments' ELSE new_metadata END);
    UPDATE source SET tenant_id=new_owner,kind=new_kind,status=new_status,title=new_title,content=new_content,
      evidence_metadata=new_metadata,operational=new_operational,
      updated_at=CASE WHEN replaced THEN clock_timestamp() ELSE prior.updated_at END WHERE id=source_id AND tenant_id=old_owner;
  END IF;
  IF replaced THEN
    UPDATE tenant SET document_generation=document_generation+1, epoch=epoch+1
      WHERE id=ANY(ARRAY[old_owner,new_owner]);
  END IF;
  RETURN true;
END $$;

CREATE FUNCTION source_timestamp(value timestamptz) RETURNS text
LANGUAGE sql STABLE SET search_path = authority_local, pg_catalog AS $$
  SELECT to_char(value AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

CREATE FUNCTION capture(scope bigint) RETURNS jsonb
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE a tenant%ROWTYPE;
BEGIN
  SELECT * INTO STRICT a FROM tenant WHERE id=scope FOR SHARE;
  RETURN jsonb_build_object('catalogGeneration',a.catalog_generation,'documentGeneration',a.document_generation,
    'epoch',a.epoch,'catalog',a.catalog,'documents',coalesce((
      SELECT jsonb_agg(jsonb_build_object('id',id,'businessId',tenant_id,'type',kind,'status',status,'title',title,
        'content',content,'metadata',evidence_metadata,'updatedAt',source_timestamp(updated_at)) ORDER BY id COLLATE "C")
        FROM source WHERE tenant_id=scope AND status<>'deleted'), '[]'));
END $$;

-- A new event and any rebound sequence serialize with eligibility checks.
CREATE FUNCTION register_turn(scope bigint, turn_id text, delivery_channel text, provider_account text,
  conversation_id text, event_id text, sequence bigint, reply_language text DEFAULT 'en') RETURNS boolean
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
BEGIN
  PERFORM lock_tenants(ARRAY[scope]);
  IF EXISTS (SELECT 1 FROM turn WHERE tenant_id=scope AND channel=delivery_channel AND account=provider_account
    AND conversation=conversation_id AND seq>=sequence) THEN RETURN false; END IF;
  INSERT INTO turn(id,tenant_id,channel,account,conversation,event,seq,language)
    VALUES (turn_id,scope,delivery_channel,provider_account,conversation_id,event_id,sequence,reply_language) ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- The trusted worker binds the immutable evidence generation before extraction.
CREATE FUNCTION begin_evidence(scope bigint, target text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE evidence jsonb;
BEGIN
  evidence := capture(scope);
  UPDATE turn SET evidence_epoch=(evidence->>'epoch')::bigint
    WHERE id=target AND tenant_id=scope AND status='running' AND evidence_epoch IS NULL AND expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM turn newer WHERE newer.tenant_id=turn.tenant_id AND newer.channel=turn.channel
        AND newer.account=turn.account AND newer.conversation=turn.conversation AND newer.seq>turn.seq);
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN evidence;
END $$;

-- Existing legacy digest framing is unchanged.
CREATE FUNCTION legacy_digest(result jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = authority_local, pg_catalog AS $$
  SELECT encode(sha256(convert_to((result->>'protocol')||E'\n'||
    octet_length(result->>'text')||':'||(result->>'text')||E'\n'||
    jsonb_array_length(result->'sources')||E'\n'||coalesce((
      SELECT string_agg(length(s->>'id')||':'||(s->>'id')||length(s->>'revision')||':'||(s->>'revision'), E'\n' ORDER BY ord)
      FROM jsonb_array_elements(result->'sources') WITH ORDINALITY AS pins(s,ord)),''),'UTF8')),'hex')
$$;

CREATE FUNCTION legacy_shape(e jsonb, lang text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = authority_local, pg_catalog AS $$
DECLARE unavailable text;
BEGIN
  IF jsonb_typeof(e) IS DISTINCT FROM 'object' OR (e-ARRAY['protocol','text','sources','completeRequiredFacts','independentlyVerified'])<>'{}' OR
    NOT (e ?& ARRAY['protocol','text','sources','completeRequiredFacts','independentlyVerified']) OR
    jsonb_typeof(e->'text') IS DISTINCT FROM 'string' OR length(btrim(e->>'text')) NOT BETWEEN 1 AND 6000 OR
    jsonb_typeof(e->'sources') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF e->>'protocol'='safe-unavailable-v1' THEN
    unavailable := CASE lower(split_part(lang,'-',1))
      WHEN 'sv' THEN 'Jag kan inte bekräfta de efterfrågade uppgifterna just nu.'
      WHEN 'de' THEN 'Ich kann die angefragten Angaben gerade nicht bestätigen.'
      WHEN 'es' THEN 'No puedo verificar los detalles solicitados en este momento.'
      WHEN 'fa' THEN 'در حال حاضر نمی‌توانم جزئیات درخواست‌شده را تأیید کنم.'
      WHEN 'ar' THEN 'لا أستطيع التحقق من التفاصيل المطلوبة الآن.'
      ELSE 'I can’t verify the requested details right now.' END;
    RETURN e->>'text'=unavailable AND e->'sources'='[]' AND e->'independentlyVerified'='false' AND e->'completeRequiredFacts'='false';
  END IF;
  RETURN coalesce(e->'independentlyVerified'='true' AND jsonb_array_length(e->'sources') BETWEEN 1 AND 10 AND
    ((e->>'protocol'='evidence-first-v2' AND e->'completeRequiredFacts'='true') OR
     (e->>'protocol'='evidence-first-partial-v1' AND e->'completeRequiredFacts'='false')) AND
    (SELECT count(*)=count(DISTINCT p->>'id') FROM jsonb_array_elements(e->'sources') p) AND
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(e->'sources') p WHERE jsonb_typeof(p) IS DISTINCT FROM 'object'
      OR coalesce(p->>'id','') !~ '^[A-Za-z0-9:_-]{1,160}$' OR coalesce(p->>'revision','') !~ '^[A-Za-z0-9:_-]{1,160}$'), false);
END $$;

-- Compare the typed wire frame structurally and hash its original UTF-8 bytes.
-- This avoids relying on PostgreSQL's JSON number formatting or object key ordering.
CREATE FUNCTION typed_frame(e jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = authority_local, pg_catalog AS $$
  SELECT jsonb_build_array(
    e->'protocol',
    '['||(e#>>'{binding,scope,businessId}')||','||(e#>'{binding,scope,channel}')::text||','||
      (e#>'{binding,scope,providerAccount}')::text||','||(e#>'{binding,scope,conversationId}')::text||']',
    e#>'{binding,turnId}',e#>'{binding,sequence}',e#>'{binding,eventId}',
    e->'independentlyVerified',e->'completeRequiredFacts',e->'text',
    CASE WHEN e->'configured'='null' THEN NULL ELSE jsonb_build_array(
      e#>'{configured,businessId}',e#>'{configured,serviceId}',e#>'{configured,scope}',e#>'{configured,attribute}',
      e#>'{configured,value}',e#>'{configured,currency}',e#>'{configured,revision}',e#>'{configured,catalogRevision}') END,
    (SELECT jsonb_agg(jsonb_build_array(p->'id',p->'revision') ORDER BY i)
      FROM jsonb_array_elements(e->'sources') WITH ORDINALITY AS pins(p,i)),
    jsonb_build_array(e#>'{inventory,revision}',e#>'{inventory,catalogRevision}',e#>'{inventory,generation}'),
    (SELECT jsonb_agg(jsonb_build_array(r->'identity',r->'state',r->'reason',r->'pins') ORDER BY i)
      FROM jsonb_array_elements(e->'coverage') WITH ORDINALITY AS coverage(r,i))
  )
$$;

-- Stored digest for the exact submitted JSON as secondary PostgreSQL tamper evidence.
-- Independent semantic verification remains with the existing trusted producer.
CREATE FUNCTION wire_seal(result jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = authority_local, pg_catalog AS $$
  SELECT encode(sha256(convert_to(result::text, 'UTF8')),'hex')
$$;
-- The verifier already uses the exact inherited source revision frame in JS.
-- Compare its JSON payload structurally to live authoritative records before hashing
-- the original bytes, so PostgreSQL and JavaScript need not serialize JSON alike.
CREATE FUNCTION validate_document_pins(scope bigint, envelope jsonb, frames jsonb) RETURNS boolean
LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE s source%ROWTYPE; frame text; authority jsonb; revision text; pin text; pins text[] := '{}';
BEGIN
  IF jsonb_typeof(frames) IS DISTINCT FROM 'object' OR EXISTS (
    SELECT 1 FROM source WHERE tenant_id=scope AND status NOT IN ('ready','deleted')
  ) OR (SELECT count(*) FROM source WHERE tenant_id=scope AND status='ready') NOT BETWEEN 1 AND 9
    OR (SELECT count(*) FROM jsonb_object_keys(frames)) <>
      (SELECT count(*) FROM source WHERE tenant_id=scope AND status='ready')
    OR (SELECT coalesce(sum(octet_length(content)),0) FROM source WHERE tenant_id=scope AND status='ready') > 48000
  THEN RETURN false; END IF;
  FOR s IN SELECT * FROM source WHERE tenant_id=scope AND status='ready' LOOP
    frame := frames->>s.id;
    authority := CASE WHEN s.kind='document'
      THEN jsonb_build_array(s.id,s.tenant_id,s.kind,s.status,s.title,s.content,s.evidence_metadata->'segments')
      ELSE jsonb_build_array(s.id,s.tenant_id,s.kind,s.status,s.title,s.content,source_timestamp(s.updated_at),s.evidence_metadata) END;
    IF frame IS NULL OR frame::jsonb IS DISTINCT FROM authority THEN RETURN false; END IF;
    revision := encode(sha256(convert_to(frame,'UTF8')),'hex');
    pin := '['||to_json(s.id)::text||','||to_json(revision)::text||']';
    pins := array_append(pins,pin);
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(envelope->'sources') p
      WHERE p->>'id'=s.id AND p->>'revision' IS DISTINCT FROM revision) THEN RETURN false; END IF;
  END LOOP;
  RETURN envelope#>>'{inventory,revision}'=encode(sha256(convert_to(
    '['||coalesce((SELECT string_agg(to_json(p)::text, ',' ORDER BY p COLLATE "C") FROM unnest(pins) p),'')||']','UTF8')),'hex');
END $$;

CREATE FUNCTION advance(scope bigint, turn_id text, action text, worker text, supported boolean,
  envelope jsonb DEFAULT NULL, expected_digest text DEFAULT NULL, captured_epoch bigint DEFAULT NULL, canonical_frame text DEFAULT NULL,
  source_frames jsonb DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
DECLARE a tenant%ROWTYPE; t turn%ROWTYPE; d delivery%ROWTYPE; typed boolean; fresh boolean;
BEGIN
  SELECT * INTO a FROM tenant WHERE id=scope FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO t FROM turn WHERE id=turn_id AND tenant_id=scope FOR UPDATE;
  IF NOT FOUND OR t.expires_at <= clock_timestamp() THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM turn newer WHERE newer.tenant_id=t.tenant_id AND newer.channel=t.channel AND
    newer.account=t.account AND newer.conversation=t.conversation AND newer.seq>t.seq) THEN RETURN false; END IF;
  IF action='accept' THEN
    IF t.status<>'running' OR expected_digest IS NULL OR expected_digest !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
    typed := coalesce(envelope->>'protocol'='configured-evidence-v1', false);
    IF typed THEN
      IF supported IS NOT TRUE OR captured_epoch IS DISTINCT FROM a.epoch OR t.evidence_epoch IS DISTINCT FROM a.epoch OR
        octet_length(envelope::text)>40000 OR canonical_frame IS NULL OR octet_length(canonical_frame)>40000 OR
        canonical_frame::jsonb IS DISTINCT FROM typed_frame(envelope) OR
        encode(sha256(convert_to(canonical_frame,'UTF8')),'hex') IS DISTINCT FROM expected_digest OR
        envelope#>'{inventory,generation}' IS DISTINCT FROM to_jsonb(a.epoch) OR
        envelope#>'{binding,scope,businessId}' IS DISTINCT FROM to_jsonb(scope) OR
        envelope#>>'{binding,scope,channel}' IS DISTINCT FROM t.channel OR
        envelope#>>'{binding,scope,providerAccount}' IS DISTINCT FROM t.account OR
        envelope#>>'{binding,scope,conversationId}' IS DISTINCT FROM t.conversation OR
        envelope#>>'{binding,turnId}' IS DISTINCT FROM t.id OR
        envelope#>>'{binding,eventId}' IS DISTINCT FROM t.event OR
        envelope#>'{binding,sequence}' IS DISTINCT FROM to_jsonb(t.seq) OR
        envelope->'independentlyVerified' IS DISTINCT FROM 'true'::jsonb OR
        jsonb_typeof(envelope->'text') IS DISTINCT FROM 'string' OR length(btrim(envelope->>'text')) NOT BETWEEN 1 AND 6000 OR
        jsonb_typeof(envelope->'completeRequiredFacts') IS DISTINCT FROM 'boolean' OR
        envelope#>>'{inventory,catalogRevision}' IS NULL OR envelope#>>'{inventory,catalogRevision}' !~ '^[a-f0-9]{64}$' OR
        NOT (envelope ? 'configured') OR jsonb_array_length(envelope->'coverage') IS DISTINCT FROM 2 OR
        coalesce(jsonb_array_length(envelope->'sources'),0) NOT BETWEEN 1 AND 9 OR
        NOT coalesce(validate_document_pins(scope,envelope,source_frames),false) OR
        ((envelope->'completeRequiredFacts'='true') IS DISTINCT FROM (envelope->'configured'<>'null')) OR
        EXISTS (
          SELECT 1 FROM jsonb_array_elements(envelope->'sources') pin
          WHERE NOT EXISTS (SELECT 1 FROM source s WHERE s.tenant_id=scope AND s.status='ready' AND s.id=pin->>'id')
        ) OR ((envelope->'configured'<>'null') AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(a.catalog) item
          WHERE item->>'id'=envelope#>>'{configured,serviceId}'
            AND envelope#>>'{configured,attribute}'='price' AND envelope#>>'{configured,scope}'='current_tenant_catalog'
            AND envelope#>>'{configured,revision}' ~ '^[a-f0-9]{64}$'
            AND envelope#>>'{configured,catalogRevision}'=envelope#>>'{inventory,catalogRevision}'
            AND item->'active' IS DISTINCT FROM 'false'::jsonb
            AND item->'price'=envelope#>'{configured,value}' AND item->'currency'=envelope#>'{configured,currency}'
            AND envelope#>'{configured,businessId}'=to_jsonb(scope)
        )) THEN RETURN false; END IF;
    ELSIF NOT legacy_shape(envelope,t.language)
      OR legacy_digest(envelope) IS DISTINCT FROM expected_digest THEN RETURN false;
    END IF;
    UPDATE turn SET status='verified',result=envelope,digest=expected_digest,seal=wire_seal(envelope),
      result_epoch=CASE WHEN typed THEN a.epoch END WHERE id=t.id;
    RETURN true;
  END IF;
  IF t.result IS NULL OR t.seal IS DISTINCT FROM wire_seal(t.result) OR
    coalesce(t.result->>'protocol','') NOT IN ('configured-evidence-v1','evidence-first-v2','evidence-first-partial-v1','safe-unavailable-v1')
    THEN RETURN false;
  END IF;
  typed := t.result->>'protocol'='configured-evidence-v1';
  IF typed AND supported IS NOT TRUE THEN RETURN false; END IF;
  fresh := NOT typed OR t.result_epoch=a.epoch;
  IF action='finalize' AND t.status='verified' AND fresh THEN
    INSERT INTO delivery(id,turn_id,text) VALUES ('final:'||t.id,t.id,t.result->>'text');
    UPDATE turn SET status='finalized' WHERE id=t.id;
    RETURN true;
  END IF;
  SELECT * INTO d FROM delivery WHERE delivery.turn_id=t.id FOR UPDATE;
  IF action='withdraw' AND typed AND NOT fresh AND t.withdrawn IS NULL AND
    (t.status='verified' OR (d.status='pending' AND d.attempts=0 AND d.text=t.result->>'text')) AND
    envelope->>'protocol'='safe-unavailable-v1' AND legacy_shape(envelope,t.language) AND legacy_digest(envelope)=expected_digest THEN
    UPDATE turn SET withdrawn=jsonb_build_object('result',t.result,'digest',t.digest),result=envelope,
      digest=expected_digest,seal=wire_seal(envelope),result_epoch=NULL WHERE id=t.id;
    UPDATE delivery SET text=envelope->>'text' WHERE id=d.id;
    RETURN true;
  END IF;
  IF action='claim' AND fresh AND t.status='finalized' AND d.status='pending' AND d.attempts=0 AND
    d.text=t.result->>'text' AND nullif(worker,'') IS NOT NULL THEN
    UPDATE delivery SET status='claimed',owner=worker,attempts=1 WHERE id=d.id;
    RETURN true;
  END IF;
  IF action='native' AND fresh AND t.status='finalized' AND d.status='claimed' AND d.owner=worker AND
    d.text=t.result->>'text' AND NOT d.dispatch_authorized THEN
    UPDATE delivery SET dispatch_authorized=true WHERE id=d.id;
    RETURN true;
  END IF;
  RETURN false;
END $$;

-- Receipt settlement is factual. It does not read or grant current publication authority.
CREATE FUNCTION settle(scope bigint, target text, worker text, outcome text, provider_receipt text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SET search_path = authority_local, pg_catalog AS $$
BEGIN
  IF (outcome='sent' AND nullif(provider_receipt,'') IS NULL) OR outcome NOT IN ('sent','uncertain','unsent') THEN RETURN false; END IF;
  UPDATE delivery SET status=outcome,receipt=provider_receipt WHERE id=target AND owner=worker AND
    (status='claimed' OR (status='uncertain' AND outcome='sent')) AND
    (dispatch_authorized OR outcome='unsent') AND
    EXISTS (SELECT 1 FROM turn WHERE turn.id=delivery.turn_id AND tenant_id=scope);
  IF FOUND THEN RETURN true; END IF;
  RETURN outcome='sent' AND EXISTS (SELECT 1 FROM delivery d JOIN turn t ON t.id=d.turn_id AND t.tenant_id=scope
    WHERE d.id=target AND d.owner=worker AND d.status='sent' AND d.receipt=provider_receipt);
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA authority_local FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA authority_local FROM PUBLIC;
COMMIT;
