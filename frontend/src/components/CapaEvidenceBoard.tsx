import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { Link, useHref, useLocation, useSearchParams } from 'react-router-dom'
import { capaSearch, parseCapaSearch, reviewSearch, type CapaFilters } from '../rbqm/capaReviewLinks'
import { canOpenRisk, unavailableReviewReason } from '../rbqm/reviewOpenability'
import { CAPA_EVIDENCE_ARCHIVE_WATERMARK } from '../rbqm/capaEvidenceStatic'
import { ApiError } from '../api/client'
import {
  CAPA_EVIDENCE_BANNER_TEXT,
  CAPA_GAP_READINESS_CODES,
  CAPA_READINESS_CATALOG,
  capaEvidenceFilename,
  fetchCapaEvidence,
  fetchCapaEvidenceMarkdown,
  useCapaEvidence,
  type CapaEvidenceData,
  type CapaEvidenceMarkdownExport,
} from '../api/hooks'

function formatCapaError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.body) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      if (typeof parsed.message === 'string' && parsed.message.trim() && typeof parsed.code === 'string') {
        return `${parsed.message.trim()}（${parsed.code}）`
      }
    } catch {
      // Keep the HTTP status fallback below.
    }
    if (error.status > 0) return `${fallback}（HTTP_${error.status}）`
  }
  return fallback
}

function downloadBlob(filename: string, blob: Blob): void {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
}

export default function CapaEvidenceBoard() {
  const { search } = useLocation()
  const filters = parseCapaSearch(search)
  if (!filters) return <p role="alert" className="text-red-700">CAPA 续审链接无效，请检查研究及筛选参数。</p>
  return <CapaBoard filters={filters} search={search} />
}

function CapaBoard({ filters, search }: { filters: CapaFilters; search: string }) {
  const { studyId, readiness, gapFilters } = filters
  const [, setSearchParams] = useSearchParams()
  const shareHref = useHref({ pathname: '/capa/evidence', search })
  const [copyStatus, setCopyStatus] = useState<{ search: string; copied: boolean } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const exportRequestToken = useRef(0)
  const activeFilter = gapFilters.length > 0 ? gapFilters : readiness
  const query = useCapaEvidence(studyId, activeFilter)
  const board = query.data?.data

  const [exportSearch, setExportSearch] = useState(search)
  if (exportSearch !== search) {
    setExportSearch(search)
    setExporting(false)
    setExportError(null)
    setCopyStatus(null)
  }
  useLayoutEffect(() => () => {
    exportRequestToken.current += 1
  }, [search])

  function updateFilters(next: Partial<CapaFilters>) {
    const params = capaSearch({ ...filters, ...next })
    if (params.toString() === search.slice(1)) return
    exportRequestToken.current += 1
    setSearchParams(params)
  }

  const shareUrl = new URL(shareHref, window.location.origin).href
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl)
      setCopyStatus({ search, copied: true })
    } catch {
      setCopyStatus({ search, copied: false })
    }
  }

  async function exportJson() {
    const requestToken = ++exportRequestToken.current
    setExporting(true)
    setExportError(null)
    try {
      const fresh = await fetchCapaEvidence(studyId, activeFilter)
      if (requestToken !== exportRequestToken.current) return
      const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      const payload = { ...fresh.data, exportedAt }
      const filename = capaEvidenceFilename(fresh.data.studyFilter, fresh.data.readinessFilter, 'json')
      downloadBlob(filename, new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }))
    } catch (error) {
      if (requestToken !== exportRequestToken.current) return
      setExportError(formatCapaError(error, '无法导出 CAPA 闭环待办 JSON，未生成本地文件。'))
    } finally {
      if (requestToken === exportRequestToken.current) setExporting(false)
    }
  }

  async function exportMarkdown() {
    const requestToken = ++exportRequestToken.current
    setExporting(true)
    setExportError(null)
    try {
      const exported: CapaEvidenceMarkdownExport = await fetchCapaEvidenceMarkdown(studyId, activeFilter)
      if (requestToken !== exportRequestToken.current) return
      downloadBlob(
        exported.filename,
        new Blob([exported.markdown], { type: 'text/markdown;charset=utf-8' }),
      )
    } catch (error) {
      if (requestToken !== exportRequestToken.current) return
      setExportError(formatCapaError(error, '无法导出 CAPA 闭环待办 Markdown，未生成本地文件。'))
    } finally {
      if (requestToken === exportRequestToken.current) setExporting(false)
    }
  }

  return (
    <section className="space-y-6" data-testid="capa-evidence-board" aria-label="合成 CAPA 闭环证据完备度看板">
      <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-amber-950" data-testid="capa-evidence-synthetic-banner">
        <p className="font-semibold">{CAPA_EVIDENCE_BANNER_TEXT}</p>
        <p className="mt-1 text-sm">{board?.watermark ?? '只读核查，不自动关闭，不自动补根因，不对中心打分。'}</p>
        {query.data?.fallbackActive && (
          <p className="mt-1 text-sm font-medium" data-testid="capa-evidence-offline-badge">
            离线静态合成演示模式（VITE_RBQM_STATIC_FALLBACK=1 · fallbackActive）
          </p>
        )}
      </div>

      <div>
        <h2 className="text-xl font-semibold text-slate-900">合成 CAPA 闭环证据完备度</h2>
        <p className="mt-1 text-sm text-slate-600">
          按开放合成风险的关闭门禁字段只读归类。证据齐备的记录仍待人工复核关闭。
        </p>
      </div>

      <div className="flex flex-wrap gap-4 no-print">
        <label className="text-sm text-slate-700">
          研究
          <select
            className="mt-1 block rounded border border-slate-300 bg-white px-2 py-1"
            data-testid="capa-evidence-study"
            value={studyId}
            onChange={(event) => updateFilters({ studyId: event.target.value })}
          >
            <option value="ALL">ALL 全部合成研究</option>
            {studyId !== 'ALL' && !board?.availableStudies.includes(studyId) && <option value={studyId}>{studyId}</option>}
            {(board?.availableStudies ?? []).map((id) => (
              <option key={id} value={id}>{id}</option>
            ))}
          </select>
        </label>
        <label className="text-sm text-slate-700">
          就绪状态
          <select
            className="mt-1 block rounded border border-slate-300 bg-white px-2 py-1"
            data-testid="capa-evidence-readiness"
            value={readiness ?? ''}
            onChange={(event) => updateFilters({ readiness: event.target.value || null, gapFilters: [] })}
          >
            <option value="">全部就绪状态</option>
            {CAPA_READINESS_CATALOG.map((row) => (
              <option key={row.code} value={row.code}>{row.label}</option>
            ))}
          </select>
        </label>
        <fieldset className="text-sm text-slate-700" data-testid="capa-evidence-gap-intersection">
          <legend>缺口交集</legend>
          <div className="mt-1 flex flex-wrap gap-3">
            {CAPA_READINESS_CATALOG.filter((row) => (
              (CAPA_GAP_READINESS_CODES as readonly string[]).includes(row.code)
            )).map((row) => (
              <label key={row.code} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  data-testid={`capa-evidence-gap-${row.code}`}
                  checked={gapFilters.includes(row.code)}
                  onChange={(event) => {
                    const next = event.target.checked
                      ? [...gapFilters, row.code]
                      : gapFilters.filter((code) => code !== row.code)
                    updateFilters({
                      readiness: null,
                      gapFilters: CAPA_GAP_READINESS_CODES.filter((code) => next.includes(code)),
                    })
                  }}
                />
                {row.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex items-end gap-2">
          <button type="button" className="rounded border border-slate-300 px-3 py-1 text-sm" disabled={exporting || !board} onClick={() => void exportJson()}>
            导出闭环待办 JSON
          </button>
          <button type="button" className="rounded border border-slate-300 px-3 py-1 text-sm" disabled={exporting || !board} onClick={() => void exportMarkdown()}>
            导出闭环待办 Markdown
          </button>
          <button type="button" className="rounded border border-slate-300 px-3 py-1 text-sm" disabled={!board} onClick={() => void copyLink()}>
            复制续审链接
          </button>
          <button type="button" className="rounded border border-slate-300 px-3 py-1 text-sm" disabled={!board} onClick={() => window.print()}>
            打印只读归档
          </button>
        </div>
      </div>

      {copyStatus?.search === search && (
        <div role="status" className="no-print text-sm">
          {copyStatus.copied ? '已复制续审链接。' : (
            <label>请手动复制续审链接
              <input className="ml-2 w-full" readOnly value={shareUrl} onFocus={(event) => event.target.select()} />
            </label>
          )}
        </div>
      )}
      {query.isLoading && <p className="text-slate-500">加载中…</p>}
      {query.isError && (
        <p className="text-red-700" data-testid="capa-evidence-error" role="alert">
          {formatCapaError(query.error, '无法加载 CAPA 闭环证据看板')}
        </p>
      )}
      {exportError && (
        <p className="text-red-700" data-testid="capa-evidence-export-error" role="alert">{exportError}</p>
      )}

      {board && (
        <>
          <p className="hidden print:block" data-testid="capa-print-watermark">{CAPA_EVIDENCE_ARCHIVE_WATERMARK}</p>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Kpi testId="capa-kpi-openRiskCount" label="开放合成风险" value={board.totals.openRiskCount} />
            <Kpi testId="capa-kpi-evidence" label="三项证据齐备" value={board.totals.evidenceCompleteCount} />
            <Kpi testId="capa-kpi-close" label="当前允许关闭" value={board.totals.closeAllowedCount} />
            <Kpi testId="capa-kpi-multi" label="多项证据同时缺失" value={board.totals.multiGapCount} />
            <Kpi testId="capa-kpi-links" label="关联 CAPA / 任务" value={`${board.totals.linkedActionCount} / ${board.totals.linkedTaskCount}`} />
            <Kpi testId="capa-kpi-matched" label="当前筛选匹配" value={board.matchedCount} />
          </div>
          <p className="text-sm text-slate-600" data-testid="capa-evidence-filter-context">
            筛选上下文：研究 {board.studyFilter} · 就绪 {board.readinessFilter ?? 'ALL'}
          </p>
          <CategoryList board={board} />
          <ItemTable key={`${board.studyFilter}:${board.readinessFilter ?? 'ALL'}`} board={board} filters={filters} />
        </>
      )}
    </section>
  )
}

function Kpi({ testId, label, value }: { testId: string; label: string; value: string | number }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 text-center" data-testid={testId}>
      <p className="text-xs text-slate-500">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-slate-900">{value}</p>
    </div>
  )
}

function CategoryList({ board }: { board: CapaEvidenceData }) {
  return (
    <ul className="grid gap-2 md:grid-cols-2" data-testid="capa-evidence-categories">
      {board.categories.map((row) => (
        <li key={row.code} className="rounded-xl border border-slate-200 px-3 py-2 text-sm">
          <span className="font-medium">{row.label}</span>
          <span className="ml-2 text-slate-600">{row.riskCount}</span>
        </li>
      ))}
    </ul>
  )
}

function ItemTable({ board, filters }: { board: CapaEvidenceData; filters: CapaFilters }) {
  const [expandedRiskId, setExpandedRiskId] = useState<string | null>(null)
  if (board.items.length === 0) {
    return <p data-testid="capa-evidence-empty">当前筛选下没有开放合成风险。</p>
  }
  return (
    <div className="overflow-x-auto print:overflow-visible rounded-2xl border border-slate-200" data-testid="capa-evidence-items">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-slate-500">
          <tr>
            <th className="px-3 py-2">风险</th>
            <th className="px-3 py-2">研究</th>
            <th className="px-3 py-2">状态</th>
            <th className="px-3 py-2">就绪</th>
            <th className="px-3 py-2">关联 CAPA</th>
            <th className="px-3 py-2">关联任务</th>
          </tr>
        </thead>
        <tbody>
          {board.items.map((item) => {
            const expanded = expandedRiskId === item.riskId
            const target = reviewSearch(item.studyId, item.riskId, filters)
            const reviewLink = !target ? (
              <span className="no-print block text-amber-900">复盘链接不可用：风险或研究标识无效。</span>
            ) : canOpenRisk(item) ? (
              <Link className="no-print block text-sky-800 underline underline-offset-2"
                to={{ pathname: '/review', search: target.toString() }}>
                查看复盘 {item.riskId}
              </Link>
            ) : <span className="no-print block text-amber-900">{unavailableReviewReason(item)}</span>
            return (
              <Fragment key={item.riskId}>
                <tr data-testid={`capa-evidence-row-${item.riskId}`} className="border-t border-slate-100">
                  <td className="px-3 py-2 font-medium">
                    <button
                      type="button"
                      className="text-left text-sky-800 underline underline-offset-2"
                      aria-expanded={expanded}
                      aria-controls={expanded ? `capa-evidence-detail-${item.riskId}` : undefined}
                      onClick={() => setExpandedRiskId(expanded ? null : item.riskId)}
                    >
                      {expanded ? '收起证据' : '展开证据'} {item.riskId}
                    </button>
                    <span className="hidden print:inline print:whitespace-nowrap">{item.riskId}</span>
                    {reviewLink}
                  </td>
                  <td className="px-3 py-2 print:whitespace-nowrap">{item.studyId}</td>
                  <td className="px-3 py-2">{item.status}</td>
                  <td className="px-3 py-2">{item.readinessLabels.join('、')}</td>
                  <td className="px-3 py-2">{item.actions.map((action) => action.id).join('、') || '无关联 CAPA'}</td>
                  <td className="px-3 py-2">{item.tasks.map((task) => task.taskId).join('、') || '无关联任务'}</td>
                </tr>
                {expanded && (
                  <tr id={`capa-evidence-detail-${item.riskId}`} data-testid={`capa-evidence-detail-${item.riskId}`} className="border-t border-slate-100 bg-slate-50">
                    <td colSpan={6} className="px-4 py-4"><EvidenceDetail item={item} />{reviewLink}</td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function recorded(value: string | null, gap: string): string {
  return value?.trim() ? value : gap
}

const KNOWN_TASK_STATUSES = new Set(['To Do', 'In Progress', 'Resolved'])

function taskSourceStatus(status: string | null): string {
  if (!status?.trim()) return '状态未录入'
  return KNOWN_TASK_STATUSES.has(status) ? status : `未知状态（原始值：${status}）`
}

function EvidenceDetail({ item }: { item: CapaEvidenceData['items'][number] }) {
  const closeGaps = CAPA_READINESS_CATALOG
    .filter((row) => item.readinessCodes.includes(row.code) && CAPA_GAP_READINESS_CODES.includes(row.code as typeof CAPA_GAP_READINESS_CODES[number]))
    .map((row) => row.label)
  const gaps = [
    ...closeGaps,
    ...(item.actions.length === 0 ? ['无关联 CAPA'] : []),
    ...(item.tasks.length === 0 ? ['无关联任务'] : []),
    ...item.actions.filter((action) => !action.summary?.trim()).map((action) => `${action.id} 摘要未录入`),
    ...item.tasks.filter((task) => !task.dueDate?.trim()).map((task) => `${task.taskId} 到期日未录入`),
  ]
  return (
    <div role="region" aria-label={`闭环证据 ${item.riskId}`} className="space-y-3 text-sm text-slate-800">
      <dl className="grid gap-3 md:grid-cols-2">
        <div><dt className="font-medium">人工根因</dt><dd>{recorded(item.rootCause, '未录入（缺人工根因）')}</dd></div>
        <div><dt className="font-medium">责任人</dt><dd>{recorded(item.assignee, '未录入（缺责任人/CAPA）')}</dd></div>
        <div><dt className="font-medium">有效性说明</dt><dd>{recorded(item.effectivenessNote, '未录入（缺有效性验证）')}</dd></div>
        <div><dt className="font-medium">证据缺口</dt><dd>{gaps.join('、') || '关闭字段与关联记录无缺口'}</dd></div>
      </dl>
      <div>
        <h3 className="font-medium">关联 CAPA</h3>
        {item.actions.length === 0 ? <p>无关联 CAPA</p> : (
          <ul className="list-inside list-disc">
            {item.actions.map((action) => (
              <li key={action.id}>{action.id} · 摘要：{recorded(action.summary, '摘要未录入')}</li>
            ))}
          </ul>
        )}
      </div>
      <div>
        <h3 className="font-medium">关联任务</h3>
        {item.tasks.length === 0 ? <p>无关联任务</p> : (
          <ul className="list-inside list-disc">
            {item.tasks.map((task) => (
              <li key={task.taskId}>
                {task.taskId} · 原始状态：{taskSourceStatus(task.status)} · 到期日：{recorded(task.dueDate, '到期日未录入')}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="font-medium text-amber-900">
        {item.closeAllowed ? '当前状态允许人工关闭，待人工复核关闭。' : '当前状态不允许关闭，仍待人工复核。'}
      </p>
    </div>
  )
}
