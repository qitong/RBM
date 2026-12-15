import { ApiError } from '../api/client'

export type OptimizerTierKey = 'wide' | 'medium' | 'strict'

export interface OptimizerTierSpec {
  tier: OptimizerTierKey
  tierLabel: '宽档' | '中档' | '严档'
  thresholdText: string
  reviewSignals: number
  highRiskSignals: number
  falsePositiveSignals: number
  weightedCoverage: number
  allowed: boolean
}

export interface OptimizerIndicator {
  id: string
  name: string
  scope: 'site_kri' | 'study_qtl'
  category: string
  unit: string
  severityWeight: number
  hardFloorProtected: boolean
  hardFloorTier: 'medium' | null
  allowedTiers: OptimizerTierKey[]
  description: string
  tiers: Record<OptimizerTierKey, OptimizerTierSpec>
}

export interface OptimizerHardConstraint {
  indicatorId: string
  name: string
  scope: 'site_kri' | 'study_qtl'
  category: string
  hardFloorTier: 'medium'
  hardFloorLabel: string
  thresholdText: string
  unit: string
  minimumSignals: number
  highRiskSignals: number
  falsePositiveSignals: number
  weightedCoverage: number
  rationale: string
}

export interface OptimizerPresetScenario {
  id: string
  label: string
  shortLabel: string
  maxSignals: number
  badge: string
  description: string
}

export interface OptimizerTransitionItem {
  indicatorId: string
  indicatorName: string
  fromTier: OptimizerTierKey
  toTier: OptimizerTierKey
  fromTierLabel: string
  toTierLabel: string
  signalDelta: number
  coverageDelta: number
}

export interface OptimizerImprovementStep {
  stepIndex: number
  moveType: 'single_upgrade' | 'swap_1_down_1_up' | 'swap_1_down_2_up'
  moveLabel: string
  relaxed: OptimizerTransitionItem[]
  tightened: OptimizerTransitionItem[]
  netSignalDelta: number
  netCoverageGain: number
  signalsAfter: number
  coverageAfter: number
  explanation: string
}

export interface OptimizerIndicatorSelection {
  indicatorId: string
  indicatorName: string
  category: string
  scope: 'site_kri' | 'study_qtl'
  hardFloorProtected: boolean
  hardFloorTier: 'medium' | null
  tier: OptimizerTierKey
  tierLabel: '宽档' | '中档' | '严档'
  thresholdText: string
  unit: string
  reviewSignals: number
  highRiskSignals: number
  falsePositiveSignals: number
  weightedCoverage: number
  strictCoverage: number
  uncoveredGap: number
  diffFromBaseline: 'tighter' | 'same' | 'wider'
}

export interface OptimizerUncoveredRisk {
  indicatorId: string
  indicatorName: string
  category: string
  hardFloorProtected: boolean
  selectedTier: OptimizerTierKey
  selectedTierLabel: string
  selectedThresholdText: string
  strictThresholdText: string
  currentCoverage: number
  strictCoverage: number
  uncoveredGap: number
  additionalSignalsToStrict: number
  note: string
}

export interface OptimizerMethodPlan {
  methodId: 'baseline_medium' | 'greedy' | 'local_search' | 'exact_benchmark'
  methodLabel: string
  withinBudget: boolean
  overBudgetSignals: number
  hardConstraintsSatisfied: boolean
  usedSignals: number
  remainingSignals: number
  highRiskSignals: number
  falsePositiveSignals: number
  weightedCoverage: number
  maxPossibleCoverage: number
  coveragePct: number
  uncoveredRiskGap: number
  gapToExact: number | null
  optimalityRatio: number | null
  netGainVsGreedy: number
  vsBaseline: {
    signalDelta: number
    coverageDelta: number
    falsePositiveDelta: number
    baselineWithinBudget: boolean
    summary: string
  }
  selections: OptimizerIndicatorSelection[]
  uncoveredRisks: OptimizerUncoveredRisk[]
  improvementSteps: OptimizerImprovementStep[]
  recommendationSummary: string
}

export interface ResourceOptimizerResult {
  isSynthetic: true
  readOnly: true
  studyId: string
  studyTitle: string
  seed: number
  bannerDisclaimer: string
  exactBenchmarkDisclaimer: string
  budgetUnit: 'reviewable_signals'
  budgetUnitLabel: '最大可复核信号条数'
  defaultMaxSignals: number
  maxAllowedSignals: number
  maxSignals: number
  minimumRequiredSignals: number
  hardFloorOnlySignals: number
  operationalMinimumSignals: number
  baselineMediumSignals: number
  allStrictSignals: number
  maxPossibleCoverage: number
  minimumHardFloorCoverage: number
  shortfallSignals: number
  feasible: boolean
  infeasibleReasonCode: 'BUDGET_BELOW_HARD_CONSTRAINTS' | null
  infeasibleMessage: string | null
  totalGridCombinations: number
  hardFloorValidCombinations: number
  budgetFeasibleCombinations: number
  hardConstraints: OptimizerHardConstraint[]
  indicators: OptimizerIndicator[]
  presetScenarios: OptimizerPresetScenario[]
  baselineMedium: OptimizerMethodPlan | null
  greedy: OptimizerMethodPlan | null
  localSearch: OptimizerMethodPlan | null
  exactBenchmark: OptimizerMethodPlan | null
}

export const SYNTHETIC_OPTIMIZER_STUDY_ID = 'SYN-STUDY-OPT-001'
export const SYNTHETIC_OPTIMIZER_STUDY_TITLE = '完全合成多中心临床监查资源规划基准研究'
export const SYNTHETIC_OPTIMIZER_SEED = 42
export const OPTIMIZER_BUDGET_UNIT = 'reviewable_signals' as const
export const OPTIMIZER_BUDGET_UNIT_LABEL = '最大可复核信号条数' as const
export const DEFAULT_DEMO_MAX_SIGNALS = 46
export const MAX_DEMO_SIGNAL_BUDGET = 10000
const MAX_SIGNAL_DIGITS = 6

export const OPTIMIZER_BANNER_DISCLAIMER =
  '完全合成商务规划演示（SYN-STUDY-OPT-001 · seed=42）— 非临床或监管最优，试算全程只读、不写回 CtQ 或 RBQM 任何已绑定阈值'

export const EXACT_BENCHMARK_DISCLAIMER =
  '小规模 6×3（3^6 = 729 组）合成离散网格穷举仅作方法近似差距核验基准；大规模真实指标空间不要求亦不宣称证明全局最优。'

const TIER_KEYS: readonly OptimizerTierKey[] = ['wide', 'medium', 'strict']
const TIER_LABELS: Record<OptimizerTierKey, '宽档' | '中档' | '严档'> = {
  wide: '宽档',
  medium: '中档',
  strict: '严档',
}
const ASCII_UINT_RE = /^[0-9]{1,6}$/

interface RawTier {
  thresholdText: string
  reviewSignals: number
  highRiskSignals: number
  falsePositiveSignals: number
  weightedCoverage: number
}

interface RawIndicator {
  id: string
  name: string
  scope: 'site_kri' | 'study_qtl'
  category: string
  unit: string
  severityWeight: number
  hardFloorTier: 'medium' | null
  description: string
  hardFloorRationale: string | null
  tiers: Record<OptimizerTierKey, RawTier>
}

const BENCHMARK_INDICATORS: readonly RawIndicator[] = [
  {
    id: 'SYN-KRI-SAE-LATE',
    name: '严重不良事件迟报率',
    scope: 'site_kri',
    category: '核心安全',
    unit: '%',
    severityWeight: 10,
    hardFloorTier: 'medium',
    description: '合成中心 SAE 超 24 小时迟报占当期应报事件比例，受核心安全保底硬约束保护。',
    hardFloorRationale: '受试者安全核心底线指标，固定锁定最低中档，严禁为压缩信号条数放宽至宽档。',
    tiers: {
      wide: { thresholdText: '> 12%（超24h迟报）', reviewSignals: 4, highRiskSignals: 3, falsePositiveSignals: 1, weightedCoverage: 40 },
      medium: { thresholdText: '> 6%（超24h迟报）', reviewSignals: 8, highRiskSignals: 6, falsePositiveSignals: 2, weightedCoverage: 75 },
      strict: { thresholdText: '> 2%（超24h迟报）', reviewSignals: 16, highRiskSignals: 10, falsePositiveSignals: 6, weightedCoverage: 115 },
    },
  },
  {
    id: 'SYN-KRI-CONSENT-OVERDUE',
    name: '知情同意书逾期重签率',
    scope: 'site_kri',
    category: '知情同意',
    unit: '%',
    severityWeight: 9,
    hardFloorTier: 'medium',
    description: '合成中心新版知情同意书生效后逾期未完成重签比例，受伦理合规保底硬约束保护。',
    hardFloorRationale: '受试者权益与知情同意底线指标，固定锁定最低中档，严禁退让至宽档。',
    tiers: {
      wide: { thresholdText: '> 10%（新版ICF逾期）', reviewSignals: 3, highRiskSignals: 2, falsePositiveSignals: 1, weightedCoverage: 32 },
      medium: { thresholdText: '> 5%（新版ICF逾期）', reviewSignals: 7, highRiskSignals: 5, falsePositiveSignals: 2, weightedCoverage: 65 },
      strict: { thresholdText: '> 1.5%（新版ICF逾期）', reviewSignals: 13, highRiskSignals: 8, falsePositiveSignals: 5, weightedCoverage: 92 },
    },
  },
  {
    id: 'SYN-QTL-ELIGIBILITY',
    name: '入排标准偏离研究级容忍限',
    scope: 'study_qtl',
    category: '研究级 QTL 底线',
    unit: '%',
    severityWeight: 9,
    hardFloorTier: 'medium',
    description: '合成全研究累计主要入排标准偏离比例（研究级 QTL 规划映射），受关键质量容忍限保底保护。',
    hardFloorRationale: '主要终点可解释性与研究级 QTL 底线指标，固定锁定最低中档，禁降宽档。',
    tiers: {
      wide: { thresholdText: '> 8%（累计入排偏离）', reviewSignals: 2, highRiskSignals: 2, falsePositiveSignals: 0, weightedCoverage: 25 },
      medium: { thresholdText: '> 4%（累计入排偏离）', reviewSignals: 5, highRiskSignals: 4, falsePositiveSignals: 1, weightedCoverage: 55 },
      strict: { thresholdText: '> 2%（累计入排偏离）', reviewSignals: 11, highRiskSignals: 7, falsePositiveSignals: 4, weightedCoverage: 81 },
    },
  },
  {
    id: 'SYN-KRI-ENTRY-DELAY',
    name: 'EDC 数据录入平均延迟',
    scope: 'site_kri',
    category: '常规运营',
    unit: '天',
    severityWeight: 5,
    hardFloorTier: null,
    description: '合成中心访视发生至 EDC 首次录入完成的平均滞后天数，可在信号预算收紧时适度放宽。',
    hardFloorRationale: null,
    tiers: {
      wide: { thresholdText: '> 14 天', reviewSignals: 2, highRiskSignals: 1, falsePositiveSignals: 1, weightedCoverage: 14 },
      medium: { thresholdText: '> 7 天', reviewSignals: 9, highRiskSignals: 4, falsePositiveSignals: 5, weightedCoverage: 47 },
      strict: { thresholdText: '> 3 天', reviewSignals: 16, highRiskSignals: 6, falsePositiveSignals: 10, weightedCoverage: 61 },
    },
  },
  {
    id: 'SYN-KRI-QUERY-AGING',
    name: '质疑超期未闭环率',
    scope: 'site_kri',
    category: '常规运营',
    unit: '%',
    severityWeight: 4,
    hardFloorTier: null,
    description: '合成中心开放超过 14 天仍未解答的数据质疑占比，属常规数据清理运营指标。',
    hardFloorRationale: null,
    tiers: {
      wide: { thresholdText: '> 25%（超14天未解）', reviewSignals: 2, highRiskSignals: 1, falsePositiveSignals: 1, weightedCoverage: 12 },
      medium: { thresholdText: '> 15%（超14天未解）', reviewSignals: 8, highRiskSignals: 3, falsePositiveSignals: 5, weightedCoverage: 29 },
      strict: { thresholdText: '> 8%（超14天未解）', reviewSignals: 14, highRiskSignals: 5, falsePositiveSignals: 9, weightedCoverage: 39 },
    },
  },
  {
    id: 'SYN-KRI-VISIT-WINDOW',
    name: '访视超窗偏离离散度',
    scope: 'site_kri',
    category: '常规运营',
    unit: 'SD',
    severityWeight: 4,
    hardFloorTier: null,
    description: '合成中心随访超窗率相对全研究均值的标准差倍数，属常规随访运营监测指标。',
    hardFloorRationale: null,
    tiers: {
      wide: { thresholdText: '> 3.0 SD', reviewSignals: 2, highRiskSignals: 1, falsePositiveSignals: 1, weightedCoverage: 10 },
      medium: { thresholdText: '> 2.0 SD', reviewSignals: 8, highRiskSignals: 3, falsePositiveSignals: 5, weightedCoverage: 24 },
      strict: { thresholdText: '> 1.2 SD', reviewSignals: 13, highRiskSignals: 4, falsePositiveSignals: 9, weightedCoverage: 32 },
    },
  },
]

export const DEFAULT_PRESET_SCENARIOS: readonly OptimizerPresetScenario[] = [
  {
    id: 'infeasible_hard_floor',
    label: '不可行保底阻断（18 条）',
    shortLabel: '不可行保底阻断',
    maxSignals: 18,
    badge: '低于保底 26 条',
    description:
      '预算（18 条）低于 3 项核心安全/知情同意/研究级 QTL 保底中档叠加 3 项运营最低宽档所需的 26 条信号；系统失败关闭提示缺口 8 条，拒绝生成削减保底防线的妥协方案。',
  },
  {
    id: 'tight_budget_baseline_exceeded',
    label: '紧预算基线超限（34 条）',
    shortLabel: '紧预算基线超限',
    maxSignals: 34,
    badge: '常规全中档需 45 条',
    description:
      '固定全中档常规基线需消耗 45 条信号（超出预算 11 条）；寻优方案在守住全部核心保底前提下，将 SAE 迟报率收紧至严档并适度放宽 3 项常规运营指标，在 34 条预算内达成 271 分覆盖。',
  },
  {
    id: 'greedy_trap_local_search_jump',
    label: '贪婪次优 vs 局部搜索改进（46 条）',
    shortLabel: '贪婪次优 vs 局部搜索改进',
    maxSignals: 46,
    badge: '1 退 2 进净增 +20 分',
    description:
      '贪婪基线按单步边际性价比先升级数据录入延迟（+7 条/+33 分），导致剩余 5 条信号搁浅、停在 304 分；确定性局部搜索通过 1 退 2 进置换退回数据录入延迟至宽档，同时将知情同意与入排 QTL 双双收紧至严档，用满 46 条跃升至 324 分，追平 6×3 精确穷举基准。',
  },
  {
    id: 'ample_budget_diminishing_returns',
    label: '充裕预算（65 条）',
    shortLabel: '充裕预算',
    maxSignals: 65,
    badge: '覆盖 92.4% 边际递减',
    description:
      '3 项核心安全/知情同意/研究级 QTL 全部升至严档、3 项常规运营达中档（388/420 分，覆盖率 92.4%）；若继续追满全严档需额外增加 18 条信号（含大量非高危常规复核）仅换取 +32 分，直观体现边际收益递减。',
  },
]

function roundHalfToEven(value: number, decimals: number): number {
  const factor = 10 ** decimals
  const scaled = value * factor
  const floorVal = Math.floor(scaled)
  const diff = scaled - floorVal
  const eps = 1e-12
  if (Math.abs(diff - 0.5) <= eps) {
    return (floorVal % 2 === 0 ? floorVal : floorVal + 1) / factor
  }
  return Math.round(scaled) / factor
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`
}

function minTierIndex(ind: RawIndicator): number {
  return ind.hardFloorTier === 'medium' ? 1 : 0
}

function tierSpec(indicatorIdx: number, tierIdx: number): RawTier {
  return BENCHMARK_INDICATORS[indicatorIdx].tiers[TIER_KEYS[tierIdx]]
}

function comboTotals(combo: readonly number[]): {
  signals: number
  highRisk: number
  falsePos: number
  coverage: number
} {
  let signals = 0
  let highRisk = 0
  let falsePos = 0
  let coverage = 0
  for (let i = 0; i < combo.length; i += 1) {
    const spec = tierSpec(i, combo[i])
    signals += spec.reviewSignals
    highRisk += spec.highRiskSignals
    falsePos += spec.falsePositiveSignals
    coverage += spec.weightedCoverage
  }
  return { signals, highRisk, falsePos, coverage }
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

function validateStudyId(rawStudyId?: string | null): string {
  if (rawStudyId === undefined || rawStudyId === null) {
    return SYNTHETIC_OPTIMIZER_STUDY_ID
  }
  const cleaned = rawStudyId.trim()
  if (!cleaned.startsWith('SYN-') || cleaned !== SYNTHETIC_OPTIMIZER_STUDY_ID) {
    fail422(
      'SYNTHETIC_BENCHMARK_REQUIRED',
      '资源约束阈值寻优仅支持只读合成规划基准 SYN-STUDY-OPT-001，拒绝非合成或未注册研究编号。',
    )
  }
  return SYNTHETIC_OPTIMIZER_STUDY_ID
}

function validateMaxSignals(rawMaxSignals?: string | number | null): number {
  if (rawMaxSignals === undefined || rawMaxSignals === null) {
    return DEFAULT_DEMO_MAX_SIGNALS
  }
  if (typeof rawMaxSignals === 'number') {
    if (!Number.isInteger(rawMaxSignals) || rawMaxSignals < 1 || rawMaxSignals > MAX_DEMO_SIGNAL_BUDGET) {
      fail422(
        'INVALID_SIGNAL_BUDGET',
        `最大可复核信号条数必须介于 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 条之间。`,
      )
    }
    return rawMaxSignals
  }
  if (typeof rawMaxSignals === 'string') {
    if (
      rawMaxSignals.length === 0
      || rawMaxSignals.length > MAX_SIGNAL_DIGITS
      || !ASCII_UINT_RE.test(rawMaxSignals)
    ) {
      fail422(
        'INVALID_SIGNAL_BUDGET',
        `最大可复核信号条数必须为 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 的纯正整数字符串。`,
      )
    }
    const parsed = Number(rawMaxSignals)
    if (parsed < 1 || parsed > MAX_DEMO_SIGNAL_BUDGET) {
      fail422(
        'INVALID_SIGNAL_BUDGET',
        `最大可复核信号条数必须介于 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 条之间。`,
      )
    }
    return parsed
  }
  fail422(
    'INVALID_SIGNAL_BUDGET',
    `最大可复核信号条数格式无效，必须为 1 至 ${MAX_DEMO_SIGNAL_BUDGET} 的正整数。`,
  )
}

function serializeIndicators(): OptimizerIndicator[] {
  return BENCHMARK_INDICATORS.map((ind) => {
    const hardProtected = ind.hardFloorTier === 'medium'
    const allowedTiers: OptimizerTierKey[] = hardProtected
      ? ['medium', 'strict']
      : ['wide', 'medium', 'strict']
    const tiers = {
      wide: {
        tier: 'wide' as const,
        tierLabel: TIER_LABELS.wide,
        ...ind.tiers.wide,
        allowed: allowedTiers.includes('wide'),
      },
      medium: {
        tier: 'medium' as const,
        tierLabel: TIER_LABELS.medium,
        ...ind.tiers.medium,
        allowed: allowedTiers.includes('medium'),
      },
      strict: {
        tier: 'strict' as const,
        tierLabel: TIER_LABELS.strict,
        ...ind.tiers.strict,
        allowed: allowedTiers.includes('strict'),
      },
    }
    return {
      id: ind.id,
      name: ind.name,
      scope: ind.scope,
      category: ind.category,
      unit: ind.unit,
      severityWeight: ind.severityWeight,
      hardFloorProtected: hardProtected,
      hardFloorTier: ind.hardFloorTier,
      allowedTiers,
      description: ind.description,
      tiers,
    }
  })
}

function serializeHardConstraints(): OptimizerHardConstraint[] {
  const rows: OptimizerHardConstraint[] = []
  for (const ind of BENCHMARK_INDICATORS) {
    if (ind.hardFloorTier !== 'medium') continue
    const med = ind.tiers.medium
    rows.push({
      indicatorId: ind.id,
      name: ind.name,
      scope: ind.scope,
      category: ind.category,
      hardFloorTier: 'medium',
      hardFloorLabel: '保底硬约束：禁降宽档（最低中档）',
      thresholdText: med.thresholdText,
      unit: ind.unit,
      minimumSignals: med.reviewSignals,
      highRiskSignals: med.highRiskSignals,
      falsePositiveSignals: med.falsePositiveSignals,
      weightedCoverage: med.weightedCoverage,
      rationale: ind.hardFloorRationale ?? '',
    })
  }
  return rows
}

function isBetterCombo(
  candCov: number,
  candSig: number,
  cand: readonly number[],
  bestCov: number,
  bestSig: number,
  best: readonly number[],
): boolean {
  if (candCov !== bestCov) return candCov > bestCov
  if (candSig !== bestSig) return candSig < bestSig
  for (let i = 0; i < cand.length; i += 1) {
    if (cand[i] !== best[i]) return cand[i] < best[i]
  }
  return false
}

function runGreedy(maxSignals: number): number[] {
  const current = BENCHMARK_INDICATORS.map(minTierIndex)
  for (;;) {
    const cur = comboTotals(current)
    let bestIdx: number | null = null
    let bestDeltaCov = 0
    let bestDeltaSig = 1
    for (let idx = 0; idx < BENCHMARK_INDICATORS.length; idx += 1) {
      if (current[idx] >= 2) continue
      const cand = [...current]
      cand[idx] += 1
      const next = comboTotals(cand)
      if (next.signals > maxSignals) continue
      const dSig = next.signals - cur.signals
      const dCov = next.coverage - cur.coverage
      if (bestIdx === null) {
        bestIdx = idx
        bestDeltaCov = dCov
        bestDeltaSig = dSig
        continue
      }
      const lhs = dCov * bestDeltaSig
      const rhs = bestDeltaCov * dSig
      if (lhs > rhs || (lhs === rhs && dCov > bestDeltaCov)) {
        bestIdx = idx
        bestDeltaCov = dCov
        bestDeltaSig = dSig
      }
    }
    if (bestIdx === null) break
    current[bestIdx] += 1
  }
  return current
}

function describeTransition(idx: number, fromTier: number, toTier: number): OptimizerTransitionItem {
  const ind = BENCHMARK_INDICATORS[idx]
  const before = tierSpec(idx, fromTier)
  const after = tierSpec(idx, toTier)
  const fromKey = TIER_KEYS[fromTier]
  const toKey = TIER_KEYS[toTier]
  return {
    indicatorId: ind.id,
    indicatorName: ind.name,
    fromTier: fromKey,
    toTier: toKey,
    fromTierLabel: TIER_LABELS[fromKey],
    toTierLabel: TIER_LABELS[toKey],
    signalDelta: after.reviewSignals - before.reviewSignals,
    coverageDelta: after.weightedCoverage - before.weightedCoverage,
  }
}

interface NeighborCandidate {
  moveType: 'single_upgrade' | 'swap_1_down_1_up' | 'swap_1_down_2_up'
  relaxedIdxs: number[]
  tightenedIdxs: number[]
  combo: number[]
}

function generateLocalNeighbors(current: readonly number[]): NeighborCandidate[] {
  const n = BENCHMARK_INDICATORS.length
  const out: NeighborCandidate[] = []

  for (let idx = 0; idx < n; idx += 1) {
    for (const step of [1, 2]) {
      if (current[idx] + step <= 2) {
        const cand = [...current]
        cand[idx] += step
        out.push({ moveType: 'single_upgrade', relaxedIdxs: [], tightenedIdxs: [idx], combo: cand })
      }
    }
  }

  for (let down = 0; down < n; down += 1) {
    const minT = minTierIndex(BENCHMARK_INDICATORS[down])
    if (current[down] - 1 < minT) continue
    for (let up1 = 0; up1 < n; up1 += 1) {
      if (up1 === down || current[up1] + 1 > 2) continue
      const cand1 = [...current]
      cand1[down] -= 1
      cand1[up1] += 1
      out.push({ moveType: 'swap_1_down_1_up', relaxedIdxs: [down], tightenedIdxs: [up1], combo: cand1 })
    }
    for (let up1 = 0; up1 < n; up1 += 1) {
      for (let up2 = up1 + 1; up2 < n; up2 += 1) {
        if (down === up1 || down === up2 || current[up1] + 1 > 2 || current[up2] + 1 > 2) continue
        const cand2 = [...current]
        cand2[down] -= 1
        cand2[up1] += 1
        cand2[up2] += 1
        out.push({ moveType: 'swap_1_down_2_up', relaxedIdxs: [down], tightenedIdxs: [up1, up2], combo: cand2 })
      }
    }
  }

  return out
}

function runLocalSearch(
  greedyCombo: readonly number[],
  maxSignals: number,
): { combo: number[]; steps: OptimizerImprovementStep[] } {
  let current = [...greedyCombo]
  const steps: OptimizerImprovementStep[] = []
  let stepIndex = 0

  for (;;) {
    const cur = comboTotals(current)
    let best: (NeighborCandidate & { sig: number; cov: number }) | null = null

    for (const nb of generateLocalNeighbors(current)) {
      const next = comboTotals(nb.combo)
      if (next.signals > maxSignals || next.coverage <= cur.coverage) continue
      if (
        best === null
        || isBetterCombo(next.coverage, next.signals, nb.combo, best.cov, best.sig, best.combo)
      ) {
        best = { ...nb, sig: next.signals, cov: next.coverage }
      }
    }

    if (best === null) break
    stepIndex += 1
    const relaxed = best.relaxedIdxs.map((i) => describeTransition(i, current[i], best.combo[i]))
    const tightened = best.tightenedIdxs.map((i) => describeTransition(i, current[i], best.combo[i]))
    const netSig = best.sig - cur.signals
    const netCov = best.cov - cur.coverage

    let moveLabel: string
    let explanation: string
    if (best.moveType === 'single_upgrade') {
      moveLabel = '单指标直接上调'
      const t = tightened[0]
      explanation = `第 ${stepIndex} 步（${moveLabel}）：在剩余预算内将「${t.indicatorName}」由${t.fromTierLabel}收紧至${t.toTierLabel}（信号 ${signed(t.signalDelta)} 条），净增加权风险覆盖 +${netCov} 分（总占用 ${best.sig} 条，总得分 ${best.cov} 分）。`
    } else if (best.moveType === 'swap_1_down_1_up') {
      moveLabel = '1 退 1 进邻域置换'
      const r = relaxed[0]
      const t = tightened[0]
      explanation = `第 ${stepIndex} 步（${moveLabel}）：将「${r.indicatorName}」由${r.fromTierLabel}放宽至${r.toTierLabel}（释放 ${-r.signalDelta} 条信号，覆盖 ${r.coverageDelta} 分），腾出额度将「${t.indicatorName}」由${t.fromTierLabel}收紧至${t.toTierLabel}（信号 +${t.signalDelta} 条，覆盖 +${t.coverageDelta} 分）；净信号变化 ${signed(netSig)} 条，净覆盖增益 +${netCov} 分（跃升至 ${best.cov} 分）。`
    } else {
      moveLabel = '1 退 2 进邻域置换'
      const r = relaxed[0]
      const t1 = tightened[0]
      const t2 = tightened[1]
      explanation = `第 ${stepIndex} 步（${moveLabel}）：将「${r.indicatorName}」由${r.fromTierLabel}放宽至${r.toTierLabel}（释放 ${-r.signalDelta} 条信号，覆盖 ${r.coverageDelta} 分），换取「${t1.indicatorName}」（${t1.fromTierLabel}→${t1.toTierLabel}，+${t1.signalDelta} 条/+${t1.coverageDelta} 分）与「${t2.indicatorName}」（${t2.fromTierLabel}→${t2.toTierLabel}，+${t2.signalDelta} 条/+${t2.coverageDelta} 分）同步升级；净信号变化 ${signed(netSig)} 条，净覆盖增益 +${netCov} 分（跃升至 ${best.cov} 分）。`
    }

    steps.push({
      stepIndex,
      moveType: best.moveType,
      moveLabel,
      relaxed,
      tightened,
      netSignalDelta: netSig,
      netCoverageGain: netCov,
      signalsAfter: best.sig,
      coverageAfter: best.cov,
      explanation,
    })
    current = best.combo
  }

  return { combo: current, steps }
}

function runExactBenchmark(maxSignals: number): {
  combo: number[]
  hardValidCount: number
  feasibleCount: number
} {
  const minTiers = BENCHMARK_INDICATORS.map(minTierIndex)
  let hardValidCount = 0
  let feasibleCount = 0
  let bestCombo: number[] | null = null
  let bestSig = 0
  let bestCov = -1

  const total = 3 ** BENCHMARK_INDICATORS.length
  for (let mask = 0; mask < total; mask += 1) {
    const combo = new Array<number>(BENCHMARK_INDICATORS.length)
    let rem = mask
    for (let idx = BENCHMARK_INDICATORS.length - 1; idx >= 0; idx -= 1) {
      combo[idx] = rem % 3
      rem = Math.floor(rem / 3)
    }
    let validFloor = true
    for (let i = 0; i < combo.length; i += 1) {
      if (combo[i] < minTiers[i]) {
        validFloor = false
        break
      }
    }
    if (!validFloor) continue
    hardValidCount += 1
    const totals = comboTotals(combo)
    if (totals.signals > maxSignals) continue
    feasibleCount += 1
    if (
      bestCombo === null
      || isBetterCombo(totals.coverage, totals.signals, combo, bestCov, bestSig, bestCombo)
    ) {
      bestCombo = combo
      bestSig = totals.signals
      bestCov = totals.coverage
    }
  }

  if (!bestCombo) {
    throw new Error('Exact benchmark called on infeasible budget')
  }
  return { combo: bestCombo, hardValidCount, feasibleCount }
}

function buildMethodPlan(params: {
  methodId: OptimizerMethodPlan['methodId']
  methodLabel: string
  combo: readonly number[]
  maxSignals: number
  maxPossibleCoverage: number
  baselineCombo: readonly number[]
  baselineWithinBudget: boolean
  greedyCov: number
  exactCov: number
  improvementSteps: OptimizerImprovementStep[]
}): OptimizerMethodPlan {
  const {
    methodId,
    methodLabel,
    combo,
    maxSignals,
    maxPossibleCoverage,
    baselineCombo,
    baselineWithinBudget,
    greedyCov,
    exactCov,
    improvementSteps,
  } = params

  const cur = comboTotals(combo)
  const base = comboTotals(baselineCombo)
  const withinBudget = cur.signals <= maxSignals
  const overBudget = Math.max(0, cur.signals - maxSignals)
  const remainingSig = Math.max(0, maxSignals - cur.signals)
  const uncoveredGap = maxPossibleCoverage - cur.coverage
  const coveragePct = roundHalfToEven((cur.coverage / maxPossibleCoverage) * 100, 1)
  const gapToExact = withinBudget ? exactCov - cur.coverage : null
  const optimalityRatio = withinBudget && exactCov > 0 ? roundHalfToEven(cur.coverage / exactCov, 4) : null
  const netGainVsGreedy = cur.coverage - greedyCov

  const selections: OptimizerIndicatorSelection[] = []
  const uncoveredRisks: OptimizerUncoveredRisk[] = []
  const tighterNames: string[] = []
  const widerNames: string[] = []

  for (let idx = 0; idx < combo.length; idx += 1) {
    const tierIdx = combo[idx]
    const ind = BENCHMARK_INDICATORS[idx]
    const tierKey = TIER_KEYS[tierIdx]
    const spec = ind.tiers[tierKey]
    const strictSpec = ind.tiers.strict
    const itemGap = strictSpec.weightedCoverage - spec.weightedCoverage
    const baseTierIdx = baselineCombo[idx]

    let diff: 'tighter' | 'same' | 'wider' = 'same'
    if (tierIdx > baseTierIdx) {
      diff = 'tighter'
      tighterNames.push(ind.name)
    } else if (tierIdx < baseTierIdx) {
      diff = 'wider'
      widerNames.push(ind.name)
    }

    selections.push({
      indicatorId: ind.id,
      indicatorName: ind.name,
      category: ind.category,
      scope: ind.scope,
      hardFloorProtected: ind.hardFloorTier === 'medium',
      hardFloorTier: ind.hardFloorTier,
      tier: tierKey,
      tierLabel: TIER_LABELS[tierKey],
      thresholdText: spec.thresholdText,
      unit: ind.unit,
      reviewSignals: spec.reviewSignals,
      highRiskSignals: spec.highRiskSignals,
      falsePositiveSignals: spec.falsePositiveSignals,
      weightedCoverage: spec.weightedCoverage,
      strictCoverage: strictSpec.weightedCoverage,
      uncoveredGap: itemGap,
      diffFromBaseline: diff,
    })

    if (tierIdx < 2) {
      const extraSig = strictSpec.reviewSignals - spec.reviewSignals
      uncoveredRisks.push({
        indicatorId: ind.id,
        indicatorName: ind.name,
        category: ind.category,
        hardFloorProtected: ind.hardFloorTier === 'medium',
        selectedTier: tierKey,
        selectedTierLabel: TIER_LABELS[tierKey],
        selectedThresholdText: spec.thresholdText,
        strictThresholdText: strictSpec.thresholdText,
        currentCoverage: spec.weightedCoverage,
        strictCoverage: strictSpec.weightedCoverage,
        uncoveredGap: itemGap,
        additionalSignalsToStrict: extraSig,
        note: `当前维持${TIER_LABELS[tierKey]}（${spec.thresholdText}），距严档（${strictSpec.thresholdText}）保留 ${itemGap} 分未覆盖风险缺口；若继续收紧至严档需额外消耗 +${extraSig} 条可复核信号。`,
      })
    }
  }

  uncoveredRisks.sort((a, b) => (b.uncoveredGap - a.uncoveredGap) || a.indicatorId.localeCompare(b.indicatorId))

  const sigDelta = cur.signals - base.signals
  const covDelta = cur.coverage - base.coverage
  const fpDelta = cur.falsePos - base.falsePos

  let vsBaseSummary: string
  if (!baselineWithinBudget && withinBudget) {
    vsBaseSummary = `常规全中档基线需 ${base.signals} 条信号（超出预算 ${base.signals - maxSignals} 条，不可执行）；本方案较常规基线节省 ${-sigDelta} 条信号（误报复核信号 ${signed(fpDelta)} 条），确保在 ${maxSignals} 条预算内合规落地。`
  } else if (sigDelta === 0 && covDelta === 0) {
    vsBaseSummary = '与固定全中档常规基线档位及信号消耗完全一致。'
  } else {
    const tightPart = tighterNames.length > 0 ? `收紧「${tighterNames.join('、')}」` : '无指标额外收紧'
    const widePart = widerNames.length > 0 ? `放宽「${widerNames.join('、')}」` : '无指标放宽'
    vsBaseSummary = `较固定全中档基线：${tightPart}，${widePart}；总信号变化 ${signed(sigDelta)} 条，严重度加权风险覆盖 ${signed(covDelta)} 分，附带非高危复核信号 ${signed(fpDelta)} 条。`
  }

  let recSummary: string
  if (methodId === 'baseline_medium') {
    recSummary = withinBudget
      ? `固定全中档常规基线占用 ${cur.signals}/${maxSignals} 条信号，加权覆盖 ${cur.coverage} 分，未按指标严重度差异重分配边际信号额度，仅作常规静态对照。`
      : `固定全中档常规基线共需 ${cur.signals} 条信号，超出当前预算 ${overBudget} 条，在当前资源约束下不可执行。`
  } else if (methodId === 'greedy') {
    recSummary = gapToExact && gapToExact > 0
      ? `贪婪基线按单步边际覆盖性价比推进至 ${cur.signals} 条信号（${cur.coverage} 分，余 ${remainingSig} 条），因离散档位打包边界搁浅，距 6×3 精确基准仍差 ${gapToExact} 分。`
      : `贪婪基线在 ${cur.signals}/${maxSignals} 条信号下取得 ${cur.coverage} 分加权风险覆盖（余 ${remainingSig} 条），当前预算下与精确穷举基准一致。`
  } else if (methodId === 'local_search') {
    recSummary = improvementSteps.length > 0
      ? `推荐权衡方案：全部核心安全、知情同意与研究级 QTL 保底指标不低于中档；通过 ${improvementSteps.length} 步确定性邻域置换跳出贪婪局部次优，较贪婪基线净增 +${netGainVsGreedy} 分（达 ${cur.coverage}/${maxPossibleCoverage} 分，占用 ${cur.signals}/${maxSignals} 条信号，距 6×3 精确基准差距 ${gapToExact} 分）。${vsBaseSummary}`
      : `推荐权衡方案：全部核心安全、知情同意与研究级 QTL 保底指标不低于中档；在 ${cur.signals}/${maxSignals} 条信号约束下达成 ${cur.coverage}/${maxPossibleCoverage} 分加权风险覆盖（距 6×3 精确基准差距 ${gapToExact} 分）。${vsBaseSummary}`
  } else {
    recSummary = `小规模 6×3（729 组）合成网格穷举上界核验解：占用 ${cur.signals}/${maxSignals} 条信号，加权覆盖 ${cur.coverage} 分；仅用于核验近似方法差距，大规模场景不要求亦不宣称全局最优证明。`
  }

  return {
    methodId,
    methodLabel,
    withinBudget,
    overBudgetSignals: overBudget,
    hardConstraintsSatisfied: true,
    usedSignals: cur.signals,
    remainingSignals: remainingSig,
    highRiskSignals: cur.highRisk,
    falsePositiveSignals: cur.falsePos,
    weightedCoverage: cur.coverage,
    maxPossibleCoverage,
    coveragePct,
    uncoveredRiskGap: uncoveredGap,
    gapToExact,
    optimalityRatio,
    netGainVsGreedy,
    vsBaseline: {
      signalDelta: sigDelta,
      coverageDelta: covDelta,
      falsePositiveDelta: fpDelta,
      baselineWithinBudget,
      summary: vsBaseSummary,
    },
    selections,
    uncoveredRisks,
    improvementSteps,
    recommendationSummary: recSummary,
  }
}

export function evaluateResourceOptimizerStatic(
  studyId?: string | null,
  maxSignals?: string | number | null,
): ResourceOptimizerResult {
  const checkedStudy = validateStudyId(studyId)
  const budget = validateMaxSignals(maxSignals)

  const minCombo = BENCHMARK_INDICATORS.map(minTierIndex)
  const baselineCombo = BENCHMARK_INDICATORS.map(() => 1)
  const strictCombo = BENCHMARK_INDICATORS.map(() => 2)

  const minTotals = comboTotals(minCombo)
  const baseTotals = comboTotals(baselineCombo)
  const strictTotals = comboTotals(strictCombo)

  const indicators = serializeIndicators()
  const hardConstraints = serializeHardConstraints()
  const presetScenarios = DEFAULT_PRESET_SCENARIOS.map((item) => ({ ...item }))

  const hardFloorOnlySignals = hardConstraints.reduce((acc, item) => acc + item.minimumSignals, 0)
  const operationalMinimumSignals = minTotals.signals - hardFloorOnlySignals

  if (budget < minTotals.signals) {
    const shortfall = minTotals.signals - budget
    return {
      isSynthetic: true,
      readOnly: true,
      studyId: checkedStudy,
      studyTitle: SYNTHETIC_OPTIMIZER_STUDY_TITLE,
      seed: SYNTHETIC_OPTIMIZER_SEED,
      bannerDisclaimer: OPTIMIZER_BANNER_DISCLAIMER,
      exactBenchmarkDisclaimer: EXACT_BENCHMARK_DISCLAIMER,
      budgetUnit: OPTIMIZER_BUDGET_UNIT,
      budgetUnitLabel: OPTIMIZER_BUDGET_UNIT_LABEL,
      defaultMaxSignals: DEFAULT_DEMO_MAX_SIGNALS,
      maxAllowedSignals: MAX_DEMO_SIGNAL_BUDGET,
      maxSignals: budget,
      minimumRequiredSignals: minTotals.signals,
      hardFloorOnlySignals,
      operationalMinimumSignals,
      baselineMediumSignals: baseTotals.signals,
      allStrictSignals: strictTotals.signals,
      maxPossibleCoverage: strictTotals.coverage,
      minimumHardFloorCoverage: minTotals.coverage,
      shortfallSignals: shortfall,
      feasible: false,
      infeasibleReasonCode: 'BUDGET_BELOW_HARD_CONSTRAINTS',
      infeasibleMessage: `当前最大可复核信号条数预算（${budget} 条）低于最低可行门槛 ${minTotals.signals} 条（其中 3 项核心安全/知情同意/研究级 QTL 保底中档必查 ${hardFloorOnlySignals} 条 + 3 项常规运营宽档最低 ${operationalMinimumSignals} 条，预算缺口 ${shortfall} 条）。系统严格保留安全与知情同意保底硬约束，不生成任何降档妥协推荐方案。`,
      totalGridCombinations: 3 ** BENCHMARK_INDICATORS.length,
      hardFloorValidCombinations: 216,
      budgetFeasibleCombinations: 0,
      hardConstraints,
      indicators,
      presetScenarios,
      baselineMedium: null,
      greedy: null,
      localSearch: null,
      exactBenchmark: null,
    }
  }

  const greedyCombo = runGreedy(budget)
  const local = runLocalSearch(greedyCombo, budget)
  const exact = runExactBenchmark(budget)
  const greedyCov = comboTotals(greedyCombo).coverage
  const exactCov = comboTotals(exact.combo).coverage
  const baselineWithinBudget = baseTotals.signals <= budget

  return {
    isSynthetic: true,
    readOnly: true,
    studyId: checkedStudy,
    studyTitle: SYNTHETIC_OPTIMIZER_STUDY_TITLE,
    seed: SYNTHETIC_OPTIMIZER_SEED,
    bannerDisclaimer: OPTIMIZER_BANNER_DISCLAIMER,
    exactBenchmarkDisclaimer: EXACT_BENCHMARK_DISCLAIMER,
    budgetUnit: OPTIMIZER_BUDGET_UNIT,
    budgetUnitLabel: OPTIMIZER_BUDGET_UNIT_LABEL,
    defaultMaxSignals: DEFAULT_DEMO_MAX_SIGNALS,
    maxAllowedSignals: MAX_DEMO_SIGNAL_BUDGET,
    maxSignals: budget,
    minimumRequiredSignals: minTotals.signals,
    hardFloorOnlySignals,
    operationalMinimumSignals,
    baselineMediumSignals: baseTotals.signals,
    allStrictSignals: strictTotals.signals,
    maxPossibleCoverage: strictTotals.coverage,
    minimumHardFloorCoverage: minTotals.coverage,
    shortfallSignals: 0,
    feasible: true,
    infeasibleReasonCode: null,
    infeasibleMessage: null,
    totalGridCombinations: 3 ** BENCHMARK_INDICATORS.length,
    hardFloorValidCombinations: exact.hardValidCount,
    budgetFeasibleCombinations: exact.feasibleCount,
    hardConstraints,
    indicators,
    presetScenarios,
    baselineMedium: buildMethodPlan({
      methodId: 'baseline_medium',
      methodLabel: '固定常规基线（全中档）',
      combo: baselineCombo,
      maxSignals: budget,
      maxPossibleCoverage: strictTotals.coverage,
      baselineCombo,
      baselineWithinBudget,
      greedyCov,
      exactCov,
      improvementSteps: [],
    }),
    greedy: buildMethodPlan({
      methodId: 'greedy',
      methodLabel: '贪婪基线（边际性价比单步）',
      combo: greedyCombo,
      maxSignals: budget,
      maxPossibleCoverage: strictTotals.coverage,
      baselineCombo,
      baselineWithinBudget,
      greedyCov,
      exactCov,
      improvementSteps: [],
    }),
    localSearch: buildMethodPlan({
      methodId: 'local_search',
      methodLabel: '确定性局部搜索（推荐权衡方案）',
      combo: local.combo,
      maxSignals: budget,
      maxPossibleCoverage: strictTotals.coverage,
      baselineCombo,
      baselineWithinBudget,
      greedyCov,
      exactCov,
      improvementSteps: local.steps,
    }),
    exactBenchmark: buildMethodPlan({
      methodId: 'exact_benchmark',
      methodLabel: '6×3 精确穷举基准（729 组核验）',
      combo: exact.combo,
      maxSignals: budget,
      maxPossibleCoverage: strictTotals.coverage,
      baselineCombo,
      baselineWithinBudget,
      greedyCov,
      exactCov,
      improvementSteps: [],
    }),
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function isResourceOptimizerResult(value: unknown): value is ResourceOptimizerResult {
  if (!isPlainRecord(value)) return false
  if (
    value.isSynthetic !== true
    || value.readOnly !== true
    || typeof value.studyId !== 'string'
    || !value.studyId.startsWith('SYN-')
    || value.seed !== 42
    || value.budgetUnit !== 'reviewable_signals'
    || value.budgetUnitLabel !== '最大可复核信号条数'
    || typeof value.maxSignals !== 'number'
    || typeof value.minimumRequiredSignals !== 'number'
    || typeof value.shortfallSignals !== 'number'
    || typeof value.feasible !== 'boolean'
    || !Array.isArray(value.hardConstraints)
    || !Array.isArray(value.indicators)
    || value.indicators.length !== 6
    || !Array.isArray(value.presetScenarios)
  ) {
    return false
  }
  if (!value.feasible) {
    return (
      value.infeasibleReasonCode === 'BUDGET_BELOW_HARD_CONSTRAINTS'
      && typeof value.infeasibleMessage === 'string'
      && value.greedy === null
      && value.localSearch === null
      && value.exactBenchmark === null
    )
  }
  return (
    isPlainRecord(value.baselineMedium)
    && isPlainRecord(value.greedy)
    && isPlainRecord(value.localSearch)
    && isPlainRecord(value.exactBenchmark)
  )
}
