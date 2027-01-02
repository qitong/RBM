import { useQuery } from '@tanstack/react-query'
import { ApiError, apiGetStrict } from '../api/client'
import { isStaticFallbackEnabled } from '../api/staticFallback'
import {
  evaluateThresholdSourceAuditStatic,
  KNOWN_AUDIT_STUDIES,
  readStaticRbqmThresholdVersion,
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

export function buildAuditChecklistPath(studyId: string, diffCategory: string = 'ALL', exportFile = false, format: 'json' | 'markdown' = 'json'): string {
  const filter = assertAuditQuery(studyId, diffCategory)
  const params = [`studyId=${studyId}`]
  if (filter !== 'ALL') params.push(`diffCategory=${filter}`)
  if (exportFile) {
    if (format === 'markdown') params.push('format=markdown')
    return `/api/rbqm/threshold-sources/audit-checklist/export?${params.join('&')}`
  }
  return `/api/rbqm/threshold-sources/audit-checklist?${params.join('&')}`
}

export function auditExportFilename(studyId: string, format: 'json' | 'markdown' = 'json'): string {
  assertAuditQuery(studyId, 'ALL')
  return `rbqm-threshold-source-audit-${studyId}.${format === 'markdown' ? 'md' : 'json'}`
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

export function renderAuditChecklistMarkdown(document: AuditChecklist): string {
  if (!document.exportedAt || !EXPORTED_AT.test(document.exportedAt)) {
    throw new Error('threshold source audit export requires UTC exportedAt')
  }
  const field = (key: string, value: unknown): string => {
    const encoded = JSON.stringify(value)
    if (encoded === undefined) throw new Error('threshold source audit contract mismatch')
    return `- ${key}: ${encoded}`
  }
  const lines = [
    `# ${THRESHOLD_SOURCE_AUDIT_WATERMARK}`,
    '',
    '## 导出上下文',
  ]
  for (const key of [
    'studyId', 'diffCategory', 'exportedAt', 'isSynthetic', 'dataSourceMode',
    'readOnly', 'physicalSeparationMaintained', 'autoSelected',
    'autoReconcileDisabled', 'fallbackActive', 'unitMatchPolicy',
  ] as const) lines.push(field(key, document[key]))
  lines.push('', '## 双侧来源', '', '### CtQ 计划文件')
  for (const [key, value] of Object.entries(document.ctqSourceMeta)) lines.push(field(key, value))
  lines.push('', '### RBQM 阈值版本')
  for (const [key, value] of Object.entries(document.rbqmSourceMeta)) lines.push(field(key, value))
  lines.push('', '## 分类计数')
  for (const [key, value] of Object.entries(document.summaryCounts)) lines.push(field(key, value))
  lines.push(field('filteredCount', document.filteredCount), '', '## 当前筛选明细')
  document.items.forEach((item, index) => {
    lines.push('', `### ${index + 1}`)
    for (const key of ['canonicalKey', 'indicator', 'diffCategory', 'diffLabel'] as const) lines.push(field(key, item[key]))
    for (const [sideKey, title] of [['ctq', 'CtQ 计划文件'], ['rbqm', 'RBQM 阈值版本']] as const) {
      lines.push('', `#### ${title}`)
      for (const [key, value] of Object.entries(item[sideKey])) lines.push(field(key, value))
    }
  })
  lines.push('')
  return lines.join('\n')
}

export async function exportThresholdSourceAuditMarkdown(studyId: string, diffCategory: string): Promise<string> {
  const filter = assertAuditQuery(studyId, diffCategory)
  if (staticFallbackEnabled()) {
    const document = buildAuditExportDocument(
      evaluateThresholdSourceAuditStatic(studyId, filter) as unknown as AuditChecklist,
      new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    )
    return renderAuditChecklistMarkdown(document)
  }
  let response: Response
  try {
    response = await fetch(`${(import.meta.env.VITE_API_BASE_URL ?? '').toString()}${buildAuditChecklistPath(studyId, filter, true, 'markdown')}`, {
      headers: { Accept: 'text/markdown' },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'API unavailable'
    throw new ApiError(0, message)
  }
  const text = await response.text()
  if (!response.ok) throw new ApiError(response.status, text || response.statusText)
  if (!response.headers.get('content-type')?.startsWith('text/markdown') ||
      !text.startsWith(`# ${THRESHOLD_SOURCE_AUDIT_WATERMARK}\n`) ||
      !text.includes(fieldForExport('studyId', studyId)) ||
      !text.includes(fieldForExport('diffCategory', filter)) ||
      !/^- exportedAt: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"$/m.test(text)) {
    throw new Error('threshold source audit markdown contract mismatch')
  }
  return text
}

function fieldForExport(key: string, value: string): string {
  return `- ${key}: ${JSON.stringify(value)}`
}

export function buildAuditExportDocument(checklist: AuditChecklist, exportedAt: string): AuditChecklist {
  if (!EXPORTED_AT.test(exportedAt)) {
    rejectQuery('INVALID_EXPORTED_AT', 'exportedAt 必须是 UTC ISO-8601 时间，已拒绝请求。')
  }
  return { ...checklist, exportedAt }
}

export function staticFallbackEnabled(): boolean {
  return isStaticFallbackEnabled()
}

const CTQ_VERSION_ID = /^MP-\d{4}$/
const RBQM_CONFIG_VERSION = /^v-?[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/
const TRACE_TOKEN = /^[A-Za-z0-9-]+$/

export type VersionTraceParse =
  | { kind: 'absent' }
  | { kind: 'ok'; study: string; version: string }
  | { kind: 'reject'; code: string; message: string }

export type VersionTraceLink =
  | { available: true; href: string; study: string; version: string; source: 'ctq' | 'rbqm' }
  | { available: false; reason: string }

function rejectTrace(code: string, message: string): VersionTraceParse {
  return { kind: 'reject', code, message }
}

function rawSearchBody(search: string): string {
  if (search.startsWith('?')) return search.slice(1)
  return search
}

function tokenLooksMalformed(value: string): boolean {
  return value.length === 0 || value.includes('%') || value.includes('+') || /\s/.test(value) || !TRACE_TOKEN.test(value)
}

export function parseVersionTraceQuery(
  search: string,
  studyKey: 'studyCode' | 'studyId',
  versionKey: 'versionId' | 'configVersion',
): VersionTraceParse {
  const raw = rawSearchBody(search)
  if (raw.length === 0) return { kind: 'absent' }
  if (raw.includes('%') || raw.includes('+') || /\s/.test(raw)) {
    return rejectTrace('MALFORMED_TRACE_QUERY', '版本追溯查询含空白、加号或百分号编码，已拒绝请求。没有改用默认研究或默认版本。')
  }
  const segments = raw.split('&')
  if (segments.some((segment) => segment.length === 0 || !segment.includes('='))) {
    return rejectTrace('MALFORMED_TRACE_QUERY', '版本追溯查询格式非法，已拒绝请求。没有改用默认研究或默认版本。')
  }
  const seen = new Set<string>()
  const values: Record<string, string> = {}
  for (const segment of segments) {
    const eq = segment.indexOf('=')
    const key = segment.slice(0, eq)
    const value = segment.slice(eq + 1)
    if (key !== studyKey && key !== versionKey) {
      return rejectTrace('UNKNOWN_TRACE_PARAM', '版本追溯查询含未知参数，已拒绝请求。没有改用默认研究或默认版本。')
    }
    if (seen.has(key)) {
      return rejectTrace('DUPLICATE_TRACE_PARAM', '版本追溯查询不能重复传入同一参数，已拒绝请求。没有改用默认研究或默认版本。')
    }
    seen.add(key)
    values[key] = value
  }
  const study = values[studyKey]
  const version = values[versionKey]
  if (typeof study !== 'string' || typeof version !== 'string') {
    return rejectTrace('INCOMPLETE_TRACE_QUERY', '版本追溯必须同时给出合成研究与指定版本，已拒绝请求。没有改用默认研究或默认版本。')
  }
  if (tokenLooksMalformed(study) || !STUDY_ID.test(study)) {
    return rejectTrace('INVALID_STUDY_ID', 'study 必须是 SYN-* 合成研究编号，已拒绝请求。没有改用默认研究或默认版本。')
  }
  if (!KNOWN_AUDIT_STUDIES.includes(study as (typeof KNOWN_AUDIT_STUDIES)[number])) {
    return rejectTrace('UNKNOWN_SYNTHETIC_STUDY', 'study 不在已登记的合成研究集合中，已拒绝请求。没有改用默认研究或默认版本。')
  }
  if (tokenLooksMalformed(version)) {
    return rejectTrace('INVALID_VERSION', '版本号含空白或编码，已拒绝请求。没有改用默认研究或默认版本。')
  }
  if (versionKey === 'versionId' && !CTQ_VERSION_ID.test(version)) {
    return rejectTrace('INVALID_VERSION_ID', 'CtQ 版本号必须是 MP- 加四位数字，已拒绝请求。没有改用默认研究或默认版本。')
  }
  if (versionKey === 'configVersion' && !RBQM_CONFIG_VERSION.test(version)) {
    return rejectTrace('INVALID_CONFIG_VERSION', 'RBQM 版本号格式非法，已拒绝请求。没有改用默认研究或默认版本。')
  }
  return { kind: 'ok', study, version }
}

export function parseCtqVersionTraceQuery(search: string): VersionTraceParse {
  return parseVersionTraceQuery(search, 'studyCode', 'versionId')
}

export function parseRbqmVersionTraceQuery(search: string): VersionTraceParse {
  return parseVersionTraceQuery(search, 'studyId', 'configVersion')
}

export function ctqVersionTraceHref(studyCode: string, versionId: string): string {
  const parsed = parseCtqVersionTraceQuery(`studyCode=${studyCode}&versionId=${versionId}`)
  if (parsed.kind !== 'ok') {
    throw new AuditQueryError(parsed.kind === 'reject' ? parsed.code : 'INCOMPLETE_TRACE_QUERY', parsed.kind === 'reject' ? parsed.message : '版本追溯参数不完整，已拒绝请求。')
  }
  return `/ctq-plan?studyCode=${parsed.study}&versionId=${parsed.version}`
}

export function rbqmVersionTraceHref(studyId: string, configVersion: string): string {
  const parsed = parseRbqmVersionTraceQuery(`studyId=${studyId}&configVersion=${configVersion}`)
  if (parsed.kind !== 'ok') {
    throw new AuditQueryError(parsed.kind === 'reject' ? parsed.code : 'INCOMPLETE_TRACE_QUERY', parsed.kind === 'reject' ? parsed.message : '版本追溯参数不完整，已拒绝请求。')
  }
  return `/thresholds?studyId=${parsed.study}&configVersion=${parsed.version}`
}

export function ctqAuditTraceLink(studyId: string, side: AuditSide): VersionTraceLink {
  if (!side.present) {
    return { available: false, reason: '链接不可用' }
  }
  const versionId = side.versionId
  const studyCode = typeof side.studyCode === 'string' ? side.studyCode : null
  if (typeof versionId !== 'string' || versionId.length === 0 || studyCode !== studyId) {
    return { available: false, reason: '链接不可用' }
  }
  try {
    return {
      available: true,
      href: ctqVersionTraceHref(studyId, versionId),
      study: studyId,
      version: versionId,
      source: 'ctq',
    }
  } catch {
    return { available: false, reason: '链接不可用' }
  }
}

export function rbqmAuditTraceLink(studyId: string, side: AuditSide): VersionTraceLink {
  if (!side.present) {
    return { available: false, reason: '链接不可用' }
  }
  const configVersion = side.configVersion
  const sideStudy = typeof side.studyId === 'string' ? side.studyId : null
  if (typeof configVersion !== 'string' || configVersion.length === 0 || sideStudy !== studyId) {
    return { available: false, reason: '链接不可用' }
  }
  try {
    return {
      available: true,
      href: rbqmVersionTraceHref(studyId, configVersion),
      study: studyId,
      version: configVersion,
      source: 'rbqm',
    }
  } catch {
    return { available: false, reason: '链接不可用' }
  }
}

export const AUDIT_REVIEW_ROOT_ENTRY_PARAM = 'auditReview'

export function isAuditReviewRootSearch(search: string): boolean {
  if (!search || search === '?') return false
  return new URLSearchParams(search).has(AUDIT_REVIEW_ROOT_ENTRY_PARAM)
}

export function buildAuditReviewHref(checklist: AuditChecklist): string {
  const filter = assertAuditQuery(checklist.studyId, checklist.diffCategory)
  const params = [`${AUDIT_REVIEW_ROOT_ENTRY_PARAM}=1`, `studyId=${checklist.studyId}`, `diffCategory=${filter}`]
  if (checklist.ctqSourceMeta.present) {
    const study = checklist.ctqSourceMeta.studyCode
    const version = checklist.ctqSourceMeta.versionId
    const trace = parseCtqVersionTraceQuery(`studyCode=${study}&versionId=${version}`)
    if (trace.kind !== 'ok' || trace.study !== checklist.studyId) {
      rejectQuery('INVALID_CTQ_SOURCE_VERSION', 'CtQ 来源研究或版本与清单不匹配，已拒绝生成续审链接。')
    }
    params.push(`ctqStudyCode=${study}`, `ctqVersionId=${version}`)
  }
  if (checklist.rbqmSourceMeta.present) {
    const study = checklist.rbqmSourceMeta.studyId
    const version = checklist.rbqmSourceMeta.configVersion
    const trace = parseRbqmVersionTraceQuery(`studyId=${study}&configVersion=${version}`)
    if (trace.kind !== 'ok' || trace.study !== checklist.studyId) {
      rejectQuery('INVALID_RBQM_SOURCE_VERSION', 'RBQM 来源研究或版本与清单不匹配，已拒绝生成续审链接。')
    }
    params.push(`rbqmStudyId=${study}`, `rbqmConfigVersion=${version}`)
  }
  const base = import.meta.env.BASE_URL.replace(/\/$/, '')
  return `${base}/?${params.join('&')}`
}

export type AuditReviewParse =
  | { kind: 'ok'; studyId: string; diffCategory: AuditDiffFilter; ctq: string | null; rbqm: string | null }
  | { kind: 'reject'; code: string; message: string }

export function parseAuditReviewQuery(search: string): AuditReviewParse {
  const reject = (code: string, message: string): AuditReviewParse => ({ kind: 'reject', code, message })
  const raw = rawSearchBody(search)
  if (!raw || raw.includes('%') || raw.includes('+') || /\s/.test(raw)) {
    return reject('INVALID_AUDIT_REVIEW_QUERY', '清单续审链接参数格式非法，已拒绝请求。')
  }
  const allowed = new Set(['auditReview', 'studyId', 'diffCategory', 'ctqStudyCode', 'ctqVersionId', 'rbqmStudyId', 'rbqmConfigVersion'])
  const values: Record<string, string> = {}
  for (const part of raw.split('&')) {
    if (!part || !part.includes('=')) return reject('INVALID_AUDIT_REVIEW_QUERY', '清单续审链接参数格式非法，已拒绝请求。')
    const [key, ...rest] = part.split('=')
    const value = rest.join('=')
    if (!key || !value || value.includes('=')) return reject('INVALID_AUDIT_REVIEW_QUERY', '清单续审链接参数格式非法，已拒绝请求。')
    if (!allowed.has(key)) return reject('UNKNOWN_AUDIT_REVIEW_PARAM', '清单续审链接含未知参数，已拒绝请求。')
    if (key in values) return reject('DUPLICATE_AUDIT_REVIEW_PARAM', '清单续审链接含重复参数，已拒绝请求。')
    values[key] = value
  }
  if (!values.studyId || !values.diffCategory) {
    return reject('INCOMPLETE_AUDIT_REVIEW_QUERY', '清单续审链接缺少研究或差异类别，已拒绝请求。')
  }
  if ('auditReview' in values && values.auditReview !== '1') {
    return reject('INVALID_AUDIT_REVIEW_QUERY', '清单续审链接入口参数非法，已拒绝请求。')
  }
  let diffCategory: AuditDiffFilter
  try {
    diffCategory = assertAuditQuery(values.studyId, values.diffCategory)
  } catch (error) {
    if (error instanceof AuditQueryError) return reject(error.code, error.message)
    throw error
  }
  const sourceVersion = (
    studyKey: 'ctqStudyCode' | 'rbqmStudyId',
    versionKey: 'ctqVersionId' | 'rbqmConfigVersion',
    trace: (query: string) => VersionTraceParse,
    traceStudyKey: 'studyCode' | 'studyId',
    traceVersionKey: 'versionId' | 'configVersion',
  ): string | null | AuditReviewParse => {
    const study = values[studyKey]
    const version = values[versionKey]
    if (!study && !version) return null
    if (!study || !version) return reject('INCOMPLETE_SOURCE_VERSION', '清单续审链接来源研究与版本必须成对提供，已拒绝请求。')
    if (study !== values.studyId) return reject('CROSS_STUDY_SOURCE_VERSION', '清单续审链接引用了另一研究的来源版本，已拒绝请求。')
    const parsed = trace(`${traceStudyKey}=${study}&${traceVersionKey}=${version}`)
    if (parsed.kind !== 'ok') return reject('INVALID_SOURCE_VERSION', '清单续审链接来源版本格式非法，已拒绝请求。')
    return parsed.version
  }
  const ctq = sourceVersion('ctqStudyCode', 'ctqVersionId', parseCtqVersionTraceQuery, 'studyCode', 'versionId')
  if (ctq !== null && typeof ctq !== 'string') return ctq
  const rbqm = sourceVersion('rbqmStudyId', 'rbqmConfigVersion', parseRbqmVersionTraceQuery, 'studyId', 'configVersion')
  if (rbqm !== null && typeof rbqm !== 'string') return rbqm
  return { kind: 'ok', studyId: values.studyId, diffCategory, ctq, rbqm }
}

function versionRows(payload: unknown, key: 'versions' | 'data'): unknown[] {
  const body = key === 'data' && payload && typeof payload === 'object' && 'data' in payload
    ? (payload as { data: unknown }).data
    : payload
  if (!body || typeof body !== 'object' || !('versions' in body) || !Array.isArray(body.versions)) {
    throw new AuditQueryError('SOURCE_VERSION_LOOKUP_FAILED', '来源版本目录格式不正确，已拒绝续审。')
  }
  return body.versions
}

function requireSourceVersion(rows: unknown[], study: string, version: string, studyKey: 'studyCode' | 'studyId', versionKey: 'versionId' | 'configVersion') {
  const candidates = rows.filter((row) => row && typeof row === 'object' && !Array.isArray(row) && (row as Record<string, unknown>)[versionKey] === version)
  const matching = candidates.filter((row) => (row as Record<string, unknown>)[studyKey] === study)
  if (matching.length === 1) return
  if (matching.length === 0 && candidates.length > 0) {
    throw new AuditQueryError('CROSS_STUDY_SOURCE_VERSION', '清单续审链接引用了另一研究的来源版本，已拒绝请求。')
  }
  throw new AuditQueryError('UNKNOWN_SOURCE_VERSION', '清单续审链接引用的来源版本未知或不唯一，已拒绝请求。')
}

export async function validateAuditReviewVersions(review: Extract<AuditReviewParse, { kind: 'ok' }>): Promise<void> {
  const { studyId, ctq, rbqm } = review
  if (staticFallbackEnabled()) {
    if (ctq !== null) throw new AuditQueryError('UNKNOWN_SOURCE_VERSION', '离线快照没有对应的 CtQ 来源版本，已拒绝请求。')
    if (rbqm !== null && !readStaticRbqmThresholdVersion(studyId, rbqm)) {
      const foreign = KNOWN_AUDIT_STUDIES.some((study) => study !== studyId && readStaticRbqmThresholdVersion(study, rbqm))
      throw new AuditQueryError(foreign ? 'CROSS_STUDY_SOURCE_VERSION' : 'UNKNOWN_SOURCE_VERSION', '离线快照没有对应研究的 RBQM 来源版本，已拒绝请求。')
    }
    return
  }
  await Promise.all([
    ctq === null ? Promise.resolve() : apiGetStrict<unknown>('/api/ctq/versions').then((payload) => {
      requireSourceVersion(versionRows(payload, 'versions'), studyId, ctq, 'studyCode', 'versionId')
    }),
    rbqm === null ? Promise.resolve() : apiGetStrict<unknown>('/api/rbqm/thresholds').then((payload) => {
      const rows = versionRows(payload, 'data')
      requireSourceVersion(rows, studyId, rbqm, 'studyId', 'configVersion')
      if (!resolveRbqmVersionRecord(rows, studyId, rbqm)) {
        throw new AuditQueryError('UNKNOWN_SOURCE_VERSION', 'RBQM 来源版本内容不完整，已拒绝请求。')
      }
    }),
  ])
}

export interface RbqmVersionRecord {
  configVersion: string
  studyId: string
  rules: Array<{
    thresholdId?: string
    metric?: string
    dimension?: string
    unit?: string
    warningThreshold?: number
    actionThreshold?: number
    scope?: string
  }>
}

export function resolveRbqmVersionRecord(
  versions: unknown,
  studyId: string,
  configVersion: string,
): RbqmVersionRecord | null {
  if (!Array.isArray(versions)) return null
  const matched = versions.filter((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
    const row = item as Record<string, unknown>
    return row.studyId === studyId && row.configVersion === configVersion
  })
  if (matched.length !== 1) return null
  const row = matched[0] as Record<string, unknown>
  if (!Array.isArray(row.rules)) return null
  const rules: RbqmVersionRecord['rules'] = []
  for (const rule of row.rules) {
    if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) return null
    const item = rule as Record<string, unknown>
    if ('studyId' in item && item.studyId != null && item.studyId !== studyId) return null
    if ('configVersion' in item && item.configVersion != null && item.configVersion !== configVersion) return null
    rules.push(item as RbqmVersionRecord['rules'][number])
  }
  return {
    configVersion,
    studyId,
    rules,
  }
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
