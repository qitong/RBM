import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { DataSourceProvider } from '../context/DataSourceContext'
import CsmFunnelBoard from '../components/CsmFunnelBoard'
import { ApiError } from '../api/client'
import { fetchCsmFunnel, fetchCsmFunnelExport } from '../rbqm/csmFunnel'
import {
  CSM_FUNNEL_ARCHIVE_WATERMARK,
  CSM_FUNNEL_BANNER_DISCLAIMER,
  METHOD_ASSUMPTION_NOTE,
  evaluateCsmFunnelStatic,
  renderCsmFunnelMarkdown,
} from '../rbqm/csmFunnelStatic'

const GITHUB_PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

function renderBoard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <CsmFunnelBoard />
    </QueryClientProvider>,
  )
}

function envelopeResponse(rawQuery: string) {
  const data = evaluateCsmFunnelStatic(rawQuery, false)
  return new Response(
    JSON.stringify({
      ok: true,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
      disclaimer: data.disclaimer,
      configVersion: 'v1',
      inputBatchHash: data.inputBatchHash,
      fallbackActive: false,
      data,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
  )
}

function stubDownloadHooks() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => 'blob:csm-test',
    })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: () => undefined,
    })
  }
  let counter = 0
  const blobs = new Map<string, Blob>()
  const downloads: Array<{ download: string; href: string }> = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    counter += 1
    const url = `blob:csm-unit-${counter}`
    if (obj instanceof Blob) blobs.set(url, obj)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ download: this.download, href: this.href })
  })
  return { blobs, downloads }
}

describe('CsmFunnelBoard & static mirror unit suite', () => {
  beforeEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('registers /csm-funnel route and left navigation link in App', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <DataSourceProvider>
          <MemoryRouter initialEntries={['/csm-funnel']}>
            <App />
          </MemoryRouter>
        </DataSourceProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('CSM 样本量漏斗图')
    const navLink = screen.getByRole('link', { name: 'CSM 样本量漏斗图' })
    expect(navLink).toHaveAttribute('href', '/csm-funnel')
  })

  it('matches #89 §5 numerical benchmark and boundary cases in static mirror', () => {
    const doc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion')
    expect(doc.pooledRate).toBe(0.1308)
    expect(doc.phiRaw).toBe(3.297)
    expect(doc.phiWinsorized).toBe(1.2745)
    expect(doc.q10).toBe(-1.1701)
    expect(doc.q90).toBe(2.0042)
    expect(doc.inputBatchHash).toMatch(/^csm-syn-[0-9a-f]{16}$/)

    const s101 = doc.sites.find((s) => s.siteId === 'SYN-SITE-101')!
    expect(s101.zRaw).toBe(3.5493)
    expect(s101.zAdj).toBe(3.144)
    expect(s101.zAdjRawPhi).toBe(1.9547)
    expect(s101.ucl998).toBe(0.2971)
    expect(s101.fisherExactP).toBe(0.0003)
    expect(s101.band).toBe('action_998')
    expect(s101.bandRawPhi).toBe('within_95')

    const s106 = doc.sites.find((s) => s.siteId === 'SYN-SITE-106')!
    expect(s106.expectedEvents).toBe(0.6538)
    expect(s106.ucl95).toBe(0.4644)
    expect(s106.fisherExactP).toBe(0.5067)
    expect(s106.band).toBe('small_sample_exact_only')

    // Small pool + excluded n_i=0
    const small = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion')
    expect(small.smallSitePoolWarning).toBe(true)
    expect(small.excludedZeroDenominatorSites).toHaveLength(1)
    expect(small.excludedZeroDenominatorSites[0].errorCode).toBe('ERR_ZERO_DENOMINATOR')

    // m=2, p_hat=0, underdispersed clamp
    const m2 = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-EDGE&metric=two_site_pool_proportion')
    expect(m2.overdispersionBypassed).toBe(true)
    expect(m2.phiWinsorized).toBe(1)

    const zero = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-EDGE&metric=zero_event_proportion')
    expect(zero.zeroVarianceGuard).toBe(true)
    expect(zero.sites.every((s) => s.fisherExactP === 1)).toBe(true)

    const low = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-EDGE&metric=underdispersed_proportion')
    expect(low.phiClampedToOne).toBe(true)
    expect(low.phiWinsorized).toBe(1)

    // Fail-closed 422 in static query parser
    expect(() => evaluateCsmFunnelStatic('studyId=REAL-TRIAL-01')).toThrow(ApiError)
    expect(() => evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&override_p=0.5')).toThrow(ApiError)
    expect(() => evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&studyId=SYN-STUDY-FUNNEL-001')).toThrow(ApiError)
    expect(() => evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&format=pdf', true)).toThrow(ApiError)
  })

  it('renders funnel plot, selected estimator notice, site inspector, print sheet, and zero forbidden actions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        const qs = parsed.search.replace(/^\?/, '')
        if (parsed.pathname.endsWith('/export')) {
          const doc = evaluateCsmFunnelStatic(qs, true)
          if (parsed.searchParams.get('format') === 'markdown') {
            return new Response(renderCsmFunnelMarkdown(doc), {
              status: 200,
              headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
            })
          }
          return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          })
        }
        return envelopeResponse(qs)
      }),
    )

    renderBoard()

    expect(screen.getByTestId('csm-synthetic-banner')).toHaveTextContent(CSM_FUNNEL_BANNER_DISCLAIMER)
    const assumptionBanner = screen.getByTestId('csm-assumption-banner')
    expect(assumptionBanner).toHaveTextContent(METHOD_ASSUMPTION_NOTE)
    expect(assumptionBanner.textContent).toContain('2027-01-02 19:19')
    expect(assumptionBanner.textContent).toContain('msg_01MBB20C8W4EHN2EKTS9DJKF7P')
    expect(assumptionBanner.textContent).toContain('msg_01MBB20CAP70JE5BCHD27KJJSC')
    expect(assumptionBanner.textContent).not.toContain('可逆试验假设')
    expect(assumptionBanner.textContent).not.toContain('尚待')
    expect(assumptionBanner.textContent).not.toContain('待原评审')

    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })

    expect(screen.getByTestId('csm-pooled-rate')).toHaveTextContent('0.1308')
    expect(screen.getByTestId('csm-phi-win')).toHaveTextContent('1.2745')
    expect(screen.getByTestId('csm-phi-raw')).toHaveTextContent('3.2970')
    expect(screen.getByTestId('funnel-curve-ucl95')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-ucl998')).toBeInTheDocument()
    expect(screen.getByTestId('csm-band-badge-SYN-SITE-101')).toHaveTextContent('action_998')
    expect(screen.getByTestId('csm-band-badge-SYN-SITE-106')).toHaveTextContent('small_sample_exact_only')
    expect(screen.getByTestId('funnel-point-SYN-SITE-106').querySelector('[data-small-sample-badge="true"]')).not.toBeNull()

    // Select SYN-SITE-101 on SVG to inspect exact limits
    fireEvent.click(screen.getByTestId('funnel-point-SYN-SITE-101'))
    expect(screen.getByTestId('csm-selected-site-inspector')).toHaveTextContent('SYN-SITE-101')
    expect(screen.getByTestId('csm-selected-site-inspector')).toHaveTextContent('0.2971')

    // Switch overdispersion method to raw_pearson (reversible read-only toggle)
    fireEvent.change(screen.getByTestId('csm-method-select'), { target: { value: 'raw_pearson' } })
    await waitFor(() => {
      expect(screen.getByTestId('csm-band-badge-SYN-SITE-101')).toHaveTextContent('within_95')
    })

    // Toggle read-only print sheet with synthetic watermark
    fireEvent.click(screen.getByTestId('csm-print-toggle'))
    const printSheet = screen.getByTestId('csm-print-sheet')
    expect(printSheet).toHaveTextContent(CSM_FUNNEL_ARCHIVE_WATERMARK)
    expect(within(printSheet).getByRole('banner')).toHaveAttribute('data-print-watermark', 'true')

    // Zero forbidden workflow/escalation/ranking buttons
    expect(screen.queryByRole('button', { name: /一键升级|创建工单|自动根因|中心排名/ })).toBeNull()
  })

  it('enforces strict VITE_RBQM_STATIC_FALLBACK === "1" + 404 text/html fallback and never leaks raw HTML', async () => {
    const html404 = () =>
      new Response(GITHUB_PAGES_404_HTML, {
        status: 404,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })

    // 1) Flag === '1' + 404 text/html -> clean synthetic fallback
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal('fetch', vi.fn(async () => html404()))

    const env = await fetchCsmFunnel({
      studyId: 'SYN-STUDY-FUNNEL-001',
      metric: 'important_pd_proportion',
      overdispersionMethod: 'winsorized_10',
    })
    expect(env.fallbackActive).toBe(true)
    expect(env.data.pooledRate).toBe(0.1308)
    expect(env.data.phiWinsorized).toBe(1.2745)

    const mdExport = await fetchCsmFunnelExport({
      studyId: 'SYN-STUDY-FUNNEL-001',
      metric: 'important_pd_proportion',
      overdispersionMethod: 'winsorized_10',
      format: 'markdown',
    })
    expect(mdExport.fallbackActive).toBe(true)
    expect(mdExport.content).toContain(CSM_FUNNEL_ARCHIVE_WATERMARK)
    expect(mdExport.content).not.toContain('<!DOCTYPE html>')

    // 2) Flag === 'true' or whitespace-padded ' 1 ' (strictly not '1') + 404 text/html -> fail closed
    for (const invalidFlag of ['true', ' 1 ', '1 ', ' 1']) {
      import.meta.env.VITE_RBQM_STATIC_FALLBACK = invalidFlag
      await expect(
        fetchCsmFunnel({
          studyId: 'SYN-STUDY-FUNNEL-001',
          metric: 'important_pd_proportion',
          overdispersionMethod: 'winsorized_10',
        }),
      ).rejects.toMatchObject({ status: 404 })
      await expect(
        fetchCsmFunnelExport({
          studyId: 'SYN-STUDY-FUNNEL-001',
          metric: 'important_pd_proportion',
          overdispersionMethod: 'winsorized_10',
          format: 'markdown',
        }),
      ).rejects.toMatchObject({ status: 404 })
    }

    // 3) Flag unset + 404 text/html in UI -> fail closed and sanitized alert (zero raw HTML)
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    renderBoard()
    const alert = await screen.findByTestId('csm-error-alert')
    expect(alert.textContent).toContain('HTTP_404_HTML')
    expect(alert.textContent).not.toContain('<!DOCTYPE html>')
    expect(alert.textContent).not.toContain('<h1>404</h1>')

    // 4) Flag === '1' + JSON 422 / plain-text 404 / HTTP 500 -> fail closed
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: false, code: 'SYNTHETIC_STUDY_REQUIRED', message: 'real 422' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    await expect(
      fetchCsmFunnel({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
      }),
    ).rejects.toMatchObject({ status: 422 })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('Not Found', {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      ),
    )
    await expect(
      fetchCsmFunnel({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
      }),
    ).rejects.toMatchObject({ status: 404 })

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<html><body>500</body></html>', {
          status: 500,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      ),
    )
    await expect(
      fetchCsmFunnel({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
      }),
    ).rejects.toMatchObject({ status: 500 })

    // 5) Flag === '1' + network TypeError -> strictly fail closed for query, JSON export, and Markdown export
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    await expect(
      fetchCsmFunnel({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
      }),
    ).rejects.toMatchObject({ status: 0 })
    await expect(
      fetchCsmFunnelExport({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
        format: 'json',
      }),
    ).rejects.toMatchObject({ status: 0 })
    await expect(
      fetchCsmFunnelExport({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
        format: 'markdown',
      }),
    ).rejects.toMatchObject({ status: 0 })
  })

  it('guards in-flight exports with a race token when switching parameters mid-request', async () => {
    const { downloads } = stubDownloadHooks()
    let releaseStaleExport!: (res: Response) => void
    const staleExportPromise = new Promise<Response>((resolve) => {
      releaseStaleExport = resolve
    })

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        const qs = parsed.search.replace(/^\?/, '')
        if (parsed.pathname.endsWith('/export')) {
          return staleExportPromise
        }
        return Promise.resolve(envelopeResponse(qs))
      }),
    )

    renderBoard()
    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })

    // Kick off Markdown export for SYN-STUDY-FUNNEL-001
    fireEvent.click(screen.getByTestId('csm-export-markdown'))

    // Immediately switch study before export resolves
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-SMALLPOOL' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-small-pool-warning')).toBeInTheDocument()
    })

    // Resolve the stale export now; race token must discard it completely
    const staleDoc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion', true)
    await act(async () => {
      releaseStaleExport(
        new Response(renderCsmFunnelMarkdown(staleDoc), {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(downloads).toHaveLength(0)
    expect(screen.queryByTestId('csm-export-status')).toBeNull()
  })

  it('syncs non-empty warning messages, self-masking sites, and excluded zero-denominator sites across Markdown and print archive (D-03)', async () => {
    // 1) Static Markdown renderer positive & negative checks
    const baseDoc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion')
    const baseMd = renderCsmFunnelMarkdown(baseDoc)
    expect(baseMd).not.toContain('- smallSitePoolWarningMessage:')
    expect(baseMd).not.toContain('- overdispersionBypassReason:')
    expect(baseMd).not.toContain('- zeroVarianceGuardMessage:')

    const smallDoc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion')
    const smallMd = renderCsmFunnelMarkdown(smallDoc)
    expect(smallMd).toContain(`- smallSitePoolWarningMessage: ${smallDoc.smallSitePoolWarningMessage}`)
    expect(smallMd).not.toContain('- overdispersionBypassReason:')
    expect(smallMd).not.toContain('- zeroVarianceGuardMessage:')
    expect(smallMd).toContain('SYN-SITE-205')
    expect(smallMd).toContain('ERR_ZERO_DENOMINATOR')

    const m2Doc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-EDGE&metric=two_site_pool_proportion')
    const m2Md = renderCsmFunnelMarkdown(m2Doc)
    expect(m2Md).toContain(`- overdispersionBypassReason: ${m2Doc.overdispersionBypassReason}`)
    expect(m2Md).not.toContain('- smallSitePoolWarningMessage:')
    expect(m2Md).not.toContain('- zeroVarianceGuardMessage:')

    const zeroDoc = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-EDGE&metric=zero_event_proportion')
    const zeroMd = renderCsmFunnelMarkdown(zeroDoc)
    expect(zeroMd).toContain(`- overdispersionBypassReason: ${zeroDoc.overdispersionBypassReason}`)
    expect(zeroMd).toContain(`- smallSitePoolWarningMessage: ${zeroDoc.smallSitePoolWarningMessage}`)
    expect(zeroMd).toContain(`- zeroVarianceGuardMessage: ${zeroDoc.zeroVarianceGuardMessage}`)

    // 2) Print archive sheet positive & negative checks across studies
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        return envelopeResponse(parsed.search.replace(/^\?/, ''))
      }),
    )

    renderBoard()
    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('csm-print-toggle'))

    // Regular study SYN-STUDY-FUNNEL-001: self-masking delta shown, no warning/excluded blocks
    const basePrint = screen.getByTestId('csm-print-sheet')
    expect(within(basePrint).getByTestId('csm-print-method-divergence')).toHaveTextContent('SYN-SITE-101')
    expect(within(basePrint).queryByTestId('csm-print-small-pool-warning')).toBeNull()
    expect(within(basePrint).queryByTestId('csm-print-overdispersion-bypass')).toBeNull()
    expect(within(basePrint).queryByTestId('csm-print-zero-variance-guard')).toBeNull()
    expect(within(basePrint).queryByTestId('csm-print-excluded-sites')).toBeNull()

    // Small site pool (m=4) + 0/0 excluded site
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-SMALLPOOL' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-print-small-pool-warning')).toHaveTextContent(
        smallDoc.smallSitePoolWarningMessage!,
      )
    })
    const smallPrint = screen.getByTestId('csm-print-sheet')
    expect(within(smallPrint).getByTestId('csm-print-excluded-sites')).toHaveTextContent('SYN-SITE-205')
    expect(within(smallPrint).getByTestId('csm-print-excluded-sites')).toHaveTextContent('ERR_ZERO_DENOMINATOR')
    expect(within(smallPrint).queryByTestId('csm-print-overdispersion-bypass')).toBeNull()
    expect(within(smallPrint).queryByTestId('csm-print-zero-variance-guard')).toBeNull()

    // m=2 bypass -> zero_event
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-EDGE' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-print-overdispersion-bypass')).toHaveTextContent(
        m2Doc.overdispersionBypassReason!,
      )
    })
    expect(within(screen.getByTestId('csm-print-sheet')).queryByTestId('csm-print-zero-variance-guard')).toBeNull()

    fireEvent.change(screen.getByTestId('csm-metric-select'), {
      target: { value: 'zero_event_proportion' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-print-zero-variance-guard')).toHaveTextContent(
        zeroDoc.zeroVarianceGuardMessage!,
      )
    })
    expect(within(screen.getByTestId('csm-print-sheet')).getByTestId('csm-print-overdispersion-bypass')).toHaveTextContent(
      zeroDoc.overdispersionBypassReason!,
    )
  })

  it('hides 95%/99.8% asymptotic curves on m<=2, zeroVariance, or all-small-sample cohorts while keeping them for regular studies (D-04)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        return envelopeResponse(parsed.search.replace(/^\?/, ''))
      }),
    )

    renderBoard()
    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })

    // 1) Regular SYN-STUDY-FUNNEL-001 -> all 4 asymptotic curves shown, hidden-note absent
    expect(screen.getByTestId('funnel-curve-ucl95')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-lcl95')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-ucl998')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-lcl998')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-pooled-line')).toBeInTheDocument()
    expect(screen.queryByTestId('funnel-asymptotic-hidden-note')).toBeNull()

    // 2) m=2 overdispersionBypassed=true (zeroVarianceGuard=false) -> curves hidden, pooled line & points retained
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-EDGE' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-overdispersion-bypass')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('funnel-curve-ucl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-lcl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-ucl998')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-lcl998')).toBeNull()
    expect(screen.getByTestId('funnel-asymptotic-hidden-note')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-pooled-line')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-301')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-302')).toBeInTheDocument()

    // 3) zeroVarianceGuard=true -> curves hidden, pooled line & points retained
    fireEvent.change(screen.getByTestId('csm-metric-select'), {
      target: { value: 'zero_event_proportion' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-zero-variance-guard')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('funnel-curve-ucl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-ucl998')).toBeNull()
    expect(screen.getByTestId('funnel-asymptotic-hidden-note')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-pooled-line')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-301')).toBeInTheDocument()

    // 4) Synthetic m=3 cohort with zeroVarianceGuard=false & overdispersionBypassed=false where ALL sites are small_sample_exact_only
    cleanup()
    const baseSmall = evaluateCsmFunnelStatic('studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion')
    const allSmallExactPayload = {
      ...baseSmall,
      validSiteCount: 3,
      overdispersionBypassed: false,
      zeroVarianceGuard: false,
      sites: baseSmall.sites.slice(0, 3).map((site) => ({
        ...site,
        events: 1,
        denominator: 10,
        observedRate: 0.1,
        expectedEvents: 1.0,
        expectedNonEvents: 9.0,
        band: 'small_sample_exact_only' as const,
        bandLabel: '小样本精确守卫',
        bandWinsorized: 'small_sample_exact_only' as const,
        bandRawPhi: 'small_sample_exact_only' as const,
        asymptoticEligible: false,
        guardCodes: ['EXPECTED_EVENTS_BELOW_5'],
        guardReasons: ['期望事件数 n_i·p̂ = 1.00 < 5，不满足正态近似前提，强制走双侧 Fisher 精确检验。'],
      })),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            dataSourceMode: 'synthetic',
            isSynthetic: true,
            disclaimer: allSmallExactPayload.disclaimer,
            configVersion: 'v1',
            inputBatchHash: allSmallExactPayload.inputBatchHash,
            fallbackActive: false,
            data: allSmallExactPayload,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
        ),
      ),
    )

    renderBoard()
    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('funnel-curve-ucl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-lcl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-ucl998')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-lcl998')).toBeNull()
    expect(screen.getByTestId('funnel-asymptotic-hidden-note')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-pooled-line')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-201')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-202')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-203')).toBeInTheDocument()
  })
})
