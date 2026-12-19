# qitong/RBM 功能与 API 概览

核对时间：2026-11-25 09:56（Asia/Shanghai）。基线是 GitHub `main` `dc08665`（2026-11-24T14:35:42Z，合并 PR #11）。PR #3、PR #5、PR #6、PR #7、PR #9、PR #10、PR #11 都已合并。本文记录合成演示的发布条件。它不是临床系统，也不是监管符合性说明。

## 一眼摘要

一句话：质量负责人在合成数据上查看中心和研究级风险，用虚构方案生成监测规则候选，人工批准后，标准差类规则才会改预警用的预设。虚构研究的一条逾期签署比例会按已批准的百分比界限判断。

输入 → 输出：打开 Pages 得到合成前端演示。只读 HTTP 要本机另启 FastAPI。`/ctq-plan` 接受虚构方案文本，给出未生效候选；批准后得到一版本机监测计划。研究级和中心级风险可以按证据从发现走到关闭。

验收与边界：Pages 只发布合成前端，而且只在名为 CI 的工作流对当时的 `main` 完成一次 push、并且 backend 与 frontend 两个作业都成功之后。失败、取消、跳过、没有作业，或这个提交已经不再是 `main`，都不会发布。部署工作流本身不跑测试。PR 上的检查不发布。手动触发也要先通过同一道校验。全部是合成或模拟数据。这不是临床发布。回滚是还原该合并提交；还原出来的新提交仍要自己的 main CI 全部成功，Pages 才会回到上一版前端。

## 产品速览

`main` 上现在有两条合成流程。

第一条是风险演示。打开风险、任务、CAPA、审计、阈值和中心对比。研究级 QTL 管全研究的合成容忍限，中心级 KRI 管单个合成中心。关闭前必须有根因、责任人和有效性复核；缺任何一项时状态不变，并返回错误。默认情况下，这套风险接口失败不会改读静态 JSON。只有显式打开 `VITE_RBQM_STATIC_FALLBACK=1` 时，才使用带 `fallbackActive: true` 的离线合成文件。

第二条是监测计划。虚构方案文本 → 提取候选 → 人工批准或驳回 → 本机文件保存版本 → 标准差类已批准规则写入预警用的预设。成功时候选保持未生效。提取失败应返回错误，不应悄悄换成静态示例。回滚把生效指针移回上一已批准版本。百分比规则保留自己的单位，不会写成标准差。阈值页对虚构研究 `SYN-FICTION-MIST-001` 的候选 `KRI-01` 使用单独判断。方案里的建议值是预警 4、行动 9，审批人可以写成别的数；页面用的是实际批准下来的界限，不是把 4 和 9 当成固定生效值。合成观察值是 9，单位是百分比；等于当时批准的界限即算越界。计划读失败、单位不对、研究编号不对或没有数值时只显示失败。`checkApprovedMetric` 仍会取绝对值且不校验单位，页面不调用它，它不是这条百分比规则的安全入口。预警页对单位为 SD 的合成风险使用标准差预设；单位不是 SD 时，严重程度来自该合成风险自己带的级别，不是来自那条百分比界限。

CtQ 计划文件和 RBQM 阈值版本是两套存储，本概览不把它们当成已经合并。

旧复核里的三处问题已经在合并前的 PR #3 里修好：百分比不再当成标准差预设、批准后判断会随版本更新、浏览器里缺了的类别会按已批准的标准差规则补回。这三处不再写成未完成。上述那一条逾期签署比例已经接到阈值页。

## 入口与运行状态

页面入口：`/dashboard`、`/alerts`、`/thresholds`、`/resource-optimizer`、`/sites/:siteId`、`/benchmark`、`/correlation`、`/investigators`、`/forecast/:siteId`、`/capa`、`/tasks`、`/subjects`、`/data-quality`、`/risk-forecast`、`/audit`、`/reports`、`/ctq-plan`、`/review`。

本机另行启动 FastAPI 后，才有模拟读取接口，例如 `/api/health`、`/api/sites`、`/api/benchmark`、`/api/correlation`、`/api/investigators`、`/api/capa`。GitHub Pages 只托管构建后的前端。Agent 不能凭 Pages 链接调用这些 HTTP 接口。

监测计划接口同样只在本机 FastAPI 上：`POST /api/ctq/extract`、`POST /api/ctq/drafts/{id}/approve`、`POST /api/ctq/drafts/{id}/reject`、`POST /api/ctq/active/rollback`、`GET /api/ctq/active`、`GET /api/ctq/versions`、`GET /api/ctq/versions/{versionId}/export`。approve 和 rollback 是无鉴权的演示写操作。请求里的批准人只是填写的字段，不是身份认证。候选不会自动生效。归档导出只读，不写回计划文件。

风险闭环接口也只在本机 FastAPI 上，包括 `/api/rbqm/study`、`/api/rbqm/risks`、风险状态迁移、任务、行动、CAPA、审计、阈值版本、中心对比，以及只读单条合成复盘（`GET /api/rbqm/reviews`、`GET /api/rbqm/reviews/{id}`、`GET /api/rbqm/reviews/{id}/export`）与研究级合成复盘汇总看板接口（`GET /api/rbqm/review-summary`）。同一合成中心、同一指标反复越过中心级行动界限时，`POST /api/rbqm/site-exceedances` 只生成一条待人确认的研究级候选；`GET /api/rbqm/study-candidates` 在确认前让已确认列表保持为空。`POST /api/rbqm/study-candidates/{id}/confirm` 只确认这条候选，不新增研究级 QTL。这些写操作同样没有登录。Pages 不提供这些 HTTP 入口。

较老的演示读取在后端不可用时仍可能改读包进前端的静态 JSON。`/api/ctq/*` 和 `/api/rbqm/*` 不在这条静默回退里。

本地桌面克隆有未提交文件，不作为开发或文档事实来源。

CI：`pull_request` 和 push `main` 都跑后端 pytest，以及前端的安装、tsc、vitest 和 `npm run build`。其中 `npm run blackbox` 会启动本机 API，从公开的 `/api/ctq/active` 和阈值页卡片核对合成逾期签署比例。没有检查结果不是通过。GitHub Pages 不再跟着 push 同时启动。它等到这次 CI 结束，核对工作流结论和每一个作业都是成功，并且提交仍等于当时的 `main`，才构建并发布合成前端。手动触发走同一道核对。

已部署：https://qitong.github.io/RBM/ 对应 `main` `dc08665`，环境 `github-pages`，部署成功于 2026-11-24T14:37:49Z。它是合成前端演示，没有 FastAPI，不是临床监测上线。阈值页上的百分比卡片在 Pages 读不到已批准计划，因此只显示无法判断，不会在站点上给出等级。

## 鉴权与数据边界

无鉴权。Pages 上的前端演示是公开的。FastAPI 只在本机启动后可访问，同样没有登录或令牌。批准请求中的姓名字段不是可靠身份认证。

仓库使用模拟数据和带虚构研究编号的合成文本，不是真实试验数据。真实方案正文、受试者资料、桌面未提交文件和外部模型都不进入这条链路。Claude 提取技能没有迁入。

## Agent 可用能力卡

### 读取合成风险页

用途：查看演示用的中心风险、研究级信号、预警、任务、CAPA 和审计。调用入口：Pages 或本地前端的页面路由。只读 HTTP 只有本机启动 FastAPI 后才存在。最小输入：无。主要输出：页面；本机后端可用时还有合成 JSON。失败状态：风险接口失败时显示错误，不改读静态 JSON，除非显式打开离线合成回退。权限或前提：无鉴权。证据：`main` 的 `backend/src/api/rbqm_routes.py` 与只构建前端的 Pages 工作流。这些数据不是已批准的真实监测规则。

### 从虚构方案得到候选

用途：把完全虚构的方案文本拆成关键数据、CtQ、KRI、QTL 候选。调用入口：`/ctq-plan`，以及本机 FastAPI 的 `POST /api/ctq/extract`。最小输入：含虚构研究编号的合成纯文本。主要输出：未批准草稿和来源摘录。失败状态：格式不对时返回错误码，不返回静态计划。权限或前提：无鉴权。证据：`backend/src/api/ctq_routes.py`。Pages 上没有这个 HTTP 入口。

### 批准后读取生效计划

用途：人工批准后读取当前版本，或回滚到上一版。调用入口：approve、rollback、`GET /api/ctq/active`。最小输入：草稿号、批准人和每条候选的接受与否。主要输出：版本号和已接受规则。失败状态：没有上一版时回滚失败，生效指针不变。权限或前提：必须有单独的人工批准动作。批准人字段没有身份校验。证据：已合并的 PR #3 和 PR #9。标准差类规则会改预设。百分比判断只覆盖那一条合成逾期签署比例，而且要本机 FastAPI 读到已批准计划；Pages 上没有这些 HTTP 接口。`checkApprovedMetric` 不是这条规则的安全入口。

### 归档已批准的合成监测计划

用途：为一条已批准的 `SYN-*` CtQ 监测计划版本导出只读 JSON 与 Markdown，并在 `/ctq-plan` 打开同一份内容的只读打印视图。调用入口：`GET /api/ctq/versions/{versionId}/export`，可选字面量 `format=json` 或 `format=markdown`，以及可选且必须匹配该版本的 `studyCode`。主要输出：当前生效与历史已批准谱系、批准人、明确采纳、明确驳回、部分请求中的未决定，以及缺少决定表的历史未记录、原始 `SD` 与 `百分比`/`%` 单位、是否写入 SD 预设、含回滚原因和关联版本的审批事件、UTC 导出时间。`format=json` 仍返回 JSON 文档；`format=markdown` 的正文是 Markdown，`Content-Type` 为 `text/markdown`。失败状态：草稿、不存在的版本、非 `SYN-*`、研究不匹配、未知、重复或百分号编码查询返回 HTTP 422，不回退到别的版本。权限或前提：无鉴权，只读，不写回 CtQ 计划文件或 RBQM 阈值存储。证据：`backend/src/ctq/archive.py` 与 `frontend/src/ctq/CtqPlanArchive.tsx`。

### 反复越界生成一条待确认研究级候选

用途：同一合成中心、同一指标越过中心级行动界限至少两次时，只保留一条待人确认的研究级候选。调用入口：本机 `POST /api/rbqm/site-exceedances`、`GET /api/rbqm/study-candidates`、`POST /api/rbqm/study-candidates/{id}/confirm`。最小输入：合成研究 `SYN-STUDY-001`、合成中心、已有中心级指标和观察值。主要输出：待确认候选；确认后进入已确认列表。失败状态：单次越界、预警未到行动界限、破盲行或指标没有中心级界限时不生成。人不确认时已确认列表为空，研究级 QTL 不增加。权限或前提：无鉴权，只接受合成编号。证据：`backend/src/rbqm/study_candidate.py`。这条候选不写入 CtQ 计划，也不改百分比判断。Pages 上没有这个入口。

### 按证据关闭一条合成风险

用途：把一条合成风险从发现走到关闭。调用入口：本机 `POST /api/rbqm/risks/{id}/transitions`。最小输入：目标状态、操作者，以及该步要求的根因、责任人或有效性复核。主要输出：新状态和审计记录。失败状态：缺证据时返回错误，状态保持不变。权限或前提：无鉴权，数据必须是合成的。证据：已合并的 PR #6，`docs/RBQM_STUDY_AND_SITE_STRATEGIES.md`。

### 资源约束下的只读合成阈值寻优演示

用途：在合成规划基准 `SYN-STUDY-OPT-001`（`seed=42`）上，按「最大可复核信号条数」预算评估 6 项合成指标的离散阈值档位组合，同屏对照固定全中档基线、贪婪基线、确定性局部搜索与 6×3（`3^6 = 729` 组）小规模精确穷举基准，并保留安全/知情同意/研究级 QTL 底线指标禁降宽档硬约束。调用入口：`/resource-optimizer`，以及本机 FastAPI 的 `GET /api/rbqm/resource-optimizer`。最小输入：`studyId=SYN-STUDY-OPT-001` 与正整数 `maxSignals`。主要输出：可行性诊断、各方案占用信号条数、加权风险覆盖得分、局部搜索改进路径与未覆盖风险清单。失败状态：非 `SYN-*` 或未注册基准、非正整数或超限预算返回 HTTP 422；低于保底预算返回 `feasible=false` 且不伪造推荐组合；默认后端不可用时失败关闭，仅在显式开启 `VITE_RBQM_STATIC_FALLBACK=1` 时走前端同口径只读静态合成评估。权限或前提：无鉴权，纯只读商务规划演示，不声称临床或监管最优，不写回也不合并 CtQ 计划存储与 RBQM 阈值版本存储。证据：`backend/src/rbqm/resource_optimizer.py`。

### 合成资源寻优跨预算档位对照与只读简报

用途：在同一只读单预算引擎上，对照若干整数「最大可复核信号条数」档位，展示相邻档位的加权风险覆盖增益、局部搜索相对 6×3 精确穷举的差距，以及低于保底硬约束时的「预算不可行」说明，并导出 JSON 或 Markdown 简报。调用入口：`/resource-optimizer` 上的对照表，以及 `GET /api/rbqm/resource-optimizer/budget-brief`。最小输入：省略预算参数时使用四个已登记预设档位；也可传严格递增的 `budgets`，或同时给出 `minBudget`、`maxBudget` 与可选 `step`。`format` 为字面量 `json`（默认）或 `markdown`。主要输出：每一档的 `evaluation` 与单预算接口逐档结果一致，外加可行性、冲突硬约束、相邻增益和精确差距。失败状态：非 `SYN-STUDY-OPT-001`、非法整数、逆序区间、步长对不齐上界、超过 80 档、重复或百分号编码参数返回 HTTP 422，不伪造可行解。权限或前提：无鉴权，纯只读，不写回 CtQ 或 RBQM 存储；默认后端不可用时失败关闭，仅在显式开启 `VITE_RBQM_STATIC_FALLBACK=1` 时走同口径静态简报。证据：`backend/src/rbqm/budget_brief.py`。

### 研究级合成复盘汇总看板与未闭环 RCA 证据缺口清单

用途：按全部或单个已知 `SYN-*` 合成研究只读聚合合成风险与待确认研究级候选（`pending_confirmation`，与单条筛选导出同口径，不含已确认候选）的可打开复盘总数、四栏证据完备（0 缺口）数、待补齐证据缺口主体数、历史阈值无法溯源数、固定 6 类 RCA 证据缺口分布、按合成中心与研究级范围的纯客观计数分布，以及未闭环缺口清单与不可打开记录隔离提示，并支持点击缺口类别精准联动筛选、点击主体穿透打开并定位单条四栏复盘详情，以及一键导出结构化缺口清单 JSON。调用入口：`/review`，以及本机 FastAPI 的 `GET /api/rbqm/review-summary`（仅可选单值已知 `SYN-*` `studyId`）和 `GET /api/rbqm/reviews`（互异多值 `studyId` / `siteId` 的 OR 筛选）。最小输入：无（或单个已知 `SYN-*` 研究编号）。主要输出：只读汇总看板、联动穿透视图与带合成声明水印的结构化缺口清单 JSON。失败状态：`GET /api/rbqm/review-summary` 仅接受可选单值已知 `SYN-*` `studyId`，任何重复 `studyId`（同值或异值）、空白、未知研究号或未知参数均返回 HTTP 422。`GET /api/rbqm/reviews` 保留 PR #33 互异多 `studyId` / `siteId`（限干净 `SYN-*`，重复键或逗号分隔）OR 筛选并返回 HTTP 200；重复同值 `studyId` / `siteId`、任何重复 `hasEvidenceGap` / `evidenceGapCode`、空值、首尾空白、非 `SYN-*` 参数及未知参数一律返回 HTTP 422。`hasEvidenceGap` 只接受字面量 `true` 或 `false`，`yes`、`1`、`on` 等隐式布尔写法同样返回 HTTP 422。默认模式下后端报错严格失败关闭，仅在显式设置 `VITE_RBQM_STATIC_FALLBACK=1` 时启用同口径离线静态汇总。权限或前提：无鉴权，纯只读合成复盘汇总演示，不含自动根因推断或中心质量评分排名，不写回任何状态或阈值，CtQ 监测计划存储与 RBQM 阈值版本存储保持物理分离。证据：`backend/src/rbqm/review_summary.py` 与 `frontend/src/components/ReviewSummaryBoard.tsx`。

## 主要分支

`main`：`dc08665`，默认分支。Pages 会发布这个分支上通过上述 CI 的合成前端。PR #3（合成 CtQ 前序）、PR #5（上一版能力概览）、PR #6（研究级与中心级风险闭环）、PR #7（能力概览更正）、PR #9（一条合成百分比判断）、PR #10（黑盒与 main 检查）和 PR #11（Pages 只在同一次 main CI 成功后发布）都已合并。

逻辑分支：模拟读取成功；模拟读取失败后，仅旧演示接口可能静态回退；候选未批准；人工批准后，已接受的规则都写入本机版本，只有标准差规则更新预警预设；虚构研究的一条百分比逾期签署比例按实际批准界限给出正常、预警或行动；计划读失败时该条不给等级；回滚；风险在缺证据时不能关闭；同一中心同一指标反复越界生成一条待确认研究级候选，未确认时不进入已确认列表，也不新增研究级 QTL。

## 限制与下一步

阈值版本同屏还不是已交付功能。同一合成中心、同一指标反复越界时，会生成一条待人确认的研究级候选；人不确认时，已确认的研究级列表不变，也不会自动出现研究级 QTL 信号。单次越界不生成。真实方案提取仍不可用。`checkApprovedMetric` 不在本次交付的安全边界内。
