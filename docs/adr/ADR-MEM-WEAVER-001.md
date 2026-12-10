# 记忆编织器的分层架构设计

| 字段 | 内容 |
| :--- | :--- |
| **文档编号** | ADR-MEM-WEAVER-001（建议） |
| **状态** | DRAFT（审查员建议草案） |
| **关联架构** | `docs/architecture/cognitive-architecture-r1.md` §2.3, §4 |
| **关联模块** | Memory Network, Immediate Cognition |
| **起草** | 独立架构审查员（基于项目负责人口头共识） |
| **日期** | 2026-12-11 |

---

## 1. 背景与动机

R1 架构将记忆定义为"异质关联网络"，要求唤醒机制不仅仅是向量检索，还需要体现联想、情绪共振和时间衰减。在前期讨论中，项目负责人确立了以下方向：

- 采用"路径三·认知激活架构"：通过扩散激活算法在记忆图谱上唤醒相关子图，而非简单的 Top-K 向量检索。
- 唤醒后的记忆节点需要被"编织"成连贯的、可被主模型消费的上下文，而非直接拼接原始数据碎片。
- 编织过程需要兼顾**事实准确性**与**联想自然度**。

本文档定义"记忆编织器（Memory Weaver）"的分层架构，明确各层职责边界、输入输出契约及降级策略。

---

## 2. 设计目标

| 编号 | 目标 | 优先级 |
| :--- | :--- | :--- |
| G-1 | 编织结果必须忠于原始记忆节点的事实内容，不得凭空捏造 | P0 |
| G-2 | 纯代码编织路径必须零 LLM 调用，延迟 < 10ms | P0 |
| G-3 | 小模型润色路径必须作为可配置项，默认关闭 | P0 |
| G-4 | 编织器不得修改、删除或新增记忆节点，仅做只读消费 | P0 |
| G-5 | 编织结果应具备叙事连贯性，支持"联想感" | P1 |
| G-6 | 编织失败时必须降级，不得阻塞主认知循环 | P0 |

---

## 3. 架构概览

```
┌─────────────────────────────────────────────────────┐
│              Immediate Cognition（主认知循环）         │
│                                                     │
│  Stimulus ──► Memory Router ──► [Activated Subgraph]│
│                                       │             │
│                                       ▼             │
│                              ┌─────────────────┐    │
│                              │  Memory Weaver   │    │
│                              │                 │    │
│                              │  Layer 1:       │    │
│                              │  Fact Weaver    │    │
│                              │  (纯代码,必选)   │    │
│                              │       │         │    │
│                              │       ▼         │    │
│                              │  Layer 2:       │    │
│                              │  Association    │    │
│                              │  Polisher       │    │
│                              │  (小模型,可选)   │    │
│                              └────────┬────────┘    │
│                                       │             │
│                                       ▼             │
│                              [Memory Stream]        │
│                                       │             │
│                                       ▼             │
│                              Context Assembler      │
│                              (注入主模型 Prompt)     │
└─────────────────────────────────────────────────────┘
```

**数据流方向**：单向只读。编织器从激活子图读取数据，输出记忆流，不写回记忆存储。

---

## 4. 输入契约：激活子图（Activated Subgraph）

编织器的输入由上游"扩散激活算法"产出，结构如下：

```
ActivatedSubgraph {
    stimulus_summary: string,          // 当前刺激的摘要
    nodes: [ActivatedNode],            // 被激活的节点列表（已按激活分降序）
    edges: [ActivatedEdge],            // 被激活的边列表
    activation_metadata: {
        total_energy: float,           // 总激活能量
        hop_depth: int,                // 扩散跳数
        timestamp: datetime            // 激活时间
    }
}

ActivatedNode {
    node_id: string,
    node_type: enum(episodic, semantic, emotional, intention, dream),
    narrative_summary: string,         // 预生成的叙事摘要（写入时已固化）
    activation_score: float,           // 0.0 ~ 1.0
    emotion_tag: string | null,
    created_at: datetime,
    last_accessed_at: datetime
}

ActivatedEdge {
    source_id: string,
    target_id: string,
    relation_type: enum(causal, temporal, co_occurrence, emotional_link, semantic),
    weight: float                      // 0.0 ~ 1.0
}
```

**关键约束**：
- `narrative_summary` 必须在记忆写入（固化）阶段预先生成，编织器**不负责**生成摘要。
- 激活子图中的节点数量应有上限（建议 ≤ 20），由上游激活算法控制，编织器不做截断。

---

## 5. Layer 1：纯代码编织器（Fact Weaver）

### 5.1 职责
将激活子图中的节点和边，按照预定义的模板和排序规则，拼接为"记忆骨架（Fact Skeleton）"。

### 5.2 核心规则
1. **排序**：节点按 `activation_score` 降序排列；同分时按 `created_at` 降序（近期优先）。
2. **边关系映射**：根据 `relation_type` 选择连接模板。
3. **零幻觉**：仅使用 `narrative_summary` 中已有的文本，不添加任何新信息。
4. **幂等性**：相同输入必须产出相同输出。

### 5.3 连接模板（初始版本，可扩展）

| 边类型 | 模板 |
| :--- | :--- |
| `temporal` | "{source}。随后，{target}。" |
| `causal` | "{source}。这导致了{target}。" |
| `co_occurrence` | "{source}。与此同时，{target}。" |
| `emotional_link` | "{source}。这种感受也关联到{target}。" |
| `semantic` | "{source}。与之相关的是，{target}。" |

### 5.4 输出
```
FactSkeleton {
    text: string,                      // 拼接后的记忆骨架文本
    source_node_ids: [string],         // 引用的节点 ID 列表（用于溯源）
    used_edge_count: int,
    truncated: bool                    // 是否因长度限制被截断
}
```

### 5.5 性能要求
- 延迟：< 10ms（20 个节点以内）。
- 无外部依赖，纯内存计算。

---

## 6. Layer 2：小模型润色器（Association Polisher）

### 6.1 职责
将 Layer 1 产出的"记忆骨架"润色为更连贯、更具"联想感"的"回忆流（Memory Stream）"。

### 6.2 启用条件
- **默认关闭**。
- 通过配置项 `memory.weaver.polisher.enabled` 控制。
- 开启时，需指定模型端点和超时时间。

### 6.3 严格约束
1. **禁止添加事实**：润色器不得引入输入骨架中不存在的事实、时间、地点、人物或情绪。
2. **仅允许语言修饰**：可添加连接词、过渡句、语气修饰。
3. **必须保留溯源**：输出中必须携带 `source_node_ids`，与 Layer 1 一致。
4. **超时降级**：若润色器响应超时（建议 ≤ 2s），直接降级为 Layer 1 输出。
5. **输出校验**：润色后的文本长度不得超过骨架文本的 2 倍（防止小模型"发散"）。

### 6.4 Prompt 模板（参考）
```
你是一个记忆润色器。
输入是一段由事实片段组成的记忆骨架。
你的任务是将这些片段连接成一段连贯的回忆。

严格规则：
- 绝对禁止添加任何输入中不存在的事实。
- 只允许添加连接词、过渡句和轻微的语气修饰。
- 保持第一人称视角。

输入骨架：
{fact_skeleton}

输出回忆：
```

### 6.5 输出
```
MemoryStream {
    text: string,                      // 润色后的回忆流（或降级为骨架文本）
    source_node_ids: [string],         // 溯源 ID（与 Layer 1 一致）
    polished: bool,                    // 是否经过润色
    polish_latency_ms: int | null,
    fallback_reason: string | null     // 若降级，记录原因
}
```

---

## 7. 配置项设计

```yaml
memory:
  weaver:
    # Layer 1 配置
    fact_weaver:
      max_nodes: 20                    # 单次编织最大节点数
      max_output_tokens: 500           # 骨架文本最大 Token 数
      sort_strategy: "activation_desc" # 排序策略

    # Layer 2 配置（可设置项）
    polisher:
      enabled: false                   # 默认关闭
      model_endpoint: ""               # 小模型端点
      model_name: ""                   # 模型名称
      timeout_ms: 2000                 # 超时时间
      max_output_ratio: 2.0            # 输出长度 / 输入长度 上限
      fallback_on_error: true          # 出错时降级为 Layer 1
```

---

## 8. 错误处理与降级策略

| 场景 | 处理方式 |
| :--- | :--- |
| 激活子图为空 | 返回空 `MemoryStream`，不注入任何记忆上下文 |
| 节点缺少 `narrative_summary` | 跳过该节点，记录警告日志 |
| Layer 1 拼接超长 | 按 `activation_score` 截断低分节点，标记 `truncated: true` |
| Layer 2 超时 | 降级为 Layer 1 输出，记录 `fallback_reason: "timeout"` |
| Layer 2 输出校验失败 | 降级为 Layer 1 输出，记录 `fallback_reason: "validation_failed"` |
| Layer 2 服务不可用 | 降级为 Layer 1 输出，记录 `fallback_reason: "service_unavailable"` |

**核心原则**：编织器的任何故障不得阻塞主认知循环。最坏情况下，主认知循环应在无记忆注入的状态下继续运行。

---

## 9. 模块边界

| 模块 | 职责 | 与编织器的关系 |
| :--- | :--- | :--- |
| Memory Network | 存储节点、边、叙事摘要 | 编织器的**只读数据源** |
| Activation Engine | 扩散激活算法，产出激活子图 | 编织器的**上游** |
| Memory Weaver | 将激活子图编织为记忆流 | 本文档定义的对象 |
| Context Assembler | 将记忆流注入主模型 Prompt | 编织器的**下游** |
| Immediate Cognition | 主认知循环 | 最终消费方 |

**禁止事项**：
- 编织器不得直接访问持久化存储，仅消费激活子图。
- 编织器不得修改激活子图的内容。
- 编织器不得调用主模型（大参数 LLM）。

---

## 10. 未决问题

| 编号 | 问题 | 状态 |
| :--- | :--- | :--- |
| W-OPEN-01 | 连接模板是否需要支持多语言？当前假设为中文。 | 待定 |
| W-OPEN-02 | `narrative_summary` 的生成规范需要在"记忆固化"模块中单独定义。 | 待定 |
| W-OPEN-03 | 润色器的小模型选型（本地部署 vs API 调用）需结合 Daemon 部署形态决定。 | 待定 |
| W-OPEN-04 | 是否需要为不同 `node_type`（episodic, emotional, dream 等）设计差异化的编织模板？ | 待定 |
| W-OPEN-05 | 激活子图的节点上限（20）是否合理，需结合实际激活算法的扩散范围验证。 | 待定 |

---

## 11. 审查备注

1. 本文档为**审查员建议草案**，基于项目负责人在讨论中确认的方向（路径三·认知激活架构、分层编织、小模型润色器作为可设置项）整理而成。
2. 本文档**未涉及**扩散激活算法的具体设计（属于上游模块），也未涉及记忆固化（写入）流程。这两部分需要单独的 ADR。
3. 在正式落库前，建议项目负责人：
   - 确认配置项的命名和默认值。
   - 确认连接模板的初始集合是否满足需求。
   - 确认未决问题的优先级和责任人。
4. 本文档不应被视为已冻结的架构决议。在项目负责人签字确认前，任何模块不得基于本文档开始实现。

---
