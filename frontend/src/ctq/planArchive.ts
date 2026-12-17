import { ApiError, apiGetStrict } from '../api/client'

export const CTQ_PLAN_ARCHIVE_WATERMARK =
  '完全合成 CtQ 监测计划归档（SYN-* 演示数据，非真实临床或患者记录，只读不写回监测计划或 RBQM 阈值）'

const UTC_EXPORT_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const VERSION_ID = /^MP-\d{4}$/
const STUDY_CODE = /^SYN-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

export interface CtqArchiveLineageItem {
  versionId: string
  status: 'approved' | 'superseded' | 'rolled_back'
  lineageRole: 'current' | 'historical'
  approvalStatus: 'approved'
  approvedBy: string
  approvedAt: string
  previousVersionId: string | null
}

export interface CtqArchiveDecision {
  candidateId: string
  decision: 'adopted' | 'rejected' | 'undecided' | 'unrecorded'
  decisionLabel: '采纳' | '驳回' | '未决定' | '未记录'
  kind: string
  title: string
  unit: string | null
  warningThreshold: number | null
  actionThreshold: number | null
  monitoringMethod: string | null
  appliesToSdPreset: boolean
  sdPresetLabel: '写入 SD 预设' | '不写入 SD 预设'
  quote: string
  line: number
  rbmCategoryId: string | null
}

export interface CtqArchiveEvent {
  eventId: string
  type: string
  at: string
  operator: string | null
  studyCode: string | null
  draftId: string | null
  versionId: string | null
  previousVersionId: string | null
  fromVersionId: string | null
  toVersionId: string | null
  activeVersionId: string | null
  reason: string | null
  sourceHash: string | null
}

export interface CtqPlanArchiveDocument {
  ok: true
  isSynthetic: true
  synArtifact: 'SYN-*'
  dataSourceMode: 'synthetic'
  readOnly: true
  writesBack: false
  fallbackActive: false
  watermark: typeof CTQ_PLAN_ARCHIVE_WATERMARK
  disclaimer: string
  format: 'json'
  filename: string
  contentType: string
  exportedAt: string
  versionId: string
  lineageRole: 'current' | 'historical'
  status: 'approved' | 'superseded' | 'rolled_back'
  approvalStatus: 'approved'
  studyCode: string
  studyTitle: string
  approvedBy: string
  approvedAt: string
  previousVersionId: string | null
  activeVersionId: string | null
  sourceDraftId: string
  sourceHash: string
  lineage: CtqArchiveLineageItem[]
  decisions: CtqArchiveDecision[]
  approvalEvents: CtqArchiveEvent[]
  markdown: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function ctqArchivePath(versionId: string, studyCode?: string): string {
  if (!VERSION_ID.test(versionId)) {
    throw new ApiError(422, JSON.stringify({
      ok: false,
      code: 'INVALID_VERSION_ID',
      message: '监测计划归档版本号含空白或编码，已拒绝请求。',
    }))
  }
  const params = new URLSearchParams()
  params.set('format', 'json')
  if (studyCode !== undefined) {
    if (!STUDY_CODE.test(studyCode)) {
      throw new ApiError(422, JSON.stringify({
        ok: false,
        code: 'NON_SYNTHETIC_STUDY',
        message: '仅允许归档 SYN-* 完全合成研究的已批准监测计划，非合成或格式非法研究号已拒绝。',
      }))
    }
    params.set('studyCode', studyCode)
  }
  return `/api/ctq/versions/${versionId}/export?${params.toString()}`
}

export function isCtqPlanArchiveDocument(
  value: unknown,
  versionId: string,
  studyCode?: string,
): value is CtqPlanArchiveDocument {
  if (!isObject(value)) return false
  if (value.ok !== true || value.isSynthetic !== true || value.synArtifact !== 'SYN-*') return false
  if (value.dataSourceMode !== 'synthetic' || value.readOnly !== true || value.writesBack !== false) return false
  if (value.fallbackActive !== false || value.watermark !== CTQ_PLAN_ARCHIVE_WATERMARK) return false
  if (value.format !== 'json' || value.versionId !== versionId) return false
  if (typeof value.exportedAt !== 'string' || !UTC_EXPORT_STAMP.test(value.exportedAt)) return false
  if (typeof value.studyCode !== 'string' || !value.studyCode.startsWith('SYN-')) return false
  if (studyCode !== undefined && value.studyCode !== studyCode) return false
  if (typeof value.markdown !== 'string') return false
  if (!value.markdown.startsWith(`# ${CTQ_PLAN_ARCHIVE_WATERMARK}\n`)) return false
  if (!value.markdown.includes(`exportedAt: ${value.exportedAt}`)) return false
  if (!value.markdown.includes(`versionId: ${versionId}`)) return false
  if (!value.markdown.includes(`studyCode: ${value.studyCode}`)) return false
  if (!Array.isArray(value.decisions) || value.decisions.length === 0) return false
  if (!Array.isArray(value.lineage) || value.lineage.length === 0) return false
  if (!Array.isArray(value.approvalEvents) || value.approvalEvents.length === 0) return false
  const sawAdopted = value.decisions.some((item) => isObject(item) && item.decision === 'adopted')
  if (!sawAdopted) return false
  for (const item of value.decisions) {
    if (!isObject(item) || typeof item.candidateId !== 'string') return false
    if (item.decision !== 'adopted' && item.decision !== 'rejected' && item.decision !== 'undecided' && item.decision !== 'unrecorded') return false
    if (typeof item.sdPresetLabel !== 'string' || typeof item.decisionLabel !== 'string') return false
    if (typeof item.appliesToSdPreset !== 'boolean') return false
    if (item.appliesToSdPreset === true && item.unit !== 'SD') return false
    if (item.decision !== 'adopted' && item.appliesToSdPreset !== false) return false
    if (!value.markdown.includes(item.candidateId)) return false
    if (!value.markdown.includes(item.sdPresetLabel)) return false
    if (typeof item.unit === 'string' && !value.markdown.includes(`unit ${item.unit}`)) return false
  }
  for (const item of value.lineage) {
    if (!isObject(item) || typeof item.versionId !== 'string') return false
    if (!value.markdown.includes(item.versionId)) return false
  }
  for (const event of value.approvalEvents) {
    if (!isObject(event) || typeof event.eventId !== 'string' || typeof event.at !== 'string') return false
    if (!value.markdown.includes(event.eventId)) return false
    for (const key of ['reason', 'fromVersionId', 'toVersionId', 'previousVersionId', 'activeVersionId'] as const) {
      const field = event[key]
      if (typeof field === 'string' && field !== '' && !value.markdown.includes(`${key} ${field}`)) return false
    }
  }
  return true
}

export async function fetchCtqPlanArchive(versionId: string, studyCode?: string): Promise<CtqPlanArchiveDocument> {
  const path = ctqArchivePath(versionId, studyCode)
  const raw = await apiGetStrict<unknown>(path)
  if (!isCtqPlanArchiveDocument(raw, versionId, studyCode)) {
    throw new Error('ctq archive contract mismatch')
  }
  return raw
}

export function archiveJsonFilename(versionId: string): string {
  return `ctq-plan-${versionId}.json`
}

export function archiveMarkdownFilename(versionId: string): string {
  return `ctq-plan-${versionId}.md`
}
