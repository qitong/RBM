import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { parseCapaSearch, parseReviewSearch } from '../rbqm/capaReviewLinks'
import { ApiError } from '../api/client'
import {
  EVIDENCE_GAP_CATALOG,
  SYNTHETIC_REVIEW_WATERMARK,
  fetchReviewExport,
  fetchReviewMarkdownExport,
  useRbqmRiskDetail,
  useRbqmRisks,
  useReviewList,
  useReviewPack,
  useStudyCandidates,
  type ReviewExportPackage,
  type ReviewGapChecklistExportPackage,
  type ReviewMarkdownExport,
  type ReviewRecord,
  type ReviewSummaryMarkdownExport,
} from '../api/hooks'
import SyntheticNote from '../rbqm/SyntheticNote'
import ReviewSummaryBoard, { type ReviewSummaryFilterSync } from './ReviewSummaryBoard'

interface PendingPrintRequest {
  requestId: number
  targetId: string
  printedAt: string
}

function matchesReviewTarget(review: ReviewRecord, targetId: string): boolean {
  return review.subjectId === targetId || review.candidateId === targetId
}

function canOpenRisk(risk: { exceedanceCount?: number; generatedAt?: string }): boolean {
  return typeof risk.exceedanceCount === 'number' && typeof risk.generatedAt === 'string' && risk.generatedAt.length > 0
}

function isTraceableReview(review: ReviewRecord): boolean {
  return (
    review.traceable === true
    && typeof review.configVersion === 'string'
    && review.configVersion.length > 0
    && typeof review.unit === 'string'
    && review.unit.length > 0
    && typeof review.warningThreshold === 'number'
    && typeof review.actionThreshold === 'number'
  )
}

function parseErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.body) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      if (typeof parsed.message === 'string' && parsed.message.trim().length > 0 && !parsed.message.includes('未记录')) {
        return parsed.code ? `${parsed.message}（${parsed.code}）` : parsed.message
      }
      if (typeof parsed.code === 'string' && parsed.code.trim().length > 0) {
        return `${fallback}（${parsed.code}）`
      }
    } catch {
      // fall through to deterministic fallback message
    }
  }
  return fallback
}

function triggerBlobDownload(filename: string, blob: Blob): void {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url)
    }
  }
}

function triggerJsonDownload(filename: string, payload: ReviewExportPackage): void {
  const jsonText = JSON.stringify(payload, null, 2)
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' })
  triggerBlobDownload(filename, blob)
}

function triggerMarkdownDownload(filename: string, markdown: string): void {
  const blob = new Blob([markdown], { type: 'text/markdown; charset=utf-8' })
  triggerBlobDownload(filename, blob)
}

function triggerBrowserPrint(): void {
  if (typeof window !== 'undefined' && typeof window.print === 'function') {
    try {
      window.print()
    } catch {
      // jsdom does not implement window.print unless spied/stubbed
    }
  }
}

function ReviewEvidenceColumns({ review }: { review: ReviewRecord }) {
  return (
    <div className="grid-cards grid-cols-1 xl:grid-cols-2">
      <section aria-label="系统规则触发事实" className="card-minimal">
        <h4 className="text-h3 mb-2">系统规则触发事实</h4>
        <p className="text-small">指标 {review.rcaEvidence.triggerFact.metric ?? '—'}</p>
        {review.subjectKind === 'risk' && <p className="text-small">观测值 {review.rcaEvidence.triggerFact.metricValue ?? '—'}</p>}
        <p className="text-small">级别 {review.rcaEvidence.triggerFact.level ?? '—'} · 范围 {review.rcaEvidence.triggerFact.scope ?? '—'} · 中心 {review.rcaEvidence.triggerFact.siteId ?? '—'}</p>
        {review.rcaEvidence.triggerFact.observations.map((item, index) => (
          <p className="text-small" key={`${item.observedAt}-${index}`}>越界观测 {item.value} · {item.observedAt}</p>
        ))}
      </section>
      <section aria-label="关联审计流转留痕" className="card-minimal">
        <h4 className="text-h3 mb-2">关联审计流转留痕</h4>
        {review.rcaEvidence.auditTrail.length === 0 && <p className="text-small">关联审计留痕未录入（证据缺口）</p>}
        {review.rcaEvidence.auditTrail.map((event) => (
          <div className="text-small mb-2" key={event.id}>
            <p>{event.id} · {event.eventType} · {event.timestamp}</p>
            <p>{event.fromStatus ?? '—'} → {event.toStatus ?? '—'} · {event.actor}</p>
            <p>{event.note}</p>
          </div>
        ))}
      </section>
      <section aria-label="人工录入研判" className="card-minimal">
        <h4 className="text-h3 mb-2">人工录入研判</h4>
        <p className="text-small">根因：{review.rcaEvidence.humanAssessment.rootCause.displayText}</p>
        <p className="text-small">处置摘要：{review.rcaEvidence.humanAssessment.actionSummary.displayText}</p>
        <p className="text-small">有效性验证说明：{review.rcaEvidence.humanAssessment.effectivenessNote.displayText}</p>
      </section>
      <section aria-label="证据缺口" className="card-minimal">
        <h4 className="text-h3 mb-2">证据缺口</h4>
        {review.rcaEvidence.evidenceGaps.length === 0 ? <p className="text-small">无证据缺口</p> : (
          <ul className="text-small list-disc pl-5">
            {review.rcaEvidence.evidenceGaps.map((gap) => <li key={gap.code}>{gap.label}：{gap.detail}</li>)}
          </ul>
        )}
      </section>
    </div>
  )
}

function ReviewBody({ review }: { review: ReviewRecord }) {
  const warning = review.warningThreshold
  const action = review.actionThreshold
  const traceable = isTraceableReview(review)
  const qtlCount = Array.isArray(review.studyQtlIds) ? review.studyQtlIds.length : 0
  if (typeof review.exceedanceCount !== 'number' || !review.generatedAt) {
    return <p className="text-red-600">这条记录没有记下越界次数和生成时间，未打开复盘。</p>
  }
  return (
    <article
      data-review-pack={review.subjectId}
      data-traceable={traceable ? 'true' : 'false'}
      data-config-version={traceable ? review.configVersion : undefined}
      data-unit={traceable ? review.unit : undefined}
      data-warning={traceable ? String(warning) : undefined}
      data-action={traceable ? String(action) : undefined}
      data-exceedance-count={review.exceedanceCount == null ? undefined : String(review.exceedanceCount)}
      data-candidate-status={review.candidateStatus}
      data-human-decision={review.humanDecision}
      data-generated-at={review.generatedAt ?? undefined}
      data-qtl-count={String(qtlCount)}
      className="card-minimal"
    >
      <h3 className="text-h3 mb-3">只读复盘</h3>
      <p className="text-small mb-3">
        {traceable
          ? `阈值版本 ${review.configVersion} · 单位 ${review.unit} · 预警界限 ${warning} · 行动界限 ${action}`
          : '无法溯源'}
      </p>
      <p className="text-small mb-2">越界次数 {review.exceedanceCount}</p>
      <p className="text-small mb-2">候选状态 {review.candidateStatus}</p>
      <p className="text-small mb-2">人的决定 {review.humanDecision}</p>
      <p className="text-small mb-2">生成时间 {review.generatedAt}</p>
      <p className="text-small mb-4">研究级 QTL 条数 {qtlCount}</p>
      <p className="text-small mb-4" role="note">{review.rcaEvidence.disclaimer}</p>
      <ReviewEvidenceColumns review={review} />
    </article>
  )
}

function ReviewPrintView({ review, printedAt }: { review: ReviewRecord; printedAt: string }) {
  const warning = review.warningThreshold
  const action = review.actionThreshold
  const traceable = isTraceableReview(review)
  const qtlCount = Array.isArray(review.studyQtlIds) ? review.studyQtlIds.length : 0

  return (
    <section
      aria-label="只读复盘打印视图"
      data-review-print-view={review.subjectId}
      data-printed-at={printedAt}
      data-print-traceable={traceable ? 'true' : 'false'}
      className="review-print-sheet card mt-6"
    >
      <div
        role="banner"
        data-print-watermark="true"
        className="review-print-watermark mb-4"
      >
        <p className="font-semibold">{SYNTHETIC_REVIEW_WATERMARK}</p>
        <p className="text-small mt-1">合成研究验证数据，非真实临床试验监查证据 · 只读打印归档视图</p>
      </div>

      <header className="mb-4 pb-4 border-b" style={{ borderColor: 'var(--color-border-medium)' }}>
        <h3 className="text-h2 mb-2">单条只读监查复盘打印归档</h3>
        <p className="text-small mb-1">
          复盘生成时间：{review.generatedAt ?? '—'} · 打印视图时间戳：{printedAt}
        </p>
        <p className="text-small mb-1">
          主体 ID：{review.subjectId} · 主体类型：{review.subjectKind === 'candidate' ? '待确认研究级候选' : '合成风险'} · 研究号：{review.studyId ?? '—'} · 中心：{review.rcaEvidence.triggerFact.siteId ?? '全研究'}
        </p>
        <p className="text-small mb-1">
          历史绑定阈值：{traceable
            ? `阈值版本 ${review.configVersion} · 单位 ${review.unit} · 预警界限 ${warning} · 行动界限 ${action}`
            : '无法溯源'}
        </p>
        <p className="text-small">
          越界次数：{review.exceedanceCount} · 候选状态：{review.candidateStatus} · 人的决定：{review.humanDecision} · 研究级 QTL 条数：{qtlCount}
        </p>
      </header>

      <p className="text-small font-medium mb-4" role="note">
        {review.rcaEvidence.disclaimer}
      </p>

      <ReviewEvidenceColumns review={review} />
    </section>
  )
}

export interface ReviewPackProps {
  onExported?: (result: { filename: string; payload: ReviewExportPackage }) => void
  onMarkdownExported?: (result: { filename: string; payload: ReviewMarkdownExport }) => void
  onSummaryExported?: (result: {
    filename: string
    payload: ReviewGapChecklistExportPackage
  }) => void
  onSummaryMarkdownExported?: (result: { filename: string; payload: ReviewSummaryMarkdownExport }) => void
}

export function ReviewPage() {
  const { search, state } = useLocation()
  if (!search) return <ReviewPack />
  const target = parseReviewSearch(search)
  if (!target) return <p role="alert" className="text-red-600">复盘链接无效，请检查合成研究及风险参数。</p>
  const returnSearch = typeof state?.capaSearch === 'string' && parseCapaSearch(state.capaSearch)
    ? state.capaSearch
    : `?studyId=${target.studyId}`
  return (
    <section aria-label="单条合成风险复盘" className="space-y-4">
      <Link className="btn-secondary inline-block no-print" to={{ pathname: '/capa/evidence', search: returnSearch }}>
        返回 CAPA 看板
      </Link>
      <LinkedReview {...target} />
    </section>
  )
}

function LinkedReview({ studyId, subjectId }: { studyId: string; subjectId: string }) {
  const detail = useRbqmRiskDetail(subjectId)
  const risk = detail.data?.risk
  const belongsToStudy = risk?.id === subjectId && risk.studyId === studyId
  const openable = belongsToStudy && canOpenRisk(risk)
  const review = useReviewPack(openable && !detail.isError ? subjectId : null)

  if (detail.isPending) return <p>正在核对合成风险…</p>
  if (detail.isError || !belongsToStudy) {
    return <p role="alert" className="text-red-600">复盘链接已拒绝。风险不存在或与指定合成研究不匹配。</p>
  }
  if (!openable) return <p role="alert">没有记下越界次数和生成时间，不能打开复盘。</p>
  if (review.isPending) return <p>加载复盘…</p>
  if (review.isError || review.data.subjectId !== subjectId || review.data.studyId !== studyId || review.data.subjectKind !== 'risk') {
    return <p role="alert" className="text-red-600">无法加载这条复盘。未改用另一套阈值。</p>
  }

  return (
    <>
      <SyntheticNote />
      <h2 className="text-h2">{studyId} · {subjectId}</h2>
      <ReviewBody review={review.data} />
    </>
  )
}

export default function ReviewPack({
  onExported,
  onMarkdownExported,
  onSummaryExported,
  onSummaryMarkdownExported,
}: ReviewPackProps = {}) {
  const risks = useRbqmRisks()
  const candidates = useStudyCandidates()

  const [selectedStudies, setSelectedStudies] = useState<string[]>([])
  const [selectedSite, setSelectedSite] = useState<string>('')
  const [gapFilter, setGapFilter] = useState<'all' | 'true' | 'false'>('all')
  const [selectedGapCode, setSelectedGapCode] = useState<string | null>(null)

  const unfilteredReviews = useReviewList()
  const hasActiveFilter =
    selectedStudies.length > 0
    || selectedSite.length > 0
    || gapFilter !== 'all'
    || selectedGapCode !== null
  const filteredReviews = useReviewList({
    studyIds: selectedStudies,
    siteId: selectedSite || undefined,
    hasEvidenceGap: gapFilter,
    evidenceGapCode: selectedGapCode,
  })
  const displayedFilteredReviews = useMemo(() => {
    if (!filteredReviews.data) return null
    if (!selectedGapCode) return filteredReviews.data
    return filteredReviews.data.filter((item) => item.evidenceGapCodes.includes(selectedGapCode))
  }, [filteredReviews.data, selectedGapCode])
  const selectedGapMeta = useMemo(
    () => EVIDENCE_GAP_CATALOG.find((item) => item.code === selectedGapCode) ?? null,
    [selectedGapCode],
  )

  const [openId, setOpenId] = useState<string | null>(null)
  const review = useReviewPack(openId)

  const [exportingId, setExportingId] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [lastExport, setLastExport] = useState<{
    subjectId: string
    filename: string
    exportedAt: string
    kind: 'json' | 'markdown'
  } | null>(null)

  const [printOpen, setPrintOpen] = useState(false)
  const [printedAt, setPrintedAt] = useState<string>('')
  const [pendingPrint, setPendingPrint] = useState<PendingPrintRequest | null>(null)
  const [pendingScrollTarget, setPendingScrollTarget] = useState<{
    seq: number
    targetId: string
  } | null>(null)
  const printRequestSeqRef = useRef(0)
  const lastExecutedPrintIdRef = useRef(0)
  const scrollRequestSeqRef = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const detailSectionRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!pendingScrollTarget) return
    if (openId !== pendingScrollTarget.targetId) return
    if (review.isLoading) return
    const section = detailSectionRef.current
    if (!section) return
    setPendingScrollTarget(null)
    try {
      section.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    } catch {
      // jsdom does not implement smooth scrollIntoView options unless stubbed
    }
  }, [openId, pendingScrollTarget, review.data, review.isError, review.isLoading])

  const activePrintSheet = Boolean(
    printOpen
    && printedAt.length > 0
    && review.data
    && (!pendingPrint || matchesReviewTarget(review.data, pendingPrint.targetId)),
  )

  useEffect(() => {
    if (!pendingPrint) return
    if (review.isError) {
      setPendingPrint(null)
      setPrintOpen(false)
      return
    }
    if (
      !activePrintSheet
      || !review.data
      || !matchesReviewTarget(review.data, pendingPrint.targetId)
      || printedAt !== pendingPrint.printedAt
    ) {
      return
    }
    const container = rootRef.current ?? document.body
    const sheet = container.querySelector('.review-print-sheet')
    const isolatedBody = container.querySelector('.no-print-when-sheet')
    if (
      !(sheet instanceof HTMLElement)
      || !document.body.contains(sheet)
      || sheet.getAttribute('data-review-print-view') !== review.data.subjectId
      || sheet.getAttribute('data-printed-at') !== pendingPrint.printedAt
      || !sheet.textContent?.includes(SYNTHETIC_REVIEW_WATERMARK)
      || !sheet.textContent?.includes(pendingPrint.printedAt)
      || !(isolatedBody instanceof HTMLElement)
      || rootRef.current?.getAttribute('data-print-active') !== 'true'
    ) {
      return
    }
    if (lastExecutedPrintIdRef.current === pendingPrint.requestId) {
      return
    }
    lastExecutedPrintIdRef.current = pendingPrint.requestId
    setPendingPrint(null)
    triggerBrowserPrint()
  }, [activePrintSheet, pendingPrint, printedAt, review.data, review.isError])

  const availableStudies = useMemo(() => {
    const set = new Set<string>()
    for (const item of unfilteredReviews.data ?? []) {
      if (item.studyId.startsWith('SYN-')) set.add(item.studyId)
    }
    for (const item of risks.data ?? []) {
      if (item.studyId.startsWith('SYN-') && canOpenRisk(item)) set.add(item.studyId)
    }
    for (const item of candidates.data?.pending ?? []) {
      if (item.studyId.startsWith('SYN-')) set.add(item.studyId)
    }
    return Array.from(set).sort()
  }, [unfilteredReviews.data, risks.data, candidates.data])

  const availableSites = useMemo(() => {
    const set = new Set<string>()
    for (const item of unfilteredReviews.data ?? []) {
      if (item.siteId && item.siteId.startsWith('SYN-')) set.add(item.siteId)
    }
    for (const item of risks.data ?? []) {
      if (item.siteId && item.siteId.startsWith('SYN-') && canOpenRisk(item)) set.add(item.siteId)
    }
    for (const item of candidates.data?.pending ?? []) {
      if (item.siteId && item.siteId.startsWith('SYN-')) set.add(item.siteId)
    }
    return Array.from(set).sort()
  }, [unfilteredReviews.data, risks.data, candidates.data])

  if (risks.isLoading || candidates.isLoading) return <div className="text-slate-500">加载中…</div>
  if (risks.isError || candidates.isError || !risks.data || !candidates.data) {
    return <div className="text-red-600">无法加载复盘。未改用另一套阈值。</div>
  }

  const rows = risks.data.filter((risk) => risk.studyId.startsWith('SYN-'))
  const pending = candidates.data.pending
  const showFilterPanel =
    unfilteredReviews.data !== null
    || filteredReviews.data !== null
    || filteredReviews.isError
    || hasActiveFilter

  function selectReview(id: string) {
    setOpenId(id)
    setExportError(null)
    setPrintOpen(false)
    setPendingPrint(null)
    setPendingScrollTarget(null)
  }

  function handleSummarySelectSubject(subjectId: string) {
    selectReview(subjectId)
    scrollRequestSeqRef.current += 1
    setPendingScrollTarget({
      seq: scrollRequestSeqRef.current,
      targetId: subjectId,
    })
  }

  function handleSummarySyncFilter(next: ReviewSummaryFilterSync) {
    setSelectedStudies(next.studyIds)
    setSelectedSite(next.siteId ?? '')
    setGapFilter(next.hasEvidenceGap ?? 'all')
    setSelectedGapCode(next.evidenceGapCode ?? null)
  }

  async function handleExport(subjectId: string) {
    setExportingId(subjectId)
    setExportError(null)
    try {
      const payload = await fetchReviewExport(subjectId)
      const filename = `rbqm-review-${payload.subjectId}.json`
      triggerJsonDownload(filename, payload)
      setLastExport({
        subjectId: payload.subjectId,
        filename,
        exportedAt: payload.exportedAt,
        kind: 'json',
      })
      onExported?.({ filename, payload })
    } catch (error) {
      setLastExport(null)
      setExportError(parseErrorMessage(error, '无法导出只读复盘 JSON，未生成本地文件。'))
    } finally {
      setExportingId(null)
    }
  }

  async function handleExportMarkdown(subjectId: string) {
    setExportingId(subjectId)
    setExportError(null)
    try {
      const payload = await fetchReviewMarkdownExport(subjectId)
      triggerMarkdownDownload(payload.filename, payload.markdown)
      setLastExport({
        subjectId: payload.subjectId,
        filename: payload.filename,
        exportedAt: payload.exportedAt,
        kind: 'markdown',
      })
      onMarkdownExported?.({ filename: payload.filename, payload })
    } catch (error) {
      setLastExport(null)
      setExportError(parseErrorMessage(error, '无法导出只读复盘 Markdown，未生成本地文件。'))
    } finally {
      setExportingId(null)
    }
  }

  function enqueuePrintRequest(targetId: string) {
    const stamp = new Date().toISOString()
    printRequestSeqRef.current += 1
    setPrintedAt(stamp)
    setPrintOpen(true)
    setPendingPrint({
      requestId: printRequestSeqRef.current,
      targetId,
      printedAt: stamp,
    })
  }

  function handlePrintCurrent() {
    if (!review.data) return
    enqueuePrintRequest(review.data.subjectId)
  }

  function handlePrintSubject(subjectId: string) {
    setExportError(null)
    if (!review.data || !matchesReviewTarget(review.data, subjectId)) {
      setOpenId(subjectId)
    }
    enqueuePrintRequest(subjectId)
  }

  function toggleStudySelection(studyId: string) {
    setSelectedStudies((prev) =>
      prev.includes(studyId) ? prev.filter((item) => item !== studyId) : [...prev, studyId],
    )
  }

  const studySelectValue = selectedStudies.join(',')
  const hasMistCombo =
    availableStudies.includes('SYN-STUDY-001') && availableStudies.includes('SYN-FICTION-MIST-001')
  const customMultiCombo =
    selectedStudies.length > 1 && studySelectValue !== 'SYN-STUDY-001,SYN-FICTION-MIST-001'

  return (
    <div ref={rootRef} data-print-active={activePrintSheet ? 'true' : 'false'}>
      <header className="mb-8 no-print">
        <h2 className="text-h1 mb-4">单条监查复盘</h2>
        <SyntheticNote />
        <p className="text-large leading-relaxed mt-3">
          打开一条合成风险或一条待确认候选，只读它已经绑定的历史阈值。人还没确认时，决定写未确认。
        </p>
      </header>

      <ReviewSummaryBoard
        embedded
        syncedGapCode={selectedGapCode}
        onSelectSubject={handleSummarySelectSubject}
        onSyncFilter={handleSummarySyncFilter}
        onSummaryExported={onSummaryExported}
        onSummaryMarkdownExported={onSummaryMarkdownExported}
      />

      {showFilterPanel && (
        <section aria-label="可复盘记录只读筛选" className="card mb-8 no-print">
          <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
            <div>
              <h3 className="text-h3">可复盘记录只读筛选（仅 SYN-*）</h3>
              <p className="text-small mt-1">
                仅汇总已具备越界次数与生成时间的可打开合成记录；筛选、导出 JSON 与打印视图全程只读。
              </p>
            </div>
            {hasActiveFilter && (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setSelectedStudies([])
                  setSelectedSite('')
                  setGapFilter('all')
                  setSelectedGapCode(null)
                }}
              >
                重置筛选
              </button>
            )}
          </div>

          <div className="grid gap-4 mb-4 grid-cols-1 md:grid-cols-3">
            <div>
              <label htmlFor="review-filter-study" className="text-small block mb-1">
                研究筛选
              </label>
              <select
                id="review-filter-study"
                aria-label="研究筛选"
                value={studySelectValue}
                onChange={(event) => {
                  const val = event.target.value
                  setSelectedStudies(val ? val.split(',').filter(Boolean) : [])
                }}
                className="w-full px-3 py-2 rounded-lg border text-small"
                style={{ borderColor: 'var(--color-border-medium)' }}
              >
                <option value="">全部 SYN-* 研究</option>
                {availableStudies.map((studyId) => (
                  <option key={studyId} value={studyId}>
                    {studyId}
                  </option>
                ))}
                {hasMistCombo && (
                  <option value="SYN-STUDY-001,SYN-FICTION-MIST-001">
                    SYN-STUDY-001 + SYN-FICTION-MIST-001
                  </option>
                )}
                {customMultiCombo && (
                  <option value={studySelectValue}>
                    {selectedStudies.join(' + ')}
                  </option>
                )}
              </select>
              {availableStudies.length > 1 && (
                <div className="flex flex-wrap gap-3 mt-2" role="group" aria-label="多研究组合筛选">
                  {availableStudies.map((studyId) => (
                    <label key={studyId} className="inline-flex items-center gap-1 text-small cursor-pointer">
                      <input
                        type="checkbox"
                        aria-label={`多选研究 ${studyId}`}
                        checked={selectedStudies.includes(studyId)}
                        onChange={() => toggleStudySelection(studyId)}
                      />
                      <span>{studyId}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div>
              <label htmlFor="review-filter-site" className="text-small block mb-1">
                中心筛选
              </label>
              <select
                id="review-filter-site"
                aria-label="中心筛选"
                value={selectedSite}
                onChange={(event) => setSelectedSite(event.target.value)}
                className="w-full px-3 py-2 rounded-lg border text-small"
                style={{ borderColor: 'var(--color-border-medium)' }}
              >
                <option value="">全部合成中心</option>
                {availableSites.map((siteId) => (
                  <option key={siteId} value={siteId}>
                    {siteId}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="review-filter-gap" className="text-small block mb-1">
                证据缺口筛选
              </label>
              <select
                id="review-filter-gap"
                aria-label="证据缺口筛选"
                value={gapFilter}
                onChange={(event) => {
                  const nextVal = event.target.value as 'all' | 'true' | 'false'
                  setGapFilter(nextVal)
                  if (nextVal !== 'true') {
                    setSelectedGapCode(null)
                  }
                }}
                className="w-full px-3 py-2 rounded-lg border text-small"
                style={{ borderColor: 'var(--color-border-medium)' }}
              >
                <option value="all">全部可复盘项</option>
                <option value="true">存在证据缺口</option>
                <option value="false">无证据缺口</option>
              </select>
              {selectedGapCode && (
                <div
                  data-active-gap-code={selectedGapCode}
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded border text-small bg-blue-50"
                  style={{ borderColor: 'var(--color-brand)' }}
                >
                  <span>
                    已联动缺口类别：{selectedGapMeta?.label ?? selectedGapCode}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary text-small"
                    onClick={() => setSelectedGapCode(null)}
                  >
                    清除缺口类别
                  </button>
                </div>
              )}
            </div>
          </div>

          {filteredReviews.isLoading && <p className="text-small">正在筛选可复盘记录…</p>}

          {filteredReviews.isError && (
            <p role="alert" data-review-filter-error="true" className="text-red-600 text-small">
              {parseErrorMessage(filteredReviews.error, '筛选请求被拒绝，未返回非合成或越界数据。')}
            </p>
          )}

          {!filteredReviews.isLoading && !filteredReviews.isError && displayedFilteredReviews && (
            <div>
              <p className="text-small mb-3" data-filtered-count={String(displayedFilteredReviews.length)}>
                命中可复盘记录 {displayedFilteredReviews.length} 条
              </p>
              {displayedFilteredReviews.length === 0 ? (
                <p className="text-small">当前筛选条件下没有命中的可打开合成复盘记录。</p>
              ) : (
                <div className="flex flex-col gap-3">
                  {displayedFilteredReviews.map((item) => (
                    <article
                      key={item.subjectId}
                      data-filtered-review={item.subjectId}
                      data-filtered-traceable={item.traceable ? 'true' : 'false'}
                      data-filtered-has-gap={item.hasEvidenceGap ? 'true' : 'false'}
                      className="card-minimal flex flex-wrap items-center justify-between gap-4"
                    >
                      <div>
                        <p className="text-small font-medium mb-1">
                          {item.subjectId} · {item.subjectKind === 'candidate' ? '待确认候选' : '合成风险'} · {item.studyId} · {item.siteId ?? '全研究'}
                        </p>
                        <p className="text-small">
                          指标 {item.metric ?? '—'} · 历史阈值：{item.traceable ? `已绑定 ${item.configVersion}` : '无法溯源'} · 证据缺口：{item.hasEvidenceGap ? `存在证据缺口（${item.evidenceGapCount} 项）` : '无证据缺口（0 项）'}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => selectReview(item.subjectId)}
                        >
                          查看复盘 {item.subjectId}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={exportingId === item.subjectId}
                          onClick={() => void handleExport(item.subjectId)}
                        >
                          导出 JSON {item.subjectId}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => handlePrintSubject(item.subjectId)}
                        >
                          打印视图 {item.subjectId}
                        </button>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      <div className="grid-cards grid-cols-1 xl:grid-cols-2 no-print">
        <section className="card">
          <h3 className="text-h3 mb-4">合成风险</h3>
          {rows.map((risk) => {
            const openable = canOpenRisk(risk)
            const label = risk.candidateId ?? risk.id
            return (
              <article key={risk.id} data-review-subject={risk.id} data-openable={openable ? 'true' : 'false'} className="card-minimal mb-4">
                <p className="text-small mb-2">{risk.studyId} · {label}</p>
                <p className="text-small mb-3">{risk.title}</p>
                {openable ? (
                  <button type="button" className="btn-primary" onClick={() => selectReview(label)}>
                    打开复盘 {label}
                  </button>
                ) : (
                  <p className="text-small">没有记下越界次数和生成时间，不能打开复盘。</p>
                )}
              </article>
            )
          })}
        </section>
        <section className="card">
          <h3 className="text-h3 mb-4">待确认候选</h3>
          {pending.length === 0 && <p className="text-small">没有待确认候选。</p>}
          {pending.map((item) => (
            <article key={item.id} data-review-subject={item.id} className="card-minimal mb-4">
              <p className="text-small mb-2">{item.studyId} · {item.siteId} · {item.metric}</p>
              <p className="text-small mb-3">越界次数 {item.exceedanceCount}</p>
              <button type="button" className="btn-primary" onClick={() => selectReview(item.id)}>
                打开复盘 {item.id}
              </button>
            </article>
          ))}
        </section>
      </div>

      {(exportError || lastExport) && !openId && (
        <div className="mt-4 no-print">
          {exportError && (
            <p role="alert" data-review-export-error="true" className="text-red-600 text-small">
              {exportError}
            </p>
          )}
          {lastExport && (
            <p
              data-review-exported={lastExport.subjectId}
              data-export-filename={lastExport.filename}
              className="text-small"
            >
              {lastExport.kind === 'markdown'
                ? `已导出 Markdown 摘要：${lastExport.filename}`
                : `已导出结构化 JSON：${lastExport.filename}`}
            </p>
          )}
        </div>
      )}

      {openId && (
        <section ref={detailSectionRef} className="mt-8" aria-label="复盘">
          {review.isLoading && <p className="text-small">加载复盘…</p>}
          {review.isError && <p className="text-red-600">无法加载这条复盘。未改用另一套阈值。</p>}
          {review.data && (
            <>
              <div className="flex flex-wrap items-center gap-3 mb-4 no-print">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={exportingId === review.data.subjectId}
                  onClick={() => void handleExport(review.data.subjectId)}
                >
                  导出结构化 JSON
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={exportingId === review.data.subjectId}
                  onClick={() => void handleExportMarkdown(review.data.subjectId)}
                >
                  导出 Markdown 摘要
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={handlePrintCurrent}
                >
                  打印只读复盘视图
                </button>
                {activePrintSheet && (
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setPrintOpen(false)
                      setPendingPrint(null)
                    }}
                  >
                    收起打印视图
                  </button>
                )}
              </div>

              {exportError && (
                <p role="alert" data-review-export-error="true" className="text-red-600 text-small mb-3 no-print">
                  {exportError}
                </p>
              )}

              {lastExport && (
                <p
                  data-review-exported={lastExport.subjectId}
                  data-export-filename={lastExport.filename}
                  className="text-small mb-3 no-print"
                >
                  {lastExport.kind === 'markdown'
                    ? `已导出 Markdown 摘要：${lastExport.filename}`
                    : `已导出结构化 JSON：${lastExport.filename}`}
                </p>
              )}

              <div className={activePrintSheet ? 'no-print-when-sheet' : undefined}>
                <ReviewBody review={review.data} />
              </div>

              {activePrintSheet && <ReviewPrintView review={review.data} printedAt={printedAt} />}
            </>
          )}
        </section>
      )}
    </div>
  )
}
