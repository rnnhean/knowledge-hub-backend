import { Injectable, Logger } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import {
  DocumentEntity,
  DocumentStatus,
} from '../document/entities/document.entity';
import {
  DocumentContent,
  DocumentContentDocument,
} from '../document/schemas/document-content.schema';
import { ChunkingService } from './chunking.service';
import { EmbeddingService } from './embedding.service';
import { GraphBuildService } from './graph-build.service';
import { SearchIndexService } from './search-index.service';
import { VectorIndexService } from './vector-index.service';
import { DocumentChunk, PipelineDocument } from './types/pipeline.types';

/**
 * 发布后知识管线编排器
 *
 * <p>RAG：分块 → Embedding → ES kh_chunk</p>
 * <p>Search：Mongo 全文 → ES kh_document</p>
 * <p>KG：分块 → 抽实体关系 → Neo4j</p>
 *
 * <p>由 {@link DocumentPipelineConsumer} 在消费到 MQ 消息后调用；</p>
 * <p>本类负责「加载文档 → 调具体服务」，不直接碰 RabbitMQ。</p>
 */
@Injectable()
export class PipelineOrchestrator {
  private readonly logger = new Logger(PipelineOrchestrator.name);

  constructor(
    @InjectEntityManager()
    private readonly em: EntityManager,
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly chunkingService: ChunkingService,
    private readonly embeddingService: EmbeddingService,
    private readonly vectorIndexService: VectorIndexService,
    private readonly searchIndexService: SearchIndexService,
    private readonly graphBuildService: GraphBuildService,
  ) {}

  /**
   * 处理 RAG 重建 / 删除消息。
   *
   * 重建流水线（单文档）：清旧块 → Chunking → Embedding → 写入 ES kh_chunk
   */
  async handleRagReindex(type: string, documentIds?: string[]) {
    if (type === 'DELETE_BY_DOC_IDS' && documentIds?.length) {
      for (const id of documentIds) {
        await this.vectorIndexService.deleteByDocId(id);
      }
      return;
    }

    if (type !== 'BY_DOC_IDS' || !documentIds?.length) {
      this.logger.warn(`忽略未支持的 RAG 消息：type=${type}`);
      return;
    }

    const docs = await this.loadDocumentsByIds(documentIds);
    this.logger.log(`RAG 开始索引：type=${type}, total=${docs.length}`);

    for (const doc of docs) {
      try {
        await this.reindexOne(doc);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`RAG 索引失败：documentId=${doc.id}, ${message}`);
      }
    }
  }

  /**
   * 已发布文档改公开/所属团队：只同步三套索引上的可见性字段，
   * 不重跑 embedding / 抽实体。
   */
  async updateVisibility(doc: DocumentEntity) {
    const vis = {
      isPublic: doc.isPublic ?? false,
      teamId: doc.teamId ?? null,
      authorId: doc.authorId ?? null,
    };
    this.logger.log(
      `同步可见性：documentId=${doc.id}, isPublic=${vis.isPublic}, teamId=${vis.teamId ?? '-'}`,
    );
    await Promise.all([
      this.searchIndexService.updateVisibility(doc.id, vis),
      this.vectorIndexService.updateVisibility(doc.id, vis),
      this.graphBuildService.updateVisibility(doc.id, vis),
    ]);
  }

  /**
   * 处理 Search 索引消息。
   * INDEX：按 documentId 从 Postgres + Mongo 拉全文，写入 ES kh_document。
   * DELETE：按 documentId 删除。
   */
  async handleSearchIndex(type: string, documentId: string) {
    if (type === 'DELETE') {
      await this.searchIndexService.deleteDocument(documentId);
      return;
    }

    if (type === 'INDEX') {
      const docs = await this.loadDocumentsByIds([documentId]);
      const doc = docs[0];
      if (!doc) {
        this.logger.warn(`Search INDEX 文档不存在：documentId=${documentId}`);
        return;
      }
      await this.searchIndexService.indexDocument(this.toSearchIndexDoc(doc));
      return;
    }

    this.logger.warn(`忽略未支持的 Search 消息：type=${type}`);
  }

  /**
   * 处理 KG 建图消息。
   * BUILD_*：读正文 → 分块 → 抽实体关系 → 写 Neo4j
   * DELETE_*：删文档节点及其 chunk / 孤儿实体
   */
  async handleKgBuild(type: string, documentIds?: string[]) {
    if (type === 'DELETE_BY_DOC_IDS' && documentIds?.length) {
      for (const id of documentIds) {
        await this.graphBuildService.deleteForDocument(id);
      }
      return;
    }

    const docs =
      type === 'BUILD_BY_DOC_IDS' && documentIds?.length
        ? await this.loadDocumentsByIds(documentIds)
        : type === 'BUILD_ALL'
          ? await this.loadAllPublishedDocuments()
          : [];

    if (!docs.length) {
      this.logger.warn(`忽略未支持或空的 KG 消息：type=${type}`);
      return;
    }

    this.logger.log(`KG 开始建图：type=${type}, total=${docs.length}`);
    await this.graphBuildService.buildBatch(docs);
  }

  /**
   * 单篇增量索引：只对内容哈希变化的块重新 embedding。
   *
   * <p>先写新块/更新元数据，成功后再删旧块；embedding 失败时旧索引仍可用，
   * 避免原来「先 delete 再 index」造成的检索空窗。</p>
   */
  private async reindexOne(doc: PipelineDocument) {
    if (!doc.content?.trim()) {
      await this.vectorIndexService.deleteByDocId(doc.id);
      this.logger.warn(`文档内容为空，已清理 RAG 块：documentId=${doc.id}`);
      return;
    }

    const chunks = await this.chunkDocument(doc);
    if (!chunks.length) {
      await this.vectorIndexService.deleteByDocId(doc.id);
      return;
    }

    const existing = await this.vectorIndexService.getChunkHashes(doc.id);
    const changed = chunks.filter(
      (chunk) =>
        !existing.has(chunk.chunkId) ||
        existing.get(chunk.chunkId) !== chunk.contentHash,
    );
    const embeddedChunkIds = new Set(changed.map((chunk) => chunk.chunkId));

    if (changed.length) {
      await this.embedChunks(changed);
    }

    const stats = await this.vectorIndexService.syncChunks(
      doc.id,
      chunks,
      embeddedChunkIds,
    );
    this.logger.log(
      `RAG 增量索引完成：documentId=${doc.id}, chunks=${chunks.length}, ` +
        `embedded=${stats.written}, reused=${stats.reused}, deleted=${stats.deleted}`,
    );
  }

  /** 只分块，不 embedding；是否嵌入由调用方按增量/全量决定。 */
  private async chunkDocument(
    doc: PipelineDocument,
  ): Promise<DocumentChunk[]> {
    return this.chunkingService.chunk({
      content: doc.content ?? '',
      documentId: doc.id,
      documentTitle: doc.title,
      categoryId: doc.categoryId,
      authorId: doc.authorId,
      teamId: doc.teamId,
      isPublic: doc.isPublic,
      docStatus: doc.status,
      publishTime: this.toIsoDate(doc.publishTime),
    });
  }

  /** 对指定块批量 embedding 并回填，数量不一致直接失败。 */
  private async embedChunks(chunks: DocumentChunk[]): Promise<void> {
    if (!chunks.length) return;
    const embeddings = await this.embeddingService.embedBatch(
      chunks.map((chunk) => chunk.content),
    );
    if (embeddings.length !== chunks.length) {
      throw new Error(
        `embedding 数量不匹配：expected=${chunks.length}, got=${embeddings.length}`,
      );
    }
    for (let i = 0; i < chunks.length; i++) {
      chunks[i].embedding = embeddings[i];
    }
  }

  /**
   * 全量重建到指定物理索引（蓝绿发布的新版本）。
   * 任何一篇失败都抛错，调用方不得切换别名，当前读索引保持不变。
   */
  async rebuildAllToIndex(
    indexPath: string,
  ): Promise<{ documents: number; chunks: number }> {
    const docs = await this.loadAllPublishedDocuments();
    this.logger.log(
      `RAG 全量重建开始：index=${indexPath}, documents=${docs.length}`,
    );
    let chunksTotal = 0;
    let documentsTotal = 0;
    const failures: string[] = [];

    for (const doc of docs) {
      if (!doc.content?.trim()) continue;
      try {
        const chunks = await this.chunkDocument(doc);
        if (!chunks.length) continue;
        await this.embedChunks(chunks);
        await this.vectorIndexService.indexChunksTo(indexPath, chunks);
        chunksTotal += chunks.length;
        documentsTotal += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${doc.id}: ${message}`);
        this.logger.error(`RAG 重建失败：documentId=${doc.id}, ${message}`);
      }
    }

    if (failures.length) {
      throw new Error(
        `RAG 重建有 ${failures.length} 篇失败，索引未切换：${failures
          .slice(0, 5)
          .join('; ')}`,
      );
    }

    this.logger.log(
      `RAG 全量重建完成：index=${indexPath}, documents=${documentsTotal}, chunks=${chunksTotal}`,
    );
    return { documents: documentsTotal, chunks: chunksTotal };
  }

  /** 管理接口展示用：已发布且未删除的文档数。 */
  async countPublishedDocuments(): Promise<number> {
    return this.em.count(DocumentEntity, {
      where: { deleted: false, status: DocumentStatus.Published },
    });
  }

  /** ES date 字段需要 ISO-8601；Date#toString() 会被拒绝 */
  private toIsoDate(value?: Date | string | null): string | null {
    if (value == null) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  /** 按 ID 列表加载元数据 + Mongo 正文 */
  private async loadDocumentsByIds(ids: string[]): Promise<PipelineDocument[]> {
    const result: PipelineDocument[] = [];
    for (const id of ids) {
      const doc = await this.em.findOne(DocumentEntity, {
        where: { id, deleted: false },
      });
      if (!doc) continue;
      const contentDoc = await this.contentModel
        .findOne({ _id: doc.contentId, deleted: false })
        .lean();
      result.push(this.toPipelineDoc(doc, contentDoc?.content ?? ''));
    }
    return result;
  }

  /** 加载全部已发布且未删除的文档（BUILD_ALL） */
  private async loadAllPublishedDocuments(): Promise<PipelineDocument[]> {
    const docs = await this.em.find(DocumentEntity, {
      where: { deleted: false, status: DocumentStatus.Published },
    });
    const result: PipelineDocument[] = [];
    for (const doc of docs) {
      const contentDoc = await this.contentModel
        .findOne({ _id: doc.contentId, deleted: false })
        .lean();
      result.push(this.toPipelineDoc(doc, contentDoc?.content ?? ''));
    }
    return result;
  }

  /** Postgres 元数据 + Mongo 全文 → ES kh_document 文档 */
  private toSearchIndexDoc(doc: PipelineDocument): Record<string, unknown> {
    return {
      id: doc.id,
      title: doc.title,
      summary: doc.summary ?? null,
      content: doc.content ?? '',
      categoryId: doc.categoryId ?? null,
      tags: doc.tags ?? null,
      status: doc.status,
      isPublic: doc.isPublic,
      viewCount: doc.viewCount,
      likeCount: doc.likeCount,
      commentCount: doc.commentCount,
      authorId: doc.authorId ?? null,
      teamId: doc.teamId ?? null,
      publishTime: this.toIsoDate(doc.publishTime),
      createdAt: this.toIsoDate(doc.createdAt),
      updatedAt: this.toIsoDate(doc.updatedAt),
    };
  }

  /** Postgres 实体 + Mongo 正文 → 管线统一 DTO */
  private toPipelineDoc(
    doc: DocumentEntity,
    content: string,
  ): PipelineDocument {
    return {
      id: doc.id,
      title: doc.title,
      content,
      summary: doc.summary,
      categoryId: doc.categoryId,
      authorId: doc.authorId,
      teamId: doc.teamId,
      status: doc.status,
      tags: doc.tags,
      isPublic: doc.isPublic,
      viewCount: doc.viewCount,
      likeCount: doc.likeCount,
      commentCount: doc.commentCount,
      publishTime: doc.publishTime,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
