import { ApiError, apiSendStrict } from '../api/client'
import { checkOutlier, type OutlierLevel } from '../utils/thresholdUtils'
import {
  OVERDUE_CONSENT_CANDIDATE,
  PERCENT_UNIT,
  judgeOverdueConsentRate,
} from './judgeOverdueConsent'
import { SYNTHETIC_OVERDUE_CONSENT } from './syntheticOverdueConsent'

export const BLOCKING_PREVIEW_LABEL = '无法对比（单位或研究不匹配）'
export const SYNTHETIC_PREVIEW_BANNER =
  '完全合成数据（SYN-*）只读版本影响预演 · 预演不自动生效（不自动批准或回滚）'
export const OVERDUE_CONSENT_METRIC = 'overdue_consent_rate'

/** Fully fictional SD sample protocol for /ctq-plan SD preview verification. No new % rules. */
export const SYNTHETIC_SD_PROTOCOL = `研究编号：SYN-FICTION-SD-001
研究名称：虚构木槿茶饮用记录完整性演练（非真实临床试验）
版本：0.0-synth-sd

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
`

const RBM_CATEGORIES = new Set([
  'INFORMED CONSENT',
  'INCLUSION EXCLUSION',
  'INVESTIGATIONAL PRODUCT',
  'SAFETY REPORTING',
  'PROCEDURES TESTS',
  'VISIT SCHEDULE',
  'CCMEDS',
  'OTHER',
])

const SYN_ID_RE = /^SYN-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
const PERCENT_UNIT_TOKENS = new Set(['%', '百分比'])
const PERCENT_TITLES = new Set(['逾期签署比例', '逾期同意率'])

export type PreviewGradeLevel = OutlierLevel
export type PreviewMigrationDirection = 'escalated' | 'deescalated' | 'unchanged'
export type SupportedPreviewUnit = '%' | 'SD'

const LEVEL_RANK: Record<PreviewGradeLevel, number> = {
  normal: 0,
  warning: 1,
  action: 2,
}

export const PREVIEW_LEVEL_LABEL: Record<PreviewGradeLevel, string> = {
  normal: '正常',
  warning: '预警',
  action: '行动',
}

export const PREVIEW_DIRECTION_LABEL: Record<PreviewMigrationDirection, string> = {
  escalated: '收紧升级',
  deescalated: '放宽降级',
  unchanged: '不变',
}

export interface PreviewRuleInput {
  candidateId?: string | null
  kind?: string | null
  metric?: string | null
  title?: string | null
  rbmCategoryId?: string | null
  warningThreshold?: number | null
  actionThreshold?: number | null
  unit?: string | null
}

export interface PreviewVersionInput {
  versionId?: string | null
  label?: string | null
  status?: string | null
  studyId?: string | null
  studyCode?: string | null
  rules?: PreviewRuleInput[]
  legacyThresholdMap?: Array<PreviewRuleInput & { source?: string }>
}

export interface PreviewObservationInput {
  siteId?: string | null
  siteName?: string | null
  studyId?: string | null
  candidateId?: string | null
  metric?: string | null
  value?: number | null
  unit?: string | null
}

export interface DraftDecisionPreviewInput {
  candidateId: string
  accept: boolean
  warningThreshold: number | null
  actionThreshold: number | null
  unit?: string | null
}

export interface CtqVersionPreviewRequest {
  scenarioId?: string
  studyId?: string | null
  baseVersionId?: string
  targetVersionId?: string
  targetDraftId?: string
  draftDecisions?: DraftDecisionPreviewInput[]
  baseVersion?: PreviewVersionInput
  targetVersion?: PreviewVersionInput
  observations?: PreviewObservationInput[]
}

export interface PreviewBoundsView {
  warningThreshold: number
  actionThreshold: number
  unit: SupportedPreviewUnit
  formattedWarning: string
  formattedAction: string
}

export interface PreviewSiteImpact {
  siteId: string
  siteName: string
  studyId: string
  value: number
  unit: SupportedPreviewUnit
  formattedValue: string
  baseLevel: PreviewGradeLevel
  baseLevelLabel: string
  targetLevel: PreviewGradeLevel
  targetLevelLabel: string
  changed: boolean
  direction: PreviewMigrationDirection
  directionLabel: string
  transitionLabel: string
}

export interface PreviewRuleComparison {
  candidateId: string
  metric: string
  title: string
  rbmCategoryId: string
  unit: SupportedPreviewUnit
  baseBounds: PreviewBoundsView
  targetBounds: PreviewBoundsView
  siteImpacts: PreviewSiteImpact[]
  summary: {
    totalSites: number
    changedSites: number
    escalatedSites: number
    deescalatedSites: number
    unchangedSites: number
    baseCounts: Record<PreviewGradeLevel, number>
    targetCounts: Record<PreviewGradeLevel, number>
  }
}

export interface CtqVersionPreviewResult {
  ok: true
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoApplied: false
  comparable: true
  banner: string
  disclaimer: string
  studyId: string
  baseVersion: {
    versionId: string
    label: string
    status: string
    studyId: string
  }
  targetVersion: {
    versionId: string
    label: string
    status: string
    studyId: string
  }
  ruleComparisons: PreviewRuleComparison[]
  overallSummary: {
    totalRules: number
    totalSiteEvaluations: number
    changedEvaluations: number
    escalatedEvaluations: number
    deescalatedEvaluations: number
    unchangedEvaluations: number
  }
}

export type CtqVersionPreviewOutcome =
  | { ok: true; data: CtqVersionPreviewResult }
  | {
      ok: false
      kind: 'blocked'
      blockingLabel: typeof BLOCKING_PREVIEW_LABEL
      code: string
      message: string
    }
  | {
      ok: false
      kind: 'network'
      message: string
    }

function isSynId(value: unknown): value is string {
  return typeof value === 'string' && SYN_ID_RE.test(value.trim())
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function blocked(code: string, detail: string): CtqVersionPreviewOutcome {
  return {
    ok: false,
    kind: 'blocked',
    blockingLabel: BLOCKING_PREVIEW_LABEL,
    code,
    message: `${BLOCKING_PREVIEW_LABEL}：${detail}`,
  }
}

export function formatPreviewBound(value: number, unit: SupportedPreviewUnit): string {
  const numText = Number.isInteger(value) ? String(value) : String(value)
  return unit === '%' ? `${numText}%` : `${numText} SD`
}

export function formatPreviewObservation(value: number, unit: SupportedPreviewUnit): string {
  const numText = Number.isInteger(value) ? value.toFixed(1) : String(value)
  return unit === '%' ? `${numText}%` : `${numText} SD`
}

/**
 * Grade a single synthetic observation using the exact same entry points as main:
 * - Percentage rule (KRI-01 / overdue_consent_rate) -> judgeOverdueConsentRate
 * - SD rule -> checkOutlier (bidirectional |value| >= threshold)
 * Never calls ThresholdContext.checkApprovedMetric.
 */
export function gradePreviewObservation(
  value: number,
  rule: {
    candidateId: string
    metric: string
    rbmCategoryId: string
    unit: SupportedPreviewUnit
    warningThreshold: number
    actionThreshold: number
  },
  studyId: string,
): { ok: true; level: PreviewGradeLevel } | { ok: false; code: string } {
  if (!isFiniteNumber(value)) {
    return { ok: false, code: 'INVALID_VALUE' }
  }
  if (
    !isFiniteNumber(rule.warningThreshold)
    || !isFiniteNumber(rule.actionThreshold)
    || rule.warningThreshold < 0
    || rule.actionThreshold < 0
    || rule.warningThreshold >= rule.actionThreshold
  ) {
    return { ok: false, code: 'INVALID_BOUNDS' }
  }

  if (rule.unit === '%') {
    if (rule.candidateId !== OVERDUE_CONSENT_CANDIDATE || rule.metric !== OVERDUE_CONSENT_METRIC) {
      return { ok: false, code: 'UNSUPPORTED_PERCENT_RULE' }
    }
    const judged = judgeOverdueConsentRate(
      value,
      {
        candidateId: rule.candidateId,
        unit: PERCENT_UNIT,
        warningThreshold: rule.warningThreshold,
        actionThreshold: rule.actionThreshold,
      },
      studyId,
    )
    if (!judged.ok) return { ok: false, code: judged.code }
    return { ok: true, level: judged.level }
  }

  if (rule.unit === 'SD') {
    if (rule.candidateId === OVERDUE_CONSENT_CANDIDATE || rule.metric === OVERDUE_CONSENT_METRIC) {
      return { ok: false, code: 'UNIT_MISMATCH' }
    }
    if (!RBM_CATEGORIES.has(rule.rbmCategoryId)) {
      return { ok: false, code: 'UNKNOWN_CATEGORY' }
    }
    return {
      ok: true,
      level: checkOutlier(value, {
        warningThreshold: rule.warningThreshold,
        actionThreshold: rule.actionThreshold,
      }),
    }
  }

  return { ok: false, code: 'WRONG_UNIT' }
}

interface ValidatedLocalRule {
  candidateId: string
  metric: string
  title: string
  rbmCategoryId: string
  warningThreshold: number
  actionThreshold: number
  unit: SupportedPreviewUnit
}

function validateRuleList(
  rules: PreviewRuleInput[] | undefined,
  studyId: string,
  roleLabel: string,
): { ok: true; byId: Map<string, ValidatedLocalRule> } | CtqVersionPreviewOutcome {
  if (!Array.isArray(rules) || rules.length === 0) {
    return blocked('EMPTY_RULES', `${roleLabel}没有可对比的 KRI 规则`)
  }
  const byId = new Map<string, ValidatedLocalRule>()
  const categories = new Set<string>()

  for (const item of rules) {
    if (!item || typeof item !== 'object') {
      return blocked('INVALID_RULE', `${roleLabel}包含格式无效的规则`)
    }
    if (item.kind && item.kind !== 'kri') {
      continue
    }
    const candidateId = typeof item.candidateId === 'string' ? item.candidateId.trim() : ''
    if (!candidateId) {
      return blocked('MISSING_CANDIDATE_ID', `${roleLabel}规则缺少候选编号`)
    }
    if (byId.has(candidateId)) {
      return blocked('DUPLICATE_RULE', `${roleLabel}重复包含规则 ${candidateId}`)
    }
    const rawUnit = typeof item.unit === 'string' ? item.unit.trim() : ''
    if (!rawUnit) {
      return blocked('MISSING_UNIT', `${roleLabel}规则 ${candidateId} 缺少单位`)
    }
    const rawMetric = typeof item.metric === 'string' && item.metric.trim() ? item.metric.trim() : null
    const rawTitle = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : candidateId
    const rawCategory =
      typeof item.rbmCategoryId === 'string' && item.rbmCategoryId.trim() ? item.rbmCategoryId.trim() : null

    const isPercentMetric =
      candidateId === OVERDUE_CONSENT_CANDIDATE
      || rawMetric === OVERDUE_CONSENT_METRIC
      || PERCENT_TITLES.has(rawTitle)

    let canonicalUnit: SupportedPreviewUnit
    let canonicalMetric: string
    let canonicalCategory: string
    let canonicalTitle: string

    if (isPercentMetric || PERCENT_UNIT_TOKENS.has(rawUnit) || rawUnit.toLowerCase() === 'percent') {
      if (candidateId !== OVERDUE_CONSENT_CANDIDATE) {
        return blocked('UNSUPPORTED_PERCENT_RULE', `拒绝未获批百分比或混用指标 ${candidateId}`)
      }
      if (rawMetric !== null && rawMetric !== OVERDUE_CONSENT_METRIC) {
        return blocked('METRIC_MISMATCH', `KRI-01 指标标识须为 ${OVERDUE_CONSENT_METRIC}`)
      }
      if (!PERCENT_UNIT_TOKENS.has(rawUnit)) {
        return blocked('UNIT_MISMATCH', `百分比指标 KRI-01 不能使用单位 ${rawUnit}`)
      }
      if (studyId !== SYNTHETIC_OVERDUE_CONSENT.studyCode) {
        return blocked('STUDY_MISMATCH', `百分比指标 KRI-01 仅适用于 ${SYNTHETIC_OVERDUE_CONSENT.studyCode}`)
      }
      if (rawCategory !== null && rawCategory !== 'INFORMED CONSENT') {
        return blocked('CATEGORY_MISMATCH', 'KRI-01 须对应 INFORMED CONSENT')
      }
      canonicalUnit = '%'
      canonicalMetric = OVERDUE_CONSENT_METRIC
      canonicalCategory = 'INFORMED CONSENT'
      canonicalTitle = rawTitle === candidateId ? '逾期签署比例' : rawTitle
    } else {
      if (rawUnit !== 'SD') {
        return blocked('UNIT_MISMATCH', `规则 ${candidateId} 单位 ${rawUnit} 不受支持`)
      }
      if (!rawCategory || !RBM_CATEGORIES.has(rawCategory)) {
        return blocked('UNKNOWN_CATEGORY', `SD 规则 ${candidateId} 缺少有效的既有阈值类别`)
      }
      canonicalUnit = 'SD'
      canonicalMetric = rawMetric ?? `sd_${rawCategory.toLowerCase().replace(/\s+/g, '_')}`
      canonicalCategory = rawCategory
      canonicalTitle = rawTitle
    }

    if (categories.has(canonicalCategory)) {
      return blocked('DUPLICATE_CATEGORY', `${roleLabel}重复定义类别 ${canonicalCategory}`)
    }
    categories.add(canonicalCategory)

    if (
      !isFiniteNumber(item.warningThreshold)
      || !isFiniteNumber(item.actionThreshold)
      || item.warningThreshold < 0
      || item.actionThreshold < 0
      || item.warningThreshold >= item.actionThreshold
    ) {
      return blocked('INVALID_BOUNDS', `${roleLabel}规则 ${candidateId} 阈值界限非法`)
    }

    byId.set(candidateId, {
      candidateId,
      metric: canonicalMetric,
      title: canonicalTitle,
      rbmCategoryId: canonicalCategory,
      warningThreshold: item.warningThreshold,
      actionThreshold: item.actionThreshold,
      unit: canonicalUnit,
    })
  }

  if (byId.size === 0) {
    return blocked('EMPTY_RULES', `${roleLabel}没有可对比的 KRI 规则`)
  }
  return { ok: true, byId }
}

/** Deterministic pure preview computation using the exact same contract as the backend. */
export function computeCtqVersionPreview(input: {
  studyId?: string | null
  baseVersion: PreviewVersionInput
  targetVersion: PreviewVersionInput
  observations: PreviewObservationInput[]
}): CtqVersionPreviewOutcome {
  const baseStudyRaw = input.baseVersion?.studyId ?? input.baseVersion?.studyCode
  const targetStudyRaw = input.targetVersion?.studyId ?? input.targetVersion?.studyCode
  if (!isSynId(baseStudyRaw) || !isSynId(targetStudyRaw)) {
    return blocked('NON_SYNTHETIC_STUDY', '基线版本与目标版本必须使用 SYN-* 合成研究号')
  }
  const baseStudy = baseStudyRaw.trim()
  const targetStudy = targetStudyRaw.trim()
  if (baseStudy !== targetStudy) {
    return blocked('STUDY_MISMATCH', '基线版本与目标版本研究号不一致')
  }
  if (input.studyId !== undefined) {
    if (!isSynId(input.studyId) || input.studyId.trim() !== baseStudy) {
      return blocked('STUDY_MISMATCH', '请求研究号与版本研究号不一致或非 SYN-*')
    }
  }
  const studyId = baseStudy

  const baseVid = typeof input.baseVersion.versionId === 'string' ? input.baseVersion.versionId.trim() : ''
  const targetVid = typeof input.targetVersion.versionId === 'string' ? input.targetVersion.versionId.trim() : ''
  if (!baseVid || !targetVid) {
    return blocked('MISSING_VERSION_ID', '对比版本缺少版本编号')
  }

  const baseRawRules =
    input.baseVersion.rules && input.baseVersion.rules.length > 0
      ? input.baseVersion.rules
      : (input.baseVersion.legacyThresholdMap ?? [])
  const targetRawRules =
    input.targetVersion.rules && input.targetVersion.rules.length > 0
      ? input.targetVersion.rules
      : (input.targetVersion.legacyThresholdMap ?? [])

  const baseValidated = validateRuleList(baseRawRules, studyId, '基线版本')
  if (!('byId' in baseValidated)) return baseValidated
  const targetValidated = validateRuleList(targetRawRules, studyId, '目标版本')
  if (!('byId' in targetValidated)) return targetValidated

  if (baseValidated.byId.size !== targetValidated.byId.size) {
    return blocked('RULE_SET_MISMATCH', '基线版本与目标版本对比指标集合不一致')
  }

  const pairs: Array<{ base: ValidatedLocalRule; target: ValidatedLocalRule }> = []
  for (const [cid, baseRule] of baseValidated.byId.entries()) {
    const targetRule = targetValidated.byId.get(cid)
    if (!targetRule) {
      return blocked('RULE_SET_MISMATCH', `目标版本缺少指标 ${cid}`)
    }
    if (
      baseRule.unit !== targetRule.unit
      || baseRule.rbmCategoryId !== targetRule.rbmCategoryId
      || baseRule.metric !== targetRule.metric
    ) {
      return blocked('UNIT_MISMATCH', `指标 ${cid} 在新旧版本中的单位或类别不一致`)
    }
    pairs.push({ base: baseRule, target: targetRule })
  }

  if (!Array.isArray(input.observations) || input.observations.length === 0) {
    return blocked('EMPTY_OBSERVATIONS', '缺少 SYN-* 合成中心观测数据')
  }

  const obsByRule = new Map<string, Array<{ siteId: string; siteName: string; value: number }>>()
  const seenSites = new Map<string, Set<string>>()
  for (const cid of baseValidated.byId.keys()) {
    obsByRule.set(cid, [])
    seenSites.set(cid, new Set())
  }
  const singleRule = baseValidated.byId.size === 1 ? Array.from(baseValidated.byId.values())[0] : null

  for (const obs of input.observations) {
    if (!obs || typeof obs !== 'object' || !isSynId(obs.siteId)) {
      return blocked('NON_SYNTHETIC_SITE', '中心编号必须为 SYN-* 合成中心')
    }
    const siteId = obs.siteId.trim()
    if (obs.studyId !== undefined) {
      if (!isSynId(obs.studyId) || obs.studyId.trim() !== studyId) {
        return blocked('STUDY_MISMATCH', `中心 ${siteId} 研究号不匹配`)
      }
    }

    let rule: ValidatedLocalRule | undefined
    if (typeof obs.candidateId === 'string' && obs.candidateId.trim()) {
      rule = baseValidated.byId.get(obs.candidateId.trim())
      if (!rule) return blocked('UNKNOWN_OBSERVATION_RULE', `中心 ${siteId} 引用未知指标`)
    } else if (typeof obs.metric === 'string' && obs.metric.trim()) {
      rule = Array.from(baseValidated.byId.values()).find((item) => item.metric === obs.metric!.trim())
      if (!rule) return blocked('UNKNOWN_OBSERVATION_RULE', `中心 ${siteId} 指标无法匹配`)
    } else if (singleRule) {
      rule = singleRule
    } else {
      return blocked('AMBIGUOUS_OBSERVATION_RULE', `中心 ${siteId} 未指明对比指标`)
    }

    const rawObsUnit = typeof obs.unit === 'string' ? obs.unit.trim() : ''
    if (!rawObsUnit) {
      return blocked('MISSING_UNIT', `中心 ${siteId} 观测缺少单位`)
    }
    if (rule.unit === '%' && !PERCENT_UNIT_TOKENS.has(rawObsUnit)) {
      return blocked('UNIT_MISMATCH', `中心 ${siteId} 观测单位与百分比规则不匹配`)
    }
    if (rule.unit === 'SD' && rawObsUnit !== 'SD') {
      return blocked('UNIT_MISMATCH', `中心 ${siteId} 观测单位与 SD 规则不匹配`)
    }
    if (!isFiniteNumber(obs.value) || (rule.unit === '%' && obs.value < 0)) {
      return blocked('INVALID_OBSERVATION_VALUE', `中心 ${siteId} 观测数值无效`)
    }
    const used = seenSites.get(rule.candidateId)!
    if (used.has(siteId)) {
      return blocked('DUPLICATE_SITE_OBSERVATION', `中心 ${siteId} 重复出现`)
    }
    used.add(siteId)
    obsByRule.get(rule.candidateId)!.push({
      siteId,
      siteName: typeof obs.siteName === 'string' && obs.siteName.trim() ? obs.siteName.trim() : `合成中心 ${siteId}`,
      value: obs.value,
    })
  }

  const ruleComparisons: PreviewRuleComparison[] = []
  let totalEvals = 0
  let changedEvals = 0
  let escalatedEvals = 0
  let deescalatedEvals = 0
  let unchangedEvals = 0

  for (const { base, target } of pairs) {
    const obsList = obsByRule.get(base.candidateId) ?? []
    if (obsList.length === 0) {
      return blocked('MISSING_OBSERVATIONS', `指标 ${base.candidateId} 缺少合成中心观测`)
    }

    const siteImpacts: PreviewSiteImpact[] = []
    const baseCounts: Record<PreviewGradeLevel, number> = { normal: 0, warning: 0, action: 0 }
    const targetCounts: Record<PreviewGradeLevel, number> = { normal: 0, warning: 0, action: 0 }
    let ruleChanged = 0
    let ruleEscalated = 0
    let ruleDeescalated = 0
    let ruleUnchanged = 0

    for (const obs of obsList) {
      const baseGraded = gradePreviewObservation(obs.value, base, studyId)
      const targetGraded = gradePreviewObservation(obs.value, target, studyId)
      if (!baseGraded.ok || !targetGraded.ok) {
        return blocked('GRADE_FAILED', `中心 ${obs.siteId} 分级校验未通过`)
      }
      const baseLevel = baseGraded.level
      const targetLevel = targetGraded.level
      baseCounts[baseLevel] += 1
      targetCounts[targetLevel] += 1

      let changed = false
      let direction: PreviewMigrationDirection = 'unchanged'
      if (LEVEL_RANK[targetLevel] > LEVEL_RANK[baseLevel]) {
        changed = true
        direction = 'escalated'
        ruleChanged += 1
        ruleEscalated += 1
      } else if (LEVEL_RANK[targetLevel] < LEVEL_RANK[baseLevel]) {
        changed = true
        direction = 'deescalated'
        ruleChanged += 1
        ruleDeescalated += 1
      } else {
        ruleUnchanged += 1
      }

      const baseLevelLabel = PREVIEW_LEVEL_LABEL[baseLevel]
      const targetLevelLabel = PREVIEW_LEVEL_LABEL[targetLevel]
      siteImpacts.push({
        siteId: obs.siteId,
        siteName: obs.siteName,
        studyId,
        value: obs.value,
        unit: base.unit,
        formattedValue: formatPreviewObservation(obs.value, base.unit),
        baseLevel,
        baseLevelLabel,
        targetLevel,
        targetLevelLabel,
        changed,
        direction,
        directionLabel: PREVIEW_DIRECTION_LABEL[direction],
        transitionLabel: `${baseLevelLabel} -> ${targetLevelLabel}`,
      })
    }

    totalEvals += siteImpacts.length
    changedEvals += ruleChanged
    escalatedEvals += ruleEscalated
    deescalatedEvals += ruleDeescalated
    unchangedEvals += ruleUnchanged

    ruleComparisons.push({
      candidateId: base.candidateId,
      metric: base.metric,
      title: base.title,
      rbmCategoryId: base.rbmCategoryId,
      unit: base.unit,
      baseBounds: {
        warningThreshold: base.warningThreshold,
        actionThreshold: base.actionThreshold,
        unit: base.unit,
        formattedWarning: formatPreviewBound(base.warningThreshold, base.unit),
        formattedAction: formatPreviewBound(base.actionThreshold, base.unit),
      },
      targetBounds: {
        warningThreshold: target.warningThreshold,
        actionThreshold: target.actionThreshold,
        unit: target.unit,
        formattedWarning: formatPreviewBound(target.warningThreshold, target.unit),
        formattedAction: formatPreviewBound(target.actionThreshold, target.unit),
      },
      siteImpacts,
      summary: {
        totalSites: siteImpacts.length,
        changedSites: ruleChanged,
        escalatedSites: ruleEscalated,
        deescalatedSites: ruleDeescalated,
        unchangedSites: ruleUnchanged,
        baseCounts,
        targetCounts,
      },
    })
  }

  return {
    ok: true,
    data: {
      ok: true,
      isSynthetic: true,
      dataSourceMode: 'synthetic',
      readOnly: true,
      autoApplied: false,
      comparable: true,
      banner: SYNTHETIC_PREVIEW_BANNER,
      disclaimer: '合成研究验证数据，非真实临床试验监查证据',
      studyId,
      baseVersion: {
        versionId: baseVid,
        label: input.baseVersion.label ?? baseVid,
        status: input.baseVersion.status ?? 'approved',
        studyId,
      },
      targetVersion: {
        versionId: targetVid,
        label: input.targetVersion.label ?? targetVid,
        status: input.targetVersion.status ?? 'draft',
        studyId,
      },
      ruleComparisons,
      overallSummary: {
        totalRules: ruleComparisons.length,
        totalSiteEvaluations: totalEvals,
        changedEvaluations: changedEvals,
        escalatedEvaluations: escalatedEvals,
        deescalatedEvaluations: deescalatedEvals,
        unchangedEvaluations: unchangedEvals,
      },
    },
  }
}

/** Re-validate a backend preview payload with frontend's own judgeOverdueConsentRate / checkOutlier. */
export function verifyPreviewPayload(raw: unknown): CtqVersionPreviewOutcome {
  if (!raw || typeof raw !== 'object') {
    return blocked('INVALID_RESPONSE', '预演响应结构无效')
  }
  const body = raw as Partial<CtqVersionPreviewResult>
  if (
    body.ok !== true
    || body.isSynthetic !== true
    || body.dataSourceMode !== 'synthetic'
    || body.readOnly !== true
    || body.autoApplied !== false
    || body.comparable !== true
    || !isSynId(body.studyId)
    || !body.baseVersion
    || !body.targetVersion
    || body.baseVersion.studyId !== body.studyId
    || body.targetVersion.studyId !== body.studyId
    || !Array.isArray(body.ruleComparisons)
    || body.ruleComparisons.length === 0
  ) {
    return blocked('CONTRACT_MISMATCH', '预演契约或研究号校验未通过')
  }

  for (const rule of body.ruleComparisons) {
    if (!rule || (rule.unit !== '%' && rule.unit !== 'SD')) {
      return blocked('UNIT_MISMATCH', '返回规则包含不受支持的单位')
    }
    if (
      rule.baseBounds?.unit !== rule.unit
      || rule.targetBounds?.unit !== rule.unit
      || !Array.isArray(rule.siteImpacts)
      || rule.siteImpacts.length === 0
    ) {
      return blocked('UNIT_MISMATCH', '返回规则界限单位或中心观测缺失')
    }
    for (const site of rule.siteImpacts) {
      if (!isSynId(site.siteId) || site.studyId !== body.studyId || site.unit !== rule.unit) {
        return blocked('STUDY_OR_UNIT_MISMATCH', '中心观测单位或研究号不匹配')
      }
      const expectedBase = gradePreviewObservation(
        site.value,
        {
          candidateId: rule.candidateId,
          metric: rule.metric,
          rbmCategoryId: rule.rbmCategoryId,
          unit: rule.unit,
          warningThreshold: rule.baseBounds.warningThreshold,
          actionThreshold: rule.baseBounds.actionThreshold,
        },
        body.studyId,
      )
      const expectedTarget = gradePreviewObservation(
        site.value,
        {
          candidateId: rule.candidateId,
          metric: rule.metric,
          rbmCategoryId: rule.rbmCategoryId,
          unit: rule.unit,
          warningThreshold: rule.targetBounds.warningThreshold,
          actionThreshold: rule.targetBounds.actionThreshold,
        },
        body.studyId,
      )
      if (
        !expectedBase.ok
        || !expectedTarget.ok
        || site.baseLevel !== expectedBase.level
        || site.targetLevel !== expectedTarget.level
      ) {
        return blocked('GRADE_MISMATCH', '中心观测分级与前端同源规则不一致')
      }
    }
  }

  return { ok: true, data: body as CtqVersionPreviewResult }
}

export async function requestCtqVersionPreview(
  request: CtqVersionPreviewRequest,
): Promise<CtqVersionPreviewOutcome> {
  try {
    const raw = await apiSendStrict<unknown>('/api/ctq/version-preview', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    return verifyPreviewPayload(raw)
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 0) {
        return {
          ok: false,
          kind: 'network',
          message: '只读预演服务不可用，未借用静态 JSON、RBQM 阈值存储或默认 SD 界限。',
        }
      }
      try {
        const parsed = JSON.parse(error.body) as {
          code?: string
          message?: string
          comparable?: boolean
          blockingLabel?: string
        }
        if (error.status === 422 || parsed.comparable === false || parsed.blockingLabel) {
          const msg = parsed.message?.includes(BLOCKING_PREVIEW_LABEL)
            ? parsed.message
            : `${BLOCKING_PREVIEW_LABEL}：${parsed.message ?? '版本或单位校验未通过'}`
          return {
            ok: false,
            kind: 'blocked',
            blockingLabel: BLOCKING_PREVIEW_LABEL,
            code: parsed.code ?? 'PREVIEW_BLOCKED',
            message: msg,
          }
        }
      } catch {
        if (error.status === 422) {
          return blocked('PREVIEW_BLOCKED', error.body || '版本或单位校验未通过')
        }
      }
      return {
        ok: false,
        kind: 'network',
        message: `只读预演请求失败（HTTP ${error.status}），未借用 RBQM 阈值存储或默认 SD 界限。`,
      }
    }
    return {
      ok: false,
      kind: 'network',
      message: '只读预演请求失败，未借用静态 JSON、RBQM 阈值存储或默认 SD 界限。',
    }
  }
}
