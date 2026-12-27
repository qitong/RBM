import { ApiError } from '../api/client'

export const COMBINED_AUDIT_WATERMARK =
  '完全合成双存储只读审计归档（SYN-* 演示数据，RBQM 风险库与 CtQ 监测计划物理独立存储，非真实临床记录，非 21 CFR Part 11 生产认证系统，只读零写回）'

export const NON_PART11_NOTICE =
  '追加式双存储只读联合视图，仅供合成研究方法学核对；RBQM 风险库与 CtQ 监测计划保持物理独立存储，不合并存储、不含 AI 摘要、不构成 21 CFR Part 11 生产电子记录认证。'

export const CTQ_EMPTY_NOTICE =
  '当前 CtQ 监测计划存储中无持久化审计事件（ctqEventCount = 0）；系统不会伪造或补全 CtQ 事件。'

export const STATIC_COMBINED_AUDIT_NOTICE =
  '当前为 GitHub Pages 纯静态合成演示模式（只读离线快照）：仅展示离线合成 RBQM 风险库审计事件；本地 CtQ 监测计划持久化文件在静态站点不可用（ctqEventCount = 0），系统不会伪造 CtQ 审计事件。'

export const STATIC_EXPORT_UNAVAILABLE_CODE = 'STATIC_HOST_EXPORT_UNAVAILABLE'

export const STATIC_EXPORT_UNAVAILABLE_MESSAGE =
  '当前为静态合成演示站点，不含后端实时归档导出接口，请在本机启动 FastAPI 后端后导出 JSON/Markdown 归档。'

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
  staticFallbackActive?: boolean
  staticFallbackNotice?: string | null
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
const STATIC_FALLBACK_TRUE_VALUES = new Set(['1', 'true'])
const HTML_DOCUMENT_PREFIX_RE = /^<(?:!doctype\s+html\b|html(?:\s|>))/i
const SYNTHETIC_STUDY_RE = /^SYN-[A-Za-z0-9][A-Za-z0-9._-]*$/
const SAFE_ENTITY_RE = /^[A-Za-z0-9._-]+$/
const ALLOWED_SOURCE_STORES = new Set<string>(['all', 'rbqm', 'ctq'])
const ALLOWED_AUDIT_ACTIONS = new Set<string>(COMBINED_AUDIT_ACTIONS)
const DEFAULT_SYNTHETIC_STUDY_ID = 'SYN-STUDY-001'
const DEFAULT_DISCLAIMER = '合成研究验证数据，非真实临床试验监查证据'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isSyntheticStudyId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && SYNTHETIC_STUDY_RE.test(value)
}

function baseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? '').toString()
}

/**
 * Explicit opt-in flag aligned 1:1 with GitHub Pages static fallback (#82).
 * Default online/backend builds leave VITE_RBQM_STATIC_FALLBACK unset and fail closed.
 */
export function isCombinedAuditStaticFallbackEnabled(): boolean {
  const raw = (import.meta.env.VITE_RBQM_STATIC_FALLBACK ?? '').toString().trim().toLowerCase()
  return STATIC_FALLBACK_TRUE_VALUES.has(raw)
}

/**
 * Strict static-host HTTP 404 HTML detector aligned 1:1 with #82 staticFallback.ts.
 *
 * Fail-closed guarantees:
 * - Only HTTP 404 qualifies (never 422, 500, 502, 503, etc.).
 * - application/json (or *+json) responses never qualify.
 * - Empty, plain-text ("Not Found"), HTML fragments (<div>...), and JSON payloads
 *   never qualify, even when Content-Type is text/html.
 * - Trimmed body MUST start with an HTML document prefix (<!doctype html / <html)
 *   AND Content-Type must be text/html or absent.
 */
export function isCombinedAuditStaticHost404HtmlResponse(
  res: Pick<Response, 'status' | 'headers'>,
  bodyText: string,
): boolean {
  if (res.status !== 404) return false
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase().trim()
  if (contentType.includes('application/json') || contentType.includes('+json')) {
    return false
  }
  const trimmed = bodyText.trim()
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return false
  if (!HTML_DOCUMENT_PREFIX_RE.test(trimmed)) return false
  return contentType === '' || contentType.includes('text/html')
}

function makeValidationError(code: string, message: string): ApiError {
  return new ApiError(
    422,
    JSON.stringify({ ok: false, code, message, isSynthetic: true }),
  )
}

function makeStaticExportUnavailableError(status: number): ApiError {
  return new ApiError(
    status,
    JSON.stringify({
      ok: false,
      code: STATIC_EXPORT_UNAVAILABLE_CODE,
      message: STATIC_EXPORT_UNAVAILABLE_MESSAGE,
      isSynthetic: true,
    }),
  )
}

/**
 * Validates combined-audit filter inputs fail-closed before any static fallback projection.
 * Rejects non-SYN-* studyId, unknown sourceStore/action enums, or unsafe entityId.
 */
export function validateCombinedAuditFilters(filters?: CombinedAuditFilters): {
  studyId: string | null
  sourceStore: AuditSourceStoreFilter
  action: string | null
  entityId: string | null
} {
  let studyId: string | null = null
  if (filters?.studyId !== undefined && filters.studyId !== null && filters.studyId !== '') {
    const raw = filters.studyId
    if (typeof raw !== 'string' || raw !== raw.trim() || !isSyntheticStudyId(raw)) {
      throw makeValidationError(
        'NON_SYNTHETIC_STUDY',
        '仅允许查询 SYN-* 完全合成研究审计轨迹，非合成或格式非法研究号已拒绝。',
      )
    }
    studyId = raw
  }

  let sourceStore: AuditSourceStoreFilter = 'all'
  if (filters?.sourceStore !== undefined) {
    const raw = filters.sourceStore as unknown
    if (typeof raw !== 'string' || !ALLOWED_SOURCE_STORES.has(raw)) {
      throw makeValidationError(
        'INVALID_SOURCE_STORE',
        'sourceStore 仅支持字面量 all、rbqm 或 ctq，非法参数已拒绝。',
      )
    }
    sourceStore = raw as AuditSourceStoreFilter
  }

  let action: string | null = null
  if (filters?.action !== undefined && filters.action !== null && filters.action !== '') {
    const raw = filters.action
    if (typeof raw !== 'string' || !ALLOWED_AUDIT_ACTIONS.has(raw)) {
      throw makeValidationError(
        'INVALID_AUDIT_ACTION',
        'action 仅支持已注册的 RBQM/CtQ 操作枚举，非法参数已拒绝。',
      )
    }
    action = raw
  }

  let entityId: string | null = null
  if (filters?.entityId !== undefined && filters.entityId !== null && filters.entityId !== '') {
    const raw = filters.entityId
    if (
      typeof raw !== 'string'
      || raw.length > 120
      || raw !== raw.trim()
      || !SAFE_ENTITY_RE.test(raw)
    ) {
      throw makeValidationError(
        'INVALID_ENTITY_ID',
        'entityId 仅支持非空字母数字及 ._- 标识符，非法参数已拒绝。',
      )
    }
    entityId = raw
  }

  return { studyId, sourceStore, action, entityId }
}

function mapRbqmAction(event: Record<string, unknown>): CombinedAuditAction {
  const eventType = event.type
  const toStatus = event.toStatus
  if (eventType === 'THRESHOLD_SET') return 'UPDATE_THRESHOLD'
  if (eventType === 'RISK_DETECTED') return 'RISK_DETECTED'
  if (eventType === 'CANDIDATE_RECORDED') return 'CANDIDATE_RECORDED'
  if (eventType === 'CANDIDATE_CONFIRMED') return 'CANDIDATE_CONFIRMED'
  if (toStatus === 'Closed') return 'CLOSE_ALERT'
  if (eventType === 'TRANSITION' && toStatus === 'Action_In_Progress') return 'CREATE_TASK'
  if (toStatus === 'Effectiveness_Check') return 'RESOLVE_TASK'
  return 'STATE_TRANSITION'
}

function resolveRbqmStudyId(
  event: Record<string, unknown>,
  riskStudy: Map<string, string>,
  candidateStudy: Map<string, string>,
  defaultStudyId: string,
): string | null {
  if (isSyntheticStudyId(event.studyId)) {
    return event.studyId
  }
  if (typeof event.riskId === 'string' && riskStudy.has(event.riskId)) {
    return riskStudy.get(event.riskId) ?? null
  }
  if (isRecord(event.after)) {
    if (typeof event.after.candidateId === 'string' && candidateStudy.has(event.after.candidateId)) {
      return candidateStudy.get(event.after.candidateId) ?? null
    }
    if (Array.isArray(event.after.created)) {
      for (const item of event.after.created) {
        if (typeof item === 'string' && candidateStudy.has(item)) {
          return candidateStudy.get(item) ?? null
        }
      }
    }
  }
  return isSyntheticStudyId(defaultStudyId) ? defaultStudyId : null
}

function parseUtcTimestampMs(value: unknown): number {
  if (typeof value !== 'string' || !value.trim()) return 0
  const parsed = Date.parse(value.trim())
  return Number.isNaN(parsed) ? 0 : parsed
}

interface ProjectedRbqmEvent {
  event: CombinedAuditEvent
  relatedEntityIds: string[]
}

async function readStaticCombinedAuditFallback(
  filters?: CombinedAuditFilters,
): Promise<CombinedAuditData> {
  const validated = validateCombinedAuditFilters(filters)
  const rawBase = import.meta.env.BASE_URL ?? '/'
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`
  const fallbackUrl = `${normalizedBase}api/rbqm-offline.json`.replace(/\/\//g, '/')

  let fbRes: Response
  try {
    fbRes = await fetch(fallbackUrl, { headers: { Accept: 'application/json' } })
  } catch (error) {
    throw new ApiError(0, error instanceof Error ? error.message : '离线静态合成审计快照不可用')
  }
  if (!fbRes.ok) {
    throw new ApiError(fbRes.status, '离线静态合成审计快照不可用')
  }
  const fbText = await fbRes.text()
  if (!fbText.trim()) {
    throw new ApiError(0, '离线静态合成审计快照为空')
  }
  const marker = JSON.parse(fbText) as unknown
  if (
    !isRecord(marker)
    || marker.fallbackActive !== true
    || marker.isSynthetic !== true
    || !isRecord(marker.datasets)
  ) {
    throw new ApiError(0, '离线静态合成审计快照契约校验失败')
  }

  const datasets = marker.datasets
  const auditDataset = datasets['/api/rbqm/audit']
  if (
    auditDataset !== undefined
    && (!isRecord(auditDataset) || !Array.isArray(auditDataset.events))
  ) {
    throw new ApiError(0, '离线静态合成审计事件契约校验失败')
  }
  const rawEvents = isRecord(auditDataset) && Array.isArray(auditDataset.events)
    ? auditDataset.events
    : []

  const riskStudy = new Map<string, string>()
  const rawRisks = datasets['/api/rbqm/risks']
  if (Array.isArray(rawRisks)) {
    for (const risk of rawRisks) {
      if (isRecord(risk) && typeof risk.id === 'string' && isSyntheticStudyId(risk.studyId)) {
        riskStudy.set(risk.id, risk.studyId)
      }
    }
  }

  const candidateStudy = new Map<string, string>()
  const rawCandidates = datasets['/api/rbqm/study-candidates']
  if (isRecord(rawCandidates)) {
    for (const bucketKey of ['pending', 'studyLevel'] as const) {
      const bucket = rawCandidates[bucketKey]
      if (Array.isArray(bucket)) {
        for (const item of bucket) {
          if (isRecord(item) && typeof item.id === 'string' && isSyntheticStudyId(item.studyId)) {
            candidateStudy.set(item.id, item.studyId)
          }
        }
      }
    }
  }

  const studyDataset = datasets['/api/rbqm/study']
  const defaultStudyId =
    isRecord(studyDataset) && isRecord(studyDataset.study) && isSyntheticStudyId(studyDataset.study.studyId)
      ? studyDataset.study.studyId
      : DEFAULT_SYNTHETIC_STUDY_ID

  const studies = new Set<string>([defaultStudyId])
  const projected: ProjectedRbqmEvent[] = []

  for (const rawEvent of rawEvents) {
    if (!isRecord(rawEvent)) continue
    const studyId = resolveRbqmStudyId(rawEvent, riskStudy, candidateStudy, defaultStudyId)
    if (!isSyntheticStudyId(studyId)) continue
    studies.add(studyId)

    const before = isRecord(rawEvent.before) ? rawEvent.before : {}
    const after = isRecord(rawEvent.after) ? rawEvent.after : {}
    const riskId = typeof rawEvent.riskId === 'string' ? rawEvent.riskId : null
    const taskId = typeof rawEvent.taskId === 'string' ? rawEvent.taskId : null
    const capaId = typeof rawEvent.capaId === 'string' ? rawEvent.capaId : null
    const configVersion = typeof rawEvent.configVersion === 'string' ? rawEvent.configVersion : null
    const inputBatchHash = typeof rawEvent.inputBatchHash === 'string' ? rawEvent.inputBatchHash : null
    const candidateId = typeof after.candidateId === 'string' ? after.candidateId : null
    const createdIds = Array.isArray(after.created)
      ? after.created.filter((item): item is string => typeof item === 'string')
      : []

    const eventId = String(rawEvent.eventId ?? '')
    const entityId =
      riskId
      || candidateId
      || (createdIds.length > 0 ? createdIds[0] : null)
      || configVersion
      || eventId

    const relatedEntityIds = [
      eventId,
      entityId,
      riskId,
      taskId,
      capaId,
      candidateId,
      configVersion,
      ...createdIds,
    ].filter((item): item is string => typeof item === 'string' && item.length > 0)

    const event: CombinedAuditEvent = {
      eventId,
      sourceStore: 'rbqm',
      sourceStoreLabel: 'RBQM 风险库',
      rawEventType: String(rawEvent.type ?? ''),
      action: mapRbqmAction(rawEvent),
      timestamp: String(rawEvent.at ?? ''),
      studyId,
      entityId,
      versionId: null,
      actorName: String(rawEvent.actorName ?? ''),
      actorRole: String(rawEvent.actorRole ?? ''),
      description: String(rawEvent.note ?? ''),
      before,
      after,
      configVersion,
      inputBatchHash,
      sourceHash: null,
      details: {
        riskId,
        taskId,
        capaId,
        candidateId,
        createdCandidateIds: createdIds.length > 0 ? createdIds : null,
        fromStatus: rawEvent.fromStatus ?? null,
        toStatus: rawEvent.toStatus ?? null,
        configVersion,
        inputBatchHash,
      },
    }

    projected.push({ event, relatedEntityIds })
  }

  projected.sort((a, b) => {
    const timeDiff = parseUtcTimestampMs(b.event.timestamp) - parseUtcTimestampMs(a.event.timestamp)
    if (timeDiff !== 0) return timeDiff
    if (b.event.eventId !== a.event.eventId) {
      return b.event.eventId > a.event.eventId ? 1 : -1
    }
    return 0
  })

  const filteredEvents: CombinedAuditEvent[] = []
  if (validated.sourceStore !== 'ctq') {
    for (const item of projected) {
      if (validated.studyId !== null && item.event.studyId !== validated.studyId) continue
      if (validated.action !== null && item.event.action !== validated.action) continue
      if (validated.entityId !== null && !item.relatedEntityIds.includes(validated.entityId)) continue
      filteredEvents.push(item.event)
    }
  }

  const disclaimer = typeof marker.disclaimer === 'string' && marker.disclaimer.trim()
    ? marker.disclaimer
    : DEFAULT_DISCLAIMER

  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    writesBack: false,
    physicalSeparationMaintained: true,
    part11Certified: false,
    aiSummaryDisabled: true,
    watermark: COMBINED_AUDIT_WATERMARK,
    disclaimer,
    nonPart11Notice: NON_PART11_NOTICE,
    filters: validated,
    availableStudies: Array.from(studies).sort(),
    stores: {
      rbqm: {
        sourceStore: 'rbqm',
        label: 'RBQM 风险库',
        storageKind: 'offline_static_synthetic_snapshot',
        eventCount: filteredEvents.length,
        totalStoreEvents: projected.length,
      },
      ctq: {
        sourceStore: 'ctq',
        label: 'CtQ 监测计划',
        storageKind: 'local_persisted_plan_json',
        eventCount: 0,
        totalStoreEvents: 0,
        storeStatus: 'unavailable_in_static_pages',
        empty: true,
      },
    },
    totalCount: filteredEvents.length,
    rbqmEventCount: filteredEvents.length,
    ctqEventCount: 0,
    ctqStoreEmpty: true,
    ctqEmptyNotice: CTQ_EMPTY_NOTICE,
    events: filteredEvents,
    staticFallbackActive: true,
    staticFallbackNotice: STATIC_COMBINED_AUDIT_NOTICE,
  }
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
      if (parsed.code === STATIC_EXPORT_UNAVAILABLE_CODE && parsed.message) {
        return parsed.message
      }
      if (parsed.code || parsed.message) {
        return [parsed.code, parsed.message].filter(Boolean).join('：')
      }
    } catch {
      if (
        isCombinedAuditStaticFallbackEnabled()
        && error.status === 404
        && HTML_DOCUMENT_PREFIX_RE.test(error.body.trim())
      ) {
        return STATIC_EXPORT_UNAVAILABLE_MESSAGE
      }
      return error.body || error.message
    }
    return error.message
  }
  return error instanceof Error ? error.message : '联合审计请求失败'
}

/**
 * Dual-store combined audit read.
 * - Live backend builds (default): strictly fail-closed, never falls back offline.
 * - Explicit static Pages builds (VITE_RBQM_STATIC_FALLBACK=1): falls back ONLY on
 *   static-host HTTP 404 HTML document responses or network TypeError to offline
 *   synthetic RBQM audit events (ctqEventCount=0, never fabricating CtQ events).
 * - Invalid filters (non-SYN-* studyId, unknown enum, unsafe entityId), JSON 404/422/500,
 *   and plain-text 404 responses always fail closed.
 */
export async function fetchCombinedAudit(filters?: CombinedAuditFilters): Promise<CombinedAuditData> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/combined', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (error instanceof TypeError && isCombinedAuditStaticFallbackEnabled()) {
      return readStaticCombinedAuditFallback(filters)
    }
    throw new ApiError(0, error instanceof Error ? error.message : '后端审计服务不可用')
  }
  const text = await res.text()
  if (!res.ok) {
    if (
      isCombinedAuditStaticFallbackEnabled()
      && isCombinedAuditStaticHost404HtmlResponse(res, text)
    ) {
      return readStaticCombinedAuditFallback(filters)
    }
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
 * Live backend JSON archive export.
 * Fails loudly without writing an empty file. Under explicit static Pages hosting
 * (VITE_RBQM_STATIC_FALLBACK=1), translates static-host 404 HTML / network TypeError
 * into a clear Chinese fail-closed notice without leaking raw HTML.
 */
export async function fetchCombinedAuditJsonExport(
  filters?: CombinedAuditFilters,
): Promise<CombinedAuditJsonExport> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/export.json', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (error instanceof TypeError && isCombinedAuditStaticFallbackEnabled()) {
      validateCombinedAuditFilters(filters)
      throw makeStaticExportUnavailableError(503)
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'JSON 归档下载失败：后端不可达')
  }
  const text = await res.text()
  if (!res.ok) {
    if (
      isCombinedAuditStaticFallbackEnabled()
      && isCombinedAuditStaticHost404HtmlResponse(res, text)
    ) {
      validateCombinedAuditFilters(filters)
      throw makeStaticExportUnavailableError(404)
    }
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
 * Live backend Markdown archive export.
 * Fails loudly without writing an empty file. Under explicit static Pages hosting
 * (VITE_RBQM_STATIC_FALLBACK=1), translates static-host 404 HTML / network TypeError
 * into a clear Chinese fail-closed notice without leaking raw HTML.
 */
export async function fetchCombinedAuditMarkdownExport(
  filters?: CombinedAuditFilters,
): Promise<CombinedAuditMarkdownExport> {
  const path = buildCombinedAuditPath('/api/rbqm/audit/export.md', filters)
  let res: Response
  try {
    res = await fetch(`${baseUrl()}${path}`, { headers: { Accept: 'text/markdown' } })
  } catch (error) {
    if (error instanceof TypeError && isCombinedAuditStaticFallbackEnabled()) {
      validateCombinedAuditFilters(filters)
      throw makeStaticExportUnavailableError(503)
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'Markdown 归档下载失败：后端不可达')
  }
  const text = await res.text()
  if (!res.ok) {
    if (
      isCombinedAuditStaticFallbackEnabled()
      && isCombinedAuditStaticHost404HtmlResponse(res, text)
    ) {
      validateCombinedAuditFilters(filters)
      throw makeStaticExportUnavailableError(404)
    }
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
