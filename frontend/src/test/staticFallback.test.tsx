import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BrowserRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DataSourceProvider } from '../context/DataSourceContext'
import App from '../App'
import { ApiError, apiGetStrict, apiSendStrict } from '../api/client'
import {
  isStaticFallbackAllowedPath,
  isStaticFallbackEnabled,
  isStaticHost404HtmlResponse,
  shouldFallbackOnNetworkError,
  shouldFallbackOnStaticHostResponse,
} from '../api/staticFallback'
import {
  SINGLE_REVIEW_ARCHIVE_WATERMARK,
  SUMMARY_ARCHIVE_WATERMARK,
  fetchResourceOptimizer,
  fetchReviewMarkdownExport,
  fetchReviewSummary,
  fetchReviewSummaryMarkdown,
} from '../api/hooks'
import {
  CAPA_EVIDENCE_ARCHIVE_WATERMARK,
  fetchCapaEvidence,
  fetchCapaEvidenceMarkdown,
} from '../rbqm/capaEvidenceStatic'
import { fetchBudgetBrief } from '../rbqm/budgetBriefStatic'
import offlineSnapshot from '../../public/api/rbqm-offline.json'

const GITHUB_PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

function html404Response(body = GITHUB_PAGES_404_HTML): Response {
  return new Response(body, {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })
}

function jsonErrorResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function mockPagesHost(fetchMock: ReturnType<typeof vi.fn>) {
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (init?.method && init.method.toUpperCase() !== 'GET') {
      throw new Error(`unexpected mutating request: ${init.method}`)
    }
    if (url.includes('api/rbqm-offline.json')) {
      return new Response(JSON.stringify(offlineSnapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }
    return html404Response()
  })
}

describe('staticFallback helper & fail-closed contract', () => {
  beforeEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
  })

  it('enables static fallback only for explicit "1" or "true"', () => {
    expect(isStaticFallbackEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '0'
    expect(isStaticFallbackEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = 'false'
    expect(isStaticFallbackEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    expect(isStaticFallbackEnabled()).toBe(true)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = 'true'
    expect(isStaticFallbackEnabled()).toBe(true)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = 'TRUE'
    expect(isStaticFallbackEnabled()).toBe(true)
  })

  it('allows only normalized /api/rbqm/* paths and explicitly excludes /api/ctq/*', () => {
    expect(isStaticFallbackAllowedPath('/api/rbqm/risks')).toBe(true)
    expect(isStaticFallbackAllowedPath('/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown')).toBe(true)
    expect(isStaticFallbackAllowedPath('/api/rbqm/capa/evidence-readiness?studyId=ALL&format=markdown')).toBe(true)

    expect(isStaticFallbackAllowedPath('/api/ctq/active')).toBe(false)
    expect(isStaticFallbackAllowedPath('/api/ctq/versions')).toBe(false)
    expect(isStaticFallbackAllowedPath('/api/rbqm/../ctq/active')).toBe(false)
    expect(isStaticFallbackAllowedPath('/api/sites')).toBe(false)
    expect(isStaticFallbackAllowedPath('')).toBe(false)
  })

  it('distinguishes static-host HTTP 404 HTML from JSON 404, 422, empty 404, and 5xx', () => {
    expect(isStaticHost404HtmlResponse(html404Response(), GITHUB_PAGES_404_HTML)).toBe(true)
    expect(
      isStaticHost404HtmlResponse(
        new Response(GITHUB_PAGES_404_HTML, { status: 404 }),
        GITHUB_PAGES_404_HTML,
      ),
    ).toBe(false)
    expect(
      isStaticHost404HtmlResponse(
        { status: 404, headers: new Headers() },
        '<!doctype html><html><body>404</body></html>',
      ),
    ).toBe(true)

    // Real backend JSON 404 / plain-text text/html 404 / 422 / empty 404 / 5xx must NEVER qualify
    const json404 = jsonErrorResponse(404, { ok: false, code: 'NOT_FOUND' })
    expect(isStaticHost404HtmlResponse(json404, JSON.stringify({ ok: false, code: 'NOT_FOUND' }))).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response('Not Found'), 'Not Found')).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response('  Not Found  '), '  Not Found  ')).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response('<div>404</div>'), '<div>404</div>')).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response(''), '')).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response('   '), '   ')).toBe(false)
    expect(isStaticHost404HtmlResponse(html404Response('{"ok":false}'), '{"ok":false}')).toBe(false)
    expect(
      isStaticHost404HtmlResponse(
        { status: 404, headers: new Headers({ 'Content-Type': 'text/plain; charset=utf-8' }) },
        GITHUB_PAGES_404_HTML,
      ),
    ).toBe(false)
    expect(
      isStaticHost404HtmlResponse(
        new Response(GITHUB_PAGES_404_HTML, { status: 422, headers: { 'Content-Type': 'text/html' } }),
        GITHUB_PAGES_404_HTML,
      ),
    ).toBe(false)
    expect(
      isStaticHost404HtmlResponse(
        new Response(GITHUB_PAGES_404_HTML, { status: 500, headers: { 'Content-Type': 'text/html' } }),
        GITHUB_PAGES_404_HTML,
      ),
    ).toBe(false)
    expect(
      isStaticHost404HtmlResponse(
        new Response(GITHUB_PAGES_404_HTML, { status: 503, headers: { 'Content-Type': 'text/html' } }),
        GITHUB_PAGES_404_HTML,
      ),
    ).toBe(false)

    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    expect(shouldFallbackOnStaticHostResponse('/api/rbqm/risks', html404Response(), GITHUB_PAGES_404_HTML)).toBe(true)
    expect(shouldFallbackOnStaticHostResponse('/api/ctq/active', html404Response(), GITHUB_PAGES_404_HTML)).toBe(false)
    expect(shouldFallbackOnNetworkError('/api/rbqm/risks')).toBe(true)
    expect(shouldFallbackOnNetworkError('/api/ctq/active')).toBe(false)
  })

  it('SYN positive: falls back deterministically on GitHub Pages HTTP 404 HTML across all 3 entrypoints when flag=1 or true', async () => {
    for (const flagValue of ['1', 'true']) {
      import.meta.env.VITE_RBQM_STATIC_FALLBACK = flagValue
      const fetchMock = vi.fn()
      mockPagesHost(fetchMock)
      vi.stubGlobal('fetch', fetchMock)

      // 1) apiGetStrict
      const risks = await apiGetStrict<{
        fallbackActive: boolean
        isSynthetic: boolean
        disclaimer: string
        data: Array<{ studyId: string }>
      }>('/api/rbqm/risks')
      expect(risks.fallbackActive).toBe(true)
      expect(risks.isSynthetic).toBe(true)
      expect(risks.disclaimer).toContain('合成')
      expect(risks.data.length).toBeGreaterThan(0)
      expect(risks.data.every((item) => item.studyId.startsWith('SYN-'))).toBe(true)

      // 2) fetchCapaEvidenceMarkdown + fetchCapaEvidence
      const capaMd = await fetchCapaEvidenceMarkdown('SYN-STUDY-001', null)
      expect(capaMd.isSynthetic).toBe(true)
      expect(capaMd.readOnly).toBe(true)
      expect(capaMd.studyFilter).toBe('SYN-STUDY-001')
      expect(capaMd.markdown).toContain(CAPA_EVIDENCE_ARCHIVE_WATERMARK)
      expect(capaMd.markdown).toContain('studyFilter: SYN-STUDY-001')

      const capaJson = await fetchCapaEvidence('SYN-STUDY-001', null)
      expect(capaJson.fallbackActive).toBe(true)
      expect(capaJson.data.studyFilter).toBe('SYN-STUDY-001')

      // 3) fetchReviewMarkdownExport (404 HTML on both /export?format=markdown and /reviews/:id)
      const reviewMd = await fetchReviewMarkdownExport('RSK-KRI-HIST')
      expect(reviewMd.isSynthetic).toBe(true)
      expect(reviewMd.readOnly).toBe(true)
      expect(reviewMd.subjectId).toBe('RSK-KRI-HIST')
      expect(reviewMd.markdown).toContain(SINGLE_REVIEW_ARCHIVE_WATERMARK)
      expect(reviewMd.markdown).toContain('SYN-STUDY-001')

      // 4) Additional RBQM read-only static readers on 404 HTML
      const summaryMd = await fetchReviewSummaryMarkdown('SYN-STUDY-001')
      expect(summaryMd.markdown).toContain(SUMMARY_ARCHIVE_WATERMARK)
      const summaryEnv = await fetchReviewSummary('SYN-STUDY-001')
      expect(summaryEnv.fallbackActive).toBe(true)
      const optimizerEnv = await fetchResourceOptimizer('SYN-STUDY-OPT-001', 26)
      expect(optimizerEnv.fallbackActive).toBe(true)
      const briefEnv = await fetchBudgetBrief('studyId=SYN-STUDY-OPT-001')
      expect(briefEnv.fallbackActive).toBe(true)

      // Zero mutating requests
      for (const call of fetchMock.mock.calls) {
        const method = (call[1]?.method ?? 'GET').toUpperCase()
        expect(method).toBe('GET')
      }
    }
  })

  it('resolves only known synthetic risk details from a Pages 404 HTML response', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const fetchMock = vi.fn()
    mockPagesHost(fetchMock)
    vi.stubGlobal('fetch', fetchMock)
    const known = await apiGetStrict<{ data: { risk: { id: string; studyId: string } } }>('/api/rbqm/risks/RSK-KRI-MISSING')
    expect(known.data.risk).toMatchObject({ id: 'RSK-KRI-MISSING', studyId: 'SYN-STUDY-001' })
    const legacy = await apiGetStrict<{ data: { risk: { id: string; exceedanceCount?: number } } }>('/api/rbqm/risks/RSK-KRI-101')
    expect(legacy.data.risk.id).toBe('RSK-KRI-101')
    expect(legacy.data.risk.exceedanceCount).toBeUndefined()
    const unknown = await apiGetStrict<{ data: unknown }>('/api/rbqm/risks/RSK-UNKNOWN')
    expect(unknown.data).toBeNull()
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(true)

    for (const response of [jsonErrorResponse(404, { code: 'NOT_FOUND' }), jsonErrorResponse(422, { code: 'INVALID' }), new Response('Not Found', { status: 404 }), new Response('error', { status: 500 })]) {
      const strictFetch = vi.fn().mockResolvedValue(response)
      vi.stubGlobal('fetch', strictFetch)
      await expect(apiGetStrict('/api/rbqm/risks/RSK-KRI-MISSING')).rejects.toBeInstanceOf(ApiError)
      expect(strictFetch).toHaveBeenCalledTimes(1)
    }
  })

  it('SYN fail-closed #1: never falls back on HTTP 404 HTML when VITE_RBQM_STATIC_FALLBACK is unset', async () => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    const fetchMock = vi.fn().mockImplementation(async () => html404Response())
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiGetStrict('/api/rbqm/risks')).rejects.toMatchObject({ status: 404 })
    await expect(fetchCapaEvidenceMarkdown('SYN-STUDY-001', null)).rejects.toMatchObject({ status: 404 })
    await expect(fetchReviewMarkdownExport('RSK-KRI-HIST')).rejects.toMatchObject({ status: 404 })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(false)
  })

  it('SYN fail-closed #2: never falls back on backend application/json 404 or 422 even when flag=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    for (const status of [404, 422]) {
      const fetchMock = vi.fn().mockImplementation(async () =>
        jsonErrorResponse(status, {
          ok: false,
          code: status === 404 ? 'RECORD_NOT_FOUND' : 'NON_SYNTHETIC_STUDY',
          message: 'real backend error',
        }),
      )
      vi.stubGlobal('fetch', fetchMock)

      await expect(apiGetStrict('/api/rbqm/risks/RSK-UNKNOWN')).rejects.toMatchObject({ status })
      await expect(fetchCapaEvidenceMarkdown('SYN-STUDY-001', null)).rejects.toMatchObject({ status })
      await expect(fetchReviewMarkdownExport('RSK-KRI-HIST')).rejects.toMatchObject({ status })
      await expect(fetchCapaEvidence('SYN-STUDY-001', null)).rejects.toMatchObject({ status })
      await expect(fetchReviewSummary('SYN-STUDY-001')).rejects.toMatchObject({ status })
      await expect(fetchReviewSummaryMarkdown('SYN-STUDY-001')).rejects.toMatchObject({ status })
      await expect(fetchResourceOptimizer('SYN-STUDY-OPT-001', 26)).rejects.toMatchObject({ status })
      await expect(fetchBudgetBrief('studyId=SYN-STUDY-OPT-001')).rejects.toMatchObject({ status })

      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(false)
    }

    // Invalid non-SYN study still fails closed with 422
    await expect(fetchCapaEvidenceMarkdown('REAL-STUDY-01', null)).rejects.toMatchObject({ status: 422 })
  })

  it('SYN fail-closed #3: never falls back on plain-text text/html 404, empty 404, or 5xx responses even when flag=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const cases = [
      { label: 'plain-text Not Found with text/html 404', make: () => html404Response('Not Found'), expectedStatus: 404 },
      { label: 'empty 404', make: () => html404Response(''), expectedStatus: 404 },
      {
        label: '500 html',
        make: () => new Response('<html>500</html>', { status: 500, headers: { 'Content-Type': 'text/html' } }),
        expectedStatus: 500,
      },
      {
        label: '503 html',
        make: () => new Response('<html>503</html>', { status: 503, headers: { 'Content-Type': 'text/html' } }),
        expectedStatus: 503,
      },
    ]

    for (const c of cases) {
      const fetchMock = vi.fn().mockImplementation(async () => c.make())
      vi.stubGlobal('fetch', fetchMock)

      await expect(apiGetStrict('/api/rbqm/risks'), c.label).rejects.toMatchObject({ status: c.expectedStatus })
      await expect(fetchCapaEvidenceMarkdown('SYN-STUDY-001', null), c.label).rejects.toMatchObject({
        status: c.expectedStatus,
      })
      await expect(fetchReviewMarkdownExport('RSK-KRI-HIST'), c.label).rejects.toMatchObject({
        status: c.expectedStatus,
      })
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(false)
    }
  })

  it('SYN fail-closed #4: intentionally online /api/ctq/* endpoints stay excluded even when flag=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const htmlMock = vi.fn().mockImplementation(async () => html404Response())
    vi.stubGlobal('fetch', htmlMock)

    await expect(apiGetStrict('/api/ctq/active')).rejects.toBeInstanceOf(ApiError)
    await expect(apiGetStrict('/api/ctq/active')).rejects.toMatchObject({ status: 404 })
    await expect(apiGetStrict('/api/ctq/versions')).rejects.toMatchObject({ status: 404 })
    await expect(apiGetStrict('/api/rbqm/../ctq/active')).rejects.toMatchObject({ status: 404 })
    await expect(apiSendStrict('/api/ctq/active')).rejects.toMatchObject({ status: 404 })
    expect(htmlMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(false)

    const netMock = vi.fn().mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', netMock)
    await expect(apiGetStrict('/api/ctq/active')).rejects.toMatchObject({ status: 0 })
    expect(netMock.mock.calls.some((call) => String(call[0]).includes('rbqm-offline.json'))).toBe(false)
  })

  it('SPA /RBM/ routing: BrowserRouter basename="/RBM" resolves deep subroutes and root audit-review links directly', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const fetchMock = vi.fn()
    mockPagesHost(fetchMock)
    vi.stubGlobal('fetch', fetchMock)

    const routes: Array<{ url: string; heading: string }> = [
      { url: '/RBM/capa/evidence', heading: 'CAPA 闭环证据' },
      {
        url: '/RBM/thresholds/audit-checklist?studyId=SYN-FICTION-MIST-001&diffCategory=ALL',
        heading: '跨源阈值续审清单',
      },
      { url: '/RBM/review', heading: '监查复盘' },
      {
        url: '/RBM/?auditReview=1&studyId=SYN-FICTION-MIST-001&diffCategory=ALL',
        heading: '跨源阈值续审清单',
      },
    ]

    for (const route of routes) {
      window.history.replaceState({}, '', route.url)
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const view = render(
        <QueryClientProvider client={client}>
          <DataSourceProvider>
            <BrowserRouter basename="/RBM">
              <App />
            </BrowserRouter>
          </DataSourceProvider>
        </QueryClientProvider>,
      )
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(route.heading)
      view.unmount()
    }
  })
})
