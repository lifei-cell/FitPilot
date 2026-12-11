# FitPilot V3 Hybrid RAG 架构

## 目标与边界

V3 提供独立于 LLM 的专业健身知识库能力：合法来源文档摄取、Parent-Child Chunk、Embedding、BM25、向量检索、RRF、Rerank 和带引用的上下文构建。生成式回答、Agent Tool Calling 与会话 Memory 属于 V4。

知识库只接收运维侧确认可使用的内容。摄取请求必须提供 `sourceUrl` 与 `sourceLicense`，系统在每条检索结果中原样返回引用；许可证真实性仍需内容运营方审核。

## 数据与索引架构

```text
                       ┌────────────────────────────┐
Markdown / Text ──────→│ Parser + Parent/Child Split│
                       └─────────────┬──────────────┘
                                     │
                          ┌──────────▼───────────┐
                          │ Embedding (384 dims) │
                          └──────────┬───────────┘
                                     │
                ┌────────────────────┴────────────────────┐
                ▼                                         ▼
 PostgreSQL + pgvector                           Elasticsearch
 文档真源、分块、按模型隔离的向量                 Child BM25 可重建索引
```

`knowledge_document` 保存原文、来源、许可证、内容哈希、版本及 `PENDING/INDEXING/INDEXED/FAILED` 状态。`knowledge_chunk` 保存 Parent Context 和可检索 Child。V24 起，Child 向量保存在 `knowledge_chunk_embedding`，同一分块可同时保存多个模型版本。

文档写入和 Chunk/Embedding 落库在同一 PostgreSQL 事务中完成。Elasticsearch 不是真源：同步索引失败不会丢失文档，后台任务会重试 `PENDING/FAILED` 文档，人工也可触发重建。

线上检索和运维知识库接口使用 `live` 语料范围。评测每次执行、重试或切换实验配置都分配独立范围，普通评测中的内置样本和反馈样本也分别摄取。反馈样本使用评测创建时冻结的线上文档版本。PostgreSQL 向量召回与原文回读、Elasticsearch 词法召回均强制匹配范围，`category` 在范围内继续作为可选筛选条件。

V22 通过[发布门禁](../runbooks/release-rollback.md)停止旧应用实例及其评测任务，再执行迁移并启动新版。历史评测文档迁入隔离范围，现有线上文档排队重建词法索引。重建完成前，缺少范围字段的旧 Elasticsearch 条目会被排除，PostgreSQL 向量召回仍可使用。V22 首次迁移失败或候选上线失败时前滚修复，旧版查询会跨语料范围。

## 检索与排序

1. 查询经过 NFKC、小写化、英文词元和中文单字/双字词元归一化。
2. Elasticsearch 对 `lexicalText/title/heading` 执行 BM25。
3. pgvector 在满足模型版本、语料范围、类别、文档状态和有效期条件的非零子块中做精确余弦排序。同距离按分块 UUID 排序，取所需候选数后将距离转换为相似度。JDBC 将查询参数交给 PostgreSQL 推断为 `vector`，通用计划可以直接复用该向量。
4. 两路候选使用 Reciprocal Rank Fusion：`score = Σ 1 / (rrfK + rank)`，默认 `rrfK=60`。
5. 确定性 Reranker 基于 RRF、查询词覆盖率和完整短语命中重新排序。
6. 检索命中 Child，但返回对应 Parent Context，按 Parent 去重，并附带来源与许可证。

Elasticsearch 不可用时返回 `VECTOR_ONLY`。向量调用失败或当前空间暂无匹配分块时，有词法结果可走 `BM25_ONLY`。两路均失败返回 503。

### 模型切换与回退

V24 保留历史向量，但新版本只读取明确标记模型版本的向量。滚动升级时保持原模型配置，待所有常驻实例都使用 V24 后再切换模型。原版本需要向量召回时，也用下面的操作重新生成一遍。

1. 启动使用候选模型配置的 V24 实例，连接同一知识库，暂不接收用户检索流量。如果供应商在相同模型名和地址下更换权重，设置新的 `EMBEDDING_MODEL_REVISION`。
2. 对要上线的文档调用 `POST /api/v1/operations/rag/documents/reembed?limit=10` 批量补齐当前模型空间，或用 `POST /api/v1/operations/rag/documents/{id}/reembed` 单独补算。批量接口只挑选仍缺当前空间向量的 ACTIVE 文档，逐文档写入；单文档失败会记录在 `failures`，不阻断其他文档。返回的 `remainingDocuments` 是本次处理后的剩余数量，重复调用直到为 0。重复补算返回 `writtenChunks=0`；正文并发换版时该文档返回 409，重试时读取新版本。两种操作都保留原文、文档版本、分块 ID、BM25 索引和其他模型的向量。`limit` 只限制本次文档数，外部 Embedding 每个缺失分块仍是一次 Provider 请求；延迟敏感时可降低 `limit` 并多次调用。
3. 在候选实例上验证检索指标和引用。切换前再次补算准备期间新增或修订的文档。验证通过后切换流量或配置。回退到旧模型配置时可使用仍然存在的旧版本向量，期间修订过的文档可重新补算。

### 向量查询对照

在本机 Docker 的 PostgreSQL 17.11 / pgvector 0.8.7 上用 `work_mem=4MB` 对照 V24 初版与当前 SQL。语料分 1 千、1 万和 5 万个合成子块，每个子块有三个模型空间的 384 维向量。单连接查询线上语料，分别覆盖无类别和限定类别、定制和通用查询计划。每个条件每种 SQL 预热 6 次后测 30 次，两种 SQL 交替运行，每轮核对前 30 项的顺序、分块 ID 和分数。

| 子块数 | 查询计划 | 无类别 P95（ms） | 限定类别 P95（ms） |
|---:|---|---:|---:|
| 1,000 | 定制 | 3.86 → 3.16 | 2.17 → 1.85 |
| 1,000 | 通用 | 44.05 → 3.34 | 10.18 → 1.36 |
| 10,000 | 定制 | 44.11 → 30.23 | 11.26 → 7.43 |
| 10,000 | 通用 | 425.61 → 26.13 | 100.78 → 7.77 |
| 50,000 | 定制 | 165.25 → 43.59 | 62.92 → 37.13 |
| 50,000 | 通用 | 2,128.10 → 223.17 | 482.20 → 36.24 |

12 个场景的候选顺序和分数全部一致。5 万子块无类别查询的临时写入从 8,039 个块降为 0。1 万子块的定制计划仍有排序溢写，5 万子块的无类别通用计划仍执行约 4.2 万次向量表主键点查。这些结果只衡量数据库查询，混合检索和 HTTP 耗时需单独测量。

用以下命令复跑。脚本会启动独立数据库，报告包含每次耗时与各条件的执行计划。

```sh
mkdir -p target
python3 scripts/performance/run-rag-vector-search.py > target/rag-vector-search.json
```

## API

知识检索需要用户 JWT：

```http
GET /api/v1/rag/search?q=RPE%208%20代表什么&topK=5&category=training-theory
Authorization: Bearer <jwt>
```

知识库写操作使用常量时间比较的 `X-Operations-Token`：

```http
POST   /api/v1/operations/rag/documents
GET    /api/v1/operations/rag/documents?limit=50
POST   /api/v1/operations/rag/documents/reembed?limit=10
POST   /api/v1/operations/rag/documents/{id}/reindex
POST   /api/v1/operations/rag/documents/{id}/reembed
DELETE /api/v1/operations/rag/documents/{id}
```

摄取示例：

```json
{
  "externalId": "fitness:rpe-guide",
  "title": "RPE 与 RIR 指南",
  "category": "training-theory",
  "sourceUrl": "https://knowledge.example/rpe",
  "sourceLicense": "CC-BY-4.0",
  "format": "MARKDOWN",
  "content": "# RPE\nRPE 8 通常对应 RIR 2。",
  "metadata": {"language": "zh-CN"}
}
```

同一语料范围内再次摄取相同 `externalId` 会原子替换 PostgreSQL Chunk、递增版本并重建 Elasticsearch 文档。

## 关键配置

| 环境变量 | 默认值 | 说明 |
|---|---:|---|
| `RAG_ENABLED` | `true` | 启用 V3 模块 |
| `RAG_OPERATIONS_TOKEN` | 事件运维 Token | 知识库写操作密钥 |
| `RAG_ELASTICSEARCH_URL` | `http://localhost:9200` | BM25 服务 |
| `EMBEDDING_PROVIDER` | `LOCAL` | `LOCAL` 或 `OPENAI_COMPATIBLE` |
| `EMBEDDING_DIMENSIONS` | `384` | V3 固定维度 |
| `EMBEDDING_MODEL_REVISION` | 空 | 显式区分同端点、同模型名下的不同权重版本 |
| `RAG_PARENT_MAX_CHARS` | `2400` | Parent 上限 |
| `RAG_CHILD_MAX_CHARS` | `700` | Child 上限 |
| `RAG_CHILD_OVERLAP_CHARS` | `100` | Child 重叠窗口 |
| `RAG_CANDIDATE_LIMIT` | `30` | 每路召回候选数 |
| `RAG_RRF_K` | `60` | RRF 平滑常量 |

## 验收

`FitPilotRagFlowIT` 使用真实 pgvector 与 Elasticsearch，验证文档摄取、Parent-Child 数量、BM25 + Vector 双路命中、RRF 模式、Parent Context、许可证引用、权限、重建索引与删除。切分和本地 Embedding 另有独立单元测试。
