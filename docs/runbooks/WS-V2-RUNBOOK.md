# WS v2 Runbook

本文件描述当前仓库中**已实现**的 `soul.ws.v2`、通知管理 API 与 D-C 行为，面向本地 Daemon 运维与排障。

状态边界：

- E1–E7 的代码已合并并有测试；WS v2 **服务端**整批验收已由 Owner 签署（2026-12-10，PASS）。
- 本文只描述 E1–E7 服务端范围；不声称 CA-OPEN-15 已关闭，也不声称 P2 整阶段或客户端端到端验收完成。
- 管理 API 路径、actor 来源与 operationId 规则已按 2026-12-09 委托裁决落盘；本文描述当前实现。
- v1 保留；退场待生产 v2 客户端与迁移完成，不在本文自行定义日期。

---

## 1. 配置

配置在启动时一次性读取并冻结；非法值会导致 `config_invalid`，不会静默回退到另一个生产默认。

### 1.1 WS v2 参数

| 环境变量 | Owner fallback | 允许范围 |
|---|---:|---:|
| `SOUL_NOTIFICATION_V2_TERMINAL_MAX_AGE_MS` | 86,400,000 | 1–2,147,483,647 |
| `SOUL_NOTIFICATION_V2_TERMINAL_MAX_ITEMS_PER_PERSONA` | 100 | 1–1,000,000 |
| `SOUL_NOTIFICATION_V2_PAGE_SIZE` | 50 | 1–500 |
| `SOUL_NOTIFICATION_V2_MAX_ITEMS_PER_SNAPSHOT` | 5,000 | 1–1,000,000 |
| `SOUL_NOTIFICATION_V2_MAX_BYTES_PER_SNAPSHOT` | 4,194,304 | 1–67,108,864 |
| `SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_MESSAGES` | 32 | 1–64 |
| `SOUL_NOTIFICATION_V2_MAX_PENDING_PUSH_BYTES` | 524,288 | 1–1,048,576 |
| `SOUL_NOTIFICATION_V2_DISCONNECT_GRACE_MS` | 30,000 | 1–600,000 |
| `SOUL_NOTIFICATION_V2_MEMBERSHIP_SWEEP_MS` | 60,000 | 100–86,400,000 |

约束：

- `maxPendingPushMessages` 与 `maxPendingPushBytes` 是连接级 64 条 / 1 MiB 预算内的**更严格子限制**，不是额外预算。
- 连接级出站队列仍是 64 条 / 1 MiB；当前不是 env 参数。
- 单个 v2 连接仍复用既有的已认证 32 槽保护；`maxV2Connections` 没有单独 env。
- projection 的 `maxPendingPerPersona=256` / `maxReorderPerPersona=32` 由既有 notification env 控制，不使用 v2 参数。

### 1.2 Notification 参数

| 环境变量 | 默认 | 允许范围 |
|---|---:|---:|
| `SOUL_NOTIFICATION_LEASE_MS` | 30,000 | 100–600,000 |
| `SOUL_NOTIFICATION_MAX_ATTEMPTS` | 5 | 1–100 |
| `SOUL_NOTIFICATION_RETRY_BASE_MS` | 1,000 | 0–86,400,000 |
| `SOUL_NOTIFICATION_RETRY_MAX_MS` | 60,000 | 0–86,400,000 |
| `SOUL_NOTIFICATION_POLL_MS` | 250 | 10–60,000 |
| `SOUL_NOTIFICATION_TTL_MS` | 604,800,000 | 1,000–2,147,483,647 |
| `SOUL_NOTIFICATION_RETENTION_MAX_ROWS` | 500 | 1–100,000 |
| `SOUL_NOTIFICATION_RETENTION_POLL_MS` | 60,000 | 1,000–86,400,000 |
| `SOUL_NOTIFICATION_CAPACITY_ROWS` | 1,000,000 | 1–10,000,000 |
| `SOUL_NOTIFICATION_CAPACITY_WARN_PERCENT` | 70 | 1–100 |
| `SOUL_NOTIFICATION_CAPACITY_CRITICAL_PERCENT` | 85 | 1–100 |
| `SOUL_NOTIFICATION_CAPACITY_POLL_MS` | 60,000 | 10–600,000 |
| `SOUL_NOTIFICATION_PROJECTION_MAX_PENDING` | 256 | 1–100,000 |
| `SOUL_NOTIFICATION_PROJECTION_MAX_REORDER` | 32 | 0–100,000 |

跨字段约束：

- critical 百分比必须大于 warn 百分比。
- retry ceiling 必须大于等于 retry base。
- v2 staging 消息/字节必须不超过连接预算。

---

## 2. 监控

### 2.1 容量告警

Daemon 按 `SOUL_NOTIFICATION_CAPACITY_POLL_MS` 评估通知表容量，日志事件为：

- `notification_capacity_warn`
- `notification_capacity_critical`
- `notification_capacity_recovered`
- `notification_capacity_check_failed`

告警字段只包含计数、阈值、级别等元数据。

### 2.2 Subscriber 与 DLQ

```bash
curl -sS -H "Authorization: Bearer $SOUL_TOKEN" \
  "http://127.0.0.1:18700/v1/notification-subscribers?state=active&limit=50"
```

```bash
curl -sS -H "Authorization: Bearer $SOUL_TOKEN" \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>"
```

```bash
curl -sS -H "Authorization: Bearer $SOUL_TOKEN" \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>/dlq"
```

DLQ 列表只返回通知/Event 标识、sequence、attempts、受控错误码和时间；不返回通知正文。

### 2.3 日志边界

v2 与通知日志只记录事件名、错误类别、计数、水位和连接/订阅标识等元数据。**不得记录**：

- 消息正文、Event summary、payload
- 用户主观内容
- Bearer token、Cookie 或 URL 中的凭据

---

## 3. 管理操作

所有管理调用都需要：

```text
Authorization: Bearer <token>
Host: 允许的本地 Host
Origin: 允许的本地 Origin
```

Token 只用于认证，不用于推断 actor。

Mutation body 必须包含非空 `actor` 与 `reason`；`operationId` 可选：

```json
{
  "actor": "operator",
  "reason": "maintenance",
  "operationId": "op-2026-0001"
}
```

### 3.1 resync

适用：subscriber × Persona 已有 retention gap，需要用权威高水位完整校准。

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SOUL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "personaId": "psn_...",
    "expectedGapThrough": 42,
    "actor": "operator",
    "reason": "repair_gap",
    "operationId": "op-resync-1"
  }' \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>/resync"
```

必须声明 `expectedGapThrough`。HTTP 层不能绕过 E4 的完整校准；gap 不匹配会返回冲突。

### 3.2 skip-dlq

适用：确认某条 dead_letter 不再重试，且要解除它对 retention 的钉住。

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SOUL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "personaId": "psn_...",
    "sequence": 43,
    "actor": "operator",
    "reason": "manual_skip"
  }' \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>/skip-dlq"
```

只处置 cursor+1 的 dead_letter；不是自动跳过。

### 3.3 disable / enable

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SOUL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"actor":"operator","reason":"maintenance","operationId":"op-disable-1"}' \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>/disable"
```

```bash
curl -sS -X POST \
  -H "Authorization: Bearer $SOUL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"actor":"operator","reason":"maintenance_done","operationId":"op-enable-1"}' \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>/enable"
```

disable/enable 会写入订阅者审计；`operationId` 会写入已有 `operation_id` 列。

### 3.4 delete

```bash
curl -sS -X DELETE \
  -H "Authorization: Bearer $SOUL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"actor":"operator","reason":"cleanup","operationId":"op-delete-1"}' \
  "http://127.0.0.1:18700/v1/notification-subscribers/<subscriberId>"
```

若仍有未处置 DLQ，返回 409 `conflict`；不会自动 skip。

### 3.5 响应与错误

成功响应为 Daemon 本地形状：

```text
{ subscriber, cursors, operationId, state,
  cursorBefore?, cursorAfter?, gapFrom?, gapThrough?, gaps? }
```

常见 HTTP 错误：

- 400 `invalid_request`：缺 actor/reason、非法 body、非法参数
- 401 `unauthorized`：缺 Bearer 或 token 错误；不返回订阅者状态
- 404 `not_found`：subscriber 不存在
- 409 `conflict`：未处置 DLQ、gap 不匹配、out-of-order 等
- 503 `unavailable`：SQLITE_FULL 或服务不可用

---

## 4. D-C 断连

### 4.1 正常断连

WS v2 连接断开后：

1. 记录 `disconnected_at`，状态仍为 `active`。
2. 等待 `SOUL_NOTIFICATION_V2_DISCONNECT_GRACE_MS`（默认 30s）。
3. 到期自动 `disable`，不是 delete。
4. 保留 cursor。
5. 写审计：
   - actor=`system`
   - reason=`connection_closed`
   - 宽限时长
   - close code/reason
6. 重连不复用旧 subscriber；新连接创建新 subscriber 并重新取 Snapshot。

宽限期内 `claimNext` 会跳过该 disconnected subscriber，避免产生死信。

### 4.2 重启收敛

Daemon 启动时、dispatcher 开始 claim 之前：

- active 且 `disconnected_at` 已超宽限的 `ws_` subscriber → 立即审计 disable。
- active 且尚未超宽限 → 按剩余宽限排定时器。
- active 但 `disconnected_at` 为空（崩溃时仍连着）→ 视为孤儿，记录 disconnect(now)，再给完整宽限。
- 非 `ws_` subscriber 不触碰。

定时器 unref；shutdown 清除。重复重启是幂等的。

### 4.3 关闭码提示

- 1001 `daemon_stop`：drain
- 1013 `slow_client`：连接级出站队列溢出
- 1013 `pre_live_overflow`：Snapshot 前 staging 超限
- 1008：认证失败/超时
- 1011：注册或首帧 Snapshot 失败

---

## 5. 故障处置

### 5.1 SQLITE_FULL

Persistence 将 SQLite 的磁盘满映射为 `sqlite_full`。管理 API 返回 **503 `unavailable`**，不会把失败报告为成功，也不会静默丢弃刚提交的行。

处置：

1. 检查数据目录所在磁盘空间。
2. 确认没有持续写入放大或异常重试。
3. 扩容/清理后重启并复核容量告警。
4. 不要通过重试风暴继续压满磁盘。

### 5.2 慢客户端

出站队列 64 条 / 1 MiB；超过后 close **1013 `slow_client`**。

该关闭只影响该连接，不反压其他连接或提交。Snapshot staging 另有 32 条 / 512 KiB 子预算，超过 close 1013 `pre_live_overflow`。

### 5.3 单 Persona gap

单个 Persona 出现 gap/overflow/C6 recalibration 时：

1. 该 Persona 暂停。
2. 服务端发 `projection_invalidation`。
3. 其他 Persona 与连接继续。
4. 客户端发送局部 Pull：

```json
{ "type": "pull", "personaIds": ["psn_..."] }
```

5. A 重新校准后恢复 Push。

不要再通过“关闭整条连接”处理单 Persona gap；这是 E4b-ii 的旧 interim，E5 已替换。

### 5.4 stale_snapshot 与 snapshot_too_large

- 旧 cursor / 旧 snapshot：服务端返回 `error: stale_snapshot`，**不关闭连接**。
- Snapshot 或 membership 读超过硬上限：`error: snapshot_too_large`；不伪造快照，不继续用旧 token 冒充新边界。

### 5.5 drain

Daemon shutdown 时：

- v2 连接收到 `shutting_down` 并 close 1001。
- 不 force-kill 其他组件，不绕过 Store/Lock 顺序。
- 若 Store.close 失败，Daemon 保持 lock，不释放。

---

## 6. 安全

- 管理 API 使用 `Authorization: Bearer <token>`。
- Token 只能放在 Authorization header；**禁止** URL query 或 Cookie。
- Host/Origin 必须命中本地 allowlist。
- Token 只做认证，不携带 actor 身份。
- mutation 的 actor/reason 必须由调用方显式提供；`operationId` 可选。
- 日志不得包含 token、Cookie、通知正文或用户主观内容。

---

## 7. v1 共存

- v1 与 v2 都可以在 `/v1/ws` 协商。
- 客户端提供 `soul.ws.v2` 时选择 v2；只提供 v1 时保持 v1。
- v1 仍是 status-only Snapshot/Pull，不识别 v2 消息。
- v1 管理路由行为不变。

v1 保留；退场待生产 v2 客户端与迁移完成。当前只保证共存和回归，不定义下线日期，也不把 v1 标为 deprecated。

---

## 8. 已实现 / 验收状态

### 已实现（代码与本文件描述的当前行为）

- `soul.ws.v2` 协商、Bearer 首帧认证、注册、首帧 Snapshot 分页
- live Push、C6、局部恢复、全量/局部/续页 Pull
- D-C 宽限 disable、断连审计、重启收敛
- 管理 list/get/DLQ/resync/skip/disable/enable/delete
- v2 参数 env 配置化与边界校验
- SQLITE_FULL、慢客户端、连接风暴、drain 的现有测试覆盖

### 验收与后续

- Owner 整批验收已签署（2026-12-10，PASS）；仅 CA-OPEN-15 关闭延后，待真实客户端端到端。
- 三项委托裁决已落盘：订阅默认范围 / Session filter、管理 API 路径与 actor / operationId、v1 支持期限。
- 生产 v2 客户端、客户端迁移与 v1 退场执行仍未完成。
- Session filter、细粒度 actor 身份、SH-010 Adapter SDK / 事件接入、SH-011 Studio、SH-012 集成验收仍未实现或未完成。

已裁决项不再等待追认；未实现能力仍不得写成已交付。
