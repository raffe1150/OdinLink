/** Offline excerpt of the archived diagnostic. Only exact saved vectors are replayed. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KnowledgeService, SupabaseKnowledgeStorage } from '../../../../knowledge';
import { DisposableSourceIndexDatabase, indexSqlLiteral as lit } from '../../../../tests/helpers/disposable-source-index-db';
import { SourceIndexCoordinator, SupabaseSourceIndexRepository } from '../../../../src/knowledge/documents/indexing';
import { OPENAI_KNOWLEDGE_EMBEDDING_IDENTITY as identity } from '../../../../src/knowledge/embedding-backfill';
import { compatibleQuery, type IndexCoverage } from '../../../../src/knowledge/persistent-search';

type Chunk = { chunk_index: number; content: string; metadata: Record<string, unknown> };
type CapturedChunk = Chunk & {
  embedding_provider: string; embedding_model: string; embedding_dimensions: number; embedding_version: number;
  embedding: number[];
};
type Captures = {
  sourceBindings: { alias: string; databaseId: string; content: string; metadata: Record<string, unknown>; chunks: Chunk[] }[];
  indexReadiness: { vectorOrigin: string };
  semanticStatus: { coverage: IndexCoverage };
  databaseCalls: { name: string; args: { p_identity: typeof identity; p_business_id: number; p_source_id: string; p_chunks: CapturedChunk[] } }[];
};
type Prepared = { sources: { id: string; title: string; content: string; metadata: Record<string, unknown> }[] };
const data = (path: string) => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
export async function prepareDatabase(record: Record<string, unknown>) {
  const started = performance.now();
  const saved: Captures = data('aen-accuracy-first-acceptance-20261025/A-en.result.json');
  const prepared: Prepared = data('multilingual-acceptance-preparation-20261024/prepared-gate-final.json');
  const completions = saved.databaseCalls.filter(call => call.name === 'complete_knowledge_source_index_v1').map(call => call.args);
  assert.equal(saved.indexReadiness.vectorOrigin, 'guarded dedicated OpenAI requests');
  assert.deepEqual(completions.map(call => call.p_chunks.length), [5, 1]);
  for (const call of completions) {
    assert.deepEqual(call.p_identity, identity);
    assert.equal(call.p_business_id, 77);
    for (const chunk of call.p_chunks) {
      assert.equal(chunk.embedding_provider, identity.provider);
      assert.equal(chunk.embedding_model, identity.model);
      assert.equal(chunk.embedding_dimensions, identity.dimensions);
      assert.equal(chunk.embedding_version, identity.version);
      assert.ok(compatibleQuery({ ...identity, values: chunk.embedding }));
    }
  }
  const target = completions[0].p_chunks[2];
  assert.ok(target.content.includes('Mat får inte förtäras i behandlings- eller arbetsrummen, men enklare mellanmål är tillåtna i väntrummet.'));
  const db = new DisposableSourceIndexDatabase(['20261024161901_persistent_knowledge_search_snapshot.sql']);
  const storage = new SupabaseKnowledgeStorage(db.client);
  let replays = 0;
  const replayProvider = { embedDocuments: async (texts: string[]) => {
    const captured = completions.find(c => JSON.stringify(c.p_chunks.map(chunk => chunk.content)) === JSON.stringify(texts));
    assert.ok(captured, 'No unmatched source/vector adoption');
    replays++;
    return captured.p_chunks.map(chunk => ({ ...identity, values: structuredClone(chunk.embedding) }));
  } };
  const coordinator = new SourceIndexCoordinator(new SupabaseSourceIndexRepository(db.client), replayProvider, identity, {
    allowedBusinessIds: [77], maxSources: 2, maxRequests: 2, maxInputChars: 200000, maxInputBytes: 800000,
  });
  try {
    for (const source of saved.sourceBindings) {
      const original = prepared.sources.find(item => item.id === source.alias);
      assert.ok(original);
      assert.equal(original.content, source.content);
      assert.deepEqual(original.metadata, source.metadata);
      db.sql(`INSERT INTO public.knowledge_sources(id,business_id,type,title,status,content,metadata) VALUES(${lit(source.databaseId)},77,'document',${lit(original.title)},'ready',${lit(source.content)},${lit(source.metadata)});
        SELECT public.replace_knowledge_chunks(77,${lit(source.databaseId)},${lit(source.chunks)});`);
      const inventory = JSON.parse(db.sql(`SELECT jsonb_agg(jsonb_build_object('chunk_index',chunk_index,'content',content,'metadata',metadata) ORDER BY chunk_index) FROM public.knowledge_chunks WHERE business_id=77 AND source_id=${lit(source.databaseId)};`));
      assert.deepEqual(inventory, source.chunks.map(chunk => ({ chunk_index: chunk.chunk_index, content: chunk.content, metadata: chunk.metadata })));
      assert.equal((await coordinator.indexSource({ businessId: 77, sourceId: source.databaseId })).status, 'ready');
    }
    assert.equal(replays, 2);
    const query = { businessId: 77, embeddings: [], limit: 5, minSimilarity: .55, excludedChunks: [] };
    const before = (await storage.persistentSemanticSearch(query)).coverage;
    assert.equal(before.complete, true);
    assert.equal(before.sources.reduce((n, source) => n + source.compatibleChunks, 0), 6);
    db.restart();
    const service = new KnowledgeService(storage, storage, undefined, true);
    const after = (await storage.persistentSemanticSearch(query)).coverage;
    assert.deepEqual(after, before);
    assert.equal(await service.validateSemanticCoverage(77, after), true);
    assert.equal(await service.validateSemanticCoverage(77, saved.semanticStatus.coverage), false, 'New chunk identities require fresh proofs');
    const question = 'May visitors nibble before being called?';
    const lexical = await service.search(77, question, 5);
    assert.equal(lexical.length, 0);
    assert.ok(!lexical.some(match => match.text === target.content));
    const foreign = (await storage.persistentSemanticSearch({ ...query, businessId: 88 })).coverage;
    assert.equal(foreign.sourceCount, 0);
    assert.equal(foreign.complete, false);
    record.preparation = {
      savedRealVectorReplayBatches: [5, 1], newDocumentEmbeddingRequests: 0, readinessBeforeRestart: before,
      readinessAfterRestart: after, lexical: { question, limit: 5, matches: lexical, targetRecovered: false },
      foreignTenant88Sources: 0, wallMs: performance.now() - started,
    };
    coordinator.stop();
    return { db, storage, coverage: after, close: () => db.close() };
  } catch (error) {
    coordinator.stop();
    db.close();
    throw error;
  }
}
