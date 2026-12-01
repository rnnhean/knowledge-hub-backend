import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PipelineOrchestrator } from './pipeline.orchestrator';
import { VectorIndexService } from './vector-index.service';

export type RagRebuildJob = {
  id: string;
  status: 'running' | 'completed' | 'failed';
  target: string;
  startedAt: string;
  finishedAt?: string;
  previousIndices?: string[];
  documents?: number;
  chunks?: number;
  error?: string;
};

/**
 * RAG 索引生命周期管理。
 *
 * - 重建异步执行：HTTP 只负责启动，进度看 /rag/index/status
 * - 重建写新物理索引，成功后原子切换别名；失败保留新索引供排查，别名不动
 * - 单进程内互斥，避免两次重建同时切换别名
 */
@Injectable()
export class RagIndexAdminService {
  private readonly logger = new Logger(RagIndexAdminService.name);
  private job: RagRebuildJob | null = null;
  private running = false;

  constructor(
    private readonly vectorIndex: VectorIndexService,
    private readonly orchestrator: PipelineOrchestrator,
  ) {}

  async status() {
    const [lifecycle, publishedDocuments] = await Promise.all([
      this.vectorIndex.getLifecycle(),
      this.orchestrator.countPublishedDocuments(),
    ]);
    return { ...lifecycle, publishedDocuments, job: this.job };
  }

  /** 启动一次蓝绿重建，立即返回；结果轮询 status。 */
  async startRebuild(): Promise<RagRebuildJob> {
    if (this.running) {
      throw new ConflictException('已有 RAG 重建任务在执行');
    }

    let target: string;
    try {
      target = await this.vectorIndex.createVersion();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ServiceUnavailableException(`创建索引版本失败：${message}`);
    }

    const job: RagRebuildJob = {
      id: `rag-rebuild-${randomUUID().slice(0, 8)}`,
      status: 'running',
      target,
      startedAt: new Date().toISOString(),
    };
    this.job = job;
    this.running = true;
    void this.run(job);
    return job;
  }

  async rollback(index: string): Promise<{ previousIndices: string[] }> {
    if (this.running) {
      throw new ConflictException('重建执行中，暂不能回滚');
    }
    try {
      const previousIndices = await this.vectorIndex.rollbackAlias(index);
      return { previousIndices };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ServiceUnavailableException(`索引回滚失败：${message}`);
    }
  }

  async deleteVersion(index: string): Promise<void> {
    if (this.running) {
      throw new ConflictException('重建执行中，暂不能删除版本');
    }
    try {
      await this.vectorIndex.deleteVersion(index);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ServiceUnavailableException(`删除索引版本失败：${message}`);
    }
  }

  private async run(job: RagRebuildJob): Promise<void> {
    try {
      const stats = await this.orchestrator.rebuildAllToIndex(job.target);
      const previousIndices = await this.vectorIndex.swapAlias(job.target);
      this.job = {
        ...job,
        status: 'completed',
        finishedAt: new Date().toISOString(),
        previousIndices,
        documents: stats.documents,
        chunks: stats.chunks,
      };
      this.logger.log(
        `RAG 蓝绿重建完成：${job.target}，文档=${stats.documents}，块=${stats.chunks}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.job = {
        ...job,
        status: 'failed',
        finishedAt: new Date().toISOString(),
        error: message,
      };
      this.logger.error(
        `RAG 蓝绿重建失败，别名未切换：target=${job.target}, ${message}`,
      );
    } finally {
      this.running = false;
    }
  }
}
