# 完全合成 CAPA 闭环待办清单归档（SYN-* 演示数据，非真实临床或患者记录，不含自动关闭、自动根因推断或中心质量评分）

## 归档元数据
- isSynthetic: true
- readOnly: true
- autoCloseDisabled: true
- autoInferenceDisabled: true
- siteScoringDisabled: true
- humanDecisionRetained: true
- exportedAt: 2026-12-17T03:00:00Z
- generatedAt: 2026-11-18T03:00:00Z
- studyFilter: SYN-STUDY-001
- readinessFilter: close_allowed

## 汇总计数
- openRiskCount: 4
- evidenceCompleteCount: 0
- closeAllowedCount: 0
- missingRootCauseCount: 4
- missingOwnerCapaCount: 4
- missingEffectivenessCount: 4
- multiGapCount: 4
- linkedActionCount: 0
- linkedTaskCount: 0
- matchedCount: 0

## 就绪分类
- category: code=evidence_complete · label=三项闭环证据齐备 · detail=rootCause、assignee、effectivenessNote 均已录入。这不表示当前状态允许关闭。 · riskCount=0 · riskIds=
- category: code=close_allowed · label=当前状态允许人工关闭 · detail=关闭字段已齐，且当前状态按既有门禁可以进入 Closed。仍须人工决定。 · riskCount=0 · riskIds=
- category: code=missing_root_cause · label=缺人工根因 · detail=关闭门禁要求的 rootCause 未录入。 · riskCount=4 · riskIds=RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001
- category: code=missing_owner_capa · label=缺责任人/CAPA · detail=关闭门禁要求的 assignee 未录入。 · riskCount=4 · riskIds=RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001
- category: code=missing_effectiveness · label=缺有效性验证 · detail=关闭门禁要求的 effectivenessNote 未录入。 · riskCount=4 · riskIds=RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001

## 闭环待办清单
- itemCount: 0

## 人工决定
- decision: 关闭、根因与责任分派保留人工决定。本清单只读，不自动关闭，不自动补根因，不对中心打分。
