# ADR-002 — Event 状态内部通知契约（CA-OPEN-01 P2）

- **状态**：已接受（Accepted）；实现未开始
- **日期**：2026-11-28
- **决策者**：wblnn（项目所有者）
- **关联**：CA-OPEN-01 P2 · CA-OPEN-15 E0 · SH-008C · 冻结 Cognitive Architecture R1.5
- **调查依据**：CA-OPEN-01 P2 E1 只读分析（关键事实直接引自本文所列源码路径）；CA-OPEN-15 E0 只读分析
- **基线**：`1129667ba99ed70555b2f62422a6fa7b64e7a2f7`

---

## 1. 背景

CA-OPEN-01 的 P2 子集要求：Event / status 变更在本地权威状态成功提交后，向内部订阅者发出最小通知，并定义其可靠性与恢复语义。

当前实现（基线 `1129667`）的事实是：

- Event 生产写入集中在 Persistence Repository：
  - `packages/persistence/src/repositories/events.ts` L473–L500（`commitP1Envelope`：插入 `received` 并同事务更新为最终 P1 状态）；
  - L449–L468（`expireIfActive`）；
  - L527–L546（`expireActive`）；
  - L551–L570（`rejectIfActive`）。
- 所有写方法经 `withWrite`（`packages/persistence/src/tx/coordinator.ts` L265–L301）提交。
- Runtime 的 Ingress 调用 `commitP1Envelope`（`packages/runtime/src/events/bus.ts` L687），并在 TTL 时调用 `expireActive` / `rejectIfActive`（L428–L440）；Recovery 调用 `expireIfActive`（`packages/runtime/src/recovery/recover.ts` L713）。
- **当前没有任何内部通知、订阅者、publish 或 outbox。**
- Daemon 只装配 Ingress，没有 notification 回调：
  - `apps/soul-daemon/src/components.ts` L124–L137；
  - `apps/soul-daemon/src/daemon.ts` L677–L686；
  - `apps/soul-daemon/src/phases.ts` L160–L163、L332（`transport: none` / `acceptsInput: false`）。
- 当前 Daemon WebSocket 是**状态快照 pull**，不是事件推送；外部投影属于 CA-OPEN-15，不在本 ADR 内。依据：
  - `docs/architecture/MODULES.md` L106；
  - `docs/architecture/OVERVIEW.md` L124；
  - `apps/soul-daemon/src/api/ws.ts` L429–L430、L108–L184；
  - `apps/soul-daemon/test/api-ws.test.ts` L579（明确无周期 push）。

因此需要一个只约束**内部 Event 状态通知**的 ADR；外部 WebSocket、外部 Stimulus transport 和 P3 记忆提交通知不能混入本决策。

## 2. 决策

负责人已接受以下方向：

| # | 决策 | 说明 |
|---|---|---|
| D1 | 首期内部通知范围仅覆盖 **Event 状态** | 不覆盖 Persona、Task、Daemon 或其他领域状态 |
| D2 | 通知必须发生在权威状态事务**成功提交之后** | 不得在提交前通知，不得暴露未提交状态 |
| D3 | 通知表达该事务**最终提交的状态** | 不暴露事务内部中间状态；同一事务内的中间转换不单独通知 |
| D4 | 最小通知字段为 `personaId`、`eventId`、`status`、`statusReason` | 不携带正文、摘要或模型内容 |
| D5 | 采用 **Outbox 类持久化通知记录**作为可靠分发方向 | 具体表结构/Schema/Migration 未决 |
| D6 | 分发语义为 **at-least-once** | 允许重复，不能静默丢失 |
| D7 | 消费者必须具备**幂等处理能力** | 重复通知不得造成重复副作用 |
| D8 | 优先保证 **Persona 内顺序** | 不要求本 ADR 裁决全局顺序 |
| D9 | 订阅者失败**不得回滚**已提交 Event | 提交是权威事实，通知失败是后续问题 |
| D10 | 订阅者失败应**隔离** | 一个订阅者失败不应阻塞其他订阅者 |

D5–D8 是语义方向，不是已冻结的 Schema 或实现。

## 3. 通知契约

### 3.1 触发与内容

- 触发点：Event 状态的权威事务提交成功后。
- 通知对象：该事务最终提交的 Event 状态。
- 最小字段：
  - `personaId`
  - `eventId`
  - `status`
  - `statusReason`
- 不包含：正文、摘要、模型内容、Archive 内容、隐藏生成上下文。
- 不在事务提交前发出通知；不得把未提交的行当作已提交事实。
- 同一事务内部的中间状态不产生独立通知；只表达最终状态。

### 3.2 可靠性与重复

- at-least-once：通知可以被重复投递，但不能因进程内回调失败而视为无需恢复。
- 消费者必须幂等；重复通知不得造成重复业务副作用。
- 通知记录的持久化与 Event 状态的提交必须满足可靠分发所需的原子绑定；具体事务组合、Repository 和 Schema 属于实现设计，尚未裁决。
- 失败的通知必须可恢复；具体重试、退避、死信和清理策略未决。

### 3.3 顺序

- 优先保证 Persona 内顺序；同一 Persona 的 Event 状态通知按提交顺序处理。
- 本 ADR **不要求全局顺序**。
- 具体持久化顺序机制（sequence/version/cursor）未决。

### 3.4 订阅者失败与隔离

- 订阅者失败不得回滚已提交 Event。
- 一个订阅者失败不得阻塞其他订阅者。
- 订阅者是否重试、跳过或暂停由后续实现设计决定；本 ADR 只固定隔离与不回滚。

## 4. 范围边界

### 4.1 本 ADR 解决的

- Event 状态提交后的内部通知契约；
- 通知范围、最小字段、最终状态、at-least-once、消费者幂等、Persona 内顺序、失败隔离；
- Outbox 类持久化作为可靠分发方向。

### 4.2 本 ADR 不解决的

- 外部 WebSocket Pull / Push / Hybrid；
- 外部消息协议、子协议、消息类型；
- 外部订阅范围、鉴权、重连、补偿；
- 外部 Stimulus transport / Adapter 入站协议；
- P3 记忆提交、派生索引刷新、恢复顺序；
- Outbox 的具体 Schema、Migration、Repository、分发器实现；
- 通知 ID、幂等键、认领/租约、重试退避、死信、清理；
- 多订阅者确认模型；
- 订阅 API 与生命周期；
- 是否需要额外版本号或游标；
- 全局顺序。

### 4.3 与 CA-OPEN-15 的关系

- 内部通知只表达已提交的 Event 状态变化。
- 外部 WebSocket **可以**订阅内部通知，但不得直接耦合到 Persistence 写事务，也不得把内部 callback 当作外部协议。
- CA-OPEN-15 仍需独立裁决：
  - 外部消息协议；
  - 订阅范围；
  - snapshot / push；
  - 重连与补偿；
  - 外部慢客户端和背压。
- 本 ADR **不自动要求** WebSocket 采用 Push；CA-OPEN-15 仍可选择 Pull、Push 或 Hybrid，但三种方案都必须遵守本 ADR 的内部通知契约。
- 本 ADR 不关闭 CA-OPEN-15。

### 4.4 与 CA-OPEN-01 其他部分的关系

- 本 ADR 只固化 P2 子集；CA-OPEN-01 整体仍 OPEN。
- P3 记忆提交器的内部通知触发时点、可靠性和派生索引刷新顺序不在本 ADR 内。
- 本 ADR 不授权实现 Outbox 或通知分发器。

## 5. 后续实现设计（未裁决）

以下内容必须由后续实现设计/独立审查决定，不得从本 ADR 推断为已批准：

1. Outbox 具体 Schema / Migration；
2. 通知 ID 生成与幂等键；
3. Outbox 认领、租约、并发分发策略；
4. 重试退避、死信与清理策略；
5. 多订阅者确认模型；
6. Persona 内顺序的具体持久化机制；
7. 订阅 API 与生命周期；
8. 是否需要额外版本号或游标。

## 6. 后果

**正面：**

- 内部通知契约与外部 WebSocket 解耦，CA-OPEN-15 可以在不修改 Persistence 写事务的前提下裁决 Pull / Push / Hybrid。
- Outbox 方向为崩溃恢复和 at-least-once 提供可行基础。
- 最小字段限制减少正文和模型内容泄露风险。
- Persona 内顺序优先符合当前 Persona 级队列与隔离边界。

**代价与风险：**

- Outbox 需要未来的 Schema/Migration、分发器、重试与清理，增加运行复杂度。
- 消费者必须实现幂等，增加每个订阅者的实现要求。
- 如果实现错误地把 outbox 记录写成非原子或不可恢复，at-least-once 会退化为 best-effort；这必须由实现审查阻止。
- 本 ADR 不解决外部协议的可靠性，CA-OPEN-15 仍需独立设计。

## 7. 未选择的方案

| 方案 | 未选择原因 |
|---|---|
| 仅进程内提交后回调 | 提交与回调之间存在崩溃窗口，缺少恢复记录；不能作为可靠分发基础 |
| 仅扫描当前 Event 状态 | 当前 `updated_at` 不是严格序列，无法可靠重建中间状态或发现已丢失通知；需要额外的游标/版本，不能单独保证 P2 可靠性 |
| 直接绑定 WebSocket | 会让内部提交语义依赖外部连接、认证、客户端存在和网络背压，违反 CA-OPEN-01/15 边界 |
| 外部消息代理 | 引入额外基础设施，超出 P1 单进程 SQLite 边界，且未在本决策中批准 |

Outbox 类持久化是已接受的方向；具体实现不得把“Outbox 类”解释为已完成的 Schema 或代码。

## 8. 合规检查

后续实现必须至少满足：

1. 只在 Event 状态事务提交后通知；
2. 通知表达最终提交状态；
3. 最小字段不扩展为正文/摘要；
4. 支持 at-least-once；
5. 消费者幂等；
6. Persona 内顺序优先；
7. 订阅者失败不回滚 Event，且不阻塞其他订阅者；
8. 不把内部通知直接绑定到 WebSocket；
9. 不把外部 Pull/Push/Hybrid 结论写入本 ADR；
10. 不把未决实现细节写成已批准。

## 9. 参考

- 冻结 R1.5：CA-OPEN-01（L657）、CA-OPEN-01/15 边界（L675）；
- CA-OPEN-15 E0 只读审查记录（2026-11-28，未入仓）；
- CA-OPEN-01 P2 E1 只读审查记录（2026-11-28，未入仓）；
- `packages/persistence/src/repositories/events.ts` L449–L570；
- `packages/persistence/src/tx/coordinator.ts` L265–L301；
- `packages/runtime/src/events/bus.ts` L428–L440、L687；
- `packages/runtime/src/recovery/recover.ts` L713；
- `apps/soul-daemon/src/components.ts` L124–L137；
- `apps/soul-daemon/src/daemon.ts` L677–L686；
- `apps/soul-daemon/src/phases.ts` L160–L163、L332；
- `docs/architecture/MODULES.md` L106；
- `docs/architecture/OVERVIEW.md` L124；
- `apps/soul-daemon/src/api/ws.ts` L429–L430、L108–L184；
- `apps/soul-daemon/test/api-ws.test.ts` L579。

**本 ADR 只记录已接受的内部通知方向；不代表 Outbox、通知分发器、WebSocket push 或任何实现已完成。**

---

# Addendum A — Event 状态通知的订阅、顺序与失败语义

- **状态**：Accepted Addendum — Owner-confirmed 2026-11-28；实现未开始
- **归属**：ADR-002 Addendum；不重写、不删除 ADR-002 的 D1–D10 与原有 Accepted 记录
- **关联**：ADR-003 Clarification、CA-OPEN-01 P2、E0.2-FROZEN
- **说明**：本 Addendum 只补充订阅初始化、sequence、ACK、DLQ、禁用与容量语义；不授权 Outbox、Dispatcher 或 Subscriber 实现。F1/F2-R 已由 Owner 选择 **Bounded Retention**；具体 TTL、阈值、批量和 API 仍未定值。

## A.1 订阅初始化与范围（A1 / A2）

- 新订阅者注册时，对每个显式选择的 Persona 读取当前 Event status sequence 高水位 `S`。
- 新订阅者的 Persona cursor 初始化为 `S`；不默认回放 `S` 之前的历史通知。
- Persona 必须显式加入订阅范围；新建 Persona 不会自动扩大已有订阅。
- 注册、cursor 初始化和高水位读取必须位于同一个原子写事务或等效串行化边界。
- 新订阅注册与既有订阅重新启用是不同操作；不得用重新注册隐式重置已有 cursor。
- `registrationId` 仅是可选的实现幂等建议，不是已批准的协议字段或必需 API 字段。若实现采用，同一 ID 的重试应返回既有注册状态，不能创建第二个订阅者。
- 注册失败不得留下订阅者或 cursor 的部分状态。

## A.2 Lease 与消费者副作用（B1）

- lease / claim 只控制通知认领与 ACK 权限。
- lease 过期不能证明旧消费者代码已停止。
- 旧 generation 不得 ACK 或推进 cursor。
- 旧执行仍可能产生外部副作用。
- 消费者应按 `(subscriberId, personaId, sequence)` 幂等，或使用适当的 fencing token。
- 不承诺 exactly-once；不承诺 lease 能撤销已经发生或仍在发生的外部副作用。

## A.3 ACK 与 cursor（D1）

- 每个 `(subscriberId, personaId)` 独立维护连续 cursor。
- cursor 表示最后连续完成并 ACK 的 sequence，不是最后认领或最后投递。
- 只有连续完成的 sequence 才能推进 cursor；后续完成不能越过前面的未完成 sequence。
- 重复投递必须幂等；重复 ACK 不倒退 cursor。
- 旧 lease generation 的 ACK 无效。
- ACK、lease 释放与 cursor 更新必须在同一事务中完成。
- 不使用允许越过缺口的 completed-set 语义。

## A.4 DLQ 与人工 Skip（D2）

- 永久失败进入 DLQ。
- 对应 subscriber × Persona 的后续 sequence 暂停，不得越过失败项。
- 其他 subscriber 和其他 Persona 继续独立推进。
- Skip 必须显式授权并留下审计记录，至少包括 actor、reason、time、subscriber、Persona、sequence 和原状态。
- Skip 推进 cursor，并留下可审计的序列缺口。
- Skip 明确放弃该 sequence 的 at-least-once 交付义务。
- 不得因清理、离线、超时或重试次数自动 skip。
- DLQ 记录与通知记录保留到明确处置；DLQ 不是 delivered。
- 未处置 DLQ 的通知不参与普通 TTL 清理；对应 DLQ sequence 形成该 Persona 的清理下界。
- `pruned_through` 不得越过未处置 DLQ；其后的通知也不能被清理越过，否则无法维持连续 prefix floor。
- 只有显式授权、审计完成的人工 Skip / disposition，才允许放弃该 sequence 的 at-least-once 义务并进入后续 retention。
- 不得用 TTL、离线、超时或重试次数隐式处置 DLQ。

## A.5 Sequence 与通知事务（E1 / E2）

- 内部通知携带 Persona-local sequence。
- 该 sequence 与 ADR-003 外部 WebSocket 使用同一逻辑 sequence。
- 不另建内部独立 sequence；不暴露 Outbox ID 作为协议 sequence。
- 每次实际提交的新 Event 最终状态变更分配一条 sequence。
- `received` 等事务内中间状态不单独分配；同一 Event 后续新的实际最终状态变化可以产生新 sequence。
- Event 状态、sequence 和 Outbox 记录必须位于同一原子提交边界。
- 事务回滚不消耗已提交 sequence。
- 重复请求、CAS miss、无状态变化、重复投递不产生新 sequence。
- 不得将“每次状态变更”扩大为“每次写入尝试”。

## A.6 禁用、长期离线与 Bounded Retention（F1 / F2）

Owner 已确认采用 **Bounded Retention**。F1/F2-R 不再作为三选一未决问题保留；具体 TTL、清理频率、自动禁用阈值、批量和 API 仍未定值。

### A.6.1 Active 与 Disabled subscriber

- 禁用订阅者保留 cursor；禁用不是 Skip，不自动取消历史交付义务。
- **Active subscriber 阻止普通 TTL 清理**：Active 的连续 cursor 构成该 Persona 的清理上界。
- 普通 TTL 不得越过任何 Active subscriber 的 cursor。
- Active subscriber 不因落后、超时或 TTL 自动产生 retention gap。
- 不得仅为释放空间而自动禁用 Active subscriber。
- Disabled subscriber 保留原 cursor，但不阻止普通 TTL 清理。
- 清理越过 Disabled subscriber 的 cursor 后，必须可检测并报告 gap。
- 重新启用不得静默重置 cursor；有 gap 时必须进入显式 resync，无 gap 时从原 cursor 继续。
- Active/Disabled 状态变化与清理必须使用持久化事务边界协调，不能依赖进程内锁或 Promise 顺序。

### A.6.2 Per-Persona retention floor

- 每个 Persona 维护持久化的 `pruned_through`：该 Persona 的通知序列中，已经由 retention 确定清理的最高连续 sequence。
- `retention_floor = pruned_through + 1`。
- `cursor < pruned_through` 表示该 subscriber × Persona 存在 retention gap。
- Gap 范围为 `(cursor + 1) .. pruned_through`；`cursor == pruned_through` 表示没有 retention gap。
- `pruned_through` 是 gap 检测的权威事实；gap 记录用于恢复与审计，不得形成互相竞争的第二套判定来源。
- 不得仅凭 notification 行的缺失推断 gap；不得仅凭“没有收到 Push”推断 gap。
- 通知删除与 `pruned_through` 更新必须在同一原子事务；不允许“记录已删除但 floor 未推进”或“floor 推进但记录未删除”的已提交状态。
- 清理上界必须同时不超过：Active subscriber 的最小连续 cursor、未处置 DLQ 的最小 sequence 减一、该 Persona 的 notification high-water，以及 TTL 允许范围。
- Disabled subscriber 不构成清理阻塞条件；但其滞后必须通过 gap 可观测。
- 清理失败或受阻必须可观测；不得静默继续。

### A.6.3 Gap 与 Resync

- gap 是通知历史无法继续完整追赶的事实，不等于 delivered、ACK 或成功追赶。
- gap 不自动推进 cursor。
- gap 后暂停该 subscriber × Persona 的后续通知投递；其他 subscriber、其他 Persona 不受影响。
- resync 必须是显式操作并保留审计。
- 可用权威 Snapshot 或满足完整校准条件的 Pull 恢复当前状态投影；Snapshot/Pull 不能恢复已过期的历史状态转换，也不能宣称补齐 gap 期间的全部历史通知。
- Snapshot/Pull 校准失败不得部分推进 cursor；只有完整校准成功并完成原子应用后，才允许按明确的 resync 规则推进 cursor。
- 新 cursor 的具体 API、授权方式、持久化状态字段和并发协议留待后续实现设计；本 ADR 不冻结这些实现细节。
- 本语义不改变 ADR-003 C4 的连续 Event status Push、Snapshot/Pull 高水位，也不改变 C6 的投影成员独立边界。

### A.6.4 未定参数与有界性

TTL、清理频率、批量、自动禁用阈值、DLQ 保留期限和 gap/resync 的运维参数仍未由 Owner 定值；不得在本 ADR 中编造数值。

Bounded Retention 不保证所有情况下数据库绝对有界：Active subscriber 的保护、未处置 DLQ、清理受阻或容量上限都可能使 backlog 持续增长。此类情况必须通过告警和 G1 处理，不得静默丢弃或自动 Skip。

## A.7 Outbox 容量与提交语义（G1）

- Outbox 不允许静默丢失已承诺的通知。
- Event 状态、sequence 和 Outbox 记录必须处于同一原子提交边界。
- Outbox 达到硬容量上限、导致原子持久化无法完成时，Event 状态、sequence、Outbox 整个相关事务失败并回滚。
- 这是**提交前失败**，不是已提交 Event 被订阅者失败回滚。
- 一旦 Event 状态成功提交，后续 Dispatcher、Subscriber 或 Consumer 失败不得回滚 Event；继续遵守 ADR-002 原 D9。
- 必须产生可观测告警；空间恢复后允许重试。
- Bounded Retention 不覆盖 Active subscriber 或未处置 DLQ 的保留义务；retention 无法推进时不能静默丢弃通知。
- 清理受阻不能绕过 G1；最终仍遵守 Outbox 原子失败/回滚。
- 软告警、硬容量上限、backlog 监控属于实现/运维设计。
- 容量、告警阈值和运维处置仍是实现/运维配置。
- 该策略以 Event 写入可用性换取不静默丢失通知；这是明确代价，不是无成本的可靠性增强。

## A.8 原有约束保持

本 Addendum 不削弱 ADR-002 原有约束：

- 已提交最终 Event 状态才通知；
- 内部 at-least-once；
- 消费者幂等；
- Persona 内顺序优先；
- 订阅者失败不回滚已提交 Event；
- 一个订阅者失败不得阻塞其他订阅者。

**本 Addendum 是已确认语义的正式记录；不代表 Outbox、Dispatcher、Subscriber 已经实现或验收。F1/F2-R 已选择 Bounded Retention；具体参数仍未定值。**
