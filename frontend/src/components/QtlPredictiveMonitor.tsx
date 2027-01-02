import { useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  FileText,
  Gauge,
  Info,
  Lock,
  Printer,
  ShieldAlert,
} from 'lucide-react'
import SyntheticNote from '../rbqm/SyntheticNote'
import {
  fetchQtlMonitorExport,
  formatQtlMonitorError,
  useQtlMonitor,
} from '../rbqm/qtlPredictive'
import {
  QTL_DEFAULT_PRIOR_KEY,
  QTL_DEFAULT_SCENARIO_ID,
  QTL_DEFAULT_SOURCE_STORE,
  QTL_DEFAULT_STUDY_ID,
  SYN_QTL_SCENARIOS,
  type QtlDriftDiagnostics,
  type QtlMonitorDocument,
  type QtlPredictiveBand,
  type QtlPriorKey,
  type QtlPriorResult,
  type QtlScenarioId,
  type QtlSourceStore,
} from '../rbqm/qtlPredictiveStatic'

function formatPct(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(digits)}%`
}

function formatFixed(value: number | null, digits = 4): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return value.toFixed(digits)
}

function formatSigned(value: number | null, digits = 4): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`
}

function bandStyle(band: QtlPredictiveBand): { bg: string; color: string; border: string } {
  if (band === 'action_prob_alert') {
    return { bg: '#fee2e2', color: '#991b1b', border: '#fca5a5' }
  }
  if (band === 'secondary_prob_warning') {
    return { bg: '#fef3c7', color: '#92400e', border: '#fcd34d' }
  }
  return { bg: '#d4fae8', color: '#065f46', border: '#6ee7b7' }
}

function driftBadgePresentation(drift: QtlDriftDiagnostics): {
  state: 'unavailable' | 'no_drift' | 'drift_upward' | 'drift_downward'
  label: string
  style: { backgroundColor: string; color: string; border?: string }
  iconClass: string
  printSummary: string
} {
  if (!drift.available) {
    return {
      state: 'unavailable',
      label: '未执行时间漂移检验（缺少分段计数）',
      style: { backgroundColor: '#f3f4f6', color: '#374151', border: '1px solid #d1d5db' },
      iconClass: 'text-gray-500',
      printSummary: 'available=false · 未执行时间漂移检验（缺少分段计数） · driftZ=null',
    }
  }
  const zText = drift.driftZ === null ? 'null' : formatSigned(drift.driftZ)
  if (!drift.temporalDriftDetected) {
    return {
      state: 'no_drift',
      label: `未检出显著时间漂移（|z| ≤ ${drift.zThreshold.toFixed(1)}）`,
      style: { backgroundColor: '#d4fae8', color: '#065f46' },
      iconClass: 'text-emerald-700',
      printSummary: `available=true · temporalDriftDetected=false · driftZ=${zText}`,
    }
  }
  if ((drift.driftZ ?? 0) < 0) {
    return {
      state: 'drift_downward',
      label: `检出显著时间漂移（后半程下降，|z| > ${drift.zThreshold.toFixed(1)}）`,
      style: { backgroundColor: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d' },
      iconClass: 'text-amber-700',
      printSummary: `available=true · temporalDriftDetected=true（后半程下降） · driftZ=${zText}`,
    }
  }
  return {
    state: 'drift_upward',
    label: `检出显著时间漂移（后半程上升，|z| > ${drift.zThreshold.toFixed(1)}）`,
    style: { backgroundColor: '#fee2e2', color: '#991b1b' },
    iconClass: 'text-red-700',
    printSummary: `available=true · temporalDriftDetected=true（后半程上升） · driftZ=${zText}`,
  }
}

function downloadBlob(filename: string, content: string, mimeType: string): void {
  if (typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function DualTrackGauge({ doc }: { doc: QtlMonitorDocument }) {
  if (!doc.threshold || !doc.counts) return null
  const { warningThreshold, actionThreshold } = doc.threshold
  const {
    observedEvents,
    evaluatedSubjects,
    plannedTotalSubjects,
    remainingSubjects,
    enrollmentProgressPct,
    observedRate,
    minBreachEventsMStar,
    remainingBreachThresholdKStar,
    priorOnlyMode,
  } = doc.counts

  const trackMax = Math.max(actionThreshold * 1.4, (observedRate ?? 0) * 1.15, 0.2)
  const warnPos = Math.min(100, (warningThreshold / trackMax) * 100)
  const actionPos = Math.min(100, (actionThreshold / trackMax) * 100)
  const observedPos = observedRate === null ? 0 : Math.min(100, (observedRate / trackMax) * 100)
  const posteriorPos = doc.posteriorMean === null ? 0 : Math.min(100, (doc.posteriorMean / trackMax) * 100)

  const observedFillColor = doc.observedCrossedActionLimit
    ? '#dc2626'
    : doc.observedCrossedSecondaryLimit
      ? '#d97706'
      : '#0fa76e'

  return (
    <section
      data-testid="qtl-threshold-track"
      aria-label="研究级 QTL 双轨阈值与入组进度"
      className="card space-y-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-mono mb-1">DUAL-TRACK QTL PROGRESS</p>
          <h2 className="text-h3">累计事件进度与二级预警限 / QTL 行动限对照</h2>
          <p className="text-small mt-1">
            指标 <span className="font-mono font-semibold text-gray-900">{doc.threshold.metric}</span>（单位：
            <span className="font-mono">{doc.threshold.unit}</span>，越界口径{' '}
            <span className="font-mono font-semibold">&gt;=</span>）
          </p>
        </div>
        <span
          data-testid="qtl-observed-status-badge"
          className="badge"
          style={
            doc.observedCrossedActionLimit
              ? { backgroundColor: '#fee2e2', color: '#991b1b' }
              : doc.observedCrossedSecondaryLimit
                ? { backgroundColor: '#fef3c7', color: '#92400e' }
                : { backgroundColor: '#d4fae8', color: '#065f46' }
          }
        >
          {doc.observedThresholdStatusLabel}
        </span>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
          <p className="text-xs text-gray-500">当前累计偏离 y / n</p>
          <p data-testid="qtl-yn-value" className="text-2xl font-bold font-mono text-gray-900 mt-1">
            {observedEvents} / {evaluatedSubjects}
          </p>
          <p className="text-xs text-gray-600 mt-1">
            {priorOnlyMode ? '尚无已评价受试者（priorOnlyMode=true）' : `当前观测率 ${formatPct(observedRate)}`}
          </p>
        </div>

        <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
          <p className="text-xs text-gray-500">入组评价进度 n / N_total</p>
          <p data-testid="qtl-enrollment-value" className="text-2xl font-bold font-mono text-gray-900 mt-1">
            {evaluatedSubjects} / {plannedTotalSubjects}
          </p>
          <p className="text-xs text-gray-600 mt-1">
            进度 {enrollmentProgressPct.toFixed(1)}% · 剩余未评价 N_rem = {remainingSubjects}
          </p>
        </div>

        <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
          <p className="text-xs text-gray-500">精确最小越界总事件数 M*</p>
          <p data-testid="qtl-mstar-value" className="text-2xl font-bold font-mono text-gray-900 mt-1">
            {minBreachEventsMStar}
          </p>
          <p className="text-xs text-gray-600 mt-1">
            Decimal ROUND_CEILING({plannedTotalSubjects} × {actionThreshold})
          </p>
        </div>

        <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
          <p className="text-xs text-gray-500">剩余需发生事件数 k*</p>
          <p data-testid="qtl-kstar-value" className="text-2xl font-bold font-mono text-gray-900 mt-1">
            {remainingBreachThresholdKStar}
          </p>
          <p className="text-xs text-gray-600 mt-1">
            max(0, M* − y) · 剩余容量 {remainingSubjects} 例
          </p>
        </div>
      </div>

      {/* Track 1: Enrollment Progress */}
      <div className="space-y-1.5">
        <div className="flex justify-between text-xs text-gray-600">
          <span className="font-medium">轨道 1 · 入组评价进度（n / N_total）</span>
          <span className="font-mono">
            {evaluatedSubjects}/{plannedTotalSubjects}（{enrollmentProgressPct.toFixed(1)}%）
          </span>
        </div>
        <div className="w-full h-2.5 rounded-full bg-gray-100 overflow-hidden">
          <div
            className="h-full rounded-full transition-all"
            style={{ width: `${Math.min(100, enrollmentProgressPct)}%`, backgroundColor: '#18E299' }}
          />
        </div>
      </div>

      {/* Track 2: Dual-Limit Proportion Track */}
      <div className="space-y-2">
        <div className="flex flex-wrap justify-between gap-2 text-xs text-gray-600">
          <span className="font-medium">轨道 2 · 比例观测值 vs 二级预警限与 QTL 行动限</span>
          <span className="font-mono">
            二级预警限 {formatPct(warningThreshold)} ({warningThreshold}) · QTL 行动限{' '}
            {formatPct(actionThreshold)} ({actionThreshold})
          </span>
        </div>
        <div className="relative w-full h-4 rounded-full bg-gray-100 overflow-visible">
          {!priorOnlyMode && (
            <div
              className="h-full rounded-full transition-all"
              style={{ width: `${observedPos}%`, backgroundColor: observedFillColor }}
            />
          )}
          <div
            title={`二级预警限 ${formatPct(warningThreshold)}`}
            className="absolute top-[-4px] bottom-[-4px] w-0.5 bg-amber-600"
            style={{ left: `${warnPos}%` }}
          />
          <div
            title={`QTL 行动限 ${formatPct(actionThreshold)}`}
            className="absolute top-[-4px] bottom-[-4px] w-0.5 bg-red-600"
            style={{ left: `${actionPos}%` }}
          />
          {doc.posteriorMean !== null && (
            <div
              title={`后验均值 ${formatFixed(doc.posteriorMean)}`}
              className="absolute top-[-5px] w-2.5 h-6 rounded-xs border border-gray-900 bg-white/90"
              style={{ left: `calc(${posteriorPos}% - 5px)` }}
            />
          )}
        </div>
        <div className="flex flex-wrap gap-4 text-[11px] text-gray-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ backgroundColor: observedFillColor }} />
            观测率：{priorOnlyMode ? 'N/A（仅先验模式）' : formatPct(observedRate)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-0.5 h-3 bg-amber-600" />
            二级预警限：{formatPct(warningThreshold)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-0.5 h-3 bg-red-600" />
            QTL 行动限：{formatPct(actionThreshold)}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-2 h-3 border border-gray-900 bg-white" />
            参照后验均值：{formatPct(doc.posteriorMean)}
          </span>
        </div>
      </div>
    </section>
  )
}

function PriorCard({
  prior,
  isActiveReference,
  badgeText,
}: {
  prior: QtlPriorResult
  isActiveReference: boolean
  badgeText: string
}) {
  const pill = bandStyle(prior.predictiveBand)
  return (
    <article
      data-testid={`qtl-prior-card-${prior.priorKey}`}
      className="rounded-2xl p-6 space-y-4 transition-all"
      style={{
        backgroundColor: isActiveReference ? 'rgba(24, 226, 153, 0.04)' : '#ffffff',
        border: isActiveReference ? '2px solid #18E299' : '1px solid rgba(0, 0, 0, 0.08)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-mono">{prior.priorKey === 'jeffreys' ? 'JEFFREYS PRIOR' : 'UNIFORM PRIOR'}</p>
          <h3 className="text-h3 mt-0.5">{prior.label}</h3>
        </div>
        <span
          className="badge"
          style={
            prior.priorKey === 'jeffreys'
              ? { backgroundColor: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' }
              : { backgroundColor: '#f5f5f5', color: '#525252', border: '1px solid #e5e5e5' }
          }
        >
          {badgeText}
        </span>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-3 p-4 rounded-xl bg-gray-50/90 border border-gray-100">
        <div>
          <p className="text-xs text-gray-500">精确终期越界后验预测概率 P_breach</p>
          <p
            data-testid={`qtl-breach-prob-${prior.priorKey}`}
            className="text-3xl font-bold font-mono text-gray-900 mt-1"
          >
            {formatFixed(prior.breachProb)}
          </p>
          <p className="text-xs text-gray-600 mt-0.5">{formatPct(prior.breachProb)}</p>
        </div>
        <span
          data-testid={`qtl-band-${prior.priorKey}`}
          className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold"
          style={{
            backgroundColor: pill.bg,
            color: pill.color,
            border: `1px solid ${pill.border}`,
          }}
        >
          {prior.predictiveBandLabel}
          <span className="font-mono text-[11px] opacity-80">({prior.predictiveBand})</span>
        </span>
      </div>

      <dl className="grid grid-cols-2 gap-3 text-xs text-gray-600">
        <div className="p-3 rounded-lg bg-white border border-gray-100">
          <dt className="text-gray-500">后验均值（Posterior Mean）</dt>
          <dd data-testid={`qtl-post-mean-${prior.priorKey}`} className="font-mono text-base font-semibold text-gray-900 mt-1">
            {formatFixed(prior.posteriorMean)}
          </dd>
        </div>
        <div className="p-3 rounded-lg bg-white border border-gray-100">
          <dt className="text-gray-500">后验标准差（Posterior SD）</dt>
          <dd data-testid={`qtl-post-sd-${prior.priorKey}`} className="font-mono text-base font-semibold text-gray-900 mt-1">
            {formatFixed(prior.posteriorSd)}
          </dd>
        </div>
      </dl>

      <p className="text-xs text-gray-500 font-mono">
        先验 Beta({prior.alpha0}, {prior.beta0}) → 后验 Beta({prior.posteriorAlpha}, {prior.posteriorBeta})
      </p>
    </article>
  )
}

export default function QtlPredictiveMonitor() {
  const [studyId] = useState(QTL_DEFAULT_STUDY_ID)
  const [sourceStore, setSourceStore] = useState<QtlSourceStore>(QTL_DEFAULT_SOURCE_STORE)
  const [scenarioId, setScenarioId] = useState<QtlScenarioId>(QTL_DEFAULT_SCENARIO_ID)
  const [defaultPrior, setDefaultPrior] = useState<QtlPriorKey>(QTL_DEFAULT_PRIOR_KEY)
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false)

  const [exportStatus, setExportStatus] = useState('')
  const [exportError, setExportError] = useState('')
  const [exportingFormat, setExportingFormat] = useState<'json' | 'markdown' | null>(null)
  const [lastFailedExportFormat, setLastFailedExportFormat] = useState<'json' | 'markdown' | null>(null)
  const exportRequestToken = useRef(0)

  const queryParams = { studyId, sourceStore, scenarioId, defaultPrior }
  const monitorQuery = useQtlMonitor(queryParams)
  const doc = monitorQuery.data?.data
  const fallbackActive = monitorQuery.data?.fallbackActive === true

  const invalidatePendingExports = () => {
    exportRequestToken.current += 1
    setExportingFormat(null)
    setLastFailedExportFormat(null)
    setExportStatus('')
    setExportError('')
  }

  const handleSourceChange = (next: QtlSourceStore) => {
    if (next === sourceStore) return
    invalidatePendingExports()
    setSourceStore(next)
  }

  const handleScenarioChange = (next: QtlScenarioId) => {
    if (next === scenarioId) return
    invalidatePendingExports()
    setScenarioId(next)
  }

  const handlePriorChange = (next: QtlPriorKey) => {
    if (next === defaultPrior) return
    invalidatePendingExports()
    setDefaultPrior(next)
  }

  const triggerExport = async (format: 'json' | 'markdown') => {
    if (!doc || exportingFormat !== null) return
    const token = ++exportRequestToken.current
    setExportingFormat(format)
    setLastFailedExportFormat(null)
    setExportStatus('')
    setExportError('')
    try {
      const exported = await fetchQtlMonitorExport(queryParams, format, doc)
      if (token !== exportRequestToken.current) return
      downloadBlob(exported.filename, exported.content, exported.mimeType)
      setExportStatus(
        format === 'markdown'
          ? `已生成只读 Markdown 归档（${exported.filename}）`
          : `已生成只读 JSON 归档（${exported.filename}）`,
      )
    } catch (error) {
      if (token !== exportRequestToken.current) return
      const formatted = formatQtlMonitorError(error)
      setLastFailedExportFormat(format)
      setExportError(
        `无法导出 ${format.toUpperCase()} 归档：${formatted.code ? `${formatted.code}：` : ''}${formatted.message}。未生成文件，默认模式下未静默回退。`,
      )
    } finally {
      if (token === exportRequestToken.current) {
        setExportingFormat(null)
      }
    }
  }

  const handlePrint = () => {
    setPrintPreviewOpen(true)
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print()
    }
  }

  const errInfo = monitorQuery.isError ? formatQtlMonitorError(monitorQuery.error) : null

  return (
    <div
      data-testid="qtl-predictive-monitor"
      data-print-active={printPreviewOpen ? 'true' : 'false'}
      className="space-y-6 max-w-6xl mx-auto pb-12"
    >
      {/* Top Governance Banner */}
      <section
        data-testid="qtl-synthetic-banner"
        className="rounded-2xl p-5 border border-amber-300/80 bg-amber-50/70 space-y-2.5 no-print"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-gray-900 text-white font-mono">
              <Gauge size={13} />
              {studyId}
            </span>
            <span
              data-testid="qtl-source-store-badge"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold"
              style={
                sourceStore === 'rbqm'
                  ? { backgroundColor: '#d4fae8', color: '#065f46', border: '1px solid #6ee7b7' }
                  : { backgroundColor: '#dbeafe', color: '#1e40af', border: '1px solid #93c5fd' }
              }
            >
              <Database size={13} />
              来源存储：{sourceStore === 'rbqm' ? 'RBQM 阈值库' : 'CtQ 已批计划'}
            </span>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-white border border-gray-200 text-gray-700">
              <Lock size={12} />
              只读分析 · 零写回 · 双存储物理分离
            </span>
            {fallbackActive && (
              <span
                data-testid="qtl-fallback-badge"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-200 text-amber-950"
              >
                离线静态合成回退模式（fallbackActive）
              </span>
            )}
          </div>
          <span className="text-xs font-mono text-amber-950">
            精确闭式 Beta-Binomial（math.lgamma + Decimal ROUND_CEILING · 零 Monte Carlo）
          </span>
        </div>
        <div className="text-xs text-amber-950">
          <SyntheticNote />
        </div>
      </section>

      {/* Confirmed Prior Selection Banner */}
      <section
        data-testid="qtl-prior-selection-banner"
        className="rounded-xl p-4 border border-blue-200 bg-blue-50/60 text-xs text-blue-950 flex items-start gap-3 no-print"
      >
        <Info size={16} className="shrink-0 mt-0.5 text-blue-700" />
        <p className="leading-relaxed">
          <strong>先验选型口径（已确认）：</strong>
          已按启曈 2027-01-02 19:19 选型（<code>msg_01MBB20C8W4EHN2EKTS9DJKF7P</code> /{' '}
          <code>msg_01MBB20CAP70JE5BCHD27KJJSC</code>）默认采用 <strong>Jeffreys Beta(0.5, 0.5)</strong>{' '}
          弱信息先验，并同步并列展示 <strong>Uniform Beta(1, 1)</strong> 敏感度（保留只读参照视角切换）。
        </p>
      </section>

      {/* Controls Bar */}
      <section
        aria-label="监查情景与存储来源控制"
        className="card space-y-4 no-print"
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-gray-700">1. 选择独立阈值来源存储（物理隔离，绝不合并或静默回退）</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="来源存储切换">
              <button
                type="button"
                data-testid="qtl-source-rbqm"
                onClick={() => handleSourceChange('rbqm')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-all ${
                  sourceStore === 'rbqm'
                    ? 'bg-gray-900 text-white'
                    : 'bg-white text-gray-700 border border-gray-200 hover:border-gray-400'
                }`}
              >
                RBQM 阈值库（sourceStore=rbqm）
              </button>
              <button
                type="button"
                data-testid="qtl-source-ctq"
                onClick={() => handleSourceChange('ctq')}
                className={`px-3.5 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-all ${
                  sourceStore === 'ctq'
                    ? 'bg-blue-700 text-white'
                    : 'bg-white text-gray-700 border border-gray-200 hover:border-gray-400'
                }`}
              >
                CtQ 已批计划（sourceStore=ctq）
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="qtl-export-json"
              disabled={!doc || exportingFormat !== null}
              onClick={() => {
                void triggerExport('json')
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 bg-white disabled:opacity-40 cursor-pointer"
            >
              <Download size={13} />
              {exportingFormat === 'json' ? '正在导出 JSON…' : '导出 JSON'}
            </button>
            <button
              type="button"
              data-testid="qtl-export-markdown"
              disabled={!doc || exportingFormat !== null}
              onClick={() => {
                void triggerExport('markdown')
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 bg-white disabled:opacity-40 cursor-pointer"
            >
              <FileText size={13} />
              {exportingFormat === 'markdown' ? '正在导出 Markdown…' : '导出 Markdown'}
            </button>
            <button
              type="button"
              data-testid="qtl-print-view"
              disabled={!doc}
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 bg-white disabled:opacity-40 cursor-pointer"
            >
              <Printer size={13} />
              只读打印视图
            </button>
          </div>
        </div>

        <div className="space-y-1.5 pt-2 border-t border-gray-100">
          <p className="text-xs font-semibold text-gray-700">2. 选择确定性合成期中情景（SYN-*）</p>
          <div className="flex flex-wrap gap-2" role="group" aria-label="合成期中情景切换">
            {SYN_QTL_SCENARIOS.map((item) => {
              const active = item.scenarioId === scenarioId
              return (
                <button
                  key={item.scenarioId}
                  type="button"
                  data-testid={`qtl-scenario-${item.scenarioId}`}
                  onClick={() => handleScenarioChange(item.scenarioId)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium cursor-pointer transition-all ${
                    active
                      ? 'bg-emerald-600 text-white'
                      : 'bg-gray-50 text-gray-700 border border-gray-200 hover:border-gray-400'
                  }`}
                >
                  {item.shortLabel}（{item.observedEvents}/{item.evaluatedSubjects}）
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-gray-100">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-gray-700">3. 只读参照视角切换（默认 Jeffreys，双先验始终并列）：</span>
            <button
              type="button"
              data-testid="qtl-prior-toggle-jeffreys"
              onClick={() => handlePriorChange('jeffreys')}
              className={`px-3 py-1 rounded-full text-xs font-medium cursor-pointer ${
                defaultPrior === 'jeffreys'
                  ? 'bg-gray-900 text-white'
                  : 'bg-white text-gray-700 border border-gray-200'
              }`}
            >
              Jeffreys Beta(0.5, 0.5)（默认弱信息先验）
            </button>
            <button
              type="button"
              data-testid="qtl-prior-toggle-uniform"
              onClick={() => handlePriorChange('uniform')}
              className={`px-3 py-1 rounded-full text-xs font-medium cursor-pointer ${
                defaultPrior === 'uniform'
                  ? 'bg-gray-900 text-white'
                  : 'bg-white text-gray-700 border border-gray-200'
              }`}
            >
              Uniform Beta(1, 1)（敏感度参照）
            </button>
          </div>
          {doc && (
            <span className="text-xs text-gray-500">
              当前情景：{doc.scenarioLabel}
            </span>
          )}
        </div>

        {exportStatus && (
          <p data-testid="qtl-export-status" className="text-xs font-medium text-emerald-800">
            {exportStatus}
          </p>
        )}
        {exportError && (
          <div
            role="alert"
            data-testid="qtl-export-error"
            className="rounded-xl p-3.5 bg-red-50 border border-red-300 text-xs text-red-950 flex flex-wrap items-center justify-between gap-2"
          >
            <span>{exportError}</span>
            <button
              type="button"
              data-testid="qtl-export-retry"
              disabled={!doc || exportingFormat !== null}
              onClick={() => {
                void triggerExport(lastFailedExportFormat ?? 'markdown')
              }}
              className="px-3 py-1 rounded-full border border-red-300 text-xs font-medium text-red-950 bg-white cursor-pointer"
            >
              {lastFailedExportFormat === 'json' ? '重试导出 JSON' : '重试导出 Markdown'}
            </button>
          </div>
        )}
      </section>

      {/* Loading State */}
      {monitorQuery.isLoading && (
        <div role="status" data-testid="qtl-loading" className="card text-sm text-gray-600">
          正在执行精确闭式 Beta-Binomial 后验预测计算…
        </div>
      )}

      {/* Fail-Closed Error State */}
      {monitorQuery.isError && errInfo && (
        <div
          role="alert"
          data-testid="qtl-error-panel"
          className="rounded-2xl p-6 bg-red-50 border border-red-300 text-sm text-red-950 space-y-2"
        >
          <div className="flex items-center gap-2 font-semibold">
            <ShieldAlert size={18} />
            <span>请求已 fail-closed 拒绝{errInfo.code ? `（${errInfo.code}）` : ''}</span>
          </div>
          <p>{errInfo.message}</p>
          <p className="text-xs text-red-800">
            系统未回退其他存储来源，也未改写任何阈值配置或自动创建风险工单。
          </p>
        </div>
      )}

      {/* Explicit CtQ Empty State */}
      {doc && !doc.hasApprovedProportionQtl && (
        <section
          data-testid="qtl-ctq-empty-state"
          aria-label="CtQ 已批比例 QTL 显式空态"
          className="rounded-2xl p-6 bg-blue-50/50 border border-blue-300 space-y-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <AlertTriangle size={18} className="text-blue-800" />
            <h2 className="text-base font-semibold text-blue-950">
              CtQ 已批计划中暂无比例型研究级 QTL（hasApprovedProportionQtl = false）
            </h2>
            <span className="badge" style={{ backgroundColor: '#dbeafe', color: '#1e40af' }}>
              {doc.emptyStateReason}
            </span>
          </div>
          <p className="text-sm text-blue-950 leading-relaxed">{doc.emptyStateMessage}</p>
          <p className="text-xs text-blue-900">
            物理隔离状态：<code>physicalSeparationMaintained = true</code> ·{' '}
            <code>fellBackToRbqm = false</code>（绝不静默借用 RBQM 阈值库中的 THR-QTL-PD-V1）。
          </p>
          {doc.sourceRecord?.nonProportionQtls && doc.sourceRecord.nonProportionQtls.length > 0 && (
            <div className="rounded-xl p-3 bg-white border border-blue-200 text-xs text-gray-700 space-y-1">
              <p className="font-semibold text-gray-900">已发现的非 proportion 单位 CtQ QTL（未自动换算）：</p>
              {doc.sourceRecord.nonProportionQtls.map((item) => (
                <p key={`${item.candidateId ?? ''}-${item.metric}`} className="font-mono">
                  {item.metric}（{item.title ?? '—'}）：单位={item.unit}，预警={item.warningThreshold}，行动={item.actionThreshold}
                </p>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Main Predictive Content */}
      {doc && doc.hasApprovedProportionQtl && doc.priors && doc.drift && doc.threshold && doc.counts && (
        <>
          <DualTrackGauge doc={doc} />

          {/* Dual Priors Side-by-Side */}
          <section data-testid="qtl-dual-priors" aria-label="双先验后验预测对照" className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-mono">EXACT CLOSED-FORM BETA-BINOMIAL PREDICTIVE PROBABILITY</p>
                <h2 className="text-h3">双弱信息先验终期越界概率并列对照</h2>
              </div>
              <span
                data-testid="qtl-sensitivity-delta"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-mono bg-gray-100 text-gray-800"
              >
                先验敏感度差 ΔP (Uniform − Jeffreys) = {formatSigned(doc.priorSensitivityDelta)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <PriorCard
                prior={doc.priors.jeffreys}
                isActiveReference={doc.activePrior === 'jeffreys'}
                badgeText="默认弱信息先验 · 已确认选型"
              />
              <PriorCard
                prior={doc.priors.uniform}
                isActiveReference={doc.activePrior === 'uniform'}
                badgeText="敏感度并列参照"
              />
            </div>
          </section>

          {/* Two-Stage Temporal Drift Diagnostic */}
          {(() => {
            const driftBadge = driftBadgePresentation(doc.drift)
            return (
              <section
                data-testid="qtl-drift-panel"
                aria-label="两阶段时间漂移与可换性诊断"
                className="card space-y-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Activity size={18} className={driftBadge.iconClass} />
                    <h2 className="text-h3">两阶段时间漂移诊断（可换性核查）</h2>
                  </div>
                  <span
                    data-testid="qtl-drift-badge"
                    data-drift-state={driftBadge.state}
                    className="badge"
                    style={driftBadge.style}
                  >
                    {driftBadge.label}
                  </span>
                </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
                <p className="text-xs text-gray-500">前半程事件率（y₁ / n₁）</p>
                <p className="text-xl font-bold font-mono text-gray-900 mt-1">
                  {doc.drift.available
                    ? `${doc.drift.earlyEvents} / ${doc.drift.earlyEvaluated} (${formatPct(doc.drift.earlyRate, 1)})`
                    : '—'}
                </p>
              </div>
              <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
                <p className="text-xs text-gray-500">后半程事件率（y₂ / n₂）</p>
                <p className="text-xl font-bold font-mono text-gray-900 mt-1">
                  {doc.drift.available
                    ? `${doc.drift.lateEvents} / ${doc.drift.lateEvaluated} (${formatPct(doc.drift.lateRate, 1)})`
                    : '—'}
                </p>
              </div>
              <div className="rounded-xl p-4 bg-gray-50 border border-gray-100">
                <p className="text-xs text-gray-500">双样本合并比例检验 z_drift</p>
                <p data-testid="qtl-drift-z" className="text-xl font-bold font-mono text-gray-900 mt-1">
                  {doc.drift.driftZ === null ? '—' : formatSigned(doc.drift.driftZ)}
                </p>
              </div>
            </div>

            <p className="text-sm text-gray-700 leading-relaxed">{doc.drift.interpretation}</p>

            <div
              data-testid="qtl-exchangeability-disclaimer"
              className="rounded-xl p-4 bg-amber-50/70 border border-amber-200 space-y-1.5 text-xs text-amber-950"
            >
              <p className="font-semibold">可换性假设与非监管声明</p>
              <p className="leading-relaxed">{doc.exchangeabilityDisclaimer}</p>
              <p className="leading-relaxed">{doc.demoBandDisclaimer}</p>
              <p className="inline-flex items-center gap-1 font-medium text-emerald-900 pt-1">
                <CheckCircle2 size={13} />
                本页面仅提供只读预测监查与归档导出，绝不自动修改研究级 QTL 阈值，也绝不自动创建风险工单。
              </p>
            </div>
          </section>
            )
          })()}
        </>
      )}

      {/* Read-Only Print Sheet */}
      {doc && printPreviewOpen && (
        <section
          data-testid="qtl-print-sheet"
          aria-label="研究级 QTL 预测监查只读打印视图"
          className="review-print-sheet rounded-2xl p-6 space-y-4"
        >
          <div className="review-print-watermark text-xs space-y-1">
            <p className="font-semibold">{doc.disclaimer}</p>
            <p>{doc.watermark}</p>
          </div>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-gray-900">
              只读打印归档：{doc.studyId} · {doc.sourceStoreLabel} · {doc.scenarioId}
              {doc.countsOverridden ? '（已由自定义查询参数覆盖计数）' : ''}
            </h2>
            <button
              type="button"
              className="no-print text-xs text-gray-600 underline cursor-pointer"
              onClick={() => setPrintPreviewOpen(false)}
            >
              关闭打印预览
            </button>
          </div>
          <p className="text-xs text-gray-700">{doc.priorSelectionNote}</p>
          <p className="text-xs text-gray-700">{doc.exchangeabilityDisclaimer}</p>
          {doc.hasApprovedProportionQtl && doc.priors && doc.counts && doc.threshold && doc.drift ? (
            <table className="table text-xs">
              <thead>
                <tr>
                  <th>项目</th>
                  <th>数值</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>来源存储 / 指标 / 阈值</td>
                  <td>
                    {doc.sourceStoreLabel} · {doc.threshold.metric} · 预警 {doc.threshold.warningThreshold} / 行动{' '}
                    {doc.threshold.actionThreshold} ({doc.threshold.unit})
                  </td>
                </tr>
                <tr>
                  <td>累计 y/n · M* · k* · N_rem</td>
                  <td>
                    {doc.counts.observedEvents}/{doc.counts.evaluatedSubjects}（计划 {doc.counts.plannedTotalSubjects}）·
                    M*={doc.minBreachEventsMStar} · k*={doc.remainingBreachThresholdKStar} · N_rem=
                    {doc.remainingSubjectsNRem}
                  </td>
                </tr>
                <tr>
                  <td>Jeffreys Beta(0.5, 0.5)（默认弱信息先验）</td>
                  <td>
                    P_breach={formatFixed(doc.breachProbJeffreys)} · 后验均值={formatFixed(doc.posteriorMeanJeffreys)} ·
                    SD={formatFixed(doc.posteriorSdJeffreys)} · {doc.predictiveBandJeffreys}
                  </td>
                </tr>
                <tr>
                  <td>Uniform Beta(1, 1)（并列敏感度参照）</td>
                  <td>
                    P_breach={formatFixed(doc.breachProbUniform)} · 后验均值={formatFixed(doc.posteriorMeanUniform)} ·
                    SD={formatFixed(doc.posteriorSdUniform)} · {doc.predictiveBandUniform}
                  </td>
                </tr>
                <tr>
                  <td>两阶段时间漂移诊断</td>
                  <td data-testid="qtl-print-drift-summary">
                    {driftBadgePresentation(doc.drift).printSummary}
                  </td>
                </tr>
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-blue-950">
              显式空态（hasApprovedProportionQtl=false，未回退 RBQM）：{doc.emptyStateMessage}
            </p>
          )}
        </section>
      )}
    </div>
  )
}
