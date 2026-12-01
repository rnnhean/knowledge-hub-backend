/**
 * 增量索引核心逻辑单测：只重新 embedding 内容哈希变化的块。
 * 不依赖 ES / DB，外部服务全部 mock。
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call */
import { PipelineOrchestrator } from './pipeline.orchestrator';
import type { DocumentChunk, PipelineDocument } from './types/pipeline.types';

type Reindexable = {
  reindexOne(doc: PipelineDocument): Promise<void>;
};

function chunkAt(
  id: string,
  content: string,
  contentHash: string,
  index: number,
): DocumentChunk {
  return {
    chunkId: id,
    documentId: 'doc-1',
    documentTitle: '制度',
    content,
    contentHash,
    heading: null,
    chunkIndex: index,
    totalChunks: 3,
  };
}

function build(chunks: DocumentChunk[]) {
  const chunking = {
    chunk: jest.fn().mockResolvedValue(chunks),
  };
  const embedding = {
    embedBatch: jest
      .fn()
      .mockImplementation((texts: string[]) =>
        Promise.resolve(texts.map(() => [1, 0, 0])),
      ),
  };
  const vector = {
    getChunkHashes: jest.fn().mockResolvedValue(new Map<string, string>()),
    syncChunks: jest
      .fn()
      .mockResolvedValue({ written: 0, reused: 0, deleted: 0 }),
    deleteByDocId: jest.fn().mockResolvedValue(undefined),
  };
  const orchestrator = new PipelineOrchestrator(
    {} as never,
    {} as never,
    chunking as never,
    embedding as never,
    vector as never,
    {} as never,
    {} as never,
  );
  const run = (orchestrator as unknown as Reindexable).reindexOne.bind(
    orchestrator,
  );
  return { run, chunking, embedding, vector };
}

const doc: PipelineDocument = {
  id: 'doc-1',
  title: '制度',
  content: '# 差旅\n差旅报销制度',
  status: 2,
  isPublic: true,
};

describe('PipelineOrchestrator incremental reindex', () => {
  it('embeds only new or changed chunks and keeps the rest', async () => {
    const chunks = [
      chunkAt('a', '差旅报销制度', 'hash-a', 0),
      chunkAt('b', '发票抬头', 'new-b', 1),
      chunkAt('c', '住宿上限', 'hash-c', 2),
    ];
    const { run, embedding, vector } = build(chunks);
    vector.getChunkHashes.mockResolvedValue(
      new Map([
        ['a', 'hash-a'], // 未变化
        ['b', 'old-b'], // 变化
        // c 是新增块
      ]),
    );
    vector.syncChunks.mockResolvedValue({ written: 2, reused: 1, deleted: 0 });

    await run(doc);

    expect(embedding.embedBatch).toHaveBeenCalledTimes(1);
    expect(embedding.embedBatch).toHaveBeenCalledWith([
      '发票抬头',
      '住宿上限',
    ]);
    const [documentId, syncedChunks, embeddedIds] =
      vector.syncChunks.mock.calls[0];
    expect(documentId).toBe('doc-1');
    expect(syncedChunks).toHaveLength(3);
    expect([...embeddedIds].sort()).toEqual(['b', 'c']);
    expect(chunks[1].embedding).toEqual([1, 0, 0]);
    expect(chunks[0].embedding).toBeUndefined();
  });

  it('skips embedding entirely when nothing changed', async () => {
    const chunks = [
      chunkAt('a', '差旅报销制度', 'hash-a', 0),
      chunkAt('b', '发票抬头', 'hash-b', 1),
    ];
    const { run, embedding, vector } = build(chunks);
    vector.getChunkHashes.mockResolvedValue(
      new Map([
        ['a', 'hash-a'],
        ['b', 'hash-b'],
      ]),
    );

    await run(doc);

    expect(embedding.embedBatch).not.toHaveBeenCalled();
    expect(vector.syncChunks).toHaveBeenCalledWith(
      'doc-1',
      chunks,
      new Set<string>(),
    );
  });

  it('does not touch the index when embedding count mismatches', async () => {
    const chunks = [
      chunkAt('a', '差旅报销制度', 'new-a', 0),
      chunkAt('b', '发票抬头', 'new-b', 1),
    ];
    const { run, embedding, vector } = build(chunks);
    embedding.embedBatch.mockResolvedValue([[1, 0, 0]]);

    await expect(run(doc)).rejects.toThrow('embedding 数量不匹配');
    expect(vector.syncChunks).not.toHaveBeenCalled();
  });

  it('deletes stale chunks when the document body becomes empty', async () => {
    const { run, chunking, vector } = build([]);
    await run({ ...doc, content: '   ' });
    expect(chunking.chunk).not.toHaveBeenCalled();
    expect(vector.deleteByDocId).toHaveBeenCalledWith('doc-1');
  });
});
