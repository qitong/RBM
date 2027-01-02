import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../api/client'
import {
  QTL_DEFAULT_PRIOR_KEY,
  QTL_DEFAULT_SCENARIO_ID,
  QTL_DEFAULT_SOURCE_STORE,
  QTL_DEFAULT_STUDY_ID,
  QTL_DISCLAIMER,
  evaluateQtlMonitorStatic,
  isQtlMonitorDocument,
  qtlMonitorFilename,
  renderQtlMonitorMarkdownStatic,
  shouldQtlFallbackOnNetworkError,
  shouldQtlFallbackOnStaticHost404,
  type QtlMonitorDocument,
  type QtlMonitorEnvelope,
  type QtlMonitorParams,
  type QtlPriorKey,
  type QtlScenarioId,
  type QtlSourceStore,
} from './qtlPredictiveStatic'

function apiBaseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? '').toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function looksLikeHtml(text: string): boolean {
  const trimmed = text.trim()
  return /^<(?:!doctype\s+html\b|html(?:\s|>)|head\b|body\b)/i.test(trimmed)
}

export function buildQtlMonitorQueryString(
  params: QtlMonitorParams,
  exportFormat?: 'json' | 'markdown',
): string {
  const studyId = params.studyId ?? QTL_DEFAULT_STUDY_ID
  const sourceStore: QtlSourceStore = params.sourceStore ?? QTL_DEFAULT_SOURCE_STORE
  const scenarioId: QtlScenarioId = params.scenarioId ?? QTL_DEFAULT_SCENARIO_ID
  const defaultPrior: QtlPriorKey = params.defaultPrior ?? QTL_DEFAULT_PRIOR_KEY
  const parts = [
    `studyId=${studyId}`,
    `sourceStore=${sourceStore}`,
    `scenarioId=${scenarioId}`,
    `defaultPrior=${defaultPrior}`,
  ]
  if (exportFormat) {
    parts.push(`format=${exportFormat}`)
  }
  return parts.join('&')
}

export function buildQtlMonitorPath(params: QtlMonitorParams): string {
  return `/api/rbqm/qtl-monitor?${buildQtlMonitorQueryString(params)}`
}

export function buildQtlMonitorExportPath(
  params: QtlMonitorParams,
  format: 'json' | 'markdown',
): string {
  return `/api/rbqm/qtl-monitor/export?${buildQtlMonitorQueryString(params, format)}`
}

function unwrapMonitorEnvelope(payload: unknown): QtlMonitorEnvelope {
  if (!isRecord(payload) || payload.isSynthetic !== true || !('data' in payload)) {
    throw new Error('QTL 预测监查接口返回信封格式不匹配')
  }
  if (!isQtlMonitorDocument(payload.data)) {
    throw new Error('QTL 预测监查返回契约校验失败')
  }
  return {
    data: payload.data,
    fallbackActive: payload.fallbackActive === true,
  }
}

function sanitizedHttpError(status: number, body: string, statusText: string): ApiError {
  if (looksLikeHtml(body)) {
    return new ApiError(
      status,
      JSON.stringify({
        ok: false,
        code: `HTTP_${status}`,
        message: `接口返回 HTTP ${status}（非 JSON 响应），默认在线模式下未静默回退且已拦截原始 HTML。`,
      }),
    )
  }
  return new ApiError(status, body || statusText || `HTTP ${status}`)
}

export async function fetchQtlMonitor(params: QtlMonitorParams = {}): Promise<QtlMonitorEnvelope> {
  const path = buildQtlMonitorPath(params)
  const url = `${apiBaseUrl()}${path}`

  let res: Response
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldQtlFallbackOnNetworkError(path)) {
      return {
        data: evaluateQtlMonitorStatic(params),
        fallbackActive: true,
      }
    }
    throw new ApiError(0, error instanceof Error ? error.message : '后端接口不可达')
  }

  const text = await res.text()
  if (res.ok && text) {
    if (looksLikeHtml(text)) {
      throw sanitizedHttpError(res.status, text, res.statusText)
    }
    const parsed = JSON.parse(text) as unknown
    return unwrapMonitorEnvelope(parsed)
  }

  if (shouldQtlFallbackOnStaticHost404(path, res, text)) {
    return {
      data: evaluateQtlMonitorStatic(params),
      fallbackActive: true,
    }
  }

  throw sanitizedHttpError(res.status, text, res.statusText)
}

export interface QtlExportResult {
  filename: string
  content: string
  mimeType: string
  fallbackActive: boolean
}

export async function fetchQtlMonitorExport(
  params: QtlMonitorParams,
  format: 'json' | 'markdown',
  currentDocument?: QtlMonitorDocument,
): Promise<QtlExportResult> {
  const studyId = params.studyId ?? QTL_DEFAULT_STUDY_ID
  const sourceStore: QtlSourceStore = params.sourceStore ?? QTL_DEFAULT_SOURCE_STORE
  const scenarioId: QtlScenarioId = params.scenarioId ?? QTL_DEFAULT_SCENARIO_ID
  const path = buildQtlMonitorExportPath(params, format)
  const url = `${apiBaseUrl()}${path}`
  const filename = qtlMonitorFilename(studyId, sourceStore, scenarioId, format)
  const mimeType = format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8'

  const buildOfflineExport = (): QtlExportResult => {
    const doc = currentDocument ?? evaluateQtlMonitorStatic(params)
    const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    if (format === 'markdown') {
      return {
        filename,
        content: renderQtlMonitorMarkdownStatic(doc, exportedAt),
        mimeType,
        fallbackActive: true,
      }
    }
    return {
      filename,
      content: JSON.stringify(
        {
          ok: true,
          format: 'json',
          exportedAt,
          fallbackActive: true,
          ...doc,
        },
        null,
        2,
      ),
      mimeType,
      fallbackActive: true,
    }
  }

  let res: Response
  try {
    res = await fetch(url, {
      headers: {
        Accept: format === 'markdown' ? 'text/markdown' : 'application/json',
      },
    })
  } catch (error) {
    if (shouldQtlFallbackOnNetworkError(path)) {
      return buildOfflineExport()
    }
    throw new ApiError(0, error instanceof Error ? error.message : '导出接口不可达')
  }

  const text = await res.text()
  if (res.ok && text) {
    if (looksLikeHtml(text)) {
      throw sanitizedHttpError(res.status, text, res.statusText)
    }
    if (format === 'markdown') {
      if (!text.includes(QTL_DISCLAIMER)) {
        throw new Error('Markdown 导出内容缺少合成数据免责声明')
      }
      return { filename, content: text, mimeType, fallbackActive: false }
    }
    const parsed = JSON.parse(text) as unknown
    if (!isQtlMonitorDocument(parsed)) {
      throw new Error('JSON 导出契约校验失败')
    }
    return {
      filename,
      content: JSON.stringify(parsed, null, 2),
      mimeType,
      fallbackActive: false,
    }
  }

  if (shouldQtlFallbackOnStaticHost404(path, res, text)) {
    return buildOfflineExport()
  }

  throw sanitizedHttpError(res.status, text, res.statusText)
}

export function formatQtlMonitorError(error: unknown): { code: string | null; message: string } {
  if (error instanceof ApiError) {
    if (error.body) {
      if (looksLikeHtml(error.body)) {
        return {
          code: error.status > 0 ? `HTTP_${error.status}` : 'INVALID_RESPONSE',
          message: `接口返回异常页面（HTTP ${error.status}），未展示原始 HTML。`,
        }
      }
      try {
        const parsed = JSON.parse(error.body) as { code?: string; message?: string }
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
          return {
            code: typeof parsed.code === 'string' ? parsed.code : null,
            message: parsed.message,
          }
        }
      } catch {
        // Non-JSON non-HTML error body
      }
    }
    return {
      code: error.status > 0 ? `HTTP_${error.status}` : 'API_UNAVAILABLE',
      message: error.message || '后端接口不可用',
    }
  }
  return {
    code: 'CONTRACT_ERROR',
    message: error instanceof Error ? error.message : '未知读取错误',
  }
}

export function useQtlMonitor(params: QtlMonitorParams) {
  const studyId = params.studyId ?? QTL_DEFAULT_STUDY_ID
  const sourceStore = params.sourceStore ?? QTL_DEFAULT_SOURCE_STORE
  const scenarioId = params.scenarioId ?? QTL_DEFAULT_SCENARIO_ID
  const defaultPrior = params.defaultPrior ?? QTL_DEFAULT_PRIOR_KEY

  return useQuery<QtlMonitorEnvelope>({
    queryKey: ['qtl-monitor', studyId, sourceStore, scenarioId, defaultPrior],
    queryFn: () => fetchQtlMonitor({ studyId, sourceStore, scenarioId, defaultPrior }),
    retry: false,
  })
}
