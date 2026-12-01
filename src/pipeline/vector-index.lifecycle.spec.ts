/**
 * 真实 Elasticsearch 集成测试（默认跳过）。
 *
 * 启动单节点 ES 后运行：
 *   ES_E2E=1 pnpm test -- --runInBand src/pipeline/vector-index.lifecycle.spec.ts
 *
 * 覆盖：别名初始化、增量同步、先写后删、蓝绿切换、回滚、旧索引迁移。
 * 用 standard analyzer 以兼容没有安装 IK 的本地 ES 镜像；生产默认 ik。
 */
import { Client } from '@elastic/elasticsearch';
import { ConfigService } from '@nestjs/config';
import { VectorIndexService } from './vector-index.service';
import type { DocumentChunk } from './types/pipeline.types';

const describeIf = process.env.ES_E2E === '1' ? describe : describe.skip;
const dims = 8;
const suffix = `${process.pid}_${Date.now()}`;
const alias = `kh_chunk_e2e_${suffix}`;
const legacyAlias = `kh_chunk_e2e_legacy_${suffix}`;

function configFor(indexAlias: string): ConfigService {
  const values: Record<string, string> = {
    ELASTICSEARCH_ENABLED: 'true',
    ELASTICSEARCH_NODE: process.env.ELASTICSEARCH_NODE ?? 'http://127.0.0.1:9200',
    EMBEDDING_DIMENSION: String(dims),
    RAG_INDEX_ALIAS: indexAlias,
    RAG_ES_ANALYZER: 'standard',
    RAG_ES_SEARCH_ANALYZER: 'standard',
  };
  return {
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

function chunk(
  documentId: string,
  id: string,
  content: string,
  embedding: number[],
  index = 0,
  total = 1,
): DocumentChunk {
  return {
    chunkId: id,
    documentId,
    documentTitle: '差旅制度',
    content,
    contentHash: `${content.length}_${content.slice(0, 8)}`,
    heading: '差旅',
    chunkIndex: index,
    totalChunks: total,
    categoryId: null,
    authorId: 'author-1',
    teamId: null,
    isPublic: true,
    docStatus: 2,
    publishTime: '2026-11-01T00:00:00.000Z',
    embedding,
  };
}

const vectorA = [1, 0, 0, 0, 0, 0, 0, 0];
const vectorB = [0, 1, 0, 0, 0, 0, 0, 0];
const vectorC = [0.9, 0.1, 0, 0, 0, 0, 0, 0];

describeIf('VectorIndexService lifecycle (integration)', () => {
  const es = new Client({
    node: process.env.ELASTICSEARCH_NODE ?? 'http://127.0.0.1:9200',
  });

  async function clean() {
    await es.indices
      .delete({ index: `${alias}_v*`, allow_no_indices: true })
      .catch(() => undefined);
    await es.indices
      .delete({ index: legacyAlias, allow_no_indices: true })
      .catch(() => undefined);
    await es.indices
      .delete({ index: `${legacyAlias}_v*`, allow_no_indices: true })
      .catch(() => undefined);
  }

  beforeAll(async () => {
    await clean();
    const health = await es.cluster.health();
    expect(['yellow', 'green']).toContain(health.status);
  }, 60000);

  afterAll(async () => {
    await clean();
    await es.close();
  });

  it('creates alias, syncs incrementally and swaps versions atomically', async () => {
    const service = new VectorIndexService(configFor(alias));
    await service.onModuleInit();

    const initial = await service.getLifecycle();
    expect(initial.alias).toBe(alias);
    expect(initial.readIndices).toEqual([`${alias}_v1`]);
    expect(initial.chunkCount).toBe(0);

    const a = chunk('doc-1', 'chunk-a', '差旅报销制度 差旅费标准', vectorA, 0, 2);
    const b = chunk('doc-1', 'chunk-b', '发票抬头必须是公司名称', vectorB, 1, 2);
    const firstSync = await service.syncChunks(
      'doc-1',
      [a, b],
      new Set([a.chunkId, b.chunkId]),
    );
    expect(firstSync.written).toBe(2);

    const keyword = await service.keywordSearch('差旅报销', 5);
    expect(keyword.length).toBeGreaterThan(0);
    expect(keyword[0].documentId).toBe('doc-1');

    const knn = await service.knnSearch(vectorA, 2);
    expect(knn[0].chunkId).toBe('chunk-a');

    const hashes = await service.getChunkHashes('doc-1');
    expect(hashes.get('chunk-a')).toBe('12_差旅报销制度 差');
    expect(hashes.size).toBe(2);

    // 只重新 embedding 变化的 chunk-a；chunk-b 复用旧向量
    const a2 = chunk(
      'doc-1',
      'chunk-a',
      '差旅报销制度 新政策 住宿上限提高',
      vectorC,
      0,
      2,
    );
    const secondSync = await service.syncChunks(
      'doc-1',
      [a2, b],
      new Set([a2.chunkId]),
    );
    expect(secondSync.written).toBe(1);
    expect(secondSync.reused).toBe(1);
    expect(secondSync.deleted).toBe(0);

    const updated = await service.keywordSearch('住宿上限', 5);
    expect(updated[0].content).toContain('住宿上限');

    // 删除已经不存在于新版本的块
    const thirdSync = await service.syncChunks(
      'doc-1',
      [a2],
      new Set<string>(),
    );
    expect(thirdSync.deleted).toBe(1);
    expect((await service.getChunkHashes('doc-1')).size).toBe(1);

    // 蓝绿：新版本写入不污染当前读别名
    const v2 = await service.createVersion('v2');
    const overseas = chunk(
      'doc-1',
      'chunk-a',
      '境外出行 审批流程 需提前报备',
      vectorC,
    );
    await service.indexChunksTo(v2, [overseas]);
    expect(await service.keywordSearch('境外出行', 5)).toEqual([]);
    expect((await service.getLifecycle()).readIndices).toEqual([`${alias}_v1`]);

    const previous = await service.swapAlias(v2);
    expect(previous).toEqual([`${alias}_v1`]);
    const swapped = await service.keywordSearch('境外出行', 5);
    expect(swapped[0].content).toContain('境外出行');

    // 回滚到 v1，v2 仍保留
    await service.rollbackAlias(`${alias}_v1`);
    expect(await service.keywordSearch('境外出行', 5)).toEqual([]);
    expect((await service.keywordSearch('住宿上限', 5))[0].content).toContain(
      '住宿上限',
    );

    // 当前读索引不能删除，历史版本可以
    await expect(service.deleteVersion(`${alias}_v1`)).rejects.toThrow(
      '拒绝删除当前读索引',
    );
    await service.deleteVersion(v2);
    const versions = (await service.getLifecycle()).versions;
    expect(versions.map((item) => item.index)).toEqual([`${alias}_v1`]);

    // 直接 indexChunks 也必须走别名写入
    const direct = chunk('doc-2', 'chunk-direct', '直接写入别名', vectorA);
    await service.indexChunks([direct]);
    expect((await service.getChunkHashes('doc-2')).get('chunk-direct')).toBe(
      '6_直接写入别名',
    );
    await service.deleteByDocId('doc-2');

    await service.onModuleDestroy();
  }, 120000);

  it('migrates legacy single index to versioned index + alias', async () => {
    await es.indices.create({
      index: legacyAlias,
      mappings: {
        properties: {
          chunk_id: { type: 'keyword' },
          document_id: { type: 'keyword' },
          document_title: { type: 'text' },
          content: { type: 'text' },
        },
      },
    });
    await es.index({
      index: legacyAlias,
      id: 'legacy-chunk',
      document: {
        chunk_id: 'legacy-chunk',
        document_id: 'legacy-doc',
        document_title: '旧制度',
        content: 'legacy migration content',
      },
      refresh: true,
    });

    const service = new VectorIndexService(configFor(legacyAlias));
    await service.onModuleInit();

    const lifecycle = await service.getLifecycle();
    expect(lifecycle.readIndices).toEqual([`${legacyAlias}_v1`]);
    const hits = await service.keywordSearch('legacy migration', 5);
    expect(hits).toHaveLength(1);
    expect(hits[0].documentId).toBe('legacy-doc');

    await service.onModuleDestroy();
  }, 60000);
});
