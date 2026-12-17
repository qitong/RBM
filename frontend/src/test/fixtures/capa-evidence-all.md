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
- studyFilter: ALL
- readinessFilter: ALL

## 汇总计数
- openRiskCount: 6
- readyForHumanCloseCount: 0
- missingRootCauseCount: 6
- missingOwnerCapaCount: 6
- missingEffectivenessCount: 6
- multiGapCount: 6
- linkedActionCount: 0
- linkedTaskCount: 0
- matchedCount: 6

## 就绪分类
- category: code=ready_for_human_close · label=三项闭环证据齐备待人工复核关闭 · riskCount=0 · riskIds=
- category: code=missing_root_cause · label=缺人工根因 · riskCount=6 · riskIds=RSK-KRI-01, RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001, RSK-KRI-WRONG-STUDY
- category: code=missing_owner_capa · label=缺责任人/CAPA · riskCount=6 · riskIds=RSK-KRI-01, RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001, RSK-KRI-WRONG-STUDY
- category: code=missing_effectiveness · label=缺有效性验证 · riskCount=6 · riskIds=RSK-KRI-01, RSK-KRI-101, RSK-KRI-105, RSK-KRI-MISSING, RSK-QTL-001, RSK-KRI-WRONG-STUDY

## 闭环待办清单
### RSK-KRI-01
- riskId: RSK-KRI-01
- studyId: SYN-FICTION-MIST-001
- siteId: SYN-SITE-101
- status: Detected
- title: 逾期签署比例
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true
### RSK-KRI-101
- riskId: RSK-KRI-101
- studyId: SYN-STUDY-001
- siteId: SYN-SITE-101
- status: Detected
- title: 知情同意签署合规性
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true
### RSK-KRI-105
- riskId: RSK-KRI-105
- studyId: SYN-STUDY-001
- siteId: SYN-SITE-105
- status: Detected
- title: 知情同意低报信号
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true
### RSK-KRI-MISSING
- riskId: RSK-KRI-MISSING
- studyId: SYN-STUDY-001
- siteId: SYN-SITE-401
- status: Detected
- title: 版本缺失的合成信号
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true
### RSK-QTL-001
- riskId: RSK-QTL-001
- studyId: SYN-STUDY-001
- siteId: null
- status: Detected
- title: 重要方案偏离比例
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true
### RSK-KRI-WRONG-STUDY
- riskId: RSK-KRI-WRONG-STUDY
- studyId: SYN-STUDY-002
- siteId: SYN-SITE-402
- status: Detected
- title: 研究号不符的合成信号
- missingCloseFields: rootCause, assignee, effectivenessNote
- readinessCodes: missing_root_cause, missing_owner_capa, missing_effectiveness
- capaIds: none
- taskIds: none
- humanCloseRequired: true

## 人工决定
- decision: 关闭、根因与责任分派保留人工决定。本清单只读，不自动关闭，不自动补根因，不对中心打分。
