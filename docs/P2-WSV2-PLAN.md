# P2-WSV2-PLAN — `soul.ws.v2` 设计计划（不是实施授权）

> **不是实施授权。** 本文只做 P2 WebSocket v2 的设计冻结、边界划分、分批与验收计划；不授权修改 Contracts、Persistence、Runtime、Daemon、Schema、Migration 或任何代码。本文不表示 v2 已实现、已验收或 CA-OPEN-15 已关闭。

- **开工基线**：`dacbb125815ae793c8233e04dd875dad6e3302a0`。
- **前置事实**：CA-OPEN-01 P2 E1–E6b 已由 Owner 签署 PASS（2026-12-05），可作为已验收的**内部通知基础**消费；projection 256/32 已于 2026-12-07 追认；保留项关闭。
- **状态标记**：`【事实】` = 仓库中可核对的现状；`【已确认决议】` = ADR / Owner 已确认，不再重开；`【本次建议】` = 本计划建议、仍需独立审查与 Owner 批准；`【Owner 待定】` = 不得由实施方自行选定。
- **冲突处理**：若本文与 ADR-002 / ADR-003 的冻结语义冲突，以 ADR 为准并停止上报；若需要新的 CA-OPEN 裁决（例如 Session filter、管理 API actor 模型），停止并上报，不自行实现。

---

## 0. 结论先行

【事实】当前只有 `soul.ws.v1`：首帧认证后发送 `hello` + 一次 Daemon `StatusView` snapshot，之后只接受 `pull`；没有 Event Snapshot、Event Push、订阅或 cursor。

【事实】内部通知 E1–E6b 已实现并通过 Owner 验收，包括：
- Persona-local sequence、Outbox 类通知、Dispatcher、lease/generation、cursor/ACK、retention、DLQ、resync、G1；
- E5 的 projection consumer 边界（C3 / C4.4 / C4.9 / C6）已存在；
- Daemon 已装配 notification dispatcher / retention / operations / projection 边界；
- 但 **没有生产订阅者**，没有 v2 transport，没有真实 external consumer，没有管理 HTTP API；projection 默认 256/32 已于 2026-12-07 追认，保持可配置。

【已确认决议】ADR-003 已批准 Hybrid = Snapshot + Push + Pull；`soul.ws.v2` 承载；v1 保持 status-only Pull；外部 Push 连接期间 best-effort；重连重新取 Snapshot。

【本次建议】把 v2 分成“内部读模型 / Runtime 投影 / Daemon 传输 / 管理面”四层，先做 Contracts 与读边界，再做 v2 连接，再做管理 API。**§6 的 D-C 与 §10 的初始参数已由 Owner 裁决；E4 按 D-C 实现，不得改写为容量驱动。**

---

## 1. v2 wire 与消息类型

### 1.1 子协议协商

【已确认决议】
- 新子协议：`soul.ws.v2`。
- 保留 `soul.ws.v1` 的 status-only Snapshot/Pull；**不向 v1 偷渡 Push、event snapshot 或新错误语义**。
- 服务端同时支持 v1 / v2；先发双协议，再迁移客户端。

【本次建议】
- WebSocket Upgrade 的 `Sec-WebSocket-Protocol` 同时出现 v2 与 v1 时，服务端选择 **v2**；只出现 v1 时走 v1；两者都没有时 426，不猜测。
- 握手后由 `hello.protocol` 明确实际选择；v1 的 `hello.protocol` 仍为 `soul.ws.v1`。
- v2 不新增独立端点；仍为 `/v1/ws`，减少认证与生命周期重复。

### 1.2 字段与 Schema 归属

【本次建议】
- 所有 v2 **JSON 字段使用 camelCase**；消息 `type` 使用稳定的 snake_case 常量。
- v2 每个消息的 JSON Schema 归 `packages/contracts`，建议 `$id` 前缀 `soul.ws.v2.*`，并进入 `SCHEMAS` 注册表；不得在 Daemon 中另写一套无 Schema 的 wire 类型。
- Schema 使用 `additionalProperties: false`；所有字段必须能由 Schema 校验，禁止把异常文本、正文或路径塞进错误对象。
- `contracts` 只拥有 wire 形状；不拥有订阅状态、投影状态或数据库读取。

建议的 Schema ID：

| Schema ID | 方向 | 用途 |
|---|---|---|
| `soul.ws.v2.auth` | C→S | 首帧认证与订阅范围 |
| `soul.ws.v2.pull` | C→S | 新 Snapshot / 继续分页 / 局部 Persona 恢复 |
| `soul.ws.v2.hello` | S→C | 协议、连接、subscriberId |
| `soul.ws.v2.snapshot` | S→C | 现有 Daemon StatusView 快照 |
| `soul.ws.v2.event_snapshot` | S→C | 单 Persona 的 Event 当前投影页 |
| `soul.ws.v2.snapshot_complete` | S→C | 本次 Snapshot 的 Persona 集合完成 |
| `soul.ws.v2.event_status` | S→C | 已提交 Event 最终状态 Push |
| `soul.ws.v2.projection_membership` | S→C | C6 enter / exit / tombstone |
| `soul.ws.v2.projection_invalidation` | S→C | 投影失效，要求重新校准 |
| `soul.ws.v2.error` | S→C | 可恢复的应用层错误 |
| `soul.ws.v2.shutting_down` | S→C | Daemon drain |

### 1.3 消息形状（语义冻结，具体字段名以 Contracts 为准）

【本次建议】

```json
{ "type": "auth", "token": "<bearer-token>", "subscription": { "personaIds": ["psn_..."] } }
```

```json
{ "type": "pull", "snapshotId": "snp_...", "cursor": "opaque", "personaIds": ["psn_..."] }
```

```json
{
  "type": "event_snapshot",
  "snapshotId": "snp_...",
  "personaId": "psn_...",
  "personaIndex": 0,
  "personaCount": 2,
  "watermark": 42,
  "c6": { "version": 7, "epoch": 3, "invalidationToken": "snp_..." },
  "scope": {
    "complete": true,
    "olderTerminalOmitted": false,
    "terminalCutoffAt": 1760000000000,
    "terminalMaxItems": 500
  },
  "events": [
    { "eventId": "evt_...", "status": "accepted", "statusReason": null, "sequence": 41 }
  ],
  "page": { "cursor": "opaque-or-null", "hasMore": false }
}
```

```json
{ "type": "snapshot_complete", "snapshotId": "snp_...", "personas": [{ "personaId": "psn_...", "watermark": 42 }] }
```

```json
{ "type": "event_status", "personaId": "psn_...", "eventId": "evt_...", "status": "expired", "statusReason": "ttl_expired", "sequence": 43 }
```

```json
{ "type": "projection_membership", "personaId": "psn_...", "c6": { "version": 8, "epoch": 3 }, "kind": "exit", "memberId": "evt_...", "tombstone": true }
```

```json
{ "type": "projection_invalidation", "personaId": "psn_...", "c6": { "version": 9, "epoch": 3 }, "reason": "membership_inconsistent" }
```

```json
{ "type": "error", "code": "stale_snapshot", "snapshotId": "snp_..." }
```

- `event_status` 只携带 ADR-002 最小字段 + Persona sequence；不携带正文、摘要、Archive、Outbox ID。
- `event_snapshot` 一帧只承载一个 Persona 的一页；`personaIndex/personaCount` 让客户端组装。
- `snapshot_complete` 是客户端可以开始原子替换投影的信号；没有它不得应用。
- `projection_membership` 是 C6 独立消息，不是 `event_status` 的变体。
- `error` 是应用层错误，不等于 close；只有无法继续的连接级错误才 close。
- v1 不识别上述任何消息；v1 的 `snapshot` 仍只有 `StatusView`。

---

## 2. 连接、鉴权与生命周期

### 2.1 握手前

【事实】v1 当前在 Upgrade 前校验 Host / Origin、全局 token bucket、拒绝 URL query、校验子协议；首帧 `auth` 5 秒超时；未认证 16 槽 / 已认证 32 槽；出站 64 条 / 1 MiB，超限 1013。

【本次建议】
- v2 沿用同样的 Host/Origin allowlist 和连接槽预占；Host 精确匹配，Origin 精确 allowlist。
- **Token 只允许在首帧 `auth.token` 中**；禁止 URL query、Cookie、`Sec-WebSocket-Protocol` 携带 token、bootstrap 文件或 HTTP `Authorization` 旁的隐式凭据。
- 管理 Bearer Token 是唯一认证凭据；v2 的 `auth.token` 是它在 WS 首帧的形式，不是新 token 类型。
- 未认证不得发送 `hello` / snapshot / event snapshot；认证失败、超时、非法 JSON 均按既有 close 语义关闭。
- v2 的 `auth` 必须严格校验字段；未知字段拒绝，不静默忽略。

### 2.2 订阅范围

【已确认决议】ADR-003 推荐：`auth.subscription.personaIds` 可选；缺省为当前 token 可访问的全部 Persona；只能收窄，不能扩大；一连接一订阅；首版不支持动态改订阅；非法/越权关闭，不发送数据。

【Owner 待定】默认范围是否就是“全部可访问 Persona”；Session filter 是否暂缓。按 ADR，本期建议 **Session filter 暂不进入首版**，因为它不能直接复用 Persona sequence 的“无空洞”语义。

### 2.3 首帧与 Snapshot 顺序

【已确认决议】订阅先于 Snapshot；`S ≤ H`；Snapshot 所有页面共享同一读取边界、同一 `snapshotId`、同一 `P(H)`；订阅注册、`S` 读取和 cursor 初始化原子。

【本次建议】
1. 认证成功；
2. 生成 `subscriberId`，调用 E2 `registerSubscriber`（Persona 集合、当前高水位 `S`）；
3. 注册成功后才建立 Snapshot 一致读取边界 `H`；
4. 发送 `hello`（含 subscriberId、协议、serverTime）、现有 status `snapshot`；
5. 发送 `event_snapshot` 分页；
6. 发送 `snapshot_complete`；
7. 之后进入 live Push。

若注册失败、无法证明 `S ≤ H`、无法取得同一读取边界：**不发送任何 Event 数据**，close 1011 / `notification_unavailable`。

### 2.4 重连

【已确认决议】重连 = 重新认证 + 重新订阅 + 新 Snapshot；不做无限 replay；断线期间 Push 不保证完整；旧连接残留消息丢弃。

【本次建议】首版每个 v2 连接新建一个 subscriber；不假设客户端能复用旧 cursor。旧 subscriber 的处置按 §6 的已裁决 D-C。

### 2.5 连接级失败语义

【本次建议】沿用 ADR-003 §4.12：

| 场景 | 行为 |
|---|---|
| Host/Origin 不合法 | 握手 403，不升级 |
| URL query / Cookie / 非首帧认证 | 拒绝或 1008；不读取 token |
| 首帧认证超时 | 1008 `auth_timeout` |
| token 无效 | 1008 `unauthorized` |
| 非法 JSON / 未知消息 | 1003 `invalid_json` / `unknown_message` |
| 非法订阅 / 越权 | 1003 `invalid_subscription` / 1008 `forbidden_subscription` |
| 内部通知注册/分发不可用 | 1011 `notification_unavailable` |
| Snapshot 硬上限不可完成 | 应用层 `snapshot_too_large`；不伪装 complete；连接是否关闭由本计划建议关闭 1011 |
| 慢客户端 / 出站溢出 | 1013 `slow_client` |
| 帧过大 | 1009 `frame_too_large` |
| 旧 snapshot cursor | 应用层 `stale_snapshot`，不关闭 |
| Daemon drain | 停止 Push/订阅，发 `shutting_down`，close 1001 |
| 发送失败 | 关闭该连接；不回滚已提交 Event |

---

## 3. 注册与真实 consumer

### 3.1 每连接一个 subscriber

【事实】E2 已有 `registerSubscriber({subscriberId, personaIds, registeredAt})`；订阅初始化读当前高水位 `S`，cursor 初始化为 `S`，不默认回放历史；重复注册不重置 cursor。

【本次建议】
- 每个 v2 连接成功认证后注册一个 subscriber；`subscriberId` 由 Daemon 生成，服务端持有，返回在 `hello` 中，供管理 API 与日志使用。
- `subscriberId` 不得由客户端任意指定；不得把 token、URL、正文或 Persona 内容拼入 ID。
- 首版一连接固定订阅；运行中不换订阅，变更通过重连。
- 连接关闭时 subscriber 的处置按 §6 的已裁决 D-C；实现前仍不得写成已交付。

### 3.2 替换 `UNCONFIGURED_CONSUMER`

【事实】E6a 的默认 notification consumer 会抛 `notification consumer is not configured`；无订阅者时 dispatcher idle，但一旦注册订阅者而没有真实 consumer，必须失败而不是伪造 delivered。

【本次建议】
- v2 装配必须注入真实 consumer：每个连接一个 `ProjectionConsumer`，其 `onDelivery` 只把该 subscriber × Persona 的通知交给该连接的发送队列。
- 不允许跨连接共享一个 `onDelivery` 回调，也不允许把其他 subscriber 的 claim 送入本连接。
- 若 consumer 未装配或 claim 的 subscriber 不属于该连接：关闭 1011 / `notification_unavailable`，不 ACK、不伪造 delivered。
- v1 不注册 subscriber，不创建 projection consumer。

### 3.3 每客户端 projection 实例

【本次建议】
- 每个 v2 连接一个 `ProjectionConsumer` 实例，状态为该连接私有；`onDelivery` 串行进入每 Persona 发送队列。
- E5 的 `subscribe / calibrate / accept / applyMembership / invalidate / getState` 是 Runtime 边界；WS 层只转发，不重实现。
- `maxPendingPerPersona` / `maxReorderPerPersona` 使用 E6a 当前注入值 256 / 32；这是 **保留项**，不得为 v2 私自改动（§10）。
- projection paused / overflow / gap 时按 C4.9 暂停该 Persona，不阻塞其他 Persona；需要校准时发 `projection_invalidation` 或等待局部 Pull。

【E5 已替换】单个 Persona 的 gap / overflow / C6 recalibration 不再关闭整条连接：该 Persona 暂停并收到 `projection_invalidation`，客户端用 **局部 Pull（`pull.personaIds=[A]`）** 重新校准；其他 Persona 与连接继续。E4b-ii 的关连接行为已移除。

### 3.4 慢客户端背压隔离

【事实】v1 出站队列 64 条 / 1 MiB；超限 1013 `slow_client`；不能阻塞写事务。

【本次建议】
- v2 复用同一连接级 64 条 / 1 MiB 上限；不新增无界 Push 队列。
- Snapshot staging 和持续 Push 共用该预算；staging 的 `maxPendingPushMessages/Bytes` 是更严格子限制，不是额外预算。
- Dispatcher / projection 的交付不得直接 `await socket.send()`；只入连接队列。队列满则关闭连接 1013，并**不把该消息报告为成功**。
- 一个慢客户端只能阻塞自己的队列/订阅；不得反压 persistence 提交、dispatcher 的其他 subscriber 或其他客户端。
- 连接关闭后的旧 claim 处置需与 §6 的 subscriber 生命周期一致；不得静默 ACK 已关闭客户端的未入队通知。

---

## 4. Event Snapshot 与 P(t)

### 4.1 范围

【已确认决议】Event Snapshot = 活动 Event 完整 + 有限终态窗口；终态窗口同时受时间和数量限制；超出窗口的历史走 HTTP Event Read；Snapshot 是当前状态投影，不是历史状态转换记录。

【本次建议】`P(H)` 定义为：
- 订阅范围内所有活动 Event（`received` / `accepted` / `noticed` / `understood` / `response_committed` / `acted`）；
- 每个 Persona 的终态 Event（`expired` / `rejected`），满足 `terminalMaxAgeMs` 与 `terminalMaxItemsPerPersona` 两者同时约束；
- 超出窗口的终态不进入本次 Snapshot，但仍可能出现在 `event_status` Push；两者不要混淆。

### 4.2 一致读边界

【本次建议】Persistence 新增只读 `readEventSnapshot` 边界（名称待实现）：

输入：`personaIds`、`snapshotLimits`、`now`。
输出（同一读事务/同一读快照）：
- 每 Persona 的 `H`（Event status sequence 高水位）；
- 每 Persona 的 `members`（当前 P(H) 的 EventId 集合）；
- 每 Persona 的活动 Event 行与窗口内终态 Event 行；
- 实际生效的 `terminalCutoffAt`、`terminalItems`、`olderTerminalOmitted`；
- 可选一致性标记（SQLite snapshot / read transaction 证明）。

【本次建议】`snapshotId` 由 Daemon 生成并绑定这次读取；`H`、成员集合、行数据必须来自同一次读，不能先读 H 再读行或用两个事务拼接。

### 4.3 读取归属

【本次建议】
1. **Persistence 读仓储**：只读、无写、无通知副作用；实现活动/窗口查询与 H/成员的同读。
2. **Runtime**：把读结果装配为 snapshot 域对象；计算/维护 C6 边界与成员变化；不直读 SQL。
3. **Daemon**：认证、订阅注册、分页、背压、wire 编码；不承载认知逻辑，不直接读 Persistence/Outbox。

### 4.4 Snapshot 分页与上限

【本次建议】
- 每 Persona 独立分页；每页有界；`page.cursor` 为不透明字符串；`snapshot_complete` 必须覆盖订阅的全部 Persona。
- `maxItemsPerSnapshot` / `maxBytesPerSnapshot` 是单次 Snapshot 总硬上限；活动 Event 超过上限时返回 `snapshot_too_large`，不得静默缩小活动范围后仍 `complete=true`。
- 终态窗口因硬上限缩小时，`scope` 必须反映实际 `terminalCutoffAt` 与 `terminalItems`，不能宣称原定窗口完整。
- 同一个 `snapshotId` 的所有页面共享同一配置快照、同一读取边界、同一 scope。
- 超出窗口的终态历史由现有/后续 HTTP Event Read 承担；WS Snapshot 不授权删除客户端历史缓存。

### 4.5 成员边界

【本次建议】`scope.c6` 与 `members` 的关系：
- `members` 是本次 `P(H)` 的 EventId 集合；
- `c6.version` / `c6.epoch` / `c6.invalidationToken` 是投影成员边界，独立于 Event status sequence；
- 客户端只在 `snapshot_complete` 后，用 `members` 原子替换该 Persona 的 `currentProjection`；
- 范围外历史缓存不因未出现在 `events` 中被删除。

---

## 5. C3 / C4.4 / C4.9 / C6 落地

### 5.1 C3：注册先于 Snapshot

【已确认决议】`S` 是订阅激活边界的 sequence 高水位；`H` 是 Snapshot 一致读边界的高水位；必须 `S ≤ H`；`(S,H]` 内属于 `P(H)` 的当前状态由 Snapshot 覆盖；`>H` 进入 Push。

【本次建议】
- `registerSubscriber` 成功返回后才读取 H；
- 读取 H 与读取成员/行在同一读边界；
- 若 `S > H` 或无法证明 `S ≤ H`：close 1011，不发 Snapshot；
- 注册自身的 `{subscriber, cursor, S}` 原子性由 E2 `registerSubscriber` 保证；Snapshot 是注册成功之后的独立一致读，**不要求**与注册处于同一事务。不得把“注册与 Snapshot 同事务”写成 C3 条件。
- `snapshotId` 只在订阅生效且边界建立后发送；
- 失败不得留下已发送的部分 Snapshot 被客户端应用。

### 5.2 C4.4：pending 水位

【已确认决议】每个 Persona 的 `H` 建立后：`sequence ≤ H` 的 pending 可丢弃；`sequence = H+1` 必须保留并首先处理；`sequence > H+1` 按序保留；不得跳过；不属于 `P(t)` 的 Push 仍属于 Persona Push 流。

【本次建议】
- 客户端 pending 只保留一份，不按 Snapshot 页重复累积；
- `snapshot_complete` 原子应用成功前不得清空 pending；
- 多 Persona 各自使用自己的 H；
- E5 projection consumer 已有 `calibrate` 对 `>H` 的保留逻辑，v2 不重写该逻辑，只提供 H/C6/成员输入。

### 5.3 C4.9：Push 顺序与限制

【已确认决议】外部 Push 是连接期间 best-effort；服务端仍必须按每 Persona 的 sequence 严格递增发送；不同 sequence 不得越过缺口；重复同一 sequence 不推进；缺口暂停该 Persona 并局部恢复。

【本次建议】
- 每 Persona 一个持续串行队列；Snapshot staging 与 live 共用同一队列；
- Dispatcher 乱序到达时，WS 侧按 `(personaId, sequence)` 重排；
- 发现缺口：暂停该 Persona，发 `projection_invalidation`（或等价局部恢复信号），优先 `pull.personaIds=[A]`；
- 单 Persona 缺口不关闭整个连接；其他 Persona 继续；
- 只有内部通知服务整体不可用或连接级完整性失效才 1011。

### 5.4 C6：成员 enter/exit 与版本

【本次建议】C6 由 Runtime 的每连接 `ProjectionMembershipCoordinator` 维护，不是 Event status 的附属：
- `epoch`：每个 v2 连接/每次完整校准的代际；重连或重新校准变更；
- `version`：每一条 `projection_membership` 消息 `+1`，不得跳号；一次 sweep 计算出 N 个 exit 时必须拆成 N 条消息、逐条递增，不能整批只 `+1`（E5 `applyMembership` 以 `version > current + 1` 判 `version_jump`）；不得用 Event status sequence 代替；
- `invalidationToken`：本次 Snapshot 的 `snapshotId` 或等价不透明值；
- 初始：`snapshot_complete` 时 members = P(H)，version = 初始值；
- enter：新的 EventId 进入 P(t)（活动 Event，或窗口内终态）；
- exit：EventId 离开 P(t)（终态窗口老化或范围变化）；发 `projection_membership(kind=exit, tombstone=true)`；
- 成员消息不伪装成 Event status；收到成员消息不自动把 Event 加入 Event status 投影；
- 客户端检测 version 跳变、epoch 改变、expected member 缺失 → 标记未校准，重新 Snapshot/Pull；
- 成员消息的丢失不是 at-least-once；通过 version/epoch 和完整校准恢复；
- C6 成员变化可由 Snapshot/Pull 边界重建；concrete sweep 周期属于 Owner 参数（§10）。

【E4b-ii 注记】C6 sweep 的权威成员读取经 E4b-0 的 `readAuthoritativeMembership`（B1）完成：它是一次独立的 E2 一致读，不绑定客户端 `snapshotId`、不建立分页源，也不改变客户端当前 Snapshot 边界；`snapshot_too_large` 如实上抛，该轮 sweep 不计算 exit。

【本次建议】C6 版本推进算法：
1. Snapshot 读取同一边界得到 `members(H)`；
2. 为连接设置 `epoch` 和初始 `version`；
3. 对 `sequence > H` 的新 Event：若 Event 之前不在成员集且属于 P(t)，enter；
4. 对窗口老化/边界变化：由 Runtime membership sweep 计算差集，**逐条**发 exit；
5. 每条成员消息 `version += 1`，不得跳号；N 个变化必须是 N 条消息、N 次递增；
6. 客户端应用失败/发现不一致时，发 `projection_invalidation` 并等待 Pull。

---

## 6. 断连后 subscriber 处置（Owner 已裁决 D-C）

【事实】A.6.1 明文：**“不得仅为释放空间而自动禁用 Active subscriber。”** Active subscriber 的连续 cursor 构成 Persona 清理上界；Disabled 保留 cursor 但不阻止 TTL；清理越过 Disabled cursor 后必须可检测 gap。

【已确认决议】**Owner 于 2026-12-07 裁决采用 D-C（宽限期后自动 disable）**。这是 Owner 决定，不是审查方自行选定。**D-C 尚未实现；E4 负责实现，E4 之前不得写成已交付。**

D-C 的硬条件：

1. **触发范围**：只适用于 **WS 连接绑定的 subscriber**；触发条件严格限定为 WS 断连或该连接 consumer 消失。不得接入容量压力、backlog、G1、TTL 或任何“空间不足”信号；不得推广到其他内部消费者。
2. **宽限**：断连后等待 `disconnectGraceMs=30000`（初始配置，可由 Owner 调整），宽限到期自动 `disable`，**不是 delete**，保留 cursor。
3. **审计**：每次自动 disable 必须留下审计：`actor=system`、`reason=connection_closed`、实际宽限时长、close 原因。异常 close 与干净 close 同等触发，审计须区分原因。
4. **未 ACK（A2 自然收敛）**：不新增显式 release 入口；consumer 失败走既有 `failAttempt` 释放 lease，未失败则按 lease 到期自然收敛。`claimNext` 跳过 `disconnected` subscriber；cursor 不得越过尚未 ACK 的 sequence。自动 disable 不是 Skip，不取消历史交付义务。
5. **重连**：不复用旧 subscriber；新连接新建 subscriber 并重新取得 Snapshot。旧 subscriber 的 disabled 状态和 cursor 保留，后续按 retention/gap 规则处理。
6. **显式管理**：管理面显式 disable Active 仍然允许；显式操作不是自动空间回收，也不受 D-C 触发条件限制。
7. **范围边界**：D-C 不改变其他内部消费者、DLQ、retention、resync 或 G1 的语义；不得把自动 disable 用作容量或清理手段。

【Owner 确认的 A.6.1 有界解释】断连/consumer 消失触发的自动 disable，其触发原因是 **consumer 缺席**，不是容量压力，因此不属于“仅为释放空间而自动禁用 Active subscriber”。该解释是**有界解释**：

- 只覆盖 WS 连接绑定的 subscriber 的 D-C；
- 不放宽 A.6.1 对其他内部消费者、空间驱动场景或非断连场景的约束；
- 不授权任何“容量不足就自动 disable”的实现；
- 不改变 ADR-002 / A.6.1 原文，只是对 D-C 触发条件的 Owner 解释。

【事实】D-C 是已裁决策略，但截至本文仍**未实现**；E4 必须按上述硬条件实现并测试，不能把“已裁决”写成“已实现”。

---

## 7. Pull

【已确认决议】Pull 用于查询、校准与恢复，不是历史重放；可带 Persona 子集；完整校准必须同时具有 H + C6 边界；局部 Pull 不能宣告整个 Persona 投影校准。

【本次建议】
- `pull` 无参数：新 `snapshotId`，返回全部订阅 Persona 的新 Snapshot（status + event pages）。
- `pull.personaIds=[A]`：只刷新 A；B 的 watermark/投影不受影响；A 完成后只替换 A，B 继续自己的有序 Push。
- `pull.snapshotId + cursor`：继续同一 Snapshot 的下一页；旧 cursor 返回 `stale_snapshot`，不 close。
- 新 Pull 使旧 staging/cursor 失效；重复 Pull 只保留最新 snapshotId。
- Pull 的页面仍受 §4.4 上限与同一读取边界约束。
- 无 H 或缺 C6 的 Pull 不构成完整校准；客户端不得替换当前可信投影。

---

## 8. 管理 HTTP API

### 8.1 认证与审计

【本次建议】
- 所有管理路由使用现有管理 Bearer Token；Host/Origin allowlist；token 不放 URL query/Cookie/bootstrap。
- 所有 mutation 必须携带 `actor`、`reason`，可选 `operationId`；Bearer 只做认证，不从 token 推断 actor。
- 审计至少：actor、time、subscriberId、personaId、action、sequence/gap、operationId、结果；E4 已有 resync/skip/delete 审计。
- **【本次建议】disable/enable 当前没有 E4 audit 行；管理面上线前必须补审计 action，不得只改状态。**

### 8.2 路由

【本次建议】沿用 `/v1` 风格；字段 camelCase；成功响应返回状态与 cursor/gap。

| 方法 / 路径 | 用途 | 请求要点 |
|---|---|---|
| `GET /v1/notification-subscribers` | 列出订阅者 | 可选 `state`、`personaId`；有界分页 |
| `GET /v1/notification-subscribers/:subscriberId` | 读取状态与 cursors | — |
| `GET /v1/notification-subscribers/:subscriberId/dlq` | 列出未处置 DLQ | 有界；不返回正文 |
| `POST /v1/notification-subscribers/:subscriberId/resync` | E4 resync | `personaId`、`expectedGapThrough`、`actor`、`reason`、`operationId?` |
| `POST /v1/notification-subscribers/:subscriberId/skip-dlq` | E4 人工 Skip | `personaId`、`sequence`、`actor`、`reason`、`operationId?` |
| `POST /v1/notification-subscribers/:subscriberId/disable` | 显式 disable | `reason`、`actor`、`operationId?` |
| `POST /v1/notification-subscribers/:subscriberId/enable` | 显式 enable | `actor`、`reason`、`operationId?` |
| `DELETE /v1/notification-subscribers/:subscriberId` | E4 软删除 | `reason`、`actor`、`operationId?` |

- `resync` 必须声明已知 gap；服务端用 E4 的完整校准边界，不因 HTTP 请求绕过 H+C6。
- `skip` 只允许 `cursor+1` 的 `dead_letter`；未处置 DLQ 仍 pin floor。
- `delete` 遇到未处置 DLQ 返回 `unresolved_dlq`，不自动 skip。
- 响应建议：`{ subscriber, cursors, operationId, cursorBefore?, cursorAfter?, gapFrom?, gapThrough?, state }`。
- **【Owner 待定】** 最终路径、分页参数、actor 来源（是否未来细粒度身份）与 `operationId` 生成规则。

### 8.3 与 E4 / P2-NOTIFY-PLAN §6.2 对接

- `resync/skip/delete` 直接调用 E4 已实现的 operations，不复制 SQL。
- `disable/enable` 调用 retention 仓储；但需要补审计（§8.1）。
- `get/list/DLQ-list` 需要只读仓储；不得从 WS 层直读数据库。
- 管理 API 不是 v2 transport；不得把管理操作变成外部 Stimulus 或 Adapter 入站。

---

## 9. 模块边界

【本次建议】

```
Contracts
  └─ v2 JSON Schema / camelCase wire types（不含状态机）

Persistence（只读 snapshot read）
  └─ 活动 + 终态窗口查询；H、members、实际 scope；同一读边界
  └─ subscriber/operations 的既有仓储

Runtime
  └─ EventSnapshot 域对象装配
  └─ ProjectionConsumer（E5）每连接实例
  └─ ProjectionMembershipCoordinator（C6）
  └─ NotificationOperations（E4 薄封装）

Daemon
  └─ WS v2 握手 / 鉴权 / 订阅注册 / 分页 / 背压 / close
  └─ 管理 HTTP 路由 / Bearer / 审计参数
  └─ config / status / 生命周期

禁止：
  WS 层 → SQL / Outbox / 直接 Persistence 写
  Daemon → 认知逻辑 / 主观内容
  Runtime → 直接 socket / HTTP
```

- WS 只消费 Runtime 提供的内部 notification / snapshot / membership 接口；不直读 Persistence。
- Daemon 只做传输与生命周期；不生成主观摘要、不做记忆/认知。
- v2 不改变 ADR-002 内部 at-least-once，也不把它升级成外部 at-least-once。

---

## 10. 参数与保留项

### 10.1 Owner 已设定初始默认（可配置，实测调）

【已确认决议】**Owner 于 2026-12-07 设定以下初始默认。** 它们是可配置的初始值，不是不可变常量；实施方不得在代码中另藏生产默认。实际运行后可按监控调整。

| 参数 | Owner 初始值 | 用途 / 约束 |
|---|---:|---|
| `eventSnapshot.terminalMaxAgeMs` | `86400000`（24h） | 终态时间窗口；与数量窗口同时生效 |
| `eventSnapshot.terminalMaxItemsPerPersona` | `100` | 每 Persona 终态数量窗口 |
| `eventSnapshot.pageSize` | `50` | 单页 Event 数；受单帧/出站预算约束 |
| `eventSnapshot.maxItemsPerSnapshot` | `5000` | 单次 Snapshot 总条数硬上限 |
| `eventSnapshot.maxBytesPerSnapshot` | `4194304`（4 MiB） | 单次 Snapshot 总字节硬上限 |
| `eventSnapshot.maxPendingPushMessages` | `32` | Snapshot 暂存消息子上限；不得大于连接级 64 条 |
| `eventSnapshot.maxPendingPushBytes` | `524288`（512 KiB） | Snapshot 暂存字节子上限；不得大于连接级 1 MiB |
| `eventSnapshot.membershipSweepMs` | `60000`（60s） | C6 窗口老化扫描周期 |
| `disconnectGraceMs` | `30000`（30s） | D-C 断连宽限 |
| `maxV2Connections` | 复用已认证 `32` 槽 | 不新增绕过既有槽位保护的连接预算 |

【E7a 注记】**上述 v2 参数已 env 配置化**（E7a）。以下环境变量覆盖 Owner fallback；越界或跨字段超限会在启动时 `config_invalid`，不会静默回退到另一个生产默认。

| 环境变量 | Owner fallback | 允许范围 |
|---|---:|---:|
| `SOUL_NOTIFICATION_V2_TERMINAL_MAX_AGE_MS` | 86400000 | 1–2147483647 |
| `SOUL_NOTIFICATION_V2_TERMINAL_MAX_ITEMS_PER_PERSONA` | 100 | 1–1000000 |
| `SOUL_NOTIFICATION_V2_PAGE_SIZE` | 50 | 1–500 |
| `SOUL_NOTIFICATION_V2_MAX_ITEMS_PER_SNAPSHOT` | 5000 | 1–1000000 |
| `SOUL_NOTIFICATION_V2_MAX_BYTES_PER_SNAPSHOT` | 4194304 | 1–67108864 |
| `SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_MESSAGES` | 32 | 1–64 |
| `SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_BYTES` | 524288 | 1–1048576 |
| `SOUL_NOTIFICATION_V2_DISCONNECT_GRACE_MS` | 30000 | 1–600000 |
| `SOUL_NOTIFICATION_V2_MEMBERSHIP_SWEEP_MS` | 60000 | 100–86400000 |

`maxPendingPushMessages/Bytes` 必须不超过连接级 64 条 / 1 MiB 预算；它们是更严格的子限制，不是额外预算。连接级出站预算本身仍是 64 条 / 1 MiB。projection 256/32 的既有 env 不变。


### 10.2 与 projection 256/32 保留项的关系

【已确认决议】**Owner 于 2026-12-07 追认 `maxPendingPerPersona=256` / `maxReorderPerPersona=32`，保留项关闭。**

- 这 256/32 是 **E5 Runtime projection consumer 的内部 pending/reorder 上限**，不是 v2 Snapshot staging，也不是连接出站队列。
- 保持可配置；按监控结果再调，调整属于后续 Owner 决策。
- v2 的 `maxPendingPushMessages/Bytes` 必须受连接级 64 条 / 1 MiB 预算约束；**不得用 256/32 扩大 v2 出站预算**。
- 不得把“已追认”写成“不可调整”；也不得把“可配置”写成实施方可以自行改生产默认。

---

## 11. 分批实施与验收

每个批次都必须独立审查、独立测试；任何批次不得提前写“v2 已实现”。顺序可调整，但依赖不得倒置。

### E1 — Contracts / wire / 子协议协商

- 新增 v2 Schema ID 与严格 wire 类型；v1 Schema 不变。
- WebSocket 子协议选择：v1/v2 共存，v1 无新消息。
- 验收：Schema 齐全/严格；v1 回归；未知字段拒绝；无 runtime 行为。

### E2 — Persistence 只读 Snapshot 边界

- `readEventSnapshot`：活动 Event + 终态窗口；H、members、scope 同读。
- 只读、无写；活动完整；窗口/总量上限；`snapshot_too_large` 分类。
- 验收：H 与行一致；窗口边界；分页 cursor；终态排除；无 N+1。

### E3 — Runtime Snapshot / C6 / projection 装配

- 域对象、membership coordinator、C6 version/epoch、scope 计算。
- 复用 E5 `ProjectionConsumer`；C3/C4.4/C4.9/C6 边界测试。
- 验收：S≤H、pending 水位、enter/exit/tombstone、版本跳变、局部失效。

### E4 — Daemon v2 连接与首帧 Snapshot

- 认证、订阅注册、真实 consumer、projection 每连接、首帧 Snapshot、close 语义。
- **按 §6 已裁决的 D-C 实现**；D-C 尚未实现，E4 落地前不得写成已交付。
- 验收：v1/v2 共存；无 URL/Cookie token；注册失败不发数据；S≤H；首帧分页。

### E5 — Pull / 局部恢复 / 背压

- 全量/局部 Pull、stale_snapshot、单 Persona gap 恢复、慢客户端 1013。
- 验收：重连、缺口、局部恢复、慢客户端不反压其他连接/提交。

### E6 — 管理 HTTP API

- 路由、Bearer、actor/reason、审计、E4 operations 对接、disable/enable audit 补齐、list/DLQ read。
- 验收：授权失败、审计、未处置 DLQ、resync 并发、无自动 skip。

### E7 — 限制、故障与运维收口

- 配置校验、指标/日志、故障注入、v1 生命周期、runbook、文档。
- 验收：参数边界、SQLITE_FULL/崩溃窗口、连接风暴、drain、资源释放。

### 最终验收

独立审查必须覆盖：Contracts、Persistence 读边界、Runtime projection/C6、Daemon WS/管理 API、v1 回归、背压与故障。不得把计划完成当作 v2 验收。

---

## 12. 测试矩阵

| 场景 | 期望 |
|---|---|
| v1 客户端 | 仅 status-only Snapshot/Pull；不收到任何 v2 消息 |
| v2 子协议 | 选择 v2；hello 协议正确；v1 不受影响 |
| 无 token / URL query / Cookie | 拒绝；不读取凭据；不升级或 close |
| Host / Origin 非法 | 握手拒绝 |
| 首帧超时 / 非法 JSON | 正确 close；不发送 Snapshot |
| 订阅越权 / 非法 Persona | close 1008/1003；无部分 Snapshot |
| 注册失败 | 不发 Event 数据；close 1011；不留下 cursor 部分状态 |
| `S ≤ H` | Snapshot 边界一致；`(S,H]` 由 Snapshot 覆盖 |
| 活动 Event 完整 | 超总量上限返回 `snapshot_too_large` |
| 终态窗口 | 时间/数量双限；scope 反映实际 cutoff；窗口外由 HTTP Read |
| 分页 | 同一 snapshotId/cursor；旧 cursor `stale_snapshot` |
| Snapshot 期间 Push | 暂存；`<=H` 丢弃；`>H` 按序；不覆盖 staging |
| 重连 | 新认证/新订阅/新 Snapshot；旧消息丢弃 |
| Push 顺序 | 每 Persona 严格递增；重复不推进；缺口暂停 |
| C4.4 pending | H+1 首先；>H 保留；H 及以下丢弃；不越过缺口 |
| C6 enter/exit | 独立消息；tombstone；版本推进；不伪装 Event status |
| C6 丢失/跳变 | 标记未校准；重新 Snapshot/Pull |
| 慢客户端 | 1013；其他客户端/提交不受影响 |
| consumer 未装配 / claim 不属于本连接 | 不 ACK、不伪造 delivered；close 1011 `notification_unavailable` |
| 出站队列满 | 关闭 1013；该消息不报告成功；其他连接/提交不受影响 |
| 崩溃/重启 | subscriber 状态可解释；按 D-C 的宽限/审计/未 ACK 规则；重连 Snapshot |
| 管理 API 未授权 | 拒绝且不泄露状态 |
| 管理 resync/skip/delete | 审计、CAS、并发、未处置 DLQ 拒绝 delete |
| disable/enable | 审计（补齐后）；enable 有 gap 进 needs_resync |
| v1 + v2 并存 | 端口/槽位/outbound 预算独立；v1 无 Push |
| drain | 停止 Push、shutting_down、1001、释放订阅 |

---

## 13. 明确非目标

- WS v2 是**状态投影**，不是回应投递；CA-OPEN-14 独立，不在本计划。
- 不做认知循环、记忆生成、思维循环、扫描 A/B、检查点编排。
- 不做 Studio、CLI、Adapter 出站、Adapter SDK 的传输实现。
- 不做 Event Snapshot 全量历史、无限 replay、外部 at-least-once。
- 不把 HTTP Event Read 扩展为本计划的实现范围；窗口外历史继续由它承担。
- 不修改 E1–E6b 的内部通知语义；不重开 ADR-002/003 的方向。
- 不把 v1 改成 v2；不向 v1 偷渡 Push。
- 不在本计划内实现任何代码、Migration、Schema 或 contracts。

---

## 14. Owner 待定项与停止点

### 14.1 Owner 裁决状态

1. **断连 subscriber 处置**（§6）——**已裁决 D-C（2026-12-07）**；尚未实现，E4 实现。
2. **Event Snapshot 参数**（§10.1）——**Owner 已设定初始默认（2026-12-07）**；可配置、实测调。
3. **E5 projection 256/32**——**已追认（2026-12-07）**；保留项关闭，保持可配置。
4. **订阅默认范围 / Session filter**——**已裁决（Owner 委托审查方，2026-12-09）**：`personaIds` 缺省＝该 token 可访问的全部 Persona；Session filter 首版不实现，后续若引入须另行定义过滤流序列。
5. **管理 API 路径/actor 来源/operationId 规则**（§8）——**已裁决（Owner 委托审查方，2026-12-09）**：采用 §8.2 建议路径；actor 取请求体的显式字段，不从 Bearer token 推断；operationId 可选、由调用方提供；未来细粒度身份另行设计。
6. **v1 支持期限/迁移节奏**——**已裁决（Owner 委托审查方，2026-12-09）**：v1 保留；退场待生产 v2 客户端与迁移完成，具体日期与顺序由后续生产迁移决定，本计划不擅自定。


### 14.2 停止条件

- 与 ADR-002 / ADR-003 冻结语义冲突 → 停止并上报，不改写 ADR。
- 需要新 CA-OPEN 裁决（含会话过滤、外部 actor 模型等）→ 停止并上报。
- 需要修改本计划禁止的代码/Contracts/Migration/Schema 才能继续 → 停止并上报。
- 基线前进 → 记录新 SHA 并报告差异，不静默重写本计划。
- 任何自动 disable 必须严格符合 §6 D-C 的 WS 连接/consumer 消失触发条件；不得接容量压力或其他内部消费者。

---

## 15. 当前状态声明

- 本文是**计划**，不是实施授权，也不是验收记录。
- v2、Event Snapshot、Push、真实 external consumer、管理 HTTP API **均未实现**。
- E1–E6b 是内部通知基础，其 Owner 验收（2026-12-05）不等于 v2 验收，也不等于 CA-OPEN-15 关闭。
- §6 D-C 已裁决但**尚未实现**；§10.1 的初始默认已入档，E4 接线仍待实施。
- CA-OPEN-01 整体（含 P3 子集）与 CA-OPEN-15 仍 OPEN。
- SH-008E / SH-009 / SH-007B / SH-010 / SH-011 / SH-012 的状态不因本文改变。
