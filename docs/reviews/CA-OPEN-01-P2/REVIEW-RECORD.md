# CA-OPEN-01 P2 通知基础设施 — 独立审查记录（E1–E6b）

- **审查方**：独立审查方（AI 架构审查）。具体模型身份未由仓库自证。
- **记录性质**：独立审查结论台账。**不是 Owner 验收签署**，不改变 ADR-002 / ADR-003 任何决议。
- **范围**：CA-OPEN-01 P2 内部 Event 状态通知基础设施 E1–E6b（PR #33–#39），及 DOC-SYNC-01（PR #40）。
- **合并基线**：`162adbb33d807f164a348ed3714bc8ff6b703f1c`。
- **时点口径**：各批独立审查在该批合并前完成。本记录不另行断言精确审查时刻；时点以可核实的
  提交时间与合并时间锚定。
- **证据口径**：审查通过 GitHub API 读取源码、测试、PR diff、CI run 结论；部分轮次代码工具不可用
  时改用 GitHub 网页核实（已在相应条目注明）。**审查方未独立复跑全量测试**；实施方测试报告不作为
  独立复跑证据。CI 绿只证明自动测试通过，不构成独立架构审查结论。

## E1 — Schema / 原子写入（PR #33）

- 提交 `a2edecf8ea2d2700bdc93dd1e51baf1dcf1537a1`（2026-11-30T16:02:51Z），parent `d302ec58`。
- 合并 `68d074545242997af82e6d336355dec459a3f073`（2026-11-30T19:28:04Z）。
- CI：#203 push / #204 pull_request（46480185243 / 46480214349）success；合并后 main #205 success。
- **判定：PASS。**

核实要点：`0002_event_notifications.sql` 八表；`(persona_id, sequence)` 唯一；retention 仅
`pruned_through`；`event_notification_totals` 单行 `CHECK(id=1)`。
`appendEventStatusNotification` 在分配 sequence / 插入之前做 O(1) 容量检查，超限抛
`notification_capacity_exceeded`；sequence 读-改-写、notification 插入、`total_rows+1` 同一事务。
`events.ts` 四条终态路径（`commitP1Envelope` / `expireIfActive` / `expireActive` / `rejectIfActive`）
均在各自 `withWrite` 内、read-back 之后 append；CAS-miss（`changes===0`）不 append。
`classify.ts` 增 `SQLITE_FULL=13 → sqlite_full`。`createRepositories(store,{maxNotificationRows})`
默认 1,000,000。新增 7 项测试真实有力：触发器 `RAISE(ABORT)` 注入插入失败后 events/notifications/
sequences 全空且 totals=0；mock `db.exec` 在 COMMIT 抛 errcode 13 → `sqlite_full` 全回滚；
容量 max=1 时次条被拒且前序状态保留。

过程记录：本批两次触发"需触禁止路径→停止上报"（`daemon.test.ts` 迁移版本断言、
`tools/consumer-check/run.mjs` 同类断言）。**停止合规；根因是审查方任务书 scope 遗漏**，
经 Owner 批准 R1 / R2 窄例外解决（分别仅 3 行 / 2 行）。

发现：P-01 notification `status` CHECK 含 `received`（写入方保证只 append 终态，低，可选硬化）；
P-02 `total_rows` 由应用维护，E3 清理必须同事务递减（前瞻检查点，E3 已闭合）；
P-03 `maxNotificationRows=0` 为退化配置（低）；P-04 `PRAGMA foreign_keys` 当时未确认（E2 已闭合）。

## E2 — Dispatcher / Lease / Generation / Cursor / ACK（PR #34）

- 提交 `a67b74d3928b1a55b3b02481c9d80f13aa1c6f0d`（2026-11-30T16:47:54Z），parent `68d0745`。
- 合并 `6a25afdcb90d58b9f4d398b030f23c50e0958a0d`（2026-12-01T14:00:17Z）。
- CI：#206 / #207（46498717364 / 46498749612）success；合并后 main #208 success。
- **判定：PASS。**

核实要点：`notifications.ts` `registerSubscriber` 单事务读高水位＋写 subscriber/cursor，
`subscriber_exists` 不重置 cursor；`claimNext` 仅认领 `cursor+1`、live-lease 唯一、重认领
generation+1、UPDATE CAS；`acknowledge` 校验 generation/owner、`cursor+1!==seq` 拒绝、
lease 释放＋cursor 推进同事务、`already_acked` 幂等；`failAttempt` 有界指数退避、
`dead_letter` 不推进 cursor。`dispatcher.ts` 消费者在写事务之外调用，inFlight 每 pair 单飞，
stop 等待 in-flight drain，config 全注入。
**P-04 闭合**：`pragmas.ts` `PRAGMA foreign_keys=ON` ＋ `assertPragmas` 未启用即失败；
注册不存在 Persona → `foreign_key_violation` 且零残留（专测）。
10 项 persistence ＋ 6 项 runtime 测试；"消费者事务外"测试以 consumer 内再开 `withWrite`
会抛 `nested_write` 作反证，设计有力。

发现：O-01 `stop()` 对永不 settle 的 consumer 无限等待（与 Scheduler D-R1 / CA-OPEN-04 一致，非缺陷）；
O-02 每 pair 每 tick 一条，吞吐调优归后续；O-03 `failAttempt` 的 `dead_letter` 分支未校验
`.changes===1`（单写入 tx 内前置校验已保证，安全；建议后续补强）。

## E3 — Retention / Cleanup / DLQ pin / Gap（PR #35）

- 提交 `8aa3538f29ff934d61fc654c3838d20ef77d42da`（2026-12-01T14:17:21Z），parent `6a25afd`。
- 合并 `9469b791bc25d89742ceb8e31dcea1e7a72320f0`（2026-12-01T15:25:12Z）。
- CI：#209 / #210（46676454060 / 46676496234）success；合并后 main #211 success。
- **判定：PASS。**

核实要点：`computePlan` 的 `min()` 四项齐全，空集合取 +∞；`max(prunedThrough, boundary)` 永不回退；
批量上限。`selectTtlCandidate` 取"floor 之后首个未过期 sequence − 1"，时钟非单调时仍只删已过期前缀。
`selectDlqSequence` 不过滤 subscriber 状态 → Disabled 的未处置 DLQ 同样钉住 floor。
`cleanupNotifications` **在事务内重算 candidate**（防"读边界后 Disabled 变 Active"竞态），
同事务 markDisabledGaps → 删 attempts（FK）→ 删 notifications → `total_rows−deleted` → UPSERT floor。
`disableSubscriber` 仅显式、CAS、保留 cursor；`enableSubscriber` 有 gap→`needs_resync`、
无 gap→续原 cursor，不静默重置。9＋3 测试；`assertTotals` 显式比对 `total_rows == COUNT(*)`；
事务内重验测试（stale candidate=3 遇新 Active cursor → deleted=0）；
notification DELETE 触发器失败后 attempts/notifications 均复原、floor 未推进。
**P-02 闭合。**

发现：O-01 日志字段 `prunedThrough` 取 `plan.candidate`（值正确，命名可更清晰）；
O-02 每 Persona 每 poll 一个有界批次（调优项）；O-03 high-water 取 `MAX(notifications.sequence)`
而非 `sequences.last_sequence`（前缀删除下两者一致）。

## E4 — Resync / DLQ disposition / delete（PR #36）

- 提交 `4a8055cd329597b693e96d735506b139e11b6db8`（2026-12-01T15:44:10Z），parent `9469b79`。
- 合并 `b11ef1b9a3dfe7317b6825fc26448d3521146356`（2026-12-02T17:46:52Z）。
- CI：#212 / #213（46721763969 / 46721799077）success；合并后 main #214 success。
- **判定：PASS。**

核实要点：`0003` 新增 `event_notification_dispositions`（PK notification+subscriber、
`disposition='skipped'`、`original_state='dead_letter'`、actor/reason/disposed_at/sequence/operation_id）
与 append-only `event_notification_subscriber_audits`（action∈resync/skip/delete、cursor_before/after、
gap_from/through）。`resyncSubscriber`：`no_gap` / `gap_mismatch` / `H<pruned` 拒绝；单事务
cursor=H＋清 needs_resync＋resolve open gap＋state→active＋审计。`skipDlq`：仅 `cursor+1` 且
attempt 为 `dead_letter`，`already_disposed` 守卫，cursor 恰好前进一个，attempt 保持 dead_letter。
`deleteSubscriber`：`hasUnresolvedDlq` → `unresolved_dlq` 拒绝；软删＋审计。
跨批：E3 pin 查询增 `NOT EXISTS(disposition)`，**仅排除已处置**，未处置仍钉住且不过滤状态；
cleanup 删除 dispositions 但**不删除 subscriber_audits**，永久审计得以保留。8 项测试。

设计确认：disposition 独立于 `attempt.state`，避免修改 `0002` CHECK，同时满足 A.4
"保留至处置"＋审计留存。

发现：O-01 runtime `operations.ts` 薄封装无直接 runtime 测试（委托由 persistence 测试覆盖，建议后续冒烟）；
O-02 resync 由真实 gap 驱动而非状态驱动（正确覆盖 enable-with-gap 恢复路径）。

## E5 — WS v2 内部 consumer projection 边界（PR #37）

- 提交 `455f9ee08cbdd5860241a4d67abdd54b3e98de47`（2026-12-02T18:28:19Z），parent `b11ef1b`。
- 合并 `27f401b391c6b7f6b8f475aee27396fb86f5dbbb`（2026-12-03）。
- CI：#215 pull_request / #216 push（46940686007 / 46941580325）success；合并后 main #217 success。
- **判定：PASS。**

核实要点：C3 订阅先于校准、`S<=H`、`before_s` / `covered` 忽略；C4.9 严格递增交付、重复不推进不回退、
gap 暂停＋recovery 信号且不发更大越过较小、overflow 有信号；C4.4 校准先校验拒绝→纯计算→整体 swap→drain，
`<=H` 丢弃、`>H` 保留、`H+1` 首先、`stale_h` 禁回退、`>H` 不受成员过滤；C6 完整校准需 H＋C6、
`missing_c6` 拒绝，version/epoch 独立于 Event status sequence，version_jump / epoch_changed /
missing_member → 重校准，enter/exit → present/tombstone，invalidate 标记未校准。13 项测试。
仅 import contracts/persistence 类型，无仓储调用、无 SQL、状态易失。

发现：O-02 `deliverContiguous` 调 `onDelivery` 无 try/catch，异常外传（校准 state-swap 本身原子；
建议后续隔离传输异常）；O-03 consumer 吞 `projection_paused/uncalibrated` 正常返回 → E2 ACK 内部 cursor，
符合"内部 at-least-once／外部 best-effort"分层（设计确认）。

**审查方自我更正（O-01）**：初次意见曾担心"paused 期间仍连续 drain"。复核完整源码后确认
`deliverContiguous` 首行守卫 `if (!state.calibrated || state.paused || state.nextSequence === null) return 0;`
——paused 期间**不交付**，恢复经 re-calibration。原 O-01 的担忧不成立，特此更正。

## E6a — Daemon 装配 / 生命周期 / 配置 / 状态（PR #38）

- 功能提交 `b10b08674509670ea8c9ba19eedfc645ab4b514d`（2026-12-03T14:17:50Z）；
  最终提交 `f3ccfd186a698e7dbfeea080782449ec835200a4`（2026-12-03T14:19:10Z），parent `27f401b`。
- 合并 `a2269561610eab5d10cb3c30ba7a30361e65c98e`（2026-12-03T18:42:21Z）。
- CI：#220 push / #221 pull_request（47125443129 / 47125458259）success；合并后 main #222 success。
- **判定：PASS。**

核实要点：`createDaemonNotifications` 经 Runtime 公共工厂装配 dispatcher/retention/operations/projection，
不改 Runtime/Persistence；`UNCONFIGURED_CONSUMER` 抛错——无订阅者时 idle，若注册订阅者却无真实 consumer
则显式失败而非伪造 delivered。`#stopNotifications` 先 await dispatcher.stop（drain）再 retention.stop，
两者均先于 Store 关闭；任一失败 → 不关 Store、不放锁。`#releaseStoreAndLock` / `#storeCloseFailed`
未改，D-E4-LOCK-1 保持；无 force-kill、无超时强制取消。config 11 个 env 变量＋CONFIG_LIMITS 集中、
`retryMaxMs>=retryBaseMs` 校验、Object.freeze。status 的 `lastObservedRows` 取 retention 最近 run，
非实时 COUNT。关闭步骤序测试实证：
`[event_bus, scheduler, notification_dispatcher, notification_retention, http_api, sqlite_open, instance_lock]`。

发现：O-01 projection 默认 256/32 偏离审查方原建议 1024/256（更保守、合法、可配置，**待 Owner 追认**）；
O-02 `notificationTtlMs` 上限 2^31−1 ms（≈24.8 天）属配置边界提示；
O-03 当时缺 notification-stop 失败的专属注入测试（**E6b 已闭合**）；
O-04 主停止与 `#releaseAll` 两路径 http_api 次序不同，但关键 Store/Lock 保护不变量两路径均保持。

## E6b — 容量告警 / 故障注入硬化 / 版本断言去硬编码（PR #39）

- 提交序列：`8360d4141f1c`（2026-12-03T19:02:25Z）→
  `849a28fdd9eec8b47f68bc2fca4004800c42582d`（2026-12-03T19:03:48Z）→
  `9bf023e247f468996f8e782c27edf4fa6faae58d`（F-01 修正），parent `a226956`。
- 合并 `162adbb33d807f164a348ed3714bc8ff6b703f1c`（2026-12-04T11:22:35Z）。
- CI：#223 push（`8360d41`）**failed**（SIGKILL 重启 phase-log 竞态）→ #224–#226（`849a28f`）success；
  最终 #227 push / #228 pull_request（47323316662 / 47323322077，`9bf023e`）success；合并后 main #229 success。
- **判定：PASS（F-01 修正后）。**

核实要点：`evaluateNotificationCapacity` 纯只读、非硬门；用 last-observed，非实时 COUNT；
边沿触发日志（critical→error / warn→warn / recovered→info），字段无主观正文。
故障注入测试真实：dispatcher stop rejects、retention stop throws → `shutdown_failed` 且
`storeOpen=true` / `lockHeld=true`（**闭合 E6a O-03**）；daemon 级 G1：capacity=1 时次条
`notification_capacity_exceeded` 且 `getById(EVENT_2)=null`。
版本断言去硬编码：`daemon.test.ts` 与 `run.mjs` 均改由
`loadMigrationsFromDir(defaultMigrationsDir())` 推导，无字面 `[1,2,3]`。

**F-01（审查方提出，已修正）**：初次审查（`849a28f`）发现 `evaluateNotificationCapacity`
仅在 `#notificationStatus()`（status 查询）调用，retention 周期运行不触发评估 → 无人查询 status 时
软告警不主动触发。`9bf023e` 修正为 `#startCapacityMonitor`：retention 启动后立即评估一次＋
`setInterval(capacityPollMs)` 周期评估，tick 异常捕获并记 `notification_capacity_check_failed`，
`timer.unref?.()`，`#stopNotifications` 清除定时器；新增"不调用 daemon.status 即出现 critical 告警"测试。
经复核确认修正到位。

**审查方自我更正（O-02）**：初次意见称缺 `warn<=critical` 交叉校验。复核修复 diff 时确认
`if (capacityCriticalPercent <= capacityWarnPercent) throw …` 以**未改动上下文**出现，
证明该校验在 `8360d41` 已存在。原 O-02 系审查方基于部分 diff 可见性的**误报**，特此更正。

其他：O-03 SIGKILL 重启等待改为 `daemon_running` 属加强（非弱化）；
N-01 通过测试数 PR 描述 1102 与实施方报告 1103 差 1，建议最终记录统一（CI 已绿，不影响正确性）；
N-02 CI 提示 actions Node 20 deprecation 警告，属 CI 卫生项，另议。

## 整批（E1–E6）复核意见

在 main `162adbb` 上对 ADR-002 ＋ Addendum A 逐条复核：A.1 订阅初始化、A.2 lease/generation、
A.3 ACK/cursor、A.4 DLQ/Skip、A.5 sequence 原子、A.6.1 Active/Disabled、A.6.2 `min()`/floor、
A.6.3 gap/resync、A.6.4 参数与告警、A.7 G1、A.8 原有约束，以及 ADR-003 同一 sequence 与
C3/C4.4/C4.9/C6 消费边界，均有实现与测试证据。模块边界（Persistence / Runtime / Daemon / Contracts）
全程守住；Migration 链 0001–0003 齐备。

**结论：建议通过整批验收**，条件为 ① 合并后 main CI 转绿（#229 已核实 success）；
② Owner 追认运行参数（尤其 projection 256/32）。**Owner 书面签署仍未完成。**

范围边界：本记录**不**覆盖 WS v2 外部协议、Event Snapshot 查询、外部 Push、真实 external consumer、
管理 HTTP API / Bearer / 生产订阅注册；亦**不**改变 SH-008E / SH-009 / SH-007B / SH-010 / SH-011 / SH-012
的既有状态。CA-OPEN-01 整体（含 P3 子集）与 CA-OPEN-15 仍 OPEN。

## DOC-SYNC-01（PR #40）审查

- `85d38931ac122de4b93ecf05baba088b8452a883`：提出 F-01（把 CI run 编号 #205–#229 当作
  独立审查/验收台账证据，且 §7 "两套编号"表述与事实不符，中）、F-02（README/PLAN 使用
  "独立审查验收"复合词，低）、F-03（§4 把 E2 O-01 错引为 O-03 并遗漏真实 O-03，低）、
  F-04（E5/E6a 各只列 1 条 CI run，低）。
- `a5e8e950ac03dcd63c39082c5a3dbf26270daac8`：F-01–F-04 全部修正并经核实（含补入 run
  46941580325 / 47125458259，逐一核对为对应 push / pull_request 且 success）。
  另提出 R-01（README 重复子句）、R-02（审查方署名断言具体模型身份）、R-03（审查记录未入仓，
  证据在仓库内不可追溯）。
- `c6ab841b94829537314513ec7ccc10f58b8378c2`：R-01 / R-02 已修正并核实；R-03 以本记录归档闭合。
- CI：#230/#231（`85d3893`）、#232/#233（`a5e8e95`）、#234/#235（`c6ab841`）均 success。

## 结转未闭合项（低，不阻塞）

P-01、P-03、E2 O-03、E3 O-01/O-02/O-03、E4 O-01、E5 O-02、E6a O-01（参数追认）/O-02、E6b N-01/N-02。

## 声明

本记录由独立审查方作出，仅表达审查结论。**Owner 整批验收签署不在本记录内，亦未由本记录代签。**
