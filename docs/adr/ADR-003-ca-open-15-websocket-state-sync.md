# ADR-003 — CA-OPEN-15 WebSocket 状态同步（Hybrid）

- **状态**：Accepted（Owner 已批准协议方向；具体实现未开始）
- **批准记录**：PR #28 已由项目所有者合并；Owner Review 完成。协议方向已批准，不代表实现、验收或 CA-OPEN-15 关闭。
- **日期**：2026-11-28
- **决策者**：wblnn（项目所有者）
- **关联**：CA-OPEN-15 · CA-OPEN-01 P2 / ADR-002 · SH-009 · 冻结 Cognitive Architecture R1.5
- **基线**：`364f54f124c890ce6fc742c2c2f2af4d838a99d7`
- **修订**：R1.3 — 落地 Owner 协议决策、`eventSnapshot` 可配置边界、1011/1013 统一与 Persona 局部恢复
- **说明**：本 ADR 记录 Owner 已批准并合并的 Hybrid 方向；除明确标记为 Owner-confirmed 的内容外，仍保留 E1 recommendation 与实现设计的区别。具体实现尚未开始。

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
8. **新增 `soul.ws.v2` 承载 Hybrid；v1 保持现有 status-only pull，服务端保留 v1 兼容能力；不向 v1 偷渡新的 Push 消息类型。**
9. **Per-Persona 连续 sequence 作为外部协议契约**：每 Persona 独立递增，不定义跨 Persona 全局顺序；同一 Persona 的已提交状态变化不得有 intentional gap；sequence 与 Event 最终状态提交及内部通知记录的原子性要求一致；不暴露 Outbox ID 或内部数据库实现。
10. **外部 Push 只保证连接期间尽力推送，不保证断线期间送达**；允许重复，客户端必须幂等；Reconnect 后通过新 Snapshot 校准；不承诺无限 replay 或外部 at-least-once；不把 ADR-002 的内部 at-least-once 写成外部 WebSocket 保证。
11. **Event Snapshot 采用活动 Event + 有限终态窗口**：活动 Event 必须完整；最近终态 Event 按有限窗口纳入；超出窗口的历史通过 HTTP Event Read 查询；Snapshot 是当前状态投影，不是历史状态转换记录。
12. **Persona gap recovery 优先单 Persona 局部恢复**：Persona A 出现 sequence gap 时优先用 `pull.personaIds=[A]` 恢复 A；暂停/隔离 A 的不可信后续状态；B 不应被无理由阻塞；普通单 Persona gap 不升级为整个连接故障；只有内部通知服务整体不可用或连接级协议完整性无法维持时才关闭连接。
13. **Event Snapshot 的终态窗口与资源上限采用可配置设计**：活动 Event 的完整性和协议语义固定；窗口大小、页大小、总条数/字节数、暂存队列上限是运行配置；配置调整不改变已开始的 Snapshot。

**不重新讨论 Pull-only、Push-only 或已确认的 v2 / sequence / best-effort / 窗口 / 局部恢复方向。**

## 4. Protocol Detail（A. Owner-confirmed / B. E1 recommendations）

### 4.1 Protocol version

**Owner-confirmed：新增 `soul.ws.v2`，保留 `soul.ws.v1` 的 status-only pull 行为。**

- v2 承载 Hybrid：订阅、Event snapshot、Push、watermark 和恢复语义；
- v1 保持现状，不接收 Event snapshot/Push，也不增加新的消息类型；
- 服务端保留 v1 兼容能力，并先发布双协议支持，再迁移客户端；
- 旧客户端不因 v2 的新消息类型而受影响。

实现层面的迁移顺序和 v1 支持期限仍待部署/迁移批次确定，但不改变上述协议版本决策。

### 4.2 Subscription scope

**推荐：v2 `auth` 增加可选 `subscription`；未提供时默认订阅当前 token 可访问的全部 Persona。**

建议形状（语义草案，不是最终字段冻结）：

```json
{
  "type": "auth",
  "token": "...",
  "subscription": {
    "personaIds": ["psn_..."]
  }
}
```

规则：

- `subscription` 可选；缺省 = 当前 token 可访问的全部 Persona；
- `personaIds` 只能**收窄**，不得扩大当前 token 的访问范围；
- 当前 token 是全局管理 Token；本 ADR 不假设细粒度 Persona 权限系统，也不新增权限模型；
- 一个连接一个订阅；首版不支持运行中动态改订阅，变更订阅应重连；
- 非法 ID / 未授权范围：关闭连接，不发送数据。

**Session filter 推荐不进入首版。** 原因不是实现困难，而是它与 sequence 的“无空洞”语义冲突：如果按 Session 过滤但仍使用 Persona 级 sequence，客户端看到的跳号可能来自过滤而不是丢失，无法区分。当前也没有 Session 级权限模型。若以后需要 Session 过滤，必须另行定义过滤流序列或显式过滤标记，不能直接复用本 ADR 的 Persona sequence。

Owner 需要确认默认范围和是否接受 Session filter 暂缓。

### 4.3 Snapshot structure and authoritative scope

**推荐：保留现有 `snapshot` 作为 Daemon StatusView；新增独立的 `event_snapshot` 消息，不把 Event 数据塞进 StatusView。**

`event_snapshot` 语义：

- `snapshotId`：本次快照的不透明边界标识；不是 Outbox ID，也不是数据库主键；
- `events`：当前 Event 的当前状态行，至少包含 `personaId`、`eventId`、`status`、`statusReason`，可包含 `sessionId` 和 `sequence`；
- `cursor` / `hasMore`：分页；每页有界；
- 每 Persona `watermark`：该快照边界对应的 sequence 高水位；
- 每 Persona `scope`：该快照覆盖的投影范围；
- `scope.complete`：该 Persona 声明范围内是否完整包含；
- `scope.olderTerminalOmitted`：是否排除了更老的终态历史；
- `scope` 必须表达本次**实际生效的时间 cutoff 和数量边界**（精确字段名/编码待实现）；硬资源上限导致窗口缩小时，必须反映缩小后的实际边界。

**Owner-confirmed：Event Snapshot 范围为活动 Event + 有限终态窗口。**

- 活动 Event 指当前未终态的 Event；
- 终态窗口**同时受时间边界和数量边界约束**；两项同时适用，任一限制先达到时即停止继续纳入更旧的终态 Event；具体值由可配置项决定；
- 不返回正文、摘要、Archive 内容；
- 不承诺恢复历史状态转换；只表达当前状态；
- 超出窗口的终态历史通过 HTTP Event Read 查询。

**不要使用含义模糊的 `truncated` 单独表达三件事。** `scope` 必须明确区分：

1. **声明范围**：哪些 Persona、哪些状态、什么终态窗口；
2. **范围内完整**：`scope.complete=true` 表示声明范围内所有当前记录都已返回；
3. **范围外省略**：`scope.olderTerminalOmitted=true` 表示更老的终态历史被有意排除，不是 Snapshot 失败；
4. **过滤**：订阅范围外的 Persona 不属于本次 Snapshot，不能据此删除其缓存。

**权威范围：** 仅对 `snapshotId` 边界上、订阅范围内、`scope` 声明的当前 Event **投影**权威；不对被窗口排除的终态历史权威，不对历史状态变化序列权威。

**为什么不是所有当前 Event 行：** 全量当前行恢复能力更强，但 Event 表会持续增长；分页只能限制单条消息，不能限制总快照规模和首次同步时延。该方案保留为备选，但不作为本 ADR 的已确认范围。

**为什么不是 active-only：** 会丢失最近终态，断线恢复体验差；Owner 已确认有限终态窗口作为折中。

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
- `sequence` 是外部协议可识别的 Persona 内单调序列；不是 Outbox ID；
- 不携带正文、摘要、模型内容、Archive 内容；
- 一条消息一个 Event 状态（首版不要求批量）；
- 同一状态重复可重发；客户端按 `(personaId, sequence)` 幂等；
- 客户端不得依赖 Outbox ID、内部通知 ID 或数据库行版本。

每 Persona `sequence` 已由 Owner 确认为外部契约；其分配/持久化实现见 §9。

### 4.5 Persona sequence semantics

**Owner-confirmed：Per-Persona、单调、连续、提交时分配的 sequence；不采用全局 sequence，不采用按订阅/过滤分配的 sequence。**

定义：

1. **作用域**：每个 Persona 独立；不是全局，也不是 `(Persona, subscription)` 或 Session 级。
2. **单调性**：同一 Persona 内严格递增；不同 Persona 之间没有顺序关系。
3. **分配时机**：与 Event 最终状态的权威提交、Outbox 记录在同一事务中分配；只为“最终状态发生变化”的提交分配；事务内中间状态不分配。
4. **与 Outbox 的关系**：可以使用内部 Outbox/Persona 计数器作为来源，但外部只暴露 sequence；Outbox ID/Schema 不进入协议。
5. **重复**：同一 sequence 的重发是重复通知；客户端按 `(personaId, sequence)` 幂等，不再分配新 sequence。
6. **空洞**：已提交且在订阅范围内的 Persona 流不应有 intentional gaps；若客户端看到 sequence 跳号，应视为可能丢失并触发 Snapshot 重同步。事务回滚不应消耗已提交的 sequence。
7. **过滤**：首版只支持 Persona 过滤，且 sequence 覆盖该 Persona 的全部 Event 状态通知；因此不会因为 Session 过滤产生跳号。
8. **快照 watermark**：Snapshot 的每 Persona `watermark` 是该边界的**sequence 高水位**，不是“快照中出现的最大行 sequence”；即使被终态窗口排除的通知没有出现在 Snapshot 行中，watermark 仍覆盖它们。
9. **客户端重同步**：重复 sequence 可忽略；sequence 跳号或高于 watermark 的异常缺口触发 Pull/Snapshot；不把“没有看到某 Event”自动当成丢失。

**如果未来加入 Session filter，不能直接沿用“无空洞”结论**；必须另行定义过滤流的 sequence 或显式过滤标记。这是本 ADR 暂缓 Session filter 的协议理由。

### 4.6 Snapshot / Push coordination

#### 4.6.1 内部订阅的生效保证（R1）

**协议要求：先订阅生效，再建立 Snapshot 读取边界。**

成功语义：

1. 服务端只有在内部通知订阅已经**成功注册并生效**后，才能发送本次连接的 `event_snapshot` 起始信息（`snapshotId`、`scope`、`watermark`）。
2. 订阅成功返回后，任何新的 Event 最终状态提交都必须至少一次进入该订阅；不能存在“注册完成但某次提交永远看不到”的窗口。
3. 内部订阅 API 的返回必须是“已注册且后续提交可见”的屏障，而不是“已发起注册”的占位返回。
4. 如果内部实现使用 Outbox cursor，订阅位置必须是已提交、可继续读取的 cursor；若使用进程内回调，注册必须在可能提交的写路径之外完成，并且注册完成后再建立 Snapshot 边界。

**与 Snapshot 边界的关系：**

- 订阅生效后，才建立单一一致 Snapshot 读取边界；
- Snapshot 的所有页面必须共享同一个读取边界（同一数据库读快照或等价物）；
- 每 Persona 的 `watermark` 必须从该同一读取边界取得，不能先读 watermark 再读数据，也不能用不同事务拼接；
- 内部 API 若不支持“同一边界返回数据 + 高水位”，必须返回失败并终止连接，不得用近似值。
- 在边界之后提交的 Event 必须获得大于 watermark 的 sequence，并进入订阅；在边界之前提交的 Event 已在 Snapshot 声明范围内或由 `olderTerminalOmitted` 说明，不能算“漏通知”。

**协议上的成功信号：** `event_snapshot` 起始页携带的 `snapshotId` 是“订阅已生效且 Snapshot 边界已建立”的信号；在它之前不得发送任何 Event 数据。

**订阅失败：**

- 内部订阅注册失败、超时、或无法证明注册已完成：在发送任何 Snapshot 页之前关闭连接，建议 `1011 internal_error` / `notification_unavailable`；
- 已发送部分 Snapshot 后才发现订阅失效：关闭连接，客户端丢弃 staging；
- 不允许“先发 Snapshot，再尝试订阅”，也不允许把不完整快照当成功。

**协议 vs 实现：**

- 协议要求：成功后无漏通知、边界一致、失败必须关闭；
- 内部 API 的具体注册机制、cursor、Outbox 表、锁和重试属于实现细节，不能反过来削弱协议要求。

#### 4.6.2 Watermark 的确定

- 每个 Persona 的 `watermark` = Snapshot 读取边界上该 Persona 的 **sequence 高水位**；
- Snapshot 行可以带有较低 sequence（例如活动 Event 的最后状态），watermark 仍取高水位；
- 所有 `event_snapshot` 页面来自同一个 `snapshotId` 边界；
- 任何在边界之后提交的 Event 必须得到大于 watermark 的 sequence，并在暂存队列中作为 Push 释放；
- 任何在边界之前提交的 Event 已包含在 Snapshot 的当前投影中，或在 scope 明确排除时由 `olderTerminalOmitted` 表达。

#### 4.6.3 暂存与切换

- 订阅建立到 Snapshot 完成之间的通知全部进入每连接暂存；不得先发 Push 再让 Snapshot 覆盖；
- Snapshot 完成后，在**每 Persona 的切换屏障**下，把暂存通知转入持续发送队列；
- `sequence <= watermark` 的通知丢弃（Snapshot 已覆盖或 scope 已声明）；
- `sequence > watermark` 的通知按 sequence 顺序发送；
- 暂存超过连接队列或暂存配置上限：按 1013 `slow_client` 关闭连接，客户端重连并重新取 Snapshot；
- 内部订阅在 Snapshot 完成前失败：关闭连接，丢弃暂存；
- 服务端可以选择在 Snapshot 完成前不发任何 Push；客户端仍需处理早到 Push。

#### 4.6.4 分页 Snapshot 与并发 Push 的客户端规则

场景：watermark 43，客户端收到 sequence 44 的 Push，然后收到包含该 Event 在 sequence 43 状态的 Snapshot 页面。

客户端状态机：

1. **暂存 Snapshot 页面**，不把页面逐页合并到 live state；
2. 分页期间收到的 Push 进入 **pending push**，不直接覆盖 live state；
3. 收到最后页后，校验 `snapshotId` 仍为当前；
4. 原子地用完整 Snapshot 替换 live state，并设置每 Persona watermark；
5. 按 sequence 顺序排出 pending push：`<= watermark` 丢弃，`> watermark` 应用；
6. 新 Snapshot 开始时旧 staging、pending 和 cursor 立即失效。

这样，旧页面 43 不能覆盖 Push 44：页面 43 只进入 staging，Push 44 在 pending；最终先应用 Snapshot 43，再应用 44。若 Snapshot 已包含 44，watermark >=44，44 被丢弃。

#### 4.6.5 新 Snapshot / 重复 Pull / stale_snapshot

- 每次 Pull 产生新的 `snapshotId`；旧 `snapshotId` 的页面和 cursor 立即失效；
- 旧 cursor 由服务端返回应用层 `stale_snapshot` 错误，**不关闭连接**；
- 客户端收到 `stale_snapshot` 后丢弃旧 staging/cursor，重新发起 Snapshot/Pull；
- 重复 Pull 只保留最新 `snapshotId`；不得混用两个快照；
- 并发 Pull 时最新 `snapshotId` 胜出；旧请求的 cursor 失效；
- 旧 Snapshot 的 cursor 不得继续使用。

### 4.7 Pull semantics

**推荐：v2 `pull` 触发一次新的、受订阅范围限制的 Snapshot 刷新；可带 `personaIds` 子集和 cursor。**

规则：

- `pull` 不是历史重放，不承诺返回断线期间所有中间状态；
- 无参数：返回新的 `status` snapshot + `event_snapshot` 第一页（或新 snapshot 标识）；
- `personaIds` 可选，用于只恢复某个 Persona；不得超出连接订阅范围；
- 带 `cursor`：继续同一 `snapshotId` 的下一页；
- 每页有界；`hasMore` / `cursor` 明确；
- 不能无界返回全部 Event；
- HTTP Event Read 继续承担历史/深分页查询；WS Pull 面向当前状态校准；
- Pull 与 Push 并发时，新 snapshot 的 watermark 生效；旧 Push 按 §4.6 忽略；
- 新 Pull 使旧 cursor 应用层 `stale_snapshot`；不关闭连接。

精确请求字段和分页上限需要 Owner 确认；实现细节可留。

### 4.8 Reconnect and gap recovery

**推荐：Reconnect = auth + subscription + new Snapshot；不做无限期 replay。**

- 单 Persona gap 优先局部恢复，不默认关闭整个连接；连接级内部通知故障才使用 1011。

- 新连接必须重新认证；
- 认证/订阅完成后，先建立内部通知订阅，再建立 Snapshot 边界、发 `hello` + status snapshot + event snapshot（分页）；
- 订阅失败按 §4.6.1 处理，不能先发快照；
- 客户端以新 Snapshot 替换本地状态；
- 旧连接遗留的 Push 一律按新连接/新 snapshot 丢弃或按 watermark 忽略；
- 不承诺断线期间 Push 完整；
- 不提供无限期历史 replay；缺口通过新 Snapshot 修复；
- 是否提供有限 replay/window 是后续扩展，不是本 ADR 的首版承诺。

### 4.9 External delivery guarantee

**Owner-confirmed：外部 Push 只保证连接期间尽力推送，不保证断线期间送达；重复可能，客户端幂等；Snapshot 是最终校准。**

- ADR-002 的 at-least-once 是内部通知可靠性方向；外部 WS 连接有独立故障/背压/关闭；
- 现有 WS 没有 ack/replay；强外部 at-least-once 会引入额外协议；
- Owner 已明确不假设断线 Push 完整；
- 客户端重连 Snapshot 能恢复当前状态；
- 本 ADR 不承诺无限 replay 或外部 at-least-once，不得把内部保证改写为外部保证。

### 4.10 Backpressure

**推荐：复用现有 64 条 / 1 MiB 出站队列；超限继续 1013 `slow_client` 关闭；不引入无界队列，不静默丢弃。**

- 关闭后客户端通过 Reconnect + Snapshot 恢复；
- 不新增独立 Push 队列；
- 首版不对同 Event 状态做静默合并；如需合并，必须保留最终状态并明确 sequence，不能丢失可观察状态；
- Snapshot 暂存与持续 Push 共用同一有界出站路径；不能因为 Snapshot 页大而绕过上限；
- `maxPendingPushMessages` / `maxPendingPushBytes` 是 staging 阶段的更严格子限制，不是额外叠加的独立队列预算，也不得扩大连接级 64 条 / 1 MiB 总预算；
- 具体消息速率/告警阈值属于实现。

### 4.11 Subscription changes

**推荐：首版一个连接一个固定订阅；不支持运行中动态更换订阅；变更通过重连。**

理由：

- 避免订阅变更与 Snapshot/Push 边界的额外竞态；
- 当前没有细粒度授权系统；
- 后续可增加 `subscribe` 控制消息，但不在本 ADR 首版承诺。

### 4.12 Errors and lifecycle

沿用现有 close 语义，并为 v2 新增明确结果：

| 场景 | 建议 |
|---|---|
| 认证失败/超时 | 1008 `auth_timeout` / `unauthorized` / `invalid_auth` |
| 非法消息/JSON | 1003 `invalid_json` / `unknown_message` |
| 非法订阅 | 1003 `invalid_subscription`（格式）或 1008 `forbidden_subscription`（授权） |
| 内部通知订阅故障 | 建议新增 v2 `1011 internal_error` / `notification_unavailable`；v1 不受影响 |
| 慢客户端 | 1013 `slow_client` |
| Snapshot 资源硬上限 | 应用层 `snapshot_too_large` / 不可完成；不得伪装 `scope.complete=true` |
| 帧过大 | 1009 `frame_too_large` |
| 旧 snapshot cursor | 应用层 `stale_snapshot` 错误消息；**不关闭 1003** |
| Daemon drain | 先停止 Push 生产/订阅，发 `shutting_down`，close 1001 |
| API close | 停止订阅、终止剩余连接；保留现有资源保护 |

`stale_snapshot` 建议编码为应用层错误消息，例如：

```json
{"type":"error","code":"stale_snapshot","snapshotId":"..."}
```

- `stale_snapshot` 是可恢复错误：客户端丢弃旧 staging/cursor，重新发起 Snapshot；
- 只有认证/JSON/未知消息/非法订阅/内部通知不可用/帧过大/慢客户端/drain 等无法继续当前连接的错误才关闭；
- Push 发送失败：关闭该连接；不把发送失败回滚 Event；
- API drain 时不再产生新 Push；未发送通知不作为已送达；
- 通知订阅者释放必须在连接关闭/服务关闭时执行；
- 不改变现有 `shutting_down` 和 1001 语义；
- `1011 internal_error` 仅用于“内部通知订阅/分发不可用导致无法保证本连接协议完整性”，不用于普通认证/慢客户端。

### 4.13 Message size

**推荐：继续使用现有 4096-byte 入站上限；v2 `event_snapshot` 分页必须保证单页编码后不超过实现定义的安全上限（建议与现有出站队列/帧策略相容），不能把无界 Events 放入一帧。**

具体页面大小/字段编码由实现任务决定；协议要求有界分页。

### 4.14 Persistent Push order（R2）

**推荐：每 Persona 一个持续串行队列；Snapshot 切换与实时通知进入同一个队列。**

- 同一 Persona 的 Push 必须按 sequence 严格递增发送；
- 不允许后到的较大 sequence 超越尚未发送的较小 sequence；
- 不同 Persona 之间不要求全局顺序，可以独立推进；
- Snapshot 完成后的暂存释放和实时通知进入必须在同一 **per-Persona cutover barrier** 下串行化：
  1. 冻结该 Persona 的暂存队列；
  2. 建立 live 状态和 watermark；
  3. 按顺序排出暂存；
  4. 新通知追加到同一队列尾部；
- 不能只在“暂存阶段”排序，然后让实时通知并发直接写 socket；整个连接生命周期都需要 per-Persona 串行发送。
- Dispatcher 可以多消费者、乱序到达；WebSocket 侧必须按 `(personaId, sequence)` 重排。若发现缺口，不能发送更大 sequence；应暂停该 Persona 的后续应用并优先做局部 Snapshot 恢复。普通单 Persona gap **不关闭整个连接**，也不使用 1011；只有内部通知服务整体不可用或连接级协议完整性无法维持时才关闭。其他 Persona 继续独立推进。

### 4.15 Multi-Persona state（R4）

**Owner-confirmed：Persona gap recovery 优先单 Persona 局部恢复；推荐每 Persona 独立状态、独立 watermark、独立 pending、独立 gap 检测。**

- Snapshot 中每个 Persona 有独立的 `scope` / `watermark`；
- 客户端为每个 Persona 保存独立的 `currentProjection`、pending Push、last sequence；
- 不同 Persona 之间没有全局顺序；
- Persona A 的缺口恢复不得无理由阻塞 Persona B；
- 缺口恢复优先使用 `pull.personaIds=[A]` 的局部 Snapshot；B 继续处理自己的有序 Push；
- 如果协议只能做全订阅 Snapshot，也必须按 Persona 分别应用，不能用一个 Persona 的 staging 阻塞其他 Persona 的已在途 Push；
- 多 Persona Snapshot 可以用一个 `snapshotId`，但 `personas[]` 中每一项必须有独立的 `watermark` 和 `scope`；不能只给一个全局 watermark。

### 4.16 Limited Snapshot projection replacement（R3）

**Owner-confirmed 范围：活动 Event + 有限终态窗口。E1 recommendation：`event_snapshot` 是该范围的“当前投影”，不是全量 Event 历史。**

四类记录必须区分：

1. **声明范围内**：订阅 Persona、活动 Event + 终态窗口内的当前记录；必须完整；
2. **终态窗口排除**：更老的终态记录；不属于本次投影，不能据此删除客户端历史；
3. **订阅过滤排除**：未订阅 Persona；不属于本次投影，不能触碰其缓存；
4. **客户端已有但新 Snapshot 未返回**：只从“当前投影”移除；如果它是范围外历史，保留在历史缓存；不能把“未返回”解释为“服务器删除了所有历史”。

客户端替换规则：

- 只暂存完整 Snapshot；`scope.complete=false` 的快照不得替换；
- 对每个 Persona，原子替换其 `currentProjection`：
  - 新投影中的记录插入/更新；
  - 旧投影中、新投影不再包含的记录从 `currentProjection` 移除；
  - 这些记录若属于历史/范围外缓存，保留，不删除；
- `scope` 必须显式描述范围；`scope.olderTerminalOmitted=true` 只表示历史被排除，不表示本次投影不完整；
- 范围外缓存由 HTTP Event Read 或其他明确接口管理；WS Snapshot 不授权删除历史缓存；
- 不用“记录未出现在响应”推断全局删除。

### 4.17 `eventSnapshot` configurable limits（Owner-confirmed）

Owner 已确认：终态窗口和资源上限采用**可配置设计**。协议语义固定，运行参数可调。

建议的配置组与字段（名称沿用现有 `DaemonConfig` / `CONFIG_ENV_VARS` 的 camelCase + `SOUL_` 风格；最终字段名/校验规则由实现设计确认）：

| 配置 | 用途 |
|---|---|
| `eventSnapshot.terminalMaxItemsPerPersona` | 每个 Persona 纳入 Snapshot 的终态 Event 数量上限 |
| `eventSnapshot.terminalMaxAgeMs` | 终态 Event 的时间窗口上限 |
| `eventSnapshot.pageSize` | 单页 Snapshot 的记录数量上限 |
| `eventSnapshot.maxItemsPerSnapshot` | 单次 Snapshot 的总记录数量硬上限 |
| `eventSnapshot.maxBytesPerSnapshot` | 单次 Snapshot 的总数据量硬上限 |
| `eventSnapshot.maxPendingPushMessages` | Snapshot 期间暂存 Push 的消息数量上限 |
| `eventSnapshot.maxPendingPushBytes` | Snapshot 期间暂存 Push 的数据量上限 |

对应环境变量的建议形式为 `SOUL_EVENT_SNAPSHOT_*`；实际名称如与现有配置结构冲突，应沿用现有风格，不新建第二套配置体系。

语义：

1. 活动 Event 不受终态窗口限制，必须完整纳入声明范围；
2. 终态窗口同时受数量和时间限制；达到任一限制即不再纳入更老记录；
3. `scope` 必须描述本次实际生效的时间 cutoff 和数量边界，不能只给一个含糊的 `olderTerminalOmitted` 布尔值而不说明范围；若硬资源上限导致窗口缩小，必须反映缩小后的实际范围，不能宣称原定窗口完整；
4. `scope.complete=true` 表示声明范围内完整，不表示包含全部历史 Event；
5. 窗口外历史被排除不等于 Snapshot 不完整；
6. 配置调整不改变已经开始的 Snapshot：同一个 `snapshotId` 的所有分页必须使用同一配置快照、同一读取边界和同一 scope；
7. 所有值必须有界；默认值、上下限和校验规则在实现设计中确定，不在本 ADR 发明数值。

**资源硬上限行为：**

- 活动 Event 超出 `maxItemsPerSnapshot` / `maxBytesPerSnapshot` 时，不得静默缩小活动 Event 范围后仍返回 `scope.complete=true`；必须返回明确的不可完成结果（例如 `snapshot_too_large`，精确字段待实现）；
- 客户端不得用不完整 Snapshot 替换当前可信投影；
- 终态窗口可因硬上限收缩，但必须把收缩后的**实际时间 cutoff 和数量边界**反映在本次 `scope` 中，并保持活动 Event 完整；
- 不允许通过静默缩小活动 Event 范围规避资源上限。

**暂存队列与既有出站队列：**

- Snapshot 暂存和持续 Push 都必须有界；
- 不引入无界的第二条 Push 队列；
- **每条连接共享现有 64 条 / 1 MiB outbound 预算**；Snapshot staging 与持续 Push 共用该预算，不设独立追加预算；
- `maxPendingPushMessages` / `maxPendingPushBytes` 是 staging 阶段的**更严格子限制**，不是额外叠加的独立队列预算；其值不得超过连接级预算；
- 不得因为 staging 子限制而扩大连接总预算；
- 暂存缓冲区或出站队列容量溢出属于 backpressure，使用 1013 `slow_client`；
- 不能把普通容量溢出描述成 1011 内部错误。

## 5. Protocol Contract

| 项目 | Owner-confirmed | E1 recommendation | 仍需 Owner/实现决定 |
|---|---|---|---|
| Hybrid Snapshot+Push+Pull | 是 | — | 已确认 |
| 初始权威 Snapshot | 是 | status + event snapshot 分页 | 字段结构 |
| Push 已提交 Event 状态 | 是 | `event_status` + Persona sequence | 字段结构 |
| 保留 Pull | 是 | 新 snapshot 刷新/分页；可局部 Persona | 精确请求 |
| Reconnect 重新 Snapshot | 是 | 不做无限 replay | 已确认方向 |
| 内部通知边界 | 是 | 只消费 ADR-002，不直接写 Persistence | 已确认 |
| v2 subprotocol；v1 保留 | 是 | v1 status-only | 已确认 |
| Per-Persona sequence | 是 | 连续、提交时分配、无全局顺序 | 持久化实现 |
| 外部 Push best-effort | 是 | 连接期间尽力；不保证断线 | 已确认 |
| Event Snapshot 范围 | 是 | 活动 Event + 有限终态窗口 | 窗口默认值 |
| Persona 局部 gap recovery | 是 | 优先 `pull.personaIds=[A]` | 请求字段 |
| `eventSnapshot` 可配置 | 是 | 窗口/页/总量/暂存上限 | 默认值/校验 |
| 订阅生效保证 | — | 先生效、后 Snapshot 边界；失败 1011 | 是 |
| Snapshot/Push 边界 | — | snapshotId + watermark + Per-Persona cutover | 是 |
| 持续 Push 顺序 | — | Per-Persona 串行；跨 Persona 独立 | 是 |
| 多 Persona 状态 | — | 独立 watermark/pending/gap | 是 |
| stale_snapshot | — | 应用层错误，不关闭连接 | 字段/编码 |
| 订阅范围 | — | auth 可选 subscription；默认全部可访问 | 默认范围 |
| Backpressure | — | 复用现有队列，slow client 1013 | 具体预算 |
| 动态改订阅 | — | 首版不支持；重连 | 是 |

## 6. Alternatives

### 6.1 Snapshot / Push coordination

| 方案 | 评价 |
|---|---|
| Snapshot 完成后再订阅 | 会漏掉 Snapshot 读取期间的提交；拒绝 |
| 先订阅、暂存通知、再 Snapshot | 推荐；无永久缺口，可用 watermark 释放 |
| 订阅后从内部 Outbox cursor replay | 也可行，但外部协议不暴露 Outbox；需要额外内部 cursor；可作为实现替代 |
| 只靠客户端“最终一致” | 不能保证恢复，不能作为协议 |

### 6.2 Event Snapshot 范围

| 方案 | 断线恢复 | 数据规模 | 分页复杂度 | 历史查询 | 职责 |
|---|---|---|---|---|---|
| 所有当前 Event 行 | 最强（当前行） | 大，持续增长 | 有界页但总页数大 | HTTP 仍可深查 | 完整当前状态，但成本高 |
| 活动 Event + 有限终态窗口 | 中（活动完整；老终态靠 HTTP） | 可控 | 可控 | HTTP 承担历史 | Owner 已确认 |
| 仅活动 Event | 弱（终态缺失） | 最小 | 简单 | HTTP 承担全部历史 | 最简单但不适合恢复 |
| 单一无界快照 | 强 | 不可控 | 无界 | — | 拒绝 |

### 6.3 Push order

| 方案 | 评价 |
|---|---|
| 依赖 Dispatcher 到达顺序直接写 socket | 多消费者下会乱序；拒绝 |
| 仅在 Snapshot 暂存阶段排序 | 不能保证连接生命周期；拒绝 |
| 每 Persona 持续串行队列 | 推荐；符合 ADR-002 Persona 内顺序 |
| 全局单队列 | 会不必要地阻塞 Persona；不推荐 |

### 6.4 stale cursor

| 方案 | 评价 |
|---|---|
| 旧 cursor 返回 close 1003 | 让客户端误以为连接坏了；不推荐 |
| 应用层 `stale_snapshot` 错误消息 | 推荐；客户端可重试 |
| 忽略旧 cursor 静默 | 客户端无法恢复；拒绝 |

### 6.5 Protocol version

| 方案 | 结论 |
|---|---|
| 扩展现有 `soul.ws.v1` 消息 | 实现成本较低，但旧客户端兼容性无证据；不作为默认建议 |
| 新 subprotocol `soul.ws.v2` | Owner 已确认；v1 保留，服务端可同时支持 |
| 新独立端点 | 认证/生命周期重复，收益不足；不推荐 |
| 把 Event 塞进现有 StatusView snapshot | 单消息可能无界，破坏 StatusView 现状；不推荐 |
| 不提供 Event push，仅 Pull | Owner 已选择 Hybrid；不作为主方向重新提出 |

## 7. Consequences

**正面：**

- 订阅生效后再建立 Snapshot 边界，避免 Snapshot 期间提交永久漏通知。
- 分页 staging + pending push 避免旧 Snapshot 覆盖新 Push。
- Per-Persona sequence 和持续串行队列提供可解释的重复/顺序/缺口恢复。
- 有限终态窗口控制首次快照规模，而 `scope` 明确其权威边界。
- `stale_snapshot` 让过期 cursor 可恢复，不误关闭连接。
- v1 客户端可继续 status-only pull；v2 客户端获得 Hybrid。

**代价与风险：**

- 新 subprotocol、事件快照分页、订阅、序列、staging 和 per-Persona 队列需要实现与测试；
- 服务端需要暂存 Snapshot 期间的通知；必须有界并定义溢出策略；
- 客户端需要 per-Persona staging/pending；不能简单逐页覆盖；
- 有限终态窗口意味着老终态可能不在 Snapshot，必须依赖 HTTP；不能删除历史缓存；
- 配置默认值/硬上限需要后续实现确定；窗口/总量超限时可能无法建立完整 Snapshot，而不是静默截断活动 Event；
- 外部 Push 没有断线保证，客户端必须正确实现 Snapshot 替换；
- 多 Persona 的局部恢复需要额外协议/实现；
- v2 客户端与 v1 客户端需长期共存；
- 若内部 Outbox/通知分发器未实现，v2 无法真正提供 Event Push。

## 8. Open Questions

以下仅保留尚未由 Owner 决定、或属于实现设计的细节；已被 Owner 确认的方向不再重复列为选择题。

1. `eventSnapshot` 各配置的默认值、上下限、校验规则及其依据；
2. `eventSnapshot` 配置字段的最终命名（需沿用现有 `DaemonConfig` / `CONFIG_ENV_VARS` 风格）；
3. `sequence` 的具体持久化/分配实现（外部契约已确认：Per-Persona 连续、提交时分配）；
4. `snapshotId` 的生成、持久化和分页读取边界；
5. `pull` 的精确请求字段、`personaIds` 局部恢复的最终结构和分页上限；
6. 订阅默认范围的最终策略，以及 Session filter 是否/如何以后引入；
7. `scope` 中实际时间 cutoff / 数量边界的具体 wire 字段结构和编码；
8. `stale_snapshot` 的精确消息字段和错误编码；
9. Snapshot 单页大小、总条数和字节硬上限的具体数值；
10. `soul.ws.v2` 的部署顺序、v1 支持期限和迁移责任人/阶段；
11. `maxPendingPushMessages` / `maxPendingPushBytes` 的具体数值，以及共享连接级 64/1MiB 预算的实现细节；
12. `1011 internal_error` 的精确消息/close 编码，以及 `snapshot_too_large` 等资源失败的应用层表示；
13. 客户端 per-Persona 状态机、staging/pending 数据结构和持久化/恢复策略。

## 9. Implementation Boundary

以下不属于本 ADR 的已批准实现：

- Outbox Schema / Migration；
- 通知 ID 生成与幂等键；
- Dispatcher 的领取/租约/并发/重试/死信/清理；
- Outbox 索引和内部队列；
- 具体性能阈值/基准，以及 `eventSnapshot` 默认数值；
- WebSocket Push 代码；
- Event Snapshot 的查询实现；
- Persona sequence 的持久化/分配实现（外部契约已确认：Per-Persona 连续、提交时分配、高水位）；
- 服务端 staging/pending 的具体数据结构，以及其与 64/1MiB 连接预算的具体实现；
- 客户端 per-Persona 状态机的具体实现；
- v2 客户端迁移实现。

本 ADR 提出的外部协议语义（订阅生效、顺序、watermark、scope、stale_snapshot）不能降级为“实现细节”；内部 API/Outbox 的具体实现可以留待后续。

## 10. Compatibility and Migration

- v1：保持 `soul.ws.v1` 现有 status-only pull，不发送 event snapshot/push。
- v2：`soul.ws.v2`，支持 Hybrid。
- 服务端应先发布双协议支持，再迁移客户端。
- v2 的 `snapshot` 仍可复用现有 status 语义；新增 `event_snapshot` / `event_status` / 应用层错误消息。
- v1 客户端遇到未知消息的风险不适用于 v2；不为 v1 增加新消息类型。
- v1 支持期限、v2 默认启用时间和迁移责任人应由 Owner 在后续部署/迁移批次明确；本 ADR 不擅自设定日期。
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

**本 ADR 已获 Owner 批准（Accepted）；不代表 Hybrid 已实现或已验收，不代表 CA-OPEN-15 已关闭，也不授权 WebSocket Push 或 Outbox 实现。**

---

# Clarification — CA-OPEN-01 ADR-DRAFT R3.1

- **状态**：Accepted Clarification — Owner-confirmed 2026-11-28；实现未开始
- **归属**：ADR-003 Clarification；不重写、不删除 ADR-003 原有 Accepted 决策
- **关联**：ADR-002 Addendum、CA-OPEN-01 P2、E0.2-FROZEN
- **说明**：本 Clarification 只补充 Event status sequence、Snapshot 投影、pending Push、完整 Pull 与动态投影成员边界；不改变 Hybrid / v2 / v1 / 外部 best-effort 决策，也不授权实现。

## C1. Persona 订阅范围与动态投影

- Persona 订阅范围在连接建立时确定，首版保持固定。
- `P(t)` 是动态投影：订阅 Persona 范围内活动 Event 全集 + 当前有限终态窗口内 Event。
- 活动 Event 必须完整纳入 `P(t)`。
- 终态窗口外历史不属于 `P(t)`，不由 Snapshot + Push 恢复，仍由 HTTP Event Read 等独立能力承担。
- `P(t)` 只限制 Snapshot 当前投影，不过滤 Event status Push。

## C2. 同一 Persona sequence

- ADR-002 Addendum 的内部 notification sequence 与 ADR-003 外部 Event status sequence 是同一逻辑 Persona-local sequence。
- 不建立第二条内部或 WebSocket sequence。
- Snapshot watermark 使用同一 sequence。
- 内部 at-least-once 不改变外部 Push best-effort。
- 不暴露 Outbox ID 作为协议 sequence。

## C3. 订阅边界与 Snapshot

- 内部通知订阅先于 Snapshot 生效。
- `S` 是订阅激活的线性化边界上的 sequence 高水位。
- `H` 是 Snapshot 一致读取边界上的 Persona Event status sequence 高水位。
- 必须满足 `S ≤ H`。
- 订阅注册、`S` 读取和 cursor 初始化具有原子性；无法证明时失败并重试，不使用近似值。
- Snapshot 所有页面共享同一读取边界、同一 `snapshotId` 和同一 `P(H)`。
- `(S, H]` 区间内、属于 `P(H)` 的当前状态由 Snapshot 覆盖；不属于 `P(H)` 的状态不构成 Snapshot/Push 的恢复义务。
- `sequence > H` 的 Event status Push 进入后续处理。
- 在 `P(H)` 内不存在订阅与 Snapshot 之间的永久通知空隙。

## C4. 连续 Event status Push、Snapshot 校准与 Pull 边界

### C4.1 方案 A 的范围

- 每个 Persona 使用同一条连续、单调、不复用的 Event status sequence。
- 每次实际提交新的 Event 最终状态变更，按 ADR-002 / ADR-003 分配 sequence。
- sequence 不按 Snapshot 投影、订阅者、Event 或窗口重新分配。
- 同一 Persona 固定订阅范围内，外部 Event status Push 覆盖该 Persona 的全部已提交 Event 最终状态通知。
- `P(t)` 不得作为 Event status Push 的过滤条件。
- 不得因为 Event 不在当前 Snapshot 有限终态窗口内而故意省略其 Event status Push。
- 不得引入第二条投影 sequence、过滤专用 sequence 或人为跳号。
- 同一 Persona 的不同 Event status sequence 必须严格递增；不得有 intentional gaps。
- 同一 sequence 的重复投递允许出现；重复通知使用原 sequence，不分配新 sequence，不推进 sequence，不构成新的序列前进。
- 客户端按 `(personaId, sequence)` 幂等；较小 sequence 不得在较大 sequence 已发送后重新出现，造成发送顺序倒退。
- 每次成功 Snapshot / 完整 Pull 校准，为对应 Persona 建立新的 Event status watermark `H`。
- `sequence ≤ H` 属于该次校准边界之前的通知，不要求逐条历史重放；成功应用后可以丢弃已被该边界吸收的 pending。
- `sequence > H` 属于该次校准边界之后的实时 Push 处理范围；固定 Persona 订阅范围内全部新提交的 Event 最终状态通知都进入实时 Push 顺序处理，不受 `P(t)` 过滤。
- 后续成功校准建立新的 `H` 时，按新边界重新切换。

### C4.2 连续性与外部 best-effort

- **分配连续**：已提交 Event 最终状态变更获得连续 Persona-local sequence；不同 sequence 首次出现严格递增；同一 sequence 的重复投递不分配新 sequence。
- **发送顺序连续**：服务端在连接可用时按 Persona sequence 发送；不同 sequence 首次发送严格递增，不因投影过滤制造空洞；同一 sequence 的重复不构成新的序列前进，也不得使发送序列回退。
- **外部送达 best-effort**：网络、断线、慢客户端、连接关闭仍可能使 Push 丢失。
- 客户端看到不同 sequence 的 gap 时必须视为可能存在通知丢失，并按 ADR-003 执行 Persona 局部 gap recovery；同一 sequence 的重复不是 gap。
- sequence gap 不能解释成“Event 因不属于 `P(t)` 而被故意省略”。
- 不承诺外部 Push at-least-once；“连续 Push”不等于“每个 Push 必然送达”。

### C4.3 成功校准的边界

一次成功校准必须同时满足：

1. 返回声明校准范围内权威、完整的当前 Event 投影 `P(H)`；
2. 提供可识别的一致读取边界；
3. 该边界同时提供对应 Persona 的 Event status sequence watermark `H`，以及 C6 定义的投影成员边界/版本/失效标识；
4. `H` 与投影边界来自同一 Snapshot/Pull 读取边界；
5. `P(H)` 可被确定，不是部分查询结果的拼接；
6. 客户端能够原子替换或等效应用；
7. 应用完成后，Event status pending Push 按每个 Persona 的 `H` 处理，投影成员变化按 C6 边界处理；
8. 只有被新 Snapshot 或新的对应边界证明已覆盖/取代的状态或消息，才允许丢弃。

缺少 Event status `H` 或缺少 C6 投影边界，均不构成完整投影校准。

### C4.4 Pending Event status Push 的 watermark 规则

对每个 Persona，`H` 是本次成功 Snapshot / 完整 Pull 校准建立的新边界；后续成功校准会用新的 `H` 替换旧边界。`sequence ≤ H` 是校准边界之前的通知，`sequence > H` 是当前实时 Push 范围。

| pending Event status Push | 处理规则 |
|---|---|
| `sequence ≤ H` | 新 Snapshot 已建立至 H 的同步边界；原子应用成功后，可以丢弃这些旧 pending 状态通知 |
| `sequence = H + 1` | 必须保留并首先处理 |
| `sequence > H + 1` | 必须保留，按 Persona sequence 顺序处理；不得跳过中间 sequence |
| 不属于当前 `P(t)` 的 Event status Push | 仍然属于 Persona Push 流，不得因投影过滤而省略 |

补充：

- `sequence ≤ H` 可以丢弃，不代表 Snapshot 逐条重放或包含这些历史通知；
- Snapshot 只保证其声明的 `P(H)` 当前投影，历史转换仍不保证重放；
- Snapshot 原子应用成功之前不得清空 pending；失败时不得部分替换投影或丢弃 pending；
- 多 Persona 分别使用各自的 `H`；
- `sequence > H` 必须保留完整通知流的顺序；发现缺口时暂停该 Persona 后续应用并按 ADR-003 局部恢复；
- 不得用 `P(t)` 过滤 `sequence > H` 的通知；
- 当前 `H` 之后，固定 Persona 订阅范围内全部新提交的 Event 最终状态通知都进入实时 Push 顺序处理；
- 后续成功校准建立新的 `H` 时，按新边界重新切换。

### C4.5 不属于 P(t) 的 Event status Push

- Event 不属于当前 `P(t)`，不影响其最终状态通知仍然属于 Persona Push 流。
- 对 `sequence > H` 的当前实时处理范围，P(t) 仍不是过滤条件；不能因为 Event 不在有限 Snapshot 窗口内而省略其 Event status Push。
- 该通知仍占用原有 Persona sequence，参与严格顺序和 gap 检测。
- 收到这类通知不代表 Event 自动成为当前 `P(t)` 的成员。
- 客户端不得仅因为收到 Event status Push，就绕过 Snapshot scope / C6 规则将范围外 Event 自动加入当前投影。
- Event 是否属于当前投影仍由 `P(t)` 的 Snapshot 投影语义和 C6 成员变化机制决定。
- 当前投影之外的历史查询仍由 HTTP Event Read 等独立能力承担。

### C4.6 Snapshot 有限投影与 Push 完整流

- `P(H)` 包含订阅 Persona 范围内全部活动 Event；
- `P(H)` 包含声明的有限终态窗口；
- 窗口外历史不属于当前 Snapshot 投影；
- Snapshot 是当前状态投影，不是完整历史状态转换记录；
- Snapshot watermark `H` 是该 Persona 在一致读取边界上的 sequence 高水位，不是 Snapshot 行中最大 sequence；
- **Snapshot 有限，不代表 Event status Push 也有限或被窗口过滤。**
- Event status Push 的完整性范围是固定 Persona 订阅范围内的全部已提交最终状态通知，由订阅范围决定，不由 `P(t)` 决定。
- 每次成功 Snapshot / 完整 Pull 校准建立新的 `H`；`sequence ≤ H` 是该校准边界之前，`sequence > H` 是实时 Push 范围。
- 当前 `H` 之后，固定 Persona 订阅范围内全部新提交的 Event 最终状态通知都进入实时 Push 顺序处理；后续成功校准建立新的 `H` 时重新切换。

### C4.7 Event status 与 C6 投影成员变化分离

- Event status `H` 只判断 Event status 通知在 Snapshot 边界前后的关系。
- C6 投影版本/epoch/失效边界负责判断投影成员变化是否已覆盖或取代。
- 不得用 Event status sequence 判断投影移除消息是否过时。
- 不得将投影移除伪装成 Event status 通知。
- 完整 Snapshot / Pull 校准仍必须同时具有 Event status `H` 和 C6 投影成员边界，且两者来自同一读取边界。
- 投影成员变化消息仍按 C6 的丢失检测与恢复机制处理。

### C4.8 Pull 的成功校准资格

只有满足以下条件的 Pull，才可以使对应投影范围重新获得 C4 的收敛保证：

1. 返回该校准范围内权威、完整的当前 Event 投影 `P(H)`；
2. 明确提供对应 Persona 的 Event status sequence watermark `H`；
3. 明确提供 C6 定义的投影成员边界/版本/失效标识；
4. `H` 与投影边界来自同一个一致读取边界，不能分别来自不同 Pull/不同时刻；
5. 返回的数据能够确定完整投影范围 `P(H)`；
6. 客户端能够原子替换或等效应用，不能拼接不同时刻的部分结果；
7. 应用成功后，Event status pending Push 按每个 Persona 的 `H` 处理；投影成员变化消息按 C6 边界处理；
8. 旧 Snapshot、旧 Event status pending Push、旧投影变化消息或旧投影状态，只能在证明已被新对应边界覆盖或取代后丢弃。

缺少 Event status `H` 的 Pull 不能证明 Event status 当前投影完整；缺少 C6 投影边界的 Pull 不能证明投影成员完整；二者均不构成完整投影校准。只有同时具备 `H` 和 C6 边界，且完整覆盖 `P(H)`、可原子应用，才是完整投影校准。

### C4.9 Push 的限制与不承诺

- Push 是连接期间 best effort，不是无条件可靠交付；
- 内部 Dispatcher / 通知分发到达 WebSocket 发送层的顺序可能乱序；
- WebSocket 发送层必须按每 Persona 的 Event status sequence 重排；不同 sequence 首次发送严格递增，同一 sequence 的重复允许出现；
- 存在不同 sequence 的缺口时，不得发送更大的 sequence 越过尚未处理的较小 sequence；应暂停该 Persona 后续发送并执行 ADR-003 定义的局部恢复；
- 外部 Push 仍可能丢失、重复或延迟；重复通知使用原 sequence，不分配新 sequence，不推进 sequence；客户端必须按 `(personaId, sequence)` 幂等；
- 重复通知不得使发送序列回退；较小 sequence 不得在较大 sequence 已发送后重新出现；
- 外部 best-effort 不改变服务端必须遵守的 Persona 内发送顺序；
- 客户端不能仅凭“连接仍然存在”或“没有收到错误”推断状态已完整；
- Push 丢失后，在完成下一次成功校准前没有收敛保证；
- 不能把“最终会通过 Push 补齐”写成无条件承诺；
- 不能把 best-effort Push 描述成 at-least-once 外部交付；
- 不能承诺断线期间 Push 完整送达；
- 不能承诺每个 Event 的每一次状态转换都被观察；
- 不能承诺完整历史状态转换重放；
- 不能以 Push 历史替代 Snapshot、Pull 或 HTTP Event Read；
- 不能把局部 Pull 宣告为整个 Persona 投影校准；
- 不能把投影移除消息的外部投递写成 at-least-once。

`P(t)` 之外的历史由 HTTP Event Read 等独立能力承担；Snapshot + Push 不是全量 Event 状态恢复，也不是完整历史转换重放。

## C6. 动态投影成员变化、丢失检测与恢复

- 投影成员移入、移出是独立于 Event status 的投影语义。
- Event 离开 `P(t)` 必须有可观察语义：显式移除/tombstone，或投影失效/重新 Snapshot。
- 不得把投影移除伪装成 Event 删除或新的 Event status。
- 不得要求客户端仅凭“没有再收到 Push”推断 Event 已离开投影。
- 投影变化必须有丢失检测与恢复机制；版本/epoch/失效边界独立于 Event status sequence。
- 客户端检测到版本跳变、边界不一致或预期移除缺失时，标记投影未校准，重新 Snapshot / Pull，原子替换旧投影。
- Event status `H` 不能单独判断投影成员变化消息是否过时；完整 Pull 必须同时提供 `H` 与 C6 边界。
- 不保证投影移除消息外部 at-least-once；具体字段和消息结构留待后续协议设计。

## C7. 原有决策不变

本 Clarification 不改变 ADR-003 已接受的：

- Hybrid = Snapshot + Push + Pull；
- `soul.ws.v2` 承载 Hybrid；
- `soul.ws.v1` 保持 status-only Pull；
- 外部 Push 连接期间 best-effort；
- 断线重连重新获取权威 Snapshot；
- Pull 用于查询、校准和恢复；
- ADR-002 内部通知与 Outbox 方向。

**本 Clarification 是已确认语义的正式记录；不代表 WebSocket Push、Event Snapshot 或 Outbox 已实现或验收。**
