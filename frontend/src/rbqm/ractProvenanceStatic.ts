import { ApiError } from '../api/client'
import { shouldFallbackOnNetworkError, shouldFallbackOnStaticHostResponse } from '../api/staticFallback'
import snapshot from './ractProvenanceSnapshot.json'

const API_PATH = '/api/rbqm/ract-coverage'
export const RACT_DEMO_STUDY = 'SYN-STUDY-001'
export const RACT_OFFLINE_LABEL = '离线静态合成快照'
export type RactGap = 'ALL' | 'ANY'
export type RactExportFormat = 'json' | 'markdown'

export interface RactCoverageRow {
  rowId: string
  ctqId: string | null
  title: string
  sourceStore: string
  hasAssessment: boolean
  assessmentIds: string[]
  hasMonitoringControl: boolean
  monitoringControlIds: string[]
  hasPeriodicReviewStamp: boolean
  periodicReviewStamps: string[]
  coverageGapCodes: string[]
}

interface ProvenanceRow {
  sourceId: string
  sourceStore: string
  sourceSystemName: string
  linkedDataOrigin: string
  isThirdParty: boolean
  lastReconciledAt: string | null
  reconciliationLagDays: number | null
  reconciliationFrequencyDays: number | null
  reconciliationStatusText: string
  provenanceGapCodes: string[]
}

export interface RactChecklist {
  studyId: string
  asOfDate: string
  gap: string
  ctqActiveVersionId: string | null
  disclaimer: string
  demoThresholdNote: string
  rbqmControlCoverage: { covered: number; total: number; percent: number | null }
  counts: { coverageRows: number; coverageGapRows: number; provenanceRows: number; provenanceGapRows: number }
  coverageRows: RactCoverageRow[]
  provenanceRows: ProvenanceRow[]
}

function queryString(studyId: string, gap: RactGap) {
  return new URLSearchParams({ studyId, gap }).toString()
}

export async function fetchRactCoverage(studyId: string, gap: RactGap, signal: AbortSignal) {
  const path = `${API_PATH}?${queryString(studyId, gap)}`
  const offline = () => {
    if (studyId !== RACT_DEMO_STUDY) throw new ApiError(422, '未知离线合成研究')
    return { data: snapshot[gap].document, fallbackActive: true }
  }
  let response: Response
  try {
    response = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ''}${path}`, {
      headers: { Accept: 'application/json' }, signal,
    })
  } catch (error) {
    if (!signal.aborted && shouldFallbackOnNetworkError(path)) return offline()
    throw error
  }
  const body = await response.text()
  if (!response.ok) {
    if (shouldFallbackOnStaticHostResponse(path, response, body)) return offline()
    throw new ApiError(response.status, body)
  }
  return JSON.parse(body) as { data: RactChecklist; fallbackActive: boolean }
}

export async function fetchRactExport(
  studyId: string, gap: RactGap, format: RactExportFormat, fallbackActive: boolean,
): Promise<Blob> {
  const contentType = format === 'json' ? 'application/json' : 'text/markdown'
  if (fallbackActive && studyId === RACT_DEMO_STUDY) {
    const { document, markdown } = snapshot[gap]
    const content = format === 'json'
      ? JSON.stringify({ ...document, fallbackActive: true })
      : `${markdown}\n> ${RACT_OFFLINE_LABEL}（fallbackActive）\n`
    return new Blob([content], { type: contentType })
  }
  const query = queryString(studyId, gap)
  const response = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ''}${API_PATH}/export?${query}&format=${format}`, {
    headers: { Accept: contentType },
  })
  if (!response.ok) throw new ApiError(response.status, await response.text())
  if (response.headers.get('content-type')?.split(';')[0] !== contentType) {
    throw new ApiError(response.status, '归档格式不符')
  }
  return response.blob()
}
