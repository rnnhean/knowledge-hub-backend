/**
 * RAG 索引生命周期真实链路验证（需要完整后端 + Postgres/Mongo/Redis/ES/RabbitMQ）。
 *
 * 覆盖：
 * - 管理员/普通用户权限
 * - 发布文档 → RabbitMQ → 增量索引 → ES
 * - 修改正文 → 只重嵌入变化块
 * - 蓝绿重建 → 原子切别名 → 回滚 → 清理旧版本
 * - 归档 → MQ 删除索引
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:3000 node scripts/verify-rag-index-live.mjs
 */
import assert from 'node:assert/strict';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const ES = process.env.ELASTICSEARCH_NODE || 'http://127.0.0.1:9200';
const ALIAS = process.env.RAG_INDEX_ALIAS || 'kh_chunk';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function section(title, body) {
  return `# ${title}\n\n${body}\n\n`;
}

const SECTION_1 =
  '## 适用范围\n\n' +
  '本制度适用于公司所有正式员工、实习生和外包人员。员工因公出差前必须在系统中提交出差申请，' +
  '写明出差地点、起止时间、同行人员和预计费用。未经审批的出差费用不予报销。'.repeat(3);
const SECTION_2 =
  '## 住宿标准\n\n' +
  '一线城市住宿标准为每晚六百元，二线城市为每晚四百元，其他城市为每晚三百元。' +
  '住宿发票必须注明入住日期，并且发票抬头必须与公司名称完全一致。'.repeat(3);
const SECTION_3 =
  '## 交通标准\n\n' +
  '高铁二等座可以全额报销，飞机经济舱需要提前审批。市内交通每天上限一百元，' +
  '网约车需要提供行程单。所有交通票据必须在出差结束后七天内提交。'.repeat(3);

const CONTENT_V1 = section('差旅报销制度', SECTION_1 + SECTION_2 + SECTION_3);
const CONTENT_V2 = CONTENT_V1.replace(
  '住宿发票必须注明入住日期',
  '住宿发票需要标注入住日期',
);
const CONTENT_V3 = CONTENT_V2.replace(
  '住宿发票需要标注入住日期',
  '住宿发票需要填写入住日期',
);
if (CONTENT_V2 === CONTENT_V1 || CONTENT_V3 === CONTENT_V2) {
  throw new Error('测试正文替换失败');
}

async function request(method, path, { token, body } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    throw new Error(
      `${method} ${path} -> ${response.status}: ${String(text).slice(0, 600)}`,
    );
  }
  return data;
}

async function login(username, password) {
  const data = await request('POST', '/auth/login', {
    body: { username, password },
  });
  assert.ok(data.accessToken, `login ${username} 未返回 accessToken`);
  return data.accessToken;
}

async function search(token, query) {
  return request('POST', '/rag/search', {
    token,
    body: { query, topK: 10 },
  });
}

async function esSearch(documentId) {
  const response = await fetch(`${ES}/${ALIAS}/_search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      size: 1000,
      query: { term: { document_id: String(documentId) } },
      _source: ['chunk_id', 'content_hash', 'chunk_index', 'content'],
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`ES search ${response.status}: ${text.slice(0, 600)}`);
  }
  const data = JSON.parse(text);
  return data.hits.hits.map((hit) => hit._source);
}

async function waitFor(label, fn, timeoutMs = 90000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(intervalMs);
  }
  throw new Error(`超时：${label}（最后结果：${JSON.stringify(last)}）`);
}

async function hasContent(token, query, phrase) {
  const hits = await search(token, query);
  return hits.some(
    (hit) => typeof hit.content === 'string' && hit.content.includes(phrase),
  );
}

function hashMap(chunks) {
  return new Map(
    chunks.map((chunk) => [chunk.chunk_id, chunk.content_hash ?? '']),
  );
}

function caseLog(name) {
  console.log(`\n[case] ${name}`);
}

async function main() {
  const admin = await login('admin', '123456');
  const normal = await login('user', '123456');

  caseLog('1. 权限：admin 可访问索引管理，普通用户 403');
  const status0 = await request('GET', '/rag/index/status', { token: admin });
  assert.equal(status0.alias, ALIAS);
  const forbidden = await fetch(`${BASE}/rag/index/status`, {
    headers: { authorization: `Bearer ${normal}` },
  });
  assert.equal(forbidden.status, 403, '普通用户应被 403');
  console.log(
    `  admin status ok: alias=${status0.alias}, read=${status0.readIndices.join(',') || '(none)'}`,
  );

  caseLog('2. DTO 校验：非法版本名返回 400');
  const invalid = await fetch(`${BASE}/rag/index/rollback`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${admin}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ index: '../etc/passwd' }),
  });
  assert.equal(invalid.status, 400, '非法 index 应返回 400');

  caseLog('3. 发布文档 → MQ → 增量索引 → ES');
  const created = await request('POST', '/documents', {
    token: admin,
    body: {
      title: '差旅报销制度（RAG 生命周期验证）',
      content: CONTENT_V1,
      summary: 'RAG 索引生命周期验证文档',
      status: 1,
      isPublic: true,
    },
  });
  const documentId = String(created.id);
  console.log(`  documentId=${documentId}`);

  await waitFor('发布后检索命中', () =>
    hasContent(admin, '住宿发票必须注明入住日期', '住宿发票必须注明入住日期'),
  );
  const chunksV1 = await waitFor('ES 出现文档块', async () => {
    const chunks = await esSearch(documentId);
    return chunks.length ? chunks : null;
  });
  assert.ok(chunksV1.length >= 2, `期望至少 2 个块，实际 ${chunksV1.length}`);
  const mapV1 = hashMap(chunksV1);
  console.log(`  chunks=${chunksV1.length}, hashes=${mapV1.size}`);
  assert.ok(
    [...mapV1.values()].every((hash) => hash.length > 0),
    '所有块都应有 content_hash',
  );

  caseLog('4. 修改正文 → 只重嵌入变化块');
  await request('PATCH', `/documents/${documentId}`, {
    token: admin,
    body: { content: CONTENT_V2 },
  });
  await waitFor('修改后检索命中新文本', () =>
    hasContent(
      admin,
      '住宿发票需要标注入住日期',
      '住宿发票需要标注入住日期',
    ),
  );
  const chunksV2 = await waitFor('ES 块同步完成', async () => {
    const chunks = await esSearch(documentId);
    return chunks.some((chunk) =>
      chunk.content?.includes('住宿发票需要标注入住日期'),
    )
      ? chunks
      : null;
  });
  const mapV2 = hashMap(chunksV2);
  let changed = 0;
  let reused = 0;
  for (const [chunkId, hash] of mapV2) {
    if (mapV1.get(chunkId) === hash) reused += 1;
    else changed += 1;
  }
  console.log(
    `  chunks=${chunksV2.length}, reuse=${reused}, changed/new=${changed}`,
  );
  assert.ok(changed >= 1, '至少应有一个块内容变化');
  assert.ok(reused >= 1, '至少应有一个块复用旧向量，否则增量没有生效');

  caseLog('5. 蓝绿重建 → 原子切别名');
  const before = await request('GET', '/rag/index/status', { token: admin });
  const oldRead = before.readIndices[0];
  assert.ok(oldRead, '重建前应有一个读索引');
  const job = await request('POST', '/rag/index/rebuild', { token: admin });
  console.log(`  rebuild job=${job.id}, target=${job.target}`);
  const rebuilt = await waitFor(
    '重建任务完成',
    async () => {
      const status = await request('GET', '/rag/index/status', {
        token: admin,
      });
      if (status.job?.id !== job.id) return null;
      if (status.job.status === 'failed') {
        throw new Error(`重建失败：${status.job.error}`);
      }
      return status.job.status === 'completed' ? status : null;
    },
    180000,
    1500,
  );
  assert.ok(
    rebuilt.readIndices.includes(job.target),
    `别名未切到新索引：${rebuilt.readIndices.join(',')}`,
  );
  assert.ok(!rebuilt.readIndices.includes(oldRead), '旧索引应已不再被别名引用');
  assert.ok(rebuilt.chunkCount > 0, '重建后块数应大于 0');
  await waitFor('重建后检索仍命中', () =>
    hasContent(
      admin,
      '住宿发票需要标注入住日期',
      '住宿发票需要标注入住日期',
    ),
  );
  console.log(
    `  read=${rebuilt.readIndices.join(',')}, chunks=${rebuilt.chunkCount}`,
  );

  caseLog('6. 重建后再改正文 → 回滚验证内容差异');
  await request('PATCH', `/documents/${documentId}`, {
    token: admin,
    body: { content: CONTENT_V3 },
  });
  await waitFor('第三次修改索引完成', () =>
    hasContent(admin, '住宿发票需要填写入住日期', '住宿发票需要填写入住日期'),
  );

  await request('POST', '/rag/index/rollback', {
    token: admin,
    body: { index: oldRead },
  });
  const afterRollback = await request('GET', '/rag/index/status', {
    token: admin,
  });
  assert.ok(
    afterRollback.readIndices.includes(oldRead),
    `回滚后别名未指向 ${oldRead}`,
  );
  assert.equal(
    await hasContent(admin, '住宿发票需要填写入住日期', '住宿发票需要填写入住日期'),
    false,
    '回滚到旧索引后不应出现第三次修改的内容',
  );
  assert.equal(
    await hasContent(admin, '住宿发票需要标注入住日期', '住宿发票需要标注入住日期'),
    true,
    '回滚到旧索引后应能查到第二次修改的内容',
  );
  console.log(`  rollback -> ${oldRead}，旧内容可查，新内容不可查`);

  caseLog('7. 切回新索引并删除旧版本');
  await request('POST', '/rag/index/rollback', {
    token: admin,
    body: { index: job.target },
  });
  await waitFor('切回新索引后命中第三次修改', () =>
    hasContent(admin, '住宿发票需要填写入住日期', '住宿发票需要填写入住日期'),
  );
  await request(
    'DELETE',
    `/rag/index/versions/${encodeURIComponent(oldRead)}`,
    { token: admin },
  );
  const afterDelete = await request('GET', '/rag/index/status', {
    token: admin,
  });
  assert.ok(
    !afterDelete.versions.some((item) => item.index === oldRead),
    '旧版本应已删除',
  );
  console.log(`  read=${afterDelete.readIndices.join(',')}，旧版本已清理`);

  caseLog('8. 归档文档 → MQ 删除索引');
  await request('PUT', `/documents/${documentId}/archive`, { token: admin });
  await waitFor(
    '归档后检索不再命中',
    async () =>
      !(await hasContent(
        admin,
        '住宿发票需要填写入住日期',
        '住宿发票需要填写入住日期',
      )),
    60000,
  );
  await waitFor(
    '归档后 ES 块清空',
    async () => (await esSearch(documentId)).length === 0,
    60000,
  );
  console.log('  archive -> index cleared');

  console.log('\nALL LIVE CASES PASSED');
}

main().catch((error) => {
  console.error('\nLIVE CASE FAILED');
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
