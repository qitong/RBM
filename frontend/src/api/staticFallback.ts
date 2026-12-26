const STATIC_FALLBACK_TRUE_VALUES = new Set(['1', 'true'])

/**
 * Explicit opt-in flag for static synthetic hosting (e.g. GitHub Pages).
 * Default online/backend builds leave VITE_RBQM_STATIC_FALLBACK unset and fail closed.
 */
export function isStaticFallbackEnabled(): boolean {
  const raw = (import.meta.env.VITE_RBQM_STATIC_FALLBACK ?? '').toString().trim().toLowerCase()
  return STATIC_FALLBACK_TRUE_VALUES.has(raw)
}

/**
 * Normalizes a request path and checks whether it belongs to the declared
 * read-only RBQM namespace allowed for static synthetic fallback.
 *
 * Intentionally online endpoints (including /api/ctq/*) are explicitly excluded.
 */
export function isStaticFallbackAllowedPath(path: string): boolean {
  if (typeof path !== 'string' || path.trim().length === 0) return false
  let pathname: string
  try {
    pathname = new URL(path, 'http://rbm.local').pathname
  } catch {
    return false
  }
  if (pathname === '/api/ctq' || pathname.startsWith('/api/ctq/')) {
    return false
  }
  return pathname === '/api/rbqm' || pathname.startsWith('/api/rbqm/')
}

const HTML_DOCUMENT_PREFIX_RE = /^<(?:!doctype\s+html\b|html(?:\s|>))/i

/**
 * Identifies a static-host HTTP 404 HTML response (e.g. GitHub Pages serving
 * 404.html when no API server exists).
 *
 * Strictly fail-closed guarantees:
 * - Only HTTP 404 qualifies (never 422, 500, 502, 503, etc.).
 * - application/json (or *+json) responses never qualify.
 * - Empty or whitespace-only responses never qualify.
 * - Plain-text bodies (e.g. "Not Found") and JSON-shaped payloads ({...} / [...])
 *   never qualify, even if Content-Type is text/html.
 * - Trimmed body MUST start with an HTML document prefix (<!doctype html / <html)
 *   AND Content-Type must be text/html or absent.
 */
export function isStaticHost404HtmlResponse(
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

export function shouldFallbackOnStaticHostResponse(
  path: string,
  res: Pick<Response, 'status' | 'headers'>,
  bodyText: string,
): boolean {
  return (
    isStaticFallbackEnabled()
    && isStaticFallbackAllowedPath(path)
    && isStaticHost404HtmlResponse(res, bodyText)
  )
}

export function shouldFallbackOnNetworkError(path: string): boolean {
  return isStaticFallbackEnabled() && isStaticFallbackAllowedPath(path)
}
