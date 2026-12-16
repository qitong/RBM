import { ApiError, apiSendStrict } from '../api/client'
import { checkOutlier, type OutlierLevel } from '../utils/thresholdUtils'
import {
  AUTHORIZED_CTQ_PERCENT_RULES,
  OVERDUE_CONSENT_CANDIDATE,
  OVERDUE_CONSENT_METRIC,
  QUERY_OVERDUE_CANDIDATE,
  QUERY_OVERDUE_METRIC,
  VISIT_OUT_OF_WINDOW_CANDIDATE,
  VISIT_OUT_OF_WINDOW_METRIC,
  judgeCtqPercentageRule,
  type AuthorizedCtqPercentRuleSpec,
} from './judgeOverdueConsent'

export {
  OVERDUE_CONSENT_CANDIDATE,
  OVERDUE_CONSENT_METRIC,
  QUERY_OVERDUE_CANDIDATE,
  QUERY_OVERDUE_METRIC,
  VISIT_OUT_OF_WINDOW_CANDIDATE,
  VISIT_OUT_OF_WINDOW_METRIC,
}

export const BLOCKING_PREVIEW_LABEL = '无法对比（单位或研究不匹配）'
export const SYNTHETIC_PREVIEW_BANNER =
  '完全合成数据（SYN-*）只读版本影响预演 · 预演不自动生效（不自动批准或回滚）'

/** Fully fictional SD sample protocol for /ctq-plan SD preview verification. */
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

const PERCENT_SPEC_BY_ID = AUTHORIZED_CTQ_PERCENT_RULES as Record<
  string,
  AuthorizedCtqPercentRuleSpec | undefined
>
const PERCENT_SPEC_BY_METRIC = new Map<string, AuthorizedCtqPercentRuleSpec>(
  Object.values(AUTHORIZED_CTQ_PERCENT_RULES).map((spec) => [spec.metric, spec]),
)
const PERCENT_SPEC_BY_TITLE = new Map<string, AuthorizedCtqPercentRuleSpec>(
  Object.values(AUTHORIZED_CTQ_PERCENT_RULES).flatMap((spec) =>
    spec.titles.map((title) => [title, spec] as const),
  ),
)
const SD_KRI02_STUDY = 'SYN-FICTION-SD-001'
const SD_KRI02_CATEGORY = 'SAFETY REPORTING'
const SD_KRI02_METRIC = 'safety_reporting_zscore'
const SD_KRI02_TITLE = '安全性报告偏离 Z 分数'
const SD_KRI03_STUDY = 'SYN-FICTION-SD-002'
const SD_KRI03_CATEGORY = 'VISIT SCHEDULE'
const SD_KRI03_TITLE = '访视超窗偏离 Z 分数'

function synthesizedSdMetric(category: string): string {
  return `sd_${category.toLowerCase().replace(/\s+/g, '_')}`
}

/** KRI-01 has no SD exception. KRI-02 is trusted on both built-in SD studies. */
function isTrustedSdException(
  candidateId: string,
  studyId: string,
  category: string | null | undefined,
  metric: string | null | undefined,
  title: string | null,
  allowSynthesizedMetric: boolean,
): boolean {
  if (!category) return false
  let sourceMetric: string | null
  let allowedTitles: Set<string>
  let expectedCategory: string
  if (candidateId === QUERY_OVERDUE_CANDIDATE && (studyId === SD_KRI02_STUDY || studyId === SD_KRI03_STUDY)) {
    sourceMetric = SD_KRI02_METRIC
    allowedTitles = new Set([SD_KRI02_TITLE, candidateId])
    expectedCategory = SD_KRI02_CATEGORY
  } else if (candidateId === VISIT_OUT_OF_WINDOW_CANDIDATE && studyId === SD_KRI03_STUDY) {
    sourceMetric = null
    allowedTitles = new Set([SD_KRI03_TITLE, candidateId])
    expectedCategory = SD_KRI03_CATEGORY
  } else {
    return false
  }
  if (category !== expectedCategory) return false
  if (title != null && !allowedTitles.has(title)) return false
  if (metric == null || metric === '') return !allowSynthesizedMetric
  if (sourceMetric != null && metric === sourceMetric) return true
  return allowSynthesizedMetric && metric === synthesizedSdMetric(category)
}

function isFixedPercentCandidateContext(
  candidateId: string,
  studyId: string,
  category: string | null | undefined,
  metric: string | null | undefined,
  title: string,
  unit: string,
  allowSynthesizedMetric = false,
): boolean {
  if (!PERCENT_SPEC_BY_ID[candidateId]) return false
  if (
    unit === 'SD'
    && isTrustedSdException(candidateId, studyId, category, metric, title, allowSynthesizedMetric)
  ) {
    return false
  }
  return true
}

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
  previousVersionId?: string | null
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

export interface PreviewDraftCandidateInput {
  id: string
  kind: string
  title?: string | null
  metric?: string | null
  rbmCategoryId?: string | null
  suggestedWarning?: number | null
  suggestedAction?: number | null
  unit?: string | null
}

export interface PreviewDraftInput {
  draftId?: string | null
  label?: string | null
  approvalStatus?: string | null
  studyCode?: string | null
  studyId?: string | null
  candidates: PreviewDraftCandidateInput[]
}

export interface CtqVersionPreviewRequest {
  mode?: 'scenario' | 'draft' | 'rollback' | 'inline'
  scenarioId?: string
  studyId?: string | null
  baseVersionId?: string
  targetVersionId?: string
  targetDraftId?: string
  draftId?: string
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

function isCleanToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim()
}

function isSynId(value: unknown): value is string {
  return isCleanToken(value) && SYN_ID_RE.test(value)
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
  const normalized = Object.is(value, -0) ? 0 : Number(value)
  const numText = String(Number(normalized))
  return unit === '%' ? `${numText}%` : `${numText} SD`
}

export function formatPreviewObservation(value: number, unit: SupportedPreviewUnit): string {
  const normalized = Object.is(value, -0) ? 0 : Number(value)
  const baseText = String(Number(normalized))
  const numText = Number.isInteger(normalized) && !baseText.includes('e') ? `${baseText}.0` : baseText
  return unit === '%' ? `${numText}%` : `${numText} SD`
}

/**
 * Resolve the single reachable rollback predecessor strictly aligned with `/api/ctq/active/rollback`
 * (`active.previousVersionId` within the exact same `SYN-*` study).
 */
export function resolveReachableRollbackPredecessor<
  T extends { versionId: string; studyCode: string; previousVersionId: string | null },
>(
  active: T | null,
  versions: readonly T[],
):
  | { ok: true; predecessor: T }
  | {
      ok: false
      kind: 'blocked'
      blockingLabel: typeof BLOCKING_PREVIEW_LABEL
      code: string
      message: string
    } {
  if (!active) {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'NO_ACTIVE_PLAN',
      message: `${BLOCKING_PREVIEW_LABEL}：尚无已批准的当前生效监测计划`,
    }
  }
  if (!isSynId(active.studyCode)) {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'NON_SYNTHETIC_STUDY',
      message: `${BLOCKING_PREVIEW_LABEL}：当前生效版本研究号不是合法 SYN-* 合成研究`,
    }
  }
  if (active.previousVersionId === null || active.previousVersionId === '') {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'NO_ROLLBACK_PREDECESSOR',
      message: `${BLOCKING_PREVIEW_LABEL}：当前生效版本 ${active.versionId} 无可用回滚前驱版本（previousVersionId 为空）`,
    }
  }
  if (!isCleanToken(active.previousVersionId)) {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'NO_ROLLBACK_PREDECESSOR',
      message: `${BLOCKING_PREVIEW_LABEL}：当前生效版本前驱编号格式无效`,
    }
  }
  const prevId = active.previousVersionId
  const predecessor = versions.find(
    (item) => item.versionId === prevId && item.versionId !== active.versionId,
  )
  if (!predecessor) {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'NO_ROLLBACK_PREDECESSOR',
      message: `${BLOCKING_PREVIEW_LABEL}：未找到当前生效版本的直接前驱版本 ${prevId}`,
    }
  }
  if (!isSynId(predecessor.studyCode) || predecessor.studyCode !== active.studyCode) {
    return {
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
      code: 'STUDY_MISMATCH',
      message: `${BLOCKING_PREVIEW_LABEL}：直接前驱版本 ${predecessor.versionId} 与当前生效版本研究号不一致`,
    }
  }
  return { ok: true, predecessor }
}

/**
 * Filter and validate accepted draft KRI rules for pre-approval preview.
 * Strictly requires `accept === true` (never falls back to unaccepted suggested bounds)
 * and treats the draft candidate's own `unit` as the sole authoritative unit.
 */
export function resolveAcceptedDraftPreviewRules(
  candidates: readonly PreviewDraftCandidateInput[],
  draftDecisions: readonly DraftDecisionPreviewInput[] | null | undefined,
): { ok: true; rules: PreviewRuleInput[] } | CtqVersionPreviewOutcome {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return blocked('EMPTY_RULES', '待审草稿没有可对比的候选条目')
  }
  const allById = new Map<string, PreviewDraftCandidateInput>()
  const kriCandidates: PreviewDraftCandidateInput[] = []
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || !isCleanToken(candidate.id)) {
      return blocked('INVALID_RULE', '待审草稿候选条目格式无效')
    }
    allById.set(candidate.id, candidate)
    if (candidate.kind === 'kri') {
      kriCandidates.push(candidate)
    }
  }
  if (kriCandidates.length === 0) {
    return blocked('EMPTY_RULES', '待审草稿没有可对比的 KRI 候选')
  }
  if (!Array.isArray(draftDecisions)) {
    return blocked(
      'NO_ACCEPTED_KRI',
      '待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则',
    )
  }

  const decisionsById = new Map<string, DraftDecisionPreviewInput>()
  for (const item of draftDecisions) {
    if (!item || typeof item !== 'object' || !isCleanToken(item.candidateId)) {
      return blocked('INVALID_DECISIONS', '草稿预演决定项格式无效')
    }
    const cid = item.candidateId
    if (!allById.has(cid)) {
      return blocked('UNKNOWN_CANDIDATE', `草稿预演决定引用了不存在的候选 ${cid}`)
    }
    if (decisionsById.has(cid)) {
      return blocked('DUPLICATE_DECISION', `草稿同一候选 ${cid} 不能重复决定`)
    }
    if (typeof (item as { accept: unknown }).accept !== 'boolean') {
      return blocked('INVALID_DECISIONS', `草稿候选 ${cid} 的 accept 字段必须为布尔值`)
    }
    decisionsById.set(cid, item)
  }

  const rules: PreviewRuleInput[] = []
  for (const candidate of kriCandidates) {
    const cid = candidate.id
    const decision = decisionsById.get(cid)
    if (!decision || decision.accept !== true) {
      continue
    }
    if (typeof candidate.unit !== 'string' || !candidate.unit.trim()) {
      return blocked('MISSING_UNIT', `草稿候选 ${cid} 缺少单位`)
    }
    if (candidate.unit !== candidate.unit.trim()) {
      return blocked('UNIT_MISMATCH', `草稿候选 ${cid} 单位包含非法首尾空白`)
    }
    const serverUnit = candidate.unit
    if (!PERCENT_UNIT_TOKENS.has(serverUnit) && serverUnit !== 'SD') {
      return blocked('UNIT_MISMATCH', `草稿候选 ${cid} 原始单位 ${serverUnit} 不受支持`)
    }
    if (decision.unit !== undefined && decision.unit !== null) {
      if (!isCleanToken(decision.unit) || decision.unit !== serverUnit) {
        return blocked('UNIT_MISMATCH', `草稿候选 ${cid} 请求单位与草稿原始单位不一致`)
      }
    }
    rules.push({
      candidateId: cid,
      kind: 'kri',
      title: candidate.title ?? cid,
      metric: candidate.metric ?? null,
      rbmCategoryId: candidate.rbmCategoryId ?? null,
      warningThreshold: decision.warningThreshold,
      actionThreshold: decision.actionThreshold,
      unit: serverUnit,
    })
  }

  if (rules.length === 0) {
    return blocked(
      'NO_ACCEPTED_KRI',
      '待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则',
    )
  }
  return { ok: true, rules }
}

/**
 * Grade a single synthetic observation using dedicated CtQ entry points:
 * - Fixed 3 percentage rules (KRI-01 overdue_consent_rate, KRI-02 query_overdue_pct,
 *   KRI-03 visit_out_of_window_pct) -> judgeCtqPercentageRule (upper-bound inclusive >=, [0, 100])
 * - SD rules -> checkOutlier (bidirectional |value| >= threshold)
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
    const judged = judgeCtqPercentageRule(
      value,
      {
        candidateId: rule.candidateId,
        metric: rule.metric,
        rbmCategoryId: rule.rbmCategoryId,
        unit: '%',
        warningThreshold: rule.warningThreshold,
        actionThreshold: rule.actionThreshold,
      },
      studyId,
    )
    if (!judged.ok) return { ok: false, code: judged.code }
    return { ok: true, level: judged.level }
  }

  if (rule.unit === 'SD') {
    if (
      (PERCENT_SPEC_BY_ID[rule.candidateId] !== undefined
        && !isTrustedSdException(rule.candidateId, studyId, rule.rbmCategoryId, rule.metric, null, true))
      || PERCENT_SPEC_BY_METRIC.has(rule.metric)
    ) {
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
    if (typeof item.candidateId !== 'string' || !item.candidateId.trim()) {
      return blocked('MISSING_CANDIDATE_ID', `${roleLabel}规则缺少候选编号`)
    }
    if (item.candidateId !== item.candidateId.trim()) {
      return blocked('MISSING_CANDIDATE_ID', `${roleLabel}规则候选编号不能包含首尾空白字符`)
    }
    const candidateId = item.candidateId
    if (byId.has(candidateId)) {
      return blocked('DUPLICATE_RULE', `${roleLabel}重复包含规则 ${candidateId}`)
    }
    if (typeof item.unit !== 'string' || !item.unit.trim()) {
      return blocked('MISSING_UNIT', `${roleLabel}规则 ${candidateId} 缺少单位`)
    }
    if (item.unit !== item.unit.trim()) {
      return blocked('UNIT_MISMATCH', `${roleLabel}规则 ${candidateId} 单位包含首尾空白字符`)
    }
    const rawUnit = item.unit

    let rawMetric: string | null = null
    if (item.metric !== undefined && item.metric !== null) {
      if (!isCleanToken(item.metric)) {
        return blocked('METRIC_MISMATCH', `${roleLabel}规则 ${candidateId} 指标标识格式无效`)
      }
      rawMetric = item.metric
    }

    const rawTitle = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : candidateId

    let rawCategory: string | null = null
    if (item.rbmCategoryId !== undefined && item.rbmCategoryId !== null) {
      if (!isCleanToken(item.rbmCategoryId)) {
        return blocked('UNKNOWN_CATEGORY', `${roleLabel}规则 ${candidateId} 阈值类别格式无效`)
      }
      rawCategory = item.rbmCategoryId
    }

    const unitIsPercent =
      PERCENT_UNIT_TOKENS.has(rawUnit)
      || rawUnit.toLowerCase() === 'percent'
      || rawUnit.toLowerCase() === 'pct'
    const metricSpec = rawMetric ? PERCENT_SPEC_BY_METRIC.get(rawMetric) : undefined
    const titleSpec = PERCENT_SPEC_BY_TITLE.get(rawTitle)
    const isPercentAttempt =
      unitIsPercent
      || metricSpec !== undefined
      || titleSpec !== undefined
      || isFixedPercentCandidateContext(candidateId, studyId, rawCategory, rawMetric, rawTitle, rawUnit)

    let canonicalUnit: SupportedPreviewUnit
    let canonicalMetric: string
    let canonicalCategory: string
    let canonicalTitle: string

    if (isPercentAttempt) {
      const spec = PERCENT_SPEC_BY_ID[candidateId]
      if (!spec) {
        return blocked(
          'UNSUPPORTED_PERCENT_RULE',
          `仅支持固定 3 条获批合成百分比规则（overdue_consent_rate / query_overdue_pct / visit_out_of_window_pct），拒绝未获批百分比指标 ${candidateId}`,
        )
      }
      if (rawMetric !== null && rawMetric !== spec.metric) {
        const errCode = PERCENT_SPEC_BY_METRIC.has(rawMetric) ? 'METRIC_MISMATCH' : 'UNSUPPORTED_PERCENT_RULE'
        return blocked(errCode, `指标 ${candidateId} 标识须为 ${spec.metric}，拒绝 ${rawMetric}`)
      }
      const allowedTitles = new Set<string>([...spec.titles, candidateId, ...spec.allowedCategories])
      if (!allowedTitles.has(rawTitle)) {
        return blocked(
          'UNSUPPORTED_PERCENT_RULE',
          `百分比指标 ${candidateId}（${spec.metric}）标题与固定授权定义不匹配：${rawTitle}`,
        )
      }
      if (!PERCENT_UNIT_TOKENS.has(rawUnit)) {
        return blocked('UNIT_MISMATCH', `百分比指标 ${candidateId}（${spec.metric}）不能使用单位 ${rawUnit}`)
      }
      if (rawCategory !== null && !spec.allowedCategories.includes(rawCategory)) {
        return blocked('CATEGORY_MISMATCH', `百分比指标 ${candidateId}（${spec.metric}）与类别 ${rawCategory} 不匹配`)
      }
      canonicalUnit = '%'
      canonicalMetric = spec.metric
      canonicalCategory = rawCategory ?? spec.defaultCategory
      canonicalTitle = spec.titles.includes(rawTitle) ? rawTitle : spec.defaultTitle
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
    if (canonicalUnit === '%' && (item.warningThreshold > 100 || item.actionThreshold > 100)) {
      return blocked(
        'INVALID_BOUNDS',
        `${roleLabel}百分比规则 ${candidateId} 阈值界限须满足 0 <= warning < action <= 100`,
      )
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

function validateInlineLineage(
  baseVersion: PreviewVersionInput,
  targetVersion: PreviewVersionInput,
  baseVid: string,
  targetVid: string,
): CtqVersionPreviewOutcome | null {
  const baseHasPrev = Object.prototype.hasOwnProperty.call(baseVersion, 'previousVersionId')
  const targetHasPrev = Object.prototype.hasOwnProperty.call(targetVersion, 'previousVersionId')

  if (baseHasPrev && baseVersion.previousVersionId !== undefined && baseVersion.previousVersionId !== null) {
    if (!isCleanToken(baseVersion.previousVersionId)) {
      return blocked('INVALID_VERSION_LINEAGE', '基线版本 previousVersionId 无效')
    }
    if (baseVersion.previousVersionId === baseVid) {
      return blocked('UNREACHABLE_ROLLBACK_TARGET', '基线版本前驱不能指向自身')
    }
  }
  if (targetHasPrev && targetVersion.previousVersionId !== undefined && targetVersion.previousVersionId !== null) {
    if (!isCleanToken(targetVersion.previousVersionId)) {
      return blocked('INVALID_VERSION_LINEAGE', '目标版本 previousVersionId 无效')
    }
    if (targetVersion.previousVersionId === targetVid) {
      return blocked('INVALID_VERSION_LINEAGE', '目标版本前驱不能指向自身')
    }
  }
  if ((baseHasPrev || targetHasPrev) && baseVid === targetVid) {
    return blocked('UNREACHABLE_ROLLBACK_TARGET', '版本对比目标不能指向同一版本自身')
  }
  if (targetHasPrev && targetVersion.previousVersionId === baseVid) {
    return null
  }
  const targetStatus = targetVersion.status ?? 'draft'
  if (
    baseHasPrev
    && baseVersion.previousVersionId !== undefined
    && (targetStatus === 'approved' || targetStatus === 'superseded' || targetStatus === 'rolled_back')
  ) {
    if (!baseVersion.previousVersionId) {
      return blocked('NO_ROLLBACK_PREDECESSOR', `基线版本 ${baseVid} 没有可回滚的直接前驱版本`)
    }
    if (targetVid !== baseVersion.previousVersionId) {
      return blocked(
        'UNREACHABLE_ROLLBACK_TARGET',
        `回滚预演仅支持直接前驱版本 ${baseVersion.previousVersionId}，拒绝非直接前驱目标 ${targetVid}`,
      )
    }
  }
  return null
}

/** Deterministic pure preview computation using the exact same contract as the backend. */
export function computeCtqVersionPreview(input: {
  studyId?: string | null
  baseVersion: PreviewVersionInput
  targetVersion?: PreviewVersionInput
  targetDraft?: PreviewDraftInput
  draftDecisions?: DraftDecisionPreviewInput[] | null
  observations: PreviewObservationInput[]
}): CtqVersionPreviewOutcome {
  if (input.targetVersion && input.targetDraft) {
    return blocked('AMBIGUOUS_VERSION_SPEC', '目标版本不能同时指定已批准版本与待审草稿')
  }

  let resolvedTargetVersion: PreviewVersionInput | undefined = input.targetVersion
  if (input.targetDraft) {
    const resolvedDraftRules = resolveAcceptedDraftPreviewRules(
      input.targetDraft.candidates,
      input.draftDecisions,
    )
    if (!('rules' in resolvedDraftRules)) {
      return resolvedDraftRules
    }
    resolvedTargetVersion = {
      versionId: input.targetDraft.draftId,
      label: input.targetDraft.label ?? (input.targetDraft.draftId ? `待审草稿 ${input.targetDraft.draftId}` : null),
      status: input.targetDraft.approvalStatus ?? 'unapproved',
      studyId: input.targetDraft.studyId ?? input.targetDraft.studyCode,
      rules: resolvedDraftRules.rules,
    }
  } else if (input.draftDecisions !== undefined) {
    return blocked('INVALID_DECISIONS', '草稿决定列表仅适用于待审草稿预演')
  }

  if (!resolvedTargetVersion) {
    return blocked('MISSING_VERSION', '缺少目标版本')
  }

  const baseStudyRaw = input.baseVersion?.studyId ?? input.baseVersion?.studyCode
  const targetStudyRaw = resolvedTargetVersion.studyId ?? resolvedTargetVersion.studyCode
  if (!isSynId(baseStudyRaw) || !isSynId(targetStudyRaw)) {
    return blocked('NON_SYNTHETIC_STUDY', '基线版本与目标版本必须使用合法无空白填充的 SYN-* 合成研究号')
  }
  const baseStudy = baseStudyRaw
  const targetStudy = targetStudyRaw
  if (baseStudy !== targetStudy) {
    return blocked('STUDY_MISMATCH', '基线版本与目标版本研究号不一致')
  }
  if (input.studyId !== undefined) {
    if (!isSynId(input.studyId) || input.studyId !== baseStudy) {
      return blocked('STUDY_MISMATCH', '请求研究号与版本研究号不一致或非合法 SYN-*')
    }
  }
  const studyId = baseStudy

  if (!isCleanToken(input.baseVersion.versionId) || !isCleanToken(resolvedTargetVersion.versionId)) {
    return blocked('MISSING_VERSION_ID', '对比版本缺少合法版本编号或包含首尾空白')
  }
  const baseVid = input.baseVersion.versionId
  const targetVid = resolvedTargetVersion.versionId

  if (!input.targetDraft) {
    const lineageErr = validateInlineLineage(input.baseVersion, resolvedTargetVersion, baseVid, targetVid)
    if (lineageErr) return lineageErr
  }

  const baseRawRules =
    input.baseVersion.rules && input.baseVersion.rules.length > 0
      ? input.baseVersion.rules
      : (input.baseVersion.legacyThresholdMap ?? [])
  const targetRawRules =
    resolvedTargetVersion.rules && resolvedTargetVersion.rules.length > 0
      ? resolvedTargetVersion.rules
      : (resolvedTargetVersion.legacyThresholdMap ?? [])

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
      return blocked('NON_SYNTHETIC_SITE', '中心编号必须为合法无空白填充的 SYN-* 合成中心')
    }
    const siteId = obs.siteId
    if (obs.studyId !== undefined) {
      if (!isSynId(obs.studyId) || obs.studyId !== studyId) {
        return blocked('STUDY_MISMATCH', `中心 ${siteId} 研究号不匹配`)
      }
    }

    if (obs.candidateId !== undefined && obs.candidateId !== null && !isCleanToken(obs.candidateId)) {
      return blocked('UNKNOWN_OBSERVATION_RULE', `中心 ${siteId} 候选编号格式无效`)
    }
    if (obs.metric !== undefined && obs.metric !== null && !isCleanToken(obs.metric)) {
      return blocked('METRIC_MISMATCH', `中心 ${siteId} 指标标识格式无效`)
    }

    let rule: ValidatedLocalRule | undefined
    if (typeof obs.candidateId === 'string') {
      rule = baseValidated.byId.get(obs.candidateId)
      if (!rule) return blocked('UNKNOWN_OBSERVATION_RULE', `中心 ${siteId} 引用未知指标`)
      if (typeof obs.metric === 'string' && obs.metric !== rule.metric) {
        return blocked('METRIC_MISMATCH', `中心 ${siteId} 指标标识与规则 ${rule.candidateId} 不一致`)
      }
    } else if (typeof obs.metric === 'string') {
      rule = Array.from(baseValidated.byId.values()).find((item) => item.metric === obs.metric)
      if (!rule) return blocked('UNKNOWN_OBSERVATION_RULE', `中心 ${siteId} 指标无法匹配`)
    } else if (singleRule) {
      rule = singleRule
    } else {
      return blocked('AMBIGUOUS_OBSERVATION_RULE', `中心 ${siteId} 未指明对比指标`)
    }

    if (typeof obs.unit !== 'string' || !obs.unit.trim()) {
      return blocked('MISSING_UNIT', `中心 ${siteId} 观测缺少单位`)
    }
    if (obs.unit !== obs.unit.trim()) {
      return blocked('UNIT_MISMATCH', `中心 ${siteId} 观测单位包含首尾空白字符`)
    }
    const rawObsUnit = obs.unit
    if (rule.unit === '%' && !PERCENT_UNIT_TOKENS.has(rawObsUnit)) {
      return blocked('UNIT_MISMATCH', `中心 ${siteId} 观测单位与百分比规则不匹配`)
    }
    if (rule.unit === 'SD' && rawObsUnit !== 'SD') {
      return blocked('UNIT_MISMATCH', `中心 ${siteId} 观测单位与 SD 规则不匹配`)
    }
    if (!isFiniteNumber(obs.value) || (rule.unit === '%' && (obs.value < 0 || obs.value > 100))) {
      return blocked('INVALID_OBSERVATION_VALUE', `中心 ${siteId} 观测数值无效或超出 [0, 100]`)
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
        label: resolvedTargetVersion.label ?? targetVid,
        status: resolvedTargetVersion.status ?? 'draft',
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

/** Re-validate a backend preview payload with frontend's own judgeCtqPercentageRule / checkOutlier. */
export function verifyPreviewPayload(raw: unknown): CtqVersionPreviewOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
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
    || typeof body.banner !== 'string'
    || body.banner !== SYNTHETIC_PREVIEW_BANNER
    || typeof body.disclaimer !== 'string'
    || body.disclaimer.trim().length === 0
    || !isSynId(body.studyId)
    || !body.baseVersion
    || typeof body.baseVersion !== 'object'
    || !isCleanToken(body.baseVersion.versionId)
    || typeof body.baseVersion.label !== 'string'
    || body.baseVersion.label.trim().length === 0
    || !isCleanToken(body.baseVersion.status)
    || !body.targetVersion
    || typeof body.targetVersion !== 'object'
    || !isCleanToken(body.targetVersion.versionId)
    || typeof body.targetVersion.label !== 'string'
    || body.targetVersion.label.trim().length === 0
    || !isCleanToken(body.targetVersion.status)
    || body.baseVersion.studyId !== body.studyId
    || body.targetVersion.studyId !== body.studyId
    || !Array.isArray(body.ruleComparisons)
    || body.ruleComparisons.length === 0
    || !body.overallSummary
    || typeof body.overallSummary !== 'object'
  ) {
    return blocked('CONTRACT_MISMATCH', '预演契约或研究号校验未通过')
  }

  const studyId = body.studyId
  const seenCandidateIds = new Set<string>()
  const seenCategories = new Set<string>()
  let expectedOverallTotalEvals = 0
  let expectedOverallChangedEvals = 0
  let expectedOverallEscalatedEvals = 0
  let expectedOverallDeescalatedEvals = 0
  let expectedOverallUnchangedEvals = 0

  for (const rule of body.ruleComparisons) {
    if (!rule || typeof rule !== 'object' || (rule.unit !== '%' && rule.unit !== 'SD')) {
      return blocked('UNIT_MISMATCH', '返回规则包含不受支持的单位')
    }
    if (
      !isCleanToken(rule.candidateId)
      || seenCandidateIds.has(rule.candidateId)
      || !isCleanToken(rule.metric)
      || typeof rule.title !== 'string'
      || rule.title.trim().length === 0
      || typeof rule.rbmCategoryId !== 'string'
      || !RBM_CATEGORIES.has(rule.rbmCategoryId)
      || seenCategories.has(rule.rbmCategoryId)
    ) {
      return blocked('CONTRACT_MISMATCH', '返回规则标识或阈值类别无效')
    }
    seenCandidateIds.add(rule.candidateId)
    seenCategories.add(rule.rbmCategoryId)

    const isPercentIdentity =
      rule.unit === '%'
      || isFixedPercentCandidateContext(
        rule.candidateId,
        studyId,
        rule.rbmCategoryId,
        rule.metric,
        rule.title.trim(),
        rule.unit,
        true,
      )
      || PERCENT_SPEC_BY_METRIC.has(rule.metric)
      || PERCENT_SPEC_BY_TITLE.has(rule.title.trim())

    if (isPercentIdentity) {
      const spec = PERCENT_SPEC_BY_ID[rule.candidateId]
      if (
        !spec
        || rule.unit !== '%'
        || rule.metric !== spec.metric
        || !spec.allowedCategories.includes(rule.rbmCategoryId)
        || !spec.titles.includes(rule.title.trim())
      ) {
        return blocked('UNIT_MISMATCH', '百分比规则标识、类别或单位不匹配')
      }
    }

    if (
      !rule.baseBounds
      || typeof rule.baseBounds !== 'object'
      || !rule.targetBounds
      || typeof rule.targetBounds !== 'object'
      || rule.baseBounds.unit !== rule.unit
      || rule.targetBounds.unit !== rule.unit
      || !isFiniteNumber(rule.baseBounds.warningThreshold)
      || !isFiniteNumber(rule.baseBounds.actionThreshold)
      || rule.baseBounds.warningThreshold < 0
      || rule.baseBounds.actionThreshold < 0
      || rule.baseBounds.warningThreshold >= rule.baseBounds.actionThreshold
      || !isFiniteNumber(rule.targetBounds.warningThreshold)
      || !isFiniteNumber(rule.targetBounds.actionThreshold)
      || rule.targetBounds.warningThreshold < 0
      || rule.targetBounds.actionThreshold < 0
      || rule.targetBounds.warningThreshold >= rule.targetBounds.actionThreshold
      || (rule.unit === '%' && (
        rule.baseBounds.warningThreshold > 100
        || rule.baseBounds.actionThreshold > 100
        || rule.targetBounds.warningThreshold > 100
        || rule.targetBounds.actionThreshold > 100
      ))
      || !Array.isArray(rule.siteImpacts)
      || rule.siteImpacts.length === 0
    ) {
      return blocked('UNIT_MISMATCH', '返回规则界限数值、单位或中心观测无效')
    }

    if (
      rule.baseBounds.formattedWarning !== formatPreviewBound(rule.baseBounds.warningThreshold, rule.unit)
      || rule.baseBounds.formattedAction !== formatPreviewBound(rule.baseBounds.actionThreshold, rule.unit)
      || rule.targetBounds.formattedWarning !== formatPreviewBound(rule.targetBounds.warningThreshold, rule.unit)
      || rule.targetBounds.formattedAction !== formatPreviewBound(rule.targetBounds.actionThreshold, rule.unit)
    ) {
      return blocked('FORMAT_MISMATCH', '返回规则格式化界限与数值或单位不一致')
    }

    const seenSites = new Set<string>()
    const expectedBaseCounts: Record<PreviewGradeLevel, number> = { normal: 0, warning: 0, action: 0 }
    const expectedTargetCounts: Record<PreviewGradeLevel, number> = { normal: 0, warning: 0, action: 0 }
    let expectedRuleChanged = 0
    let expectedRuleEscalated = 0
    let expectedRuleDeescalated = 0
    let expectedRuleUnchanged = 0

    for (const site of rule.siteImpacts) {
      if (
        !site
        || typeof site !== 'object'
        || !isSynId(site.siteId)
        || seenSites.has(site.siteId)
        || typeof site.siteName !== 'string'
        || site.siteName.trim().length === 0
        || site.studyId !== studyId
        || site.unit !== rule.unit
        || !isFiniteNumber(site.value)
        || (rule.unit === '%' && (site.value < 0 || site.value > 100))
      ) {
        return blocked('STUDY_OR_UNIT_MISMATCH', '中心观测单位、数值或研究号不匹配')
      }
      seenSites.add(site.siteId)

      const expectedFormattedValue = formatPreviewObservation(site.value, rule.unit)
      if (site.formattedValue !== expectedFormattedValue) {
        return blocked('FORMAT_MISMATCH', '中心观测格式化数值或单位与原始数值不一致')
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
        studyId,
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
        studyId,
      )
      if (
        !expectedBase.ok
        || !expectedTarget.ok
        || site.baseLevel !== expectedBase.level
        || site.targetLevel !== expectedTarget.level
      ) {
        return blocked('GRADE_MISMATCH', '中心观测分级与前端同源规则重算结果不一致')
      }

      const expectedBaseLabel = PREVIEW_LEVEL_LABEL[expectedBase.level]
      const expectedTargetLabel = PREVIEW_LEVEL_LABEL[expectedTarget.level]
      if (site.baseLevelLabel !== expectedBaseLabel || site.targetLevelLabel !== expectedTargetLabel) {
        return blocked('LABEL_MISMATCH', '中心分级文案与分级代码不一致')
      }

      const baseRank = LEVEL_RANK[expectedBase.level]
      const targetRank = LEVEL_RANK[expectedTarget.level]
      let expectedChanged = false
      let expectedDirection: PreviewMigrationDirection = 'unchanged'
      if (targetRank > baseRank) {
        expectedChanged = true
        expectedDirection = 'escalated'
        expectedRuleChanged += 1
        expectedRuleEscalated += 1
      } else if (targetRank < baseRank) {
        expectedChanged = true
        expectedDirection = 'deescalated'
        expectedRuleChanged += 1
        expectedRuleDeescalated += 1
      } else {
        expectedRuleUnchanged += 1
      }
      expectedBaseCounts[expectedBase.level] += 1
      expectedTargetCounts[expectedTarget.level] += 1

      const expectedDirectionLabel = PREVIEW_DIRECTION_LABEL[expectedDirection]
      const expectedTransitionLabel = `${expectedBaseLabel} -> ${expectedTargetLabel}`
      if (
        site.changed !== expectedChanged
        || site.direction !== expectedDirection
        || site.directionLabel !== expectedDirectionLabel
        || site.transitionLabel !== expectedTransitionLabel
      ) {
        return blocked('TRANSITION_MISMATCH', '中心分级迁移方向或迁移文案与重算结果不一致')
      }
    }

    const summary = rule.summary
    if (
      !summary
      || typeof summary !== 'object'
      || !summary.baseCounts
      || typeof summary.baseCounts !== 'object'
      || !summary.targetCounts
      || typeof summary.targetCounts !== 'object'
      || summary.totalSites !== rule.siteImpacts.length
      || summary.changedSites !== expectedRuleChanged
      || summary.escalatedSites !== expectedRuleEscalated
      || summary.deescalatedSites !== expectedRuleDeescalated
      || summary.unchangedSites !== expectedRuleUnchanged
      || summary.baseCounts.normal !== expectedBaseCounts.normal
      || summary.baseCounts.warning !== expectedBaseCounts.warning
      || summary.baseCounts.action !== expectedBaseCounts.action
      || summary.targetCounts.normal !== expectedTargetCounts.normal
      || summary.targetCounts.warning !== expectedTargetCounts.warning
      || summary.targetCounts.action !== expectedTargetCounts.action
    ) {
      return blocked('SUMMARY_MISMATCH', '规则汇总计数与中心分级迁移重算结果不守恒')
    }

    expectedOverallTotalEvals += rule.siteImpacts.length
    expectedOverallChangedEvals += expectedRuleChanged
    expectedOverallEscalatedEvals += expectedRuleEscalated
    expectedOverallDeescalatedEvals += expectedRuleDeescalated
    expectedOverallUnchangedEvals += expectedRuleUnchanged
  }

  const overall = body.overallSummary
  if (
    overall.totalRules !== body.ruleComparisons.length
    || overall.totalSiteEvaluations !== expectedOverallTotalEvals
    || overall.changedEvaluations !== expectedOverallChangedEvals
    || overall.escalatedEvaluations !== expectedOverallEscalatedEvals
    || overall.deescalatedEvaluations !== expectedOverallDeescalatedEvals
    || overall.unchangedEvaluations !== expectedOverallUnchangedEvals
  ) {
    return blocked('SUMMARY_MISMATCH', '全局汇总计数与各规则中心迁移重算结果不守恒')
  }

  return { ok: true, data: body as CtqVersionPreviewResult }
}

const ALLOWED_REQUEST_KEYS = new Set([
  'mode',
  'scenarioId',
  'studyId',
  'baseVersionId',
  'targetVersionId',
  'targetDraftId',
  'draftId',
  'draftDecisions',
  'baseVersion',
  'targetVersion',
  'observations',
])

export function validatePreviewRequestPayload(
  request: CtqVersionPreviewRequest,
): { ok: true; mode: 'scenario' | 'draft' | 'rollback' | 'inline' } | CtqVersionPreviewOutcome {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return blocked('INVALID_PAYLOAD', '预演请求体格式无效')
  }
  const record = request as Record<string, unknown>
  const hasField = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined

  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && !ALLOWED_REQUEST_KEYS.has(key)) {
      return blocked('INVALID_PAYLOAD', `预演请求包含不受支持的字段：${key}`)
    }
  }

  let effectiveMode: 'scenario' | 'draft' | 'rollback' | 'inline'
  if (hasField('mode') && record.mode !== null) {
    if (
      record.mode !== 'scenario'
      && record.mode !== 'draft'
      && record.mode !== 'rollback'
      && record.mode !== 'inline'
    ) {
      return blocked('INVALID_MODE', '未知的预演对比模式')
    }
    effectiveMode = record.mode
  } else {
    const inferred: Array<'scenario' | 'draft' | 'rollback' | 'inline'> = []
    if (hasField('scenarioId')) inferred.push('scenario')
    if (hasField('baseVersion') || hasField('targetVersion')) inferred.push('inline')
    if (hasField('targetDraftId') || hasField('draftId') || hasField('draftDecisions')) inferred.push('draft')
    if (hasField('targetVersionId')) inferred.push('rollback')
    if (inferred.length === 0) {
      return blocked('MISSING_VERSION', '缺少预演对比模式或目标对比版本')
    }
    if (inferred.length > 1) {
      return blocked('INVALID_MODE_PAYLOAD', '预演请求混传了多种对比模式的参数')
    }
    effectiveMode = inferred[0]
  }

  if (effectiveMode === 'scenario') {
    if (
      [
        'baseVersionId',
        'targetVersionId',
        'baseVersion',
        'targetVersion',
        'targetDraftId',
        'draftId',
        'draftDecisions',
      ].some(hasField)
    ) {
      return blocked('INVALID_MODE_PAYLOAD', '场景预演模式严禁混传版本编号、内联版本或草稿参数')
    }
    if (!isCleanToken(record.scenarioId)) {
      return blocked('MISSING_SCENARIO_ID', '场景预演模式必须提供合法无首尾空白的 scenarioId')
    }
    return { ok: true, mode: 'scenario' }
  }

  if (effectiveMode === 'inline') {
    if (['baseVersionId', 'targetVersionId', 'targetDraftId', 'draftId', 'draftDecisions', 'scenarioId'].some(hasField)) {
      return blocked('INVALID_MODE_PAYLOAD', '内联预演模式严禁混传已存版本编号、草稿参数或场景编号')
    }
    if (
      !record.baseVersion
      || typeof record.baseVersion !== 'object'
      || Array.isArray(record.baseVersion)
      || !record.targetVersion
      || typeof record.targetVersion !== 'object'
      || Array.isArray(record.targetVersion)
    ) {
      return blocked('INVALID_MODE_PAYLOAD', '内联预演模式必须同时提供 baseVersion 与 targetVersion 对象')
    }
    return { ok: true, mode: 'inline' }
  }

  if (effectiveMode === 'draft') {
    if (['targetVersionId', 'targetVersion', 'baseVersion', 'scenarioId'].some(hasField)) {
      return blocked('INVALID_MODE_PAYLOAD', '草稿预演模式严禁混传目标版本编号、内联版本或场景编号')
    }
    if (hasField('targetDraftId') && hasField('draftId')) {
      return blocked('AMBIGUOUS_VERSION_SPEC', '草稿预演不能同时指定 targetDraftId 与 draftId')
    }
    const rawDraftId = hasField('targetDraftId') ? record.targetDraftId : record.draftId
    if (!isCleanToken(rawDraftId)) {
      return blocked('MISSING_DRAFT_ID', '草稿预演模式必须指定合法无首尾空白的待审草稿编号')
    }
    if (hasField('baseVersionId') && !isCleanToken(record.baseVersionId)) {
      return blocked('MISSING_VERSION_ID', '草稿预演基线版本编号无效或包含首尾空白')
    }
    if (!hasField('draftDecisions') || !Array.isArray(record.draftDecisions)) {
      return blocked('INVALID_DECISIONS', '草稿预演模式必须提供草稿决定列表')
    }
    return { ok: true, mode: 'draft' }
  }

  if (['scenarioId', 'targetDraftId', 'draftId', 'draftDecisions', 'baseVersion', 'targetVersion'].some(hasField)) {
    return blocked('INVALID_ROLLBACK_REQUEST', '回滚预演严禁混传草稿参数、内联版本或场景编号')
  }
  if (!isCleanToken(record.targetVersionId)) {
    return blocked('MISSING_VERSION_ID', '回滚预演缺少合法无首尾空白的回滚目标版本编号')
  }
  if (hasField('baseVersionId') && !isCleanToken(record.baseVersionId)) {
    return blocked('MISSING_VERSION_ID', '回滚预演基线版本编号无效或包含首尾空白')
  }
  return { ok: true, mode: 'rollback' }
}

function verifyDraftRequestAgainstOutcome(
  request: CtqVersionPreviewRequest,
  verified: CtqVersionPreviewOutcome,
): CtqVersionPreviewOutcome {
  const modeValidated = validatePreviewRequestPayload(request)
  if (!('mode' in modeValidated)) {
    return modeValidated
  }
  const effectiveDraftId = request.targetDraftId ?? request.draftId
  if (effectiveDraftId === undefined && request.draftDecisions === undefined) {
    return verified
  }
  if (effectiveDraftId === undefined) {
    return blocked('INVALID_DECISIONS', '草稿决定列表仅适用于待审草稿预演')
  }
  if (!Array.isArray(request.draftDecisions)) {
    return blocked(
      'NO_ACCEPTED_KRI',
      '待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则',
    )
  }
  const acceptedById = new Map<string, DraftDecisionPreviewInput>()
  const seenIds = new Set<string>()
  for (const item of request.draftDecisions) {
    if (
      !item
      || typeof item !== 'object'
      || !isCleanToken(item.candidateId)
      || typeof (item as { accept: unknown }).accept !== 'boolean'
    ) {
      return blocked('INVALID_DECISIONS', '草稿预演决定项格式无效')
    }
    const cid = item.candidateId
    if (seenIds.has(cid)) {
      return blocked('DUPLICATE_DECISION', `草稿同一候选 ${cid} 不能重复决定`)
    }
    seenIds.add(cid)
    if (item.accept === true) {
      acceptedById.set(cid, item)
    }
  }
  if (acceptedById.size === 0) {
    return blocked(
      'NO_ACCEPTED_KRI',
      '待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则',
    )
  }
  if (!verified.ok) {
    return verified
  }
  for (const rule of verified.data.ruleComparisons) {
    const accepted = acceptedById.get(rule.candidateId)
    if (!accepted) {
      return blocked('UNACCEPTED_RULE_LEAK', `未勾选接受的候选 ${rule.candidateId} 不能进入预演结果`)
    }
    if (
      accepted.warningThreshold !== rule.targetBounds.warningThreshold
      || accepted.actionThreshold !== rule.targetBounds.actionThreshold
    ) {
      return blocked('BOUNDS_MISMATCH', `候选 ${rule.candidateId} 返回目标界限与已勾选决定不一致`)
    }
  }
  return verified
}

export async function requestCtqVersionPreview(
  request: CtqVersionPreviewRequest,
): Promise<CtqVersionPreviewOutcome> {
  try {
    const raw = await apiSendStrict<unknown>('/api/ctq/version-preview', {
      method: 'POST',
      body: JSON.stringify(request),
    })
    return verifyDraftRequestAgainstOutcome(request, verifyPreviewPayload(raw))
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
