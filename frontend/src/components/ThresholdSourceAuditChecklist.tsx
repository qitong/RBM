import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useInRouterContext, useLocation } from 'react-router-dom'
import {
  AUDIT_DIFF_CATEGORIES,
  AUDIT_DIFF_LABELS,
  auditExportFilename,
  buildAuditReviewHref,
  ctqAuditTraceLink,
  exportThresholdSourceAuditChecklist,
  exportThresholdSourceAuditMarkdown,
  parseAuditReviewQuery,
  rbqmAuditTraceLink,
  useThresholdSourceAudit,
  validateAuditReviewVersions,
  AuditQueryError,
  type AuditReviewParse,
  type AuditDiffFilter,
  type AuditSide,
  type VersionTraceLink,
} from '../thresholdSources/thresholdSourceAudit'
import { KNOWN_AUDIT_STUDIES } from '../thresholdSources/thresholdSourceAuditStatic'

function errorStatus(error: unknown): number | null {
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' && error.status > 0) {
    return error.status
  }
  return null
}

function downloadAudit(text: string, studyId: string, format: 'json' | 'markdown') {
  const blob = new Blob([text], { type: format === 'json' ? 'application/json' : 'text/markdown; charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = window.document.createElement('a')
  anchor.href = url
  anchor.download = auditExportFilename(studyId, format)
  anchor.click()
  URL.revokeObjectURL(url)
}

function TraceCell({ link, label }: { link: VersionTraceLink; label: string }) {
  const inRouter = useInRouterContext()
  if (!link.available) {
    return <td data-trace-available="false">{link.reason}</td>
  }
  const text = `${label} ${link.study} ${link.version}`
  if (inRouter) {
    return (
      <td data-trace-available="true" data-trace-study={link.study} data-trace-version={link.version} data-trace-source={link.source}>
        <Link to={link.href}>{text}</Link>
      </td>
    )
  }
  return (
    <td data-trace-available="true" data-trace-study={link.study} data-trace-version={link.version} data-trace-source={link.source}>
      <a href={link.href}>{text}</a>
    </td>
  )
}

function LimitCells({ side, versionKey }: { side: AuditSide; versionKey: 'versionId' | 'configVersion' }) {
  if (!side.present) {
    return (
      <>
        <td>缺口</td>
        <td>缺口</td>
        <td>缺口</td>
        <td>缺口</td>
      </>
    )
  }
  const version = side[versionKey]
  return (
    <>
      <td>{side.warningThreshold}</td>
      <td>{side.actionThreshold}</td>
      <td>{side.unit}</td>
      <td>{version}</td>
    </>
  )
}

export default function ThresholdSourceAuditChecklist({ initialStudyId = KNOWN_AUDIT_STUDIES[0], initialDiffCategory = 'ALL', reviewVersions }: {
  initialStudyId?: string
  initialDiffCategory?: AuditDiffFilter
  reviewVersions?: { ctq: string | null; rbqm: string | null }
} = {}) {
  const [studyId, setStudyId] = useState<string>(initialStudyId)
  const [diffCategory, setDiffCategory] = useState<AuditDiffFilter>(initialDiffCategory)
  const [exportError, setExportError] = useState<unknown>(null)
  const [copyStatus, setCopyStatus] = useState<'copied' | 'error' | null>(null)
  const query = useThresholdSourceAudit(studyId, diffCategory)
  const checklist = query.data
  const studies = checklist?.availableStudies?.length ? checklist.availableStudies : [...KNOWN_AUDIT_STUDIES]
  const counts = checklist?.summaryCounts
  const ctqVersion = checklist?.ctqSourceMeta.present ? checklist.ctqSourceMeta.versionId ?? null : null
  const rbqmVersion = checklist?.rbqmSourceMeta.present ? checklist.rbqmSourceMeta.configVersion ?? null : null

  return (
    <section
      aria-label="跨源阈值只读核对清单"
      data-study-id={studyId}
      data-diff-category={diffCategory}
      data-fallback-active={checklist ? String(checklist.fallbackActive) : undefined}
      className="bg-surface-container-high rounded-xl p-6 border border-outline-variant/50 relative z-10"
    >
      <h2 className="text-xl font-bold text-on-surface mb-2">跨源阈值只读核对清单</h2>
      <p className="text-sm text-on-surface-variant mb-4">
        完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）
      </p>
      <p className="text-sm text-on-surface mb-4">
        physicalSeparationMaintained · autoSelected false · autoReconcileDisabled · readOnly · 单位按原文字面比较
      </p>
      <div className="flex flex-wrap gap-3 mb-4">
        <label className="text-sm text-on-surface">
          合成研究
          <select
            aria-label="合成研究"
            className="ml-2 bg-surface border border-outline-variant rounded px-2 py-1"
            value={studyId}
            onChange={(event) => {
              setExportError(null)
              setCopyStatus(null)
              setStudyId(event.target.value)
            }}
          >
            {studies.map((id) => (
              <option key={id} value={id}>{id}</option>
            ))}
          </select>
        </label>
        <label className="text-sm text-on-surface">
          差异类别
          <select
            aria-label="差异类别"
            className="ml-2 bg-surface border border-outline-variant rounded px-2 py-1"
            value={diffCategory}
            onChange={(event) => {
              setExportError(null)
              setCopyStatus(null)
              setDiffCategory(event.target.value as AuditDiffFilter)
            }}
          >
            <option value="ALL">{AUDIT_DIFF_LABELS.ALL}</option>
            {AUDIT_DIFF_CATEGORIES.map((category) => (
              <option key={category} value={category}>{AUDIT_DIFF_LABELS[category]}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="px-4 py-2 rounded-lg border border-outline-variant text-sm"
          disabled={!checklist}
          onClick={() => {
            if (!checklist) return
            void (async () => {
              try {
                const href = new URL(buildAuditReviewHref(checklist), window.location.origin).href
                if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
                await navigator.clipboard.writeText(href)
                setCopyStatus('copied')
              } catch {
                setCopyStatus('error')
              }
            })()
          }}
        >
          复制清单续审链接
        </button>
        <button
          type="button"
          className="px-4 py-2 rounded-lg border border-outline-variant text-sm"
          disabled={!checklist}
          onClick={() => {
            void exportThresholdSourceAuditChecklist(studyId, diffCategory)
              .then(({ text }) => {
                setExportError(null)
                downloadAudit(text, studyId, 'json')
              })
              .catch((error: unknown) => setExportError(error))
          }}
        >
          导出跨源核对 JSON
        </button>
        <button
          type="button"
          className="px-4 py-2 rounded-lg border border-outline-variant text-sm"
          disabled={!checklist}
          onClick={() => {
            void exportThresholdSourceAuditMarkdown(studyId, diffCategory)
              .then((text) => {
                setExportError(null)
                downloadAudit(text, studyId, 'markdown')
              })
              .catch((error: unknown) => setExportError(error))
          }}
        >
          导出跨源核对 Markdown
        </button>
      </div>
      {copyStatus === 'copied' && <p role="status">续审链接已复制</p>}
      {copyStatus === 'error' && <p role="alert">续审链接复制失败</p>}
      {exportError ? (
        <p role="alert" data-export-error="true" data-audit-status={errorStatus(exportError) ?? 'network'}>
          {`跨源核对清单没有导出（${errorStatus(exportError) ?? '网络错误'}）。没有改用离线快照填上。`}
        </p>
      ) : null}
      {counts && (
        <p className="text-sm text-on-surface mb-4" data-audit-summary="true">
          {`全部 ${counts.totalItems} · 数值与单位一致 ${counts.matchedCount} · 界限数值不一致 ${counts.thresholdMismatchCount} · 单位不一致 ${counts.unitMismatchCount} · 仅 CtQ 存在 ${counts.ctqOnlyCount} · 仅 RBQM 存在 ${counts.rbqmOnlyCount} · 当前筛选 ${checklist?.filteredCount ?? 0} 条`}
        </p>
      )}
      {checklist && reviewVersions && studyId === initialStudyId && ctqVersion !== reviewVersions.ctq && (
        <p role="status" data-source-version-change="ctq">
          {`CtQ 来源版本已变化：链接记录 ${reviewVersions.ctq ?? '缺失'}，当前 ${ctqVersion ?? '缺失'}。`}
        </p>
      )}
      {checklist && reviewVersions && studyId === initialStudyId && rbqmVersion !== reviewVersions.rbqm && (
        <p role="status" data-source-version-change="rbqm">
          {`RBQM 来源版本已变化：链接记录 ${reviewVersions.rbqm ?? '缺失'}，当前 ${rbqmVersion ?? '缺失'}。`}
        </p>
      )}
      {query.isLoading && <p className="text-sm text-on-surface">正在读取跨源核对清单</p>}
      {query.isError && (
        <p role="alert" data-audit-error="true" data-audit-status={errorStatus(query.error) ?? 'network'}>
          {`跨源核对清单没有读到（${errorStatus(query.error) ?? '网络错误'}）。没有改用默认滑块，也没有用另一套存储填上。`}
        </p>
      )}
      {checklist && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-on-surface">
            <thead>
              <tr>
                <th className="text-left py-2">指标</th>
                <th className="text-left py-2">差异类别</th>
                <th className="text-left py-2">CtQ 预警界限</th>
                <th className="text-left py-2">CtQ 行动界限</th>
                <th className="text-left py-2">CtQ 单位</th>
                <th className="text-left py-2">CtQ 版本</th>
                <th className="text-left py-2">RBQM 预警界限</th>
                <th className="text-left py-2">RBQM 行动界限</th>
                <th className="text-left py-2">RBQM 单位</th>
                <th className="text-left py-2">RBQM 版本</th>
                <th className="text-left py-2">CtQ 版本追溯</th>
                <th className="text-left py-2">RBQM 版本追溯</th>
              </tr>
            </thead>
            <tbody>
              {checklist.items.map((item) => (
                <tr key={item.canonicalKey} data-canonical-key={item.canonicalKey} data-diff-category={item.diffCategory}>
                  <td>{item.indicator}</td>
                  <td>{item.diffLabel}</td>
                  <LimitCells side={item.ctq} versionKey="versionId" />
                  <LimitCells side={item.rbqm} versionKey="configVersion" />
                  <TraceCell link={ctqAuditTraceLink(checklist.studyId, item.ctq)} label="追溯 CtQ" />
                  <TraceCell link={rbqmAuditTraceLink(checklist.studyId, item.rbqm)} label="追溯 RBQM" />
                </tr>
              ))}
            </tbody>
          </table>
          {checklist.items.length === 0 && <p className="text-sm text-on-surface mt-3">当前筛选没有核对项</p>}
        </div>
      )}
    </section>
  )
}

export function ThresholdSourceAuditReviewPage() {
  const { search } = useLocation()
  const parsed = parseAuditReviewQuery(search)
  if (parsed.kind === 'reject') {
    return (
      <section aria-label="跨源阈值续审链接" data-audit-review="reject">
        <p role="alert">{`${parsed.code}：${parsed.message}没有改用默认研究。`}</p>
      </section>
    )
  }
  return <ValidatedAuditReview key={search} review={parsed} />
}

function ValidatedAuditReview({ review }: { review: Extract<AuditReviewParse, { kind: 'ok' }> }) {
  const validation = useQuery({
    queryKey: ['audit-review-version-validation', review.studyId, review.ctq, review.rbqm],
    queryFn: async () => {
      await validateAuditReviewVersions(review)
      return true
    },
    retry: false,
  })
  if (validation.isPending) return <p role="status">正在核对清单链接中的来源版本</p>
  if (validation.isError) {
    const code = validation.error instanceof AuditQueryError ? validation.error.code : 'SOURCE_VERSION_LOOKUP_FAILED'
    return (
      <section aria-label="跨源阈值续审链接" data-audit-review="reject">
        <p role="alert">{`${code}：来源版本核对失败，已拒绝请求。没有改用默认研究。`}</p>
      </section>
    )
  }
  return <ThresholdSourceAuditChecklist initialStudyId={review.studyId} initialDiffCategory={review.diffCategory} reviewVersions={{ ctq: review.ctq, rbqm: review.rbqm }} />
}
