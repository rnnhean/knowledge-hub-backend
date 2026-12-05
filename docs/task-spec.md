# Declarative Task Spec（CS224V / Genie Worksheets 原型）

> 课程出处：Stanford CS224V Agentic AI（Monica Lam）· [Genie Worksheets](https://github.com/stanford-oval/genie-worksheets)。
> 这是 knowledge-hub 的声明式任务规格原型，不是完整 Genie runtime。

## 为什么加

knowledge-hub 原来的 AI 问答是“检索 → 拼上下文 → 模型回答”。CS224V / Genie 的核心思想是：**任务和知识源应该是数据，不是散落在 prompt 里的自然语言；运行时执行声明式规格，LLM 只做语义解析与回答。** 这样同一套运行时可以审查、复用、测试不同任务。

## 规格结构

```json
{
  "name": "差旅报销政策问答",
  "description": "回答员工关于差旅报销标准、审批与凭证的问题；只依据知识库文档。",
  "allowedTools": ["search", "read_document"],
  "slots": [{ "name": "city", "description": "出差城市", "required": true }],
  "steps": [
    { "id": "retrieve", "tool": "search", "description": "检索差旅报销相关文档" },
    { "id": "read", "tool": "read_document", "description": "阅读命中文档并核对条款" }
  ],
  "guards": { "requireCitation": true, "refuseWithoutEvidence": true, "maxToolCalls": 4 }
}
```

## 编译结果

`POST /api/task-specs/compile` 返回：

- `spec`：规范化后的规格（去重工具、默认 guard、必填校验）
- `plan`：运行时步骤；没写 steps 时用默认“检索 → 阅读”
- `prompt`：可审查的运行时 prompt（工具白名单、槽位、步骤、引用/拒答规则、注入防护）
- `warnings`：未要求引用、未要求拒答、无槽位、无步骤等风险
- `note`：声明式执行边界

编译不调用 LLM、不写数据库；因此测试不需要 Postgres/Mongo/ES/Neo4j/RabbitMQ。

## 前端

新增 `/task-specs` 页面：编辑名称/目标/工具/槽位/步骤/guards，点击“编译规格”展示 plan、prompt、warnings，并可导出 JSON。页面标注课程出处。

## 测试

```bash
cd backend
npx jest src/task-spec/task-spec.service.spec.ts --runInBand
npm run build

cd frontend
npm run build
```

本机结果：Jest 4/4；后端 `nest build` 通过；前端 `tsc -b + vite build` 通过。

## 边界

- 未接入真实执行器：编译结果目前只展示/导出，不自动驱动 AI 问答；要接入时应在 `AiModule` 的 chat 流程里按 `plan` 调用 search/read/graph。
- 未实现 Genie 的完整语义解析器、知识库 worksheet、跨轮槽位填充。
- 未做 RBAC 细粒度权限：复用 `search` 权限；后续可按任务规格增加权限码。
- 未跑全栈 E2E：knowledge-hub 依赖 Postgres/Mongo/ES/Neo4j/RabbitMQ，本轮只验证编译单元与前端构建。
