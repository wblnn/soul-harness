# CA-OPEN-01 P2 通知基础设施验收记录

- **状态**：独立审查 PASS；**Owner 整批验收已签署（PASS；保留项见 §5）**
- **范围**：CA-OPEN-01 P2 的 E1–E6b 内部 Event 状态通知基础设施
- **基线**：`162adbb33d807f164a348ed3714bc8ff6b703f1c`
- **记录性质**：验收台账，不是 ADR，不改变 ADR-002 / ADR-003 的任何决议

> 本记录区分三件事：代码已合并、独立审查 PASS、Owner 整批验收。任何一列都不能替代另一列。Owner 已完成书面签署（§5）；保留项仍按 §5 记录跟踪。
>
> **证据归属**：独立审查结论来自各批审查记录（审查方：独立审查方（AI 架构审查）；日期：各批审查完成日；批次：E1–E6b；判定：PASS）。审查记录已归档于 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)；具体模型身份未由仓库自证。CI run 只代表自动测试通过，不构成独立架构审查结论。
>
> **归档状态**：已归档 —— [`docs/reviews/CA-OPEN-01-P2/REVIEW-RECORD.md`](CA-OPEN-01-P2/REVIEW-RECORD.md)。

## 1. 范围

已覆盖：

- E1：Schema、Event 最终状态 + sequence + notification 的原子写入、G1 提交前容量；
- E2：Dispatcher、Lease、Generation、Cursor、ACK、DLQ 入口；
- E3：Bounded Retention、`pruned_through`、cleanup `min()`、DLQ pin、gap、disable/enable；
- E4：Resync、DLQ disposition / 人工 Skip、delete、审计与授权参数；
- E5：WS v2 内部 consumer 的 projection 边界（C3 / C4.4 / C4.9 / C6）；
- E6a：Daemon 装配、生命周期、配置注入、status；
- E6b：容量软告警、故障注入硬化、迁移版本断言去硬编码。

未覆盖（明确不在本记录）：

- WS v2 外部协议、Event Snapshot 查询、外部 Push、真实 external consumer；
- 管理 HTTP API、Bearer 强制、生产订阅注册；
- E6c 的 resync/skip/delete HTTP 路由与真实外部管理面；
- SH-008E / SH-009 / SH-007B / SH-010 / SH-011 / SH-012 的整批验收。

## 2. 三态矩阵

| 批次 | 代码已合并 | 独立审查 | Owner 整批验收 |
|---|---|---|---|
| E1 | PR #33 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E1）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E2 | PR #34 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E2）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E3 | PR #35 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E3）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E4 | PR #36 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E4）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E5 | PR #37 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E5）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E6a | PR #38 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E6a）；判定 PASS） | 已签署 PASS（2026-12-05） |
| E6b | PR #39 | PASS（审查方：独立审查方（AI 架构审查）；日期/结论见 [REVIEW-RECORD.md](CA-OPEN-01-P2/REVIEW-RECORD.md)（E6b）；判定 PASS） | 已签署 PASS（2026-12-05） |

代码合并基线：`162adbb`（PR #39 merge commit）。

## 3. 覆盖矩阵

| 能力 | 批次 | 验收要点 |
|---|---|---|
| Outbox 类记录、sequence、原子写入 | E1 | Event 终态 + sequence + notification + totals 同事务；失败回滚 |
| G1 硬容量 | E1 / E6b | 容量超限时 Event 整体回滚；明确错误 |
| Dispatcher / lease / generation | E2 | 单 active claim；旧 generation ACK 拒绝；过期重投 |
| Cursor / ACK | E2 | 连续推进、重复幂等、不跳序、不回退 |
| DLQ 入口 | E2 / E3 / E4 | 有界重试、dead_letter、DLQ pin、人工 disposition |
| Retention | E3 | `pruned_through`、`min()`、Active 保护、Disabled gap、DLQ pin |
| Resync | E4 | `expectedGapThrough`、H、不部分推进、审计 |
| Skip / delete | E4 | 审计字段、cursor 越过、释放 pin、未处置 DLQ 拒绝 delete |
| C3 / C4.4 / C4.9 / C6 边界 | E5 | S≤H、pending 水位、重排/缺口、C6 version/epoch/tombstone |
| Daemon 装配 / 生命周期 | E6a | RUNNING 启动、关闭 drain 先于 Store、D-E4-LOCK-1 |
| 配置 / status | E6a / E6b | 默认注入、容量 last-observed、软告警 |
| 故障注入 | E6b | dispatcher/retention stop 失败保护、G1 回滚 |

## 4. 结转低优先级项

以下不阻塞本批结论，但仍需后续跟踪：

- **P-01 / P-03**：沿用既有低优先级项。
- **E2 O-01**：Dispatcher 的停止依赖 consumer settle；无硬取消，符合既有契约。
- **E2 O-03**：`failAttempt` 的 `dead_letter` 分支未校验条件更新的 `.changes`；需在后续小批补强。
- **E3 / E4 / E5 低项**：按各批审查记录结转。
- **E6a O-01**：projection 默认 `256 / 32` 仍待 Owner 追认。
- **E6a O-02**：retention TTL 上限属配置卫生项。
- **E6b F-01（已修正）**：容量评估已从“仅 status 查询”改为 retention 启动后立即评估 + 周期触发。
- **E6b O-02（已覆盖）**：`capacityCriticalPercent > capacityWarnPercent` 已校验。
- **E6b O-03（说明）**：SIGKILL 重启测试改为等待 `daemon_running`，属加强启动完整性，不是弱化。

## 5. Owner 整批验收签署

**状态：已签署（PASS）。**

| 项目 | 内容 |
|---|---|
| Owner | wblnn |
| 日期 | 2026-12-05 |
| 验收结论 | PASS |
| 保留项 | projection 256/32 已于 2026-12-07 追认；保留项关闭。 |
| 签署方式 | Owner 书面确认；本记录如实落盘 |

归档的 [`REVIEW-RECORD.md`](CA-OPEN-01-P2/REVIEW-RECORD.md) 中“Owner 书面签署仍未完成”是审查时点陈述；Owner 签署以本 §5 为准。

Owner 已完成书面签署。仍不得：

- 把内部通知验收扩展为 WS v2 外部协议、Event Snapshot、外部 Push、真实 consumer 或管理 API 已实现；
- 把 E6c 管理路由、生产订阅注册或外部 v2 写成已实现。

## 6. 运行参数

| 参数 | 当前默认 |
|---|---|
| 通知容量硬上限 | 1,000,000 行 |
| retention TTL | 7 天 |
| retention batch | 500 行/事务 |
| retention poll | 60s |
| dispatcher lease | 30s |
| dispatcher max attempts | 5 |
| retry base / cap | 1s / 60s |
| dispatcher poll | 250ms |
| projection pending / reorder | 256 / 32 |
| capacity warn / critical | 70% / 85% |
| capacity poll | 60s |
| auto-disable | OFF |

这些是 E6a/E6b 注入的默认值；具体生产值仍可由配置覆盖。auto-disable 不用于释放空间，Active subscriber 红线不变。

## 7. CI 与验收证据

CI 证据来自 GitHub Actions 的 run 编号 #205–#229；它与独立审查记录不是同一套证据。下列 GitHub run ID 是各批 PR CI 的最终成功记录：

| 批次 | PR | 最终 CI |
|---|---|---|
| E1 | #33 | 46480214349 / 46480185243 |
| E2 | #34 | 46498749612 / 46498717364 |
| E3 | #35 | 46676496234 / 46676454060 |
| E4 | #36 | 46721799077 / 46721763969 |
| E5 | #37 | 46941580325 / 46940686007 |
| E6a | #38 | 47125458259 / 47125443129 |
| E6b | #39 | 47323322077 / 47323316662 |

CI 绿只证明自动测试通过，不替代独立审查；本记录不将 CI run 编号当作审查结论。独立审查结论与逐批日期见 §2 及 [归档记录](CA-OPEN-01-P2/REVIEW-RECORD.md)。

## 8. 边界声明

- ADR-002 / ADR-003 的决议语义未改写。
- WS v2 外部协议、Event Snapshot、外部 Push、真实 external consumer、管理 HTTP API、生产订阅注册未实现。
- SH-008E 仍等待最终独立验收签署；SH-009 整批仍未验收；SH-007B / SH-010 / SH-011 / SH-012 仍按既有状态，未验收/未开始。
- 本记录不声称 Daemon 已运行真实外部 consumer。
- 本记录不把 `soul.ws.v1` 的 status-only Pull 写成 v2。
