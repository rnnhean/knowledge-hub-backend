# RAG 索引生命周期与增量索引

## 1. 为什么改

升级前 `VectorIndexService` 直接读写物理索引 `kh_chunk`，发布管线是：

```
deleteByDocId(docId)  →  chunk  →  全量 embedding  →  bulk 写入
```

三个生产问题：

1. **检索空窗**：先删后写。embedding 或 ES 写入失败时，这篇文档会从检索结果里消失。
2. **重复计算**：只改一段话也要把整篇文档重新 embedding，成本和发布延迟随文档长度线性增长。
3. **无法回滚**：mapping 调整、分块策略变更、embedding 模型升级只能原地改，出错没有退路。

## 2. 目标形态

```
                 ┌──────────────┐
  读 / 写 ──────▶│ alias kh_chunk│
                 └──────┬───────┘
                        │ 指向
          ┌─────────────┴─────────────┐
          ▼                           ▼
  kh_chunk_v1 (当前)           kh_chunk_v2 (重建中)
  chunk / embedding            chunk / embedding
```

- 业务代码只认别名 `kh_chunk`，不感知物理版本。
- 重建写新版本，完成前旧版本继续服务；成功后一次 `updateAliases` 原子切换。
- 失败保留新索引供排查，别名不动；确认后可回滚或删除。

## 3. 增量写入

`PipelineOrchestrator.reindexOne` 不再“先删后写”：

1. 分块，每块带 `contentHash = sha256(content)`。
2. 从 ES 读取该文档现有的 `chunk_id -> content_hash`。
3. 只对新增 / hash 变化的块调用 embedding。
4. `syncChunks`：
   - 变化块：`index`（带向量）
   - 未变化块：`update`（只更新标题、可见性、序号等元数据，不动向量）
   - 全部成功后再 `deleteByQuery` 掉新版本中不存在的旧块

结果：embedding 失败时旧索引仍完整可查；未变化块不重复计费。

## 4. 重建与回滚

### 4.1 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/rag/index/status` | 别名、读索引、块数、版本列表、最近一次重建 job |
| POST | `/rag/index/rebuild` | 异步启动蓝绿重建，返回 202 + job |
| POST | `/rag/index/rollback` | body `{ "index": "kh_chunk_v1" }`，切回旧版本 |
| DELETE | `/rag/index/versions/:index` | 删除非当前读索引的历史版本 |

权限码：`system:rag`（`ROLE_ADMIN` 自动放行）。

```bash
# 启动重建
curl -s -X POST http://127.0.0.1:3000/rag/index/rebuild \
  -H "Authorization: Bearer $TOKEN" | jq

# 轮询
curl -s http://127.0.0.1:3000/rag/index/status \
  -H "Authorization: Bearer $TOKEN" | jq

# 回滚（重建完成或发现质量退化时）
curl -s -X POST http://127.0.0.1:3000/rag/index/rollback \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"index":"kh_chunk_v1"}' | jq

# 清理旧版本
curl -s -X DELETE http://127.0.0.1:3000/rag/index/versions/kh_chunk_v2 \
  -H "Authorization: Bearer $TOKEN" | jq
```

### 4.2 重建流程

```
POST rebuild
  → createVersion()            创建 kh_chunk_v<timestamp>
  → 后台逐篇：分块 → embedding → indexChunksTo(newIndex)
  → 全部成功
      → swapAlias(newIndex)    原子 remove old / add new
      → job=completed
  → 任一篇失败
      → job=failed，别名不动，新索引保留
```

job 状态在进程内保存，服务重启后丢失；索引本身和别名不受影响。生产多实例部署应把 job 状态落库/队列。

### 4.3 旧索引迁移

启动时如果检测到名为 `kh_chunk` 的**物理索引**（没有别名），说明是升级前的老部署：

1. 创建 `kh_chunk_v1`
2. `_reindex` 旧索引 → 新索引
3. 删除旧索引
4. 把别名 `kh_chunk` 指到 `kh_chunk_v1`

迁移只在升级时发生一次，期间检索可能短暂为空。旧块没有 `content_hash`，下次发布时会自动全量补齐。

## 5. 验证

### 5.1 真实 Elasticsearch 集成测试

```bash
# 只启动 ES，别起整套容器
docker run -d --rm --name kh-es-e2e \
  -p 127.0.0.1:9200:9200 \
  -e discovery.type=single-node \
  -e xpack.security.enabled=false \
  -e 'ES_JAVA_OPTS=-Xms512m -Xmx512m' \
  elasticsearch:8.11.3

ES_E2E=1 pnpm run test:rag-index
```

测试用 `standard` analyzer 兼容未装 IK 的镜像，覆盖：

- 启动创建 `kh_chunk_*_v1` + 别名
- 两路检索（BM25 + kNN）命中
- hash 未变块复用、变化块重嵌入、过期块删除
- 新版本写入期间旧别名不受影响
- 原子切换、回滚、当前索引禁止删除
- 旧物理索引自动迁移

本机实测：2/2 通过，ES 8.11.3 单节点，`standard` analyzer，8 维测试向量。

### 5.2 常规单测

```bash
pnpm exec jest --runInBand
```

默认跳过集成测试（`ES_E2E` 未设置）。本机实测 18 个单测通过：14 个检索指标 + 4 个增量索引编排测试。

### 5.3 本次验证范围

已验证：

- `nest build` 通过（TypeScript 全量编译）
- 增量编排单测：只 embedding 变化块、无变化零调用、embedding 数量不匹配不写索引、空正文清理旧块
- 真实 ES 集成：别名初始化、BM25 + kNN、增量同步、先写后删、蓝绿切换、回滚、旧索引迁移

**未验证**：完整 NestJS 应用（Postgres + Mongo + Redis + RabbitMQ + ES + Neo4j 等）未在本机启动，原因是 Docker VM 内存上限 4.1GB，整套栈有 OOM 风险。因此 `/rag/index/*` HTTP 路由与 MQ 发布链路的联动需要在完整环境补一次 curl / Playwright 验证。核心索引生命周期逻辑已用真实 ES 覆盖。

## 6. 生产指标

| 指标 | 目标 | 本次实现 |
| --- | --- | --- |
| 发布期间检索空窗 | 0 | 先写后删；失败保留旧块 |
| 未变化块重复 embedding | 0 | `content_hash` 比对，实测 reused=1 |
| 别名切换原子性 | 单次 `_aliases` 操作 | `swapAlias` |
| 重建失败影响线上 | 0 | 失败不切别名 |
| 可回滚 | 保留上一版本 | `rollback` + `versions` |
| 重建可观测 | job 状态 + 文档/块计数 | `/rag/index/status` |
| 检索质量回归 | 切换前跑 golden eval | 复用 `eval:rag`（需 LLM Key） |

## 7. 已知限制

- **重建期间的增量写入会丢**：重建从 DB 读全量后，新发布的文档仍写入旧别名；切换后新索引缺这部分。当前是单机手动重建，操作时应暂停发布，或在切换前对 `updatedAt > startedAt` 的文档做一次补偿重建。生产建议双写或重建完成后补一轮增量。
- **job 不持久化**：进程重启丢 job 状态；索引不受影响。
- **同步重建耗时**：embedding 走外部 API，文档多时重建是分钟级；已改成异步接口，但仍是单进程顺序执行，生产应放队列并行。
- **没有跨集群/跨集群别名**：单 ES 集群内蓝绿；跨集群需 CCR 或双写。
- **旧索引迁移有短暂空窗**：只在升级时发生一次，无法在 ES 同集群内给同名别名和物理索引共存。

## 8. 后续

1. 重建前后自动跑 golden dataset 的 Recall@5 / NDCG@5，低于阈值阻止切换。
2. job 落 Postgres，支持进度、取消、失败重试。
3. 重建补偿：按 `updatedAt` 增量追赶，或发布时双写新旧索引。
4. 索引版本保留策略：保留最近 N 个，自动清理。
