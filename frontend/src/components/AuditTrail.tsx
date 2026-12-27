import { useEffect, useMemo, useRef, useState } from 'react'
import { Shield, Download, ChevronDown, ChevronRight, Filter, Database, AlertCircle, RotateCcw } from 'lucide-react'
import {
  COMBINED_AUDIT_ACTIONS,
  NON_PART11_NOTICE,
  fetchCombinedAuditJsonExport,
  fetchCombinedAuditMarkdownExport,
  formatCombinedAuditError,
  triggerArchiveDownload,
  useCombinedAudit,
  type AuditSourceStore,
  type AuditSourceStoreFilter,
  type CombinedAuditEvent,
  type CombinedAuditFilters,
  type CombinedAuditJsonExport,
  type CombinedAuditMarkdownExport,
} from '../api/hooks'
import SyntheticNote from '../rbqm/SyntheticNote'
import { STATIC_COMBINED_AUDIT_NOTICE } from '../rbqm/combinedAudit'

const ACTION_META: Record<string, { label: string; bg: string; color: string }> = {
  UPDATE_THRESHOLD:    { label: '阈值变更',   bg: '#FEF3C7', color: '#92400E' },
  RISK_DETECTED:       { label: '风险触发',   bg: '#FEF2F2', color: '#991B1B' },
  STATE_TRANSITION:    { label: '状态跃迁',   bg: '#F8FAFC', color: '#334155' },
  CREATE_TASK:         { label: '工单创建',   bg: '#EFF6FF', color: '#1E40AF' },
  RESOLVE_TASK:        { label: '工单完结',   bg: '#F0FDF4', color: '#166534' },
  CLOSE_ALERT:         { label: '预警关闭',   bg: '#ECFDF5', color: '#065F46' },
  CANDIDATE_RECORDED:  { label: '候选记录',   bg: '#FFF7ED', color: '#9A3412' },
  CANDIDATE_CONFIRMED: { label: '候选确认',   bg: '#F0FDFA', color: '#115E59' },
  extract:             { label: 'CtQ 提取',   bg: '#EEF2FF', color: '#3730A3' },
  approve:             { label: 'CtQ 批准',   bg: '#ECFDF5', color: '#065F46' },
  reject:              { label: 'CtQ 驳回',   bg: '#FEF2F2', color: '#991B1B' },
  rollback:            { label: 'CtQ 回滚',   bg: '#FEF3C7', color: '#92400E' },
}

const STORE_BADGE: Record<AuditSourceStore, { label: string; bg: string; color: string; border: string }> = {
  rbqm: { label: 'RBQM 风险库', bg: '#EFF6FF', color: '#1D4ED8', border: '#BFDBFE' },
  ctq:  { label: 'CtQ 监测计划', bg: '#F5F3FF', color: '#6D28D9', border: '#DDD6FE' },
}

function SourceStoreBadge({ store, label }: { store: AuditSourceStore; label: string }) {
  const style = STORE_BADGE[store]
  return (
    <span
      data-source-store={store}
      style={{
        background: style.bg,
        color: style.color,
        border: `1px solid ${style.border}`,
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontFamily: 'SF Mono, Menlo, monospace',
        fontWeight: 600,
        whiteSpace: 'nowrap',
        display: 'inline-block',
      }}
    >
      {label || style.label}
    </span>
  )
}

function ActionBadge({ action }: { action: string }) {
  const meta = ACTION_META[action] ?? { label: action, bg: '#F1F5F9', color: '#334155' }
  return (
    <span
      style={{
        background: meta.bg,
        color: meta.color,
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontFamily: 'SF Mono, Menlo, monospace',
        fontWeight: 600,
        whiteSpace: 'nowrap',
      }}
    >
      {meta.label}
    </span>
  )
}

function JsonBlock({ title, payload }: { title: string; payload: Record<string, unknown> }) {
  return (
    <div style={{ flex: '1 1 260px', minWidth: 0 }}>
      <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '4px', fontFamily: 'SF Mono, Menlo, monospace' }}>
        {title}
      </div>
      <pre
        style={{
          margin: 0,
          padding: '8px 10px',
          background: '#FFFFFF',
          border: '1px solid var(--color-border)',
          borderRadius: '6px',
          fontSize: '11px',
          fontFamily: 'SF Mono, Menlo, monospace',
          overflowX: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          color: 'var(--color-text-primary)',
        }}
      >
        {JSON.stringify(payload, null, 2)}
      </pre>
    </div>
  )
}

function DetailsPanel({ event }: { event: CombinedAuditEvent }) {
  const provenanceRows: Array<[string, string | null]> = [
    ['sourceStore', event.sourceStore],
    ['rawEventType', event.rawEventType],
    ['actorRole', event.actorRole],
    ['versionId', event.versionId],
    ['configVersion', event.configVersion],
    ['inputBatchHash', event.inputBatchHash],
    ['sourceHash', event.sourceHash],
  ]

  return (
    <div
      data-audit-details={event.eventId}
      style={{
        background: '#F8FAFB',
        border: '1px solid var(--color-border)',
        borderRadius: '6px',
        padding: '12px 14px',
        marginTop: '8px',
        fontSize: '12px',
      }}
    >
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '6px 16px', marginBottom: '10px', fontFamily: 'SF Mono, Menlo, monospace', fontSize: '11px' }}>
        {provenanceRows.map(([key, value]) => (
          <div key={key} style={{ display: 'flex', gap: '8px', minWidth: 0 }}>
            <span style={{ color: 'var(--color-text-secondary)', flexShrink: 0 }}>{key}:</span>
            <span style={{ color: 'var(--color-text-primary)', wordBreak: 'break-all' }}>{value ?? 'null'}</span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
        <JsonBlock title="before" payload={event.before} />
        <JsonBlock title="after" payload={event.after} />
        <JsonBlock title="details" payload={event.details} />
      </div>
    </div>
  )
}

function EventRow({ event }: { event: CombinedAuditEvent }) {
  const [open, setOpen] = useState(false)
  const entityDisplay =
    event.versionId && event.versionId !== event.entityId
      ? `${event.entityId} / ${event.versionId}`
      : event.entityId

  return (
    <>
      <tr
        onClick={() => setOpen((prev) => !prev)}
        data-audit-row={event.eventId}
        data-audit-store={event.sourceStore}
        style={{ cursor: 'pointer', borderBottom: open ? 'none' : '1px solid var(--color-border)' }}
        className="audit-row"
      >
        <td style={{ padding: '10px 12px', fontFamily: 'SF Mono, Menlo, monospace', fontSize: '11px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
          {event.timestamp}
        </td>
        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
          <SourceStoreBadge store={event.sourceStore} label={event.sourceStoreLabel} />
        </td>
        <td style={{ padding: '10px 12px', fontSize: '11px', fontFamily: 'SF Mono, Menlo, monospace', color: 'var(--color-text-primary)', whiteSpace: 'nowrap' }}>
          {event.studyId}
        </td>
        <td style={{ padding: '10px 12px', fontSize: '11px', fontFamily: 'SF Mono, Menlo, monospace', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
          {event.eventId}
        </td>
        <td style={{ padding: '10px 12px', fontSize: '11px', fontFamily: 'SF Mono, Menlo, monospace', color: 'var(--color-text-primary)', whiteSpace: 'nowrap' }}>
          {entityDisplay}
        </td>
        <td style={{ padding: '10px 12px', fontSize: '13px', fontWeight: 500, whiteSpace: 'nowrap' }}>
          {event.actorName}
        </td>
        <td style={{ padding: '10px 12px', whiteSpace: 'nowrap' }}>
          <ActionBadge action={event.action} />
        </td>
        <td style={{ padding: '10px 12px', fontSize: '13px', color: 'var(--color-text-primary)' }}>
          {event.description}
        </td>
        <td style={{ padding: '10px 12px', textAlign: 'center', color: 'var(--color-text-secondary)' }}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </td>
      </tr>
      {open && (
        <tr style={{ borderBottom: '1px solid var(--color-border)', background: '#FAFAFA' }}>
          <td colSpan={9} style={{ padding: '0 12px 12px 24px' }}>
            <DetailsPanel event={event} />
          </td>
        </tr>
      )}
    </>
  )
}

export interface AuditTrailProps {
  onJsonExported?: (item: { filename: string; payload: CombinedAuditJsonExport }) => void
  onMarkdownExported?: (item: CombinedAuditMarkdownExport) => void
}

export default function AuditTrail({ onJsonExported, onMarkdownExported }: AuditTrailProps = {}) {
  const [studyFilter, setStudyFilter] = useState<string>('ALL')
  const [sourceStoreFilter, setSourceStoreFilter] = useState<AuditSourceStoreFilter>('all')
  const [actionFilter, setActionFilter] = useState<string>('ALL')
  const [entityInput, setEntityInput] = useState<string>('')
  const [keyword, setKeyword] = useState<string>('')
  const [knownStudies, setKnownStudies] = useState<string[]>([])
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false)
  const [exportBusy, setExportBusy] = useState<'json' | 'markdown' | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exportSuccess, setExportSuccess] = useState<string | null>(null)
  const exportRequestTokenRef = useRef(0)

  const trimmedEntity = entityInput.trim()

  const activeFilters = useMemo<CombinedAuditFilters>(() => ({
    studyId: studyFilter === 'ALL' ? null : studyFilter,
    sourceStore: sourceStoreFilter,
    action: actionFilter === 'ALL' ? null : actionFilter,
    entityId: trimmedEntity || null,
  }), [studyFilter, sourceStoreFilter, actionFilter, trimmedEntity])

  const q = useCombinedAudit(activeFilters)

  // Invalidate any in-flight export whenever active filters change so stale downloads/errors are discarded.
  useEffect(() => {
    exportRequestTokenRef.current += 1
    setExportBusy(null)
    setExportError(null)
    setExportSuccess(null)
  }, [studyFilter, sourceStoreFilter, actionFilter, trimmedEntity])

  // Invalidate any in-flight export on component unmount.
  useEffect(() => {
    return () => {
      exportRequestTokenRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (!q.data) return
    setHasLoadedOnce(true)
    const studies = q.data.availableStudies
    if (studies && studies.length > 0) {
      setKnownStudies((prev) => Array.from(new Set([...prev, ...studies])).sort())
    }
  }, [q.data])

  const studyOptions = useMemo(() => {
    const merged = new Set([...knownStudies, ...(q.data?.availableStudies ?? [])])
    return Array.from(merged).sort()
  }, [knownStudies, q.data?.availableStudies])

  const visibleEvents = useMemo(() => {
    const events = q.data?.events ?? []
    const needle = keyword.trim().toLowerCase()
    if (!needle) return events
    return events.filter((item) => (
      item.description.toLowerCase().includes(needle)
      || item.eventId.toLowerCase().includes(needle)
      || item.entityId.toLowerCase().includes(needle)
      || (item.versionId ?? '').toLowerCase().includes(needle)
      || item.actorName.toLowerCase().includes(needle)
      || item.studyId.toLowerCase().includes(needle)
    ))
  }, [q.data?.events, keyword])

  async function handleExportJson() {
    const token = ++exportRequestTokenRef.current
    const requestFilters = { ...activeFilters }
    setExportBusy('json')
    setExportError(null)
    setExportSuccess(null)
    try {
      const payload = await fetchCombinedAuditJsonExport(requestFilters)
      if (exportRequestTokenRef.current !== token) return
      const content = JSON.stringify(payload, null, 2)
      triggerArchiveDownload(payload.filename, content, 'application/json;charset=utf-8')
      onJsonExported?.({ filename: payload.filename, payload })
      setExportSuccess(`已导出 JSON 归档：${payload.filename}`)
    } catch (error) {
      if (exportRequestTokenRef.current !== token) return
      setExportError(`JSON 归档导出失败：${formatCombinedAuditError(error)}`)
    } finally {
      if (exportRequestTokenRef.current === token) {
        setExportBusy(null)
      }
    }
  }

  async function handleExportMarkdown() {
    const token = ++exportRequestTokenRef.current
    const requestFilters = { ...activeFilters }
    setExportBusy('markdown')
    setExportError(null)
    setExportSuccess(null)
    try {
      const exported = await fetchCombinedAuditMarkdownExport(requestFilters)
      if (exportRequestTokenRef.current !== token) return
      triggerArchiveDownload(exported.filename, exported.markdown, 'text/markdown;charset=utf-8')
      onMarkdownExported?.(exported)
      setExportSuccess(`已导出 Markdown 归档：${exported.filename}`)
    } catch (error) {
      if (exportRequestTokenRef.current !== token) return
      setExportError(`Markdown 归档导出失败：${formatCombinedAuditError(error)}`)
    } finally {
      if (exportRequestTokenRef.current === token) {
        setExportBusy(null)
      }
    }
  }

  function handleResetFilters() {
    exportRequestTokenRef.current += 1
    setStudyFilter('ALL')
    setSourceStoreFilter('all')
    setActionFilter('ALL')
    setEntityInput('')
    setKeyword('')
    setExportBusy(null)
    setExportError(null)
    setExportSuccess(null)
  }

  const data = q.data ?? null
  const isInitialLoading = q.isPending && !hasLoadedOnce
  const queryErrorText = q.isError ? formatCombinedAuditError(q.error) : null

  if (isInitialLoading) return <div className="text-slate-500">加载中…</div>
  if (q.isError && !hasLoadedOnce) {
    return (
      <div className="text-red-600" role="alert">
        无法加载审计日志：{queryErrorText}
      </div>
    )
  }

  return (
    <div className="animate-in fade-in duration-300">
      <div
        className="flex items-center gap-2 mb-4 flex-wrap"
        style={{
          background: '#EFF6FF',
          border: '1px solid #BFDBFE',
          borderRadius: '8px',
          padding: '10px 16px',
          fontSize: '12px',
          color: '#1E40AF',
        }}
      >
        <span><Shield size={14} /></span>
        <span>{data?.nonPart11Notice || NON_PART11_NOTICE}</span>
        <SyntheticNote />
      </div>

      {data && (
        <div className="grid gap-4 mb-5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
          <div className="card" style={{ padding: '14px 20px' }} data-audit-kpi="total">
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontFamily: 'SF Mono, Menlo, monospace', marginBottom: '6px' }}>
              联合匹配事件
            </div>
            <div style={{ fontSize: '26px', fontWeight: 700, color: '#0F172A', fontFamily: 'SF Mono, Menlo, monospace', lineHeight: 1 }}>
              {data.totalCount}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '6px' }}>
              只读零写回 · 物理独立组装
            </div>
          </div>

          <div className="card" style={{ padding: '14px 20px' }} data-audit-kpi="rbqm">
            <div style={{ fontSize: '11px', color: '#1D4ED8', fontFamily: 'SF Mono, Menlo, monospace', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <Database size={12} /> RBQM 风险库 (rbqmEventCount)
            </div>
            <div style={{ fontSize: '26px', fontWeight: 700, color: '#1D4ED8', fontFamily: 'SF Mono, Menlo, monospace', lineHeight: 1 }}>
              {data.rbqmEventCount}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '6px', fontFamily: 'SF Mono, Menlo, monospace' }}>
              存储总事件：{data.stores.rbqm.totalStoreEvents}
            </div>
          </div>

          <div className="card" style={{ padding: '14px 20px' }} data-audit-kpi="ctq">
            <div style={{ fontSize: '11px', color: '#6D28D9', fontFamily: 'SF Mono, Menlo, monospace', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '4px' }}>
              <Database size={12} /> CtQ 监测计划 (ctqEventCount)
            </div>
            <div style={{ fontSize: '26px', fontWeight: 700, color: '#6D28D9', fontFamily: 'SF Mono, Menlo, monospace', lineHeight: 1 }}>
              {data.ctqEventCount}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '6px', fontFamily: 'SF Mono, Menlo, monospace' }}>
              存储总事件：{data.stores.ctq.totalStoreEvents}
            </div>
          </div>

          <div className="card" style={{ padding: '14px 20px' }} data-audit-kpi="studies">
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontFamily: 'SF Mono, Menlo, monospace', marginBottom: '6px' }}>
              合成研究覆盖 (SYN-*)
            </div>
            <div style={{ fontSize: '26px', fontWeight: 700, color: '#065F46', fontFamily: 'SF Mono, Menlo, monospace', lineHeight: 1 }}>
              {studyOptions.length}
            </div>
            <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '6px', fontFamily: 'SF Mono, Menlo, monospace' }}>
              {studyOptions.join(', ') || '无'}
            </div>
          </div>
        </div>
      )}

      {data?.staticFallbackActive && (
        <div
          role="status"
          data-static-fallback-notice="true"
          className="flex items-center gap-2 mb-4"
          style={{
            background: '#F0F9FF',
            border: '1px solid #BAE6FD',
            borderRadius: '8px',
            padding: '10px 16px',
            fontSize: '12px',
            color: '#075985',
          }}
        >
          <Database size={14} />
          <span>{data.staticFallbackNotice ?? STATIC_COMBINED_AUDIT_NOTICE}</span>
        </div>
      )}

      {data?.ctqStoreEmpty && (
        <div
          role="status"
          data-ctq-empty-notice="true"
          className="flex items-center gap-2 mb-4"
          style={{
            background: '#FFFBEB',
            border: '1px solid #FDE68A',
            borderRadius: '8px',
            padding: '10px 16px',
            fontSize: '12px',
            color: '#92400E',
          }}
        >
          <AlertCircle size={14} />
          <span>{data.ctqEmptyNotice ?? '当前 CtQ 监测计划存储事件数为 0，系统不伪造 CtQ 审计事件。'}</span>
        </div>
      )}

      {queryErrorText && (
        <div
          role="alert"
          data-query-error="true"
          className="flex items-center gap-2 mb-4"
          style={{
            background: '#FEF2F2',
            border: '1px solid #FECACA',
            borderRadius: '8px',
            padding: '10px 16px',
            fontSize: '12px',
            color: '#991B1B',
          }}
        >
          <AlertCircle size={14} />
          <span>无法加载审计日志：{queryErrorText}</span>
        </div>
      )}

      {exportError && (
        <div
          role="alert"
          data-export-error="true"
          className="flex items-center gap-2 mb-4"
          style={{
            background: '#FEF2F2',
            border: '1px solid #FECACA',
            borderRadius: '8px',
            padding: '10px 16px',
            fontSize: '12px',
            color: '#991B1B',
          }}
        >
          <AlertCircle size={14} />
          <span>{exportError}</span>
        </div>
      )}

      {exportSuccess && !exportError && (
        <div
          role="status"
          data-export-success="true"
          className="flex items-center gap-2 mb-4"
          style={{
            background: '#ECFDF5',
            border: '1px solid #A7F3D0',
            borderRadius: '8px',
            padding: '8px 14px',
            fontSize: '12px',
            color: '#065F46',
          }}
        >
          <span>{exportSuccess}</span>
        </div>
      )}

      <div className="card" style={{ padding: '20px 24px' }}>
        <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              <Filter size={12} /> 筛选
            </span>

            <select
              value={studyFilter}
              onChange={(e) => setStudyFilter(e.target.value)}
              style={{ fontSize: '12px', padding: '5px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontFamily: 'SF Mono, Menlo, monospace', background: '#fff' }}
              aria-label="研究号筛选"
            >
              <option value="ALL">全部合成研究</option>
              {studyOptions.map((studyId) => (
                <option key={studyId} value={studyId}>{studyId}</option>
              ))}
            </select>

            <select
              value={sourceStoreFilter}
              onChange={(e) => setSourceStoreFilter(e.target.value as AuditSourceStoreFilter)}
              style={{ fontSize: '12px', padding: '5px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontFamily: 'SF Mono, Menlo, monospace', background: '#fff' }}
              aria-label="来源存储"
            >
              <option value="all">全部存储 (RBQM + CtQ)</option>
              <option value="rbqm">RBQM 风险库</option>
              <option value="ctq">CtQ 监测计划</option>
            </select>

            <select
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              style={{ fontSize: '12px', padding: '5px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontFamily: 'SF Mono, Menlo, monospace', background: '#fff' }}
              aria-label="操作类型"
            >
              <option value="ALL">全部操作</option>
              {COMBINED_AUDIT_ACTIONS.map((action) => (
                <option key={action} value={action}>
                  {ACTION_META[action]?.label ?? action} ({action})
                </option>
              ))}
            </select>

            <input
              value={entityInput}
              onChange={(e) => setEntityInput(e.target.value)}
              placeholder="主体/版本 ID（如 RSK-KRI-01, MP-0001）"
              style={{ fontSize: '12px', padding: '5px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', width: '210px', fontFamily: 'SF Mono, Menlo, monospace' }}
              aria-label="主体或版本 ID"
            />

            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="页内关键词搜索…"
              style={{ fontSize: '12px', padding: '5px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', width: '160px', fontFamily: 'SF Mono, Menlo, monospace' }}
              aria-label="搜索日志"
            />

            <button
              type="button"
              onClick={handleResetFilters}
              className="btn-secondary"
              style={{ fontSize: '12px', padding: '5px 10px', display: 'flex', alignItems: 'center', gap: '4px' }}
            >
              <RotateCcw size={12} /> 重置
            </button>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontFamily: 'SF Mono, Menlo, monospace' }}>
              {data ? `${visibleEvents.length} / ${data.totalCount} 条记录` : q.isPending ? '加载中…' : '查询异常'}
            </span>
            <button
              type="button"
              disabled={exportBusy === 'json' || !data || q.isError}
              onClick={handleExportJson}
              className="btn-primary"
              style={{ fontSize: '12px', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '6px' }}
            >
              <Download size={13} /> {exportBusy === 'json' ? '导出中…' : '导出 JSON 归档'}
            </button>
            <button
              type="button"
              disabled={exportBusy === 'markdown' || !data || q.isError}
              onClick={handleExportMarkdown}
              className="btn-secondary"
              style={{ fontSize: '12px', padding: '6px 12px', display: 'flex', alignItems: 'center', gap: '6px' }}
            >
              <Download size={13} /> {exportBusy === 'markdown' ? '导出中…' : '导出 Markdown 归档'}
            </button>
          </div>
        </div>

        <div style={{ overflowX: 'auto' }}>
          {q.isPending ? (
            <div data-audit-loading="true" style={{ padding: '40px', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
              加载中…
            </div>
          ) : q.isError || !data ? (
            <div data-audit-error-placeholder="true" style={{ padding: '40px', textAlign: 'center', color: '#991B1B', fontSize: '13px' }}>
              审计轨迹加载失败，请调整筛选条件或检查后端存储状态后重试。
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid var(--color-border)' }}>
                  {['时间 (UTC)', '来源存储', '研究号', '事件 ID', '主体 / 版本 ID', '操作人员', '操作类型', '操作描述', ''].map((header) => (
                    <th
                      key={header}
                      style={{
                        padding: '10px 12px',
                        textAlign: 'left',
                        fontSize: '11px',
                        fontFamily: 'SF Mono, Menlo, monospace',
                        color: 'var(--color-text-secondary)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleEvents.length === 0 ? (
                  <tr>
                    <td colSpan={9} style={{ padding: '40px', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
                      未找到匹配的审计记录
                    </td>
                  </tr>
                ) : (
                  visibleEvents.map((event) => (
                    <EventRow key={`${event.sourceStore}-${event.eventId}`} event={event} />
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}
