import { useEffect, useState } from 'react'
import { ApiError } from '../api/client'
import {
  CTQ_PLAN_ARCHIVE_WATERMARK,
  archiveJsonFilename,
  archiveMarkdownFilename,
  fetchCtqPlanArchive,
  type CtqPlanArchiveDocument,
} from './planArchive'

export interface ArchiveVersionRef {
  versionId: string
  status: string
  studyCode?: string | null
  approvalStatus?: string
}

const ARCHIVEABLE_STATUS = new Set(['approved', 'superseded', 'rolled_back'])

function isArchiveable(version: ArchiveVersionRef): boolean {
  if (version.approvalStatus && version.approvalStatus !== 'approved') return false
  return ARCHIVEABLE_STATUS.has(version.status)
}

function formatApiError(error: unknown): string {
  if (error instanceof ApiError) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      if (parsed.code) return `${parsed.code}：${parsed.message ?? ''}`.trim()
    } catch {
      return error.message
    }
    return error.message
  }
  return error instanceof Error ? error.message : '归档请求失败'
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

function lineageLabel(role: CtqPlanArchiveDocument['lineageRole']): string {
  return role === 'current' ? '当前生效' : '历史已批准'
}

export default function CtqPlanArchive({ versions }: { versions: ArchiveVersionRef[] }) {
  const archiveVersions = versions.filter(isArchiveable)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [printDoc, setPrintDoc] = useState<CtqPlanArchiveDocument | null>(null)
  const [printedKey, setPrintedKey] = useState<string | null>(null)

  useEffect(() => {
    if (!printDoc) {
      document.body.removeAttribute('data-ctq-print')
      return
    }
    document.body.setAttribute('data-ctq-print', 'true')
    return () => document.body.removeAttribute('data-ctq-print')
  }, [printDoc])

  useEffect(() => {
    if (!printDoc) return
    const key = `${printDoc.versionId}:${printDoc.exportedAt}`
    if (printedKey === key) return
    const sheet = document.querySelector('[data-ctq-archive-print="true"]')
    const source = sheet?.querySelector('pre')
    if (!(sheet instanceof HTMLElement) || !(source instanceof HTMLElement)) return
    if (sheet.getAttribute('data-version-id') !== printDoc.versionId) return
    if (sheet.getAttribute('data-exported-at') !== printDoc.exportedAt) return
    if (source.textContent !== printDoc.markdown) return
    if (!sheet.textContent?.includes(printDoc.watermark)) return
    setPrintedKey(key)
    if (typeof window.print === 'function') window.print()
  }, [printDoc, printedKey])

  async function load(version: ArchiveVersionRef): Promise<CtqPlanArchiveDocument> {
    const studyCode = version.studyCode && version.studyCode.startsWith('SYN-') ? version.studyCode : undefined
    return fetchCtqPlanArchive(version.versionId, studyCode)
  }

  async function onExportJson(version: ArchiveVersionRef) {
    setBusyId(version.versionId)
    setError(null)
    try {
      const document = await load(version)
      downloadBlob(
        archiveJsonFilename(document.versionId),
        new Blob([JSON.stringify(document, null, 2)], { type: 'application/json;charset=utf-8' }),
      )
    } catch (caught) {
      setError(formatApiError(caught))
    } finally {
      setBusyId(null)
    }
  }

  async function onExportMarkdown(version: ArchiveVersionRef) {
    setBusyId(version.versionId)
    setError(null)
    try {
      const document = await load(version)
      downloadBlob(
        archiveMarkdownFilename(document.versionId),
        new Blob([document.markdown], { type: 'text/markdown;charset=utf-8' }),
      )
    } catch (caught) {
      setError(formatApiError(caught))
    } finally {
      setBusyId(null)
    }
  }

  async function onPrint(version: ArchiveVersionRef) {
    setBusyId(version.versionId)
    setError(null)
    setPrintDoc(null)
    setPrintedKey(null)
    try {
      const document = await load(version)
      setPrintDoc(document)
    } catch (caught) {
      setPrintDoc(null)
      setError(formatApiError(caught))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="border rounded-lg p-4 flex flex-col gap-3" style={{ borderColor: 'var(--color-border)' }} aria-label="已批准监测计划归档">
      <div className="ctq-screen-only flex flex-col gap-3">
      <h2 className="text-h3">已批准监测计划归档</h2>
      <p className="text-small">{CTQ_PLAN_ARCHIVE_WATERMARK}</p>
      {archiveVersions.length === 0 ? (
        <p className="text-body">尚无已批准版本可归档</p>
      ) : archiveVersions.map((version) => (
        <div key={version.versionId} className="flex flex-col gap-2">
          <p className="text-body">
            {version.versionId} · {version.status === 'approved' ? '当前生效' : '历史已批准'} · {version.status}
            {version.studyCode ? ` · ${version.studyCode}` : ''}
          </p>
          <div className="flex flex-wrap gap-3">
            <button type="button" className="btn-secondary" disabled={busyId === version.versionId} onClick={() => onExportJson(version)}>
              导出 JSON {version.versionId}
            </button>
            <button type="button" className="btn-secondary" disabled={busyId === version.versionId} onClick={() => onExportMarkdown(version)}>
              导出 Markdown {version.versionId}
            </button>
            <button type="button" className="btn-secondary" disabled={busyId === version.versionId} onClick={() => onPrint(version)}>
              只读打印 {version.versionId}
            </button>
          </div>
        </div>
      ))}
      {error && <p className="text-body" role="alert">{error}</p>}
      </div>
      {printDoc && (
        <article
          aria-label="只读 CtQ 监测计划打印视图"
          data-ctq-archive-print="true"
          data-version-id={printDoc.versionId}
          data-exported-at={printDoc.exportedAt}
          data-study-code={printDoc.studyCode}
          data-lineage-role={printDoc.lineageRole}
          className="ctq-print-sheet card mt-2"
        >
          <div role="banner" data-print-watermark="true" className="review-print-watermark mb-4">
            <p className="font-semibold">{printDoc.watermark}</p>
            <p className="text-small mt-1">UTC 导出时间 {printDoc.exportedAt} · {lineageLabel(printDoc.lineageRole)} · {printDoc.versionId}</p>
          </div>
          <p className="text-body">研究 {printDoc.studyCode} · 批准人 {printDoc.approvedBy} · {printDoc.approvedAt}</p>
          <div className="flex flex-col gap-1 mt-3">
            {printDoc.lineage.map((item) => (
              <p key={item.versionId} className="text-small">
                谱系 {item.versionId} · {item.lineageRole} · {item.status} · {item.approvedBy}
              </p>
            ))}
          </div>
          <div className="flex flex-col gap-1 mt-3">
            {printDoc.decisions.map((item) => (
              <p key={item.candidateId} className="text-small">
                {item.candidateId} · {item.decisionLabel} · 单位 {item.unit ?? 'null'} · 预警 {item.warningThreshold ?? 'null'} · 行动 {item.actionThreshold ?? 'null'} · {item.sdPresetLabel}
              </p>
            ))}
          </div>
          <div className="flex flex-col gap-1 mt-3">
            {printDoc.approvalEvents.map((event) => (
              <p key={event.eventId} className="text-small">
                事件 {event.eventId} · {event.type} · {event.at} · {event.operator ?? 'null'} · versionId {event.versionId ?? 'null'} · previousVersionId {event.previousVersionId ?? 'null'} · fromVersionId {event.fromVersionId ?? 'null'} · toVersionId {event.toVersionId ?? 'null'} · activeVersionId {event.activeVersionId ?? 'null'} · reason {event.reason ?? 'null'}
              </p>
            ))}
          </div>
          <pre className="text-small mt-4 whitespace-pre-wrap">{printDoc.markdown}</pre>
        </article>
      )}
    </section>
  )
}
