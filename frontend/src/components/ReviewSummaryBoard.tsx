import { useEffect, useMemo, useState } from 'react'
import { ApiError } from '../api/client'
import {
  REVIEW_SUMMARY_BANNER_TEXT,
  fetchReviewSummary,
  fetchReviewSummaryMarkdown,
  isReviewGapChecklistExportPackage,
  useReviewSummary,
  type ReviewGapChecklistExportPackage,
  type ReviewOpenGapChecklistItem,
  type ReviewSummaryMarkdownExport,
} from '../api/hooks'

export interface ReviewSummaryFilterSync {
  studyIds: string[]
  siteId?: string
  hasEvidenceGap?: 'all' | 'true' | 'false'
  evidenceGapCode?: string | null
}

export interface ReviewSummaryBoardProps {
  embedded?: boolean
  initialStudyId?: string
  syncedGapCode?: string | null
  onSelectSubject?: (subjectId: string) => void
  onSyncFilter?: (filter: ReviewSummaryFilterSync) => void
  onSummaryExported?: (result: {
    filename: string
    payload: ReviewGapChecklistExportPackage
  }) => void
  onSummaryMarkdownExported?: (result: {
    filename: string
    payload: ReviewSummaryMarkdownExport
  }) => void
}

function formatSummaryError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.body) {
      try {
        const parsed = JSON.parse(error.body) as { code?: string; message?: string }
        const message =
          typeof parsed.message === 'string'
          && parsed.message.trim().length > 0
          && !parsed.message.includes('未记录')
            ? parsed.message.trim()
            : fallback
        if (typeof parsed.code === 'string' && parsed.code.trim().length > 0) {
          return `${message}（${parsed.code}）`
        }
        return message
      } catch {
        // fall through to HTTP status formatting
      }
    }
    if (error.status > 0) {
      return `${fallback}（HTTP_${error.status}）`
    }
  }
  return fallback
}

function downloadBlob(filename: string, blob: Blob): void {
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

function downloadChecklistJson(filename: string, payload: ReviewGapChecklistExportPackage): void {
  const jsonText = JSON.stringify(payload, null, 2)
  downloadBlob(filename, new Blob([jsonText], { type: 'application/json;charset=utf-8' }))
}

function downloadChecklistMarkdown(filename: string, markdown: string): void {
  downloadBlob(filename, new Blob([markdown], { type: 'text/markdown; charset=utf-8' }))
}

function isTraceableChecklistItem(item: ReviewOpenGapChecklistItem): boolean {
  return (
    item.traceable === true
    && typeof item.configVersion === 'string'
    && item.configVersion.length > 0
    && typeof item.unit === 'string'
    && item.unit.length > 0
    && typeof item.warningThreshold === 'number'
    && typeof item.actionThreshold === 'number'
  )
}

export default function ReviewSummaryBoard({
  embedded = false,
  initialStudyId = '',
  syncedGapCode,
  onSelectSubject,
  onSyncFilter,
  onSummaryExported,
  onSummaryMarkdownExported,
}: ReviewSummaryBoardProps = {}) {
  const [selectedStudy, setSelectedStudy] = useState<string>(initialStudyId)
  const [knownStudies, setKnownStudies] = useState<string[]>([])
  const [activeGapCode, setActiveGapCode] = useState<string | null>(syncedGapCode ?? null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [lastExport, setLastExport] = useState<{
    filename: string
    exportedAt: string
    studyScope: string
    kind: 'json' | 'markdown'
  } | null>(null)

  const summaryQuery = useReviewSummary(selectedStudy ? selectedStudy : null)
  const envelope = summaryQuery.data
  const summary = envelope?.data ?? null

  useEffect(() => {
    if (syncedGapCode !== undefined) {
      setActiveGapCode(syncedGapCode)
    }
  }, [syncedGapCode])

  useEffect(() => {
    if (summary && summary.availableStudies.length > 0) {
      setKnownStudies(summary.availableStudies)
    }
  }, [summary])

  const studyOptions = useMemo(() => {
    const merged = new Set<string>(knownStudies)
    if (summary) {
      for (const id of summary.availableStudies) {
        merged.add(id)
      }
    }
    if (selectedStudy && !merged.has(selectedStudy)) {
      merged.add(selectedStudy)
    }
    return Array.from(merged).sort()
  }, [knownStudies, selectedStudy, summary])

  const visibleChecklist = useMemo(() => {
    if (!summary) return []
    if (!activeGapCode) return summary.openGapChecklist
    return summary.openGapChecklist.filter((item) => item.evidenceGapCodes.includes(activeGapCode))
  }, [activeGapCode, summary])

  async function handleExportChecklist() {
    setExporting(true)
    setExportError(null)
    try {
      const fresh = await fetchReviewSummary(selectedStudy ? selectedStudy : null)
      const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      const exportPayload: ReviewGapChecklistExportPackage = {
        ...fresh.data,
        exportedAt,
      }
      if (!isReviewGapChecklistExportPackage(exportPayload)) {
        throw new Error('review gap checklist export contract mismatch')
      }
      const rawScope = exportPayload.studyFilter ?? 'ALL'
      const safeScope = rawScope.replace(/[^A-Za-z0-9._-]/g, '_')
      const filename = `rbm-synthetic-review-gap-checklist-${safeScope}.json`
      downloadChecklistJson(filename, exportPayload)
      setLastExport({
        filename,
        exportedAt,
        studyScope: rawScope,
        kind: 'json',
      })
      onSummaryExported?.({ filename, payload: exportPayload })
    } catch (err) {
      setLastExport(null)
      setExportError(
        formatSummaryError(err, '无法导出研究级证据缺口清单 JSON，未生成本地文件且未静默回退。'),
      )
    } finally {
      setExporting(false)
    }
  }

  async function handleExportMarkdown() {
    setExporting(true)
    setExportError(null)
    try {
      const exported = await fetchReviewSummaryMarkdown(selectedStudy ? selectedStudy : null)
      downloadChecklistMarkdown(exported.filename, exported.markdown)
      setLastExport({
        filename: exported.filename,
        exportedAt: exported.exportedAt,
        studyScope: exported.studyFilter,
        kind: 'markdown',
      })
      onSummaryMarkdownExported?.({ filename: exported.filename, payload: exported })
    } catch (err) {
      setLastExport(null)
      setExportError(
        formatSummaryError(err, '无法导出研究级证据缺口清单 Markdown，未生成本地文件且未静默回退。'),
      )
    } finally {
      setExporting(false)
    }
  }

  function handleStudyChange(nextStudy: string) {
    const hadGapFilter = activeGapCode !== null
    setSelectedStudy(nextStudy)
    setActiveGapCode(null)
    setExportError(null)
    if (hadGapFilter) {
      onSyncFilter?.({
        studyIds: nextStudy ? [nextStudy] : [],
        hasEvidenceGap: 'all',
        evidenceGapCode: null,
      })
    }
  }

  function handleClearGapCategory() {
    setActiveGapCode(null)
    onSyncFilter?.({
      studyIds: selectedStudy ? [selectedStudy] : [],
      hasEvidenceGap: 'all',
      evidenceGapCode: null,
    })
  }

  function handleSelectGapCategory(code: string) {
    const nextCode = activeGapCode === code ? null : code
    setActiveGapCode(nextCode)
    onSyncFilter?.({
      studyIds: selectedStudy ? [selectedStudy] : [],
      hasEvidenceGap: nextCode ? 'true' : 'all',
      evidenceGapCode: nextCode,
    })
  }

  const errorRole = embedded ? 'region' : 'alert'

  return (
    <section
      aria-label="研究级合成复盘汇总看板与未闭环 RCA 证据缺口清单"
      data-testid="review-summary-board"
      className="card mb-8 no-print"
    >
      <div
        data-testid="review-summary-synthetic-banner"
        className="mb-4 p-3 rounded-lg border"
        style={{
          background: '#FFFBEB',
          borderColor: '#F59E0B',
          color: '#92400E',
        }}
      >
        <p className="font-semibold text-small">{REVIEW_SUMMARY_BANNER_TEXT}</p>
        <p className="text-small mt-1">
          {summary?.watermark ?? '完全合成复盘汇总演示 · 不含自动根因推断或中心质量评分排名 · 只读不写回任何阈值或状态'}
        </p>
        {envelope?.fallbackActive && (
          <p
            data-testid="review-summary-offline-badge"
            className="text-small font-medium mt-1"
          >
            离线静态合成演示模式（VITE_RBQM_STATIC_FALLBACK=1 · fallbackActive）
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-end justify-between gap-4 mb-5">
        <div>
          <h3 className="text-h3">研究级合成复盘汇总与未闭环 RCA 证据缺口清单</h3>
          <p className="text-small mt-1">
            聚合口径与单条复盘只读判定保持一致；不可打开记录单独列出提示，不计入可打开复盘或四栏缺口分母。
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor="review-summary-study-select" className="text-small block mb-1">
              汇总研究范围
            </label>
            <select
              id="review-summary-study-select"
              aria-label="汇总研究范围"
              value={selectedStudy}
              onChange={(event) => handleStudyChange(event.target.value)}
              className="px-3 py-2 rounded-lg border text-small"
              style={{ borderColor: 'var(--color-border-medium)' }}
            >
              <option value="">全部 SYN-* 合成研究</option>
              {studyOptions.map((studyId) => (
                <option key={studyId} value={studyId}>
                  {studyId}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="btn-secondary"
            onClick={() => void summaryQuery.refetch()}
          >
            刷新汇总
          </button>

          <button
            type="button"
            className="btn-primary"
            disabled={exporting || summaryQuery.isLoading || summaryQuery.isError || !summary}
            onClick={() => void handleExportChecklist()}
          >
            导出研究级证据缺口清单 JSON
          </button>

          <button
            type="button"
            className="btn-secondary"
            disabled={exporting || summaryQuery.isLoading || summaryQuery.isError || !summary}
            onClick={() => void handleExportMarkdown()}
          >
            导出缺口清单 Markdown
          </button>
        </div>
      </div>

      {exportError && (
        <div
          role={errorRole}
          aria-label="证据缺口清单导出错误提示"
          data-testid="review-summary-export-error"
          data-review-summary-export-error="true"
          className="text-red-600 text-small mb-4 p-3 rounded-lg border border-red-200 bg-red-50"
        >
          {exportError}
        </div>
      )}

      {lastExport && (
        <p
          data-testid="review-summary-exported"
          data-summary-export-filename={lastExport.filename}
          className="text-small mb-4"
        >
          {lastExport.kind === 'markdown'
            ? `已导出缺口清单 Markdown：${lastExport.filename}（范围：${lastExport.studyScope}）`
            : `已导出研究级证据缺口清单：${lastExport.filename}（范围：${lastExport.studyScope}）`}
        </p>
      )}

      {summaryQuery.isLoading && (
        <p data-testid="review-summary-loading" className="text-small text-slate-500">
          正在加载研究级复盘汇总…
        </p>
      )}

      {summaryQuery.isError && (
        <div
          role={errorRole}
          aria-label="研究级复盘汇总错误提示"
          data-testid="review-summary-error"
          data-review-summary-error="true"
          className="text-red-600 text-small p-3 rounded-lg border border-red-200 bg-red-50"
        >
          {formatSummaryError(
            summaryQuery.error,
            '无法加载研究级合成复盘汇总，未静默回退至本地静态数据。',
          )}
        </div>
      )}

      {!summaryQuery.isLoading && !summaryQuery.isError && summary && (
        <div className="flex flex-col gap-6">
          <div
            aria-label="复盘汇总核心指标卡片"
            className="grid gap-3 grid-cols-1 sm:grid-cols-2 lg:grid-cols-5"
          >
            {[
              {
                key: 'openableCount',
                label: '可打开复盘总数',
                value: summary.totals.openableCount,
                sub: '完备 + 待补齐缺口',
              },
              {
                key: 'completeEvidenceCount',
                label: '四栏完备（0 缺口）',
                value: summary.totals.completeEvidenceCount,
                sub: '四栏证据均已齐备',
              },
              {
                key: 'withEvidenceGapsCount',
                label: '待补齐证据缺口主体',
                value: summary.totals.withEvidenceGapsCount,
                sub: '进入未闭环缺口清单',
              },
              {
                key: 'untraceableThresholdCount',
                label: '历史阈值无法溯源',
                value: summary.totals.untraceableThresholdCount,
                sub: '零回退借用其他阈值',
              },
              {
                key: 'unopenableCount',
                label: '不可打开记录单独提示',
                value: summary.totals.unopenableCount,
                sub: '不混入缺口分母',
              },
            ].map((card) => (
              <div
                key={card.key}
                data-testid={`summary-card-${card.key}`}
                data-summary-metric={card.key}
                data-metric-value={String(card.value)}
                className="card-minimal"
              >
                <p className="text-small text-slate-600 mb-1">{card.label}</p>
                <p className="text-h2 font-bold mb-1">{card.value}</p>
                <p className="text-small text-slate-500">{card.sub}</p>
              </div>
            ))}
          </div>

          <div className="grid gap-6 grid-cols-1 xl:grid-cols-2">
            <section aria-label="RCA 证据缺口分布统计" className="card-minimal">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <h4 className="text-h3">各类 RCA 证据缺口分布统计</h4>
                  <p className="text-small text-slate-500 mt-0.5">
                    固定 6 类缺口口径；点击缺口类别可筛选下方未闭环清单。
                  </p>
                </div>
                {activeGapCode && (
                  <button
                    type="button"
                    className="btn-secondary text-small"
                    onClick={handleClearGapCategory}
                  >
                    显示全部未闭环缺口
                  </button>
                )}
              </div>

              <div className="flex flex-col gap-2">
                {summary.gapDistribution.map((dist) => {
                  const isSelected = activeGapCode === dist.code
                  return (
                    <div
                      key={dist.code}
                      data-gap-dist-code={dist.code}
                      data-gap-dist-count={String(dist.subjectCount)}
                      className="p-2.5 rounded border flex flex-col gap-1.5"
                      style={{
                        borderColor: isSelected ? 'var(--color-brand)' : 'var(--color-border)',
                        background: isSelected ? '#EFF6FF' : '#FFFFFF',
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-small font-medium">
                          {dist.label}（{dist.subjectCount} 条）
                        </span>
                        <button
                          type="button"
                          className="btn-secondary text-small"
                          onClick={() => handleSelectGapCategory(dist.code)}
                        >
                          按缺口筛选 {dist.label}
                        </button>
                      </div>
                      {dist.subjectIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {dist.subjectIds.map((subjectId) => (
                            <button
                              key={subjectId}
                              type="button"
                              className="px-2 py-0.5 rounded border text-small bg-slate-50 hover:bg-slate-100"
                              style={{ borderColor: 'var(--color-border-medium)' }}
                              onClick={() => onSelectSubject?.(subjectId)}
                            >
                              缺口主体穿透 {subjectId}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>

            <section aria-label="按中心与研究级客观计数表" className="card-minimal overflow-x-auto">
              <div className="mb-3">
                <h4 className="text-h3">按中心 / 研究级客观计数分布</h4>
                <p className="text-small text-slate-500 mt-0.5">
                  纯客观条数统计（siteScoringDisabled=true · 不含任何中心质量评分、排名名次或优劣等级）。
                </p>
              </div>

              {summary.siteBreakdown.length === 0 ? (
                <p className="text-small">当前研究范围无合成记录。</p>
              ) : (
                <table className="w-full text-small border-collapse">
                  <thead>
                    <tr className="border-b text-left" style={{ borderColor: 'var(--color-border)' }}>
                      <th className="py-2 pr-2">研究号</th>
                      <th className="py-2 pr-2">范围</th>
                      <th className="py-2 pr-2">可打开</th>
                      <th className="py-2 pr-2">完备(0缺口)</th>
                      <th className="py-2 pr-2">有缺口</th>
                      <th className="py-2 pr-2">不可溯源</th>
                      <th className="py-2 pr-2">不可打开</th>
                      <th className="py-2">联动</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.siteBreakdown.map((row) => {
                      const rowKey = `${row.studyId}-${row.siteId ?? 'STUDY_LEVEL'}`
                      return (
                        <tr
                          key={rowKey}
                          data-site-breakdown-row={rowKey}
                          className="border-b"
                          style={{ borderColor: 'var(--color-border)' }}
                        >
                          <td className="py-2 pr-2 font-mono">{row.studyId}</td>
                          <td className="py-2 pr-2">{row.scopeLabel}</td>
                          <td className="py-2 pr-2">{row.openableCount}</td>
                          <td className="py-2 pr-2">{row.completeEvidenceCount}</td>
                          <td className="py-2 pr-2">{row.withEvidenceGapsCount}</td>
                          <td className="py-2 pr-2">{row.untraceableThresholdCount}</td>
                          <td className="py-2 pr-2">{row.unopenableCount}</td>
                          <td className="py-2">
                            {row.openableCount > 0 && row.siteId !== null ? (
                              <button
                                type="button"
                                className="btn-secondary text-small"
                                onClick={() =>
                                  onSyncFilter?.({
                                    studyIds: [row.studyId],
                                    siteId: row.siteId ?? undefined,
                                    hasEvidenceGap: 'all',
                                    evidenceGapCode: null,
                                  })
                                }
                              >
                                联动筛选范围 {row.studyId} {row.siteId}
                              </button>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </section>
          </div>

          <section aria-label="未闭环 RCA 证据缺口清单" className="card-minimal">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h4 className="text-h3">
                  未闭环 RCA 证据缺口清单（{visibleChecklist.length} 条）
                </h4>
                <p className="text-small text-slate-500 mt-0.5">
                  仅含可打开且存在至少 1 项证据缺口的合成主体；点击「穿透核查」直接打开单条四栏只读复盘详情。
                </p>
              </div>
              <span className="text-small text-slate-500 font-mono">
                范围：{summary.studyFilter ?? 'ALL (SYN-*)'} · 汇总时间：{summary.generatedAt}
              </span>
            </div>

            {visibleChecklist.length === 0 ? (
              <p className="text-small">当前筛选条件下无待补齐证据缺口的可打开主体。</p>
            ) : (
              <div className="flex flex-col gap-3">
                {visibleChecklist.map((item) => {
                  const traceable = isTraceableChecklistItem(item)
                  return (
                    <article
                      key={item.subjectId}
                      data-gap-checklist-row={item.subjectId}
                      data-traceable={traceable ? 'true' : 'false'}
                      data-subject-kind={item.subjectKind}
                      className="p-3 rounded-lg border flex flex-wrap items-start justify-between gap-4"
                      style={{ borderColor: 'var(--color-border)' }}
                    >
                      <div className="flex-1 min-w-[260px]">
                        <p className="text-small font-semibold mb-1">
                          {item.subjectId} · {item.subjectKind === 'candidate' ? '研究级候选' : '合成风险'} · {item.studyId} · {item.siteId ?? '全研究'}
                        </p>
                        <p className="text-small mb-1">
                          指标：{item.metric ?? '—'} · 绑定历史阈值：
                          {traceable
                            ? `版本 ${item.configVersion}（预警 ${item.warningThreshold} / 行动 ${item.actionThreshold} ${item.unit}）`
                            : '无法溯源'}
                        </p>
                        <p className="text-small mb-1.5">
                          候选状态：{item.candidateStatus} · 人的决定：{item.humanDecision} · 缺口数：{item.gapCount} 项
                        </p>
                        <ul className="text-small list-disc pl-5 text-slate-700">
                          {item.evidenceGaps.map((gap) => (
                            <li key={gap.code}>{gap.label}</li>
                          ))}
                        </ul>
                      </div>

                      <div className="flex items-center">
                        <button
                          type="button"
                          className="btn-primary"
                          onClick={() => onSelectSubject?.(item.subjectId)}
                        >
                          穿透核查 {item.subjectId}
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>

          <section aria-label="不可打开记录单独提示" className="card-minimal">
            <h4 className="text-h3 mb-1">
              不可打开记录单独提示（{summary.unopenableItems.length} 条）
            </h4>
            <p className="text-small text-slate-500 mb-3">
              以下合成记录缺少越界次数或生成时间，仅作只读隔离提示，不计入可打开复盘总数与缺口统计分母，亦不触发单条详情渲染。
            </p>
            {summary.unopenableItems.length === 0 ? (
              <p className="text-small">当前研究范围无不可打开记录。</p>
            ) : (
              <div className="flex flex-col gap-2">
                {summary.unopenableItems.map((item) => (
                  <div
                    key={item.subjectId}
                    data-unopenable-item={item.subjectId}
                    data-openable="false"
                    className="p-2.5 rounded border text-small flex flex-wrap items-center justify-between gap-2 bg-slate-50"
                    style={{ borderColor: 'var(--color-border)' }}
                  >
                    <span>
                      <strong>{item.subjectId}</strong> · {item.studyId} · {item.siteId ?? '全研究'} · 指标 {item.metric ?? '—'}
                    </span>
                    <span className="text-slate-600">
                      {item.reasonLabel}（{item.reasonCode}）
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </section>
  )
}
