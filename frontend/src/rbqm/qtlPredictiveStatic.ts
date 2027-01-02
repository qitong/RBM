import { ApiError } from '../api/client'
import { isStaticFallbackAllowedPath } from '../api/staticFallback'

export const QTL_DEFAULT_STUDY_ID = 'SYN-STUDY-001'
export const QTL_DEFAULT_SOURCE_STORE = 'rbqm' as const
export const QTL_DEFAULT_SCENARIO_ID = 'SYN-QTL-INTERIM-A' as const
export const QTL_DEFAULT_PRIOR_KEY = 'jeffreys' as const

export const QTL_DISCLAIMER = '合成研究验证数据，非真实临床试验监查证据'
export const QTL_EXCHANGEABILITY_DISCLAIMER =
  '后验预测越界概率严格依赖可换性假设（Exchangeability）：剩余未评价受试者与已评价受试者服从同一独立同分布事件率，且不存在未校正的方案修订、中心结构突变或信息性删失。本输出仅用于期中人工复核参考，不构成因果疗效、临床最优或监管违规判定。'
export const QTL_PRIOR_SELECTION_STATUS = 'confirmed_jeffreys_with_uniform_sensitivity' as const
export const QTL_PRIOR_SELECTION_DECISION_REF =
  'msg_01MBB20C8W4EHN2EKTS9DJKF7P / msg_01MBB20CAP70JE5BCHD27KJJSC'
export const QTL_PRIOR_SELECTION_NOTE =
  '已按启曈 2027-01-02 19:19 选型（msg_01MBB20C8W4EHN2EKTS9DJKF7P / msg_01MBB20CAP70JE5BCHD27KJJSC）默认采用 Jeffreys Beta(0.5, 0.5) 弱信息先验，并同步并列展示 Uniform Beta(1, 1) 敏感度（保留只读参照视角切换）。'
export const QTL_DEMO_BAND_DISCLAIMER =
  '演示预测分带线（0.20 二级概率预警 / 0.50 行动级预测告警）为完全合成演示配置，非监管法定值；所有处置必须由人工复核确认，本模块只读不自动修改阈值、不创建风险工单。'
export const QTL_ARCHIVE_WATERMARK =
  '完全合成研究级 QTL 二级预警限与确定性 Beta-Binomial 后验预测越界监查归档（只读、双存储物理分离、Jeffreys 与 Uniform 双先验并列、可换性假设声明完备、零写回）'

export type QtlSourceStore = 'rbqm' | 'ctq'
export type QtlPriorKey = 'jeffreys' | 'uniform'
export type QtlPredictiveBand =
  | 'action_prob_alert'
  | 'secondary_prob_warning'
  | 'within_secondary_limit'
export type QtlObservedThresholdStatus =
  | 'no_evaluated_subjects'
  | 'action_limit_breached'
  | 'secondary_limit_breached'
  | 'within_secondary_limit'

export type QtlScenarioId =
  | 'SYN-QTL-INTERIM-A'
  | 'SYN-QTL-EARLY-B'
  | 'SYN-QTL-NEAR-C'
  | 'SYN-QTL-DONE-D'
  | 'SYN-QTL-ZERO-E'

export interface QtlStageHalves {
  earlyEvents: number
  earlyEvaluated: number
  lateEvents: number
  lateEvaluated: number
}

export interface QtlScenarioDefinition {
  scenarioId: QtlScenarioId
  label: string
  shortLabel: string
  description: string
  observedEvents: number
  evaluatedSubjects: number
  plannedTotalSubjects: number
  hasDriftAlertFixture: boolean
  stageHalves: QtlStageHalves
}

export interface QtlScenarioOption {
  scenarioId: string
  label: string
  shortLabel: string
  description: string
  observedEvents: number
  evaluatedSubjects: number
  plannedTotalSubjects: number
  hasDriftAlertFixture: boolean
}

export interface QtlThresholdInfo {
  metric: string
  title: string
  unit: string
  warningThreshold: number
  actionThreshold: number
  breachComparator: '>='
  sourceStore: QtlSourceStore
  sourceStoreLabel: string
  versionRef: string | null
  ruleId: string | null
}

export interface QtlCountsInfo {
  observedEvents: number
  evaluatedSubjects: number
  plannedTotalSubjects: number
  remainingSubjects: number
  enrollmentProgressPct: number
  observedRate: number | null
  minBreachEventsMStar: number
  remainingBreachThresholdKStar: number
  priorOnlyMode: boolean
}

export interface QtlPriorResult {
  priorKey: 'jeffreys' | 'uniform' | 'custom'
  label: string
  alpha0: number
  beta0: number
  posteriorAlpha: number
  posteriorBeta: number
  posteriorMean: number
  posteriorSd: number
  breachProb: number
  predictiveBand: QtlPredictiveBand
  predictiveBandLabel: string
  isDefaultPrior?: boolean
  isActiveReference?: boolean
  selectionStatus?: string
}

export interface QtlDriftDiagnostics {
  available: boolean
  temporalDriftDetected: boolean
  driftZ: number | null
  zThreshold: number
  earlyEvents: number | null
  earlyEvaluated: number | null
  earlyRate: number | null
  lateEvents: number | null
  lateEvaluated: number | null
  lateRate: number | null
  interpretation: string
}

export interface QtlSourceRecord {
  store: QtlSourceStore
  storeLabel?: string
  configVersion?: string | null
  versionId?: string | null
  studyId?: string | null
  studyCode?: string | null
  studyTitle?: string | null
  operator?: string | null
  approvedBy?: string | null
  approvedAt?: string | null
  thresholdId?: string | null
  candidateId?: string | null
  ctqId?: string | null
  metric?: string | null
  dimension?: string | null
  title?: string | null
  unit?: string | null
  warningThreshold?: number
  actionThreshold?: number
  rationale?: string | null
  monitoringMethod?: string | null
  nonProportionQtlCount?: number
  nonProportionQtls?: Array<{
    candidateId?: string | null
    metric: string
    title?: string | null
    unit: string
    warningThreshold?: number
    actionThreshold?: number
  }>
}

export interface QtlMonitorDocument {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  writesThresholds: false
  autoCreateRiskDisabled: true
  physicalSeparationMaintained: true
  fellBackToRbqm: false
  studyId: string
  sourceStore: QtlSourceStore
  sourceStoreLabel: string
  scenarioId: string
  scenarioLabel: string
  scenarioDescription: string
  countsOverridden: boolean
  activePrior: QtlPriorKey
  priorSelectionStatus: typeof QTL_PRIOR_SELECTION_STATUS
  priorSelectionDecisionRef: string
  readOnlyPriorViewSwitchEnabled: true
  priorSelectionNote: string
  disclaimer: string
  exchangeabilityDisclaimer: string
  demoBandDisclaimer: string
  watermark: string
  availableScenarios: QtlScenarioOption[]
  hasApprovedProportionQtl: boolean
  emptyStateReason: string | null
  emptyStateMessage: string | null
  sourceRecord: QtlSourceRecord | null
  threshold: QtlThresholdInfo | null
  minBreachEventsMStar: number | null
  remainingBreachThresholdKStar: number | null
  remainingSubjectsNRem: number | null
  priorOnlyMode: boolean | null
  observedRate: number | null
  observedCrossedSecondaryLimit: boolean | null
  observedCrossedActionLimit: boolean | null
  observedThresholdStatus: QtlObservedThresholdStatus | null
  observedThresholdStatusLabel: string | null
  posteriorMean: number | null
  posteriorSd: number | null
  posteriorMeanJeffreys: number | null
  posteriorSdJeffreys: number | null
  posteriorMeanUniform: number | null
  posteriorSdUniform: number | null
  breachProbJeffreys: number | null
  breachProbUniform: number | null
  priorSensitivityDelta: number | null
  predictiveBand: QtlPredictiveBand | null
  predictiveBandLabel: string | null
  predictiveBandJeffreys: QtlPredictiveBand | null
  predictiveBandJeffreysLabel: string | null
  predictiveBandUniform: QtlPredictiveBand | null
  predictiveBandUniformLabel: string | null
  temporalDriftDetected: boolean | null
  driftZ: number | null
  counts: QtlCountsInfo | null
  priors: {
    jeffreys: QtlPriorResult
    uniform: QtlPriorResult
    custom?: QtlPriorResult
  } | null
  drift: QtlDriftDiagnostics | null
  bandThresholds: {
    secondaryProbWarning: number
    actionProbAlert: number
    nonRegulatory: true
  }
}

export interface QtlMonitorEnvelope {
  data: QtlMonitorDocument
  fallbackActive: boolean
}

export interface QtlMonitorParams {
  studyId?: string
  sourceStore?: QtlSourceStore
  scenarioId?: QtlScenarioId
  defaultPrior?: QtlPriorKey
}

export const SYN_QTL_SCENARIOS: readonly QtlScenarioDefinition[] = [
  {
    scenarioId: 'SYN-QTL-INTERIM-A',
    label: '情景 A：期中预警（含后半程时间漂移）',
    shortLabel: '情景 A · 期中预警',
    description:
      '期中已评价 100/200 例，重要方案偏离 11/100（11.0%），已跨过 6.25% 二级预警限但尚未跨过 12.5% QTL 行动限；前半程 2/50（4.0%）对比后半程 9/50（18.0%）触发显著时间漂移诊断。',
    observedEvents: 11,
    evaluatedSubjects: 100,
    plannedTotalSubjects: 200,
    hasDriftAlertFixture: true,
    stageHalves: {
      earlyEvents: 2,
      earlyEvaluated: 50,
      lateEvents: 9,
      lateEvaluated: 50,
    },
  },
  {
    scenarioId: 'SYN-QTL-EARLY-B',
    label: '情景 B：早期小样本（双先验敏感度对照）',
    shortLabel: '情景 B · 早期小样本',
    description:
      '早期已评价 40/200 例，重要方案偏离 4/40（10.0%）；小样本阶段 Jeffreys 与 Uniform 终期越界概率存在 +0.0637 差异，透明揭示先验选择敏感度。',
    observedEvents: 4,
    evaluatedSubjects: 40,
    plannedTotalSubjects: 200,
    hasDriftAlertFixture: false,
    stageHalves: {
      earlyEvents: 2,
      earlyEvaluated: 20,
      lateEvents: 2,
      lateEvaluated: 20,
    },
  },
  {
    scenarioId: 'SYN-QTL-NEAR-C',
    label: '情景 C：行动级预测告警',
    shortLabel: '情景 C · 行动级告警',
    description:
      '期中已评价 120/200 例，重要方案偏离 16/120（13.33%），当前观测率已超过 12.5% QTL 行动限且终期越界预测概率超过 0.50，触发行动级预测告警。',
    observedEvents: 16,
    evaluatedSubjects: 120,
    plannedTotalSubjects: 200,
    hasDriftAlertFixture: false,
    stageHalves: {
      earlyEvents: 8,
      earlyEvaluated: 60,
      lateEvents: 8,
      lateEvaluated: 60,
    },
  },
  {
    scenarioId: 'SYN-QTL-DONE-D',
    label: '情景 D：锁库完结边界（N_rem = 0）',
    shortLabel: '情景 D · 完结边界',
    description:
      '全部 200/200 例已评价完成（剩余未评价样本 N_rem = 0），重要方案偏离 25/200（12.5% ≥ 12.5%），终期越界预测概率退化为精确指示值 1.0000。',
    observedEvents: 25,
    evaluatedSubjects: 200,
    plannedTotalSubjects: 200,
    hasDriftAlertFixture: false,
    stageHalves: {
      earlyEvents: 12,
      earlyEvaluated: 100,
      lateEvents: 13,
      lateEvaluated: 100,
    },
  },
  {
    scenarioId: 'SYN-QTL-ZERO-E',
    label: '情景 E：零事件边界（y = 0）',
    shortLabel: '情景 E · 零事件边界',
    description:
      '已评价 50/200 例且暂未观察到重要方案偏离（0/50 = 0.0%），在弱信息共轭先验下后验均值仍严格为正，终期越界概率极低（0.0001）。',
    observedEvents: 0,
    evaluatedSubjects: 50,
    plannedTotalSubjects: 200,
    hasDriftAlertFixture: false,
    stageHalves: {
      earlyEvents: 0,
      earlyEvaluated: 25,
      lateEvents: 0,
      lateEvaluated: 25,
    },
  },
]

const SCENARIO_MAP = new Map<string, QtlScenarioDefinition>(
  SYN_QTL_SCENARIOS.map((item) => [item.scenarioId, item]),
)

const SOURCE_STORE_LABELS: Record<QtlSourceStore, string> = {
  rbqm: 'RBQM 阈值库',
  ctq: 'CtQ 已批计划',
}

const BAND_LABELS: Record<QtlPredictiveBand, string> = {
  action_prob_alert: '行动级预测告警',
  secondary_prob_warning: '二级概率预警',
  within_secondary_limit: '低于二级预测预警线',
}

const OBSERVED_LABELS: Record<QtlObservedThresholdStatus, string> = {
  no_evaluated_subjects: '尚无已评价受试者（仅先验模式）',
  action_limit_breached: '当前观测率已达/越过 QTL 行动限',
  secondary_limit_breached: '当前观测率已达/越过二级预警限（未达行动限）',
  within_secondary_limit: '当前观测率低于二级预警限',
}

const SYNTHETIC_STUDY_RE = /^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const HTML_PREFIX_RE = /^<(?:!doctype\s+html\b|html(?:\s|>))/i

const LANCZOS_G = 7
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
]

function lgamma(z: number): number {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z)
  }
  const shifted = z - 1
  let x = LANCZOS_COEFFS[0]
  for (let i = 1; i < LANCZOS_COEFFS.length; i += 1) {
    x += LANCZOS_COEFFS[i] / (shifted + i)
  }
  const t = shifted + LANCZOS_G + 0.5
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x)
}

function logBeta(a: number, b: number): number {
  return lgamma(a) + lgamma(b) - lgamma(a + b)
}

function parseExactDecimalParts(value: number): { num: bigint; denom: bigint } {
  const raw = value.toString()
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) {
    throw new Error(`Unsupported decimal threshold: ${raw}`)
  }
  const [intPart, fracPart = ''] = raw.split('.')
  const denom = 10n ** BigInt(fracPart.length)
  const num = BigInt(`${intPart}${fracPart}`)
  return { num, denom }
}

export function computeMinBreachEventsExact(plannedTotal: number, actionThreshold: number): number {
  const { num, denom } = parseExactDecimalParts(actionThreshold)
  const prod = BigInt(plannedTotal) * num
  const ceilVal = (prod + denom - 1n) / denom
  return Number(ceilVal)
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function classifyBand(prob: number): QtlPredictiveBand {
  if (prob >= 0.5) return 'action_prob_alert'
  if (prob >= 0.2) return 'secondary_prob_warning'
  return 'within_secondary_limit'
}

function computePriorExact(
  priorKey: 'jeffreys' | 'uniform',
  label: string,
  alpha0: number,
  beta0: number,
  y: number,
  n: number,
  plannedTotal: number,
  mStar: number,
): { result: QtlPriorResult; exactProb: number } {
  const nRem = plannedTotal - n
  const kStar = Math.max(0, mStar - y)
  const aPost = alpha0 + y
  const bPost = beta0 + (n - y)
  const postSum = aPost + bPost
  const postMean = aPost / postSum
  const postSd = Math.sqrt((aPost * bPost) / (postSum * postSum * (postSum + 1)))

  let exactProb: number
  if (nRem === 0) {
    exactProb = y >= mStar ? 1.0 : 0.0
  } else if (kStar === 0) {
    exactProb = 1.0
  } else if (kStar > nRem) {
    exactProb = 0.0
  } else {
    const logDenom = logBeta(aPost, bPost)
    const logNRemFact = lgamma(nRem + 1)
    const logTerms: number[] = []
    for (let k = kStar; k <= nRem; k += 1) {
      const logChoose = logNRemFact - lgamma(k + 1) - lgamma(nRem - k + 1)
      const logNum = logBeta(aPost + k, bPost + nRem - k)
      logTerms.push(logChoose + logNum - logDenom)
    }
    let maxLp = logTerms[0]
    for (let i = 1; i < logTerms.length; i += 1) {
      if (logTerms[i] > maxLp) maxLp = logTerms[i]
    }
    let scaledSum = 0
    for (let i = 0; i < logTerms.length; i += 1) {
      scaledSum += Math.exp(logTerms[i] - maxLp)
    }
    exactProb = Math.min(1.0, Math.max(0.0, Math.exp(maxLp) * scaledSum))
  }

  const band = classifyBand(exactProb)
  return {
    exactProb,
    result: {
      priorKey,
      label,
      alpha0,
      beta0,
      posteriorAlpha: roundTo(aPost, 6),
      posteriorBeta: roundTo(bPost, 6),
      posteriorMean: roundTo(postMean, 4),
      posteriorSd: roundTo(postSd, 4),
      breachProb: roundTo(exactProb, 4),
      predictiveBand: band,
      predictiveBandLabel: BAND_LABELS[band],
    },
  }
}

function fail422(code: string, message: string): never {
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

/**
 * Strict Pages static-fallback gate for the QTL monitor:
 * ONLY active when VITE_RBQM_STATIC_FALLBACK is strictly `'1'`.
 */
export function isQtlStaticFallbackFlagEnabled(): boolean {
  return import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
}

/**
 * Strict static-host HTTP 404 HTML response detection:
 * - Flag MUST be strictly `'1'`
 * - Path MUST be inside read-only `/api/rbqm/*`
 * - HTTP status MUST be 404
 * - Content-Type MUST include `text/html` (never application/json, never absent)
 * - Trimmed body MUST start with `<!doctype html` or `<html`
 */
export function shouldQtlFallbackOnStaticHost404(
  path: string,
  res: Pick<Response, 'status' | 'headers'>,
  bodyText: string,
): boolean {
  if (!isQtlStaticFallbackFlagEnabled()) return false
  if (!isStaticFallbackAllowedPath(path)) return false
  if (res.status !== 404) return false
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase().trim()
  if (!contentType.includes('text/html') || contentType.includes('json')) return false
  const trimmed = bodyText.trim()
  if (trimmed.length === 0 || trimmed.startsWith('{') || trimmed.startsWith('[')) return false
  return HTML_PREFIX_RE.test(trimmed)
}

export function qtlMonitorFilename(
  studyId: string,
  sourceStore: QtlSourceStore,
  scenarioId: string,
  format: 'json' | 'markdown',
): string {
  const safe = (token: string) => token.replace(/[^A-Za-z0-9._-]/g, '_')
  const ext = format === 'markdown' ? 'md' : 'json'
  return `rbm-synthetic-qtl-monitor-${safe(studyId)}-${safe(sourceStore)}-${safe(scenarioId)}.${ext}`
}

export function computeTemporalDriftStatic(
  stageHalves: QtlStageHalves | null,
  evaluatedSubjects: number,
): QtlDriftDiagnostics {
  if (stageHalves === null || evaluatedSubjects === 0) {
    return {
      available: false,
      temporalDriftDetected: false,
      driftZ: null,
      zThreshold: 2.0,
      earlyEvents: null,
      earlyEvaluated: null,
      earlyRate: null,
      lateEvents: null,
      lateEvaluated: null,
      lateRate: null,
      interpretation: '尚无已评价受试者或未提供前后半程分段计数，暂不进行时间漂移检验。',
    }
  }

  const { earlyEvents, earlyEvaluated, lateEvents, lateEvaluated } = stageHalves
  const p1 = earlyEvents / earlyEvaluated
  const p2 = lateEvents / lateEvaluated
  const pPool = (earlyEvents + lateEvents) / (earlyEvaluated + lateEvaluated)
  const se = Math.sqrt(pPool * (1 - pPool) * (1 / earlyEvaluated + 1 / lateEvaluated))
  const zExact = se === 0 ? 0 : (p2 - p1) / se
  const driftDetected = Math.abs(zExact) > 2.0
  const driftZ = roundTo(zExact, 4)

  let interpretation: string
  if (driftDetected) {
    const direction = zExact > 0 ? '后半程上升' : '后半程下降'
    const followUp =
      zExact > 0
        ? '提示可换性假设可能受损，请人工核查近期偏离恶化或方案变化。'
        : '提示可换性假设可能受损，请人工核查是否属实际改善、延迟上报/裁决积压或方案变化。'
    interpretation =
      `检出显著时间漂移（${direction}，z_drift = ${zExact >= 0 ? '+' : ''}${zExact.toFixed(4)}，|z| > 2.0）：`
      + `前半程 ${earlyEvents}/${earlyEvaluated}（${(p1 * 100).toFixed(1)}%）对比后半程 `
      + `${lateEvents}/${lateEvaluated}（${(p2 * 100).toFixed(1)}%），${followUp}`
  } else {
    interpretation =
      `未检出显著两阶段时间漂移（z_drift = ${zExact >= 0 ? '+' : ''}${zExact.toFixed(4)}，|z| ≤ 2.0）：`
      + `前半程 ${earlyEvents}/${earlyEvaluated}（${(p1 * 100).toFixed(1)}%）对比后半程 `
      + `${lateEvents}/${lateEvaluated}（${(p2 * 100).toFixed(1)}%）。`
  }

  return {
    available: true,
    temporalDriftDetected: driftDetected,
    driftZ,
    zThreshold: 2.0,
    earlyEvents,
    earlyEvaluated,
    earlyRate: roundTo(p1, 4),
    lateEvents,
    lateEvaluated,
    lateRate: roundTo(p2, 4),
    interpretation,
  }
}

export function evaluateQtlMonitorStatic(params: QtlMonitorParams = {}): QtlMonitorDocument {
  const studyId = params.studyId ?? QTL_DEFAULT_STUDY_ID
  const sourceStore = params.sourceStore ?? QTL_DEFAULT_SOURCE_STORE
  const scenarioId = params.scenarioId ?? QTL_DEFAULT_SCENARIO_ID
  const defaultPrior = params.defaultPrior ?? QTL_DEFAULT_PRIOR_KEY

  if (!SYNTHETIC_STUDY_RE.test(studyId)) {
    fail422('NON_SYNTHETIC_STUDY', '研究级 QTL 预测监查仅支持 SYN-* 完全合成研究编号，已拒绝请求。')
  }
  if (sourceStore !== 'rbqm' && sourceStore !== 'ctq') {
    fail422('INVALID_SOURCE_STORE', 'sourceStore 仅支持字面量 rbqm 或 ctq，非法来源已拒绝。')
  }
  const scenario = SCENARIO_MAP.get(scenarioId)
  if (!scenario) {
    fail422('UNKNOWN_SCENARIO_ID', '未知的合成期中情景 scenarioId，请求已拒绝。')
  }
  if (defaultPrior !== 'jeffreys' && defaultPrior !== 'uniform') {
    fail422('INVALID_PRIOR_SELECTION', 'defaultPrior 仅支持字面量 jeffreys 或 uniform，请求已拒绝。')
  }

  const availableScenarios: QtlScenarioOption[] = SYN_QTL_SCENARIOS.map((item) => ({
    scenarioId: item.scenarioId,
    label: item.label,
    shortLabel: item.shortLabel,
    description: item.description,
    observedEvents: item.observedEvents,
    evaluatedSubjects: item.evaluatedSubjects,
    plannedTotalSubjects: item.plannedTotalSubjects,
    hasDriftAlertFixture: item.hasDriftAlertFixture,
  }))

  const baseMeta = {
    isSynthetic: true as const,
    dataSourceMode: 'synthetic' as const,
    readOnly: true as const,
    writesThresholds: false as const,
    autoCreateRiskDisabled: true as const,
    physicalSeparationMaintained: true as const,
    fellBackToRbqm: false as const,
    studyId,
    sourceStore,
    sourceStoreLabel: SOURCE_STORE_LABELS[sourceStore],
    scenarioId: scenario.scenarioId,
    scenarioLabel: scenario.label,
    scenarioDescription: scenario.description,
    countsOverridden: false,
    activePrior: defaultPrior,
    priorSelectionStatus: QTL_PRIOR_SELECTION_STATUS,
    priorSelectionDecisionRef: QTL_PRIOR_SELECTION_DECISION_REF,
    readOnlyPriorViewSwitchEnabled: true as const,
    priorSelectionNote: QTL_PRIOR_SELECTION_NOTE,
    disclaimer: QTL_DISCLAIMER,
    exchangeabilityDisclaimer: QTL_EXCHANGEABILITY_DISCLAIMER,
    demoBandDisclaimer: QTL_DEMO_BAND_DISCLAIMER,
    watermark: QTL_ARCHIVE_WATERMARK,
    availableScenarios,
    bandThresholds: {
      secondaryProbWarning: 0.2,
      actionProbAlert: 0.5,
      nonRegulatory: true as const,
    },
  }

  if (sourceStore === 'ctq') {
    return {
      ...baseMeta,
      hasApprovedProportionQtl: false,
      emptyStateReason: 'NO_APPROVED_CTQ_PLAN',
      emptyStateMessage:
        `离线静态演示模式（fallbackActive）未挂载在线 CtQ 监测计划存储，研究 ${studyId} 在 CtQ 已批计划中无可用比例型 QTL。`
        + '系统严格保持双存储物理分离，已返回显式空态，绝不静默回退到 RBQM 阈值库。',
      sourceRecord: null,
      threshold: null,
      minBreachEventsMStar: null,
      remainingBreachThresholdKStar: null,
      remainingSubjectsNRem: null,
      priorOnlyMode: null,
      observedRate: null,
      observedCrossedSecondaryLimit: null,
      observedCrossedActionLimit: null,
      observedThresholdStatus: null,
      observedThresholdStatusLabel: null,
      posteriorMean: null,
      posteriorSd: null,
      posteriorMeanJeffreys: null,
      posteriorSdJeffreys: null,
      posteriorMeanUniform: null,
      posteriorSdUniform: null,
      breachProbJeffreys: null,
      breachProbUniform: null,
      priorSensitivityDelta: null,
      predictiveBand: null,
      predictiveBandLabel: null,
      predictiveBandJeffreys: null,
      predictiveBandJeffreysLabel: null,
      predictiveBandUniform: null,
      predictiveBandUniformLabel: null,
      temporalDriftDetected: null,
      driftZ: null,
      counts: null,
      priors: null,
      drift: null,
    }
  }

  if (studyId !== QTL_DEFAULT_STUDY_ID) {
    fail422('NO_STUDY_QTL_RULE', `离线合成 RBQM 阈值库仅包含研究 ${QTL_DEFAULT_STUDY_ID} 的比例型 QTL 规则。`)
  }

  const warningThreshold = 0.0625
  const actionThreshold = 0.125
  const y = scenario.observedEvents
  const n = scenario.evaluatedSubjects
  const plannedTotal = scenario.plannedTotalSubjects
  const mStar = computeMinBreachEventsExact(plannedTotal, actionThreshold)
  const nRem = plannedTotal - n
  const kStar = Math.max(0, mStar - y)
  const priorOnlyMode = n === 0

  const jeffreys = computePriorExact(
    'jeffreys',
    'Jeffreys Beta(0.5, 0.5)',
    0.5,
    0.5,
    y,
    n,
    plannedTotal,
    mStar,
  )
  const uniform = computePriorExact(
    'uniform',
    'Uniform Beta(1, 1)',
    1.0,
    1.0,
    y,
    n,
    plannedTotal,
    mStar,
  )

  const jeffreysResult: QtlPriorResult = {
    ...jeffreys.result,
    isDefaultPrior: true,
    isActiveReference: defaultPrior === 'jeffreys',
    selectionStatus: 'confirmed_default_prior',
  }
  const uniformResult: QtlPriorResult = {
    ...uniform.result,
    isDefaultPrior: false,
    isActiveReference: defaultPrior === 'uniform',
    selectionStatus: 'side_by_side_sensitivity_reference',
  }
  const activeResult = defaultPrior === 'jeffreys' ? jeffreysResult : uniformResult

  const observedRate = priorOnlyMode ? null : roundTo(y / n, 6)
  const warnParts = parseExactDecimalParts(warningThreshold)
  const actParts = parseExactDecimalParts(actionThreshold)
  const crossedAction = !priorOnlyMode && BigInt(y) * actParts.denom >= BigInt(n) * actParts.num
  const crossedSecondary = !priorOnlyMode && BigInt(y) * warnParts.denom >= BigInt(n) * warnParts.num
  const observedStatus: QtlObservedThresholdStatus = priorOnlyMode
    ? 'no_evaluated_subjects'
    : crossedAction
      ? 'action_limit_breached'
      : crossedSecondary
        ? 'secondary_limit_breached'
        : 'within_secondary_limit'

  const drift = computeTemporalDriftStatic(scenario.stageHalves, n)

  return {
    ...baseMeta,
    hasApprovedProportionQtl: true,
    emptyStateReason: null,
    emptyStateMessage: null,
    sourceRecord: {
      store: 'rbqm',
      storeLabel: SOURCE_STORE_LABELS.rbqm,
      configVersion: 'v1',
      studyId: QTL_DEFAULT_STUDY_ID,
      operator: '合成质量员甲',
      thresholdId: 'THR-QTL-PD-V1',
      ctqId: 'CTQ-PD',
      metric: 'important_pd_proportion',
      dimension: 'IMPORTANT_PD_PROPORTION',
      unit: 'proportion',
      warningThreshold,
      actionThreshold,
      rationale: '合成研究级 QTL。重要方案偏离比例行动阈为 0.125。',
    },
    threshold: {
      metric: 'important_pd_proportion',
      title: 'IMPORTANT_PD_PROPORTION',
      unit: 'proportion',
      warningThreshold,
      actionThreshold,
      breachComparator: '>=',
      sourceStore: 'rbqm',
      sourceStoreLabel: SOURCE_STORE_LABELS.rbqm,
      versionRef: 'v1',
      ruleId: 'THR-QTL-PD-V1',
    },
    minBreachEventsMStar: mStar,
    remainingBreachThresholdKStar: kStar,
    remainingSubjectsNRem: nRem,
    priorOnlyMode,
    observedRate,
    observedCrossedSecondaryLimit: crossedSecondary,
    observedCrossedActionLimit: crossedAction,
    observedThresholdStatus: observedStatus,
    observedThresholdStatusLabel: OBSERVED_LABELS[observedStatus],
    posteriorMean: activeResult.posteriorMean,
    posteriorSd: activeResult.posteriorSd,
    posteriorMeanJeffreys: jeffreysResult.posteriorMean,
    posteriorSdJeffreys: jeffreysResult.posteriorSd,
    posteriorMeanUniform: uniformResult.posteriorMean,
    posteriorSdUniform: uniformResult.posteriorSd,
    breachProbJeffreys: jeffreysResult.breachProb,
    breachProbUniform: uniformResult.breachProb,
    priorSensitivityDelta: roundTo(uniform.exactProb - jeffreys.exactProb, 4),
    predictiveBand: activeResult.predictiveBand,
    predictiveBandLabel: activeResult.predictiveBandLabel,
    predictiveBandJeffreys: jeffreysResult.predictiveBand,
    predictiveBandJeffreysLabel: jeffreysResult.predictiveBandLabel,
    predictiveBandUniform: uniformResult.predictiveBand,
    predictiveBandUniformLabel: uniformResult.predictiveBandLabel,
    temporalDriftDetected: drift.temporalDriftDetected,
    driftZ: drift.driftZ,
    counts: {
      observedEvents: y,
      evaluatedSubjects: n,
      plannedTotalSubjects: plannedTotal,
      remainingSubjects: nRem,
      enrollmentProgressPct: roundTo((n / plannedTotal) * 100, 2),
      observedRate,
      minBreachEventsMStar: mStar,
      remainingBreachThresholdKStar: kStar,
      priorOnlyMode,
    },
    priors: {
      jeffreys: jeffreysResult,
      uniform: uniformResult,
    },
    drift,
  }
}

function formatPyFloat(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(value)
}

export function renderQtlMonitorMarkdownStatic(
  document: QtlMonitorDocument,
  exportedAt: string,
): string {
  const countsOverridden = document.countsOverridden === true
  const scenarioLine = countsOverridden
    ? `- scenarioId: ${document.scenarioId} (${document.scenarioLabel}；已由自定义查询参数覆盖计数，非默认情景原始计数)`
    : `- scenarioId: ${document.scenarioId} (${document.scenarioLabel})`
  const lines = [
    `# 研究级 QTL 二级预警限与确定性 Beta-Binomial 后验预测越界监查归档（${document.studyId}）`,
    '',
    `> **合成数据声明**：${document.disclaimer}`,
    `> **归档水印**：${document.watermark}`,
    `> **可换性假设声明**：${document.exchangeabilityDisclaimer}`,
    `> **先验选型口径（已确认）**：${document.priorSelectionNote}`,
    `> **演示分带与只读声明**：${document.demoBandDisclaimer}`,
    '',
    '## 1. 监查元数据与双存储隔离',
    `- exportedAt: ${exportedAt}`,
    `- studyId: ${document.studyId}`,
    `- sourceStore: ${document.sourceStore} (${document.sourceStoreLabel})`,
    scenarioLine,
    `- countsOverridden: ${countsOverridden ? 'true' : 'false'}`,
    `- hasApprovedProportionQtl: ${document.hasApprovedProportionQtl ? 'true' : 'false'}`,
    `- physicalSeparationMaintained: ${document.physicalSeparationMaintained ? 'true' : 'false'}`,
    `- fellBackToRbqm: ${document.fellBackToRbqm ? 'true' : 'false'}`,
    `- readOnly: ${document.readOnly ? 'true' : 'false'}`,
    `- writesThresholds: ${document.writesThresholds ? 'true' : 'false'}`,
    `- activePrior: ${document.activePrior}`,
    `- priorSelectionStatus: ${document.priorSelectionStatus}`,
    `- priorSelectionDecisionRef: ${document.priorSelectionDecisionRef}`,
    `- readOnlyPriorViewSwitchEnabled: ${document.readOnlyPriorViewSwitchEnabled ? 'true' : 'false'}`,
  ]

  if (!document.hasApprovedProportionQtl || !document.threshold || !document.counts || !document.priors || !document.drift) {
    lines.push(
      '',
      '## 2. 显式空态说明（未回退 RBQM 阈值库）',
      `- emptyStateReason: ${document.emptyStateReason ?? 'NO_APPROVED_CTQ_PLAN'}`,
      `- emptyStateMessage: ${document.emptyStateMessage ?? ''}`,
      '',
    )
    return lines.join('\n')
  }

  const { threshold, counts, priors, drift } = document
  const { jeffreys, uniform } = priors
  const observedRateText = counts.observedRate === null ? 'null (priorOnlyMode=true)' : counts.observedRate.toFixed(4)
  const driftZText = drift.driftZ === null ? 'null' : drift.driftZ.toFixed(4)
  const delta = document.priorSensitivityDelta ?? 0
  const deltaText = `${delta >= 0 ? '+' : ''}${delta.toFixed(4)}`

  lines.push(
    '',
    '## 2. 研究级 QTL 阈值与期中进度',
    `- metric: ${threshold.metric}`,
    `- title: ${threshold.title}`,
    `- unit: ${threshold.unit}`,
    `- versionRef: ${threshold.versionRef ?? 'null'}`,
    `- ruleId: ${threshold.ruleId ?? 'null'}`,
    `- warningThreshold (secondary limit): ${threshold.warningThreshold}`,
    `- actionThreshold (QTL action limit): ${threshold.actionThreshold}`,
    `- breachComparator: ${threshold.breachComparator}`,
    `- observedEvents (y): ${counts.observedEvents}`,
    `- evaluatedSubjects (n): ${counts.evaluatedSubjects}`,
    `- plannedTotalSubjects (N_total): ${counts.plannedTotalSubjects}`,
    `- remainingSubjectsNRem (N_rem): ${counts.remainingSubjects}`,
    `- enrollmentProgressPct: ${formatPyFloat(counts.enrollmentProgressPct)}%`,
    `- observedRate: ${observedRateText}`,
    `- priorOnlyMode: ${document.priorOnlyMode ? 'true' : 'false'}`,
    `- minBreachEventsMStar (M*): ${document.minBreachEventsMStar}`,
    `- remainingBreachThresholdKStar (k*): ${document.remainingBreachThresholdKStar}`,
    `- observedThresholdStatus: ${document.observedThresholdStatus} (${document.observedThresholdStatusLabel})`,
    '',
    '## 3. 精确闭式 Beta-Binomial 后验预测结果（双先验并列）',
    '',
    '| 先验模型 | 先验参数 | 后验均值 | 后验标准差 | 终期越界概率 P_breach | 演示预测分带 | 状态说明 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    `| ${jeffreys.label} | Beta(${formatPyFloat(jeffreys.alpha0)}, ${formatPyFloat(jeffreys.beta0)}) | ${jeffreys.posteriorMean.toFixed(4)} | ${jeffreys.posteriorSd.toFixed(4)} | ${jeffreys.breachProb.toFixed(4)} | ${jeffreys.predictiveBand} (${jeffreys.predictiveBandLabel}) | 默认弱信息先验（已确认选型） |`,
    `| ${uniform.label} | Beta(${formatPyFloat(uniform.alpha0)}, ${formatPyFloat(uniform.beta0)}) | ${uniform.posteriorMean.toFixed(4)} | ${uniform.posteriorSd.toFixed(4)} | ${uniform.breachProb.toFixed(4)} | ${uniform.predictiveBand} (${uniform.predictiveBandLabel}) | 敏感度并列参照 |`,
    '',
    `- breachProbJeffreys: ${(document.breachProbJeffreys ?? 0).toFixed(4)}`,
    `- breachProbUniform: ${(document.breachProbUniform ?? 0).toFixed(4)}`,
    `- priorSensitivityDelta (Uniform - Jeffreys): ${deltaText}`,
    `- posteriorMean: ${(document.posteriorMean ?? 0).toFixed(4)}`,
    `- posteriorSd: ${(document.posteriorSd ?? 0).toFixed(4)}`,
    `- predictiveBand: ${document.predictiveBand}`,
    `- predictiveBandJeffreys: ${document.predictiveBandJeffreys}`,
    `- predictiveBandUniform: ${document.predictiveBandUniform}`,
    '',
    '## 4. 两阶段时间漂移诊断（可换性核查）',
    `- driftAvailable: ${drift.available ? 'true' : 'false'}`,
    `- temporalDriftDetected: ${drift.temporalDriftDetected ? 'true' : 'false'}`,
    `- driftZ: ${driftZText}`,
    `- zThreshold: ${formatPyFloat(drift.zThreshold)}`,
  )
  if (drift.available && drift.earlyRate !== null && drift.lateRate !== null) {
    lines.push(
      `- earlyHalf: ${drift.earlyEvents}/${drift.earlyEvaluated} (${drift.earlyRate.toFixed(4)})`,
      `- lateHalf: ${drift.lateEvents}/${drift.lateEvaluated} (${drift.lateRate.toFixed(4)})`,
    )
  }
  lines.push(`- interpretation: ${drift.interpretation}`, '')
  return lines.join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isQtlMonitorDocument(value: unknown): value is QtlMonitorDocument {
  if (!isRecord(value)) return false
  if (
    value.isSynthetic !== true
    || value.dataSourceMode !== 'synthetic'
    || value.readOnly !== true
    || value.writesThresholds !== false
    || value.physicalSeparationMaintained !== true
    || value.fellBackToRbqm !== false
    || value.readOnlyPriorViewSwitchEnabled !== true
    || value.priorSelectionStatus !== QTL_PRIOR_SELECTION_STATUS
    || typeof value.priorSelectionDecisionRef !== 'string'
    || value.priorSelectionDecisionRef.length === 0
    || typeof value.studyId !== 'string'
    || !SYNTHETIC_STUDY_RE.test(value.studyId)
    || (value.sourceStore !== 'rbqm' && value.sourceStore !== 'ctq')
    || typeof value.hasApprovedProportionQtl !== 'boolean'
    || !Array.isArray(value.availableScenarios)
  ) {
    return false
  }
  if (!value.hasApprovedProportionQtl) {
    return (
      typeof value.emptyStateReason === 'string'
      && typeof value.emptyStateMessage === 'string'
      && value.threshold === null
      && value.priors === null
    )
  }
  return (
    isRecord(value.threshold)
    && value.threshold.unit === 'proportion'
    && isRecord(value.counts)
    && isRecord(value.priors)
    && isRecord(value.priors.jeffreys)
    && isRecord(value.priors.uniform)
    && isRecord(value.drift)
    && typeof value.breachProbJeffreys === 'number'
    && typeof value.breachProbUniform === 'number'
  )
}
