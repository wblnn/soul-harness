# P2 SH-010 — Adapter SDK / 事件接入设计（E0）

> **不是实施授权。** 本文只冻结 SH-010 的设计边界、分批与验收口径，不授权修改代码、Contracts、Migration、Runtime、Daemon、ADR 或任何其他架构文档。本文不表示 SH-010 已实现或已验收。

| 项目 | 内容 |
|---|---|
| 批次 | SH-010 E0 — Adapter SDK / 事件接入设计 |
| 基线 | `6604d953158ddca8040ab708c06f49c24601f716` |
| 状态 | 设计冻结；无实现 |
| 新裁决 | **CA-OPEN-16 — Adapter 身份与入站传输（已确认决议）** |
| 关联 | TRUST-BOUNDARIES §6、Stimulus 契约、SH-009-PLAN §3.3、P2-WSV2-PLAN |
| 日期 | 2026-12-10 |

标记约定：

- **【事实】**：当前仓库可验证的事实。
- **【已确认决议】**：Owner 已确认，后续实现不得重开。
- **【本次建议】**：本设计给出的实现方案，可被独立审查挑战，但不得偏离已确认决议。
- **【Owner 待定】**：仍需 Owner 决定；未决定前对应实现不得启动。

---

## 1. 范围与非目标

### 1.1 范围

SH-010 交付：

- 最小 Adapter SDK；
- 一个 CLI Adapter；
- 一个 Mock Adapter（测试/本地演示）；
- 外部事件经固定入站传输进入 Daemon；
- Daemon 校验后调用现有 Runtime Ingress；
- capability 与 Adapter Registry 的授权模型；
- 与 Persona 关联、去重、限流、审计和错误边界。

### 1.2 非目标

- **不做出站回应投递**。Output Commit / Adapter Outbound Delivery 属 CA-OPEN-14，独立裁决。
- 不做认知循环、记忆生成、思维循环、任务 Handler。
- 不做远程 Adapter；只支持同机 loopback。
- 不做 Archive / Action Gateway / Dream Sandbox。
- 不修改 Stimulus 契约、TRUST-BOUNDARIES、ADR-003 或 WS v2。
- 不把管理 API 变成 Adapter API。
- 不把 Adapter SDK 变成第二套 Runtime 或直接访问数据库。

---

## 2. 事实

### 2.1 外部 Stimulus 契约已存在

**【事实】** `packages/contracts/src/schemas/stimulus.ts` 已定义两层：

- `soul.stimulus.input.v1`：外部 Adapter 唯一可提交的信封；顶层 `additionalProperties: false`；**不声明 `receivedAt`**。
- `soul.stimulus.v1`：Ingress 归一化后的信封；**`receivedAt` 必填**，只由受信任接收路径生成。

`occurredAt` 是来源声明，可缺失、可偏斜，不是系统接收时间。

### 2.2 Ingress 已实现，但没有 transport

**【事实】** `packages/runtime/src/events/bus.ts`：

- `createStimulusIngress` / `acceptStimulus` 已实现；
- 校验 `soul.stimulus.input.v1`；
- 由 Ingress 生成 `receivedAt`；
- 去重键为 `(personaId, adapterId, source, adapterEventRef)`；
- 去重命中返回既有事件，不比较正文，`bodyVerified=false`；
- 未命中时在同一事务提交 `received` → `accepted`（或终态）；
- 正文只进人格级 TTL 缓冲；
- 新事件按 `(personaId, source)` 做准入限制。

**【事实】** Daemon 已装配 Ingress，但 `eventIngress` 仍是 `unavailable_no_transport`。当前不存在 `POST /v1/stimuli`。

### 2.3 管理 API 与 Adapter 身份是两套边界

**【事实】** SH-009 已冻结：

- 不实现 `POST /v1/stimuli`；
- 不把管理 API Token 自动当 Adapter 身份；
- 不绕过 Adapter Registry；
- 可信 Adapter 身份模型落地后另行规划。

**【事实】** 当前管理 API 使用全局 Bearer；没有 per-adapter capability、Registry 或来源 scope。

### 2.4 CA-OPEN 编号

**【事实】** R1.5 §11 的 CA-OPEN 清单为 `CA-OPEN-01` … `CA-OPEN-15`，没有 Adapter 身份/入站项。

**【已确认决议】** 本项编号为 **CA-OPEN-16**，是 R1.5 清单之后的新号；本仓库不重复造号，也不改写 R1.5 外部草案。

---

## 3. CA-OPEN-16 — Adapter 身份与入站传输（已确认决议）

**【已确认决议】** Owner 于 2026-12-10 确认 A 框架：

1. **入站传输采用 HTTP `POST /v1/stimuli`**，只监听 loopback。E1 不引入 Adapter IPC。
2. **每个 Adapter 使用独立 capability token**。管理 Bearer 与 Adapter capability 完全隔离，互相不能代用。
3. **Adapter Registry 是唯一授权源**：`adapterId`、`source`、`personaId` scope 必须已注册；未注册、越权、过期或吊销一律拒绝。
4. **外部只能提交 `soul.stimulus.input.v1`**。请求体顶层封闭；提交 `receivedAt` 判 `schema_invalid`。
5. **`receivedAt` 只由 Ingress 生成**；归一化信封 `soul.stimulus.v1` 只供 Runtime 消费。
6. **Daemon 只做传输与授权**，不承载认知；事件进入现有进程内 Ingress。
7. **SDK / CLI / Mock 按本文模块边界实现**；不新增第二套 Runtime。

A 框架之外的新信任模型（例如远程 Adapter、mTLS、OS 用户映射、Adapter IPC 替代 HTTP）不在本决议内；需要时停止上报。

### 3.1 与 SH-009 冻结的关系

SH-009 的冻结是“SH-009 不实现”，不是永久禁止 SH-010。CA-OPEN-16 只授权 SH-010 的后续实现，不追溯改变 SH-009 的历史结论。

### 3.2 与 TRUST-BOUNDARIES 的关系

本设计不改变 TRUST-BOUNDARIES §6.1 的唯一进入路径：

- 外部明文只到 Ingress 的短暂 TTL 缓冲；
- 不因 HTTP 传输而允许原文落库、落日志、落错误体；
- 不因 Adapter 身份而把原文写进审计或 trace。

---

## 4. 入站传输

### 4.1 路由

**【本次建议】** 唯一外部事件入口：

```text
POST /v1/stimuli
```

- 只监听 `127.0.0.1:18700`；不监听其他接口。
- `Content-Type: application/json`。
- 请求体是 `soul.stimulus.input.v1` 本身，不是 `{stimulus: ...}` 包装。
- 不接受 query token、Cookie token 或表单。
- 管理 API 的其他 `/v1/*` 路由不因此改变。

### 4.2 与 Ingress 的衔接

**【本次建议】** Daemon 路由：

```text
HTTP body (soul.stimulus.input.v1)
  → Daemon capability / Registry / scope checks
  → Ingress.acceptStimulus({ stimulus: body })
  → Ingress validates input schema
  → Ingress stamps receivedAt
  → normalize to soul.stimulus.v1
  → existing dedupe / session / commit / TTL buffer
```

Daemon 不直接调用 Repository，不构造 `receivedAt`，不复制去重逻辑。

### 4.3 Host / Origin

**【本次建议】**

- Host 必须精确匹配 `127.0.0.1:18700`。
- Origin 可选：非浏览器 Adapter 没有 Origin。
- Origin 存在时必须命中本地 allowlist；不允许通配。
- 不启用 CORS；Adapter 不是浏览器页面。

### 4.4 请求体上限

**【本次建议】** E1 复用现有 `API_BODY_LIMIT_BYTES`（64 KiB），超过返回 413。

**【Owner 待定】** 是否因多媒体/长文本 Adapter 提高上限，以及提高后的逐 Adapter 配额。

---

## 5. Capability

### 5.1 Token 形态

**【本次建议】**

- 32 字节密码学随机数，base64url 编码；
- 前缀 `soul_apt_`，便于识别但不携带身份；
- 只在签发响应中返回一次明文；
- 服务端只保存 token 的 SHA-256 摘要或等价的不可逆摘要，不保存明文；
- 日志、审计、错误体永不出现明文或摘要原文。

### 5.2 签发

**【本次建议】** 由本地管理 API 签发，管理 Bearer 保护：

```text
POST /v1/adapters
```

请求只包含 `adapterId`、`sources[]`、`personaIds[]`、可选 `expiresAt`，以及管理 mutation 必填的 `actor`、`reason`、可选 `operationId`。响应：

```json
{
  "adapter": { "adapterId": "...", "status": "active", "sources": ["..."], "personaIds": ["..."] },
  "capability": "soul_apt_...",
  "capabilityId": "apt_..."
}
```

明文 capability 只在此响应出现一次；不写日志。

### 5.3 轮换

**【本次建议】**

```text
POST /v1/adapters/:adapterId/rotate
```

与管理 mutation 一样，必须带 `actor`、`reason`、可选 `operationId`。

- 返回新 capability；
- 旧 capability 在显式 `retireAt` 前继续有效，或立即失效；
- 默认立即失效；如需重叠窗口，必须由 Owner 设定上限。

**【Owner 待定】** 轮换重叠窗口是否允许，以及最大重叠时长。

### 5.4 吊销

**【本次建议】**

```text
DELETE /v1/adapters/:adapterId
```

与管理 mutation 一样，必须带 `actor`、`reason`、可选 `operationId`。

- 立即吊销；
- 吊销后所有请求 401，不泄露该 Adapter 是否存在；
- 已提交事件不回滚、不改写。

### 5.5 与管理 Bearer 的隔离

**【已确认决议】**

- `/v1/stimuli` 只接受 Adapter capability；
- 管理路由只接受管理 Bearer；
- 管理 Bearer 在 `/v1/stimuli` 上为 401；
- Adapter capability 在管理路由上为 401；
- 两套 verifier、两套审计事件、两套限流桶；
- 不允许通过配置把管理 Token 升级为 Adapter capability。

### 5.6 capability TTL

**【Owner 待定】**

- 是否强制过期；
- 默认 TTL；
- 轮换重叠上限；
- 过期前是否告警。

在 Owner 决定前，Registry 支持 `expiresAt` 字段，但生产默认策略不得由实现方自行定为永久有效。

---

## 6. Adapter Registry

### 6.1 逻辑数据形态

**【本次建议】**

```text
AdapterEntry {
  adapterId: string                  // 必须匹配 AdapterId
  status: 'active' | 'revoked'
  sources: string[]                  // 非空；每项匹配 SourceId
  personaIds: string[]               // 非空；每项匹配 PersonaId
  capabilityId: string
  capabilityHash: string             // 不可逆摘要
  createdAt: number
  expiresAt?: number
  rotatedAt?: number
  revokedAt?: number
  version: number
}
```

约束：

- `adapterId` 全局唯一；
- `sources` / `personaIds` 不得为空，不支持 `*` 通配；
- capability 只能绑定一个 Adapter 条目；
- `adapterId`、`source`、`personaId` 必须是受控标识符；不得接收自由文本、正文、昵称、路径或错误消息。

### 6.2 授权源

**【已确认决议】** Registry 是唯一授权源。校验顺序：

```text
Host/Origin
  → capability 存在、未吊销、未过期
  → Registry 条目存在
  → body.adapterId === entry.adapterId
  → body.source ∈ entry.sources
  → body.personaId ∈ entry.personaIds
  → stimulus schema
  → Ingress
```

任一步失败即拒绝；不得先落库再补授权。

### 6.3 越权失败码

**【本次建议】**

| 情况 | HTTP | 错误码 | 说明 |
|---|---:|---|---|
| 缺/畸形/未知/吊销/过期 capability | 401 | `unauthorized` | 不区分具体原因 |
| capability 有效，但 adapter/source/persona 越权 | 403 | `forbidden` | 固定文案；审计 reason 用 `forbidden_scope`，不回显注册表细节 |
| 请求体不是 input schema | 400 | `invalid_request` | 不包含 Ajv 错误路径/正文 |
| 提交 `receivedAt` | 400 | `invalid_request` | 顶层封闭导致 schema_invalid；对外统一 400 |
| Persona 不存在 | 404 | `not_found` | 不以 403 泄露 Persona 存在性 |
| 请求体过大 | 413 | `too_large` | 不解析正文 |
| Content-Type 错误 | 400 | `invalid_request` | 不解析正文 |
| 限流 | 429 | `rate_limited` | `Retry-After` 只给时间，不给内部计数 |
| Ingress 准入满 | 503 | `unavailable` | 不排队、不写事件 |
| 内部错误 | 500 | `internal_error` | 固定文案 |

错误体固定为：

```json
{ "error": { "code": "forbidden", "message": "request forbidden" } }
```

不得包含异常文本、堆栈、字段路径、token、正文或数据库细节。

### 6.4 审计

**【本次建议】** 只记录元数据：

- `adapter_registry_issued` / `rotated` / `revoked`（管理动作，actor/reason/operationId）；
- `adapter_stimulus_accepted`：eventId、adapterId、source、personaId、receivedAt；
- `adapter_stimulus_denied`：reason、已知 adapterId/source/personaId（若来自已认证 capability）、HTTP status；
- 不记录 capability、tokenHash、请求体、payload、错误堆栈。

审计写入失败不得把已拒绝请求变成成功，也不得把已提交事件回滚；按既有审计失败口径暴露。

### 6.5 Registry 存储

**【Owner 待定】** 存储后端（文件 vs SQLite 表）、是否需要 Migration、备份/恢复方式。

**【本次建议】** 在决定前，E1 只实现一个 `AdapterRegistry` 抽象与内存测试实现；生产持久化不得先于 Owner 裁决落地。

---

## 7. POST /v1/stimuli 细节

### 7.1 请求

**【本次建议】**

```http
POST /v1/stimuli HTTP/1.1
Host: 127.0.0.1:18700
Authorization: Bearer soul_apt_...
Content-Type: application/json

{
  "schema": "soul.stimulus.input.v1",
  "personaId": "psn_...",
  "adapterId": "cli",
  "source": "cli.chat",
  "adapterEventRef": "cli-...",
  "requestNonce": "...",
  "occurredAt": 1760000000000,
  "payload": {
    "kind": "text",
    "version": 1,
    "text": "..."
  }
}
```

- **不得**出现 `receivedAt`；出现即 400。
- `payload` 是唯一开放扩展区，但不得借此放入顶层控制字段。
- `requestNonce` 每次逻辑投递生成；同一次投递的内部重试复用；不得由正文/哈希/计数派生。
- `adapterEventRef` 由 Adapter 持有；同一次逻辑事件的重试复用；新重投使用新值。

### 7.2 响应

**【本次建议】**

- 首发提交：`202 Accepted`

```json
{ "eventId": "evt_...", "status": "accepted" }
```

- 去重命中：`200 OK`

```json
{ "eventId": "evt_...", "status": "accepted" }
```

响应使用 `soul.ack.v1`（只有 `eventId` 和 `status`），不返回 `bodyVerified`、`sessionId`、receivedAt 以外的内部细节。

- 已提交但缓冲不可保留：按 Ingress 结果返回对应的既有状态；不得伪报 accepted。
- 准入拒绝：503，无 eventId。
- 失败路径不返回正文。

### 7.3 去重与 Persona

**【已确认决议】** 去重键固定为：

```text
(personaId, adapterId, source, adapterEventRef)
```

- Ingress 已有唯一索引与去重路径；
- 命中时不写、不缓冲、不声称正文一致；
- 同键不同正文仍按 P1 规则返回既有事件，`bodyVerified=false`；
- 不同 Persona / Adapter / source 不互相命中；
- 新事件才生成 `eventId`。

### 7.4 限流

**【本次建议】**

- 保留现有全局 token bucket（所有 HTTP/WS 的基线保护）；
- `/v1/stimuli` 增加 per-capability 桶，按 Adapter 隔离；
- 可再按 `(adapterId, source)` 细分；
- 慢/超限 Adapter 不影响管理 API、v2 连接或其他 Adapter；
- 超限返回 429；不写事件、不缓冲。

**【Owner 待定】** 每秒/突发阈值、按 source 细分开关、Retry-After 上限。

---

## 8. 模块归属

### 8.1 新包 `packages/adapter-sdk`

**【本次建议】** 新建：

- 只依赖 `contracts`；
- 导出 `StimulusInputV1` 构造/校验 helper、capability 客户端、错误类型；
- `requestNonce` 生成器（密码学随机，≥96 bit）；
- 不访问数据库、不依赖 Daemon/Runtime、不持有 Registry；
- 不含具体平台（DSH/MC/QQ）实现。

SDK 的 `send` 只负责一次逻辑投递；重试策略由调用方或 SDK 的显式 `retry` 选项控制，重试必须复用同一 `requestNonce` 与 `adapterEventRef`。

### 8.2 CLI Adapter

**【本次建议】** 复用目标 `apps/soul-cli`：

- 只依赖 `adapter-sdk` / `contracts`；
- 子命令如 `soul adapter send`；
- capability 从环境变量或受保护文件读取，**不从命令行参数读取**（避免进程列表泄露）；
- 不读取数据库，不调用管理 Bearer；
- 退出码区分认证、scope、schema、限流、服务不可用。

### 8.3 Mock Adapter

**【本次建议】** 作为 `packages/adapter-sdk/src/testing/` 的测试工具，不单独新建生产包：

- 可注入 `fetch`、clock、nonce；
- 生成唯一标记串用于金丝雀；
- 用于 E2E 测试与本地演示；
- 不进入 Daemon 生产依赖。

### 8.4 Daemon

**【本次建议】** Daemon 新增：

- capability verifier；
- Adapter Registry 适配层；
- `/v1/stimuli` 路由；
- 限流/审计/错误映射；
- 调用现有 `StimulusIngress.acceptStimulus`。

Daemon **不**实现认知、不直接写 events、不复制 Ingress 去重。

### 8.5 Runtime / Contracts

- `runtime/events/bus.ts`：不改去重与提交语义；只作为被调用方。
- `contracts`：不新增 Stimulus Schema；继续使用 `soul.stimulus.input.v1` / `soul.stimulus.v1`。
- Registry/capability 的本地 wire 类型可放 Daemon 本地，不提升为 Contracts。

### 8.6 依赖方向

```text
contracts
  ← adapter-sdk
  ← soul-cli
  ← soul-daemon
  ← runtime

adapter-sdk 不依赖 runtime/daemon/persistence
soul-cli 不依赖 daemon 内部
daemon 只依赖 runtime 的 Ingress 公共接口
```

---

## 9. 信任与原文边界

**【已确认决议】** Adapter 不可信。

- capability 只证明“这是哪个 Adapter”，不证明正文真实、不授予认知或记忆权限。
- Registry scope 收窄到 `adapterId` / `source` / `personaId`；不得用 Adapter 身份扩大 Persona 权限。
- 外部请求体不进日志、trace、错误体或审计正文。
- `receivedAt` 只由 Ingress 生成；来源 `occurredAt` 不具权威。
- 不因接入 Adapter 而开放 Archive、Action Gateway 或直接数据库访问。
- 不把管理 Token 当 Adapter 身份；不把 Adapter capability 当管理权限。

---

## 10. 分批

### E1 — SDK + Registry 契约抽象

- `packages/adapter-sdk` 骨架、input 校验、nonce、错误类型；
- `AdapterRegistry` 接口与内存测试实现；
- 不接线 Daemon，不实现路由。

验收：SDK 只依赖 contracts；输入含 `receivedAt` 被拒绝；nonce 不可由正文派生。

### E2 — Capability + Registry 授权

> 持久化部分等待 Owner 对 Registry 存储的裁决；E1 只提供抽象与内存测试实现，不得先用 SQLite/Migration 抢先落库。

- capability 签发/轮换/吊销逻辑；
- 摘要存储、常量时间验证；
- scope 校验、越权错误码、审计；
- 管理 Bearer 与 capability 隔离。

验收：管理 Token 不能调 `/v1/stimuli`；capability 不能调管理路由；吊销立即生效。

### E3 — `POST /v1/stimuli` + Ingress 接线

> 限流阈值仍属 Owner 待定；实现只能暴露可注入上限，不得自行固定生产值。

- Fastify 路由；
- Host/Origin、body limit、限流；
- 调用 `acceptStimulus`；
- 错误映射与固定错误体；
- accepted/duplicate/backpressure 响应。

验收：外部事件能进入 Ingress；`receivedAt` 由 Ingress 生成；无 transport 绕过。

### E4 — CLI Adapter

- `apps/soul-cli` 最小 `adapter send`；
- capability 从环境变量读取；
- 不访问 DB、不读管理 Bearer。

验收：CLI 可发送一次逻辑事件；重试复用 nonce/ref；退出码可区分错误。

### E5 — Mock Adapter + E2E

- SDK testing mock；
- CLI/Mock → Daemon → Ingress → DB 的端到端；
- 去重、Persona 隔离、scope、限流、审计。

### E6 — 故障/安全收口与验收

- 金丝雀判据；
- 日志/错误体/审计检查；
- 慢 Adapter、能力撤销、Registry 不可用；
- 文档、测试矩阵、整批验收记录。

每批独立审查；E6 完成后才可申请 SH-010 整批验收。

---

## 11. 测试矩阵

| 类别 | 用例 | 预期 |
|---|---|---|
| capability | 缺 token / 畸形 / 未知 | 401，无状态泄露 |
| capability | 过期 / 吊销 | 401，立即生效 |
| 隔离 | 管理 Bearer 调 `/v1/stimuli` | 401 |
| 隔离 | Adapter capability 调管理路由 | 401 |
| scope | adapterId 不匹配 | 403 `forbidden` |
| scope | source 未注册 | 403 `forbidden` |
| scope | personaId 不在 allowlist | 403 `forbidden` |
| schema | `receivedAt` 出现在 body | 400，不落库 |
| schema | 未知顶层字段 | 400 |
| schema | 非 JSON / 错误 Content-Type | 400 |
| Ingress | 正常提交 | 202 + eventId |
| Ingress | 同键重投 | 200 + 同 eventId；`bodyVerified=false` |
| Ingress | 不同 Persona 同 ref | 两条独立事件 |
| Persona | 不存在 | 404 |
| 限流 | 超 per-capability | 429，无事件 |
| 压力 | Ingress 准入满 | 503，无事件 |
| 错误体 | 注入标记串到 payload，触发 400/403/500 | 错误体不含标记串 |
| 日志 | 标记串请求 | 日志/trace 不含标记串、token |
| 数据库 | 标记串请求 | `events` 非明文列、tasks/runtime/checkpoint/audit 无标记串 |
| 原文 | 缓冲过期/关闭 | 标记串不再可取；无持久副本 |
| Registry | 审计失败 | 不伪报成功；事件不回滚 |
| SDK | nonce 重试复用 | 同一次投递相同；不同投递不同 |
| CLI | 真实进程 | 只走 HTTP；不读 DB；不读管理 Token |
| Mock | E2E | 可重复、可注入唯一标记串 |

### 11.1 金丝雀判据（TRUST-BOUNDARIES §6.2）

注入带唯一标记串的 `payload`，遍历：

- `events` 任意列；
- `tasks.payload_json`；
- `runtime_state.checkpoint_json`；
- `archive_decisions` / `archive_conflict_records`（若存在）；
- 日志、IPC 请求/响应日志、trace、故障转储；
- 错误响应体 `ErrorResponse.error.message`；
- `archive_records` 非密文列。

标记串必须出现 **0 次**。

允许：标记串只在 Ingress TTL 缓冲中存在；TTL 到期或 close 后不得再读到。

密文判据同样适用：Archive 未实现前不得创建 `archive_records`；实现后 `content_enc` 不得含明文。

---

## 12. Owner 待定与已裁决

### 12.1 已裁决（Owner 委托审查方，2026-12-10）

以下三项已裁决，后续实现不得自行重开：

1. **capability TTL 与轮换重叠**：强制 TTL 为 30 天，不得永久有效；轮换最多保留 1 个旧证，重叠上限 ≤24h，重叠窗口可配置。
2. **Registry 存储**：使用 SQLite 持久化（migration 0005）；生产 Registry 由 Daemon 拥有，经 Persistence Repository 访问，不建立 `daemon → adapter-sdk` 依赖，Registry wire 类型不入 Contracts。
5. **scope 非空**：`sources` 与 `personaIds` 必须显式非空，禁止 `*` 通配；每项使用受控标识符。

### 12.2 已裁决（Owner 委托审查方，2026-12-10）

以下六项已裁决，后续实现不得自行重开：

3. **限流**：`/v1/stimuli` 按 Adapter 10 次/秒、突发 20；与管理 API 分桶。
4. **请求体上限**：`/v1/stimuli` 使用现有 64 KiB；超过返回 413。
6. **管理路由**：adapters 的注册/轮换/吊销纳入 E2b，使用管理 Bearer，不使用 Adapter capability。
7. **Origin**：允许非浏览器 Adapter 省略 Origin；存在时必须命中本地 allowlist。
8. **审计**：`adapter_registry_issued` / `rotated` / `revoked` 只记元数据，默认保留 30 天；审计写失败只 warn，不伪报成功、不回滚已提交。
9. **单一适配器**：一个 capability 只绑定一个 `adapterId`；不支持多绑定。

至此 §12 的 1–9 项均已裁决。E3 的 `/v1/stimuli` 实现仍独立分批。

---

## 13. 停止条件

出现以下任一情况，停止并上报，不自行扩大设计：

- 与 TRUST-BOUNDARIES §6、Stimulus 契约、SH-009-PLAN §3.3 冲突；
- A 框架之外需要新的信任模型（远程 Adapter、mTLS、OS 用户映射、Adapter IPC 替代 HTTP）；
- 需要改 Contracts、Migration、Schema 或 Runtime 的 Ingress 语义；
- 需要把管理 Bearer 当 Adapter 身份，或把 Adapter capability 当管理权限；
- 需要把原文写入事件表、审计、日志、IPC 或错误体；
- Owner 待定项在未裁决前被实现方自行固定。

---

## 14. 状态

- 本文是 E0 设计；CA-OPEN-16 已确认。
- E1–E6 的代码已合并 PR #58–#65（#60 为 ADR 文档）。
- 各批独立审查结论为 PASS；**Owner 已于 2026-12-11 签署，结论 PASS**。
- 验收范围仅限验收记录 §3；不声称 CA-OPEN-16 已关闭，也不声称 P2 整阶段完成。
- 出站回应投递不在本文范围，归 CA-OPEN-14。
- P3 内容（MEM-WEAVER / MEM-CONSOLIDATION）未据此实现。

### 14.1 测试矩阵状态

| 区间 | 代表覆盖 | 状态 |
|---|---|---|
| SDK 输入/nonce | 封闭 input、receivedAt 拒、nonce 复用 | 已覆盖（`packages/adapter-sdk/test/`） |
| Registry/capability | 签发/轮换/吊销、TTL、scope、常量时间摘要 | 已覆盖（persistence + daemon tests） |
| 管理路由/审计 | Bearer、actor/reason、审计元数据/失败不伪报 | 已覆盖（daemon tests） |
| Stimulus 路由 | 202/200/400/403/404/413/429/503、去重、限流隔离 | 已覆盖（`apps/soul-daemon/test/stimuli*.test.ts`） |
| CLI | 环境/文件 capability、退出码、真实进程仅 HTTP | 已覆盖（soul-cli tests + daemon CLI process test） |
| Mock/E2E | 去重、scope、限流、审计、金丝雀 | 已覆盖（E5/E6 tests） |
| 金丝雀全量 | DB/日志/错误体/Archive 未创建/TTL buffer | 已覆盖（E6 `stimuli-faults`） |
| Owner 验收 | 整批签署 | **已签署 2026-12-11（PASS）** |

矩阵的“已覆盖”只表示测试已实现；Owner 验收结论以签署记录为准。
