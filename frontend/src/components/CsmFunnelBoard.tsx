import { useRef, useState } from 'react'
import {
  AlertTriangle,
  Download,
  FileText,
  Info,
  Printer,
  ShieldAlert,
  ShieldCheck,
  Target,
} from 'lucide-react'
import {
  fetchCsmFunnelExport,
  formatCsmFunnelError,
  useCsmFunnel,
} from '../rbqm/csmFunnel'
import {
  CSM_FUNNEL_ARCHIVE_WATERMARK,
  CSM_FUNNEL_BANNER_DISCLAIMER,
  DEFAULT_CSM_METRIC,
  DEFAULT_CSM_STUDY_ID,
  DEFAULT_OVERDISPERSION_METHOD,
  METHOD_ASSUMPTION_NOTE,
  availableStudiesCatalog,
  type CsmBand,
  type CsmExportFormat,
  type CsmFunnelResult,
  type CsmFunnelSiteRow,
  type CsmOverdispersionMethod,
} from '../rbqm/csmFunnelStatic'

const INITIAL_CATALOG = availableStudiesCatalog()

const BAND_META: Record<
  CsmBand,
  { color: string; bg: string; border: string; shortLabel: string }
> = {
  action_998: {
    color: '#b91c1c',
    bg: '#fee2e2',
    border: '#fca5a5',
    shortLabel: 'action_998（99.8% 行动带）',
  },
  warning_95_998: {
    color: '#92400e',
    bg: '#fef3c7',
    border: '#fcd34d',
    shortLabel: 'warning_95_998（95%–99.8% 预警）',
  },
  within_95: {
    color: '#0fa76e',
    bg: '#d4fae8',
    border: '#6ee7b7',
    shortLabel: 'within_95（95% 控制带内）',
  },
  small_sample_exact_only: {
    color: '#3730a3',
    bg: '#e0e7ff',
    border: '#a5b4fc',
    shortLabel: 'small_sample_exact_only（小样本精确守卫）',
  },
}

function fmtNum(value: number | null, digits = 4): string {
  return value === null ? '—' : value.toFixed(digits)
}

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(2)}%`
}

function downloadBlob(filename: string, content: string, mimeType: string) {
  if (typeof URL.createObjectURL !== 'function') return
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function FunnelSvgChart({
  data,
  selectedSiteId,
  onSelectSite,
}: {
  data: CsmFunnelResult
  selectedSiteId: string | null
  onSelectSite: (siteId: string) => void
}) {
  const width = 760
  const height = 380
  const pad = { top: 24, right: 32, bottom: 48, left: 64 }
  const plotW = width - pad.left - pad.right
  const plotH = height - pad.top - pad.bottom

  const maxCurveN = data.curves.length > 0 ? data.curves[data.curves.length - 1].n : 60
  const maxSiteN = data.sites.reduce((acc, s) => Math.max(acc, s.denominator), 10)
  const xMax = Math.max(maxCurveN, maxSiteN, 10)

  const allSitesSmallSampleExactOnly =
    data.sites.length > 0 && data.sites.every((site) => site.band === 'small_sample_exact_only')
  const showAsymptoticCurves =
    !data.zeroVarianceGuard && !data.overdispersionBypassed && !allSitesSmallSampleExactOnly

  const maxRate = Math.min(
    1,
    Math.max(
      0.25,
      data.pooledRate * 2.4,
      ...data.sites.map((s) => s.observedRate + 0.06),
      ...(showAsymptoticCurves ? data.curves.filter((c) => c.n >= 5).map((c) => c.ucl998) : []),
    ),
  )
  const yMax = Math.min(1, Math.ceil(maxRate * 20) / 20)

  const xScale = (n: number) => pad.left + (Math.max(0, Math.min(n, xMax)) / xMax) * plotW
  const yScale = (rate: number) => pad.top + (1 - Math.max(0, Math.min(rate, yMax)) / yMax) * plotH

  const linePath = (selector: (pt: CsmFunnelResult['curves'][number]) => number) =>
    data.curves
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${xScale(pt.n).toFixed(2)} ${yScale(selector(pt)).toFixed(2)}`)
      .join(' ')

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * xMax))
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax)

  return (
    <div className="w-full overflow-x-auto">
      <svg
        role="img"
        aria-label={`CSM 样本量校正漏斗图：${data.studyId} ${data.metricLabel}`}
        data-testid="csm-funnel-svg"
        viewBox={`0 0 ${width} ${height}`}
        className="w-full max-w-[820px] h-auto select-none"
      >
        <rect x={pad.left} y={pad.top} width={plotW} height={plotH} fill="#fafafa" stroke="rgba(0,0,0,0.08)" />

        {yTicks.map((tick, idx) => {
          const y = yScale(tick)
          return (
            <g key={`y-${idx}`}>
              <line x1={pad.left} y1={y} x2={pad.left + plotW} y2={y} stroke="rgba(0,0,0,0.06)" />
              <text x={pad.left - 8} y={y + 4} textAnchor="end" fontSize="11" fill="#666666" fontFamily="monospace">
                {(tick * 100).toFixed(0)}%
              </text>
            </g>
          )
        })}

        {xTicks.map((tick, idx) => {
          const x = xScale(tick)
          return (
            <g key={`x-${idx}`}>
              <line x1={x} y1={pad.top} x2={x} y2={pad.top + plotH} stroke="rgba(0,0,0,0.05)" />
              <text x={x} y={pad.top + plotH + 18} textAnchor="middle" fontSize="11" fill="#666666" fontFamily="monospace">
                {tick}
              </text>
            </g>
          )
        })}

        {/* Pooled rate baseline */}
        <line
          data-testid="funnel-pooled-line"
          x1={pad.left}
          y1={yScale(data.pooledRate)}
          x2={pad.left + plotW}
          y2={yScale(data.pooledRate)}
          stroke="#0d0d0d"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />

        {/* 95% Control Curves (dashed amber) & 99.8% Control Curves (solid red) */}
        {showAsymptoticCurves && (
          <>
            <path
              data-testid="funnel-curve-ucl95"
              d={linePath((pt) => pt.ucl95)}
              fill="none"
              stroke="#c37d0d"
              strokeWidth="1.8"
              strokeDasharray="6 4"
            />
            <path
              data-testid="funnel-curve-lcl95"
              d={linePath((pt) => pt.lcl95)}
              fill="none"
              stroke="#c37d0d"
              strokeWidth="1.8"
              strokeDasharray="6 4"
            />
            <path
              data-testid="funnel-curve-ucl998"
              d={linePath((pt) => pt.ucl998)}
              fill="none"
              stroke="#d45656"
              strokeWidth="2"
            />
            <path
              data-testid="funnel-curve-lcl998"
              d={linePath((pt) => pt.lcl998)}
              fill="none"
              stroke="#d45656"
              strokeWidth="2"
            />
          </>
        )}

        {/* Site points */}
        {data.sites.map((site) => {
          const cx = xScale(site.denominator)
          const cy = yScale(site.observedRate)
          const meta = BAND_META[site.band]
          const isSelected = selectedSiteId === site.siteId
          const isExactOnly = site.band === 'small_sample_exact_only'

          return (
            <g
              key={site.siteId}
              data-testid={`funnel-point-${site.siteId}`}
              data-band={site.band}
              role="button"
              tabIndex={0}
              aria-label={`${site.siteId}：${site.events}/${site.denominator}（${fmtPct(site.observedRate)}），${site.bandLabel}`}
              className="cursor-pointer focus:outline-none"
              onClick={() => onSelectSite(site.siteId)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onSelectSite(site.siteId)
                }
              }}
            >
              {isSelected && (
                <circle cx={cx} cy={cy} r={12} fill="none" stroke="#0d0d0d" strokeWidth="1.5" strokeDasharray="2 2" />
              )}
              {isExactOnly ? (
                <>
                  <polygon
                    points={`${cx},${cy - 7} ${cx + 7},${cy} ${cx},${cy + 7} ${cx - 7},${cy}`}
                    fill={meta.bg}
                    stroke={meta.color}
                    strokeWidth="2"
                  />
                  <rect
                    x={cx + 8}
                    y={cy - 18}
                    width="54"
                    height="15"
                    rx="4"
                    fill={meta.bg}
                    stroke={meta.border}
                    data-small-sample-badge="true"
                  />
                  <text
                    x={cx + 35}
                    y={cy - 7}
                    textAnchor="middle"
                    fontSize="9"
                    fontWeight="600"
                    fill={meta.color}
                  >
                    精确守卫
                  </text>
                </>
              ) : (
                <circle
                  cx={cx}
                  cy={cy}
                  r={site.band === 'action_998' ? 7 : 6}
                  fill={meta.color}
                  stroke="#ffffff"
                  strokeWidth="2"
                />
              )}
              <text
                x={cx}
                y={cy + 18}
                textAnchor="middle"
                fontSize="10"
                fontFamily="monospace"
                fill="#333333"
              >
                {site.siteId.replace('SYN-', '')}
              </text>
            </g>
          )
        })}

        {/* Axis labels */}
        <text
          x={pad.left + plotW / 2}
          y={height - 8}
          textAnchor="middle"
          fontSize="12"
          fill="#333333"
          fontWeight="500"
        >
          中心样本量 n_i（受试者数）
        </text>
        <text
          x={18}
          y={pad.top + plotH / 2}
          textAnchor="middle"
          fontSize="12"
          fill="#333333"
          fontWeight="500"
          transform={`rotate(-90 18 ${pad.top + plotH / 2})`}
        >
          观测比例 p_i（unit: {data.unit}）
        </text>
      </svg>

      {!showAsymptoticCurves && (
        <div
          role="note"
          data-testid="funnel-asymptotic-hidden-note"
          className="mt-3 rounded-xl px-3.5 py-2.5 bg-indigo-50 border border-indigo-200 text-xs text-indigo-950 flex items-start gap-2"
        >
          <Info size={14} className="shrink-0 mt-0.5 text-indigo-700" />
          <span>
            当前计算状态下仅适用精确/守卫口径（
            {data.zeroVarianceGuard
              ? '零方差守卫'
              : data.overdispersionBypassed
                ? `有效中心数 m=${data.validSiteCount} ≤ 2 跳过过离散`
                : '全部有效中心均处于小样本精确守卫'}
            ），已隐藏 95% / 99.8% 渐近漏斗控制曲线；保留合并率参考线与各中心观测散点，请以双侧 Fisher 精确检验及明细表为准。
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-4 text-xs text-gray-600 mt-3">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-5 border-t-2 border-dashed border-gray-900" />
          合并率 p̂ = {fmtPct(data.pooledRate)}
        </span>
        {showAsymptoticCurves && (
          <>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-5 border-t-2 border-dashed" style={{ borderColor: '#c37d0d' }} />
              95% 控制限（z=1.96）
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-5 border-t-2" style={{ borderColor: '#d45656' }} />
              99.8% 控制限（z=3.09）
            </span>
          </>
        )}
        {(['within_95', 'warning_95_998', 'action_998', 'small_sample_exact_only'] as CsmBand[]).map((band) => (
          <span key={band} className="inline-flex items-center gap-1.5">
            <span
              className="inline-block w-2.5 h-2.5 rounded-full"
              style={{ backgroundColor: BAND_META[band].color }}
            />
            {BAND_META[band].shortLabel}
          </span>
        ))}
      </div>
    </div>
  )
}

function SiteDetailTable({
  sites,
  selectedSiteId,
  onSelectSite,
}: {
  sites: CsmFunnelSiteRow[]
  selectedSiteId: string | null
  onSelectSite: (siteId: string) => void
}) {
  return (
    <div className="overflow-x-auto" data-testid="csm-site-table">
      <table className="table min-w-full text-sm">
        <thead>
          <tr>
            <th>中心 (siteId)</th>
            <th>y_i / n_i</th>
            <th>观测率 p_i</th>
            <th>期望事件 n_i·p̂</th>
            <th>z_raw</th>
            <th>z_adj (φ̂_win / φ̂_raw)</th>
            <th>Fisher 精确 p</th>
            <th>分带判定</th>
            <th>守卫原因</th>
          </tr>
        </thead>
        <tbody>
          {sites.map((row) => {
            const meta = BAND_META[row.band]
            const isSelected = selectedSiteId === row.siteId
            return (
              <tr
                key={row.siteId}
                data-testid={`csm-site-row-${row.siteId}`}
                data-band={row.band}
                onClick={() => onSelectSite(row.siteId)}
                className={`cursor-pointer ${isSelected ? 'bg-emerald-50/60' : ''}`}
              >
                <td className="font-semibold text-gray-900 whitespace-nowrap">
                  <div>{row.siteId}</div>
                  <div className="text-xs font-normal text-gray-500 font-sans">{row.siteName}</div>
                </td>
                <td className="whitespace-nowrap">
                  {row.events} / {row.denominator}
                </td>
                <td className="whitespace-nowrap">
                  {fmtPct(row.observedRate)}
                  <span className="text-xs text-gray-400 ml-1">({fmtNum(row.observedRate)})</span>
                </td>
                <td className="whitespace-nowrap">{row.expectedEvents.toFixed(2)}</td>
                <td className="whitespace-nowrap">{fmtNum(row.zRaw)}</td>
                <td className="whitespace-nowrap">
                  <div className="font-semibold text-gray-900">{fmtNum(row.zAdj)}</div>
                  <div className="text-xs text-gray-500">
                    win: {fmtNum(row.zAdjWinsorized)} ｜ raw: {fmtNum(row.zAdjRawPhi)}
                  </div>
                </td>
                <td className="whitespace-nowrap font-semibold">{fmtNum(row.fisherExactP)}</td>
                <td className="font-sans">
                  <span
                    data-testid={`csm-band-badge-${row.siteId}`}
                    className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap"
                    style={{
                      backgroundColor: meta.bg,
                      color: meta.color,
                      border: `1px solid ${meta.border}`,
                    }}
                  >
                    {row.band}
                  </span>
                  {row.methodDivergence && (
                    <div className="text-xs text-amber-800 mt-1">
                      口径差异：win={row.bandWinsorized} vs raw={row.bandRawPhi}
                    </div>
                  )}
                </td>
                <td className="font-sans text-xs text-gray-700 max-w-xs">
                  {row.guardReasons.length > 0 ? row.guardReasons.join('；') : '满足正态近似前提'}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function CsmPrintArchiveSheet({
  data,
  fallbackActive,
}: {
  data: CsmFunnelResult
  fallbackActive: boolean
}) {
  return (
    <section
      aria-label="CSM 漏斗图只读打印归档视图"
      data-testid="csm-print-sheet"
      className="review-print-sheet card mt-6 space-y-4"
    >
      <div role="banner" data-print-watermark="true" className="review-print-watermark">
        <p className="font-semibold">{CSM_FUNNEL_ARCHIVE_WATERMARK}</p>
        <p className="text-small mt-1">
          {data.bannerDisclaimer}
          {fallbackActive ? ' · 离线静态合成回退模式（fallbackActive）' : ''}
        </p>
      </div>

      <div className="border-b pb-3" style={{ borderColor: 'var(--color-border-medium)' }}>
        <h3 className="text-h2">中心化统计监查（CSM）样本量校正漏斗图只读归档</h3>
        <p className="text-xs text-gray-600 mt-1">
          研究：{data.studyId}（{data.studyTitle}）｜ 指标：{data.metricLabel}（{data.metric}，unit={data.unit}）｜
          批次哈希：{data.inputBatchHash} ｜ 快照：{data.snapshotAt}
        </p>
        <p className="text-xs text-amber-900 mt-1 font-medium">
          口径状态（{data.methodAssumptionStatus}）：{data.methodAssumptionNote}
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
        <div className="p-2.5 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-gray-500">有效中心数 m</div>
          <div className="font-mono font-semibold text-sm">{data.validSiteCount}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-gray-500">合并率 p̂</div>
          <div className="font-mono font-semibold text-sm">
            {fmtNum(data.pooledRate)} ({fmtPct(data.pooledRate)})
          </div>
        </div>
        <div className="p-2.5 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-gray-500">φ̂_win（已选定默认口径）</div>
          <div className="font-mono font-semibold text-sm">{fmtNum(data.phiWinsorized)}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-gray-50 border border-gray-200">
          <div className="text-gray-500">φ̂_raw（未 Winsorized 参照）</div>
          <div className="font-mono font-semibold text-sm">{fmtNum(data.phiRaw)}</div>
        </div>
      </div>

      {(data.smallSitePoolWarning && data.smallSitePoolWarningMessage)
        || (data.overdispersionBypassed && data.overdispersionBypassReason)
        || (data.zeroVarianceGuard && data.zeroVarianceGuardMessage)
        || data.summary.selfMaskingDeltaSiteIds.length > 0 ? (
        <div className="space-y-1.5 text-xs">
          {data.smallSitePoolWarning && data.smallSitePoolWarningMessage && (
            <p
              data-testid="csm-print-small-pool-warning"
              className="rounded-lg px-3 py-2 bg-amber-50 border border-amber-300 text-amber-950"
            >
              {data.smallSitePoolWarningMessage}
            </p>
          )}
          {data.overdispersionBypassed && data.overdispersionBypassReason && (
            <p
              data-testid="csm-print-overdispersion-bypass"
              className="rounded-lg px-3 py-2 bg-indigo-50 border border-indigo-200 text-indigo-950"
            >
              {data.overdispersionBypassReason}
            </p>
          )}
          {data.zeroVarianceGuard && data.zeroVarianceGuardMessage && (
            <p
              data-testid="csm-print-zero-variance-guard"
              className="rounded-lg px-3 py-2 bg-slate-100 border border-slate-300 text-slate-900"
            >
              {data.zeroVarianceGuardMessage}
            </p>
          )}
          {data.summary.selfMaskingDeltaSiteIds.length > 0 && (
            <p
              data-testid="csm-print-method-divergence"
              className="rounded-lg px-3 py-2 bg-blue-50 border border-blue-200 text-blue-950"
            >
              过离散口径对照提示（win vs raw 分带差异中心）：
              <span className="font-mono font-semibold">
                {data.summary.selfMaskingDeltaSiteIds.join(', ')}
              </span>
              （φ̂_win={fmtNum(data.phiWinsorized)} vs φ̂_raw={fmtNum(data.phiRaw)}）
            </p>
          )}
        </div>
      ) : null}

      <div className="text-xs text-gray-700 space-y-1">
        <p className="font-semibold text-gray-900">统计公式与参数</p>
        <p className="font-mono">{data.formulaSummary.pooledRate} ｜ {data.formulaSummary.phiWinsorized}</p>
        <p className="font-mono">{data.formulaSummary.phiRaw} ｜ {data.formulaSummary.controlLimits}</p>
        <p>{data.formulaSummary.fisherExact}；{data.formulaSummary.smallSampleGuard}。</p>
      </div>

      <SiteDetailTable sites={data.sites} selectedSiteId={null} onSelectSite={() => undefined} />

      {data.excludedZeroDenominatorSites.length > 0 && (
        <div
          data-testid="csm-print-excluded-sites"
          className="rounded-lg p-3 bg-amber-50/70 border border-amber-200 text-xs text-gray-800 space-y-1"
        >
          <p className="font-semibold text-gray-900">
            分母为零排除中心（ERR_ZERO_DENOMINATOR，共 {data.excludedZeroDenominatorSites.length} 个）
          </p>
          <ul className="space-y-0.5">
            {data.excludedZeroDenominatorSites.map((item) => (
              <li key={item.siteId} className="font-mono">
                {item.siteId}（{item.siteName}）· {item.events}/{item.denominator} · [{item.errorCode}]{' '}
                <span className="font-sans">{item.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-xs text-gray-600">
        合规声明：仅表示统计偏离度，不构成中心质量排名、临床合规认定、欺诈判定或自动根因推断；纯只读零写回。
      </p>
    </section>
  )
}

export default function CsmFunnelBoard() {
  const [studyId, setStudyId] = useState(DEFAULT_CSM_STUDY_ID)
  const [metric, setMetric] = useState(DEFAULT_CSM_METRIC)
  const [overdispersionMethod, setOverdispersionMethod] = useState<CsmOverdispersionMethod>(
    DEFAULT_OVERDISPERSION_METHOD,
  )
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null)
  const [showPrintSheet, setShowPrintSheet] = useState(false)
  const [exportStatus, setExportStatus] = useState('')
  const [exportError, setExportError] = useState('')
  const [exportingFormat, setExportingFormat] = useState<CsmExportFormat | null>(null)
  const exportRequestToken = useRef(0)

  const query = useCsmFunnel({ studyId, metric, overdispersionMethod })
  const data = query.data?.data
  const fallbackActive = query.data?.fallbackActive === true
  const studies = data?.availableStudies ?? INITIAL_CATALOG
  const activeStudyOption = studies.find((item) => item.studyId === studyId) ?? studies[0]

  const invalidateInFlightExports = () => {
    exportRequestToken.current += 1
    setExportingFormat(null)
    setExportStatus('')
    setExportError('')
  }

  const handleStudyChange = (nextStudyId: string) => {
    invalidateInFlightExports()
    setSelectedSiteId(null)
    const nextOption = studies.find((item) => item.studyId === nextStudyId)
    setStudyId(nextStudyId)
    if (nextOption) {
      setMetric(nextOption.defaultMetric)
    }
  }

  const handleMetricChange = (nextMetric: string) => {
    invalidateInFlightExports()
    setSelectedSiteId(null)
    setMetric(nextMetric)
  }

  const handleMethodChange = (nextMethod: CsmOverdispersionMethod) => {
    invalidateInFlightExports()
    setOverdispersionMethod(nextMethod)
  }

  const handleExport = async (format: CsmExportFormat) => {
    if (!data || exportingFormat !== null) return
    const requestToken = ++exportRequestToken.current
    setExportingFormat(format)
    setExportStatus('')
    setExportError('')
    try {
      const result = await fetchCsmFunnelExport({
        studyId,
        metric,
        overdispersionMethod,
        format,
      })
      if (requestToken !== exportRequestToken.current) return
      const mimeType = format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8'
      downloadBlob(result.filename, result.content, mimeType)
      setExportStatus(
        format === 'markdown'
          ? `已导出 Markdown 归档（${result.filename}）`
          : `已导出 JSON 归档（${result.filename}）`,
      )
    } catch (error) {
      if (requestToken !== exportRequestToken.current) return
      const formatted = formatCsmFunnelError(error)
      setExportError(
        `导出 ${format.toUpperCase()} 归档失败：${formatted.code ? `${formatted.code}：` : ''}${formatted.message}（未生成文件，默认模式下未静默回退）。`,
      )
    } finally {
      if (requestToken === exportRequestToken.current) {
        setExportingFormat(null)
      }
    }
  }

  const selectedSite = data?.sites.find((s) => s.siteId === selectedSiteId) ?? null
  const formattedQueryError = query.isError ? formatCsmFunnelError(query.error) : null

  return (
    <div
      data-testid="csm-funnel-board"
      data-print-active={showPrintSheet ? 'true' : 'false'}
      className="space-y-6 max-w-7xl mx-auto"
    >
      {/* Top fixed synthetic disclaimer & confirmed estimator selection banner */}
      <section
        role="note"
        data-synthetic="true"
        data-testid="csm-synthetic-banner"
        className="rounded-2xl p-4 bg-amber-50 border border-amber-300 text-amber-950 space-y-2 no-print-when-sheet"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <ShieldAlert size={16} className="shrink-0" />
            <span>{data?.bannerDisclaimer ?? CSM_FUNNEL_BANNER_DISCLAIMER}</span>
          </div>
          {fallbackActive && (
            <span
              data-testid="csm-fallback-badge"
              className="px-2.5 py-0.5 rounded-full text-xs font-mono font-semibold bg-amber-200 text-amber-950"
            >
              离线静态合成回退模式（fallbackActive）
            </span>
          )}
        </div>
        <p
          data-testid="csm-assumption-banner"
          className="text-xs leading-relaxed text-amber-900 flex items-start gap-1.5"
        >
          <Info size={14} className="shrink-0 mt-0.5" />
          <span>{data?.methodAssumptionNote ?? METHOD_ASSUMPTION_NOTE}</span>
        </p>
      </section>

      {/* Controls & Read-only Export Bar */}
      <section className="card space-y-4 no-print-when-sheet">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <Target size={20} style={{ color: 'var(--color-brand-deep)' }} />
            <div>
              <h2 className="text-h3">中心化统计监查（CSM）样本量校正漏斗图</h2>
              <p className="text-xs text-gray-500 mt-0.5">
                只读统计信号筛选 · 严禁自动升级风险、自动根因推断或中心质量排名
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="csm-export-json"
              disabled={!data || exportingFormat !== null}
              onClick={() => {
                void handleExport('json')
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-40 cursor-pointer"
            >
              <Download size={14} />
              导出 JSON 归档
            </button>
            <button
              type="button"
              data-testid="csm-export-markdown"
              disabled={!data || exportingFormat !== null}
              onClick={() => {
                void handleExport('markdown')
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-40 cursor-pointer"
            >
              <FileText size={14} />
              导出 Markdown 归档
            </button>
            <button
              type="button"
              data-testid="csm-print-toggle"
              disabled={!data}
              onClick={() => setShowPrintSheet((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border border-gray-300 text-xs font-medium text-gray-800 hover:bg-gray-50 disabled:opacity-40 cursor-pointer"
            >
              <Printer size={14} />
              {showPrintSheet ? '关闭打印归档视图' : '只读打印归档视图'}
            </button>
            {showPrintSheet && (
              <button
                type="button"
                data-testid="csm-window-print"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-gray-900 text-white text-xs font-medium cursor-pointer"
              >
                <Printer size={14} />
                调用浏览器打印
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-gray-100">
          <label className="text-xs text-gray-700 font-medium block">
            合成研究（SYN-*）
            <select
              aria-label="选择合成研究"
              data-testid="csm-study-select"
              value={studyId}
              onChange={(event) => handleStudyChange(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white font-mono"
            >
              {studies.map((item) => (
                <option key={item.studyId} value={item.studyId}>
                  {item.studyId} — {item.studyTitle}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs text-gray-700 font-medium block">
            二项比例指标（unit=proportion）
            <select
              aria-label="选择漏斗图指标"
              data-testid="csm-metric-select"
              value={metric}
              onChange={(event) => handleMetricChange(event.target.value)}
              className="mt-1.5 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
            >
              {activeStudyOption.metrics.map((item) => (
                <option key={item.metric} value={item.metric}>
                  {item.metricLabel}（{item.metric}）
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs text-gray-700 font-medium block">
            过离散估计口径（只读可逆切换）
            <select
              aria-label="选择过离散估计口径"
              data-testid="csm-method-select"
              value={overdispersionMethod}
              onChange={(event) => handleMethodChange(event.target.value as CsmOverdispersionMethod)}
              className="mt-1.5 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
            >
              <option value="winsorized_10">Spiegelhalter 10% Winsorized φ̂_win（已选定默认口径）</option>
              <option value="raw_pearson">未 Winsorized Pearson φ̂_raw（只读参照口径）</option>
            </select>
          </label>
        </div>

        {exportStatus && (
          <p data-testid="csm-export-status" role="status" className="text-xs font-medium text-emerald-800">
            {exportStatus}
          </p>
        )}

        {exportError && (
          <div
            role="alert"
            data-testid="csm-export-error"
            className="rounded-xl p-3 bg-red-50 border border-red-300 text-xs text-red-950"
          >
            {exportError}
          </div>
        )}
      </section>

      {query.isLoading && (
        <div role="status" data-testid="csm-loading" className="card text-sm text-gray-600">
          正在加载纯合成 CSM 样本量漏斗图统计结果…
        </div>
      )}

      {formattedQueryError && (
        <div
          role="alert"
          data-testid="csm-error-alert"
          className="rounded-2xl p-5 bg-red-50 border border-red-300 text-sm text-red-950 space-y-1"
        >
          <p className="font-semibold">
            {formattedQueryError.code ? `${formattedQueryError.code}：` : ''}
            {formattedQueryError.message}
          </p>
          <p className="text-xs text-red-800">
            默认模式下已按 fail-closed 原则拒绝并拦截异常响应，未静默回退或写回任何存储。
          </p>
        </div>
      )}

      {data && (
        <>
          {/* Summary Metrics Strip */}
          <section
            aria-label="CSM 统计摘要"
            data-testid="csm-summary-cards"
            className="grid grid-cols-2 lg:grid-cols-6 gap-4 no-print-when-sheet"
          >
            <div className="card-minimal">
              <p className="text-xs text-gray-500">合成研究 / 单位</p>
              <p className="font-mono text-sm font-semibold text-gray-900 mt-1 break-all">{data.studyId}</p>
              <p className="text-xs text-gray-500 mt-1">
                {data.metricLabel} · unit: <span className="font-mono">{data.unit}</span>
              </p>
            </div>

            <div className="card-minimal">
              <p className="text-xs text-gray-500">有效中心数 m</p>
              <p className="font-mono text-2xl font-bold text-gray-900 mt-1">{data.validSiteCount}</p>
              <p className="text-xs text-gray-500 mt-1">
                总事件 {data.summary.totalEvents} / {data.summary.totalDenominator}
              </p>
            </div>

            <div className="card-minimal">
              <p className="text-xs text-gray-500">合并率 p̂</p>
              <p data-testid="csm-pooled-rate" className="font-mono text-2xl font-bold text-gray-900 mt-1">
                {fmtNum(data.pooledRate)}
              </p>
              <p className="text-xs text-gray-500 mt-1">{fmtPct(data.pooledRate)}</p>
            </div>

            <div className="card-minimal border-emerald-200 bg-emerald-50/30">
              <p className="text-xs text-gray-600">φ̂_win（10% Winsorized）</p>
              <p data-testid="csm-phi-win" className="font-mono text-2xl font-bold text-gray-900 mt-1">
                {fmtNum(data.phiWinsorized)}
              </p>
              <p className="text-xs text-gray-600 mt-1">
                {data.overdispersionBypassed
                  ? '已跳过缩放（强制 1.0）'
                  : data.phiClampedToOne
                    ? '低离散钳制为 1.0'
                    : `q10=${fmtNum(data.q10)} / q90=${fmtNum(data.q90)}`}
              </p>
            </div>

            <div className="card-minimal">
              <p className="text-xs text-gray-500">φ̂_raw（未 Winsorized 参照）</p>
              <p data-testid="csm-phi-raw" className="font-mono text-2xl font-bold text-gray-900 mt-1">
                {fmtNum(data.phiRaw)}
              </p>
              <p className="text-xs text-gray-500 mt-1">
                当前激活 φ̂ = <span className="font-mono font-semibold">{fmtNum(data.activePhi)}</span>
              </p>
            </div>

            <div className="card-minimal">
              <p className="text-xs text-gray-500">批次哈希 / 只读状态</p>
              <p data-testid="csm-batch-hash" className="font-mono text-xs font-semibold text-gray-900 mt-1 break-all">
                {data.inputBatchHash}
              </p>
              <p className="text-xs text-emerald-700 mt-1 inline-flex items-center gap-1">
                <ShieldCheck size={12} />
                纯只读 · 零写回
              </p>
            </div>
          </section>

          {/* Guard & Methodology Callouts */}
          {(data.smallSitePoolWarning
            || data.overdispersionBypassed
            || data.zeroVarianceGuard
            || data.summary.selfMaskingDeltaSiteIds.length > 0) && (
            <section className="space-y-2 no-print-when-sheet">
              {data.smallSitePoolWarning && data.smallSitePoolWarningMessage && (
                <div
                  role="note"
                  data-testid="csm-small-pool-warning"
                  className="rounded-xl p-3.5 bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2"
                >
                  <AlertTriangle size={15} className="shrink-0 mt-0.5 text-amber-700" />
                  <span>{data.smallSitePoolWarningMessage}</span>
                </div>
              )}

              {data.overdispersionBypassed && data.overdispersionBypassReason && (
                <div
                  role="note"
                  data-testid="csm-overdispersion-bypass"
                  className="rounded-xl p-3.5 bg-indigo-50 border border-indigo-200 text-xs text-indigo-950 flex items-start gap-2"
                >
                  <Info size={15} className="shrink-0 mt-0.5 text-indigo-700" />
                  <span>{data.overdispersionBypassReason}</span>
                </div>
              )}

              {data.zeroVarianceGuard && data.zeroVarianceGuardMessage && (
                <div
                  role="note"
                  data-testid="csm-zero-variance-guard"
                  className="rounded-xl p-3.5 bg-slate-100 border border-slate-300 text-xs text-slate-900 flex items-start gap-2"
                >
                  <ShieldAlert size={15} className="shrink-0 mt-0.5 text-slate-700" />
                  <span>{data.zeroVarianceGuardMessage}</span>
                </div>
              )}

              {data.summary.selfMaskingDeltaSiteIds.length > 0 && (
                <div
                  role="note"
                  data-testid="csm-method-divergence-note"
                  className="rounded-xl p-3.5 bg-blue-50 border border-blue-200 text-xs text-blue-950 flex items-start gap-2"
                >
                  <Info size={15} className="shrink-0 mt-0.5 text-blue-700" />
                  <span>
                    过离散口径对照提示：中心{' '}
                    <span className="font-mono font-semibold">
                      {data.summary.selfMaskingDeltaSiteIds.join(', ')}
                    </span>{' '}
                    在 10% Winsorized φ̂_win（{fmtNum(data.phiWinsorized)}）与未 Winsorized φ̂_raw（
                    {fmtNum(data.phiRaw)}）下分带不同，可用于评审评估自我掩蔽效应并确认最终口径。
                  </span>
                </div>
              )}
            </section>
          )}

          {/* Interactive SVG Funnel Chart */}
          <section aria-label="交互式样本量漏斗图" className="card space-y-4 no-print-when-sheet">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-h3">样本量校正漏斗图（{data.metricLabel}）</h3>
                <p className="text-xs text-gray-500 mt-0.5">{data.metricDescription}</p>
              </div>
              <div className="flex flex-wrap gap-2 text-xs font-mono">
                <span className="px-2.5 py-1 rounded-full bg-red-50 text-red-800">
                  action_998: {data.summary.bandCounts.action_998}
                </span>
                <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800">
                  warning_95_998: {data.summary.bandCounts.warning_95_998}
                </span>
                <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-800">
                  within_95: {data.summary.bandCounts.within_95}
                </span>
                <span className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-800">
                  small_sample_exact_only: {data.summary.bandCounts.small_sample_exact_only}
                </span>
              </div>
            </div>

            <FunnelSvgChart
              data={data}
              selectedSiteId={selectedSiteId}
              onSelectSite={(id) => setSelectedSiteId((prev) => (prev === id ? null : id))}
            />

            {selectedSite && (
              <div
                data-testid="csm-selected-site-inspector"
                className="rounded-xl p-4 bg-gray-50 border border-gray-200 text-xs space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-sm text-gray-900">
                    已选中心：{selectedSite.siteId}（{selectedSite.siteName}）
                  </span>
                  <span className="font-mono text-gray-600">
                    95% 限 [{fmtNum(selectedSite.lcl95)}, {fmtNum(selectedSite.ucl95)}] ｜ 99.8% 限 [
                    {fmtNum(selectedSite.lcl998)}, {fmtNum(selectedSite.ucl998)}]
                  </span>
                </div>
                <p className="text-gray-700 font-mono">
                  y/n = {selectedSite.events}/{selectedSite.denominator} ({fmtPct(selectedSite.observedRate)}) ｜ n·p̂ ={' '}
                  {selectedSite.expectedEvents.toFixed(2)} ｜ z_raw = {fmtNum(selectedSite.zRaw)} ｜ z_adj(win) ={' '}
                  {fmtNum(selectedSite.zAdjWinsorized)} ｜ z_adj(raw) = {fmtNum(selectedSite.zAdjRawPhi)} ｜ Fisher p ={' '}
                  {fmtNum(selectedSite.fisherExactP)}
                </p>
                <p className="text-gray-600">
                  当前分带：{selectedSite.band}（win 参照：{selectedSite.bandWinsorized}；raw 参照：
                  {selectedSite.bandRawPhi}）。
                  {selectedSite.guardReasons.length > 0 ? ` 守卫原因：${selectedSite.guardReasons.join('；')}` : ''}
                </p>
              </div>
            )}
          </section>

          {/* Per-site Detail Table */}
          <section aria-label="逐中心统计明细表" className="card space-y-3 no-print-when-sheet">
            <div className="flex items-center justify-between">
              <h3 className="text-h3">逐中心统计明细表</h3>
              <span className="text-xs text-gray-500">点击任意中心行可在漏斗图中高亮联动查看控制限</span>
            </div>
            <SiteDetailTable
              sites={data.sites}
              selectedSiteId={selectedSiteId}
              onSelectSite={(id) => setSelectedSiteId((prev) => (prev === id ? null : id))}
            />
          </section>

          {/* Excluded Zero-Denominator Sites */}
          {data.excludedZeroDenominatorSites.length > 0 && (
            <section
              aria-label="分母为零排除中心"
              data-testid="csm-excluded-sites"
              className="card space-y-2 border-amber-200 no-print-when-sheet"
            >
              <h3 className="text-base font-semibold text-gray-900">
                分母为零排除中心（ERR_ZERO_DENOMINATOR，共 {data.excludedZeroDenominatorSites.length} 个）
              </h3>
              <ul className="space-y-1 text-xs text-gray-700">
                {data.excludedZeroDenominatorSites.map((item) => (
                  <li key={item.siteId} className="font-mono">
                    {item.siteId}（{item.siteName}）· {item.events}/{item.denominator} · [{item.errorCode}]{' '}
                    <span className="font-sans">{item.reason}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Read-Only Print Archive Sheet */}
          {showPrintSheet && <CsmPrintArchiveSheet data={data} fallbackActive={fallbackActive} />}
        </>
      )}
    </div>
  )
}
