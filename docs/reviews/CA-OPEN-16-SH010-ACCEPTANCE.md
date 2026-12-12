# CA-OPEN-16 — SH-010 Adapter SDK / 事件接入验收记录

**状态：已由 Owner 签署（2026-12-11）。**

| 项目 | 内容 |
|---|---|
| 范围 | SH-010 E1–E6：Adapter SDK、Registry、管理路由、Stimulus 入站、CLI、Mock/E2E、故障/安全收口 |
| 基线 | `47924431d42938ff99d7ccbdb8831847bdf2b6f5` |
| 关联 | CA-OPEN-16、P2-SH010-ADAPTER-PLAN |
| 日期 | 2026-12-11 |

本记录只记录三态、边界与测试矩阵状态；验收签署内容按 Owner 的书面确认落盘，不替代各批独立审查记录。

---

## 1. 三态

### 1.1 代码已合并

**E1–E6 已合并到 `main`。**

```text
#58  E1   adapter-sdk 骨架 + Registry 契约抽象
#59  E2a  Registry SQLite + capability 授权核心
#60       ADR 文档（非 SH-010 实现）
#61  E2b  adapters 管理路由 + 审计
#62  E3   POST /v1/stimuli + Ingress 接线
#63  E4   apps/soul-cli adapter send
#64  E5   Mock Adapter + E2E
#65  E6   故障/安全测试 + 本验收记录
```

### 1.2 独立审查

**E1–E6 各批独立审查结论为 PASS。**

本记录只记录该结论；具体审查意见、日期与测试证据以各批 PR / 审查记录为准。

### 1.3 Owner 整批验收

**已由 Owner 于 2026-12-11 签署，结论 PASS。**

签署仅覆盖本记录 §3 的 SH-010 范围；不改变以下边界：

- 不把 CA-OPEN-16 标为关闭；
- 不把 SH-010 宣称为 P2 整阶段完成；
- 不把本记录当作客户端、Studio 或 P3 的验收依据。

---

## 2. 测试矩阵状态

| 区间 | 覆盖 | 证据位置 | 状态 |
|---|---|---|---|
| SDK 输入/nonce | 封闭 input、`receivedAt` 拒绝、nonce 复用/唯一 | `packages/adapter-sdk/test/` | 已覆盖 |
| Registry/capability | 签发/轮换/吊销、30 天 TTL、scope、摘要常量时间 | `packages/persistence/test/`、daemon tests | 已覆盖 |
| 管理路由/审计 | Bearer、actor/reason、审计元数据、失败不伪报 | `apps/soul-daemon/test/adapter-management.test.ts` | 已覆盖 |
| Stimulus 路由 | 202/200/400/403/404/413/429/503、去重、限流隔离 | `apps/soul-daemon/test/stimuli*.test.ts` | 已覆盖 |
| 慢 Adapter | 只阻自身；准入满 503 无事件 | `stimuli-faults.test.ts` | 已覆盖 |
| 吊销 | capability 吊销后立即 401 | `stimuli-faults.test.ts` | 已覆盖 |
| Registry 不可用 | 读取失败固定 500，不写事件、不泄正文 | `stimuli-faults.test.ts` | 已覆盖 |
| 审计失败 | warn，不回滚已提交 | E2b/E3 tests | 已覆盖 |
| CLI | 环境/文件 capability、退出码、真实进程仅 HTTP、无 DB/管理 Token | soul-cli tests + `cli-process.test.ts` | 已覆盖 |
| Mock/E2E | 去重、scope、限流、审计、金丝雀 | `stimuli-e2e.test.ts` | 已覆盖 |
| 金丝雀全量 | DB/日志/错误体/Archive 未创建/TTL buffer | `stimuli-faults.test.ts` | 已覆盖 |
| Owner 验收 | 整批签署 | 本记录 §4 | **已签署（PASS）** |

“已覆盖”只表示测试已实现；Owner 验收结论以 §4 签署为准。

## 3. 边界声明

**包含：**

- E1–E6 的 Adapter SDK、Registry、能力授权、管理路由、Stimulus 入站、CLI、Mock/E2E、故障/安全收口。
- 服务端 Adapter 事件入口与现有 Ingress 的接线。

**不包含：**

- P3 认知、记忆编织、记忆固化或任何 MEM-WEAVER / MEM-CONSOLIDATION 实现。
- 客户端状态机、Studio、v2 客户端迁移。
- 出站回应投递（CA-OPEN-14）。
- CA-OPEN-16 的最终关闭。
- P2 整阶段验收。

## 4. Owner 整批验收签署

| 项目 | 内容 |
|---|---|
| Owner | wblnn |
| 日期 | 2026-12-11 |
| 验收结论 | PASS |
| 保留项 | 无阻塞保留项 |
| 签署方式 | Owner 书面确认；本记录如实落盘 |

**本表内容按 Owner 2026-12-11 的书面确认落盘；审查方未自行作出验收决定。**
