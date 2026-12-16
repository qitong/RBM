import { SYNTHETIC_OVERDUE_CONSENT } from './syntheticOverdueConsent'

export const PERCENT_UNIT = '百分比'
export const OVERDUE_CONSENT_CANDIDATE = SYNTHETIC_OVERDUE_CONSENT.candidateId
export const OVERDUE_CONSENT_METRIC = 'overdue_consent_rate'

export const QUERY_OVERDUE_CANDIDATE = 'KRI-02'
export const QUERY_OVERDUE_METRIC = 'query_overdue_pct'

export const VISIT_OUT_OF_WINDOW_CANDIDATE = 'KRI-03'
export const VISIT_OUT_OF_WINDOW_METRIC = 'visit_out_of_window_pct'

export type AuthorizedCtqPercentCandidateId =
  | typeof OVERDUE_CONSENT_CANDIDATE
  | typeof QUERY_OVERDUE_CANDIDATE
  | typeof VISIT_OUT_OF_WINDOW_CANDIDATE

export type AuthorizedCtqPercentMetric =
  | typeof OVERDUE_CONSENT_METRIC
  | typeof QUERY_OVERDUE_METRIC
  | typeof VISIT_OUT_OF_WINDOW_METRIC

export interface AuthorizedCtqPercentRuleSpec {
  readonly candidateId: AuthorizedCtqPercentCandidateId
  readonly metric: AuthorizedCtqPercentMetric
  readonly defaultTitle: string
  readonly titles: readonly string[]
  readonly defaultCategory: string
  readonly allowedCategories: readonly string[]
}

export const AUTHORIZED_CTQ_PERCENT_RULES: Readonly<
  Record<AuthorizedCtqPercentCandidateId, AuthorizedCtqPercentRuleSpec>
> = {
  [OVERDUE_CONSENT_CANDIDATE]: {
    candidateId: OVERDUE_CONSENT_CANDIDATE,
    metric: OVERDUE_CONSENT_METRIC,
    defaultTitle: '逾期签署比例',
    titles: ['逾期签署比例', '逾期同意率'],
    defaultCategory: 'INFORMED CONSENT',
    allowedCategories: ['INFORMED CONSENT'],
  },
  [QUERY_OVERDUE_CANDIDATE]: {
    candidateId: QUERY_OVERDUE_CANDIDATE,
    metric: QUERY_OVERDUE_METRIC,
    defaultTitle: '质疑逾期未答率',
    titles: ['质疑逾期未答率', '质疑逾期率'],
    defaultCategory: 'OTHER',
    allowedCategories: ['OTHER', 'PROCEDURES TESTS'],
  },
  [VISIT_OUT_OF_WINDOW_CANDIDATE]: {
    candidateId: VISIT_OUT_OF_WINDOW_CANDIDATE,
    metric: VISIT_OUT_OF_WINDOW_METRIC,
    defaultTitle: '访视超窗率',
    titles: ['访视超窗率', '访视超窗比例'],
    defaultCategory: 'VISIT SCHEDULE',
    allowedCategories: ['VISIT SCHEDULE'],
  },
} as const

const SYN_STUDY_RE = /^SYN-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
const PERCENT_UNITS = new Set<string>(['%', PERCENT_UNIT])

export type PercentLevel = 'normal' | 'warning' | 'action'

export type PercentJudgeFailure =
  | 'MISSING_VALUE'
  | 'INVALID_VALUE'
  | 'MISSING_RULE'
  | 'WRONG_STUDY'
  | 'WRONG_UNIT'
  | 'INVALID_BOUNDS'

export type PercentJudgeResult =
  | { ok: true; level: PercentLevel; unit: typeof PERCENT_UNIT; candidateId: typeof OVERDUE_CONSENT_CANDIDATE }
  | { ok: false; code: PercentJudgeFailure }

export interface PercentRuleInput {
  candidateId: string | null
  unit: string | null
  warningThreshold: number
  actionThreshold: number
}

export type CtqPercentJudgeFailure =
  | PercentJudgeFailure
  | 'UNSUPPORTED_PERCENT_RULE'
  | 'METRIC_MISMATCH'
  | 'CATEGORY_MISMATCH'

export interface CtqPercentRuleInput {
  candidateId?: string | null
  metric?: string | null
  rbmCategoryId?: string | null
  unit?: string | null
  warningThreshold: number
  actionThreshold: number
}

export type CtqPercentJudgeResult =
  | {
      ok: true
      level: PercentLevel
      unit: '%'
      candidateId: AuthorizedCtqPercentCandidateId
      metric: AuthorizedCtqPercentMetric
    }
  | { ok: false; code: CtqPercentJudgeFailure }

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Judge only the synthetic overdue-consent rate card on /thresholds. Never treat bounds as SD. */
export function judgeOverdueConsentRate(
  value: number | null | undefined,
  rule: PercentRuleInput | null | undefined,
  studyCode: string | null | undefined,
): PercentJudgeResult {
  if (value === null || value === undefined) return { ok: false, code: 'MISSING_VALUE' }
  if (!finiteNumber(value) || value < 0 || value > 100) return { ok: false, code: 'INVALID_VALUE' }
  if (studyCode !== SYNTHETIC_OVERDUE_CONSENT.studyCode) {
    return { ok: false, code: studyCode ? 'WRONG_STUDY' : 'MISSING_RULE' }
  }
  if (!rule || rule.candidateId !== OVERDUE_CONSENT_CANDIDATE) return { ok: false, code: 'MISSING_RULE' }
  if (rule.unit !== PERCENT_UNIT) return { ok: false, code: 'WRONG_UNIT' }
  if (
    !finiteNumber(rule.warningThreshold)
    || !finiteNumber(rule.actionThreshold)
    || rule.warningThreshold < 0
    || rule.actionThreshold < 0
    || rule.warningThreshold > 100
    || rule.actionThreshold > 100
    || rule.warningThreshold >= rule.actionThreshold
  ) {
    return { ok: false, code: 'INVALID_BOUNDS' }
  }
  if (value >= rule.actionThreshold) {
    return { ok: true, level: 'action', unit: PERCENT_UNIT, candidateId: OVERDUE_CONSENT_CANDIDATE }
  }
  if (value >= rule.warningThreshold) {
    return { ok: true, level: 'warning', unit: PERCENT_UNIT, candidateId: OVERDUE_CONSENT_CANDIDATE }
  }
  return { ok: true, level: 'normal', unit: PERCENT_UNIT, candidateId: OVERDUE_CONSENT_CANDIDATE }
}

/**
 * Shared CtQ synthetic percentage grading engine for the fixed 3 authorized percentage rules:
 * - KRI-01 / overdue_consent_rate
 * - KRI-02 / query_overdue_pct
 * - KRI-03 / visit_out_of_window_pct
 * Upper-bound inclusive (>=), domain 0 <= value <= 100 and 0 <= warning < action <= 100.
 * Never borrows RBQM store or 2 SD / 3 SD defaults; rejects any 4th/unknown percentage rule.
 */
export function judgeCtqPercentageRule(
  value: number | null | undefined,
  rule: CtqPercentRuleInput | null | undefined,
  studyCode: string | null | undefined,
): CtqPercentJudgeResult {
  if (value === null || value === undefined) return { ok: false, code: 'MISSING_VALUE' }
  if (!finiteNumber(value) || value < 0 || value > 100) return { ok: false, code: 'INVALID_VALUE' }
  if (typeof studyCode !== 'string' || studyCode.trim().length === 0) {
    return { ok: false, code: 'MISSING_RULE' }
  }
  if (studyCode !== studyCode.trim() || !SYN_STUDY_RE.test(studyCode)) {
    return { ok: false, code: 'WRONG_STUDY' }
  }
  if (!rule || typeof rule !== 'object') return { ok: false, code: 'MISSING_RULE' }
  if (typeof rule.candidateId !== 'string' || rule.candidateId.trim().length === 0 || rule.candidateId !== rule.candidateId.trim()) {
    return { ok: false, code: 'MISSING_RULE' }
  }
  const spec = (AUTHORIZED_CTQ_PERCENT_RULES as Record<string, AuthorizedCtqPercentRuleSpec | undefined>)[
    rule.candidateId
  ]
  if (!spec) {
    return { ok: false, code: 'UNSUPPORTED_PERCENT_RULE' }
  }
  if (rule.metric !== undefined && rule.metric !== null) {
    if (typeof rule.metric !== 'string' || rule.metric !== rule.metric.trim() || rule.metric !== spec.metric) {
      const knownMetrics = new Set<string>([
        OVERDUE_CONSENT_METRIC,
        QUERY_OVERDUE_METRIC,
        VISIT_OUT_OF_WINDOW_METRIC,
      ])
      return {
        ok: false,
        code: typeof rule.metric === 'string' && knownMetrics.has(rule.metric)
          ? 'METRIC_MISMATCH'
          : 'UNSUPPORTED_PERCENT_RULE',
      }
    }
  }
  if (rule.rbmCategoryId !== undefined && rule.rbmCategoryId !== null) {
    if (
      typeof rule.rbmCategoryId !== 'string'
      || rule.rbmCategoryId !== rule.rbmCategoryId.trim()
      || !spec.allowedCategories.includes(rule.rbmCategoryId)
    ) {
      return { ok: false, code: 'CATEGORY_MISMATCH' }
    }
  }
  if (typeof rule.unit !== 'string' || rule.unit !== rule.unit.trim() || !PERCENT_UNITS.has(rule.unit)) {
    return { ok: false, code: 'WRONG_UNIT' }
  }
  if (
    !finiteNumber(rule.warningThreshold)
    || !finiteNumber(rule.actionThreshold)
    || rule.warningThreshold < 0
    || rule.actionThreshold < 0
    || rule.warningThreshold > 100
    || rule.actionThreshold > 100
    || rule.warningThreshold >= rule.actionThreshold
  ) {
    return { ok: false, code: 'INVALID_BOUNDS' }
  }
  if (value >= rule.actionThreshold) {
    return { ok: true, level: 'action', unit: '%', candidateId: spec.candidateId, metric: spec.metric }
  }
  if (value >= rule.warningThreshold) {
    return { ok: true, level: 'warning', unit: '%', candidateId: spec.candidateId, metric: spec.metric }
  }
  return { ok: true, level: 'normal', unit: '%', candidateId: spec.candidateId, metric: spec.metric }
}
