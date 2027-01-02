import { ApiError, apiGetStrict } from '../api/client'
import {
  isStaticFallbackEnabled,
  shouldFallbackOnNetworkError,
  shouldFallbackOnStaticHostResponse,
} from '../api/staticFallback'
import {
  DEFAULT_PRESET_SCENARIOS,
  MAX_DEMO_SIGNAL_BUDGET,
  SYNTHETIC_OPTIMIZER_STUDY_ID,
  evaluateResourceOptimizerStatic,
  isResourceOptimizerResult,
  type ResourceOptimizerResult,
} from './resourceOptimizerStatic'

export const MAX_BUDGET_LADDER_TIERS = 80
export const NON_CLINICAL_DISCLAIMER =
  '完全合成商务规划演示，非临床或监管最优，试算不写回任何已绑定阈值'

const QUERY_KEYS = new Set(['studyId', 'minBudget', 'maxBudget', 'step', 'budgets', 'format'])
const ASCII_UINT_RE = /^[0-9]{1,6}$/
const DUPLICATE_CODES: Record<string, string> = {
  format: 'DUPLICATE_FORMAT',
  studyId: 'SYNTHETIC_BENCHMARK_REQUIRED',
  budgets: 'DUPLICATE_BUDGET',
  minBudget: 'DUPLICATE_BUDGET_PARAM',
  maxBudget: 'DUPLICATE_BUDGET_PARAM',
  step: 'DUPLICATE_BUDGET_PARAM',
}

export interface ConflictingHardConstraint {
  indicatorId: string
  name: string
  hardFloorTier: string
  minimumSignals: number
  rationale: string
}

export interface BudgetExactGap {
  baselineGapToExact: number | null
  greedyGapToExact: number | null
  localSearchGapToExact: number | null
  exactBenchmarkGapToExact: number | null
}

export interface BudgetAdjacentGain {
  fromMaxSignals: number
  toMaxSignals: number
  addedSignals: number
  greedyCoverageDelta: number
  localSearchCoverageDelta: number
  exactCoverageDelta: number
}

export interface BudgetBriefTier {
  maxSignals: number
  feasible: boolean
  statusLabel: '预算可行' | '预算不可行'
  infeasibleReasonCode: string | null
  infeasibleMessage: string | null
  conflictingHardConstraints: ConflictingHardConstraint[] | null
  greedyScore: number | null
  localSearchScore: number | null
  exactScore: number | null
  exactGap: BudgetExactGap | null
  adjacentGain: BudgetAdjacentGain | null
  evaluation: ResourceOptimizerResult
}

export interface BudgetBrief {
  isSynthetic: true
  readOnly: true
  writesThresholds: false
  studyId: string
  studyTitle: string
  seed: number
  budgetUnit: 'reviewable_signals'
  budgetUnitLabel: '最大可复核信号条数'
  bannerDisclaimer: string
  nonClinicalDisclaimer: typeof NON_CLINICAL_DISCLAIMER
  exactBenchmarkDisclaimer: string
  ladderKind: 'preset' | 'list' | 'range'
  minBudget: number
  maxBudget: number
  step: number | null
  requestedBudgets: number[]
  tierCount: number
  feasibleTierCount: number
  infeasibleTierCount: number
  maxLadderTiers: number
  tiers: BudgetBriefTier[]
}

export interface BudgetBriefEnvelope {
  data: BudgetBrief
  fallbackActive: boolean
}

interface BudgetBriefSpec {
  kind: 'preset' | 'list' | 'range'
  studyId: string
  budgets?: number[]
  minBudget?: number
  maxBudget?: number
  step?: number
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBudgetToken(raw: string): number {
  if (raw.length === 0 || raw.length > 6 || !ASCII_UINT_RE.test(raw)) {
    fail422(
      'INVALID_SIGNAL_BUDGET',
      `最大可复核信号条数必须为 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 的纯正整数字符串。`,
    )
  }
  const parsed = Number(raw)
  if (parsed < 1 || parsed > MAX_DEMO_SIGNAL_BUDGET) {
    fail422(
      'INVALID_SIGNAL_BUDGET',
      `最大可复核信号条数必须介于 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 条之间。`,
    )
  }
  return parsed
}

function parseBudgetList(raw: string): number[] {
  if (raw === '' || raw.startsWith(',') || raw.endsWith(',') || raw.includes(',,')) {
    fail422('INVALID_SIGNAL_BUDGET', '预算档位列表必须是逗号分隔的正整数。')
  }
  const budgets = raw.split(',').map(parseBudgetToken)
  if (new Set(budgets).size !== budgets.length) {
    fail422('DUPLICATE_BUDGET', '预算档位列表含重复档位，请求已拒绝。')
  }
  const sorted = [...budgets].sort((a, b) => a - b)
  if (budgets.some((value, index) => value !== sorted[index])) {
    fail422('INVALID_BUDGET_RANGE', '预算档位列表必须严格递增，逆序请求已拒绝。')
  }
  if (budgets.length > MAX_BUDGET_LADDER_TIERS) {
    fail422('BUDGET_SPAN_EXCEEDED', `预算档位跨度超过上限 ${MAX_BUDGET_LADDER_TIERS} 档，请求已拒绝。`)
  }
  return budgets
}

export function parseBudgetBriefQuery(rawQuery: string): { format: 'json' | 'markdown'; spec: BudgetBriefSpec } {
  const seen: Record<string, string> = {}
  if (rawQuery !== '') {
    const segments = rawQuery.split('&')
    if (segments.some((segment) => segment === '' || !segment.includes('='))) {
      fail422('INVALID_BUDGET_BRIEF_QUERY', '跨预算简报查询参数格式非法，已拒绝请求。')
    }
    for (const segment of segments) {
      const eq = segment.indexOf('=')
      const key = segment.slice(0, eq)
      const value = segment.slice(eq + 1)
      if (key.includes('%') || key.includes('+') || !QUERY_KEYS.has(key)) {
        fail422(
          'UNKNOWN_QUERY_PARAM',
          '跨预算简报仅支持 studyId、minBudget、maxBudget、step、budgets 与 format，未知或编码参数已拒绝。',
        )
      }
      if (key in seen) {
        fail422(DUPLICATE_CODES[key], `不支持重复传入多个 ${key} 参数，请求已拒绝。`)
      }
      if (value.includes('%') || value.includes('+')) {
        fail422('INVALID_BUDGET_BRIEF_QUERY', '跨预算简报不接受百分号编码或加号替换的查询值，请求已拒绝。')
      }
      seen[key] = value
    }
  }

  const selectedFormat = seen.format ?? 'json'
  if (selectedFormat !== 'json' && selectedFormat !== 'markdown') {
    fail422('INVALID_EXPORT_FORMAT', 'format 仅支持字面量 json 或 markdown，非法参数已拒绝。')
  }

  let studyId = SYNTHETIC_OPTIMIZER_STUDY_ID
  if ('studyId' in seen) {
    const cleaned = seen.studyId.trim()
    if (!cleaned.startsWith('SYN-') || cleaned !== SYNTHETIC_OPTIMIZER_STUDY_ID) {
      fail422(
        'SYNTHETIC_BENCHMARK_REQUIRED',
        '资源约束阈值寻优仅支持只读合成规划基准 SYN-STUDY-OPT-001，拒绝非合成或未注册研究编号。',
      )
    }
    studyId = SYNTHETIC_OPTIMIZER_STUDY_ID
  }

  const hasList = 'budgets' in seen
  const hasRange = 'minBudget' in seen || 'maxBudget' in seen || 'step' in seen
  if (hasList && hasRange) {
    fail422('MIXED_BUDGET_SPEC', '预算列表与区间参数不能同时传入，请求已拒绝。')
  }

  if (hasList) {
    return { format: selectedFormat, spec: { kind: 'list', studyId, budgets: parseBudgetList(seen.budgets) } }
  }
  if (hasRange) {
    if (!('minBudget' in seen) || !('maxBudget' in seen)) {
      fail422('INVALID_BUDGET_RANGE', '预算区间必须同时给出 minBudget 与 maxBudget。')
    }
    const minBudget = parseBudgetToken(seen.minBudget)
    const maxBudget = parseBudgetToken(seen.maxBudget)
    const step = 'step' in seen ? parseBudgetToken(seen.step) : 1
    if (minBudget > maxBudget) {
      fail422('INVALID_BUDGET_RANGE', '预算区间逆序（minBudget > maxBudget），请求已拒绝。')
    }
    if ((maxBudget - minBudget) % step !== 0) {
      fail422('BUDGET_STEP_MISALIGNED', '步长无法对齐区间上界，请求已拒绝。')
    }
    const tierCount = Math.floor((maxBudget - minBudget) / step) + 1
    if (tierCount > MAX_BUDGET_LADDER_TIERS) {
      fail422('BUDGET_SPAN_EXCEEDED', `预算档位跨度超过上限 ${MAX_BUDGET_LADDER_TIERS} 档，请求已拒绝。`)
    }
    return { format: selectedFormat, spec: { kind: 'range', studyId, minBudget, maxBudget, step } }
  }
  return { format: selectedFormat, spec: { kind: 'preset', studyId } }
}

function score(plan: { weightedCoverage: number } | null): number | null {
  return plan === null ? null : plan.weightedCoverage
}

function tierRow(evaluation: ResourceOptimizerResult, previous: BudgetBriefTier | null): BudgetBriefTier {
  const feasible = evaluation.feasible === true
  const greedy = evaluation.greedy
  const localSearch = evaluation.localSearch
  const exact = evaluation.exactBenchmark
  const baseline = evaluation.baselineMedium
  let conflicting: ConflictingHardConstraint[] | null = null
  let exactGap: BudgetExactGap | null = null
  if (feasible && greedy && localSearch && exact && baseline) {
    exactGap = {
      baselineGapToExact: baseline.gapToExact,
      greedyGapToExact: greedy.gapToExact,
      localSearchGapToExact: localSearch.gapToExact,
      exactBenchmarkGapToExact: exact.gapToExact,
    }
  } else {
    conflicting = evaluation.hardConstraints.map((item) => ({
      indicatorId: item.indicatorId,
      name: item.name,
      hardFloorTier: item.hardFloorTier,
      minimumSignals: item.minimumSignals,
      rationale: item.rationale,
    }))
  }

  let adjacent: BudgetAdjacentGain | null = null
  if (
    previous
    && previous.feasible
    && feasible
    && greedy
    && localSearch
    && exact
    && previous.evaluation.greedy
    && previous.evaluation.localSearch
    && previous.evaluation.exactBenchmark
  ) {
    adjacent = {
      fromMaxSignals: previous.maxSignals,
      toMaxSignals: evaluation.maxSignals,
      addedSignals: evaluation.maxSignals - previous.maxSignals,
      greedyCoverageDelta: greedy.weightedCoverage - previous.evaluation.greedy.weightedCoverage,
      localSearchCoverageDelta: localSearch.weightedCoverage - previous.evaluation.localSearch.weightedCoverage,
      exactCoverageDelta: exact.weightedCoverage - previous.evaluation.exactBenchmark.weightedCoverage,
    }
  }

  return {
    maxSignals: evaluation.maxSignals,
    feasible,
    statusLabel: feasible ? '预算可行' : '预算不可行',
    infeasibleReasonCode: evaluation.infeasibleReasonCode,
    infeasibleMessage: evaluation.infeasibleMessage,
    conflictingHardConstraints: conflicting,
    greedyScore: score(greedy),
    localSearchScore: score(localSearch),
    exactScore: score(exact),
    exactGap,
    adjacentGain: adjacent,
    evaluation,
  }
}

export function evaluateBudgetBriefStatic(rawQuery: string): BudgetBrief {
  const { spec } = parseBudgetBriefQuery(rawQuery)
  let budgets: number[]
  let minBudget: number
  let maxBudget: number
  let step: number | null
  if (spec.kind === 'preset') {
    budgets = DEFAULT_PRESET_SCENARIOS.map((item) => item.maxSignals)
    minBudget = budgets[0]
    maxBudget = budgets[budgets.length - 1]
    step = null
  } else if (spec.kind === 'list') {
    budgets = spec.budgets ?? []
    minBudget = budgets[0]
    maxBudget = budgets[budgets.length - 1]
    step = null
  } else {
    minBudget = spec.minBudget ?? 0
    maxBudget = spec.maxBudget ?? 0
    step = spec.step ?? 1
    budgets = []
    for (let budget = minBudget; budget <= maxBudget; budget += step) budgets.push(budget)
  }

  const evaluations = budgets.map((budget) => evaluateResourceOptimizerStatic(spec.studyId, budget))
  const tiers: BudgetBriefTier[] = []
  for (const evaluation of evaluations) {
    tiers.push(tierRow(evaluation, tiers.length > 0 ? tiers[tiers.length - 1] : null))
  }
  const anchor = evaluations[0]
  return {
    isSynthetic: true,
    readOnly: true,
    writesThresholds: false,
    studyId: anchor.studyId,
    studyTitle: anchor.studyTitle,
    seed: anchor.seed,
    budgetUnit: anchor.budgetUnit,
    budgetUnitLabel: anchor.budgetUnitLabel,
    bannerDisclaimer: anchor.bannerDisclaimer,
    nonClinicalDisclaimer: NON_CLINICAL_DISCLAIMER,
    exactBenchmarkDisclaimer: anchor.exactBenchmarkDisclaimer,
    ladderKind: spec.kind,
    minBudget,
    maxBudget,
    step,
    requestedBudgets: budgets,
    tierCount: tiers.length,
    feasibleTierCount: tiers.filter((tier) => tier.feasible).length,
    infeasibleTierCount: tiers.filter((tier) => !tier.feasible).length,
    maxLadderTiers: MAX_BUDGET_LADDER_TIERS,
    tiers,
  }
}

function markdownScalar(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return String(value)
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return value.replace(/\r/g, ' ').replace(/\n/g, ' ')
  return JSON.stringify(value)
}

function appendLeaves(value: unknown, prefix: string, lines: string[]): void {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      lines.push(`- ${prefix}: []`)
      return
    }
    value.forEach((child, index) => appendLeaves(child, `${prefix}[${index}]`, lines))
    return
  }
  if (isRecord(value)) {
    for (const key of Object.keys(value).sort()) {
      const childPrefix = prefix ? `${prefix}.${key}` : key
      appendLeaves(value[key], childPrefix, lines)
    }
    return
  }
  lines.push(`- ${prefix}: ${markdownScalar(value)}`)
}

export function renderBudgetBriefMarkdown(document: BudgetBrief, exportedAt: string): string {
  const lines = [
    `# ${NON_CLINICAL_DISCLAIMER}`,
    '',
    `- exportedAt: ${exportedAt}`,
  ]
  appendLeaves(document, '', lines)
  lines.push('')
  return lines.join('\n')
}

export function budgetBriefFilename(studyId: string): string {
  return `rbm-synthetic-budget-brief-${studyId}.md`
}

export function isBudgetBrief(value: unknown): value is BudgetBrief {
  if (!isRecord(value)) return false
  if (
    value.isSynthetic !== true
    || value.readOnly !== true
    || value.writesThresholds !== false
    || value.nonClinicalDisclaimer !== NON_CLINICAL_DISCLAIMER
    || !Array.isArray(value.tiers)
    || value.tiers.length < 1
  ) {
    return false
  }
  return value.tiers.every((tier) => {
    if (!isRecord(tier)) return false
    const labelOk = tier.statusLabel === '预算可行' || tier.statusLabel === '预算不可行'
    return labelOk && typeof tier.maxSignals === 'number' && isResourceOptimizerResult(tier.evaluation)
  })
}

function unwrapBrief(payload: unknown): BudgetBrief {
  if (!isRecord(payload) || payload.isSynthetic !== true || !('data' in payload)) {
    throw new Error('budget brief envelope mismatch')
  }
  const data = payload.data
  if (!isBudgetBrief(data)) throw new Error('budget brief contract mismatch')
  return data
}

export async function fetchBudgetBrief(rawQuery: string): Promise<BudgetBriefEnvelope> {
  const path = `/api/rbqm/resource-optimizer/budget-brief?${rawQuery}`
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()

  if (!isStaticFallbackEnabled()) {
    const raw = await apiGetStrict<unknown>(path)
    return { data: unwrapBrief(raw), fallbackActive: isRecord(raw) && raw.fallbackActive === true }
  }

  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      return { data: evaluateBudgetBriefStatic(rawQuery), fallbackActive: true }
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text) {
    const parsed = JSON.parse(text) as unknown
    return { data: unwrapBrief(parsed), fallbackActive: isRecord(parsed) && parsed.fallbackActive === true }
  }
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    return { data: evaluateBudgetBriefStatic(rawQuery), fallbackActive: true }
  }
  throw new ApiError(res.status, text || res.statusText)
}

export async function fetchBudgetBriefMarkdown(rawQuery: string, document: BudgetBrief): Promise<string> {
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  const path = `/api/rbqm/resource-optimizer/budget-brief?${rawQuery}${rawQuery.includes('format=') ? '' : '&format=markdown'}`
  if (!isStaticFallbackEnabled()) {
    const res = await fetch(`${base}${path}`, { headers: { Accept: 'text/markdown' } })
    const text = await res.text()
    if (!res.ok) throw new ApiError(res.status, text || res.statusText)
    return text
  }
  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'text/markdown' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      return renderBudgetBriefMarkdown(document, exportedAt)
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text.includes(NON_CLINICAL_DISCLAIMER)) return text
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    return renderBudgetBriefMarkdown(document, exportedAt)
  }
  throw new ApiError(res.status, text || res.statusText)
}
