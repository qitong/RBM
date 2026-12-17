import { useState } from 'react'
import {
  AlertOctagon,
  ArrowUpRight,
  CheckCircle2,
  Layers,
  Lock,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
} from 'lucide-react'
import { ApiError } from '../api/client'
import BudgetBriefPanel from './BudgetBriefPanel'
import {
  useResourceOptimizer,
  type OptimizerIndicatorSelection,
  type OptimizerMethodPlan,
  type OptimizerTierKey,
} from '../api/hooks'
import {
  DEFAULT_DEMO_MAX_SIGNALS,
  DEFAULT_PRESET_SCENARIOS,
  OPTIMIZER_BANNER_DISCLAIMER,
  OPTIMIZER_BUDGET_UNIT_LABEL,
  SYNTHETIC_OPTIMIZER_STUDY_ID,
} from '../rbqm/resourceOptimizerStatic'

const SLIDER_MAX_SIGNALS = 90

function signedNumber(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`
}

function formatOptimizerError(error: unknown): { code: string | null; message: string } {
  if (error instanceof ApiError) {
    if (error.body) {
      try {
        const parsed = JSON.parse(error.body) as { code?: string; message?: string }
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
          return {
            code: typeof parsed.code === 'string' ? parsed.code : null,
            message: parsed.message,
          }
        }
        if (typeof parsed.code === 'string' && parsed.code.trim().length > 0) {
          return { code: parsed.code, message: `接口拒绝请求（HTTP ${error.status}）` }
        }
      } catch {
        // Non-JSON error body
      }
    }
    return {
      code: error.status > 0 ? `HTTP_${error.status}` : 'API_UNAVAILABLE',
      message: error.message || '后端接口不可用',
    }
  }
  return {
    code: 'CONTRACT_ERROR',
    message: error instanceof Error ? error.message : '未知读取错误',
  }
}

function tierBadgeStyle(tier: OptimizerTierKey): { bg: string; color: string; border: string } {
  if (tier === 'strict') {
    return { bg: '#d4fae8', color: '#0fa76e', border: 'rgba(15, 167, 110, 0.25)' }
  }
  if (tier === 'medium') {
    return { bg: '#eff6ff', color: '#1d4ed8', border: 'rgba(29, 78, 216, 0.2)' }
  }
  return { bg: '#f5f5f5', color: '#525252', border: 'rgba(0, 0, 0, 0.12)' }
}

function MethodColumnCard({
  plan,
  maxSignals,
  isRecommended,
  exactDisclaimer,
  hardValidCount,
  budgetFeasibleCount,
}: {
  plan: OptimizerMethodPlan
  maxSignals: number
  isRecommended?: boolean
  exactDisclaimer?: string
  hardValidCount?: number
  budgetFeasibleCount?: number
}) {
  const overBudget = !plan.withinBudget
  const usagePct = Math.min(100, Math.round((plan.usedSignals / Math.max(1, maxSignals)) * 100))

  return (
    <article
      data-testid={`method-card-${plan.methodId}`}
      className="rounded-2xl p-5 flex flex-col justify-between transition-all"
      style={{
        backgroundColor: isRecommended ? 'rgba(24, 226, 153, 0.04)' : '#ffffff',
        border: isRecommended
          ? '2px solid #18E299'
          : overBudget
            ? '1.5px solid #ef4444'
            : '1px solid rgba(0, 0, 0, 0.08)',
        boxShadow: isRecommended ? '0 8px 24px rgba(24, 226, 153, 0.10)' : '0 2px 4px rgba(0,0,0,0.03)',
      }}
    >
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <span className="text-xs font-mono uppercase tracking-wider text-gray-500">
            {plan.methodId === 'baseline_medium'
              ? 'CONVENTIONAL'
              : plan.methodId === 'greedy'
                ? 'GREEDY'
                : plan.methodId === 'local_search'
                  ? 'LOCAL SEARCH'
                  : 'EXACT 3^6=729'}
          </span>
          {isRecommended && (
            <span
              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold"
              style={{ backgroundColor: '#18E299', color: '#0d0d0d' }}
            >
              <Sparkles size={12} />
              推荐权衡方案
            </span>
          )}
          {overBudget && (
            <span
              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold"
              style={{ backgroundColor: '#fee2e2', color: '#b91c1c' }}
            >
              超出当前预算（+{plan.overBudgetSignals} 条）
            </span>
          )}
          {!isRecommended && !overBudget && plan.methodId === 'greedy' && (
            <span className="badge badge-neutral">
              {plan.gapToExact && plan.gapToExact > 0 ? `距精确基准差 ${plan.gapToExact} 分` : '预算内可行'}
            </span>
          )}
          {plan.methodId === 'exact_benchmark' && (
            <span className="badge badge-neutral">小规模核验基准</span>
          )}
        </div>

        <h3 className="text-base font-semibold text-gray-900 mb-3">{plan.methodLabel}</h3>

        <div className="grid grid-cols-2 gap-3 mb-4 p-3 rounded-xl bg-gray-50/80 border border-gray-100">
          <div>
            <p className="text-xs text-gray-500">加权风险覆盖得分</p>
            <p className="text-2xl font-bold font-mono text-gray-900">
              {plan.weightedCoverage}
              <span className="text-xs font-normal text-gray-500 ml-1">/ {plan.maxPossibleCoverage}</span>
            </p>
            <p className="text-xs text-gray-600 mt-0.5">覆盖率 {plan.coveragePct}%</p>
          </div>
          <div>
            <p className="text-xs text-gray-500">占用可复核信号</p>
            <p
              className="text-2xl font-bold font-mono"
              style={{ color: overBudget ? '#dc2626' : '#0d0d0d' }}
            >
              {plan.usedSignals}
              <span className="text-xs font-normal text-gray-500 ml-1">/ {maxSignals} 条</span>
            </p>
            <p className="text-xs text-gray-600 mt-0.5">
              {overBudget ? `超限 ${plan.overBudgetSignals} 条` : `预算余量 ${plan.remainingSignals} 条`}
            </p>
          </div>
        </div>

        <div className="mb-3">
          <div className="flex justify-between text-xs text-gray-500 mb-1">
            <span>高危信号 {plan.highRiskSignals} 条</span>
            <span>附带非高危/误报 {plan.falsePositiveSignals} 条</span>
          </div>
          <div className="w-full h-2 rounded-full bg-gray-100 overflow-hidden">
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${usagePct}%`,
                backgroundColor: overBudget ? '#ef4444' : isRecommended ? '#18E299' : '#334155',
              }}
            />
          </div>
        </div>

        <dl className="space-y-1.5 text-xs text-gray-600 border-t border-gray-100 pt-3">
          <div className="flex justify-between">
            <dt>未覆盖风险缺口：</dt>
            <dd className="font-mono font-medium text-gray-900">{plan.uncoveredRiskGap} 分</dd>
          </div>
          <div className="flex justify-between">
            <dt>相对贪婪净增益：</dt>
            <dd
              className="font-mono font-semibold"
              style={{ color: plan.netGainVsGreedy > 0 ? '#0fa76e' : '#374151' }}
            >
              {signedNumber(plan.netGainVsGreedy)} 分
            </dd>
          </div>
          <div className="flex justify-between">
            <dt>距 6×3 精确基准差距：</dt>
            <dd className="font-mono font-medium text-gray-900">
              {plan.gapToExact === null
                ? '超预算不适用'
                : `${plan.gapToExact} 分（${((plan.optimalityRatio ?? 1) * 100).toFixed(1)}%）`}
            </dd>
          </div>
          <div className="flex justify-between">
            <dt>保底硬约束校验：</dt>
            <dd className="font-medium text-emerald-700">3 项保底全部合规</dd>
          </div>
        </dl>
      </div>

      <div className="mt-4 pt-3 border-t border-gray-100">
        <p className="text-xs text-gray-600 leading-relaxed">{plan.recommendationSummary}</p>
        {plan.methodId === 'exact_benchmark' && exactDisclaimer && (
          <p className="text-[11px] text-amber-800 bg-amber-50/80 border border-amber-200/70 rounded-lg p-2 mt-2 leading-relaxed">
            {typeof hardValidCount === 'number' && typeof budgetFeasibleCount === 'number'
              ? `网格统计：729 组总组合 → 保底合规 ${hardValidCount} 组 → 当前预算可行 ${budgetFeasibleCount} 组。`
              : ''}
            {exactDisclaimer}
          </p>
        )}
      </div>
    </article>
  )
}

function SelectionCell({ selection }: { selection: OptimizerIndicatorSelection }) {
  const badge = tierBadgeStyle(selection.tier)
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold"
          style={{
            backgroundColor: badge.bg,
            color: badge.color,
            border: `1px solid ${badge.border}`,
          }}
        >
          {selection.tierLabel}
        </span>
        {selection.diffFromBaseline === 'tighter' && (
          <span className="text-[11px] font-medium text-emerald-700">↑ 较基线收紧</span>
        )}
        {selection.diffFromBaseline === 'wider' && (
          <span className="text-[11px] font-medium text-amber-700">↓ 较基线放宽</span>
        )}
      </div>
      <p className="text-xs text-gray-800 font-medium">{selection.thresholdText}</p>
      <p className="text-[11px] font-mono text-gray-500">
        {selection.reviewSignals} 条（高危 {selection.highRiskSignals} / 误报 {selection.falsePositiveSignals}）·{' '}
        <span className="text-gray-800 font-semibold">{selection.weightedCoverage} 分</span>
      </p>
    </div>
  )
}

export default function ResourceOptimizer() {
  const [budgetInput, setBudgetInput] = useState<string>(String(DEFAULT_DEMO_MAX_SIGNALS))
  const [appliedBudget, setAppliedBudget] = useState<string>(String(DEFAULT_DEMO_MAX_SIGNALS))

  const query = useResourceOptimizer(SYNTHETIC_OPTIMIZER_STUDY_ID, appliedBudget)
  const envelope = query.data
  const data = envelope?.data
  const presets = data?.presetScenarios ?? DEFAULT_PRESET_SCENARIOS

  const parsedInputNum = Number(budgetInput)
  const sliderValue = Number.isFinite(parsedInputNum) && parsedInputNum >= 1
    ? Math.min(SLIDER_MAX_SIGNALS, Math.max(1, Math.trunc(parsedInputNum)))
    : DEFAULT_DEMO_MAX_SIGNALS

  const handleBudgetChange = (nextRaw: string) => {
    setBudgetInput(nextRaw)
    setAppliedBudget(nextRaw)
  }

  const errorDetail = query.isError ? formatOptimizerError(query.error) : null

  return (
    <div className="max-w-[1440px] mx-auto space-y-6 pb-12">
      {/* Mandatory Prominent Synthetic Non-Clinical Read-Only Banner */}
      <div
        role="note"
        data-testid="optimizer-synthetic-banner"
        className="rounded-2xl p-4 border-2 border-amber-400/80 bg-amber-50/90 text-amber-950"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <ShieldAlert className="shrink-0 mt-0.5 text-amber-700" size={20} />
            <div>
              <p className="text-sm font-bold leading-snug">
                {data?.bannerDisclaimer ?? OPTIMIZER_BANNER_DISCLAIMER}
              </p>
              <p className="text-xs text-amber-900/90 mt-1">
                预算单位固定为「{OPTIMIZER_BUDGET_UNIT_LABEL}」（正整数信号条数，每条触发信号等权计 1 条消耗）；
                包含安全/知情同意/研究级 QTL 保底硬约束、贪婪基线、确定性局部搜索与 6×3 精确穷举核验（不含模拟退火）。
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="px-2.5 py-1 rounded-full text-xs font-mono font-semibold bg-white border border-amber-300 text-amber-900">
              SYN-STUDY-OPT-001 · seed=42
            </span>
            <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-white border border-amber-300 text-amber-900">
              只读规划演示 · 零写回
            </span>
            {envelope?.fallbackActive && (
              <span
                data-testid="optimizer-offline-fallback-badge"
                className="px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-100 border border-emerald-400 text-emerald-900"
              >
                离线静态合成演示模式（VITE_RBQM_STATIC_FALLBACK=1 · fallbackActive）
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Interactive Budget Control Bar */}
      <section
        aria-label="资源预算交互控制"
        className="rounded-2xl p-6 bg-white border border-gray-200/80 shadow-xs space-y-5"
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <SlidersHorizontal size={18} className="text-emerald-600" />
              <h2 className="text-lg font-semibold text-gray-900">
                资源约束预算设定：{OPTIMIZER_BUDGET_UNIT_LABEL}
              </h2>
            </div>
            <p className="text-xs text-gray-500 mt-1">
              拖动滑块、输入正整数信号上限或点击右侧 4 类典型商务演示场景，实时只读重算阈值档位组合与近似差距。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <label htmlFor="optimizer-budget-input" className="text-xs font-medium text-gray-700">
                {OPTIMIZER_BUDGET_UNIT_LABEL}：
              </label>
              <input
                id="optimizer-budget-input"
                aria-label="最大可复核信号条数输入"
                type="text"
                inputMode="numeric"
                value={budgetInput}
                onChange={(e) => handleBudgetChange(e.target.value)}
                className="w-24 px-3 py-1.5 rounded-lg border border-gray-300 text-sm font-mono font-semibold text-gray-900 focus:outline-none focus:border-emerald-500"
              />
              <span className="text-xs text-gray-500">条</span>
            </div>
            <button
              type="button"
              onClick={() => handleBudgetChange(String(DEFAULT_DEMO_MAX_SIGNALS))}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-200 text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer"
            >
              <RotateCcw size={13} />
              重置默认（{DEFAULT_DEMO_MAX_SIGNALS} 条）
            </button>
          </div>
        </div>

        {/* Range Slider with Milestone Markers */}
        <div className="space-y-2">
          <input
            aria-label="最大可复核信号条数滑块"
            type="range"
            min={1}
            max={SLIDER_MAX_SIGNALS}
            step={1}
            value={sliderValue}
            onChange={(e) => handleBudgetChange(e.target.value)}
            className="w-full accent-emerald-500 cursor-pointer"
          />
          <div className="flex flex-wrap justify-between text-[11px] font-mono text-gray-500">
            <span>1 条（最低输入）</span>
            <span>保底门槛：{data?.minimumRequiredSignals ?? 26} 条</span>
            <span>常规全中档：{data?.baselineMediumSignals ?? 45} 条</span>
            <span>局部搜索跃升点：46 条</span>
            <span>全严档上限：{data?.allStrictSignals ?? 83} 条</span>
          </div>
        </div>

        {/* 4 One-Click Typical Scenario Preset Buttons */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 pt-1">
          {presets.map((preset) => {
            const active = appliedBudget === String(preset.maxSignals)
            return (
              <button
                key={preset.id}
                type="button"
                data-preset-id={preset.id}
                onClick={() => handleBudgetChange(String(preset.maxSignals))}
                className="text-left rounded-xl p-3 border transition-all cursor-pointer"
                style={{
                  backgroundColor: active ? 'rgba(24, 226, 153, 0.08)' : '#fafafa',
                  borderColor: active ? '#18E299' : 'rgba(0, 0, 0, 0.08)',
                }}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className="text-xs font-semibold text-gray-900">{preset.shortLabel}</span>
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-white border border-gray-200 text-gray-800">
                    {preset.maxSignals} 条
                  </span>
                </div>
                <p className="text-[11px] text-emerald-800 font-medium mb-1">{preset.badge}</p>
                <p className="text-[11px] text-gray-600 line-clamp-2 leading-relaxed">{preset.description}</p>
              </button>
            )
          })}
        </div>
      </section>

      <BudgetBriefPanel />

      {/* Loading State */}
      {query.isLoading && (
        <div className="rounded-2xl p-8 bg-white border border-gray-200 text-center text-sm text-gray-600">
          正在执行确定性资源约束阈值寻优试算（SYN-STUDY-OPT-001 · seed=42）…
        </div>
      )}

      {/* Fail-Closed Error State (Zero Silent Fallback) */}
      {query.isError && errorDetail && (
        <section
          role="alert"
          aria-label="寻优接口失败关闭提示"
          data-testid="optimizer-error-alert"
          className="rounded-2xl p-6 bg-red-50 border-2 border-red-300 text-red-950 space-y-2"
        >
          <div className="flex items-center gap-2.5">
            <AlertOctagon className="text-red-600 shrink-0" size={22} />
            <h3 className="text-base font-bold">
              资源约束阈值寻优请求失败（失败关闭{errorDetail.code ? ` · ${errorDetail.code}` : ''}）
            </h3>
          </div>
          <p className="text-sm text-red-900">{errorDetail.message}</p>
          <p className="text-xs text-red-800">
            默认模式下严格遵循失败关闭原则：未静默回退至本地静态数据，亦未生成任何伪造的“最优阈值组合”。请检查输入参数（1–10000 正整数）或确认本机只读接口可用。
          </p>
        </section>
      )}

      {/* Infeasible Budget Diagnostic Panel (1 <= maxSignals < minimumRequiredSignals) */}
      {!query.isError && data && !data.feasible && (
        <section
          aria-label="预算不可行诊断"
          data-testid="optimizer-infeasible-panel"
          className="rounded-2xl p-6 bg-red-50/70 border-2 border-red-300 space-y-5"
        >
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertOctagon className="text-red-600 shrink-0 mt-0.5" size={24} />
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg font-bold text-red-950">
                    预算不可行：低于安全与知情同意保底硬约束
                  </h3>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-mono font-semibold bg-red-100 text-red-800 border border-red-300">
                    {data.infeasibleReasonCode}
                  </span>
                </div>
                <p className="text-sm text-red-900 mt-1 leading-relaxed">{data.infeasibleMessage}</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-xl p-4 bg-white border border-red-200">
              <p className="text-xs text-gray-500">当前输入信号预算</p>
              <p className="text-2xl font-bold font-mono text-red-600 mt-1">{data.maxSignals} 条</p>
              <p className="text-xs text-gray-600 mt-1">单位：{data.budgetUnitLabel}</p>
            </div>
            <div className="rounded-xl p-4 bg-white border border-red-200">
              <p className="text-xs text-gray-500">保底最低所需信号条数</p>
              <p className="text-2xl font-bold font-mono text-gray-900 mt-1">
                {data.minimumRequiredSignals} 条
              </p>
              <p className="text-xs text-gray-600 mt-1">
                3 项保底中档 {data.hardFloorOnlySignals} 条 + 3 项运营宽档 {data.operationalMinimumSignals} 条
              </p>
            </div>
            <div className="rounded-xl p-4 bg-white border border-red-200">
              <p className="text-xs text-gray-500">不可削减预算缺口</p>
              <p className="text-2xl font-bold font-mono text-red-700 mt-1">
                缺口 {data.shortfallSignals} 条
              </p>
              <p className="text-xs text-gray-600 mt-1">需至少上调至 {data.minimumRequiredSignals} 条方可求解</p>
            </div>
          </div>

          <div className="rounded-xl p-4 bg-white border border-red-200">
            <h4 className="text-sm font-semibold text-gray-900 mb-3 flex items-center gap-2">
              <Lock size={15} className="text-amber-700" />
              触发保底硬约束的核心安全 / 知情同意 / 研究级 QTL 指标明细（禁降宽档）
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {data.hardConstraints.map((hc) => (
                <div key={hc.indicatorId} className="rounded-lg p-3 bg-amber-50/50 border border-amber-200/80">
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="text-xs font-mono text-gray-500">{hc.indicatorId}</span>
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-900">
                      {hc.hardFloorLabel}
                    </span>
                  </div>
                  <p className="text-sm font-semibold text-gray-900">{hc.name}</p>
                  <p className="text-xs text-gray-700 mt-1">
                    最低中档界限：<span className="font-mono font-medium">{hc.thresholdText}</span>
                  </p>
                  <p className="text-xs font-mono text-gray-800 mt-1">
                    最低必查信号：{hc.minimumSignals} 条（高危 {hc.highRiskSignals} / 误报 {hc.falsePositiveSignals}）
                  </p>
                  <p className="text-[11px] text-gray-600 mt-1.5 leading-relaxed">{hc.rationale}</p>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Feasible Budget Executive Presentation View */}
      {!query.isError &&
        data &&
        data.feasible &&
        data.baselineMedium &&
        data.greedy &&
        data.localSearch &&
        data.exactBenchmark && (
          <>
            {/* Summary KPI Cards + Visual Comparison Bars */}
            <section aria-label="关键指标摘要" className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className="rounded-2xl p-5 bg-white border border-gray-200/80 shadow-xs">
                  <p className="text-xs text-gray-500">推荐方案占用可复核信号</p>
                  <p className="text-3xl font-bold font-mono text-gray-900 mt-1">
                    {data.localSearch.usedSignals}
                    <span className="text-sm font-normal text-gray-500 ml-1">/ {data.maxSignals} 条</span>
                  </p>
                  <p className="text-xs text-gray-600 mt-2">
                    预算余量 <span className="font-mono font-semibold">{data.localSearch.remainingSignals}</span> 条 ·
                    高危 <span className="font-mono font-semibold">{data.localSearch.highRiskSignals}</span> 条 / 误报{' '}
                    <span className="font-mono font-semibold">{data.localSearch.falsePositiveSignals}</span> 条
                  </p>
                </div>

                <div className="rounded-2xl p-5 bg-white border border-gray-200/80 shadow-xs">
                  <p className="text-xs text-gray-500">严重度加权风险覆盖得分</p>
                  <p className="text-3xl font-bold font-mono text-emerald-700 mt-1">
                    {data.localSearch.weightedCoverage}
                    <span className="text-sm font-normal text-gray-500 ml-1">
                      / {data.maxPossibleCoverage} 分（{data.localSearch.coveragePct}%）
                    </span>
                  </p>
                  <p className="text-xs text-gray-600 mt-2">
                    {data.baselineMedium.withinBudget
                      ? `较固定全中档基线 ${signedNumber(data.localSearch.vsBaseline.coverageDelta)} 分`
                      : `常规全中档基线需 ${data.baselineMedium.usedSignals} 条（已超预算）`}
                  </p>
                </div>

                <div className="rounded-2xl p-5 bg-white border border-gray-200/80 shadow-xs">
                  <p className="text-xs text-gray-500">局部搜索相对贪婪净增益</p>
                  <p
                    className="text-3xl font-bold font-mono mt-1"
                    style={{ color: data.localSearch.netGainVsGreedy > 0 ? '#0fa76e' : '#0d0d0d' }}
                  >
                    {signedNumber(data.localSearch.netGainVsGreedy)} 分
                  </p>
                  <p className="text-xs text-gray-600 mt-2">
                    {data.localSearch.improvementSteps.length > 0
                      ? `执行 ${data.localSearch.improvementSteps.length} 步确定性邻域置换跳出贪婪陷阱`
                      : '当前预算下贪婪解已处于局部搜索邻域极值'}
                  </p>
                </div>

                <div className="rounded-2xl p-5 bg-white border border-gray-200/80 shadow-xs">
                  <p className="text-xs text-gray-500">未覆盖风险缺口 & 距精确基准差距</p>
                  <p className="text-3xl font-bold font-mono text-gray-900 mt-1">
                    {data.localSearch.uncoveredRiskGap} 分
                  </p>
                  <p className="text-xs text-gray-600 mt-2">
                    距 6×3 精确基准 gapToExact ={' '}
                    <span className="font-mono font-semibold">{data.localSearch.gapToExact}</span> 分（近似比{' '}
                    {((data.localSearch.optimalityRatio ?? 1) * 100).toFixed(1)}%）
                  </p>
                </div>
              </div>

              {/* Visual Horizontal Comparison Bars */}
              <div className="rounded-2xl p-5 bg-white border border-gray-200/80 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                    <TrendingUp size={16} className="text-emerald-600" />
                    各方法严重度加权风险覆盖与信号占用直观对比
                  </h3>
                  <span className="text-xs text-gray-500">
                    全严档理论上界：{data.maxPossibleCoverage} 分（需 {data.allStrictSignals} 条信号）
                  </span>
                </div>
                <div className="space-y-3">
                  {[data.baselineMedium, data.greedy, data.localSearch, data.exactBenchmark].map((m) => {
                    const covPct = Math.round((m.weightedCoverage / data.maxPossibleCoverage) * 100)
                    const isRec = m.methodId === 'local_search'
                    const over = !m.withinBudget
                    return (
                      <div key={m.methodId} className="grid grid-cols-1 md:grid-cols-12 items-center gap-2">
                        <div className="md:col-span-3 flex items-center gap-2">
                          <span className="text-xs font-medium text-gray-800">{m.methodLabel}</span>
                        </div>
                        <div className="md:col-span-6">
                          <div className="w-full h-3 rounded-full bg-gray-100 overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${covPct}%`,
                                backgroundColor: over ? '#f87171' : isRec ? '#18E299' : '#64748b',
                              }}
                            />
                          </div>
                        </div>
                        <div className="md:col-span-3 flex justify-between md:justify-end items-center gap-3 text-xs font-mono">
                          <span className="font-semibold text-gray-900">{m.weightedCoverage} 分</span>
                          <span style={{ color: over ? '#dc2626' : '#4b5563' }}>
                            {m.usedSignals}/{data.maxSignals} 条{over ? '（超预算）' : ''}
                          </span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </section>

            {/* Four-Column Side-by-Side Plan Comparison */}
            <section aria-label="四列方案同屏对照" data-testid="optimizer-four-columns" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
                  <Layers size={18} className="text-emerald-600" />
                  四列方案同屏对照（常规基线 vs 贪婪基线 vs 确定性局部搜索 vs 6×3 精确穷举基准）
                </h3>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
                <MethodColumnCard plan={data.baselineMedium} maxSignals={data.maxSignals} />
                <MethodColumnCard plan={data.greedy} maxSignals={data.maxSignals} />
                <MethodColumnCard plan={data.localSearch} maxSignals={data.maxSignals} isRecommended />
                <MethodColumnCard
                  plan={data.exactBenchmark}
                  maxSignals={data.maxSignals}
                  exactDisclaimer={data.exactBenchmarkDisclaimer}
                  hardValidCount={data.hardFloorValidCombinations}
                  budgetFeasibleCount={data.budgetFeasibleCombinations}
                />
              </div>
            </section>

            {/* 6 Synthetic Indicators x 4 Methods Comparison Matrix */}
            <section
              aria-label="指标档位对比矩阵"
              data-testid="optimizer-indicator-matrix"
              className="rounded-2xl p-6 bg-white border border-gray-200/80 shadow-xs space-y-4 overflow-x-auto"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900">
                    6 项合成指标 × 四种方案阈值档位对比矩阵
                  </h3>
                  <p className="text-xs text-gray-500 mt-0.5">
                    核心安全、知情同意与研究级 QTL 底线指标强制锁定最低中档（禁降宽档）；常规运营指标允许在宽/中/严三档间动态调配信号额度。
                  </p>
                </div>
              </div>

              <table className="w-full border-collapse text-left min-w-[960px]">
                <thead>
                  <tr className="border-b border-gray-200 text-xs text-gray-500">
                    <th className="py-3 pr-4 font-semibold">合成指标（权重 · 类别 · 保底约束）</th>
                    <th className="py-3 px-3 font-semibold">
                      固定常规基线
                      {!data.baselineMedium.withinBudget && (
                        <span className="ml-1 text-red-600">（超预算）</span>
                      )}
                    </th>
                    <th className="py-3 px-3 font-semibold">贪婪基线</th>
                    <th
                      className="py-3 px-3 font-semibold rounded-t-lg"
                      style={{ backgroundColor: 'rgba(24, 226, 153, 0.08)', color: '#065f46' }}
                    >
                      确定性局部搜索（推荐）
                    </th>
                    <th className="py-3 pl-3 font-semibold">6×3 精确穷举基准</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 text-sm">
                  {data.indicators.map((ind, idx) => (
                    <tr key={ind.id} className="hover:bg-gray-50/60">
                      <td className="py-3.5 pr-4 align-top max-w-xs">
                        <div className="flex flex-wrap items-center gap-1.5 mb-1">
                          <span className="text-xs font-mono text-gray-500">{ind.id}</span>
                          <span className="px-2 py-0.5 rounded-full text-[11px] bg-gray-100 text-gray-700">
                            {ind.scope === 'study_qtl' ? '研究级 QTL' : '中心级 KRI'} · 权重 {ind.severityWeight}
                          </span>
                          {ind.hardFloorProtected && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-900 border border-amber-300/70">
                              <Lock size={10} />
                              保底硬约束：禁降宽档
                            </span>
                          )}
                        </div>
                        <p className="font-semibold text-gray-900">{ind.name}</p>
                        <p className="text-xs text-gray-500 mt-0.5">{ind.description}</p>
                      </td>
                      <td className="py-3.5 px-3 align-top">
                        <SelectionCell selection={data.baselineMedium!.selections[idx]} />
                      </td>
                      <td className="py-3.5 px-3 align-top">
                        <SelectionCell selection={data.greedy!.selections[idx]} />
                      </td>
                      <td
                        className="py-3.5 px-3 align-top"
                        style={{ backgroundColor: 'rgba(24, 226, 153, 0.05)' }}
                      >
                        <SelectionCell selection={data.localSearch!.selections[idx]} />
                      </td>
                      <td className="py-3.5 pl-3 align-top">
                        <SelectionCell selection={data.exactBenchmark!.selections[idx]} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {/* Bottom Two Panels: Local Search Improvement Steps & Uncovered Risk List */}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
              <section
                aria-label="局部搜索改进路径与推荐理由"
                className="rounded-2xl p-6 bg-white border border-gray-200/80 shadow-xs space-y-4"
              >
                <div className="flex items-center gap-2">
                  <Sparkles size={18} className="text-emerald-600" />
                  <h3 className="text-lg font-semibold text-gray-900">局部搜索改进路径与推荐理由</h3>
                </div>

                <div className="rounded-xl p-4 bg-emerald-50/60 border border-emerald-200/80">
                  <p className="text-xs font-semibold text-emerald-900 mb-1">管理者白话推荐摘要</p>
                  <p className="text-sm text-gray-800 leading-relaxed">
                    {data.localSearch.recommendationSummary}
                  </p>
                </div>

                {data.localSearch.improvementSteps.length > 0 ? (
                  <div className="space-y-3">
                    {data.localSearch.improvementSteps.map((step) => (
                      <div
                        key={step.stepIndex}
                        className="rounded-xl p-4 bg-gray-50 border border-gray-200/80 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-900">
                            第 {step.stepIndex} 步 · {step.moveLabel}
                          </span>
                          <span className="text-xs font-mono font-semibold text-emerald-700">
                            信号 {signedNumber(step.netSignalDelta)} 条 · 净覆盖增益 +{step.netCoverageGain} 分
                          </span>
                        </div>
                        <p className="text-xs text-gray-800 leading-relaxed">{step.explanation}</p>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl p-4 bg-gray-50 border border-gray-200/70 flex items-start gap-2.5">
                    <CheckCircle2 size={16} className="text-emerald-600 shrink-0 mt-0.5" />
                    <p className="text-xs text-gray-700 leading-relaxed">
                      当前信号预算（{data.maxSignals} 条）下，贪婪基线解已处于 1-opt / 2-opt 确定性局部搜索邻域极值，无需额外退档置换。
                    </p>
                  </div>
                )}
              </section>

              <section
                aria-label="未覆盖风险清单"
                className="rounded-2xl p-6 bg-white border border-gray-200/80 shadow-xs space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ArrowUpRight size={18} className="text-amber-600" />
                    <h3 className="text-lg font-semibold text-gray-900">未覆盖风险清单（推荐方案未达严档项）</h3>
                  </div>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-mono font-semibold bg-amber-50 border border-amber-200 text-amber-900">
                    剩余未覆盖缺口：{data.localSearch.uncoveredRiskGap} 分
                  </span>
                </div>

                {data.localSearch.uncoveredRisks.length === 0 ? (
                  <div className="rounded-xl p-4 bg-emerald-50/60 border border-emerald-200 text-xs text-emerald-900">
                    当前预算充裕，全部 6 项合成指标均已配置至严档（未覆盖风险缺口 0 分）。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {data.localSearch.uncoveredRisks.map((risk) => (
                      <div
                        key={risk.indicatorId}
                        className="rounded-xl p-3.5 bg-gray-50 border border-gray-200/80 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold text-gray-900">{risk.indicatorName}</span>
                            <span className="text-xs text-gray-500">（当前{risk.selectedTierLabel}）</span>
                          </div>
                          <span className="text-xs font-mono font-semibold text-amber-800">
                            缺口 {risk.uncoveredGap} 分 · 升严档需 +{risk.additionalSignalsToStrict} 条
                          </span>
                        </div>
                        <p className="text-xs text-gray-600 leading-relaxed">{risk.note}</p>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
    </div>
  )
}
