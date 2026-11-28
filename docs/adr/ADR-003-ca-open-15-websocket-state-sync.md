# ADR-003 — CA-OPEN-15 WebSocket 状态同步（Hybrid）

- **状态**：Proposed — Awaiting Owner Review
- **日期**：2026-11-28
- **决策者**：wblnn（项目所有者）
- **关联**：CA-OPEN-15 · CA-OPEN-01 P2 / ADR-002 · SH-009 · 冻结 Cognitive Architecture R1.5
- **基线**：`364f54f124c890ce6fc742c2c2f2af4d838a99d7`
- **说明**：本 ADR 记录 Owner 已确认的 Hybrid 方向，并提出外部协议建议。除明确标记为 Owner-confirmed 的内容外，其余均为 E1 recommendation，等待 Owner 审阅。

---

## 1. Context

CA-OPEN-15 要解决的是：已提交 Event / status 如何映射到 Daemon 外部接口，以及 P2 的“实时事件状态”目标是否需要改变当前 WebSocket pull 语义。

当前基线的事实：

- WebSocket 是 `soul.ws.v1`，首帧认证后发送 `hello` + 一次 Daemon `StatusView` snapshot；客户端只可发送 `pull` 获取新 snapshot。
- 当前 snapshot 不包含 Event 状态；Event 只能通过 HTTP 只读路由查询。
- 没有 Event push、订阅、replay 或 cursor。
- ADR-002 已接受内部 Event 通知方向：Outbox 类持久化、at-least-once、消费者幂等、Persona 内顺序优先；内部通知只表达已提交最终状态。
- ADR-002 **实现未开始**；当前没有 Outbox、通知分发器或 WS 订阅接口。
- Owner 已确认外部采用 **Hybrid = Snapshot + Push + Pull**。

当前实现和测试证据：

- `apps/soul-daemon/src/api/ws.ts` L108–L184、L429–L430；
- `apps/soul-daemon/src/api/ws-protocol.ts` L78–L143；
- `apps/soul-daemon/src/api/server.ts` L76–L125；
- `apps/soul-daemon/src/api/daemon-api.ts` L66–L77、L196；
- `apps/soul-daemon/test/api-ws.test.ts` L407–L423、L523–L538、L579–L598、L844–L900；
- `docs/architecture/MODULES.md` L106、L109；
- `docs/architecture/OVERVIEW.md` L124、L130；
- `docs/PLAN.md` L122、L386；
- `docs/architecture/DATA-MODEL.md` L773；
- 冻结 R1.5 L413、L657、L671、L675。

## 2. Current State

### 2.1 连接与认证

- 路由 `/v1/ws`，子协议 `soul.ws.v1`；
- Upgrade 前校验 Host/Origin、全局 token bucket、query token 拒绝、子协议；
- 首帧 `auth`，5 秒超时；
- 认证成功发送 `hello` + 一次 `snapshot`；
- 未认证 16 槽，已认证 32 槽。

### 2.2 Pull

- 认证后只接受 `{"type":"pull"}`；
- 响应完整 `snapshot`，仅含 `StatusView`；
- pull 在 in-flight 时合并为一次 dirty 补发；
- 没有参数、过滤、cursor、分页或 Event。

### 2.3 Snapshot 内容

`StatusView`：`phase`、`pid`、`startedAt`、`bootId`、`storeOpen`、`lockHeld`、`personaLifecycleAssembled`、`recovery`、`scheduler`、`components`、`capabilities`。

**不是 Event 状态。**

### 2.4 Push / Event 可见性

- 没有 server push、event/delta 消息、订阅、replay；
- Event 状态只能通过 HTTP 只读接口；
- `DATA-MODEL §7` 的“广播”是目标措辞，不是实现。

### 2.5 Backpressure / 生命周期

- 出站队列 64 条 / 1 MiB，超限 1013 `slow_client`；
- 入站帧 4096 bytes；
- drain 发送 `shutting_down` 后 close 1001；
- API close terminate 剩余连接。

## 3. Owner Decision（A. 已确认，不得重新开放）

以下为 Owner 已确认的方向：

1. **Hybrid = Snapshot + Push + Pull**。
2. 连接并认证后，服务端提供权威初始 Snapshot。
3. 服务端 Push 已提交的 Event 状态通知。
4. 客户端保留 Pull，用于主动查询、校准与恢复。
5. Reconnect 后重新获取权威 Snapshot；不得假定断线期间 Push 完整送达。
6. 外部 WebSocket 只消费内部通知机制，不直接耦合 Persistence 事务写入。
7. Push 内容受 ADR-002 约束：只通知权威事务成功提交后的 Event 最终状态；内部可靠性为 Outbox 类、at-least-once、消费者幂等；内部失败不回滚 Event，订阅者隔离。

**不重新讨论 Pull-only 或 Push-only 作为主方向。**

## 4. E1 Recommendations（B. 等待 Owner 审阅）

### 4.1 Protocol version

**推荐：新增 `soul.ws.v2`，保留 `soul.ws.v1` 的 status-only pull 行为。**

理由：

- Hybrid 需要新的握手/订阅、Event snapshot、Push、cursor/revision 语义；
- v1 当前只有 `hello` / `snapshot` / `shutting_down`，没有兼容的 push 容器；
- 直接给 v1 增加消息类型会让旧客户端面对未知消息；当前客户端行为没有仓库内实现可证明“旧客户端会安全忽略”；
- 服务端可先同时支持 v1/v2，再让新客户端选择 v2，避免强制迁移。

替代方案：

- 在 v1 增加消息类型：实现成本低，但兼容性证据不足；拒绝作为默认建议。
- 新端点：隔离更强，但引入第二套连接/认证；不推荐。

这不是 Owner 已确认内容；需要 Owner 批准。

### 4.2 Subscription scope

**推荐：v2 `auth` 增加可选 `subscription`；未提供时默认订阅当前 token 可访问的全部 Persona。**

建议形状（语义草案，不是最终字段冻结）：

```json
{
  "type": "auth",
  "token": "...",
  "subscription": {
    "personaIds": ["psn_..."],
    "sessionIds": ["ses_..."]
  }
}
```

规则：

- `subscription` 可选；缺省 = 当前 token 可访问的全部 Persona；
- `personaIds` / `sessionIds` 只做**收窄**，不得扩大当前 token 的访问范围；
- 当前 token 是全局管理 Token；本 ADR 不假设存在细粒度 Persona 权限系统，也不新增权限模型；
- 一个连接一个订阅；首版不支持运行中动态改订阅，变更订阅应重连或由后续协议明确；
- 非法 ID / 未授权范围：关闭连接，不发送数据；
- `sessionIds` 是可选过滤；`null` session 的 Event 是否属于过滤范围必须明确，建议默认排除，除非显式允许。

Owner 需要确认默认范围和是否首版支持 session filter。

### 4.3 Snapshot content

**推荐：保留现有 `snapshot` 作为 Daemon StatusView；新增独立的 `event_snapshot` 消息，不把 Event 数据塞进 StatusView。**

理由：

- 当前 snapshot 是操作状态，混入 Event 行会破坏其现有小型、稳定的语义；
- Event 数量可能大，必须有分页/边界；
- 单独消息便于 v1 保持兼容、v2 客户端按需处理。

建议 `event_snapshot` 语义：

- `snapshotId`：本次快照的不透明边界标识；不是 Outbox ID，也不是数据库主键；
- `events`：当前已提交 Event 的当前状态行（最小字段至少包含 `personaId`、`eventId`、`status`、`statusReason`，可包含 `sessionId` 和 `sequence`）；
- `cursor` / `hasMore`：分页；每页有界；
- 每个 Persona 的 `watermark` / `sequence`：该快照覆盖到的最后 Event 序列；
- **权威范围**：仅对订阅范围内、该 `snapshotId` 读取边界上的“当前 Event 状态”权威；不声称恢复历史状态转换或无限期历史；
- 历史/分页查询仍可使用 HTTP Event Read；WS snapshot 不应变成无限全量历史。

**Event Snapshot 的范围建议：** 订阅范围内当前 Event 行，按 Persona + Event 稳定排序，分页返回；不返回正文、摘要、Archive 内容。是否包含所有终态历史、还是仅活动 + 有限终态窗口，必须由 Owner 明确；本 ADR 不暗示无界保留。

Snapshot 与 Push 的边界见 §4.5。

### 4.4 Push message contract

**推荐：`event_status` 消息，只携带已提交 Event 最终状态；不暴露 Outbox ID。**

建议语义字段：

```json
{
  "type": "event_status",
  "personaId": "psn_...",
  "eventId": "evt_...",
  "status": "accepted",
  "statusReason": null,
  "sequence": 42
}
```

规则：

- 字段来源为 ADR-002 的最小集合：`personaId`、`eventId`、`status`、`statusReason`；
- `sequence` 是外部协议可识别的 Persona 内单调序列；不是 Outbox ID，不暴露内部 Schema；
- 不携带正文、摘要、模型内容、Archive 内容；
- 一条消息一个 Event 状态（首版不要求批量）；
- 同一状态重复可重发；客户端按 `(personaId, eventId, sequence)` 幂等；
- 客户端不得依赖 Outbox ID、内部通知 ID 或数据库行版本。

Owner 需要确认：是否接受每 Persona `sequence` 作为外部契约，以及是否需要消息级 `snapshotId`。

### 4.5 Snapshot / Push synchronization

**推荐：`snapshotId` + 每 Persona `sequence` 边界。**

规则：

1. 初始 `event_snapshot` 的所有页面共享同一个 `snapshotId` 和每 Persona watermark；
2. `sequence <= watermark` 的 Push 客户端必须忽略（重复或旧状态）；
3. `sequence > watermark` 的 Push 可以应用；
4. Snapshot 分页期间发生提交：该提交的序列应大于 watermark，后续 Push 可补；不得把未包含在 Snapshot 中的状态当作已覆盖；
5. Pull 产生新的 `snapshotId`；客户端以新 snapshot 替换旧状态，而不是把新旧增量混合；
6. Push 延迟/乱序：按 Persona sequence 处理；低于当前已应用 sequence 的消息忽略；缺口触发 Pull/Snapshot；
7. 不要求全局顺序；不引入全局 revision 作为协议要求。

Open：`snapshotId` 如何生成、是否持久、分页期间读取边界如何实现，是实现设计；但 `snapshotId` / watermark 的**外部语义**属于协议契约。

### 4.6 Pull semantics

**推荐：v2 `pull` 触发一次新的、受订阅范围限制的快照刷新；可带 `cursor` 继续事件分页。**

规则：

- `pull` 不是历史重放，不承诺返回断线期间所有中间状态；
- 无参数：返回新的 `status` snapshot + `event_snapshot` 第一页（或新 snapshot 标识）；
- 带 `cursor`：继续同一 `snapshotId` 的下一页；
- 每页有界；`hasMore` / `cursor` 明确；
- 不能无界返回全部 Event；
- HTTP Event Read 继续承担历史/深分页查询；WS Pull 面向当前状态校准；
- Pull 与 Push 并发时，新 snapshot 的 watermark 生效；旧 Push 按 §4.5 忽略。

精确请求字段和是否允许 `personaIds` 在 Pull 上重复过滤，需要 Owner 确认；实现细节可留。

### 4.7 Reconnect and gap recovery

**推荐：Reconnect = auth + subscription + new Snapshot；不做无限期 replay。**

- 新连接必须重新认证；
- 认证/订阅完成后，先发 `hello` + status snapshot + event snapshot（分页），再接收 Push；
- 客户端以新 snapshot 替换本地状态；
- 旧连接遗留的 Push 一律按新连接/新 snapshot 丢弃或按 watermark 忽略；
- 不承诺断线期间 Push 完整；
- 不提供无限期历史 replay；缺口通过新 snapshot 修复；
- 是否提供有限 replay/window 是后续扩展，不是本 ADR 的首版承诺。

### 4.8 External delivery guarantee

**推荐：外部 Push 为“连接期间尽力推送”，不承诺断线期间送达；重复可能，客户端幂等；Snapshot 是最终校准。**

理由：

- ADR-002 的 at-least-once 是内部通知可靠性方向；外部 WS 连接有独立故障/背压/关闭；
- 现有 WS 没有 ack/replay；强 at-least-once 外部保证会引入额外协议；
- Owner 已明确不假设断线 Push 完整；
- 客户端重连 Snapshot 能恢复当前状态。

Owner 需要确认：接受“外部 Push 不保证断线期间送达”，还是要求外部 at-least-once/replay。

### 4.9 Backpressure

**推荐：复用现有 64 条 / 1 MiB 出站队列；超限继续 1013 `slow_client` 关闭；不引入无界队列，不静默丢弃。**

- 关闭后客户端通过 Reconnect + Snapshot 恢复；
- 不新增独立 Push 队列；
- 不在首版对同 Event 状态做静默合并；如需合并，必须保留最终状态并明确 sequence，不能丢失可观察状态；
- 具体消息速率/告警阈值属于实现。

### 4.10 Subscription changes

**推荐：首版一个连接一个固定订阅；不支持运行中动态更换订阅；变更通过重连。**

理由：

- 避免订阅变更与 snapshot/push 边界的额外竞态；
- 当前没有细粒度授权系统；
- 后续可增加 `subscribe` 控制消息，但不在本 ADR 首版承诺。

### 4.11 Errors and lifecycle

沿用现有 close 语义，并为 v2 新增明确结果：

| 场景 | 建议 |
|---|---|
| 认证失败/超时 | 1008 `auth_timeout` / `unauthorized` / `invalid_auth` |
| 非法消息/JSON | 1003 `invalid_json` / `unknown_message` |
| 非法订阅 | 1003 `invalid_subscription`（格式）或 1008 `forbidden_subscription`（授权） |
| 内部通知订阅故障 | 建议新增 v2 `1011 internal_error` / `notification_unavailable`；v1 不受影响 |
| 慢客户端 | 1013 `slow_client` |
| 帧过大 | 1009 `frame_too_large` |
| Daemon drain | 先停止 Push 生产/订阅，发 `shutting_down`，close 1001 |
| API close | 停止订阅、终止剩余连接；保留现有资源保护 |

- Push 发送失败：关闭该连接；不把发送失败回滚 Event；
- API drain 时不再产生新 Push；未发送通知不作为已送达；
- 通知订阅者释放必须在连接关闭/服务关闭时执行；
- 不改变现有 `shutting_down` 和 1001 语义。

### 4.12 Message size

**推荐：继续使用现有 4096-byte 入站上限；v2 `event_snapshot` 分页必须保证单页编码后不超过实现定义的安全上限（建议与现有出站队列/帧策略相容），不能把无界 Events 放入一帧。**

具体页面大小/字段编码由实现任务决定；协议要求有界分页。

## 5. Protocol Contract

| 项目 | Owner-confirmed | E1 recommendation | 需要 Owner 批准 |
|---|---|---|---|
| Hybrid Snapshot+Push+Pull | 是 | — | 已确认 |
| 初始权威 Snapshot | 是 | 扩展为 status + event snapshot 分页 | 事件快照范围/边界 |
| Push 已提交 Event 状态 | 是 | `event_status` + Persona sequence | 字段/序列 |
| 保留 Pull | 是 | 新 snapshot 刷新/分页 | 精确请求 |
| Reconnect 重新 Snapshot | 是 | 不做无限 replay | 是否有限 replay |
| 内部通知边界 | 是 | 只消费 ADR-002，不直接写 Persistence | 已确认 |
| v2 subprotocol | — | 新 subprotocol，v1 保留 | 是 |
| 订阅范围 | — | auth 可选 subscription；默认全部可访问 | 是 |
| Snapshot/Push 边界 | — | snapshotId + Persona sequence | 是 |
| 外部 Push 保证 | — | 连接期间尽力；不保证断线 | 是 |
| Backpressure | — | 复用现有队列，slow client 1013 | 是 |
| 动态改订阅 | — | 首版不支持；重连 | 是 |

## 6. Alternatives

| 方案 | 结论 |
|---|---|
| 扩展现有 `soul.ws.v1` 消息 | 实现成本较低，但旧客户端兼容性无证据；不作为默认建议 |
| 新 subprotocol `soul.ws.v2` | 推荐；v1 保留，服务端可同时支持 |
| 新独立端点 | 认证/生命周期重复，收益不足；不推荐 |
| 把 Event 塞进现有 StatusView snapshot | 单消息可能无界，破坏 StatusView 现状；不推荐 |
| 不提供 Event push，仅 Pull | Owner 已选择 Hybrid；不作为主方向重新提出 |
| 外部强 at-least-once + ack/replay | 可靠但复杂度高；首版不推荐，除非 Owner 要求 |

## 7. Consequences

**正面：**

- v1 客户端可继续 status-only pull；v2 客户端获得 Hybrid。
- Event Snapshot 与 Push 分离，避免把历史/大批量塞入 StatusView。
- Snapshot watermark + Persona sequence 提供可解释的重连恢复边界。
- ADR-002 内部通知与外部协议解耦。

**代价与风险：**

- 新 subprotocol、事件快照分页、订阅、序列和重连协议需要实现与测试；
- Event Snapshot 范围/保留策略仍需 Owner 决定；
- 外部 Push 没有断线保证，客户端必须正确实现 Snapshot 替换；
- v2 客户端与 v1 客户端需长期共存；
- 若内部 Outbox/通知分发器未实现，v2 无法真正提供 Event Push。

## 8. Open Questions

1. Event Snapshot 是否包含全部当前 Event 行，还是仅活动/有限终态窗口？
2. `sequence` 是否由内部 Outbox/Persona 顺序提供？外部语义已建议 Persona 内单调，实现未定。
3. `snapshotId` 的生成/持久化/分页读取边界。
4. `pull` 精确消息字段、过滤、cursor 和分页上限。
5. 订阅默认范围、`sessionIds` 过滤、`null` session 语义、动态变更。
6. 外部 Push 是否需要 ack/replay，还是本 ADR 的“连接期间尽力”足够。
7. `1011 internal_error` 是否作为 v2 新 close code。
8. Event snapshot 单页大小/总条数上限。
9. `soul.ws.v2` 部署顺序和客户端迁移策略。
10. 是否保留 v1 的 status-only pull 以及支持期限。

## 9. Implementation Boundary

以下不属于本 ADR 的已批准实现：

- Outbox Schema / Migration；
- 通知 ID 生成与幂等键；
- Dispatcher 的领取/租约/并发/重试/死信/清理；
- Outbox 索引和内部队列；
- 具体性能阈值/基准；
- WebSocket Push 代码；
- Event Snapshot 的查询实现；
- person sequence 的持久化实现（但外部语义已建议）。

本 ADR 只提出外部协议契约建议；不授权实现。

## 10. Compatibility and Migration

- v1：保持 `soul.ws.v1` 现有 status-only pull，不发送 event snapshot/push。
- v2：`soul.ws.v2`，支持 Hybrid。
- 服务端应先发布双协议支持，再迁移客户端。
- v2 的 `snapshot` 仍可复用现有 status 语义；新增 `event_snapshot` / `event_status` 消息。
- v1 客户端遇到未知消息的风险不适用于 v2；不为 v1 增加新消息类型。
- 迁移与灰度不由本 ADR 实现。

## 11. References

- ADR-001：`docs/adr/ADR-001-independent-runtime.md`
- ADR-002：`docs/adr/ADR-002-ca-open-01-p2-event-status-notifications.md`
- CA-OPEN-15 E0 只读审查记录（2026-11-28，未入仓）
- `docs/architecture/MODULES.md` L106、L109
- `docs/architecture/OVERVIEW.md` L124、L130
- `docs/architecture/DATA-MODEL.md` L773
- `docs/PLAN.md` L122、L386
- `apps/soul-daemon/src/api/ws.ts` L108–L184、L429–L430
- `apps/soul-daemon/src/api/ws-protocol.ts` L78–L143
- `apps/soul-daemon/src/api/server.ts` L76–L125
- `apps/soul-daemon/src/api/daemon-api.ts` L66–L77、L196
- `apps/soul-daemon/test/api-ws.test.ts` L407–L423、L523–L598、L844–L900

**本 ADR 是 Proposed 草案；不代表 Hybrid 已实现，不代表 CA-OPEN-15 已关闭，也不授权 WebSocket Push 或 Outbox 实现。**
