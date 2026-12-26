import { ApiError } from '../api/client'

export const COMBINED_AUDIT_WATERMARK =
  '完全合成双存储只读审计归档（SYN-* 演示数据，RBQM 风险库与 CtQ 监测计划物理独立存储，非真实临床记录，非 21 CFR Part 11 生产认证系统，只读零写回）'

export const NON_PART11_NOTICE =
  '追加式双存储只读联合视图，仅供合成研究方法学核对；RBQM 风险库与 CtQ 监测计划保持物理独立存储，不合并存储、不含 AI 摘要、不构成 21 CFR Part 11 生产电子记录认证。'

export const CTQ_EMPTY_NOTICE =
  '当前 CtQ 监测计划存储中无持久化审计事件（ctqEventCount = 0）；系统不会伪造或补全 CtQ 事件。'

export type AuditSourceStore = 'rbqm' | 'ctq'
export type AuditSourceStoreFilter = 'all' | AuditSourceStore

export type CombinedAuditAction =
  | 'UPDATE_THRESHOLD'
  | 'RISK_DETECTED'
  | 'STATE_TRANSITION'
  | 'CREATE_TASK'
  | 'RESOLVE_TASK'
  | 'CLOSE_ALERT'
  | 'CANDIDATE_RECORDED'
  | 'CANDIDATE_CONFIRMED'
  | 'extract'
  | 'approve'
  | 'reject'
  | 'rollback'

export const COMBINED_AUDIT_ACTIONS: readonly CombinedAuditAction[] = [
  'UPDATE_THRESHOLD',
  'RISK_DETECTED',
  'STATE_TRANSITION',
  'CREATE_TASK',
  'RESOLVE_TASK',
  'CLOSE_ALERT',
  'CANDIDATE_RECORDED',
  'CANDIDATE_CONFIRMED',
  'extract',
  'approve',
  'reject',
  'rollback',
] as const

export interface CombinedAuditEvent {
  eventId: string
  sourceStore: AuditSourceStore
  sourceStoreLabel: string
  rawEventType: string
  action: CombinedAuditAction | string
  timestamp: string
  studyId: string
  entityId: string
  versionId: string | null
  actorName: string
  actorRole: string
  description: string
  before: Record<string, unknown>
  after: Record<string, unknown>
  configVersion: string | null
  inputBatchHash: string | null
  sourceHash: string | null
  details: Record<string, unknown>
}

export interface CombinedAuditStoreMeta {
  sourceStore: AuditSourceStore
  label: string
  storageKind: string
  eventCount: number
  totalStoreEvents: number
  storeStatus?: string
  empty?: boolean
}

export interface CombinedAuditFilters {
  studyId?: string | null
  sourceStore?: AuditSourceStoreFilter
  action?: string | null
  entityId?: string | null
}

export interface CombinedAuditData {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  writesBack: false
  physicalSeparationMaintained: true
  part11Certified: false
  aiSummaryDisabled: true
  watermark: string
  disclaimer: string
  nonPart11Notice: string
  filters: {
    studyId: string | null
    sourceStore: AuditSourceStoreFilter
    action: string | null
    entityId: string | null
  }
  availableStudies: string[]
  stores: {
    rbqm: CombinedAuditStoreMeta
    ctq: CombinedAuditStoreMeta
  }
  totalCount: number
  rbqmEventCount: number
  ctqEventCount: number
  ctqStoreEmpty: boolean
  ctqEmptyNotice: string | null
  events: CombinedAuditEvent[]
}

export interface CombinedAuditJsonExport extends CombinedAuditData {
  ok: true
  format: 'json'
  filename: string
  contentType: string
  exportedAt: string
  fallbackActive: false
}

export interface CombinedAuditMarkdownExport {
  filename: string
  contentType: string
  markdown: string
}

const UTC_EXPORT_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function baseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? '').toString()
}

export function buildCombinedAuditQuery(filters?: CombinedAuditFilters): string {
  const parts: string[] = []
  const studyId = filters?.studyId?.trim()
  if (studyId) {
    parts.push(`studyId=${studyId}`)
  }
  const sourceStore = filters?.sourceStore
  if (sourceStore && sourceStore !== 'all') {
    parts.push(`sourceStore=${sourceStore}`)
  }
  const action = filters?.action?.trim()
  if (action) {
    parts.push(`action=${action}`)
  }
  const entityId = filters?.entityId?.trim()
  if (entityId) {
    parts.push(`entityId=${entityId}`)
  }
  return parts.join('&')
}

export function buildCombinedAuditPath(
  endpoint: '/api/rbqm/audit/combined' | '/api/rbqm/audit/export.json' | '/api/rbqm/audit/export.md',
  filters?: CombinedAuditFilters,
): string {
  const query = buildCombinedAuditQuery(filters)
  return query ? `${endpoint}?${query}` : endpoint
}

export function combinedAuditFilename(
  filters: CombinedAuditFilters | undefined,
  extension: 'json' | 'md',
): string {
  const study = filters?.studyId?.trim() || 'ALL'
  const store = filters?.sourceStore || 'all'
  const safeStudy = study.replace(/[^A-Za-z0-9._-]/g, '_')
  const safeStore = store.replace(/[^A-Za-z0-9._-]/g, '_')
  return `rbm-synthetic-combined-audit-${safeStudy}-${safeStore}.${extension}`
}

export function isCombinedAuditEvent(value: unknown): value is CombinedAuditEvent {
  if (!isRecord(value)) return false
  return (
    typeof value.eventId === 'string'
    && (value.sourceStore === 'rbqm' || value.sourceStore === 'ctq')
    && typeof value.sourceStoreLabel === 'string'
    && typeof value.rawEventType === 'string'
    && typeof value.action === 'string'
    && typeof value.timestamp === 'string'
    && typeof value.studyId === 'string'
    && value.studyId.startsWith('SYN-')
    && typeof value.entityId === 'string'
    && isNullableString(value.versionId)
    && typeof value.actorName === 'string'
    && typeof value.actorRole === 'string'
    && typeof value.description === 'string'
    && isRecord(value.before)
    && isRecord(value.after)
    && isNullableString(value.configVersion)
    && isNullableString(value.inputBatchHash)
    && isNullableString(value.sourceHash)
    && isRecord(value.details)
  )
}

export function isCombinedAuditData(value: unknown): value is CombinedAuditData {
  if (!isRecord(value)) return false
  if (
    value.isSynthetic !== true
    || value.dataSourceMode !== 'synthetic'
    || value.readOnly !== true
    || value.writesBack !== false
    || value.physicalSeparationMaintained !== true
    || value.part11Certified !== false
    || value.aiSummaryDisabled !== true
    || typeof value.watermark !== 'string'
    || typeof value.disclaimer !== 'string'
    || typeof value.nonPart11Notice !== 'string'
    || !isRecord(value.filters)
    || !Array.isArray(value.availableStudies)
    || !value.availableStudies.every((item) => typeof item === 'string' && item.startsWith('SYN-'))
    || !isRecord(value.stores)
    || !isRecord(value.stores.rbqm)
    || !isRecord(value.stores.ctq)
    || typeof value.totalCount !== 'number'
    || typeof value.rbqmEventCount !== 'number'
    || typeof value.ctqEventCount !== 'number'
    || typeof value.ctqStoreEmpty !== 'boolean'
    || !isNullableString(value.ctqEmptyNotice)
    || !Array.isArray(value.events)
    || !value.events.every(isCombinedAuditEvent)
  ) {
    return false
  }
  return value.totalCount === value.events.length
    && value.rbqmEventCount + value.ctqEventCount === value.totalCount
}

export function isCombinedAuditJsonExport(value: unknown): value is CombinedAuditJsonExport {
  if (!isRecord(value)) return false
  return (
    value.ok === true
    && value.format === 'json'
    && value.fallbackActive === false
    && typeof value.filename === 'string'
    && value.filename.endsWith('.json')
    && typeof value.contentType === 'string'
    && typeof value.exportedAt === 'string'
    && UTC_EXPORT_STAMP.test(value.exportedAt)
    && isCombinedAuditData(value)
  )
}

function parseFilenameFromHeader(headerValue: string | null, fallback: string): string {
  if (!headerValue) return fallback
  const match = /filename="([^"]+)"/.exec(headerValue)
  return match?.[1] || fallback
}

export function formatCombinedAuditError(error: unknown): string {
  if (error instanceof ApiError) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      if (parsed.code || parsed.message) {
        return [parsed.code, parsed.message].filter(Boolean).join('：')
      }
    } catch {
      return error.body || error.message
    }
    return error.message
  }
  return error instanceof Error ? error.message : '联合审计请求失败'
}

/**
 * Strict live backend read for dual-store combined audit.
 * Never switches to offline static JSON fallback.
 */
export async function fetchCombinedAudit(filters?: CombinedAuditFilters): Promise<CombinedAuditData> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/combined', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    throw new ApiError(0, error instanceof Error ? error.message : '后端审计服务不可用')
  }
  const text = await res.text()
  if (!res.ok) {
    throw new ApiError(res.status, text || res.statusText)
  }
  if (!text.trim()) {
    throw new Error('combined audit response is empty')
  }
  const parsed = JSON.parse(text) as unknown
  if (!isRecord(parsed) || parsed.ok !== true || parsed.isSynthetic !== true || parsed.fallbackActive === true) {
    throw new Error('combined audit envelope mismatch')
  }
  const data = parsed.data
  if (!isCombinedAuditData(data)) {
    throw new Error('combined audit contract mismatch')
  }
  return data
}

/**
 * Strict live backend JSON archive export.
 * Fails loudly without writing an empty file or falling back offline.
 */
export async function fetchCombinedAuditJsonExport(
  filters?: CombinedAuditFilters,
): Promise<CombinedAuditJsonExport> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/export.json', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    throw new ApiError(0, error instanceof Error ? error.message : 'JSON 归档下载失败：后端不可达')
  }
  const text = await res.text()
  if (!res.ok) {
    throw new ApiError(res.status, text || res.statusText)
  }
  if (!text.trim()) {
    throw new Error('JSON 归档响应为空，未生成文件')
  }
  const parsed = JSON.parse(text) as unknown
  if (!isCombinedAuditJsonExport(parsed)) {
    throw new Error('JSON 归档契约校验失败，未生成文件')
  }
  return parsed
}

/**
 * Strict live backend Markdown archive export.
 * Fails loudly without writing an empty file or falling back offline.
 */
export async function fetchCombinedAuditMarkdownExport(
  filters?: CombinedAuditFilters,
): Promise<CombinedAuditMarkdownExport> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/export.md', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'text/markdown' } })
  } catch (error) {
    throw new ApiError(0, error instanceof Error ? error.message : 'Markdown 归档下载失败：后端不可达')
  }
  const text = await res.text()
  if (!res.ok) {
    throw new ApiError(res.status, text || res.statusText)
  }
  if (!text.trim() || !text.includes(COMBINED_AUDIT_WATERMARK)) {
    throw new Error('Markdown 归档内容为空或缺少合成水印，未生成文件')
  }
  const fallbackName = combinedAuditFilename(filters, 'md')
  const filename = parseFilenameFromHeader(res.headers.get('Content-Disposition'), fallbackName)
  return {
    filename,
    contentType: res.headers.get('Content-Type') || 'text/markdown; charset=utf-8',
    markdown: text,
  }
}

export function triggerArchiveDownload(filename: string, content: string, mimeType: string): void {
  if (!content.trim()) {
    throw new Error('归档内容为空，已取消生成下载文件')
  }
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}
