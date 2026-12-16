import { useQuery } from '@tanstack/react-query'
import { ApiError, apiGetStrict } from '../api/client'
import {
  evaluateThresholdSourceAuditStatic,
  KNOWN_AUDIT_STUDIES,
  THRESHOLD_SOURCE_AUDIT_WATERMARK,
} from './thresholdSourceAuditStatic'

export const AUDIT_DIFF_CATEGORIES = [
  'MATCHED',
  'THRESHOLD_MISMATCH',
  'UNIT_MISMATCH',
  'CTQ_ONLY',
  'RBQM_ONLY',
] as const

export type AuditDiffCategory = (typeof AUDIT_DIFF_CATEGORIES)[number]
export type AuditDiffFilter = AuditDiffCategory | 'ALL'

export const AUDIT_DIFF_LABELS: Record<AuditDiffFilter, string> = {
  ALL: '全部',
  MATCHED: '数值与单位一致',
  THRESHOLD_MISMATCH: '界限数值不一致',
  UNIT_MISMATCH: '单位不一致',
  CTQ_ONLY: '仅 CtQ 存在',
  RBQM_ONLY: '仅 RBQM 存在',
}

const STUDY_ID = /^SYN-[A-Z0-9]+(?:-[A-Z0-9]+)+$/
const EXPORTED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const FORBIDDEN_KEYS = ['recommendedSource', 'authoritativeSource', 'winner', 'mergedThreshold']

export class AuditQueryError extends Error {
  status: number
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.status = 422
    this.code = code
  }
}

export interface AuditSide {
  present: boolean
  gap?: string
  sourceLabel?: string
  recordId?: string
  versionId?: string | null
  configVersion?: string | null
  studyCode?: string | null
  studyId?: string | null
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  thresholdId?: string | null
  candidateId?: string | null
  metric?: string | null
  dimension?: string | null
  rbmCategoryId?: string | null
  [key: string]: unknown
}

export interface AuditSourceMeta {
  present: boolean
  ruleCount: number
  versionId?: string | null
  configVersion?: string | null
  studyCode?: string | null
  studyId?: string | null
  [key: string]: unknown
}

export interface AuditSummaryCounts {
  totalItems: number
  matchedCount: number
  thresholdMismatchCount: number
  unitMismatchCount: number
  ctqOnlyCount: number
  rbqmOnlyCount: number
}

export interface AuditItem {
  canonicalKey: string
  indicator: string
  diffCategory: AuditDiffCategory
  diffLabel: string
  ctq: AuditSide
  rbqm: AuditSide
}

export interface AuditChecklist {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  physicalSeparationMaintained: true
  autoSelected: false
  autoReconcileDisabled: true
  fallbackActive: boolean
  unitMatchPolicy: 'literal'
  watermark: string
  studyId: string
  availableStudies: string[]
  diffCategory: AuditDiffFilter
  ctqSourceMeta: AuditSourceMeta
  rbqmSourceMeta: AuditSourceMeta
  summaryCounts: AuditSummaryCounts
  filteredCount: number
  items: AuditItem[]
  exportedAt?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function rejectQuery(code: string, message: string): never {
  throw new AuditQueryError(code, message)
}

export function assertAuditQuery(studyId: string, diffCategory: string = 'ALL'): AuditDiffFilter {
  if (typeof studyId !== 'string' || studyId.length === 0 || studyId.includes('%') || studyId.includes('+') || /\s/.test(studyId)) {
    rejectQuery('INVALID_STUDY_ID', 'studyId 必须是 SYN-* 合成研究编号，已拒绝请求。')
  }
  if (!STUDY_ID.test(studyId)) {
    rejectQuery('INVALID_STUDY_ID', 'studyId 必须是 SYN-* 合成研究编号，已拒绝请求。')
  }
  if (!KNOWN_AUDIT_STUDIES.includes(studyId as (typeof KNOWN_AUDIT_STUDIES)[number])) {
    rejectQuery('UNKNOWN_SYNTHETIC_STUDY', 'studyId 不在已登记的合成研究集合中，已拒绝请求。')
  }
  if (typeof diffCategory !== 'string' || diffCategory.includes('%') || diffCategory.includes('+') || /\s/.test(diffCategory)) {
    rejectQuery('INVALID_DIFF_CATEGORY', 'diffCategory 必须是 ALL、MATCHED、THRESHOLD_MISMATCH、UNIT_MISMATCH、CTQ_ONLY 或 RBQM_ONLY，已拒绝请求。')
  }
  if (diffCategory !== 'ALL' && !AUDIT_DIFF_CATEGORIES.includes(diffCategory as AuditDiffCategory)) {
    rejectQuery('INVALID_DIFF_CATEGORY', 'diffCategory 必须是 ALL、MATCHED、THRESHOLD_MISMATCH、UNIT_MISMATCH、CTQ_ONLY 或 RBQM_ONLY，已拒绝请求。')
  }
  return diffCategory as AuditDiffFilter
}

export function buildAuditChecklistPath(studyId: string, diffCategory: string = 'ALL', exportJson = false): string {
  const filter = assertAuditQuery(studyId, diffCategory)
  const params = [`studyId=${studyId}`]
  if (filter !== 'ALL') params.push(`diffCategory=${filter}`)
  if (exportJson) return `/api/rbqm/threshold-sources/audit-checklist/export?${params.join('&')}`
  return `/api/rbqm/threshold-sources/audit-checklist?${params.join('&')}`
}

export function auditExportFilename(studyId: string): string {
  assertAuditQuery(studyId, 'ALL')
  return `rbqm-threshold-source-audit-${studyId}.json`
}

function requireNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('threshold source audit contract mismatch')
  }
  return value
}

function side(value: unknown, versionKey: 'versionId' | 'configVersion'): AuditSide {
  const row = asRecord(value)
  if (!row) throw new Error('threshold source audit contract mismatch')
  if (row.present === false) {
    if (row.gap !== '缺口') throw new Error('threshold source audit contract mismatch')
    if ('warningThreshold' in row || 'actionThreshold' in row || 'unit' in row) {
      throw new Error('threshold source audit contract mismatch')
    }
    return { ...row, present: false, gap: '缺口' }
  }
  if (row.present !== true) throw new Error('threshold source audit contract mismatch')
  const version = row[versionKey]
  const unit = row.unit
  if (typeof version !== 'string' || version.length === 0) throw new Error('threshold source audit contract mismatch')
  if (typeof unit !== 'string' || unit.length === 0) throw new Error('threshold source audit contract mismatch')
  return {
    ...row,
    present: true,
    [versionKey]: version,
    unit,
    warningThreshold: requireNumber(row.warningThreshold),
    actionThreshold: requireNumber(row.actionThreshold),
  }
}

function summaryCounts(value: unknown): AuditSummaryCounts {
  const row = asRecord(value)
  if (!row) throw new Error('threshold source audit contract mismatch')
  const counts = {
    totalItems: requireNumber(row.totalItems),
    matchedCount: requireNumber(row.matchedCount),
    thresholdMismatchCount: requireNumber(row.thresholdMismatchCount),
    unitMismatchCount: requireNumber(row.unitMismatchCount),
    ctqOnlyCount: requireNumber(row.ctqOnlyCount),
    rbqmOnlyCount: requireNumber(row.rbqmOnlyCount),
  }
  const sum = counts.matchedCount + counts.thresholdMismatchCount + counts.unitMismatchCount + counts.ctqOnlyCount + counts.rbqmOnlyCount
  if (sum !== counts.totalItems) throw new Error('threshold source audit contract mismatch')
  return counts
}

function sourceMeta(value: unknown, versionKey: 'versionId' | 'configVersion'): AuditSourceMeta {
  const row = asRecord(value)
  if (!row || typeof row.present !== 'boolean') throw new Error('threshold source audit contract mismatch')
  const ruleCount = requireNumber(row.ruleCount)
  if (!row.present) {
    if (ruleCount !== 0) throw new Error('threshold source audit contract mismatch')
    return { ...row, present: false, [versionKey]: row[versionKey] ?? null, ruleCount: 0 }
  }
  const version = row[versionKey]
  if (typeof version !== 'string' || version.length === 0) throw new Error('threshold source audit contract mismatch')
  return { ...row, present: true, [versionKey]: version, ruleCount }
}

export function parseAuditChecklist(payload: unknown): AuditChecklist {
  const envelope = asRecord(payload)
  const data = envelope && 'data' in envelope ? envelope.data : payload
  const body = asRecord(data)
  if (!body) throw new Error('threshold source audit contract mismatch')
  const dumped = JSON.stringify(body)
  for (const key of FORBIDDEN_KEYS) {
    if (dumped.includes(`"${key}"`)) throw new Error('threshold source audit contract mismatch')
  }
  if (body.isSynthetic !== true || body.dataSourceMode !== 'synthetic' || body.readOnly !== true) {
    throw new Error('threshold source audit contract mismatch')
  }
  if (body.physicalSeparationMaintained !== true || body.autoSelected !== false || body.autoReconcileDisabled !== true) {
    throw new Error('threshold source audit contract mismatch')
  }
  if (body.fallbackActive !== false && body.fallbackActive !== true) {
    throw new Error('threshold source audit contract mismatch')
  }
  if (body.unitMatchPolicy !== 'literal' || body.watermark !== THRESHOLD_SOURCE_AUDIT_WATERMARK) {
    throw new Error('threshold source audit contract mismatch')
  }
  if (typeof body.studyId !== 'string') throw new Error('threshold source audit contract mismatch')
  const diffCategory = assertAuditQuery(body.studyId, typeof body.diffCategory === 'string' ? body.diffCategory : '')
  const counts = summaryCounts(body.summaryCounts)
  const itemsRaw = body.items
  if (!Array.isArray(itemsRaw)) throw new Error('threshold source audit contract mismatch')
  const items = itemsRaw.map((item) => {
    const row = asRecord(item)
    if (!row || typeof row.canonicalKey !== 'string' || typeof row.indicator !== 'string') {
      throw new Error('threshold source audit contract mismatch')
    }
    if (!AUDIT_DIFF_CATEGORIES.includes(row.diffCategory as AuditDiffCategory)) {
      throw new Error('threshold source audit contract mismatch')
    }
    if (row.diffLabel !== AUDIT_DIFF_LABELS[row.diffCategory as AuditDiffCategory]) {
      throw new Error('threshold source audit contract mismatch')
    }
    return {
      canonicalKey: row.canonicalKey,
      indicator: row.indicator,
      diffCategory: row.diffCategory as AuditDiffCategory,
      diffLabel: row.diffLabel,
      ctq: side(row.ctq, 'versionId'),
      rbqm: side(row.rbqm, 'configVersion'),
    }
  })
  const countKey: Record<AuditDiffCategory, keyof AuditSummaryCounts> = {
    MATCHED: 'matchedCount',
    THRESHOLD_MISMATCH: 'thresholdMismatchCount',
    UNIT_MISMATCH: 'unitMismatchCount',
    CTQ_ONLY: 'ctqOnlyCount',
    RBQM_ONLY: 'rbqmOnlyCount',
  }
  const expected = diffCategory === 'ALL' ? counts.totalItems : counts[countKey[diffCategory]]
  if (items.length !== expected || requireNumber(body.filteredCount) !== expected) {
    throw new Error('threshold source audit contract mismatch')
  }
  if (diffCategory !== 'ALL' && items.some((item) => item.diffCategory !== diffCategory)) {
    throw new Error('threshold source audit contract mismatch')
  }
  const studies = body.availableStudies
  if (!Array.isArray(studies) || studies.some((item) => typeof item !== 'string')) {
    throw new Error('threshold source audit contract mismatch')
  }
  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    physicalSeparationMaintained: true,
    autoSelected: false,
    autoReconcileDisabled: true,
    fallbackActive: body.fallbackActive,
    unitMatchPolicy: 'literal',
    watermark: THRESHOLD_SOURCE_AUDIT_WATERMARK,
    studyId: body.studyId,
    availableStudies: studies.map(String),
    diffCategory,
    ctqSourceMeta: sourceMeta(body.ctqSourceMeta, 'versionId'),
    rbqmSourceMeta: sourceMeta(body.rbqmSourceMeta, 'configVersion'),
    summaryCounts: counts,
    filteredCount: items.length,
    items,
    ...(typeof body.exportedAt === 'string' ? { exportedAt: body.exportedAt } : {}),
  }
}

export async function exportThresholdSourceAuditChecklist(studyId: string, diffCategory: string): Promise<{ text: string; document: AuditChecklist }> {
  const filter = assertAuditQuery(studyId, diffCategory)
  if (staticFallbackEnabled()) {
    const document = buildAuditExportDocument(
      evaluateThresholdSourceAuditStatic(studyId, filter) as unknown as AuditChecklist,
      new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    )
    return { text: JSON.stringify(document, null, 2), document }
  }
  const path = buildAuditChecklistPath(studyId, filter, true)
  let response: Response
  try {
    response = await fetch(`${(import.meta.env.VITE_API_BASE_URL ?? '').toString()}${path}`, {
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'API unavailable'
    throw new ApiError(0, message)
  }
  const text = await response.text()
  if (!response.ok) throw new ApiError(response.status, text || response.statusText)
  return { text, document: parseAuditChecklist(JSON.parse(text) as unknown) }
}

export function buildAuditExportDocument(checklist: AuditChecklist, exportedAt: string): AuditChecklist {
  if (!EXPORTED_AT.test(exportedAt)) {
    rejectQuery('INVALID_EXPORTED_AT', 'exportedAt 必须是 UTC ISO-8601 时间，已拒绝请求。')
  }
  return { ...checklist, exportedAt }
}

export function staticFallbackEnabled(): boolean {
  return import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
}

export function useThresholdSourceAudit(studyId: string, diffCategory: string) {
  const staticMode = staticFallbackEnabled()
  return useQuery({
    queryKey: ['threshold-source-audit', studyId, diffCategory, staticMode],
    queryFn: async (): Promise<AuditChecklist> => {
      const filter = assertAuditQuery(studyId, diffCategory)
      if (staticMode) return evaluateThresholdSourceAuditStatic(studyId, filter) as unknown as AuditChecklist
      try {
        return parseAuditChecklist(await apiGetStrict<unknown>(buildAuditChecklistPath(studyId, filter)))
      } catch (error) {
        if (error instanceof AuditQueryError || error instanceof ApiError) throw error
        throw error
      }
    },
  })
}
