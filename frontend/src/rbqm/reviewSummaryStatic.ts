import { ApiError } from '../api/client'

export const REVIEW_SUMMARY_WATERMARK =
  '完全合成复盘汇总演示 · 不含自动根因推断或中心质量评分排名 · 只读不写回任何阈值或状态'

export const REVIEW_SUMMARY_BANNER_TEXT =
  '完全合成复盘汇总演示 · 不含自动根因推断或中心质量评分排名 · 只读零写回'

export const UNOPENABLE_REASON_CODE = 'REVIEW_NOT_OPENABLE' as const
export const UNOPENABLE_REASON_LABEL = '没有记下越界次数和生成时间，不能打开复盘。'
export const ELIGIBLE_REVIEW_CANDIDATE_STATUS = 'pending_confirmation' as const

export const EVIDENCE_GAP_CATALOG = [
  {
    code: 'HISTORICAL_THRESHOLD_UNTRACEABLE',
    label: '历史阈值无法溯源',
    detail: '绑定版本或研究号无法溯源。',
  },
  {
    code: 'ROOT_CAUSE_MISSING',
    label: '根因未录入（证据缺口）',
    detail: '根因未录入（证据缺口）。',
  },
  {
    code: 'ACTION_SUMMARY_MISSING',
    label: '处置摘要未录入（证据缺口）',
    detail: '处置摘要未录入（证据缺口）。',
  },
  {
    code: 'EFFECTIVENESS_NOTE_MISSING',
    label: '有效性验证说明未录入（证据缺口）',
    detail: '有效性验证说明未录入（证据缺口）。',
  },
  {
    code: 'AUDIT_TRAIL_MISSING',
    label: '关联审计留痕未录入（证据缺口）',
    detail: '当前主体的关联审计留痕未录入（证据缺口）。',
  },
  {
    code: 'CANDIDATE_OBSERVATIONS_MISSING',
    label: '候选观测明细未录入（证据缺口）',
    detail: '候选越界观测明细未录入（证据缺口）。',
  },
] as const

export interface ReviewEvidenceGap {
  code: string
  label: string
  detail: string
}

export interface ReviewSummaryTotals {
  openableCount: number
  completeEvidenceCount: number
  withEvidenceGapsCount: number
  untraceableThresholdCount: number
  unopenableCount: number
}

export interface ReviewGapDistributionItem {
  code: string
  label: string
  subjectCount: number
  subjectIds: string[]
}

export interface ReviewSiteBreakdownItem {
  studyId: string
  siteId: string | null
  scopeLabel: string
  openableCount: number
  completeEvidenceCount: number
  withEvidenceGapsCount: number
  untraceableThresholdCount: number
  unopenableCount: number
}

export interface ReviewOpenGapChecklistItem {
  subjectId: string
  candidateId: string | null
  subjectKind: 'risk' | 'candidate'
  studyId: string
  siteId: string | null
  scope: string | null
  metric: string | null
  exceedanceCount: number
  generatedAt: string
  traceable: boolean
  label?: string
  configVersion?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  thresholdId?: string
  candidateStatus: string
  humanDecision: string
  gapCount: number
  evidenceGapCodes: string[]
  evidenceGaps: ReviewEvidenceGap[]
}

export interface ReviewUnopenableItem {
  subjectId: string
  subjectKind: 'risk' | 'candidate'
  studyId: string
  siteId: string | null
  scope: string | null
  metric: string | null
  reasonCode: 'REVIEW_NOT_OPENABLE'
  reasonLabel: string
}

export interface ReviewSummaryData {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoInferenceDisabled: true
  siteScoringDisabled: true
  watermark: string
  disclaimer: string
  studyFilter: string | null
  availableStudies: string[]
  generatedAt: string
  totals: ReviewSummaryTotals
  gapDistribution: ReviewGapDistributionItem[]
  siteBreakdown: ReviewSiteBreakdownItem[]
  openGapChecklist: ReviewOpenGapChecklistItem[]
  unopenableItems: ReviewUnopenableItem[]
}

export interface ReviewGapChecklistExportPackage extends ReviewSummaryData {
  exportedAt: string
}

const UTC_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|\+00:00)$/

const FORBIDDEN_LIMIT_KEYS = [
  'configVersion',
  'unit',
  'warningThreshold',
  'actionThreshold',
  'thresholdId',
] as const

const FORBIDDEN_SCORING_KEYS = [
  'score',
  'riskScore',
  'rank',
  'ranking',
  'grade',
  'rating',
  'tier',
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

export function isCleanSyntheticId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value === value.trim()
    && !/\s/.test(value)
    && !value.includes(',')
    && value.startsWith('SYN-')
    && value.slice(4).length > 0
  )
}

export function isValidSummaryUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = UTC_ISO_TIMESTAMP_RE.exec(value)
  if (!match) return false
  const epoch = Date.parse(value)
  if (Number.isNaN(epoch)) return false
  const parsed = new Date(epoch)
  return (
    parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() + 1 === Number(match[2])
    && parsed.getUTCDate() === Number(match[3])
    && parsed.getUTCHours() === Number(match[4])
    && parsed.getUTCMinutes() === Number(match[5])
    && parsed.getUTCSeconds() === Number(match[6])
  )
}

function isChecklistItem(value: unknown): value is ReviewOpenGapChecklistItem {
  if (
    !isObject(value)
    || typeof value.subjectId !== 'string'
    || value.subjectId.length === 0
    || !(value.candidateId === null || typeof value.candidateId === 'string')
    || !['risk', 'candidate'].includes(String(value.subjectKind))
    || !isCleanSyntheticId(value.studyId)
    || !(value.siteId === null || isCleanSyntheticId(value.siteId))
    || !(value.scope === null || typeof value.scope === 'string')
    || !(value.metric === null || typeof value.metric === 'string')
    || !isNonNegativeInt(value.exceedanceCount)
    || typeof value.generatedAt !== 'string'
    || value.generatedAt.length === 0
    || typeof value.traceable !== 'boolean'
    || typeof value.candidateStatus !== 'string'
    || typeof value.humanDecision !== 'string'
    || !isNonNegativeInt(value.gapCount)
    || value.gapCount < 1
    || !Array.isArray(value.evidenceGapCodes)
    || !value.evidenceGapCodes.every((c) => typeof c === 'string')
    || !Array.isArray(value.evidenceGaps)
    || !value.evidenceGaps.every(
      (g) => isObject(g) && typeof g.code === 'string' && typeof g.label === 'string' && typeof g.detail === 'string',
    )
    || value.gapCount !== value.evidenceGapCodes.length
    || value.gapCount !== value.evidenceGaps.length
  ) {
    return false
  }
  if (value.traceable) {
    return (
      typeof value.configVersion === 'string'
      && value.configVersion.length > 0
      && typeof value.unit === 'string'
      && value.unit.length > 0
      && typeof value.warningThreshold === 'number'
      && Number.isFinite(value.warningThreshold)
      && typeof value.actionThreshold === 'number'
      && Number.isFinite(value.actionThreshold)
    )
  }
  return (
    value.label === '无法溯源'
    && FORBIDDEN_LIMIT_KEYS.every((key) => !Object.prototype.hasOwnProperty.call(value, key))
  )
}

function isUnopenableItem(value: unknown): value is ReviewUnopenableItem {
  return (
    isObject(value)
    && typeof value.subjectId === 'string'
    && value.subjectId.length > 0
    && ['risk', 'candidate'].includes(String(value.subjectKind))
    && isCleanSyntheticId(value.studyId)
    && (value.siteId === null || isCleanSyntheticId(value.siteId))
    && (value.scope === null || typeof value.scope === 'string')
    && (value.metric === null || typeof value.metric === 'string')
    && value.reasonCode === UNOPENABLE_REASON_CODE
    && typeof value.reasonLabel === 'string'
    && value.reasonLabel.length > 0
    && FORBIDDEN_LIMIT_KEYS.every((key) => !Object.prototype.hasOwnProperty.call(value, key))
  )
}

function isSiteBreakdownItem(value: unknown): value is ReviewSiteBreakdownItem {
  return (
    isObject(value)
    && isCleanSyntheticId(value.studyId)
    && (value.siteId === null || isCleanSyntheticId(value.siteId))
    && typeof value.scopeLabel === 'string'
    && value.scopeLabel.length > 0
    && isNonNegativeInt(value.openableCount)
    && isNonNegativeInt(value.completeEvidenceCount)
    && isNonNegativeInt(value.withEvidenceGapsCount)
    && isNonNegativeInt(value.untraceableThresholdCount)
    && isNonNegativeInt(value.unopenableCount)
    && value.openableCount === value.completeEvidenceCount + value.withEvidenceGapsCount
    && FORBIDDEN_SCORING_KEYS.every((key) => !Object.prototype.hasOwnProperty.call(value, key))
  )
}

export function isReviewSummaryData(value: unknown): value is ReviewSummaryData {
  if (
    !isObject(value)
    || value.isSynthetic !== true
    || value.dataSourceMode !== 'synthetic'
    || value.readOnly !== true
    || value.autoInferenceDisabled !== true
    || value.siteScoringDisabled !== true
    || value.watermark !== REVIEW_SUMMARY_WATERMARK
    || value.disclaimer !== REVIEW_SUMMARY_WATERMARK
    || !(value.studyFilter === null || isCleanSyntheticId(value.studyFilter))
    || !Array.isArray(value.availableStudies)
    || !value.availableStudies.every(isCleanSyntheticId)
    || !isValidSummaryUtcTimestamp(value.generatedAt)
    || !isObject(value.totals)
    || !Array.isArray(value.gapDistribution)
    || value.gapDistribution.length !== EVIDENCE_GAP_CATALOG.length
    || !Array.isArray(value.siteBreakdown)
    || !value.siteBreakdown.every(isSiteBreakdownItem)
    || !Array.isArray(value.openGapChecklist)
    || !value.openGapChecklist.every(isChecklistItem)
    || !Array.isArray(value.unopenableItems)
    || !value.unopenableItems.every(isUnopenableItem)
  ) {
    return false
  }

  const totals = value.totals
  if (
    !isNonNegativeInt(totals.openableCount)
    || !isNonNegativeInt(totals.completeEvidenceCount)
    || !isNonNegativeInt(totals.withEvidenceGapsCount)
    || !isNonNegativeInt(totals.untraceableThresholdCount)
    || !isNonNegativeInt(totals.unopenableCount)
    || totals.openableCount !== totals.completeEvidenceCount + totals.withEvidenceGapsCount
    || totals.withEvidenceGapsCount !== value.openGapChecklist.length
    || totals.unopenableCount !== value.unopenableItems.length
  ) {
    return false
  }

  for (let i = 0; i < EVIDENCE_GAP_CATALOG.length; i += 1) {
    const dist = value.gapDistribution[i]
    const expected = EVIDENCE_GAP_CATALOG[i]
    if (
      !isObject(dist)
      || dist.code !== expected.code
      || dist.label !== expected.label
      || !isNonNegativeInt(dist.subjectCount)
      || !Array.isArray(dist.subjectIds)
      || !dist.subjectIds.every((id) => typeof id === 'string' && id.length > 0)
      || dist.subjectCount !== dist.subjectIds.length
    ) {
      return false
    }
  }

  return true
}

export function isReviewGapChecklistExportPackage(
  value: unknown,
): value is ReviewGapChecklistExportPackage {
  if (!isReviewSummaryData(value)) return false
  const record = value as unknown as Record<string, unknown>
  return isValidSummaryUtcTimestamp(record.exportedAt)
}

interface StaticSeedRule {
  thresholdId: string
  configVersion: string
  scope: string
  metric: string
  unit: string
  warningThreshold: number
  actionThreshold: number
}

interface StaticSeedVersion {
  configVersion: string
  studyId: string
  rules: StaticSeedRule[]
}

interface StaticSeedRisk {
  id: string
  studyId: string
  siteId: string | null
  scope: string
  candidateId?: string
  metric: string
  configVersion: string
  exceedanceCount?: number
  generatedAt?: string
  rootCause: string | null
  actionSummary: string | null
  effectivenessNote: string | null
  hasAuditEvent: boolean
}

interface StaticSeedCandidate {
  id: string
  status: string
  studyId: string
  siteId: string
  scope: string
  metric: string
  configVersion: string
  exceedanceCount?: number
  exceedanceObservations?: Array<{ value: number; observedAt: string }>
  generatedAt?: string
  hasAuditEvent: boolean
}

const STATIC_SEED_STUDY_ID = 'SYN-STUDY-001'
const STATIC_GENERATED_AT = '2026-11-18T03:00:00Z'
const STATIC_SEED_CANDIDATES: readonly StaticSeedCandidate[] = []

const STATIC_SEED_VERSIONS: readonly StaticSeedVersion[] = [
  {
    configVersion: 'v1',
    studyId: 'SYN-STUDY-001',
    rules: [
      {
        thresholdId: 'THR-KRI-ICF-V1',
        configVersion: 'v1',
        scope: 'site_kri',
        metric: 'informed_consent_sd',
        unit: 'SD',
        warningThreshold: 2.0,
        actionThreshold: 3.0,
      },
      {
        thresholdId: 'THR-QTL-PD-V1',
        configVersion: 'v1',
        scope: 'study_qtl',
        metric: 'important_pd_proportion',
        unit: 'proportion',
        warningThreshold: 0.0625,
        actionThreshold: 0.125,
      },
    ],
  },
  {
    configVersion: 'v1',
    studyId: 'SYN-STUDY-009',
    rules: [
      {
        thresholdId: 'THR-KRI-ICF-OTHER',
        configVersion: 'v1',
        scope: 'site_kri',
        metric: 'informed_consent_sd',
        unit: 'SD',
        warningThreshold: 8.0,
        actionThreshold: 9.0,
      },
    ],
  },
  {
    configVersion: 'v-mist-1',
    studyId: 'SYN-FICTION-MIST-001',
    rules: [
      {
        thresholdId: 'THR-KRI-01-VMIST1',
        configVersion: 'v-mist-1',
        scope: 'site_kri',
        metric: 'overdue_consent_rate',
        unit: '百分比',
        warningThreshold: 4.0,
        actionThreshold: 9.0,
      },
    ],
  },
  {
    configVersion: 'v-mist-2',
    studyId: 'SYN-FICTION-MIST-001',
    rules: [
      {
        thresholdId: 'THR-KRI-01-VMIST2',
        configVersion: 'v-mist-2',
        scope: 'site_kri',
        metric: 'overdue_consent_rate',
        unit: '百分比',
        warningThreshold: 1.0,
        actionThreshold: 2.0,
      },
    ],
  },
]

const STATIC_SEED_RISKS: readonly StaticSeedRisk[] = [
  {
    id: 'RSK-KRI-101',
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-101',
    scope: 'site_kri',
    metric: 'informed_consent_sd',
    configVersion: 'v1',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: true,
  },
  {
    id: 'RSK-KRI-105',
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-105',
    scope: 'site_kri',
    metric: 'informed_consent_sd',
    configVersion: 'v1',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: false,
  },
  {
    id: 'RSK-QTL-001',
    studyId: 'SYN-STUDY-001',
    siteId: null,
    scope: 'study_qtl',
    metric: 'important_pd_proportion',
    configVersion: 'v1',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: true,
  },
  {
    id: 'RSK-KRI-HIST',
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-201',
    scope: 'site_kri',
    metric: 'informed_consent_sd',
    configVersion: 'v1',
    exceedanceCount: 1,
    generatedAt: '2026-10-05T00:00:00Z',
    rootCause: '合成根因：旧版知情同意书仍在使用。',
    actionSummary: '合成中心更换现行版本并复训。',
    effectivenessNote: '合成复核：随后两次访视未再使用旧版。',
    hasAuditEvent: true,
  },
  {
    id: 'RSK-KRI-MISSING',
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-401',
    scope: 'site_kri',
    metric: 'informed_consent_sd',
    configVersion: 'v0',
    exceedanceCount: 1,
    generatedAt: '2026-11-03T00:00:00Z',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: false,
  },
  {
    id: 'RSK-KRI-WRONG-STUDY',
    studyId: 'SYN-STUDY-002',
    siteId: 'SYN-SITE-402',
    scope: 'site_kri',
    metric: 'informed_consent_sd',
    configVersion: 'v1',
    exceedanceCount: 1,
    generatedAt: '2026-11-04T00:00:00Z',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: false,
  },
  {
    id: 'RSK-KRI-01',
    studyId: 'SYN-FICTION-MIST-001',
    siteId: 'SYN-SITE-101',
    scope: 'site_kri',
    candidateId: 'KRI-01',
    metric: 'overdue_consent_rate',
    configVersion: 'v-mist-1',
    exceedanceCount: 1,
    generatedAt: '2026-11-18T03:00:00Z',
    rootCause: null,
    actionSummary: null,
    effectivenessNote: null,
    hasAuditEvent: true,
  },
]

function failStatic422(code: string, message: string): never {
  throw new ApiError(
    422,
    JSON.stringify({
      ok: false,
      code,
      message,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
    }),
  )
}

function resolveStaticBoundRule(risk: StaticSeedRisk): StaticSeedRule | null {
  const versionMatches = STATIC_SEED_VERSIONS.filter(
    (v) => v.configVersion === risk.configVersion && v.studyId === risk.studyId,
  )
  if (versionMatches.length !== 1) return null
  const ruleMatches = versionMatches[0].rules.filter(
    (r) => r.metric === risk.metric && r.scope === risk.scope,
  )
  return ruleMatches.length === 1 ? ruleMatches[0] : null
}

export function evaluateReviewSummaryStatic(studyFilter?: string | null): ReviewSummaryData {
  const knownStudiesSet = new Set<string>([STATIC_SEED_STUDY_ID])
  for (const risk of STATIC_SEED_RISKS) {
    if (isCleanSyntheticId(risk.studyId) && (risk.siteId === null || isCleanSyntheticId(risk.siteId))) {
      knownStudiesSet.add(risk.studyId)
    }
  }
  for (const candidate of STATIC_SEED_CANDIDATES) {
    if (
      candidate.status === ELIGIBLE_REVIEW_CANDIDATE_STATUS
      && isCleanSyntheticId(candidate.studyId)
      && isCleanSyntheticId(candidate.siteId)
    ) {
      knownStudiesSet.add(candidate.studyId)
    }
  }
  const availableStudies = Array.from(knownStudiesSet).sort()

  const normalizedFilter = studyFilter === undefined || studyFilter === null ? null : studyFilter
  if (normalizedFilter !== null) {
    if (!isCleanSyntheticId(normalizedFilter)) {
      failStatic422(
        'NON_SYNTHETIC_STUDY',
        '仅允许汇总 SYN-* 完全合成研究复盘，非合成或格式非法研究号已拒绝。',
      )
    }
    if (!knownStudiesSet.has(normalizedFilter)) {
      failStatic422(
        'UNKNOWN_SYNTHETIC_STUDY',
        '当前合成数据集中不存在该 SYN-* 研究记录，已拒绝返回空汇总。',
      )
    }
  }

  let openableCount = 0
  let completeCount = 0
  let withGapsCount = 0
  let untraceableCount = 0
  const openGapChecklist: ReviewOpenGapChecklistItem[] = []
  const unopenableItems: ReviewUnopenableItem[] = []
  const gapBuckets: Record<string, string[]> = Object.fromEntries(
    EVIDENCE_GAP_CATALOG.map((g) => [g.code, [] as string[]]),
  )
  const siteBuckets = new Map<
    string,
    {
      studyId: string
      siteId: string | null
      openableCount: number
      completeEvidenceCount: number
      withEvidenceGapsCount: number
      untraceableThresholdCount: number
      unopenableCount: number
    }
  >()

  function ensureBucket(studyId: string, siteId: string | null) {
    const key = `${studyId}||${siteId ?? 'STUDY_LEVEL'}`
    let found = siteBuckets.get(key)
    if (!found) {
      found = {
        studyId,
        siteId,
        openableCount: 0,
        completeEvidenceCount: 0,
        withEvidenceGapsCount: 0,
        untraceableThresholdCount: 0,
        unopenableCount: 0,
      }
      siteBuckets.set(key, found)
    }
    return found
  }

  for (const risk of STATIC_SEED_RISKS) {
    if (!isCleanSyntheticId(risk.studyId)) continue
    if (risk.siteId !== null && !isCleanSyntheticId(risk.siteId)) continue
    if (normalizedFilter !== null && risk.studyId !== normalizedFilter) continue

    const bucket = ensureBucket(risk.studyId, risk.siteId)
    const openable =
      typeof risk.exceedanceCount === 'number'
      && typeof risk.generatedAt === 'string'
      && risk.generatedAt.length > 0

    if (!openable) {
      bucket.unopenableCount += 1
      unopenableItems.push({
        subjectId: risk.id,
        subjectKind: 'risk',
        studyId: risk.studyId,
        siteId: risk.siteId,
        scope: risk.scope,
        metric: risk.metric,
        reasonCode: UNOPENABLE_REASON_CODE,
        reasonLabel: UNOPENABLE_REASON_LABEL,
      })
      continue
    }

    openableCount += 1
    bucket.openableCount += 1
    const bound = resolveStaticBoundRule(risk)
    const gaps: ReviewEvidenceGap[] = []

    if (!bound) {
      untraceableCount += 1
      bucket.untraceableThresholdCount += 1
      gaps.push({ ...EVIDENCE_GAP_CATALOG[0] })
    }
    if (!risk.rootCause || !risk.rootCause.trim()) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[1] })
    }
    if (!risk.actionSummary || !risk.actionSummary.trim()) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[2] })
    }
    if (!risk.effectivenessNote || !risk.effectivenessNote.trim()) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[3] })
    }
    if (!risk.hasAuditEvent) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[4] })
    }

    if (gaps.length === 0) {
      completeCount += 1
      bucket.completeEvidenceCount += 1
    } else {
      withGapsCount += 1
      bucket.withEvidenceGapsCount += 1
      for (const gap of gaps) {
        gapBuckets[gap.code].push(risk.id)
      }
      const checklistRow: ReviewOpenGapChecklistItem = {
        subjectId: risk.id,
        candidateId: risk.candidateId ?? null,
        subjectKind: 'risk',
        studyId: risk.studyId,
        siteId: risk.siteId,
        scope: risk.scope,
        metric: risk.metric,
        exceedanceCount: risk.exceedanceCount!,
        generatedAt: risk.generatedAt!,
        traceable: Boolean(bound),
        candidateStatus: '未确认',
        humanDecision: '未确认',
        gapCount: gaps.length,
        evidenceGapCodes: gaps.map((g) => g.code),
        evidenceGaps: gaps,
      }
      if (bound) {
        checklistRow.configVersion = bound.configVersion
        checklistRow.unit = bound.unit
        checklistRow.warningThreshold = bound.warningThreshold
        checklistRow.actionThreshold = bound.actionThreshold
        checklistRow.thresholdId = bound.thresholdId
      } else {
        checklistRow.label = '无法溯源'
      }
      openGapChecklist.push(checklistRow)
    }
  }

  for (const candidate of STATIC_SEED_CANDIDATES) {
    if (candidate.status !== ELIGIBLE_REVIEW_CANDIDATE_STATUS) continue
    if (!isCleanSyntheticId(candidate.studyId) || !isCleanSyntheticId(candidate.siteId)) continue
    if (normalizedFilter !== null && candidate.studyId !== normalizedFilter) continue

    const bucket = ensureBucket(candidate.studyId, candidate.siteId)
    const openable =
      typeof candidate.exceedanceCount === 'number'
      && typeof candidate.generatedAt === 'string'
      && candidate.generatedAt.length > 0

    if (!openable) {
      bucket.unopenableCount += 1
      unopenableItems.push({
        subjectId: candidate.id,
        subjectKind: 'candidate',
        studyId: candidate.studyId,
        siteId: candidate.siteId,
        scope: candidate.scope,
        metric: candidate.metric,
        reasonCode: UNOPENABLE_REASON_CODE,
        reasonLabel: UNOPENABLE_REASON_LABEL,
      })
      continue
    }

    openableCount += 1
    bucket.openableCount += 1
    const bound = resolveStaticBoundRule({
      id: candidate.id,
      studyId: candidate.studyId,
      siteId: candidate.siteId,
      scope: candidate.scope === 'study_candidate' ? 'site_kri' : candidate.scope,
      metric: candidate.metric,
      configVersion: candidate.configVersion,
      rootCause: null,
      actionSummary: null,
      effectivenessNote: null,
      hasAuditEvent: candidate.hasAuditEvent,
    })
    const gaps: ReviewEvidenceGap[] = []
    if (!bound) {
      untraceableCount += 1
      bucket.untraceableThresholdCount += 1
      gaps.push({ ...EVIDENCE_GAP_CATALOG[0] })
    }
    gaps.push({ ...EVIDENCE_GAP_CATALOG[1] })
    gaps.push({ ...EVIDENCE_GAP_CATALOG[2] })
    gaps.push({ ...EVIDENCE_GAP_CATALOG[3] })
    if (!candidate.hasAuditEvent) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[4] })
    }
    if (!candidate.exceedanceObservations || candidate.exceedanceObservations.length === 0) {
      gaps.push({ ...EVIDENCE_GAP_CATALOG[5] })
    }

    withGapsCount += 1
    bucket.withEvidenceGapsCount += 1
    for (const gap of gaps) {
      gapBuckets[gap.code].push(candidate.id)
    }
    const checklistRow: ReviewOpenGapChecklistItem = {
      subjectId: candidate.id,
      candidateId: candidate.id,
      subjectKind: 'candidate',
      studyId: candidate.studyId,
      siteId: candidate.siteId,
      scope: candidate.scope,
      metric: candidate.metric,
      exceedanceCount: candidate.exceedanceCount!,
      generatedAt: candidate.generatedAt!,
      traceable: Boolean(bound),
      candidateStatus: '待确认',
      humanDecision: '未确认',
      gapCount: gaps.length,
      evidenceGapCodes: gaps.map((g) => g.code),
      evidenceGaps: gaps,
    }
    if (bound) {
      checklistRow.configVersion = bound.configVersion
      checklistRow.unit = bound.unit
      checklistRow.warningThreshold = bound.warningThreshold
      checklistRow.actionThreshold = bound.actionThreshold
      checklistRow.thresholdId = bound.thresholdId
    } else {
      checklistRow.label = '无法溯源'
    }
    openGapChecklist.push(checklistRow)
  }

  const gapDistribution: ReviewGapDistributionItem[] = EVIDENCE_GAP_CATALOG.map((cat) => ({
    code: cat.code,
    label: cat.label,
    subjectCount: gapBuckets[cat.code].length,
    subjectIds: [...gapBuckets[cat.code]],
  }))

  const siteBreakdown: ReviewSiteBreakdownItem[] = Array.from(siteBuckets.values())
    .sort((a, b) => {
      if (a.studyId !== b.studyId) return a.studyId < b.studyId ? -1 : 1
      const sa = a.siteId ?? 'STUDY_LEVEL'
      const sb = b.siteId ?? 'STUDY_LEVEL'
      if (sa === sb) return 0
      return sa < sb ? -1 : 1
    })
    .map((entry) => ({
      studyId: entry.studyId,
      siteId: entry.siteId,
      scopeLabel: entry.siteId !== null ? `中心级 · ${entry.siteId}` : '研究级 · 全研究',
      openableCount: entry.openableCount,
      completeEvidenceCount: entry.completeEvidenceCount,
      withEvidenceGapsCount: entry.withEvidenceGapsCount,
      untraceableThresholdCount: entry.untraceableThresholdCount,
      unopenableCount: entry.unopenableCount,
    }))

  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    autoInferenceDisabled: true,
    siteScoringDisabled: true,
    watermark: REVIEW_SUMMARY_WATERMARK,
    disclaimer: REVIEW_SUMMARY_WATERMARK,
    studyFilter: normalizedFilter,
    availableStudies,
    generatedAt: STATIC_GENERATED_AT,
    totals: {
      openableCount,
      completeEvidenceCount: completeCount,
      withEvidenceGapsCount: withGapsCount,
      untraceableThresholdCount: untraceableCount,
      unopenableCount: unopenableItems.length,
    },
    gapDistribution,
    siteBreakdown,
    openGapChecklist,
    unopenableItems,
  }
}
