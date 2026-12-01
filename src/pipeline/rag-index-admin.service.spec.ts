/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call */
import {
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RagIndexAdminService } from './rag-index-admin.service';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function build(rebuilt = Promise.resolve({ documents: 1, chunks: 2 })) {
  const vector = {
    createVersion: jest.fn().mockResolvedValue('kh_chunk_v2'),
    swapAlias: jest.fn().mockResolvedValue(['kh_chunk_v1']),
    rollbackAlias: jest.fn().mockResolvedValue(['kh_chunk_v2']),
    deleteVersion: jest.fn().mockResolvedValue(undefined),
    getLifecycle: jest.fn().mockResolvedValue({
      alias: 'kh_chunk',
      readIndices: ['kh_chunk_v1'],
      chunkCount: 2,
      embeddingDims: 1024,
      versions: [{ index: 'kh_chunk_v1', docs: 2, isReadTarget: true }],
    }),
  };
  const orchestrator = {
    countPublishedDocuments: jest.fn().mockResolvedValue(1),
    rebuildAllToIndex: jest.fn().mockReturnValue(rebuilt),
  };
  const service = new RagIndexAdminService(
    vector as never,
    orchestrator as never,
  );
  return { service, vector, orchestrator };
}

async function waitJob(service: RagIndexAdminService) {
  for (let i = 0; i < 100; i += 1) {
    const status = await service.status();
    if (status.job?.status !== 'running') return status.job;
    await Promise.resolve();
  }
  throw new Error('job did not finish');
}

describe('RagIndexAdminService', () => {
  it('returns lifecycle and published document count', async () => {
    const { service } = build();
    const status = await service.status();
    expect(status.alias).toBe('kh_chunk');
    expect(status.readIndices).toEqual(['kh_chunk_v1']);
    expect(status.publishedDocuments).toBe(1);
    expect(status.job).toBeNull();
  });

  it('completes a rebuild and swaps the alias', async () => {
    const { service, vector, orchestrator } = build();
    const started = await service.startRebuild();
    expect(started.status).toBe('running');
    const job = await waitJob(service);
    expect(job?.status).toBe('completed');
    expect(job?.documents).toBe(1);
    expect(job?.chunks).toBe(2);
    expect(orchestrator.rebuildAllToIndex).toHaveBeenCalledWith(
      'kh_chunk_v2',
    );
    expect(vector.swapAlias).toHaveBeenCalledWith('kh_chunk_v2');
  });

  it('rejects concurrent rebuilds and keeps the first one running', async () => {
    const pending = deferred<{ documents: number; chunks: number }>();
    const { service, vector } = build(pending.promise);
    await service.startRebuild();
    await expect(service.startRebuild()).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.rollback('kh_chunk_v1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.deleteVersion('kh_chunk_v3')).rejects.toBeInstanceOf(
      ConflictException,
    );
    pending.resolve({ documents: 1, chunks: 2 });
    const job = await waitJob(service);
    expect(job?.status).toBe('completed');
    expect(vector.swapAlias).toHaveBeenCalledTimes(1);
  });

  it('keeps the old alias when rebuild fails', async () => {
    const { service, vector } = build(Promise.reject(new Error('ES down')));
    await service.startRebuild();
    const job = await waitJob(service);
    expect(job?.status).toBe('failed');
    expect(job?.error).toContain('ES down');
    expect(vector.swapAlias).not.toHaveBeenCalled();
  });

  it('returns 503 when creating a version fails', async () => {
    const { service, vector } = build();
    vector.createVersion.mockRejectedValue(new Error('mapping conflict'));
    await expect(service.startRebuild()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('rolls back and deletes versions', async () => {
    const { service, vector } = build();
    await expect(service.rollback('kh_chunk_v1')).resolves.toEqual({
      previousIndices: ['kh_chunk_v2'],
    });
    await expect(service.deleteVersion('kh_chunk_v3')).resolves.toBeUndefined();
    expect(vector.rollbackAlias).toHaveBeenCalledWith('kh_chunk_v1');
    expect(vector.deleteVersion).toHaveBeenCalledWith('kh_chunk_v3');
  });

  it('returns 503 when rollback or delete fails', async () => {
    const { service, vector } = build();
    vector.rollbackAlias.mockRejectedValue(new Error('boom'));
    vector.deleteVersion.mockRejectedValue(new Error('boom'));
    await expect(service.rollback('kh_chunk_v1')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    await expect(service.deleteVersion('kh_chunk_v3')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
