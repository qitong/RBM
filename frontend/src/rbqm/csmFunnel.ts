/**
 * Standalone read-only API client & React Query hook for CSM Funnel Plot.
 * Intentionally decoupled from frontend/src/api/hooks.ts to isolate write surface.
 */

import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../api/client'
import {
  CSM_FUNNEL_ARCHIVE_WATERMARK,
  csmFunnelExportFilename,
  evaluateCsmFunnelStatic,
  isCsmFunnelResult,
  renderCsmFunnelMarkdown,
  shouldCsmFallbackOnNetworkError,
  shouldCsmFallbackOnStaticHostResponse,
  type CsmExportFormat,
  type CsmFunnelResult,
  type CsmOverdispersionMethod,
} from './csmFunnelStatic'

export interface CsmFunnelQueryParams {
  studyId: string
  metric: string
  overdispersionMethod: CsmOverdispersionMethod
}

export interface CsmFunnelEnvelope {
  data: CsmFunnelResult
  fallbackActive: boolean
}

export interface CsmFunnelExportResult {
  filename: string
  content: string
  format: CsmExportFormat
  fallbackActive: boolean
  data?: CsmFunnelResult
}

const RAW_HTML_PREFIX_RE = /^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b)/i

function apiBaseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? '').toString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeHttpErrorBody(status: number, bodyText: string, statusText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed) {
    return statusText || `HTTP ${status}`
  }
  if (RAW_HTML_PREFIX_RE.test(trimmed)) {
    return JSON.stringify({
      ok: false,
      code: `HTTP_${status}_HTML`,
      message: `接口返回了非预期 HTML 响应（HTTP ${status}），默认模式下已按 fail-closed 拦截且未静默回退。`,
    })
  }
  return trimmed
}

export function buildCsmFunnelQuery(params: CsmFunnelQueryParams): string {
  const parts = [
    `studyId=${params.studyId}`,
    `metric=${params.metric}`,
    `overdispersionMethod=${params.overdispersionMethod}`,
  ]
  return parts.join('&')
}

function unwrapEnvelope(payload: unknown): CsmFunnelEnvelope {
  if (!isRecord(payload) || payload.isSynthetic !== true || !('data' in payload)) {
    throw new Error('CSM funnel envelope contract mismatch')
  }
  if (!isCsmFunnelResult(payload.data)) {
    throw new Error('CSM funnel payload contract mismatch')
  }
  return {
    data: payload.data,
    fallbackActive: payload.fallbackActive === true,
  }
}

export async function fetchCsmFunnel(params: CsmFunnelQueryParams): Promise<CsmFunnelEnvelope> {
  const query = buildCsmFunnelQuery(params)
  const path = `/api/rbqm/csm/funnel?${query}`
  let res: Response
  try {
    res = await fetch(`${apiBaseUrl()}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    if (shouldCsmFallbackOnNetworkError(path)) {
      return { data: evaluateCsmFunnelStatic(query, false), fallbackActive: true }
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }

  const text = await res.text()
  if (res.ok) {
    if (!text.trim() || RAW_HTML_PREFIX_RE.test(text)) {
      throw new ApiError(502, sanitizeHttpErrorBody(res.status, text, 'invalid non-JSON response'))
    }
    const parsed = JSON.parse(text) as unknown
    return unwrapEnvelope(parsed)
  }

  if (shouldCsmFallbackOnStaticHostResponse(path, res, text)) {
    return { data: evaluateCsmFunnelStatic(query, false), fallbackActive: true }
  }
  throw new ApiError(res.status, sanitizeHttpErrorBody(res.status, text, res.statusText))
}

export async function fetchCsmFunnelExport(
  params: CsmFunnelQueryParams & { format: CsmExportFormat },
): Promise<CsmFunnelExportResult> {
  const baseQuery = buildCsmFunnelQuery(params)
  const fullQuery = `${baseQuery}&format=${params.format}`
  const path = `/api/rbqm/csm/funnel/export?${fullQuery}`
  const filename = csmFunnelExportFilename(params.studyId, params.metric, params.format)
  const accept = params.format === 'markdown' ? 'text/markdown' : 'application/json'

  let res: Response
  try {
    res = await fetch(`${apiBaseUrl()}${path}`, {
      method: 'GET',
      headers: { Accept: accept },
    })
  } catch (error) {
    if (shouldCsmFallbackOnNetworkError(path)) {
      const doc = evaluateCsmFunnelStatic(fullQuery, true)
      return {
        filename,
        format: params.format,
        fallbackActive: true,
        data: params.format === 'json' ? doc : undefined,
        content: params.format === 'markdown' ? renderCsmFunnelMarkdown(doc) : JSON.stringify(doc, null, 2),
      }
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }

  const text = await res.text()
  if (res.ok) {
    if (RAW_HTML_PREFIX_RE.test(text)) {
      throw new ApiError(502, sanitizeHttpErrorBody(res.status, text, 'unexpected HTML export'))
    }
    if (params.format === 'markdown') {
      if (!text.includes(CSM_FUNNEL_ARCHIVE_WATERMARK)) {
        throw new ApiError(502, 'CSM Markdown 导出缺少合成水印，已按 fail-closed 拦截。')
      }
      return {
        filename,
        format: 'markdown',
        fallbackActive: false,
        content: text,
      }
    }
    const parsed = JSON.parse(text) as unknown
    if (!isCsmFunnelResult(parsed)) {
      throw new ApiError(502, 'CSM JSON 导出契约校验失败。')
    }
    return {
      filename,
      format: 'json',
      fallbackActive: false,
      data: parsed,
      content: JSON.stringify(parsed, null, 2),
    }
  }

  if (shouldCsmFallbackOnStaticHostResponse(path, res, text)) {
    const doc = evaluateCsmFunnelStatic(fullQuery, true)
    return {
      filename,
      format: params.format,
      fallbackActive: true,
      data: params.format === 'json' ? doc : undefined,
      content: params.format === 'markdown' ? renderCsmFunnelMarkdown(doc) : JSON.stringify(doc, null, 2),
    }
  }

  throw new ApiError(res.status, sanitizeHttpErrorBody(res.status, text, res.statusText))
}

export function formatCsmFunnelError(error: unknown): { code: string | null; message: string } {
  if (error instanceof ApiError) {
    if (error.body) {
      if (RAW_HTML_PREFIX_RE.test(error.body)) {
        return {
          code: `HTTP_${error.status}_HTML`,
          message: `接口返回了非预期 HTML 响应（HTTP ${error.status}），已按 fail-closed 拦截。`,
        }
      }
      try {
        const parsed = JSON.parse(error.body) as { code?: unknown; message?: unknown }
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
          return {
            code: typeof parsed.code === 'string' ? parsed.code : null,
            message: parsed.message,
          }
        }
      } catch {
        // Not JSON; return sanitized text
      }
      return {
        code: error.status > 0 ? `HTTP_${error.status}` : 'API_UNAVAILABLE',
        message: error.body,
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

export function useCsmFunnel(params: CsmFunnelQueryParams) {
  return useQuery<CsmFunnelEnvelope>({
    queryKey: ['rbqm', 'csm-funnel', params.studyId, params.metric, params.overdispersionMethod],
    queryFn: () => fetchCsmFunnel(params),
    retry: false,
  })
}
