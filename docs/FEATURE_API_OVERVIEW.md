# qitong/RBM 功能与接口总览（P1 刷新版）

> **基线锚点**：GitHub `main` `3454aa5b97a97c80e8f7d38e49c0a6450f03243e`（2026-12-25T11:02:50+08:00，已合并 PR #3–#66）  
> **文档核对时间**：2026-12-26（Asia/Shanghai）  
> **伴生静态页**：[docs/feature-api-overview.html](./feature-api-overview.html)（自包含单页 HTML，零外链敏感资源、零真实数据，适合浏览器直接查阅与打印审阅）  
> **非临床与完全合成声明**：本仓库所有研究、中心、指标、复盘、CAPA 与资源寻优数据均为 `SYN-*` 完全合成或固定随机种子（`seed=42`）模拟数据，仅用于 RBQM 方法学演示、流程验证与审阅归档。**不是临床生产系统、不是监管符合性证明，也不声称任何临床或监管最优。**

---

## 1. 一眼摘要

- **定位**：围绕「合成临床试验风险监测（RBQM）」提供 6 条可验证的合成演示工作流——CtQ 监测计划提取/审批/预演/归档、研究级 QTL 与中心级 KRI 风险证据闭环、单条四栏 RCA 与研究级复盘汇总、CAPA 闭环证据完备度核查、CtQ 与 RBQM 两套阈值跨源只读差异核对，以及资源约束下的合成阈值寻优与跨预算简报。
- **运行拓扑**：
  - **GitHub Pages**（`https://qitong.github.io/RBM/`）：仅托管静态构建后的前端演示，**不包含后端 FastAPI**。截至 `main@3454aa5b`，`github-pages` 最近一次成功部署对应提交 `3454aa5b97a97c80e8f7d38e49c0a6450f03243e`（Deployment ID `8835333519`，2026-12-25T03:07:10Z）。Agent 不可凭 Pages URL 调用 `/api/*`。
  - **本机演示后端**（`uvicorn src.api.main:app`）：仅允许回环地址（`127.0.0.1` / `localhost`）启动无登录演示 API（共 45 条路由）；启动钩子拒绝非回环绑定，请求路径另设 `ReadOnlyOffLoopback` 中间件兜底降级为受控只读鉴权白名单。
  - **受控只读试用进程**（`python -m src.trial`，进程名 `rbm-synthetic-trial`）：面向未来受控试用的隔离入口，强制环境变量口令 `RBM_TRIAL_PASSWORD` 鉴权（Basic/Bearer），仅放行 4 条 `GET`/`HEAD` 路径（`/`、`/trial`、`/trial/`、`/api/rbqm/risks/RSK-KRI-101`）；当前**未部署共享主机**。
- **核心架构红线**：
  1. **双阈值存储物理分离**：CtQ 监测计划文件与 RBQM 阈值版本库物理分离、独立读写、**永不自动合并、永不自动择一、不提供一键冲突覆盖**。
  2. **严格失败关闭（Fail-Closed）**：`/api/ctq/*`、`/api/rbqm/*`、`/api/rbqm/threshold-sources/*` 默认在后端异常或参数不合法时直接报错（HTTP 422 等），不静默回退离线快照；仅显式设置 `VITE_RBQM_STATIC_FALLBACK=1` 时启用同口径离线静态演示（带 `fallbackActive: true` 标记）。
  3. **全人工关键决策门禁**：监测计划生效需人工批准、风险关闭需三项客观证据齐全且处于 `Effectiveness_Check` 状态由人工关闭、重复越界生成的研究级候选需人工确认；不含自动根因推断、不含自动关闭、不含中心质量评分排名。

---

## 2. 交付范围与状态矩阵

为避免把在审需求、暂缓提案或排除能力误读为当前 `main` 行为，下表严格区分三类边界：

| 状态分类 | 对象 / 编号 | 当前真实状态（以 `main@3454aa5b` 为准） |
| :--- | :--- | :--- |
| **已合入 `main`** | PR #3–#66（基线 `3454aa5b`） | 全部 23 条前端页面路由、45 条后端 API 路由、4 条试用白名单路径、CI 双作业及 Pages 门禁均已在 `main` 生效。 |
| **在审 Draft PR** `[Pending/Not in Baseline]` | **PR #68**（`[RBM-1223-F4] CAPA 行内显示关联任务原始状态与到期日`，分支 `qitong/rbm-capa-task-source-status`，Refs #67） | **尚未合入 `main@3454aa5b`**。当前 `main` 上的 CAPA 闭环证据行内展开（PR #66）展示关联任务 ID 与到期日，**尚未包含 PR #68 新增的关联任务原始状态展示**。本文档不将 PR #68 语义视为已交付基线。 |
| **已暂缓（禁止施工）** | **Issue #30**（`RBM-1207-T82-S1`：企业 SSO/MFA 共享只读合成试用契约与 systemd 受控回滚对齐） | `ownerDecision=deferred`、`directionAgreed=false`、`planEligible=false`、`readyToBuild=false`。分类为性能/服务行为，IT 入口/IdP 与部署门槛未解除；**严禁开发、推送本地预备分支、建 PR、合并或部署**。 |
| **明确排除（未立项）** | **Issue #19 自动根因推断（Auto-RCA）** 与中心质量评分排名 | Issue #19 仅合入了基础只读复盘（PR #24）与只读四栏 RCA 证据链/6 类客观证据缺口展示（PR #31）；**自动根因推断、自动关闭与中心质量评分排名均明确排除**（`autoInferenceDisabled: true`, `siteScoringDisabled: true`）。 |
| **排除 / 边界外** | 真实方案文本、真实受试者/患者数据、桌面未提交克隆（`Desktop/RBQM-y/RBM2`）、外部推理模型、Claude 提取技能、共享主机在线部署 | 均不进入本仓库运行链路，也不作为文档事实来源。GitHub Pages 仅为静态合成演示，不提供后端 API 或试用鉴权服务。 |

---

## 3. 六大核心能力域（已合入 `main@3454aa5b`）

### 3.1 CtQ 合成监测计划、固定百分比规则、版本影响预演与归档打印
- **主要源码**：`backend/src/api/ctq_routes.py`、`backend/src/ctq/{extractor,service,adapter,version_preview,archive}.py`、`frontend/src/components/{CtqPrelude,OverdueConsentJudgment}.tsx`、`frontend/src/ctq/{adaptApprovedPlan,judgeOverdueConsent,CtqVersionPreviewPanel,CtqPlanArchive}.tsx`
- **关键 PR**：PR #3（提取/审批/回滚）、PR #9（逾期签署比例百分比判断）、PR #17（`checkApprovedMetric` 失败关闭补强）、PR #35（只读版本影响预演）、PR #42（扩展至固定 3 条授权百分比规则）、PR #46（已批准版本 JSON/Markdown 归档与打印视图）。
- **核心契约**：
  - 虚构方案纯文本经 `POST /api/ctq/extract` 拆分为关键数据、CtQ、KRI、QTL 候选，状态保持未批准、不自动生效；人工在 `/ctq-plan` 逐条采纳/驳回并填写阈值后，经 `POST /api/ctq/drafts/{draft_id}/approve` 生成版本化监测计划；仅单位为 `SD` 的已批准规则写入前端预警预设，百分比规则保留原单位。
  - **固定 3 条授权百分比规则（非通用可扩展注册表）**：`judgeCtqPercentageRule` 与 `backend/src/ctq/version_preview.py` 仅支持字面量硬编码的 3 条完全合成百分比规则，超出范围（第 4 条或未知规则）一律 HTTP 422 失败关闭，值域严格限定 `0 <= value <= 100`、`0 <= warning < action <= 100`、上界闭区间（`>=`）：
    1. `KRI-01` / `overdue_consent_rate`（逾期签署比例 / 逾期同意率，`INFORMED CONSENT`，`/thresholds` 独立卡片按 `SYN-FICTION-MIST-001` 实际批准界限判定，默认不调用 `checkApprovedMetric`）
    2. `KRI-02` / `query_overdue_pct`（质疑逾期未答率，`OTHER` / `PROCEDURES TESTS`）
    3. `KRI-03` / `visit_out_of_window_pct`（访视超窗率，`VISIT SCHEDULE`）
  - **`checkApprovedMetric` 现状纠偏**：PR #17 已对 `ThresholdContext.tsx` 中的 `checkApprovedMetric` 补齐研究编号、单位非空、负数拒绝、百分比界限校验及防复写默认 SD 界限的失败关闭逻辑（对 SD 规则仍取绝对值）；但 `/thresholds` 的逾期签署比例卡片继续使用独立的 `judgeOverdueConsentRate`，不调用 `checkApprovedMetric`。
  - **只读版本影响预演**（`GET /api/ctq/version-preview/scenarios`、`POST /api/ctq/version-preview`）：对比基线版本与草稿/目标版本/直接前驱回滚版本在合成中心样本上的等级变化；严禁混用 SD 与 `%`、严禁跨研究对比、严禁非直接前驱回滚、不修改磁盘或生效指针；触发阻断时统一返回 HTTP 422 及固定标签 `无法对比（单位或研究不匹配）`。
  - **只读归档与打印**（`GET /api/ctq/versions/{version_id}/export`）：仅导出已批准的 `SYN-*` 版本（含当前生效与历史已批准/被取代/已回滚谱系、明确采纳/驳回/未决定/历史未记录轨迹、原始单位、审批与回滚事件、UTC 导出时间），并在 `/ctq-plan` 提供同源只读打印视图；草稿、未知版本、编码路径或研究不匹配一律 422。

### 3.2 RBQM 研究级 QTL 与中心级 KRI 风险闭环及重复越界候选
- **主要源码**：`backend/src/api/rbqm_routes.py`、`backend/src/rbqm/{service,synthetic,bound_threshold,study_candidate}.py`
- **关键 PR**：PR #6（研究级/中心级风险状态机与证据门禁）、PR #14（阈值历史版本绑定与不可溯源标记）、PR #18（同一中心同一指标重复越界生成唯一待确认研究级候选）。
- **核心契约**：
  - 风险状态机：`Detected` → `Triaged` / `Under_RCA` → `Action_In_Progress` / `Escalated` → `Effectiveness_Check` → `Closed`。
  - **人工关闭强门禁**：迁移至 `Closed` 必须同时满足当前状态为 `Effectiveness_Check` 且三项客观字段（`rootCause`、`assignee`、`effectivenessNote`）均已非空录入；否则分别返回 `CLOSE_GUARD`（缺字段）或 `ILLEGAL_TRANSITION`（非法状态跃迁），状态不变且不伪造关闭。
  - **重复越界研究级候选**：同一 `SYN-*` 合成中心、同一具备中心级行动界限的指标反复越界（≥2 次）时，`POST /api/rbqm/site-exceedances` 仅生成一条 `pending_confirmation` 候选（单次越界、仅达预警未达行动界限、或 `blindingSensitive=true` 破盲敏感行均不生成）；人工确认（`POST /api/rbqm/study-candidates/{candidate_id}/confirm`）仅改变候选确认状态，**不自动新增研究级 QTL 规则，也不写回 CtQ 监测计划**。

### 3.3 监查复盘：单条四栏 RCA 证据链与研究级复盘汇总看板
- **主要源码**：`backend/src/rbqm/{review_pack,review_summary}.py`、`frontend/src/components/{ReviewPack,ReviewSummaryBoard}.tsx`
- **关键 PR**：PR #24（基础只读复盘包）、PR #31（四栏 RCA 证据链与 6 类客观缺口）、PR #33（多研究/多中心 OR 筛选与单条导出）、PR #38（研究级复盘汇总看板与穿透联动）、PR #43（单条与汇总 Markdown 归档导出）。
- **核心契约**：
  - **可打开口径一致**：单条复盘与汇总看板严格复用同一判定——仅包含开放/存量 `SYN-*` 风险与 `pending_confirmation` 候选（不含已确认候选），且必须同时具备 `exceedanceCount` 与 `generatedAt` 才可打开；缺少字段的记录被隔离至 `unopenableItems`，不静默丢弃也不伪造数值。
  - **四栏只读 RCA 证据链与固定 6 类客观缺口**：按已绑定历史 RBQM 阈值版本（不借用新版本或 CtQ 存储）展示触发事实、历史阈值、处置与审计留痕，客观标记 6 类缺口：`HISTORICAL_THRESHOLD_UNTRACEABLE`、`ROOT_CAUSE_MISSING`、`ACTION_SUMMARY_MISSING`、`EFFECTIVENESS_NOTE_MISSING`、`AUDIT_TRAIL_MISSING`、`CANDIDATE_OBSERVATIONS_MISSING`。
  - **严格查询校验**：
    - `GET /api/rbqm/reviews` 支持互异多值 `studyId` / `siteId`（限干净 `SYN-*`）的 OR 筛选；重复同值、任意重复 `hasEvidenceGap` / `evidenceGapCode`、非字面量布尔（`hasEvidenceGap` 仅接受 `true` 或 `false`，拒 `1`/`yes`/`on`）或未知参数一律 HTTP 422。
    - `GET /api/rbqm/review-summary` 仅支持可选单值已知 `SYN-*` `studyId` 与可选单值字面量 `format=json|markdown`，重复/编码/未知研究或未知参数一律 422。

### 3.4 CAPA 闭环证据完备度看板、客观缺口交集与行内闭环证据展开
- **主要源码**：`backend/src/rbqm/capa_evidence.py`、`frontend/src/components/CapaEvidenceBoard.tsx`
- **关键 PR**：PR #48（CAPA 闭环证据完备度看板与导出）、PR #55（多缺口交集跨在线/离线/归档一致）、PR #58（多选严格限定于 3 类客观证据缺口）、PR #66（行内闭环证据展开）。
- **核心契约**：
  - 页面入口 `/capa/evidence`，接口 `GET /api/rbqm/capa/evidence-readiness`。复用 `CLOSE_FIELDS`（`rootCause`、`assignee`、`effectivenessNote`）与关闭门禁对所有开放合成风险只读分类，5 类就绪码为：
    - 非缺口状态（仅支持单选）：`evidence_complete`（三项闭环证据齐备，不代表当前状态允许关闭）、`close_allowed`（三项齐备且处于 `Effectiveness_Check`，仍待人工复核关闭）。
    - 客观证据缺口（支持单选或多选**交集 AND**）：`missing_root_cause`、`missing_owner_capa`、`missing_effectiveness`。
  - **参数强校验（HTTP 422）**：`readiness` 多选若混入 `evidence_complete` / `close_allowed`，或重复传入同一 `readiness` 值，或包含百分号编码/加号/未知枚举/未知研究，均返回 HTTP 422。
  - **行内闭环证据展开（PR #66 已合 `main`）**：点击单行「展开证据」即可在行内查看人工根因、责任人、有效性说明、聚合证据缺口、关联 CAPA（ID + 摘要）与关联任务（ID + 到期日），以及当前是否允许人工关闭的只读提示。*(注：关联任务的原始状态字段位于在审 Draft PR #68，尚未合入 `main@3454aa5b`。)*

### 3.5 两套阈值物理分离下的只读对比、跨源核对清单与续审链接
- **主要源码**：`backend/src/api/threshold_source_routes.py`、`backend/src/threshold_sources.py`、`frontend/src/components/{ThresholdSourceCompare,ThresholdSourceAuditChecklist,ThresholdConfig}.tsx`、`frontend/src/thresholdSources/thresholdSourceAudit.ts`
- **关键 PR**：PR #25（单风险两套阈值只读并列）、PR #44（研究级跨源阈值差异核对清单）、PR #56（同研究同版本只读追溯深链与内层规则校验）、PR #62（跨源核对 Markdown 导出）、PR #64（可分享的跨源续审链接与来源版本变更提示）。
- **核心契约**：
  - **五类客观差异分类**（单位按原文字面量比较，如 `"百分比"` 与 `"%"` 判为 `UNIT_MISMATCH`，不跨单位比较数值、不自动转换）：`MATCHED`、`THRESHOLD_MISMATCH`、`UNIT_MISMATCH`、`CTQ_ONLY`、`RBQM_ONLY`。返回体固定包含 `physicalSeparationMaintained: true`、`autoSelected: false`、`autoReconcileDisabled: true`、`unitMatchPolicy: "literal"`。
  - **同研究同版本只读追溯深链**：清单中的每条记录仅在对应来源存在且研究/版本严格匹配时提供只读深链——CtQ 侧跳转 `/ctq-plan?studyCode={study}&versionId={MP-xxxx}`，RBQM 侧跳转 `/thresholds?studyId={study}&configVersion={version}`；不合法参数、跨研究引用、未知版本或内层规则研究/版本不一致时一律拒绝展示，不回退默认研究或默认版本。
  - **可分享续审链接**：点击「复制清单续审链接」生成 `/?auditReview=1&studyId=...&diffCategory=...`（按实际存在情况成对附带 `ctqStudyCode`/`ctqVersionId` 与 `rbqmStudyId`/`rbqmConfigVersion`），可通过 `/`（带查询参数）或 `/thresholds/audit-checklist` 打开；页面会先向后端校验来源版本目录是否存在且不跨研究，若当前活动版本相对链接记录版本已变化，则显示只读版本变化提示。

### 3.6 合成资源约束阈值寻优与跨预算档位对照简报
- **主要源码**：`backend/src/rbqm/{resource_optimizer,budget_brief}.py`、`frontend/src/components/{ResourceOptimizer,BudgetBriefPanel}.tsx`
- **关键 PR**：PR #36（单预算寻优演示引擎）、PR #50（跨预算档位对照与简报导出）、PR #54（Markdown 下载失败显式错误与重试按钮）、PR #60（切换预算条件时丢弃陈旧 Markdown 下载响应防竞态覆盖）。
- **核心契约**：
  - 基准固定为完全合成研究 `SYN-STUDY-OPT-001`（`seed=42`），以整数「最大可复核信号条数（`maxSignals`）」为预算约束，在 6 项合成指标 × 3 档离散阈值（`3^6 = 729` 组）上同屏对比全中档基线、贪婪基线、确定性局部搜索与小规模精确穷举基准，严格保留安全/知情同意/研究级 QTL 底线硬约束禁降宽档；预算低于保底需求时返回 `feasible: false` 与冲突硬约束清单，不伪造推荐方案。
  - 跨预算简报接口 `GET /api/rbqm/resource-optimizer/budget-brief` 复用单预算引擎逐档计算，支持默认 4 档预设、严格递增 `budgets` 逗号列表或 `minBudget`/`maxBudget`(+可选 `step`) 区间（最多 80 档，步长必须对齐上界），非法/逆序/超限/重复/编码参数一律 HTTP 422。
  - **前端下载重试与陈旧竞态丢弃**：在 `BudgetBriefPanel.tsx` 中，Markdown 导出失败时展示明确报错并提供「重试导出 Markdown」按钮（不静默回退离线快照）；通过递增的客户端请求令牌（`exportRequestToken`）在用户切换预算档位或查询条件后丢弃早先尚未返回的陈旧导出结果，避免过时文件下载或错误状态覆盖当前视图。

---

## 4. 前端页面路由全量清单（`frontend/src/App.tsx`，共 23 条）

| # | 路由路径 | 页面标题 | 渲染组件 | 查询参数 / 深链与行为说明 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `/` | 跨源阈值续审清单 / 重定向 | `RootEntry` | 带查询参数（如 `?auditReview=1&studyId=...&diffCategory=...`）时进入 `ThresholdSourceAuditReviewPage`；无查询参数时重定向至 `/dashboard`。 |
| 2 | `/dashboard` | 全局风险大屏 | `GlobalDashboard` | 汇总合成研究与中心风险概览；旧演示读取在后端不可用时可能回退内置静态数据，RBQM 严格接口遵循 fail-closed。 |
| 3 | `/alerts` | 预警跟踪与闭环 | `AlertTracking` | 中心与研究级预警列表、状态流转与证据闭环操作（写操作仅本地 FastAPI 可用）。 |
| 4 | `/thresholds` | 预警阈值配置 | `ThresholdConfig` | SD 阈值滑块（可承接已批准 CtQ SD 预设）、`SYN-FICTION-MIST-001` `KRI-01` 百分比卡片、嵌入的跨源核对清单；支持 `?studyId=...&configVersion=...` 只读 RBQM 历史版本追溯详情。 |
| 5 | `/thresholds/audit-checklist` | 跨源阈值续审清单 | `ThresholdSourceAuditReviewPage` | 跨源阈值可分享续审链接独立入口；严格校验 `studyId`/`diffCategory` 及成对来源版本参数，非法或跨研究参数 fail-closed 拒绝。 |
| 6 | `/sites/:siteId` | 中心深度分析 | `SiteDeepDive` | 单个合成中心指标趋势与 PD 分析。 |
| 7 | `/benchmark` | 中心间横向对比 | `Benchmark` | 中心入组进度与 PD Z-Score 横向趋势对照。 |
| 8 | `/correlation` | PD × Query 相关性 | `CorrelationScatter` | 合成中心方案偏离与质疑总数相关性散点图。 |
| 9 | `/investigators` | 研究者画像 | `InvestigatorList` | 合成研究者列表。 |
| 10 | `/investigators/:invId` | 研究者详情 | `InvestigatorProfile` | 单个合成研究者详细指标画像。 |
| 11 | `/forecast/:siteId` | 风险预测 | `ForecastChart` | 单个合成中心 PD/AE 线性趋势外推图。 |
| 12 | `/capa` | CAPA 效率分析 | `CapaEfficiency` | CAPA 关闭率与周期时长按中心/类别统计（演示读取）。 |
| 13 | `/capa/evidence` | CAPA 闭环证据 | `CapaEvidenceBoard` | 开放合成风险闭环证据完备度看板、单状态/客观三缺口多选交集筛选、行内闭环证据展开、JSON/Markdown 待办导出（默认 fail-closed）。 |
| 14 | `/tasks` | 工单中心 | `TaskCenter` | 合成监查工单列表与关联风险追踪。 |
| 15 | `/subjects` | 受试者画像 | `SubjectProfiles` | 合成受试者级演示画像。 |
| 16 | `/data-quality` | 数据质量 | `DataQuality` | 合成数据质量演示指标视图。 |
| 17 | `/risk-forecast` | 风险预测 | `RiskForecast` | 研究级/中心级合成风险趋势预测面板。 |
| 18 | `/audit` | 审计追踪 | `AuditTrail` | RBQM 风险流转、阈值变更等审计事件流水。 |
| 19 | `/reports` | 报告中心 | `ReportCenter` | 合成演示报告视图。 |
| 20 | `/ctq-plan` | 监测计划审阅 | `CtqPrelude` | 虚构方案提取、人工审批/驳回/回滚、只读版本影响预演（`CtqVersionPreviewPanel`）、已批准计划 JSON/Markdown 归档与打印（`CtqPlanArchive`）；支持 `?studyCode=...&versionId=...` 只读 CtQ 版本追溯。 |
| 21 | `/review` | 监查复盘 | `ReviewPack` | 研究级合成复盘汇总看板（`ReviewSummaryBoard`）+ 缺口筛选联动 + 单条四栏 RCA 证据链详情 + JSON/Markdown 导出。 |
| 22 | `/reviews` | 监查复盘 | `ReviewPack` | `/review` 的别名路由，渲染同一复盘组件。 |
| 23 | `/resource-optimizer` | 资源约束阈值寻优 | `ResourceOptimizer` | 单预算阈值寻优对照（基线/贪婪/局部搜索/精确穷举）+ 跨预算档位对照简报（`BudgetBriefPanel`）与失败重试/竞态丢弃导出。 |

---

## 5. 后端 HTTP API 全量清单（45 条主应用路由 + 4 条试用白名单）

> 所有主应用路由仅在本机启动 FastAPI（`uvicorn src.api.main:app`）时可用，**GitHub Pages 不提供任何 `/api/*` 端点**。

### 5.1 模拟 EDC / 演示读取接口（`backend/src/api/main.py`，12 条）

| Method | 路径 | 参数 | 用途与说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | — | 健康检查，返回 `{"status": "ok"}`。 |
| `GET` | `/api/sites` | — | 返回 `seed=42` 合成中心列表。 |
| `GET` | `/api/sites/{site_id}` | `site_id` | 返回单个合成中心详情；不存在返回 404。 |
| `GET` | `/api/sites/{site_id}/metrics` | `site_id` | 返回单中心月度合成指标；不存在返回 404。 |
| `GET` | `/api/sites/{site_id}/forecast` | `site_id`, `horizon=3` | 返回单中心 PD/AE 历史序列与线性预测。 |
| `GET` | `/api/benchmark` | — | 返回中心间 PD Z-Score 与入组进度趋势。 |
| `GET` | `/api/correlation` | — | 返回中心级 PD 与 Query 相关性计算结果。 |
| `GET` | `/api/investigators` | — | 返回 `seed=42` 合成研究者列表。 |
| `GET` | `/api/investigators/{inv_id}` | `inv_id` | 返回单个合成研究者详情；不存在返回 404。 |
| `GET` | `/api/investigators/{inv_id}/metrics` | `inv_id` | 返回单个合成研究者指标；不存在返回 404。 |
| `GET` | `/api/capa/efficiency` | — | 返回模拟 CAPA 周期与关闭率汇总（老演示数据源）。 |
| `GET` | `/api/capa` | — | 返回 `seed=42` 模拟 CAPA 记录列表。 |

### 5.2 CtQ 合成监测计划接口（`backend/src/api/ctq_routes.py`，9 条）

| Method | 路径 | 关键参数 / 请求体 | 读写性 & 失败关闭要点 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/ctq/extract` | JSON: `{protocolText}` | 写入草稿（未生效）；格式或合成前缀不符返回 422，异常返回 500，不返回静态示例。 |
| `POST` | `/api/ctq/drafts/{draft_id}/approve` | JSON: `{operator, decisions[]}` | 演示写操作（无登录鉴权，`operator` 仅记录字段）；批准生成版本，仅 SD 规则同步至预警预设。 |
| `POST` | `/api/ctq/drafts/{draft_id}/reject` | JSON: `{operator, reason}` | 演示写操作；驳回草稿，不影响当前生效指针。 |
| `POST` | `/api/ctq/active/rollback` | JSON: `{operator, reason, studyCode?}` | 演示写操作；将生效指针回退到上一已批准版本；无上一版时返回错误且指针不变。 |
| `GET` | `/api/ctq/active` | `?studyCode=`（可选） | 只读读取当前生效的已批准 CtQ 监测计划。 |
| `GET` | `/api/ctq/versions` | `?studyCode=`（可选） | 只读列出 CtQ 监测计划版本历史。 |
| `GET` | `/api/ctq/versions/{version_id}/export` | `?format=json\|markdown&studyCode=`（均可选，小写字面量） | 只读归档导出；**草稿/未知版本/非 `SYN-*`/研究不匹配/编码路径或参数均 422**；`format=markdown` 直接返回 `text/markdown`。 |
| `GET` | `/api/ctq/version-preview/scenarios` | `?studyId=`（可选单值） | 只读列出合成版本影响预演场景；重复/未知/非法参数返回 422。 |
| `POST` | `/api/ctq/version-preview` | JSON 预演负载（禁止 URL 查询参数） | 只读版本影响预演（仅支持固定 3 条授权百分比规则与 SD 规则，不自动生效、不写磁盘）；非法/混单位/跨研究/非直接前驱回滚返回 422（`blockingLabel: "无法对比（单位或研究不匹配）"`）。 |

### 5.3 RBQM 风险闭环、复盘、CAPA 证据与资源寻优接口（`backend/src/api/rbqm_routes.py`，21 条）

| Method | 路径 | 关键参数 / 请求体 | 读写性 & 失败关闭要点 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/rbqm/study` | — | 只读；返回合成研究总览（统一 `envelope` 包装，含 `configVersion`、`inputBatchHash`、`disclaimer`）。 |
| `GET` | `/api/rbqm/risks` | — | 只读；返回研究级 QTL 与中心级 KRI 合成风险列表。 |
| `GET` | `/api/rbqm/risks/{risk_id}` | `risk_id` | 只读；返回单条合成风险详情与关联记录；不存在返回 404/错误码。 |
| `POST` | `/api/rbqm/risks/{risk_id}/transitions` | JSON: `{toStatus, operator, operatorRole, rootCause?, assignee?, dueDate?, actionSummary?, effectivenessNote?}` | 演示写操作（无鉴权）；关闭必须处于 `Effectiveness_Check` 且三项闭环证据齐备，否则返回 `CLOSE_GUARD` / `ILLEGAL_TRANSITION` 且状态不变。 |
| `GET` | `/api/rbqm/tasks` | — | 只读；返回 RBQM 关联监查任务列表。 |
| `GET` | `/api/rbqm/actions` | — | 只读；返回 RBQM 关联 CAPA 行动列表。 |
| `GET` | `/api/rbqm/capa/efficiency` | — | 只读；返回 RBQM Store 口径的 CAPA 效率统计。 |
| `GET` | `/api/rbqm/capa/evidence-readiness` | `?studyId=ALL\|SYN-*&readiness=...&format=json\|markdown` | 只读；支持单选 5 类就绪态或**多选客观三缺口交集**（重复 `readiness` 键传入互异缺口码）；重复同值、非缺口多选、编码参数均 **422**；`format=markdown` 直接返回 `text/markdown`。 |
| `GET` | `/api/rbqm/audit` | — | 只读；返回 RBQM 审计事件日志。 |
| `GET` | `/api/rbqm/thresholds` | — | 只读；返回 RBQM 阈值历史版本列表（与 CtQ 计划存储物理分离）。 |
| `POST` | `/api/rbqm/thresholds` | JSON: `{operator, operatorRole, rules[]}` | 演示写操作（无鉴权）；保存新版 RBQM 阈值配置，不写回 CtQ 计划文件。 |
| `GET` | `/api/rbqm/sites/comparison` | — | 只读；返回合成中心对比视图。 |
| `GET` | `/api/rbqm/review-summary` | `?studyId=SYN-*&format=json\|markdown`（均可选单值字面量） | 只读研究级复盘汇总看板；**注意：`format=markdown` 返回 `application/json` 包装（内含 `markdown` 字段）且附带附件下载头**；重复/编码/未知研究均 422。 |
| `GET` | `/api/rbqm/reviews` | `?studyId=...&siteId=...&hasEvidenceGap=true\|false&evidenceGapCode=...` | 只读复盘筛选；支持互异多值 `studyId` / `siteId`（重复键或逗号分隔，限 `SYN-*`）OR 筛选；同值重复、重复标志/缺口码、非字面量布尔、未知参数均 422。 |
| `GET` | `/api/rbqm/reviews/{subject_id}/export` | `?format=json\|markdown`（可选单值字面量） | 只读单条复盘导出；**注意：`format=markdown` 返回 `application/json` 包装（内含 `markdown` 字段）**；编码路径/非法参数/不可打开主体均 422。 |
| `GET` | `/api/rbqm/reviews/{subject_id}` | `subject_id` | 只读单条四栏 RCA 证据链复盘详情。 |
| `GET` | `/api/rbqm/study-candidates` | — | 只读；返回待确认与已确认研究级候选列表（人工确认前已确认列表保持为空）。 |
| `POST` | `/api/rbqm/site-exceedances` | JSON: `{operator, observations[]}` | 演示写操作；同一合成中心同一中心级指标行动越界 ≥2 次仅生成 1 条待确认候选；单次/预警/破盲行不生成。 |
| `POST` | `/api/rbqm/study-candidates/{candidate_id}/confirm` | JSON: `{operator}` | 演示写操作；人工确认候选，**不新增研究级 QTL 规则**。 |
| `GET` | `/api/rbqm/resource-optimizer/budget-brief` | `?studyId=SYN-STUDY-OPT-001` + (`budgets=` 或 `minBudget=&maxBudget=&step=`) + `format=json\|markdown` | 只读跨预算档位对照（最多 80 档，无预算参数时用 4 档预设）；列表与区间互斥，逆序/步长未对齐/超限/编码均 422；`format=markdown` 直接返回 `text/markdown`。 |
| `GET` | `/api/rbqm/resource-optimizer` | `?studyId=SYN-STUDY-OPT-001&maxSignals=` | 只读单预算 6×3 合成阈值寻优；非注册基准或非法/超限预算返回 422；低于硬约束保底预算返回 `feasible: false`。 |

### 5.4 两套阈值跨源只读核对接口（`backend/src/api/threshold_source_routes.py`，3 条）

| Method | 路径 | 关键参数 | 读写性 & 失败关闭要点 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/rbqm/risks/{risk_id}/threshold-sources` | `risk_id` | 只读；按单条风险并列展示 CtQ 计划文件列与 RBQM 绑定版本列，缺失侧标为 `缺口`，`autoSelected: false`。 |
| `GET` | `/api/rbqm/threshold-sources/audit-checklist` | `?studyId=SYN-*`（必填）, `diffCategory=ALL\|MATCHED\|THRESHOLD_MISMATCH\|UNIT_MISMATCH\|CTQ_ONLY\|RBQM_ONLY`, `export=true`, `format=json\|markdown` | 只读研究级跨源差异核对清单；`format` 仅在 `export=true` 时允许；非字面量、编码（`%`/`+`）、重复/未知参数、未知研究均 422。 |
| `GET` | `/api/rbqm/threshold-sources/audit-checklist/export` | `?studyId=SYN-*`（必填）, `diffCategory=...`, `export=true`（可选）, `format=json\|markdown` | 只读导出跨源核对清单；`format=markdown` 直接返回 `text/markdown`，`format=json` 返回带 `Content-Disposition` 的 JSON 文档。 |

### 5.5 导出接口 Markdown 响应协议对照（防止前端/集成解析偏差）

源码中 6 个支持 `format=markdown` 的导出接口在 `Content-Type` 与返回体结构上分为两类，调用方**必须按端点区分处理**（所有接口均严格要求小写字面量 `format=json` 或 `format=markdown`，非法或编码值返回 HTTP 422）：

| 端点 | `format=json`（默认）返回形态 | `format=markdown` 实际 `Content-Type` 与响应体 | 下载文件名模式 |
| :--- | :--- | :--- | :--- |
| `GET /api/ctq/versions/{version_id}/export` | `application/json`（归档文档 JSON + 附件头） | `text/markdown; charset=utf-8`（**纯 Markdown 文本正文**） | `ctq-plan-{token}.{json\|md}` |
| `GET /api/rbqm/capa/evidence-readiness` | `application/json`（RBQM `envelope` JSON） | `text/markdown; charset=utf-8`（**纯 Markdown 文本正文**） | `rbm-synthetic-capa-evidence-{scope}[-{readiness}].md` |
| `GET /api/rbqm/resource-optimizer/budget-brief` | `application/json`（RBQM `envelope` JSON） | `text/markdown; charset=utf-8`（**纯 Markdown 文本正文**） | `rbm-synthetic-budget-brief-{studyId}.md` |
| `GET /api/rbqm/threshold-sources/audit-checklist/export`（及 `?export=true`） | `application/json`（核对文档 JSON + 附件头） | `text/markdown; charset=utf-8`（**纯 Markdown 文本正文**） | `rbqm-threshold-source-audit-{studyId}.{json\|md}` |
| `GET /api/rbqm/review-summary` | `application/json`（RBQM `envelope` JSON） | `application/json`（**JSON 包装对象，正文在 `markdown` 字段**，附带 `Content-Disposition` 附件头） | `rbm-synthetic-review-gap-checklist-{scope}.md` |
| `GET /api/rbqm/reviews/{subject_id}/export` | `application/json`（单条复盘文档 JSON + 附件头） | `application/json`（**JSON 包装对象，正文在 `markdown` 字段**，附带 `Content-Disposition` 附件头） | `rbqm-review-{safe_name}.{json\|md}` |

### 5.6 受控只读试用进程白名单（`backend/src/trial/server.py`，4 条路径）

- **启动方式**：`python -m src.trial`（进程名 `rbm-synthetic-trial`，默认绑定 `127.0.0.1:8000`，安装/回滚脚本 `scripts/rbm_trial_release.py` 仅允许目标端口 `8611`）。
- **放行清单（仅 `GET` / `HEAD` 且必须通过 `RBM_TRIAL_PASSWORD` 校验）**：`/`、`/trial`、`/trial/`、`/api/rbqm/risks/RSK-KRI-101`（研究 `SYN-STUDY-001`，中心 `SYN-SITE-101`）。
- **拒绝策略**：口令缺失/空白/不匹配一律 HTTP `401`（响应头 `WWW-Authenticate: Basic realm="rbm-synthetic-trial", Bearer`、`Cache-Control: no-store`）；任何写方法（`POST`/`PUT`/`DELETE` 等）返回 `405`；白名单外路径返回 `404`。

---

## 6. 三层“只读”模型与安全边界

为避免混淆不同场景下的保护强度，本仓库存在三层互不替代的只读与隔离边界：

1. **协议与进程级隔离（硬边界）**：
   - `backend/src/trial/bind.py`（`install_server_bind_guard`）：`uvicorn src.api.main:app` 拒绝监听 `0.0.0.0`、`::` 或任何非回环地址（即使配置了 `RBM_TRIAL_PASSWORD`、启用 `--reload` 或多 worker 也在开套接字前拒绝）。
   - `ReadOnlyOffLoopback` ASGI 中间件：若旧入口进程实际收到落在非回环套接字上的 HTTP 请求，请求路径直接转交 `build_trial_app(os.environ.get("RBM_TRIAL_PASSWORD"))`，走试用进程同一套鉴权与 4 路径只读白名单，**绝不放行演示写 API**。
   - `python -m src.trial`：`RBM_TRIAL_PASSWORD` 仅从环境变量读取（不提供命令行参数、不入库、不进日志），非回环地址无口令拒绝启动；`scripts/rbm_trial_release.py` 的 `install`/`rollback` 仅允许端口 `8611`，并只读核对 `8600`（GigaTIME）指纹与 `/healthz` 前后一致、不干扰 `8602`。详见 [docs/SYNTHETIC_TRIAL.md](./SYNTHETIC_TRIAL.md)。
2. **本地演示无鉴权边界（开发/本机评审边界）**：
   - 本机回环启动的 `uvicorn src.api.main:app` **无登录、无令牌**；CtQ 审批/驳回/回滚与 RBQM 状态迁移/阈值保存/越界确认请求体中的 `operator` 仅为审计记录文本字段，不构成身份认证。
   - 较老的模拟读取接口在后端不可用时前端可能回退静态示例；`/api/ctq/*`、`/api/rbqm/*`、`/api/rbqm/threshold-sources/*` 均严格 fail-closed，仅当显式开启 `VITE_RBQM_STATIC_FALLBACK=1` 时启用带 `fallbackActive: true` 的同口径离线静态演示。
3. **视图与查询参数级只读追溯边界（前端防误操作边界）**：
   - `/ctq-plan?studyCode=...&versionId=...`、`/thresholds?studyId=...&configVersion=...` 与 `/?auditReview=1&...` / `/thresholds/audit-checklist` 为只读追溯视图：拒绝编码/重复/跨研究/未知版本参数，拒绝回退默认研究或默认版本，不提交写请求；即便绕过前端调用后端归档导出接口，后端同样只读拒绝草稿与写回。

---

## 7. CI 门禁、GitHub Pages 发布与回滚规则

- **CI 工作流（`.github/workflows/ci.yml`）**：对所有 `pull_request` 和 push `main` 执行两项必过作业：
  - `backend`（Python 3.12）：`pip install -e ".[dev]"` → `pytest`
  - `frontend`（Python 3.12 + Node 20）：安装后端依赖供黑盒测试使用 → `npm ci` → `npx tsc -p tsconfig.app.json --noEmit` → `npx vitest run` → `npm run blackbox`（拉起本机 FastAPI 实测 `/api/ctq/active` 与阈值页百分比卡片） → `npm run build`
- **GitHub Pages 发布门禁（`.github/workflows/deploy.yml` + `scripts/pages_deploy_gate.py`）**：
  - 仅在 `CI` 工作流对 `main` 完成且 `backend`、`frontend` 全部成功，同时在 `gate`、`build`（上传前）、`deploy`（发布前）三次核对提交 SHA 仍等于当时 `main` 时，才构建并发布 `frontend/dist`。
  - 失败、取消、跳过、空作业、PR 检查或过时提交均不会发布；手动 `workflow_dispatch` 走同一道门禁校验。
  - **回滚**：在 `main` 上还原目标合并提交，待该还原提交自身通过完整 `main` CI 后，Pages 自动回退至上一版静态前端。

---

## 8. Agent 速查能力卡（基于 `main@3454aa5b`）

| 能力名称 | 入口（页面 / 本机 API） | 核心前提与失败关闭语义 | 关键源码证据 |
| :--- | :--- | :--- | :--- |
| CtQ 虚构方案提取与人工审批 | `/ctq-plan`；`POST /api/ctq/extract`、`POST /api/ctq/drafts/{id}/{approve\|reject}`、`POST /api/ctq/active/rollback`、`GET /api/ctq/{active\|versions}` | 仅收 `SYN-*` 虚构纯文本；候选不自动生效；仅 SD 规则更新预设；固定 3 条授权百分比规则（`KRI-01/02/03`）保持百分比单位 | `backend/src/api/ctq_routes.py`、`frontend/src/ctq/judgeOverdueConsent.ts` |
| CtQ 只读版本影响预演 | `/ctq-plan`；`GET /api/ctq/version-preview/scenarios`、`POST /api/ctq/version-preview` | 只读不自动生效；固定 3 条 `%` 规则硬编码不可扩展；混单位/跨研究/非直接前驱回滚返回 422（`无法对比（单位或研究不匹配）`） | `backend/src/ctq/version_preview.py`、`frontend/src/ctq/CtqVersionPreviewPanel.tsx` |
| CtQ 已批准计划归档与打印 | `/ctq-plan`；`GET /api/ctq/versions/{versionId}/export` | 仅限已批准 `SYN-*` 版本；草稿/未知版本/研究不匹配/编码查询返回 422；`format=markdown` 返回 `text/markdown` | `backend/src/ctq/archive.py`、`frontend/src/ctq/CtqPlanArchive.tsx` |
| RBQM 风险证据闭环与重复越界候选 | `/alerts`、`/audit`；`POST /api/rbqm/risks/{id}/transitions`、`POST /api/rbqm/site-exceedances`、`GET /api/rbqm/study-candidates`、`POST /api/rbqm/study-candidates/{id}/confirm` | 关闭须处于 `Effectiveness_Check` 且三项闭环证据齐备；重复越界 ≥2 次仅生 1 条待确认候选；确认不新增研究级 QTL | `backend/src/rbqm/service.py`、`backend/src/rbqm/study_candidate.py` |
| 监查复盘与研究级缺口汇总 | `/review`（`/reviews`）；`GET /api/rbqm/review-summary`、`GET /api/rbqm/reviews`、`GET /api/rbqm/reviews/{id}`、`GET /api/rbqm/reviews/{id}/export` | 只读，不含自动根因推断或中心评分；`format=markdown` 返回 **JSON 包装内含 `markdown` 字段**；严格字面量参数校验（422） | `backend/src/rbqm/review_pack.py`、`backend/src/rbqm/review_summary.py` |
| CAPA 闭环证据看板与行内展开 | `/capa/evidence`；`GET /api/rbqm/capa/evidence-readiness` | 只读不自动关闭；客观三缺口支持多选交集，非缺口态仅单选，重复或越界返回 422；行内展开关联 CAPA/任务（不含 PR #68 任务状态） | `backend/src/rbqm/capa_evidence.py`、`frontend/src/components/CapaEvidenceBoard.tsx` |
| 两套阈值跨源差异清单与续审链接 | `/thresholds`、`/thresholds/audit-checklist`、`/?auditReview=1&...`；`GET /api/rbqm/risks/{id}/threshold-sources`、`GET /api/rbqm/threshold-sources/audit-checklist[/export]` | 物理分离、不合并、不自动择一；单位按原文字面比较；支持同研究同版本深链、JSON/`text/markdown` 导出与来源版本校验续审链接 | `backend/src/threshold_sources.py`、`frontend/src/thresholdSources/thresholdSourceAudit.ts` |
| 资源约束合成阈值寻优与跨预算简报 | `/resource-optimizer`；`GET /api/rbqm/resource-optimizer`、`GET /api/rbqm/resource-optimizer/budget-brief` | 固定合成基准 `SYN-STUDY-OPT-001`（`seed=42`）；6×3 精确对照 + 底线硬约束；最多 80 档；前端支持下载失败显式重试与陈旧竞态丢弃 | `backend/src/rbqm/resource_optimizer.py`、`backend/src/rbqm/budget_brief.py`、`frontend/src/components/BudgetBriefPanel.tsx` |

---

## 9. `main@3454aa5b` 关键演进里程碑（PR #3–#66 摘要）

- **基线建立（PR #3–#18）**：CtQ 提取审批回滚（#3）、RBQM 研究/中心级闭环（#6）、百分比逾期签署判断（#9）、黑盒验收与 Pages CI 门禁（#10/#11）、历史阈值版本绑定（#14）、合成标识（#16）、`checkApprovedMetric` 失败关闭补强（#17）、重复越界研究级候选（#18）。
- **只读复盘与受控试用边界（PR #24–#33）**：单条复盘包（#24）、两套阈值只读并列（#25）、受控只读试用进程与 8611 安装回滚守卫（#26–#29）、四栏 RCA 证据链与 6 类客观缺口（#31）、复盘多研究/多中心 OR 筛选与导出（#33）。
- **P0/P1 深度能力扩展（PR #35–#66）**：CtQ 版本影响预演（#35）、资源约束阈值寻优（#36）、研究级复盘汇总看板（#38）、固定 3 条授权百分比规则扩展（#42）、复盘 Markdown 导出（#43）、跨源阈值差异核对清单（#44）、CtQ 计划归档与打印（#46）、CAPA 闭环证据看板（#48）、跨预算档位简报（#50）、简报下载失败重试（#54）、CAPA 多缺口交集一致（#55）、跨源同研究同版本深链（#56）、CAPA 多选限客观缺口（#58）、简报陈旧竞态丢弃（#60）、跨源清单 Markdown 导出（#62）、可分享跨源续审链接（#64）、CAPA 行内闭环证据展开（#66）。
