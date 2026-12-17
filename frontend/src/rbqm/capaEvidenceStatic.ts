import { ApiError, apiGetStrict } from '../api/client'
import offlineSnapshot from '../../public/api/rbqm-offline.json'
import { isCleanSyntheticId } from './reviewSummaryStatic'

export const CAPA_EVIDENCE_WATERMARK =
  '完全合成 CAPA 闭环证据完备度演示 · 不含自动关闭、自动根因推断或中心质量评分 · 只读不写回'

export const CAPA_EVIDENCE_ARCHIVE_WATERMARK =
  '完全合成 CAPA 闭环待办清单归档（SYN-* 演示数据，非真实临床或患者记录，不含自动关闭、自动根因推断或中心质量评分）'

export const CAPA_EVIDENCE_BANNER_TEXT =
  '完全合成 CAPA 闭环证据完备度演示 · 关闭、根因与责任分派保留人工决定 · 只读零写回'

export const CAPA_READINESS_CATALOG = [
  {
    code: 'ready_for_human_close',
    label: '三项闭环证据齐备待人工复核关闭',
    detail: 'rootCause、assignee、effectivenessNote 均已录入，仍须人工决定是否关闭。',
  },
  {
    code: 'missing_root_cause',
    label: '缺人工根因',
    detail: '关闭门禁要求的 rootCause 未录入。',
  },
  {
    code: 'missing_owner_capa',
    label: '缺责任人/CAPA',
    detail: '关闭门禁要求的 assignee 未录入。',
  },
  {
    code: 'missing_effectiveness',
    label: '缺有效性验证',
    detail: '关闭门禁要求的 effectivenessNote 未录入。',
  },
] as const

export const CAPA_READINESS_CODES = CAPA_READINESS_CATALOG.map((item) => item.code)

const CLOSE_FIELDS = ['rootCause', 'assignee', 'effectivenessNote'] as const
const FIELD_TO_CODE = {
  rootCause: 'missing_root_cause',
  assignee: 'missing_owner_capa',
  effectivenessNote: 'missing_effectiveness',
} as const
const UTC_SECOND_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const DEFAULT_GENERATED_AT = '2026-11-18T03:00:00Z'
const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'

const ACTION_KEYS = [
  'id',
  'riskId',
  'siteId',
  'category',
  'status',
  'assignee',
  'summary',
  'openDate',
  'closeDate',
  'cycleTimeDays',
] as const

const TASK_KEYS = [
  'taskId',
  'title',
  'relatedAlertId',
  'siteId',
  'siteName',
  'assignee',
  'category',
  'status',
  'priority',
  'createdAt',
  'dueDate',
] as const

export interface CapaLinkedAction {
  id: string
  riskId: string | null
  siteId: string | null
  category: string | null
  status: string | null
  assignee: string | null
  summary: string | null
  openDate: string | null
  closeDate: string | null
  cycleTimeDays: number | null
}

export interface CapaLinkedTask {
  taskId: string
  title: string | null
  relatedAlertId: string | null
  siteId: string | null
  siteName: string | null
  assignee: string | null
  category: string | null
  status: string | null
  priority: string | null
  createdAt: string | null
  dueDate: string | null
}

export interface CapaEvidenceItem {
  riskId: string
  studyId: string
  siteId: string | null
  scope: string | null
  title: string | null
  status: string | null
  metric: string | null
  metricValue: number | null
  rootCause: string | null
  assignee: string | null
  effectivenessNote: string | null
  taskId: string | null
  capaId: string | null
  missingCloseFields: string[]
  readinessCodes: string[]
  readinessLabels: string[]
  humanCloseRequired: true
  actions: CapaLinkedAction[]
  tasks: CapaLinkedTask[]
}

export interface CapaEvidenceCategory {
  code: string
  label: string
  detail: string
  riskCount: number
  riskIds: string[]
}

export interface CapaEvidenceTotals {
  openRiskCount: number
  readyForHumanCloseCount: number
  missingRootCauseCount: number
  missingOwnerCapaCount: number
  missingEffectivenessCount: number
  multiGapCount: number
  linkedActionCount: number
  linkedTaskCount: number
}

export interface CapaEvidenceData {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoCloseDisabled: true
  autoInferenceDisabled: true
  siteScoringDisabled: true
  humanDecisionRetained: true
  watermark: string
  disclaimer: string
  studyFilter: string
  readinessFilter: string | null
  availableStudies: string[]
  generatedAt: string
  totals: CapaEvidenceTotals
  categories: CapaEvidenceCategory[]
  matchedCount: number
  items: CapaEvidenceItem[]
}

export interface CapaEvidenceEnvelope {
  data: CapaEvidenceData
  fallbackActive: boolean
}

export interface CapaEvidenceMarkdownExport {
  ok: true
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoCloseDisabled: true
  autoInferenceDisabled: true
  siteScoringDisabled: true
  humanDecisionRetained: true
  format: 'markdown'
  filename: string
  contentType: typeof MARKDOWN_CONTENT_TYPE
  exportedAt: string
  studyFilter: string
  readinessFilter: string | null
  markdown: string
}

type SeedRecord = Record<string, unknown>

const offlineDatasets = offlineSnapshot.datasets as Record<string, unknown>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function cmp(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function asRecords(value: unknown): SeedRecord[] {
  return Array.isArray(value) ? value.filter(isObject) : []
}

function fail422(code: string, message: string): never {
  throw new ApiError(
    422,
    JSON.stringify({
      ok: false,
      code,
      message,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
    }),
  )
}

function missingCloseFields(risk: SeedRecord): string[] {
  return CLOSE_FIELDS.filter((key) => text(risk[key]) === '')
}

function readinessCodesForMissing(missing: string[]): string[] {
  if (missing.length === 0) return ['ready_for_human_close']
  return CLOSE_FIELDS.filter((key) => missing.includes(key)).map((key) => FIELD_TO_CODE[key])
}

function copyFields<T extends string>(record: SeedRecord, keys: readonly T[]): Record<T, unknown> {
  const copied = {} as Record<T, unknown>
  for (const key of keys) copied[key] = record[key] ?? null
  return copied
}

function isSyntheticSite(value: unknown): boolean {
  return value == null || isCleanSyntheticId(value)
}

function linkedActions(risk: SeedRecord, actions: SeedRecord[]): CapaLinkedAction[] {
  const riskId = risk.id
  const capaId = risk.capaId
  const seen = new Set<string>()
  const linked: CapaLinkedAction[] = []
  for (const action of actions) {
    if (!isSyntheticSite(action.siteId)) continue
    const actionId = action.id
    const matched = action.riskId === riskId || (capaId != null && capaId !== '' && actionId === capaId)
    if (!matched || typeof actionId !== 'string' || seen.has(actionId)) continue
    seen.add(actionId)
    linked.push(copyFields(action, ACTION_KEYS) as unknown as CapaLinkedAction)
  }
  linked.sort((left, right) => cmp(left.id, right.id))
  return linked
}

function linkedTasks(risk: SeedRecord, tasks: SeedRecord[]): CapaLinkedTask[] {
  const riskId = risk.id
  const taskId = risk.taskId
  const seen = new Set<string>()
  const linked: CapaLinkedTask[] = []
  for (const task of tasks) {
    if (!isSyntheticSite(task.siteId)) continue
    const currentId = task.taskId
    const matched = task.relatedAlertId === riskId || (taskId != null && taskId !== '' && currentId === taskId)
    if (!matched || typeof currentId !== 'string' || seen.has(currentId)) continue
    seen.add(currentId)
    linked.push(copyFields(task, TASK_KEYS) as unknown as CapaLinkedTask)
  }
  linked.sort((left, right) => cmp(left.taskId, right.taskId))
  return linked
}

function generatedAt(risks: SeedRecord[]): string {
  const stamps = risks
    .map((risk) => risk.generatedAt)
    .filter((stamp): stamp is string => typeof stamp === 'string' && UTC_SECOND_RE.test(stamp))
  return stamps.length > 0 ? stamps.sort(cmp)[stamps.length - 1] : DEFAULT_GENERATED_AT
}

function knownStudies(risks: SeedRecord[]): string[] {
  const known = new Set<string>()
  for (const risk of risks) {
    if (isCleanSyntheticId(risk.studyId) && isSyntheticSite(risk.siteId)) known.add(risk.studyId)
  }
  return [...known].sort(cmp)
}

export function capaEvidenceFilename(
  studyFilter: string,
  readiness: string | null,
  extension: 'json' | 'md',
): string {
  const scope = studyFilter.replace(/[^A-Za-z0-9._-]/g, '_')
  if (readiness) {
    const token = readiness.replace(/[^A-Za-z0-9._-]/g, '_')
    return `rbm-synthetic-capa-evidence-${scope}-${token}.${extension}`
  }
  return `rbm-synthetic-capa-evidence-${scope}.${extension}`
}

export function buildCapaEvidenceReadiness(
  risks: SeedRecord[],
  actions: SeedRecord[],
  tasks: SeedRecord[],
  studyFilter: string | null,
  readinessFilter: string | null,
): CapaEvidenceData {
  const availableStudies = knownStudies(risks)
  let selected: string | null = null
  if (studyFilter != null && studyFilter !== 'ALL') {
    if (studyFilter.includes('%') || studyFilter.includes('+') || !isCleanSyntheticId(studyFilter)) {
      fail422('NON_SYNTHETIC_STUDY', '仅允许核查 SYN-* 完全合成研究或字面量 ALL，非合成或格式非法研究号已拒绝。')
    }
    if (!availableStudies.includes(studyFilter)) {
      fail422('UNKNOWN_SYNTHETIC_STUDY', '当前合成数据集中不存在该 SYN-* 研究记录，已拒绝返回空看板。')
    }
    selected = studyFilter
  }
  if (
    readinessFilter != null
    && !CAPA_READINESS_CODES.includes(readinessFilter as (typeof CAPA_READINESS_CODES)[number])
  ) {
    fail422('INVALID_READINESS_FILTER', 'readiness 仅支持字面量就绪枚举，未知筛选已拒绝。')
  }

  const scoped: CapaEvidenceItem[] = []
  for (const risk of risks) {
    if (!isCleanSyntheticId(risk.studyId) || !isSyntheticSite(risk.siteId)) continue
    if (risk.status === 'Closed') continue
    if (selected != null && risk.studyId !== selected) continue
    const missing = missingCloseFields(risk)
    const codes = readinessCodesForMissing(missing)
    scoped.push({
      riskId: String(risk.id),
      studyId: risk.studyId,
      siteId: (risk.siteId as string | null | undefined) ?? null,
      scope: (risk.scope as string | null | undefined) ?? null,
      title: (risk.title as string | null | undefined) ?? null,
      status: (risk.status as string | null | undefined) ?? null,
      metric: (risk.metric as string | null | undefined) ?? null,
      metricValue: typeof risk.metricValue === 'number' ? risk.metricValue : null,
      rootCause: (risk.rootCause as string | null | undefined) ?? null,
      assignee: (risk.assignee as string | null | undefined) ?? null,
      effectivenessNote: (risk.effectivenessNote as string | null | undefined) ?? null,
      taskId: (risk.taskId as string | null | undefined) ?? null,
      capaId: (risk.capaId as string | null | undefined) ?? null,
      missingCloseFields: missing,
      readinessCodes: codes,
      readinessLabels: CAPA_READINESS_CATALOG.filter((row) => codes.includes(row.code)).map((row) => row.label),
      humanCloseRequired: true,
      actions: linkedActions(risk, actions),
      tasks: linkedTasks(risk, tasks),
    })
  }
  scoped.sort((left, right) => cmp(left.studyId, right.studyId) || cmp(left.riskId, right.riskId))

  const buckets = new Map<string, string[]>(CAPA_READINESS_CATALOG.map((row) => [row.code, []]))
  let multiGap = 0
  let linkedActionCount = 0
  let linkedTaskCount = 0
  for (const item of scoped) {
    linkedActionCount += item.actions.length
    linkedTaskCount += item.tasks.length
    if (item.missingCloseFields.length >= 2) multiGap += 1
    for (const code of item.readinessCodes) buckets.get(code)?.push(item.riskId)
  }
  const visible = readinessFilter == null
    ? scoped
    : scoped.filter((item) => item.readinessCodes.includes(readinessFilter))

  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    autoCloseDisabled: true,
    autoInferenceDisabled: true,
    siteScoringDisabled: true,
    humanDecisionRetained: true,
    watermark: CAPA_EVIDENCE_WATERMARK,
    disclaimer: CAPA_EVIDENCE_WATERMARK,
    studyFilter: selected ?? 'ALL',
    readinessFilter,
    availableStudies,
    generatedAt: generatedAt(risks),
    totals: {
      openRiskCount: scoped.length,
      readyForHumanCloseCount: buckets.get('ready_for_human_close')?.length ?? 0,
      missingRootCauseCount: buckets.get('missing_root_cause')?.length ?? 0,
      missingOwnerCapaCount: buckets.get('missing_owner_capa')?.length ?? 0,
      missingEffectivenessCount: buckets.get('missing_effectiveness')?.length ?? 0,
      multiGapCount: multiGap,
      linkedActionCount,
      linkedTaskCount,
    },
    categories: CAPA_READINESS_CATALOG.map((row) => ({
      code: row.code,
      label: row.label,
      detail: row.detail,
      riskCount: buckets.get(row.code)?.length ?? 0,
      riskIds: buckets.get(row.code) ?? [],
    })),
    matchedCount: visible.length,
    items: visible,
  }
}

export function evaluateCapaEvidenceStatic(
  studyFilter: string | null,
  readinessFilter: string | null,
): CapaEvidenceData {
  return buildCapaEvidenceReadiness(
    asRecords(offlineDatasets['/api/rbqm/risks']),
    asRecords(offlineDatasets['/api/rbqm/actions']),
    asRecords(offlineDatasets['/api/rbqm/tasks']),
    studyFilter,
    readinessFilter,
  )
}

function markdownScalar(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value == null) return 'null'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : JSON.stringify(value)
  if (typeof value === 'string') return value.replace(/\r/g, ' ').replace(/\n/g, ' ')
  return JSON.stringify(value)
}

export function renderCapaEvidenceMarkdown(document: CapaEvidenceData, exportedAt: string): string {
  const totals = document.totals
  const readiness = document.readinessFilter ?? 'ALL'
  const lines = [
    `# ${CAPA_EVIDENCE_ARCHIVE_WATERMARK}`,
    '',
    '## 归档元数据',
    '- isSynthetic: true',
    '- readOnly: true',
    '- autoCloseDisabled: true',
    '- autoInferenceDisabled: true',
    '- siteScoringDisabled: true',
    '- humanDecisionRetained: true',
    `- exportedAt: ${exportedAt}`,
    `- generatedAt: ${document.generatedAt}`,
    `- studyFilter: ${document.studyFilter}`,
    `- readinessFilter: ${readiness}`,
    '',
    '## 汇总计数',
    `- openRiskCount: ${totals.openRiskCount}`,
    `- readyForHumanCloseCount: ${totals.readyForHumanCloseCount}`,
    `- missingRootCauseCount: ${totals.missingRootCauseCount}`,
    `- missingOwnerCapaCount: ${totals.missingOwnerCapaCount}`,
    `- missingEffectivenessCount: ${totals.missingEffectivenessCount}`,
    `- multiGapCount: ${totals.multiGapCount}`,
    `- linkedActionCount: ${totals.linkedActionCount}`,
    `- linkedTaskCount: ${totals.linkedTaskCount}`,
    `- matchedCount: ${document.matchedCount}`,
    '',
    '## 就绪分类',
  ]
  for (const row of document.categories) {
    lines.push(
      '- category: '
      + `code=${row.code} · `
      + `label=${row.label} · `
      + `riskCount=${row.riskCount} · `
      + `riskIds=${row.riskIds.join(', ')}`,
    )
  }
  lines.push('', '## 闭环待办清单')
  if (document.items.length === 0) lines.push('- itemCount: 0')
  for (const item of document.items) {
    const capaIds = item.actions.map((action) => action.id).join(', ') || 'none'
    const taskIds = item.tasks.map((task) => task.taskId).join(', ') || 'none'
    const missing = item.missingCloseFields.join(', ') || 'none'
    lines.push(
      `### ${item.riskId}`,
      `- riskId: ${item.riskId}`,
      `- studyId: ${item.studyId}`,
      `- siteId: ${markdownScalar(item.siteId)}`,
      `- status: ${markdownScalar(item.status)}`,
      `- title: ${markdownScalar(item.title)}`,
      `- missingCloseFields: ${missing}`,
      `- readinessCodes: ${item.readinessCodes.join(', ')}`,
      `- capaIds: ${capaIds}`,
      `- taskIds: ${taskIds}`,
      '- humanCloseRequired: true',
    )
  }
  lines.push(
    '',
    '## 人工决定',
    '- decision: 关闭、根因与责任分派保留人工决定。本清单只读，不自动关闭，不自动补根因，不对中心打分。',
    '',
  )
  return lines.join('\n')
}

export function isCapaEvidenceData(value: unknown): value is CapaEvidenceData {
  if (!isObject(value)) return false
  return (
    value.isSynthetic === true
    && value.readOnly === true
    && value.autoCloseDisabled === true
    && value.autoInferenceDisabled === true
    && value.siteScoringDisabled === true
    && value.humanDecisionRetained === true
    && value.watermark === CAPA_EVIDENCE_WATERMARK
    && typeof value.studyFilter === 'string'
    && (value.readinessFilter === null || typeof value.readinessFilter === 'string')
    && typeof value.generatedAt === 'string'
    && isObject(value.totals)
    && Array.isArray(value.categories)
    && value.categories.length === 4
    && Array.isArray(value.items)
    && typeof value.matchedCount === 'number'
  )
}

function assertStudyFilter(studyId: string): void {
  if (studyId.includes('%') || studyId.includes('+') || studyId !== studyId.trim()) {
    fail422('NON_SYNTHETIC_STUDY', '仅允许核查 SYN-* 完全合成研究或字面量 ALL，非合成或编码研究号已拒绝。')
  }
  if (studyId !== 'ALL' && !isCleanSyntheticId(studyId)) {
    fail422('NON_SYNTHETIC_STUDY', '仅允许核查 SYN-* 完全合成研究或字面量 ALL，非合成或编码研究号已拒绝。')
  }
}

function assertReadiness(readiness: string | null): void {
  if (readiness == null) return
  if (
    readiness.includes('%')
    || readiness.includes('+')
    || !CAPA_READINESS_CODES.includes(readiness as (typeof CAPA_READINESS_CODES)[number])
  ) {
    fail422('INVALID_READINESS_FILTER', 'readiness 仅支持字面量就绪枚举，未知或编码筛选已拒绝。')
  }
}

export function buildCapaEvidencePath(studyId: string, readiness: string | null): string {
  assertStudyFilter(studyId)
  assertReadiness(readiness)
  const params = new URLSearchParams()
  params.set('studyId', studyId)
  if (readiness) params.set('readiness', readiness)
  return `/api/rbqm/capa/evidence-readiness?${params.toString()}`
}

function unwrapData(payload: unknown): unknown {
  if (isObject(payload) && payload.isSynthetic === true && 'data' in payload) return payload.data
  return payload
}

export async function fetchCapaEvidence(
  studyId: string,
  readiness: string | null,
): Promise<CapaEvidenceEnvelope> {
  const path = buildCapaEvidencePath(studyId, readiness)
  const explicitStaticFallback = import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
  if (!explicitStaticFallback) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isObject(raw) || raw.isSynthetic !== true || !('data' in raw)) {
      throw new Error('capa evidence envelope mismatch')
    }
    const body = unwrapData(raw)
    if (!isCapaEvidenceData(body)) throw new Error('capa evidence contract mismatch')
    return { data: body, fallbackActive: raw.fallbackActive === true }
  }
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  try {
    const res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
    const textBody = await res.text()
    if (res.ok && textBody) {
      const parsed = JSON.parse(textBody) as unknown
      if (isObject(parsed) && parsed.isSynthetic === true && 'data' in parsed) {
        const body = unwrapData(parsed)
        if (isCapaEvidenceData(body)) {
          return { data: body, fallbackActive: parsed.fallbackActive === true }
        }
      }
    }
    if (res.status === 422 && textBody) throw new ApiError(422, textBody)
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) throw error
  }
  return {
    data: evaluateCapaEvidenceStatic(studyId, readiness),
    fallbackActive: true,
  }
}

function isMarkdownExport(value: unknown, studyId: string, readiness: string | null): value is CapaEvidenceMarkdownExport {
  if (!isObject(value)) return false
  const scope = studyId
  return (
    value.ok === true
    && value.readOnly === true
    && value.autoCloseDisabled === true
    && value.autoInferenceDisabled === true
    && value.siteScoringDisabled === true
    && value.format === 'markdown'
    && value.filename === capaEvidenceFilename(scope, readiness, 'md')
    && value.contentType === MARKDOWN_CONTENT_TYPE
    && value.studyFilter === scope
    && (value.readinessFilter === readiness || (readiness == null && value.readinessFilter == null))
    && typeof value.exportedAt === 'string'
    && typeof value.markdown === 'string'
    && value.markdown.startsWith(`# ${CAPA_EVIDENCE_ARCHIVE_WATERMARK}\n`)
  )
}

export async function fetchCapaEvidenceMarkdown(
  studyId: string,
  readiness: string | null,
): Promise<CapaEvidenceMarkdownExport> {
  const path = `${buildCapaEvidencePath(studyId, readiness)}&format=markdown`
  const explicitStaticFallback = import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
  if (!explicitStaticFallback) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isMarkdownExport(raw, studyId, readiness)) {
      throw new Error('capa evidence markdown contract mismatch')
    }
    return raw
  }
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  try {
    const res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
    const textBody = await res.text()
    if (res.ok && textBody) {
      const parsed = JSON.parse(textBody) as unknown
      if (isMarkdownExport(parsed, studyId, readiness)) return parsed
    }
    if (res.status === 422 && textBody) throw new ApiError(422, textBody)
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) throw error
    if (error instanceof Error && error.message === 'capa evidence markdown contract mismatch') throw error
  }
  const summary = evaluateCapaEvidenceStatic(studyId, readiness)
  const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    ok: true,
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    autoCloseDisabled: true,
    autoInferenceDisabled: true,
    siteScoringDisabled: true,
    humanDecisionRetained: true,
    format: 'markdown',
    filename: capaEvidenceFilename(studyId, readiness, 'md'),
    contentType: MARKDOWN_CONTENT_TYPE,
    exportedAt,
    studyFilter: summary.studyFilter,
    readinessFilter: summary.readinessFilter,
    markdown: renderCapaEvidenceMarkdown(summary, exportedAt),
  }
}
