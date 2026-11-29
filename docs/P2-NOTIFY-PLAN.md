# P2 内部 Event 状态通知实施计划（草案）

> **不是实施授权。** 本文是 P2 内部通知的后续实现计划草案，只用于独立审查和 Owner 决策；不授权 Outbox、Dispatcher、Subscriber、Retention、Resync 或 WebSocket v2 的实现，也不代表任何能力已完成。
>
> 基线：`a8aaaa8534249386bd6fcfb9b75f12aeebf35b8e`  
> 固定基线 ADR：ADR-002（含 Addendum A）、ADR-003（含 Clarification）
>
> 标注约定：
> - **【事实】** 当前仓库或已合并 ADR 的事实；
> - **【已确认决议】** ADR-002 / ADR-003 或 Owner 已确认的方向；
> - **【本次建议】** 计划建议，尚未批准，不得写成已实现或已决定；
> - **【Owner 待定】** 需要 Owner 定值或裁决。

---

## 1. 范围与目标

### 1.1 本计划解决

1. 内部 Event 状态通知的持久化、分发和订阅生命周期；
2. ADR-002 §5 的八项实现设计；
3. ADR-002 Addendum A 的 A.1–A.7 落地路线；
4. F1/F2-R 已选择的 Bounded Retention；
5. WebSocket v2 与内部通知的接口边界，不实现 v2 协议。

### 1.2 本计划不解决

- WebSocket v2 的外部消息协议、Snapshot/Push/Pull 客户端的实现；
- Outbox 具体 SQL Schema、Migration 的最终定稿；
- TTL、清理频率、批量、硬容量、软告警、DLQ 保留期等数值；
- 对外 API 的最终 wire 字段；
- E1 实施本身；
- 关闭 CA-OPEN-01 或 CA-OPEN-15。

---

## 2. 当前基础只读核对

### 2.1 Event 写入与事务

**【事实】** Event 状态写入集中在 `packages/persistence/src/repositories/events.ts`：

- `commitP1Envelope`：L473–L510，INSERT `received`，同事务 UPDATE 到最终 P1 状态；
- `expireIfActive`：L449–L468；
- `expireActive`：L527–L545；
- `rejectIfActive`：L551–L569。

**【事实】** 所有写入通过 `withWrite`（`packages/persistence/src/tx/coordinator.ts` L265–L303）：

- 嵌套写抛 `nested_write`（L272）；
- 异步回调被拒绝（`assertSynchronous` L134、L288）；
- 回调失败/COMMIT 失败回滚（L299–L303）；
- 没有跨 Repository 的共享 `Tx` API。

**【事实】** `createRepositories` 在 `packages/persistence/src/repositories/index.ts` L80 返回独立 Repository 闭包；每个写方法自己开 `withWrite`。

**【推断】** 现有 API 不能把 Event 更新和 Outbox 插入组合成一次原子提交；必须新增 Persistence 内部原子写入入口。

### 2.2 Runtime / Scheduler

**【事实】** `packages/runtime/src/scheduler/scheduler.ts` 使用 Store-scoped lease（P7/P8，L14–L15、L318–L320），`stop()` 等待 in-flight handler（L911、L941）；Scheduler 与通知 Dispatcher 不是同一个组件，不能把 Scheduler lease 当作 notification lease。

**【事实】** Runtime 当前没有 notification / outbox / subscriber / cursor 实现；`packages/runtime/src/events/bus.ts` 是 in-process Ingress + buffer，不是 notification bus。

### 2.3 Daemon 装配与关闭

**【事实】** `apps/soul-daemon/src/components.ts` L124–L137 的 Ingress 是 in-process、no transport；没有 notification 组件。

**【事实】** `apps/soul-daemon/src/daemon.ts` L677–L686 装配 Ingress，没有通知分发器。

**【事实】** Daemon 关闭顺序在 `daemon.ts` 注释与关闭路径中规定：Ingress → Scheduler → Store → Lock；`Store.close()` 抛错时不释放 instance lock（D-E4-LOCK-1，`daemon.ts` L26）。后续 Dispatcher 必须接入这个逆序释放，不能在 Event/Store 关闭后继续写入。

**【事实】** R-03：Scheduler 使用空 Handler Map，不派发任务：

- `components.ts` L141：handler map empty，not retained；
- `phases.ts` L104：`running with an empty handler map; tasks are not dispatched`；
- `scheduler.ts`：handler 缺失时拒绝 `insertQueuedTask`（L964–L967），当前 `handlerKinds=0`。

**结论：** P2 通知 Dispatcher 不能复用 Scheduler 的 Handler Map 作为通知消费者；两者生命周期可以共享 Daemon 装配，但职责和 lease 不能混同。

### 2.4 Schema / Migration

**【事实】** 目标基线只有 `0001_init_core.sql`，没有 Outbox/notification/sequence/cursor/retention 表；`expected-schema.ts` 固定 P1 表/列/索引；Migration checksum、单事务、失败回滚由 `migrator.ts` 实现。

**【推断】** 新增通知表需要 `0002` Migration、expected-schema 更新、迁移测试；不能在现有表上偷加未登记列。

### 2.5 现状结论

**【事实】** 当前没有 Outbox、Dispatcher、Subscriber、cursor、retention、gap、DLQ 实现。

---

## 3. ADR-002 §5 八项实现设计

### 3.1 Outbox Schema / Migration

**【已确认决议】** Outbox 类持久化是内部通知的可靠方向；Event 最终状态、sequence、Outbox 必须同一原子提交边界。

**【本次建议】** 以“不可变通知日志 + 每订阅者 cursor”为默认方向，具体 SQL Schema 不在本计划冻结。

建议的逻辑实体：

| 实体 | 目的 | 关键约束 |
|---|---|---|
| `event_status_notifications` | 每条已提交最终 Event 状态通知 | `(persona_id, sequence)` 唯一；无正文；`created_at` |
| `event_notification_sequences` | 每 Persona 高水位/连续性 | `persona_id` 主键；只前进 |
| `event_notification_subscribers` | 订阅者与状态 | 稳定 subscriberId；active/disabled/deleted |
| `event_notification_cursors` | subscriber × Persona 连续 cursor | `(subscriber_id, persona_id)` 主键 |
| `event_notification_retention` | 每 Persona `pruned_through` | 与删除同事务更新 |
| `event_notification_attempts` | lease/retry/DLQ | 不替换通知事实；记录 generation |
| `event_notification_gaps` | gap 审计 | 不作为 gap 的第二权威；`pruned_through` 权威 |

**【本次建议】** 不在本计划冻结字段名、索引名和 SQL；Migration 只增加新表/索引，不修改 `events` 列。

**【本次建议】** 迁移顺序：

1. 新增 sequence 表；
2. 新增 notification 表及唯一索引；
3. 新增 subscriber/cursor 表；
4. 新增 retention/gap/attempt/DLQ 表；
5. 更新 `expected-schema` 与 migration 测试；
6. 不把 Outbox 注入现有 `0001`。

### 3.2 通知 ID 与幂等键

**【已确认决议】** 不暴露 Outbox ID 作为外部协议 sequence。

**【本次建议】**

- 内部 notification 使用独立 opaque `notification_id`，或使用受控复合主键；不要把全局自增 ID 当外部 sequence；
- 外部只使用 Persona-local `sequence`；
- 幂等键至少包含 `(subscriber_id, persona_id, sequence)`；
- 相同 sequence 重发不产生新 sequence；
- 消费者幂等，不得只依赖“消息只发一次”。

**【Owner 待定】** `notification_id` 是否暴露为内部 API；建议不暴露。

### 3.3 Claim / Lease / Generation / 并发分发

**【已确认决议】** 内部 at-least-once，消费者幂等；Persona 内顺序优先，不要求全局顺序。

**【本次建议】**

- 每 `(subscriber, persona)` 同一时刻最多一个 active claim；
- claim 使用事务 CAS；lease owner、expiry、generation；
- 旧 generation ACK 无效；
- 同一 Persona 不跳过较小 sequence；
- 不同 subscriber / Persona 可独立推进；
- Dispatcher 调用消费者必须在 SQLite 事务外；
- 当前单 Daemon 只运行一个 Dispatcher；多 Dispatcher 仅作为未来扩展，不允许默认并发。

**【推断】** 单进程 Promise 不能证明旧执行已停止；lease expiry 后旧副作用仍可能发生。消费者必须使用 `(subscriberId, personaId, sequence)` 幂等或 fencing。

### 3.4 重试退避 / DLQ / 清理

**【本次建议】**

- retry 有上限，指数退避或固定退避参数可配置；具体曲线 Owner 定；
- 永久失败进入 DLQ；DLQ 阻塞对应 subscriber × Persona；
- 未处置 DLQ 不被普通 TTL 清理，并钉住 `pruned_through`；
- 人工 Skip 显式、授权、审计；Skip 后才可进入 retention；
- 不做自动 Skip；
- 清理只删除已由 floor 证明安全的通知。

### 3.5 多订阅者确认模型

**【本次建议】** 采用“单不可变通知 + 每 subscriber × Persona 连续 cursor”，不采用单一全局 delivered 状态。

理由：

- 一个订阅者失败不阻塞其他订阅者；
- 不为每个订阅者复制 notification payload；
- 与 Persona-local cursor、gap 和 retention floor 对齐。

**【Owner 待定】** 是否需要每个订阅者的 per-notification ACK 审计；如果需要，可在 cursor 基础上增加独立 ack 记录，但不改变权威 gap 事实。

### 3.6 Persona 内顺序持久化

**【已确认决议】** 优先 Persona 内顺序，不要求全局顺序。

**【本次建议】**

- sequence 由 Persistence 在 Event 最终状态事务中分配；
- `(persona_id, sequence)` 唯一；
- subscriber cursor 按 Persona 独立；
- Dispatcher 按 `(subscriber, persona, sequence)` 认领；
- 同一 Persona 后续 sequence 不得越过未完成 sequence；
- 不允许全局单队列作为唯一顺序模型。

### 3.7 订阅 API 与生命周期

**【已确认决议】** 新订阅者从当前高水位开始、不回放历史；Persona 显式加入；新 Persona 不自动加入；新注册与重新启用不同；`registrationId` 不是已批准协议字段。

**【本次建议】** 内部 API 至少支持：

- `registerSubscriber(personaIds, start=currentHighWater)`；
- `disableSubscriber(subscriberId)`；
- `enableSubscriber(subscriberId)`；
- `deleteSubscriber(subscriberId)`；
- `getSubscriberState(subscriberId)`。

具体 wire 字段和 HTTP 路径不在本计划定稿；不得把 `registrationId` 写成必需协议字段。

### 3.8 版本号 / 游标取舍

**【已确认决议】** 不建立第二套内部/WebSocket Event status sequence；内部与外部使用同一 Persona-local sequence。

**【本次建议】**

- Event status 使用同一 `sequence`；
- Retention 使用 `pruned_through`，不是第二套 sequence；
- 投影成员变化使用 ADR-003 C6 的独立版本/epoch，不能混入 Event status sequence；
- 不引入全局 sequence；
- 如需 opaque cursor，仅作为 API 编码，不改变底层 sequence 语义。

---

## 4. Addendum A 落地映射

### 4.1 A.5 原子提交边界

**【已确认决议】** Event 最终状态、sequence、Outbox 记录同一原子提交边界。

**【本次建议】** Persistence 新增一个内部写入服务：

1. 在现有 Event 写入事务内更新最终状态；
2. 只对实际状态变化分配 sequence；
3. 插入 notification；
4. 读回最终行；
5. 任一步失败整体回滚。

不把 Outbox 插入放在 Event 写入事务之后，也不让 Runtime 直接拿 `DatabaseSync` 或裸 SQL。

### 4.2 A.6.2 `min()` 清理上界

**【已确认决议】** 使用 per-Persona `pruned_through`；`retention_floor = pruned_through + 1`；`cursor < pruned_through` 为 gap。

**【本次建议】** 每个 Persona 的清理候选：

```text
candidate = min(
  TTL 允许清理的最高 sequence,
  min(Active subscriber cursor),
  min(未处置 DLQ sequence) - 1,
  notification high-water
)
```

然后：

```text
delete notifications where sequence <= candidate
set pruned_through = max(old_pruned_through, candidate)
```

删除和 floor 更新同一事务；`candidate` 不得回退。

### 4.3 A.4 DLQ 钉住 floor

**【已确认决议】** 未处置 DLQ 不参与普通 TTL，DLQ sequence 阻止 `pruned_through` 越过。

**【本次建议】**

- 未处置 DLQ 的最小 sequence 进入 `min()`；
- DLQ 之后的通知不能越过 DLQ 清理；
- 人工 Skip 后保留审计 gap，才允许后续 retention；
- 不允许自动 Skip 释放 floor。

### 4.4 A.1–A.3 订阅 / ACK / cursor 事务

**【已确认决议】**

- 注册、cursor、高水位在同一原子边界；
- cursor 是连续完成位置；
- ACK、lease 释放、cursor 更新同事务；
- 旧 generation ACK 无效。

**【本次建议】**

- 注册事务读各 Persona 高水位并写 subscriber/cursor；
- ACK 事务校验 lease generation；
- 重复 ACK 幂等；
- cursor 不回退；
- 不允许通过“跳过”推进 cursor。

---

## 5. Owner 待定参数

> 以下均不是已定值；不得在计划/代码中写成已批准数值。

| 参数 | 选项 | 建议 | 影响 |
|---|---|---|---|
| TTL | 全局 / per-Persona | per-Persona + 全局默认 | 存储、清理粒度 |
| 清理频率 | 固定周期 / 自适应 | 固定周期，后续测量调 | 存储增长/CPU |
| 清理批量 | 小批 / 大批 | 有界小批 | 锁时间/延迟 |
| 硬容量 | 按条数 / 字节 / 两者 | 两者都有 | G1/Event 可用性 |
| 软告警 | backlog 比例/百分比 | 分级告警 | 运维 |
| DLQ 保留期 | 永久到处置 / 人工归档 | 未处置不自动清理；归档策略 Owner 定 | 存储/DLQ 安全 |
| 自动禁用阈值 | 离线时长 / 未 ACK 时长 | 仅 Disabled，且禁止仅为释放空间禁用 Active | 可靠性/清理 |

**【已确认决议】** Active subscriber 阻止普通 TTL 清理；不得仅为释放空间自动禁用 Active subscriber。  
**【Owner 待定】** 长期离线自动禁用阈值、Active 落后但未离线的处置、DLQ 归档/保留期、硬容量数值。

---

## 6. Resync API / 授权 / 审计 / 并发提案

### 6.1 状态

```text
active
  -> needs_resync (gap detected)
  -> resyncing
  -> active (successful calibration)
```

- `needs_resync` 时暂停该 subscriber × Persona 后续投递；
- 其他 subscriber / Persona 继续；
- gap 不等于 delivered、ACK 或成功追赶；
- 不得自动 Skip。

### 6.2 API 提案

**【本次建议】** 仅提出边界，不冻结 wire：

```text
POST /v1/notification-subscribers/:subscriberId/resync
body: { personaId, expectedGapThrough, reason }
auth: 管理 Bearer Token
response: { operationId, state, previousGap, newCursor }
```

- 授权：现有管理 Token；未来细粒度授权另议；
- 请求必须声明已知 gap（`expectedGapThrough`），否则拒绝；
- 审计：actor、time、subscriber、Persona、gap from/to、operationId、结果；
- 与 cleanup/ACK 并发：事务 CAS；cleanup 不能越过 resync 中 cursor；
- 成功条件是 ADR-003 C4 的完整校准（H + C6 边界 + 原子应用），不是单个 Event 查询；
- 失败不得部分推进 cursor；
- 新 cursor 由本次校准的 H 建立，具体字段/API 待实现设计。

### 6.3 与 ADR-003 C4/C6

- 复用 Event status sequence 和 Snapshot/Pull 的 `S ≤ H`；
- `H` 仅用于 Event status；
- 投影成员变化仍由 C6 独立边界处理；
- Snapshot/Pull 只恢复当前投影，不承诺补齐历史状态转换；
- 外部 WebSocket Push 仍 best-effort。

---

## 7. G1 容量 / 告警 / 回滚

### 7.1 故障分类

| 场景 | 事务状态 | 结果 |
|---|---|---|
| `SQLITE_FULL` 在 Event 状态写入/Outbox 插入/COMMIT 前 | 未提交 | 整个事务回滚；不产生 Event 状态/sequence/notification |
| `SQLITE_FULL` 在 COMMIT 时 | 未提交/提交失败 | 回滚；客户端收到明确错误 |
| Event 成功提交后 Dispatcher 失败 | 已提交 | 不回滚 Event；按 D9 |
| 消费者失败 | 已提交 | 不回滚 Event；DLQ/retry |
| Cleanup 失败 | 已提交或未提交 | 不删除未完成通知；告警 |

### 7.2 规则

**【已确认决议】** G1：Outbox 容量导致原子持久化无法完成时，Event 状态、sequence、Outbox 整体事务失败/回滚；不得静默丢弃。

**【本次建议】**

- 错误分类区分 `SQLITE_FULL` / 容量拒绝 / 普通 DB 错误；
- 提交前失败返回明确错误，不产生 notification；
- 提交后失败绝不回滚 Event；
- 软告警、硬容量、backlog 监控作为运行配置；
- 清理受阻不能绕过 G1；
- 不允许自动 Skip 或静默删除作为容量方案。

---

## 8. WebSocket v2 集成点（只定边界）

**【已确认决议】** ADR-003 Hybrid、v2/v1、Snapshot+Push+Pull、外部 best-effort 不变。

**【本次建议】** 只预留以下接口边界：

1. **sequence 复用**：WS v2 直接消费内部 Event status notification 的 Persona sequence，不新建第二套；
2. **C3**：订阅先于 Snapshot；`S ≤ H`；同一 Snapshot 读取边界；
3. **C4.4**：Snapshot 成功应用后，`sequence ≤ H` 的 pending 可丢弃；`>H` 保留按序；
4. **C4.9**：Dispatcher 可乱序到达，WebSocket 发送层按 Persona sequence 重排，严格递增，重复同一 sequence 不推进；
5. **C6**：投影成员变化使用独立边界，不用 Event status H 判断；
6. **边界**：WS v2 不直接读 Persistence/Outbox；只消费 Runtime 提供的内部 notification 接口。

不实现 v2、Snapshot 解码或客户端。

---

## 9. 分批实施路线

### E1 — Schema 与原子写入

- 新增 notification/sequence/subscriber/cursor/retention/attempt/DLQ 表与 Migration；
- 更新 expected-schema；
- 新增 Persistence 原子 Event+notification 写入；
- 验收：Event 状态/sequence/Outbox 同事务；失败全回滚；重复/no-op 不产生 sequence；tests。

### E2 — Dispatcher / lease / cursor

- Dispatcher claim/lease/generation/ACK；
- per-subscriber/per-Persona 队列；
- 旧 generation ACK 拒绝；
- 验收：at-least-once、重复幂等、Persona 顺序、其他订阅者隔离。

### E3 — 多订阅者、retention、gap

- 多订阅者 cursor；
- `pruned_through`、cleanup `min()`、DLQ pin、gap 检测；
- Disabled 不阻塞；Active 阻止；
- 验收：cleanup vs ACK/disable/write、崩溃、floor/gap。

### E4 — Resync / DLQ / disable-enable

- resync API 边界、授权、审计；
- DLQ、人工 Skip、disable/enable；
- 验收：有 gap/无 gap、并发、拒绝自动 Skip。

### E5 — WS v2 内部消费者边界

- 只接内部通知接口，实现 sequence/H/pending 边界；
- 不实现 v2 外部协议；
- 验收：C3/C4.4/C4.9/C6 边界测试。

### E6 — 配置、容量、故障注入、运维

- 参数配置、软/硬容量、告警；
- SQLITE_FULL、崩溃窗口、并发；
- 验收：G1 回滚、no silent drop、runbook。

### 最终验收

独立审查：Schema/Migration、事务、Dispatcher、Retention、Resync、WS 边界；不得把计划完成当验收。

---

## 10. 测试矩阵

| 故障/场景 | 期望 |
|---|---|
| Event 事务插入后失败 | Event/sequence/notification 全回滚 |
| Event 已提交、notification 写入失败 | 不允许（同事务） |
| 重复状态写入 | 不产生新 sequence |
| CAS miss | 不产生 notification |
| Dispatcher crash after commit | 重启后 pending 仍可投递 |
| claim 后崩溃 | lease 过期，重投 |
| 旧 generation ACK | 拒绝，不推进 cursor |
| consumer 成功、ACK 前崩溃 | 重复，幂等 |
| 并发 cleanup × ACK | 不删 active 未完成；floor 正确 |
| 并发 cleanup workers | CAS/单事务，只有一个推进 |
| DLQ × cleanup | DLQ 钉住 floor，不清理 |
| DLQ × Disabled | 各自独立；不自动 Skip |
| Active cursor 落后 | 阻止 TTL；不产生 gap；不自动禁用 |
| Disabled cursor 被越过 | 产生 gap；重启用 resync |
| `SQLITE_FULL` | 提交前回滚；明确错误；告警 |
| Snapshot 失败 | 不部分推进 cursor |
| Resync 并发 cleanup | CAS/事务；不丢 gap 证据 |
| 多 Persona 缺口 | 一个不影响其他 |
| 旧 Snapshot/Pending | `≤H` 丢弃，`>H` 按序 |

---

## 11. 被挂起检查点覆盖

本计划不另设复审批次，但在 E0/E1 前核对：

- **D-E4-LOCK-1**：`daemon.ts` L26，Store.close 抛错时锁不释放；Dispatcher 关闭必须排在 Store/Lock 之前。
- **R-03 空 Handler**：`components.ts` L141、`phases.ts` L104；Scheduler 不派发任务；通知 Dispatcher 不能把空 Handler 当消费者。
- **SH-008E/009**：当前装配事实和未验收状态以 MODULES/OVERVIEW/RUNTIME-LIFECYCLE 为准；本计划不改变其验收结论。

---

## 12. 风险

- Active slow subscriber 阻止清理，可能导致 G1 容量失败；禁止仅为释放空间自动禁用 Active。
- DLQ 未处置长期钉住 floor；需要人工处置/归档，不能自动清理。
- Disabled subscriber 产生 gap；Resync 只能恢复当前投影，不能补齐历史。
- 旧 lease 实例的外部副作用不能撤销；消费者必须幂等。
- 没有代码、没有运行测试；所有设计为计划建议。
- 具体 Schema/参数未定；不得把本计划当实施授权。

---

## 13. Owner 待定清单

1. Outbox 总容量/单 Persona/单订阅者上限；
2. TTL 与 per-Persona/全局选择；
3. 清理频率、批量；
4. 软告警阈值、硬容量阈值；
5. DLQ 保留/归档期限与处置责任；
6. 长期离线自动禁用阈值；
7. Active 落后但未离线时的运维处置（不得自动禁用）；
8. Resync API 的最终授权/审计字段；
9. 是否需要 per-notification ACK 审计；
10. WS v2 消费者边界的具体接口。

---

**本文不是实施授权。** 所有 `【本次建议】` 仍需独立审查和 Owner 决策；不得开始 E1 或修改源码。
