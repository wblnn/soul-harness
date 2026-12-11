# 记忆固化流程设计

| 字段 | 内容 |
| :--- | :--- |
| **文档编号** | ADR-MEM-CONSOLIDATION-001（建议） |
| **状态** | DRAFT（审查员建议草案） |
| **关联架构** | `docs/architecture/cognitive-architecture-r1.md` §4 Memory Network |
| **关联模块** | Memory Network, Immediate Cognition (主对话循环) |
| **起草** | 独立架构审查员 |
| **日期** | 2026-12-11 |

---

## 1. 背景与动机

记忆系统需要将即时对话（短期记忆）转化为长期记忆图谱（长期记忆）。在前期讨论中，确立了“微批次异步固化”的方向。
经过工程评估，明确了以下硬件与成本现实：
1. 本地可用算力受限（仅支持 0.5B 级别模型），无法胜任复杂的记忆抽取与结构化任务，服从性极差。
2. 高性价比 API（如 DeepSeek V4.1 Flash 或同级别模型）成本极低，且具备优秀的结构化输出（JSON Mode）和逻辑推理能力。

本文档定义记忆固化（写入）的具体流程，放弃低效的多步骤调用，采用“单次 API 调用，全量结构化输出”的策略。

---

## 2. 设计目标

| 编号 | 目标 | 优先级 |
| :--- | :--- | :--- |
| G-1 | 固化过程必须异步执行，绝对不得阻塞主对话循环 | P0 |
| G-2 | 放弃 0.5B 本地模型用于核心抽取，统一采用高性价比 API | P0 |
| G-3 | 采用单次 API 调用完成“抽取、摘要、连边”全部工作，降低延迟与 Token 消耗 | P0 |
| G-4 | 固化失败（如 API 限流、网络超时）不得导致对话崩溃，需支持重试或降级丢弃 | P0 |
| G-5 | 输出必须严格符合预定义的 JSON Schema，具备容错解析能力 | P0 |

---

## 3. 架构概览：微批次异步管线

```
┌──────────────────────────────────────────────────────────┐
│  Immediate Cognition (主对话循环 - 同步、低延迟)            │
│  User: "今天项目延期了，Alice 很焦虑。"                      │
│  AI  : "这确实让人头疼，需要我帮忙梳理一下任务吗？"             │
└──────────────────────────┬───────────────────────────────┘
                           │ (非阻塞投递)
                           ▼
                ┌───────────────────────┐
                │  Consolidation Queue  │ (微批次队列)
                │  (内存/轻量级持久化)    │
                └───────────┬───────────┘
                            │ (Worker 异步消费)
                            ▼
┌──────────────────────────────────────────────────────────┐
│  Consolidation Engine (固化引擎 - 异步、后台)               │
│                                                          │
│  1. 聚合微批次数据 (对话片段)                                │
│  2. 组装 Prompt + 强制 JSON Schema                        │
│  3. 调用高性价比 API (如 DS Flash)                         │
│  4. 解析输出为 Graph Patch (节点 + 边)                     │
│  5. 事务性写入 Memory Network 存储层                       │
└──────────────────────────────────────────────────────────┘
```

---

## 4. 微批次触发机制

以**对话轮次（Turn）**为最小单位收集数据，避免切断语义上下文。
Worker 在满足以下**任一**条件时触发固化 API 调用：

| 触发条件 | 建议配置值 | 说明 |
| :--- | :--- | :--- |
| `batch_size_limit` | 3 ~ 5 轮 | 攒够一定数量，提高 API 调用的上下文利用率，降低单条 Token 成本。 |
| `time_limit_seconds` | 30s ~ 60s | 即使对话较少，也定期清理队列，防止记忆滞后太久。 |
| `session_ended` | True | 用户主动结束会话或超时断开，立即触发剩余片段的固化。 |

---

## 5. 单次调用策略 (One-Shot Consolidation)

**严禁多步调用**。利用高性价比 API 的强大能力，一次请求完成所有认知任务。

### 5.1 输入 Prompt 设计 (System Prompt)

```text
你是一个记忆提炼引擎。你的任务是从给定的对话历史中提取值得长期记忆的信息，并构建记忆图谱的增量补丁（Graph Patch）。

【记忆节点类型】
- episodic: 发生的具体事件（包含时间、地点、人物、起因、结果）。
- semantic: 用户的长期偏好、客观事实、概念定义。
- emotional: 用户表达的强烈情绪及其原因。
- intention: 用户明确表达的意图、计划或目标。

【规则】
1. 忽略无意义的寒暄（如“你好”、“谢谢”）。
2. 为每个提取的节点生成一句第一人称的 `narrative_summary`（叙事摘要），必须忠于原文，不添加臆想事实。
3. 识别新节点与旧节点（如果有提供）、或新节点与新节点之间的【边】。
4. 边类型仅限：causal(因果), temporal(时间先后), co_occurrence(共现), semantic(语义相关)。

【输出格式】
必须严格输出 JSON，不要包含任何 markdown 标记或其他解释性文本。
```

### 5.2 JSON Schema (输出契约)

```json
{
  "type": "object",
  "properties": {
    "nodes": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "temp_id": { "type": "string", "description": "临时唯一标识，用于内部连边" },
          "node_type": { "type": "string", "enum": ["episodic", "semantic", "emotional", "intention"] },
          "narrative_summary": { "type": "string" },
          "emotion_tag": { "type": "string", "description": "如 joy, anger, anxiety, null" }
        },
        "required": ["temp_id", "node_type", "narrative_summary"]
      }
    },
    "edges": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "source_temp_id": { "type": "string" },
          "target_temp_id": { "type": "string" },
          "relation_type": { "type": "string", "enum": ["causal", "temporal", "co_occurrence", "semantic"] },
          "weight": { "type": "number", "default": 0.8 }
        },
        "required": ["source_temp_id", "target_temp_id", "relation_type"]
      }
    }
  },
  "required": ["nodes", "edges"]
}
```

*注：在高级阶段，Prompt 中可注入当前图谱中最近激活的少量“旧节点 ID 及摘要”，让 API 直接生成连接新旧节点的边（即 `target_temp_id` 可以是已存在的真实 `node_id`）。MVP 阶段暂不注入旧节点，仅生成内部新边。*

---

## 6. 错误处理与容错策略

| 异常场景 | 处理方式 |
| :--- | :--- |
| **API 响应格式错误 (JSON 解析失败)** | 记录错误日志，将该批次标记为 `FAILED`，不写入图谱。不影响后续批次。 |
| **API 限流 / 网络超时** | 指数退避重试（Exponential Backoff），最多重试 3 次。若彻底失败，丢弃该批次或存入死信队列（Dead Letter Queue）等待人工介入。 |
| **提取结果极度贫乏 (无节点)** | 属于正常情况（废话轮次），正常提交空 Graph Patch。 |

---

## 7. 未决问题与演进路线

| 编号 | 问题 | 状态 | 建议 |
| :--- | :--- | :--- | :--- |
| C-OPEN-01 | **新旧节点连边（Entity Resolution）**：何时开始在 Prompt 中注入旧节点，让 API 判断新记忆是否属于旧实体？ | 待定 | 建议在 MVP 跑通内部连边后，引入简单的向量召回，将最相关的 5 个旧节点注入 Prompt 进行对齐。 |
| C-OPEN-02 | **记忆修剪（遗忘机制）**：如果图谱无限膨胀，如何清理低价值节点？ | 待定 | 属于后续高级特性。目前阶段优先保证写入。 |
| C-OPEN-03 | **隐私与敏感信息过滤**：如何防止 API 提取出用户的密码、银行卡号等绝对隐私？ | 待定 | 需要在固化引擎前增加一层正则表达式或轻量级 NER 脱敏拦截。 |

---

## 8. 审查备注

1. 本设计明确否决了使用 0.5B 本地模型进行核心抽取的尝试，以避免因模型能力不足导致的图谱数据污染。
2. 采用 One-Shot 结构化输出，极大简化了代码实现。固化引擎本质上只是一个“Prompt 组装器 + JSON 解析器 + 图数据库写入器”。
3. 高性价比 API（如 DeepSeek Flash）完全足以支撑此架构。
