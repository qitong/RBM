import { useQuery } from '@tanstack/react-query'
import { apiGetStrict } from '../api/client'

export interface ThresholdSourceColumn {
  present: boolean
  sourceLabel: string
  gap?: string
  recordId?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
}

export interface ThresholdSources {
  riskId: string
  autoSelected: false
  statement: string
  ctqPlanFile: ThresholdSourceColumn
  rbqmThresholdVersion: ThresholdSourceColumn
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object') return null
  return value as Record<string, unknown>
}

function gap(sourceLabel: string): ThresholdSourceColumn {
  return { present: false, sourceLabel, gap: '缺口' }
}

function column(value: unknown, sourceLabel: string): ThresholdSourceColumn {
  const row = asRecord(value)
  if (!row || row.present !== true) return gap(typeof row?.sourceLabel === 'string' ? row.sourceLabel : sourceLabel)
  const recordId = row.recordId
  const unit = row.unit
  const warning = row.warningThreshold
  const action = row.actionThreshold
  if (typeof recordId !== 'string' || recordId.length === 0) return gap(sourceLabel)
  if (typeof unit !== 'string' || unit.length === 0) return gap(sourceLabel)
  if (typeof warning !== 'number' || typeof action !== 'number') return gap(sourceLabel)
  return {
    present: true,
    sourceLabel,
    recordId,
    unit,
    warningThreshold: warning,
    actionThreshold: action,
  }
}

function parseSources(payload: unknown): ThresholdSources {
  const envelope = asRecord(payload)
  const data = envelope && 'data' in envelope ? envelope.data : payload
  const body = asRecord(data)
  if (!body || body.autoSelected !== false || body.statement !== '没有自动选择') {
    throw new Error('threshold source contract mismatch')
  }
  if (typeof body.riskId !== 'string' || body.riskId.length === 0) {
    throw new Error('threshold source contract mismatch')
  }
  return {
    riskId: body.riskId,
    autoSelected: false,
    statement: '没有自动选择',
    ctqPlanFile: column(body.ctqPlanFile, 'CtQ 计划文件'),
    rbqmThresholdVersion: column(body.rbqmThresholdVersion, 'RBQM 阈值版本'),
  }
}

export function useThresholdSources(riskId: string) {
  return useQuery({
    queryKey: ['threshold-sources', riskId],
    queryFn: async () => parseSources(await apiGetStrict<unknown>(`/api/rbqm/risks/${riskId}/threshold-sources`)),
  })
}
