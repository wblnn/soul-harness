# CA-OPEN-15 — WS v2 服务端验收记录

**状态：Owner 已签署（2026-12-10，PASS）；CA-OPEN-15 关闭延后，待真实客户端端到端。**

本记录是 E1–E7 服务端整批验收记录，不是 CA-OPEN-15 关闭记录。

| 项目 | 内容 |
|---|---|
| 范围 | E1–E7 的 WS v2 服务端实现与文档 |
| 基线 | `b2425a1325ea4c75e73acebd287fbb0e16290ba8` |
| 关联 | ADR-002、ADR-003、P2-WSV2-PLAN |
| 日期 | 2026-12-10 |

本记录记录三态与边界，不替代各批独立审查记录；Owner 签署见 §6。

---

## 1. 三态

### 1.1 代码已合并

**是。** PR #42–#54 已合并到 `main`。

```text
#42  E1  Contracts / wire / 子协议协商
#43  E2  Persistence 只读 Snapshot 边界
#44  E3  Runtime Snapshot / C6 / projection 装配
#45      DOC-SYNC-02（文档）
#46  E4-0 Persistence 审计与断连状态原语
#47  E4a Runtime subscriber 生命周期门面 / consumer 路由
#48  E4b-0 E3 membership-only authoritative read
#49  E4b-i Daemon v2 连接 / 首帧 / live Push / C6 / D-C
#50  E4b-ii 重启宽限收敛 / claim 收口 / drain 硬化
#51  E5    Pull / 局部恢复 / 背压
#52  E6    管理 HTTP API
#53  E7a   v2 参数 env 配置化 / 校验 / 故障注入收口
#54  E7b   Runbook / plan 注记（文档）
```

其中 #45、#54 是文档批次，不是新增服务端能力。

### 1.2 独立审查

**各批独立审查结论为 PASS。** 本记录只记录该三态结论；具体审查意见、测试证据和日期以各批 PR / 审查记录为准。

PASS 是各批独立审查的结论，已作为 Owner 整批验收的输入。

### 1.3 Owner 整批验收

**已签署（2026-12-10，PASS）。**

CA-OPEN-15 关闭延后，待真实客户端端到端。本记录签署只覆盖 E1–E7 服务端整批验收：

- 不把 CA-OPEN-15 标为关闭；
- 不把签署写成 P2 整阶段完成；
- 不把本文当作 v2 客户端或 Studio 的验收依据。

---

## 2. ADR-003 覆盖摘要

已实现的 WS v2 服务端范围与 ADR-003 的 Owner-confirmed 决策对应如下：

| ADR-003 决策 | 实现摘要 |
|---|---|
| Hybrid = Snapshot + Push + Pull | `/v1/ws` 协商 v2；首帧 Snapshot；连接期 Push；全量/局部 Pull |
| v2 与 v1 并存 | `soul.ws.v1` status-only 行为保留；`soul.ws.v2` 独立承载 Event 投影 |
| 认证后权威 Snapshot | Bearer 首帧认证；注册后按 S/H 发送 event_snapshot 分页 |
| Snapshot = 活动 Event + 有限终态窗口 | E2/E3 同读口径；scope 表达 cutoff/数量边界 |
| Push 只表达已提交最终状态 | `event_status` 由内部通知 claim 驱动；不暴露 Outbox ID |
| Persona 级 sequence | 每 Persona 独立；E5 projection 保证顺序/水位 |
| 外部 best-effort | 重连重新取 Snapshot；不承诺断线补偿或外部 at-least-once |
| 单 Persona 局部恢复 | gap/overflow 暂停该 Persona，`projection_invalidation`，局部 Pull 恢复；不关整连接 |
| 连接级背压 | 64 条 / 1 MiB；慢客户端 1013，不反压其他连接/提交 |
| C6 membership | 独立 `projection_membership` enter/exit/tombstone；sweep 经 authoritative membership |

不属于 ADR-003 覆盖、但属于本服务端范围的内容：

- P2-WSV2-PLAN §6 的 D-C：断连宽限、审计、重启收敛；
- E6 管理 HTTP API；
- E7a 参数 env 配置化。

---

## 3. Owner 委托裁决（2026-12-09）

Owner 将以下三项委托审查方裁决，落盘为：

### 3.1 订阅默认范围 / Session filter

- `personaIds` 缺省 = 该 token 可访问的全部 Persona。
- Session filter 首版不实现。
- 若后续引入 Session filter，必须另行定义过滤流序列或显式过滤标记，不能直接复用 Persona sequence 的“无空洞”语义。

### 3.2 管理 API 路径 / actor / operationId

- 采用 P2-WSV2-PLAN §8.2 的建议路径。
- actor 取请求体的显式字段；Bearer token 只认证，不推断 actor。
- operationId 可选，由调用方提供。
- 未来细粒度身份模型另行设计。

### 3.3 v1 支持期限 / 迁移节奏

- v1 保留。
- 退场待生产 v2 客户端与迁移完成。
- 具体日期与顺序由后续生产迁移决定，不在本记录中擅自定。

以上三项为 **Owner 委托审查方裁决**，不是审查方自行改写 ADR 或扩大协议范围。

---

## 4. 结转低项

以下项目不阻塞本次服务端验收摘要，但需在后续批次或生产迁移中处理：

- v2 客户端状态机、重连策略、局部恢复客户端实现不在本范围。
- Studio、CLI、Adapter 出站、Adapter SDK 不在本范围。
- P2 整阶段（含所有客户端与部署）验收不在本记录范围。
- v2 客户端迁移与 v1 退场执行未完成。
- Session filter 未实现，且不得用当前 Persona sequence 直接模拟。
- 细粒度 actor 身份与权限模型未实现。
- 管理 API 响应是 Daemon 本地形状，未新增 Contracts schema。
- v2 专用运行指标目前以日志元数据为主；未新增独立指标面板。
- 外部 at-least-once、无限 replay、历史状态转换回放均不承诺。
- Owner 签署保留项：`statusReason` 带外暂存；相关 ID 使用 `Math.random`；runbook §6 鉴权表述需后续校正。

---

## 5. 边界声明

**包含：**

- E1–E7 的 WS v2 服务端协议、Snapshot、Push、C6、Pull、D-C、管理 API、参数配置与 runbook。

**不包含：**

- v2 客户端状态机与客户端迁移。
- Studio。
- v2 客户端生产部署。
- P2 整阶段验收。
- CA-OPEN-15 的最终关闭。
- 架构状态文档同步由 DOC-SYNC-04 独立完成，不属于本验收记录的对象。

---

## 6. Owner 整批验收签署

| 项目 | 内容 |
|---|---|
| Owner | wblnn |
| 日期 | 2026-12-10 |
| 验收结论 | PASS |
| 保留项 | 无阻塞保留项；结转低项见 §4（statusReason 带外暂存、相关 ID 用 Math.random、runbook §6 鉴权表述）。CA-OPEN-15 关闭延后为独立决定，待真实客户端端到端 |
| 签署方式 | Owner 书面确认；本记录如实落盘 |

**本表必须由 Owner 填写；审查方不得代签。**
