import { Client } from '@elastic/elasticsearch';
import type { estypes } from '@elastic/elasticsearch';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChunkHit, DocumentChunk } from './types/pipeline.types';
import {
  ES_CHUNK_VISIBILITY_FIELDS,
  esVisibilityFilter,
  wrapEsQuery,
  type DocumentAccessScope,
} from '../document/document-access';

/** RAG 分块索引读写别名（物理索引按版本滚动） */
export const DEFAULT_CHUNK_ALIAS = 'kh_chunk';
const INITIAL_VERSION = 'v1';

export type ChunkIndexLifecycle = {
  alias: string;
  readIndices: string[];
  chunkCount: number;
  embeddingDims: number;
  versions: Array<{ index: string; docs: number; isReadTarget: boolean }>;
};

/**
 * 向量索引存储（蓝绿索引生命周期 + 增量写入）
 *
 * <p>物理索引命名 {@code kh_chunk_v*}，读写统一走别名 {@code kh_chunk}。</p>
 *
 * <p>职责：</p>
 * - 启动时确保别名存在；旧版单索引自动迁移到 v1
 * - 按 document_id 做增量同步：只重新 embedding 内容变化的块，先写新块再删旧块
 * - 支持重建到新版本索引，完成后原子切换别名；失败不回滚当前读流量
 * - bulk 写入带 embedding 的 chunk，供 kNN / 混合检索
 */
@Injectable()
export class VectorIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VectorIndexService.name);
  private es: Client | null = null;
  private readonly esEnabled: boolean;
  private readonly embeddingDims: number;
  private readonly alias: string;
  private readonly analyzer: string;
  private readonly searchAnalyzer: string;

  constructor(private readonly config: ConfigService) {
    this.esEnabled =
      this.config.get<string>('ELASTICSEARCH_ENABLED', 'true') !== 'false';
    this.embeddingDims = Number(config.get('EMBEDDING_DIMENSION', 1024));
    this.alias = config.get<string>(
      'RAG_INDEX_ALIAS',
      DEFAULT_CHUNK_ALIAS,
    );
    this.analyzer = config.get<string>('RAG_ES_ANALYZER', 'ik_max_word');
    this.searchAnalyzer = config.get<string>(
      'RAG_ES_SEARCH_ANALYZER',
      'ik_smart',
    );
  }

  async onModuleInit() {
    if (!this.esEnabled) {
      this.logger.warn('Elasticsearch 已禁用，RAG 向量索引将跳过写入');
      return;
    }

    const node = this.config.get(
      'ELASTICSEARCH_NODE',
      'http://localhost:9200',
    );
    this.es = new Client({ node });
    try {
      const health = await this.es.cluster.health();
      this.logger.log(
        `VectorIndex ES 已连接：${node}, status=${health.status}, alias=${this.alias}`,
      );
      await this.ensureIndexTopology();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Elasticsearch 不可用，RAG 向量写入将跳过：${message}`);
      this.es = null;
    }
  }

  async onModuleDestroy() {
    await this.es?.close();
  }

  /** 当前别名、版本索引与块数，供管理接口观测。 */
  async getLifecycle(): Promise<ChunkIndexLifecycle> {
    if (!this.es) {
      return {
        alias: this.alias,
        readIndices: [],
        chunkCount: 0,
        embeddingDims: this.embeddingDims,
        versions: [],
      };
    }

    const readIndices = await this.resolveAliasIndices();
    const count = readIndices.length
      ? await this.es.count({ index: this.alias })
      : { count: 0 };
    const versions = await this.catVersions();
    return {
      alias: this.alias,
      readIndices,
      chunkCount: count.count,
      embeddingDims: this.embeddingDims,
      versions: versions.map((row) => ({
        index: row.index,
        docs: row.docs,
        isReadTarget: readIndices.includes(row.index),
      })),
    };
  }

  /**
   * 创建新版本物理索引（不切换别名）。
   * 重建完成后由 {@link swapAlias} 原子接管读流量。
   */
  async createVersion(version?: string): Promise<string> {
    const es = this.requireClient();
    const suffix =
      version ||
      new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 17);
    const index = this.physicalName(suffix);
    if (await es.indices.exists({ index })) {
      throw new Error(`索引已存在：${index}`);
    }
    await this.createPhysicalIndex(index);
    this.logger.log(`已创建新版本索引：${index}`);
    return index;
  }

  /**
   * 原子切换读写别名到新索引。
   * @returns 切换前的读索引列表（用于回滚）
   */
  async swapAlias(newIndex: string): Promise<string[]> {
    const es = this.requireClient();
    if (!newIndex.startsWith(`${this.alias}_v`)) {
      throw new Error(`拒绝切换：${newIndex} 不是 ${this.alias}_v* 版本索引`);
    }
    if (!(await es.indices.exists({ index: newIndex }))) {
      throw new Error(`索引不存在：${newIndex}`);
    }

    const current = await this.resolveAliasIndices();
    if (current.length === 1 && current[0] === newIndex) {
      this.logger.log(`别名已指向 ${newIndex}，跳过切换`);
      return current;
    }

    const actions = [
      ...current.map((index) => ({
        remove: { index, alias: this.alias },
      })),
      { add: { index: newIndex, alias: this.alias } },
    ];
    await es.indices.updateAliases({ actions });
    this.logger.log(
      `索引别名已切换：${this.alias} ${current.join(',') || '(none)'} -> ${newIndex}`,
    );
    return current;
  }

  /** 回滚到指定版本索引（等价于再次原子切换）。 */
  async rollbackAlias(targetIndex: string): Promise<string[]> {
    this.logger.warn(`索引回滚：${this.alias} -> ${targetIndex}`);
    return this.swapAlias(targetIndex);
  }

  /** 删除不再被别名引用的历史版本。 */
  async deleteVersion(index: string): Promise<void> {
    const es = this.requireClient();
    if (!index.startsWith(`${this.alias}_v`)) {
      throw new Error(`拒绝删除：${index} 不是 ${this.alias}_v* 版本索引`);
    }
    const current = await this.resolveAliasIndices();
    if (current.includes(index)) {
      throw new Error(`拒绝删除当前读索引：${index}`);
    }
    await es.indices.delete({ index });
    this.logger.log(`已删除历史索引：${index}`);
  }

  /** 已发布文档只改公开/团队时，批量改 chunk 可见性，不必重算向量 */
  async updateVisibility(
    documentId: string,
    vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
  ) {
    if (!this.es) {
      this.logger.warn(
        `跳过向量可见性更新（ES 不可用）：documentId=${documentId}`,
      );
      return;
    }
    try {
      const result = await this.es.updateByQuery({
        index: this.alias,
        refresh: true,
        query: { term: { document_id: documentId } },
        script: {
          source:
            'ctx._source.is_public = params.is_public; ctx._source.team_id = params.team_id; ctx._source.author_id = params.author_id;',
          params: {
            is_public: vis.isPublic,
            team_id: vis.teamId,
            author_id: vis.authorId,
          },
        },
      });
      this.logger.log(
        `向量块可见性已更新：documentId=${documentId}, updated=${result.updated ?? 0}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `向量块可见性更新失败：documentId=${documentId}, ${message}`,
      );
    }
  }

  /** 删除某文档全部向量块（下架 / 正文清空时调用）。 */
  async deleteByDocId(documentId: string) {
    if (!this.es) {
      this.logger.warn(
        `跳过删除向量块（ES 不可用）：documentId=${documentId}`,
      );
      return;
    }

    try {
      await this.es.deleteByQuery({
        index: this.alias,
        query: {
          term: { document_id: documentId },
        },
        refresh: true,
      });
      this.logger.log(`已从 ES 删除文档向量块：documentId=${documentId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.isNotFound(error)) {
        return;
      }
      this.logger.error(
        `ES 删除文档块失败：documentId=${documentId}, error=${message}`,
      );
    }
  }

  /**
   * 读取某文档当前已索引块的 content_hash。
   * 增量索引只对 hash 变化 / 新增的块调用 embedding。
   */
  async getChunkHashes(documentId: string): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    if (!this.es) return hashes;
    try {
      const response = await this.es.search({
        index: this.alias,
        size: 10000,
        query: { term: { document_id: documentId } },
        _source: ['chunk_id', 'content_hash'],
      });
      for (const hit of response.hits.hits) {
        const src = (hit._source ?? {}) as Record<string, unknown>;
        const chunkId =
          typeof src.chunk_id === 'string'
            ? src.chunk_id
            : String(hit._id ?? '');
        const hash =
          typeof src.content_hash === 'string' ? src.content_hash : '';
        if (chunkId) hashes.set(chunkId, hash);
      }
      return hashes;
    } catch (error) {
      if (this.isNotFound(error)) return hashes;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `读取 chunk hash 失败，本次按全量重建：documentId=${documentId}, ${message}`,
      );
      return hashes;
    }
  }

  /**
   * 按文档增量同步：
   * 1. 变化 / 新增块带 embedding 写入
   * 2. 未变化块只更新元数据，不重算向量
   * 3. 全部写入成功后再删掉已不存在的旧块，避免「先删后写」的空窗
   */
  async syncChunks(
    documentId: string,
    chunks: DocumentChunk[],
    embeddedChunkIds: Set<string>,
  ): Promise<{ written: number; reused: number; deleted: number }> {
    if (!chunks.length) {
      await this.deleteByDocId(documentId);
      return { written: 0, reused: 0, deleted: 0 };
    }
    if (!this.es) {
      this.logger.warn(
        `跳过向量索引同步（ES 不可用）：documentId=${documentId}, chunks=${chunks.length}`,
      );
      return { written: 0, reused: 0, deleted: 0 };
    }
    await this.ensureAliasReady();

    const operations = chunks.flatMap((chunk) => {
      if (embeddedChunkIds.has(chunk.chunkId)) {
        return [
          { index: { _index: this.alias, _id: chunk.chunkId } },
          this.buildDocMap(chunk),
        ];
      }
      return [
        { update: { _index: this.alias, _id: chunk.chunkId } },
        { doc: this.buildMetadataMap(chunk) },
      ];
    });

    const response = await this.es.bulk({ refresh: true, operations });
    if (response.errors) {
      const failed = response.items
        .filter((item) => item.index?.error || item.update?.error)
        .map(
          (item) =>
            `${item.index?._id ?? item.update?._id}: ${
              item.index?.error?.reason ??
              item.update?.error?.reason ??
              'unknown'
            }`,
        );
      this.logger.error(`ES 批量同步部分失败：${failed.join(', ')}`);
      throw new Error(`ES 批量同步部分失败：${failed.length} 条`);
    }

    const keepIds = chunks.map((chunk) => chunk.chunkId);
    const deleted = await this.deleteChunksNotIn(documentId, keepIds);
    const reused = chunks.length - embeddedChunkIds.size;
    this.logger.log(
      `向量块增量同步完成：documentId=${documentId}, written=${embeddedChunkIds.size}, reused=${reused}, deleted=${deleted}`,
    );
    return { written: embeddedChunkIds.size, reused, deleted };
  }

  /** bulk 写入 / 覆盖 chunk（_id = chunkId），不做删除。 */
  async indexChunks(chunks: DocumentChunk[]) {
    await this.writeChunks(this.alias, chunks);
  }

  /** 重建时写入指定物理索引，不经过当前读别名。 */
  async indexChunksTo(index: string, chunks: DocumentChunk[]) {
    if (!index.startsWith(`${this.alias}_v`)) {
      throw new Error(`拒绝写入：${index} 不是 ${this.alias}_v* 版本索引`);
    }
    await this.writeChunks(index, chunks);
  }

  private async writeChunks(index: string, chunks: DocumentChunk[]) {
    if (!chunks.length) return;
    if (!this.es) {
      this.logger.warn(
        `跳过向量索引写入（ES 不可用）：chunks=${chunks.length}`,
      );
      return;
    }
    await this.ensureAliasReady();

    const operations = chunks.flatMap((chunk) => [
      { index: { _index: index, _id: chunk.chunkId } },
      this.buildDocMap(chunk),
    ]);
    const response = await this.es.bulk({ refresh: true, operations });
    if (response.errors) {
      const failed = response.items
        .filter((item) => item.index?.error)
        .map(
          (item) =>
            `${item.index?._id}: ${item.index?.error?.reason ?? 'unknown'}`,
        );
      this.logger.error(`ES 批量索引部分失败：${failed.join(', ')}`);
      throw new Error(`ES 批量索引部分失败：${failed.length} 条`);
    }
    this.logger.log(`ES 批量索引成功：${chunks.length} chunks → ${index}`);
  }

  /**
   * BM25 关键词检索（content + document_title）。
   * ES 不可用时返回 []。
   */
  async keywordSearch(
    query: string,
    topK = 20,
    scope?: DocumentAccessScope,
  ): Promise<ChunkHit[]> {
    if (!this.es) {
      this.logger.warn('跳过关键词检索（ES 不可用）');
      return [];
    }
    const trimmed = query.trim();
    if (!trimmed) return [];

    const k = this.clampTopK(topK);
    const vis = scope
      ? esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)
      : null;
    try {
      const response = await this.es.search({
        index: this.alias,
        size: k,
        query: wrapEsQuery(
          {
            multi_match: {
              query: trimmed,
              fields: ['document_title^2', 'content'],
              analyzer: this.searchAnalyzer,
            },
          },
          vis,
        ) as estypes.QueryDslQueryContainer,
        _source: [
          'chunk_id',
          'document_id',
          'document_title',
          'content',
          'heading',
        ],
      });
      return this.mapHits(response.hits.hits);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`关键词检索失败：${message}`);
      return [];
    }
  }

  /**
   * kNN 检索知识块（cosine）。
   * ES 不可用或索引为空时返回 []。
   */
  async knnSearch(
    queryVector: number[],
    topK = 20,
    scope?: DocumentAccessScope,
  ): Promise<ChunkHit[]> {
    if (!this.es) {
      this.logger.warn('跳过向量检索（ES 不可用）');
      return [];
    }
    if (!queryVector.length) return [];

    const k = this.clampTopK(topK);
    const vis = scope
      ? esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)
      : null;
    try {
      const knn: estypes.KnnSearch = {
        field: 'embedding',
        query_vector: queryVector,
        k,
        num_candidates: Math.max(k * 10, 50),
      };
      if (vis) knn.filter = vis as estypes.QueryDslQueryContainer;
      const response = await this.es.search({
        index: this.alias,
        size: k,
        knn,
        _source: [
          'chunk_id',
          'document_id',
          'document_title',
          'content',
          'heading',
        ],
      });
      return this.mapHits(response.hits.hits);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`向量检索失败：${message}`);
      return [];
    }
  }

  /**
   * 混合检索粗排：关键词 + 向量并行召回，再按 chunkId 做 RRF 融合。
   * 嵌入失败或未传入时只走关键词。
   */
  async searchHybrid(params: {
    query: string;
    queryVector?: number[] | null;
    hybridTopK?: number;
    rrfC?: number;
    scope?: DocumentAccessScope;
  }): Promise<ChunkHit[]> {
    const hybridTopK = this.clampTopK(params.hybridTopK ?? 20);
    const rrfC = params.rrfC && params.rrfC > 0 ? params.rrfC : 60;

    const [keywordHits, vectorHits] = await Promise.all([
      this.keywordSearch(params.query, hybridTopK, params.scope),
      params.queryVector?.length
        ? this.knnSearch(params.queryVector, hybridTopK, params.scope)
        : Promise.resolve([] as ChunkHit[]),
    ]);

    const fused = this.rrfFuse(keywordHits, vectorHits, rrfC);
    this.logger.log(
      `混合检索 RRF：keyword=${keywordHits.length}, vector=${vectorHits.length}, fused=${fused.length}`,
    );
    return fused;
  }

  private clampTopK(topK: number): number {
    return Math.min(Math.max(topK, 1), 50);
  }

  private mapHits(
    hits: Array<{
      _id?: string;
      _score?: number | null;
      _source?: unknown;
    }>,
  ): ChunkHit[] {
    return hits.map((hit) => {
      const src = (hit._source ?? {}) as Record<string, unknown>;
      return {
        chunkId: String(src.chunk_id ?? hit._id),
        documentId: String(src.document_id ?? ''),
        documentTitle: String(src.document_title ?? ''),
        content: String(src.content ?? ''),
        heading: (src.heading as string | null) ?? null,
        score: hit._score ?? 0,
      };
    });
  }

  /**
   * Reciprocal Rank Fusion：score(d) = Σ 1 / (C + rank_r(d))
   * 两路各自按原始得分排序后再算排名。
   */
  private rrfFuse(
    keywordHits: ChunkHit[],
    vectorHits: ChunkHit[],
    rrfC: number,
  ): ChunkHit[] {
    const fused = new Map<string, ChunkHit>();

    const addChannel = (
      hits: ChunkHit[],
      channel: 'keyword' | 'vector',
    ) => {
      const sorted = [...hits].sort((a, b) => b.score - a.score);
      sorted.forEach((hit, rank) => {
        const rrf = 1 / (rrfC + rank + 1);
        const existing = fused.get(hit.chunkId);
        if (!existing) {
          fused.set(hit.chunkId, {
            ...hit,
            score: rrf,
            bm25Score: channel === 'keyword' ? hit.score : 0,
            vectorScore: channel === 'vector' ? hit.score : 0,
          });
          return;
        }
        existing.score += rrf;
        if (channel === 'keyword') existing.bm25Score = hit.score;
        if (channel === 'vector') existing.vectorScore = hit.score;
      });
    };

    addChannel(keywordHits, 'keyword');
    addChannel(vectorHits, 'vector');

    return [...fused.values()].sort((a, b) => b.score - a.score);
  }

  /** 确保别名存在；ES 曾短暂不可用时可在下一次写入前自愈。 */
  private async ensureAliasReady() {
    const es = this.requireClient();
    if (await es.indices.existsAlias({ name: this.alias })) return;
    await this.ensureIndexTopology();
  }

  private async ensureIndexTopology() {
    const es = this.requireClient();

    if (await es.indices.existsAlias({ name: this.alias })) {
      await this.ensureMapping(this.alias);
      return;
    }

    const legacyExists = await es.indices.exists({ index: this.alias });
    const target = this.physicalName(INITIAL_VERSION);

    if (legacyExists) {
      await this.migrateLegacyIndex(target);
      return;
    }

    if (!(await es.indices.exists({ index: target }))) {
      await this.createPhysicalIndex(target);
    }
    await this.attachAlias(target);
    await this.ensureMapping(this.alias);
    this.logger.log(`ES 索引拓扑就绪：alias=${this.alias} -> ${target}`);
  }

  /**
   * 旧版单索引 `kh_chunk` 迁移到 `kh_chunk_v1` + 别名。
   * 先 reindex 再删旧索引；启动窗口内检索会短暂返回空，迁移只在升级时发生一次。
   */
  private async migrateLegacyIndex(target: string) {
    const es = this.requireClient();
    if (!(await es.indices.exists({ index: target }))) {
      await this.createPhysicalIndex(target);
    }
    this.logger.warn(
      `检测到旧版索引 ${this.alias}，开始迁移到 ${target}（迁移期间检索可能短暂为空）`,
    );
    await es.reindex({
      wait_for_completion: true,
      source: { index: this.alias },
      dest: { index: target },
    });
    await es.indices.refresh({ index: target });
    await es.indices.delete({ index: this.alias });
    await this.attachAlias(target);
    await this.ensureMapping(this.alias);
    this.logger.log(`旧版索引迁移完成：${this.alias} -> ${target}`);
  }

  private async attachAlias(index: string) {
    const es = this.requireClient();
    await es.indices.updateAliases({
      actions: [{ add: { index, alias: this.alias } }],
    });
  }

  private async resolveAliasIndices(): Promise<string[]> {
    if (!this.es) return [];
    try {
      const info = await this.es.indices.getAlias({ name: this.alias });
      return Object.keys(info);
    } catch (error) {
      if (this.isNotFound(error)) return [];
      throw error;
    }
  }

  private async catVersions(): Promise<
    Array<{ index: string; docs: number }>
  > {
    if (!this.es) return [];
    try {
      const rows = await this.es.cat.indices({
        index: `${this.alias}_v*`,
        format: 'json',
      });
      return rows
        .map((row) => ({
          index: String(row.index ?? ''),
          docs: Number(row['docs.count'] ?? 0),
        }))
        .filter((row) => row.index);
    } catch (error) {
      this.logger.warn(
        `读取索引版本列表失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /** 删除该文档中不在本次 chunk 列表里的旧块。 */
  private async deleteChunksNotIn(
    documentId: string,
    keepIds: string[],
  ): Promise<number> {
    if (!this.es) return 0;
    try {
      const result = await this.es.deleteByQuery({
        index: this.alias,
        refresh: true,
        query: {
          bool: {
            filter: [{ term: { document_id: documentId } }],
            must_not: [{ terms: { chunk_id: keepIds } }],
          },
        },
      });
      return result.deleted ?? 0;
    } catch (error) {
      if (this.isNotFound(error)) return 0;
      throw error;
    }
  }

  private physicalName(version: string): string {
    const safe = version
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^_+|_+$/g, '');
    return `${this.alias}_${safe.startsWith('v') ? safe : `v${safe}`}`;
  }

  private requireClient(): Client {
    if (!this.es) {
      throw new Error('Elasticsearch 不可用');
    }
    return this.es;
  }

  private isNotFound(error: unknown): boolean {
    const status = (error as { meta?: { statusCode?: number } })?.meta
      ?.statusCode;
    if (status === 404) return true;
    const message = error instanceof Error ? error.message : String(error);
    return (
      message.includes('index_not_found') ||
      message.includes('aliases_not_found') ||
      message.includes('resource_not_found')
    );
  }

  /**
   * 创建物理版本索引（dense_vector + 中文 analyzer）。
   * document_id 用 keyword：雪花 ID 以字符串传递，避免 JS long 精度问题。
   */
  private async createPhysicalIndex(index: string) {
    const es = this.requireClient();
    const text = {
      type: 'text' as const,
      analyzer: this.analyzer,
      search_analyzer: this.searchAnalyzer,
    };
    await es.indices.create({
      index,
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        refresh_interval: '5s',
      },
      mappings: {
        properties: {
          chunk_id: { type: 'keyword' },
          document_id: { type: 'keyword' },
          document_title: {
            ...text,
            fields: { keyword: { type: 'keyword' } },
          },
          content: text,
          content_hash: { type: 'keyword' },
          heading: { type: 'keyword' },
          chunk_index: { type: 'integer' },
          total_chunks: { type: 'integer' },
          category_id: { type: 'keyword' },
          author_id: { type: 'keyword' },
          team_id: { type: 'keyword' },
          is_public: { type: 'boolean' },
          doc_status: { type: 'integer' },
          publish_time: { type: 'date' },
          indexed_at: { type: 'date' },
          embedding: {
            type: 'dense_vector',
            dims: this.embeddingDims,
            index: true,
            similarity: 'cosine',
          },
        },
      },
    });
    this.logger.log(
      `ES 索引创建成功：index=${index}, dims=${this.embeddingDims}, analyzer=${this.analyzer}`,
    );
  }

  /** 已有索引补可见性 / 增量哈希字段（旧 mapping 没有这些字段）。 */
  private async ensureMapping(aliasOrIndex: string) {
    const es = this.requireClient();
    const indices = await this.resolveAliasIndices().catch(() => []);
    const targets = indices.length ? indices : [aliasOrIndex];
    for (const index of targets) {
      try {
        await es.indices.putMapping({
          index,
          properties: {
            content_hash: { type: 'keyword' },
            is_public: { type: 'boolean' },
            author_id: { type: 'keyword' },
            team_id: { type: 'keyword' },
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`${index} mapping 更新失败：${message}`);
      }
    }
  }

  private buildDocMap(chunk: DocumentChunk): Record<string, unknown> {
    const doc: Record<string, unknown> = {
      ...this.buildMetadataMap(chunk),
      indexed_at: new Date().toISOString(),
    };
    if (chunk.embedding?.length) {
      doc.embedding = chunk.embedding;
    }
    return doc;
  }

  private buildMetadataMap(chunk: DocumentChunk): Record<string, unknown> {
    return {
      chunk_id: chunk.chunkId,
      document_id: chunk.documentId,
      document_title: chunk.documentTitle,
      content: chunk.content,
      content_hash: chunk.contentHash ?? null,
      heading: chunk.heading ?? null,
      chunk_index: chunk.chunkIndex,
      total_chunks: chunk.totalChunks,
      category_id: chunk.categoryId ?? null,
      author_id: chunk.authorId ?? null,
      team_id: chunk.teamId ?? null,
      is_public: chunk.isPublic ?? false,
      doc_status: chunk.docStatus ?? null,
      publish_time: chunk.publishTime ?? null,
    };
  }
}
