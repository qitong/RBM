import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DataSourceProvider } from '../context/DataSourceContext'
import App from '../App'
import QtlPredictiveMonitor from '../components/QtlPredictiveMonitor'
import {
  fetchQtlMonitor,
  fetchQtlMonitorExport,
  formatQtlMonitorError,
} from '../rbqm/qtlPredictive'
import {
  QTL_DISCLAIMER,
  QTL_EXCHANGEABILITY_DISCLAIMER,
  QTL_PRIOR_SELECTION_DECISION_REF,
  QTL_PRIOR_SELECTION_NOTE,
  QTL_PRIOR_SELECTION_STATUS,
  computeMinBreachEventsExact,
  computeTemporalDriftStatic,
  evaluateQtlMonitorStatic,
  isQtlStaticFallbackFlagEnabled,
  renderQtlMonitorMarkdownStatic,
} from '../rbqm/qtlPredictiveStatic'

const GITHUB_PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function renderWithQuery(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

function stubDownloads() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:qtl-unit' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined })
  }
  let seq = 0
  const blobs = new Map<string, Blob>()
  const downloads: Array<{ download: string; href: string }> = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    seq += 1
    const url = `blob:qtl-unit-${seq}`
    if (obj instanceof Blob) blobs.set(url, obj)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ download: this.download, href: this.href })
  })
  return { blobs, downloads }
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'))
    reader.readAsText(blob)
  })
}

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

describe('QtlPredictiveMonitor static math, strict fallback contract, and UI', () => {
  it('mounts /qtl-monitor route and nav item in App without modifying shared route contracts', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <DataSourceProvider>
          <MemoryRouter initialEntries={['/qtl-monitor']}>
            <App />
          </MemoryRouter>
        </DataSourceProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('研究级 QTL 预测预警')
    expect(screen.getByRole('link', { name: '研究级 QTL 预测预警' })).toBeInTheDocument()
  })

  it('reproduces all 5 #90 scenarios and Decimal ceiling float traps accurately in TypeScript static mirror', () => {
    expect(computeMinBreachEventsExact(200, 0.125)).toBe(25)
    expect(computeMinBreachEventsExact(100, 0.14)).toBe(14)
    expect(computeMinBreachEventsExact(300, 0.07)).toBe(21)

    const a = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-INTERIM-A' })
    expect(a.minBreachEventsMStar).toBe(25)
    expect(a.remainingBreachThresholdKStar).toBe(14)
    expect(a.posteriorMean).toBe(0.1139)
    expect(a.posteriorSd).toBe(0.0315)
    expect(a.breachProbJeffreys).toBe(0.2953)
    expect(a.breachProbUniform).toBe(0.3252)
    expect(a.predictiveBand).toBe('secondary_prob_warning')
    expect(a.temporalDriftDetected).toBe(true)
    expect(a.driftZ).toBe(2.2372)
    expect(a.priorSelectionStatus).toBe(QTL_PRIOR_SELECTION_STATUS)
    expect(a.priorSelectionDecisionRef).toBe(QTL_PRIOR_SELECTION_DECISION_REF)
    expect(a.readOnlyPriorViewSwitchEnabled).toBe(true)

    const b = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-EARLY-B' })
    expect(b.remainingBreachThresholdKStar).toBe(21)
    expect(b.posteriorMean).toBe(0.1098)
    expect(b.posteriorSd).toBe(0.0482)
    expect(b.breachProbJeffreys).toBe(0.3261)
    expect(b.breachProbUniform).toBe(0.3898)
    expect(b.priorSensitivityDelta).toBe(0.0637)

    const c = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-NEAR-C' })
    expect(c.remainingBreachThresholdKStar).toBe(9)
    expect(c.breachProbJeffreys).toBe(0.7134)
    expect(c.breachProbUniform).toBe(0.7341)
    expect(c.predictiveBand).toBe('action_prob_alert')

    const d = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-DONE-D' })
    expect(d.remainingSubjectsNRem).toBe(0)
    expect(d.breachProbJeffreys).toBe(1)
    expect(d.breachProbUniform).toBe(1)

    const e = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-ZERO-E' })
    expect(e.remainingBreachThresholdKStar).toBe(25)
    expect(e.posteriorMean).toBe(0.0098)
    expect(e.breachProbJeffreys).toBe(0.0001)
    expect(e.predictiveBand).toBe('within_secondary_limit')

    const ctqEmpty = evaluateQtlMonitorStatic({ sourceStore: 'ctq', scenarioId: 'SYN-QTL-INTERIM-A' })
    expect(ctqEmpty.hasApprovedProportionQtl).toBe(false)
    expect(ctqEmpty.fellBackToRbqm).toBe(false)
    expect(ctqEmpty.physicalSeparationMaintained).toBe(true)
    expect(ctqEmpty.threshold).toBeNull()
  })

  it('enforces strict VITE_RBQM_STATIC_FALLBACK === "1" + 404 text/html HTML-prefix fallback and never leaks raw HTML', async () => {
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = 'true'
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '0'
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = ' 1 '
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1 '
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = ' 1'
    expect(isQtlStaticFallbackFlagEnabled()).toBe(false)
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    expect(isQtlStaticFallbackFlagEnabled()).toBe(true)

    // 1) Flag OFF or whitespace-padded ' 1 ' + 404 HTML -> fail closed, no raw HTML leaked
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        new Response(GITHUB_PAGES_404_HTML, {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      ),
    )
    let caught: unknown = null
    try {
      await fetchQtlMonitor({ scenarioId: 'SYN-QTL-INTERIM-A' })
    } catch (error) {
      caught = error
    }
    expect(caught).not.toBeNull()
    const formatted = formatQtlMonitorError(caught)
    expect(formatted.message).not.toContain('<html>')
    expect(formatted.message).not.toContain('<!DOCTYPE')

    import.meta.env.VITE_RBQM_STATIC_FALLBACK = ' 1 '
    await expect(fetchQtlMonitor({ scenarioId: 'SYN-QTL-INTERIM-A' })).rejects.toMatchObject({ status: 404 })

    // 2) Flag === '1' + 404 HTML -> static fallback for rbqm and explicit empty state for ctq
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const rbqmRes = await fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' })
    expect(rbqmRes.fallbackActive).toBe(true)
    expect(rbqmRes.data.breachProbJeffreys).toBe(0.2953)

    const ctqRes = await fetchQtlMonitor({ sourceStore: 'ctq', scenarioId: 'SYN-QTL-INTERIM-A' })
    expect(ctqRes.fallbackActive).toBe(true)
    expect(ctqRes.data.hasApprovedProportionQtl).toBe(false)
    expect(ctqRes.data.fellBackToRbqm).toBe(false)

    const mdExport = await fetchQtlMonitorExport(
      { sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' },
      'markdown',
      rbqmRes.data,
    )
    expect(mdExport.fallbackActive).toBe(true)
    expect(mdExport.content).toContain(QTL_DISCLAIMER)
    expect(mdExport.content).toContain(QTL_EXCHANGEABILITY_DISCLAIMER)
    expect(mdExport.content).toContain(QTL_PRIOR_SELECTION_NOTE)

    // 3) Flag === '1' + JSON 404 / JSON 422 / 500 HTML / plain-text 404 -> strictly fail closed!
    for (const badResponse of [
      new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'missing' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response(JSON.stringify({ ok: false, code: 'NON_SYNTHETIC_STUDY', message: 'rejected' }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      }),
      new Response('<html><body>500 error</body></html>', {
        status: 500,
        headers: { 'Content-Type': 'text/html' },
      }),
      new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/html' },
      }),
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(badResponse))
      await expect(fetchQtlMonitor({ scenarioId: 'SYN-QTL-INTERIM-A' })).rejects.toThrow()
    }

    // 4) Flag === '1' + network TypeError (fetch throws) -> strictly fail closed for monitor AND exports (NO fallback!)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
    )
    await expect(
      fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }),
    ).rejects.toMatchObject({ status: 0 })
    await expect(
      fetchQtlMonitor({ sourceStore: 'ctq', scenarioId: 'SYN-QTL-INTERIM-A' }),
    ).rejects.toMatchObject({ status: 0 })
    await expect(
      fetchQtlMonitorExport({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }, 'json', rbqmRes.data),
    ).rejects.toMatchObject({ status: 0 })
    await expect(
      fetchQtlMonitorExport({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }, 'markdown', rbqmRes.data),
    ).rejects.toMatchObject({ status: 0 })

    // UI under VITE_RBQM_STATIC_FALLBACK === '1' also surfaces explicit error alert on network TypeError instead of static data
    renderWithQuery(<QtlPredictiveMonitor />)
    await waitFor(() => {
      expect(screen.getByTestId('qtl-error-panel')).toBeInTheDocument()
    })
    expect(screen.getByTestId('qtl-error-panel')).toHaveTextContent('Failed to fetch')
    expect(screen.queryByTestId('qtl-dual-priors')).toBeNull()
    expect(screen.queryByTestId('qtl-fallback-badge')).toBeNull()
  })

  it('renders dual priors, confirmed prior notice, drift diagnostics, CtQ empty state, print sheet, and race-safe export', async () => {
    const dl = stubDownloads()
    const slowMd = createDeferred<Response>()
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => undefined)

    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const parsed = new URL(raw, 'http://localhost')
      const sourceStore = (parsed.searchParams.get('sourceStore') ?? 'rbqm') as 'rbqm' | 'ctq'
      const scenarioId = (parsed.searchParams.get('scenarioId') ?? 'SYN-QTL-INTERIM-A') as
        | 'SYN-QTL-INTERIM-A'
        | 'SYN-QTL-EARLY-B'
        | 'SYN-QTL-NEAR-C'
        | 'SYN-QTL-DONE-D'
        | 'SYN-QTL-ZERO-E'
      const defaultPrior = (parsed.searchParams.get('defaultPrior') ?? 'jeffreys') as 'jeffreys' | 'uniform'
      const doc = evaluateQtlMonitorStatic({ sourceStore, scenarioId, defaultPrior })

      if (parsed.pathname.endsWith('/export')) {
        const format = parsed.searchParams.get('format') ?? 'json'
        if (format === 'markdown' && scenarioId === 'SYN-QTL-INTERIM-A') {
          return slowMd.promise
        }
        if (format === 'markdown') {
          return new Response(renderQtlMonitorMarkdownStatic(doc, '2027-01-02T10:00:00Z'), {
            status: 200,
            headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
          })
        }
        return new Response(JSON.stringify({ ok: true, format: 'json', exportedAt: '2027-01-02T10:00:00Z', ...doc }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      return new Response(
        JSON.stringify({
          ok: true,
          isSynthetic: true,
          dataSourceMode: 'synthetic',
          disclaimer: QTL_DISCLAIMER,
          fallbackActive: false,
          data: doc,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithQuery(<QtlPredictiveMonitor />)

    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.2953')
    })
    expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('0.3252')
    expect(screen.getByTestId('qtl-post-mean-jeffreys')).toHaveTextContent('0.1139')
    expect(screen.getByTestId('qtl-post-sd-jeffreys')).toHaveTextContent('0.0315')
    expect(screen.getByTestId('qtl-drift-badge')).toHaveTextContent('检出显著时间漂移（后半程上升，|z| > 2.0）')
    expect(screen.getByTestId('qtl-drift-badge')).toHaveAttribute('data-drift-state', 'drift_upward')
    expect(screen.getByTestId('qtl-drift-z')).toHaveTextContent('+2.2372')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('默认采用 Jeffreys Beta(0.5, 0.5)')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('msg_01MBB20C8W4EHN2EKTS9DJKF7P')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('msg_01MBB20CAP70JE5BCHD27KJJSC')
    for (const stale of ['尚无最终定案', '尚未在原评审线程最终定案', '待原评审线程定案', '可逆试验假设']) {
      expect(document.body.textContent).not.toContain(stale)
    }

    // Zero mutating controls
    expect(screen.queryByRole('button', { name: /修改阈值|保存阈值|创建风险|生成工单/ })).toBeNull()

    // Race-safe export: start Scenario A markdown (slow), switch to Scenario C, resolve stale Scenario A -> MUST NOT download Scenario A!
    fireEvent.click(screen.getByTestId('qtl-export-markdown'))
    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-NEAR-C'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.7134')
    })
    slowMd.resolve(
      new Response(
        renderQtlMonitorMarkdownStatic(evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-INTERIM-A' }), '2027-01-02T10:00:00Z'),
        { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
      ),
    )
    await Promise.resolve()
    expect(dl.downloads).toHaveLength(0)

    // Now export Scenario C Markdown -> downloads cleanly with Scenario C values
    fireEvent.click(screen.getByTestId('qtl-export-markdown'))
    await waitFor(() => {
      expect(dl.downloads).toHaveLength(1)
    })
    expect(dl.downloads[0].download).toContain('SYN-QTL-NEAR-C')
    const blob = dl.blobs.get(dl.downloads[0].href)!
    const text = await readBlobText(blob)
    expect(text).toContain('breachProbJeffreys: 0.7134')
    expect(text).toContain(QTL_EXCHANGEABILITY_DISCLAIMER)
    expect(text).toContain(QTL_PRIOR_SELECTION_NOTE)
    expect(text).not.toContain('尚无最终定案')
    expect(text).not.toContain('可逆试验假设')

    // Switch to CtQ source -> explicit empty state, no RBQM fallback
    fireEvent.click(screen.getByTestId('qtl-source-ctq'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-ctq-empty-state')).toBeInTheDocument()
    })
    expect(within(screen.getByTestId('qtl-ctq-empty-state')).getByText(/hasApprovedProportionQtl = false/)).toBeInTheDocument()
    expect(screen.queryByTestId('qtl-dual-priors')).toBeNull()

    // Open read-only print sheet
    fireEvent.click(screen.getByTestId('qtl-print-view'))
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('qtl-print-sheet')).toBeInTheDocument()
  })

  it('supports reversible Uniform prior toggle and export error recovery without leaking raw HTML', async () => {
    const dl = stubDownloads()
    let failExportOnce = true

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        const defaultPrior = (parsed.searchParams.get('defaultPrior') ?? 'jeffreys') as 'jeffreys' | 'uniform'
        const doc = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-EARLY-B', defaultPrior })

        if (parsed.pathname.endsWith('/export')) {
          if (failExportOnce) {
            failExportOnce = false
            return new Response('<html><body>500 Server Error</body></html>', {
              status: 500,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            })
          }
          return new Response(JSON.stringify({ ok: true, format: 'json', exportedAt: '2027-01-02T10:00:00Z', ...doc }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }

        return new Response(
          JSON.stringify({
            ok: true,
            isSynthetic: true,
            dataSourceMode: 'synthetic',
            disclaimer: QTL_DISCLAIMER,
            fallbackActive: false,
            data: doc,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    renderWithQuery(<QtlPredictiveMonitor />)
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.3261')
    })

    // Reversible toggle to Uniform keeps both Jeffreys and Uniform cards visible side-by-side
    fireEvent.click(screen.getByTestId('qtl-prior-toggle-uniform'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('0.3898')
    })
    expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.3261')

    // Trigger JSON export failure (500 HTML) -> sanitized error, no raw HTML leaked, retry succeeds
    fireEvent.click(screen.getByTestId('qtl-export-json'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-export-error')).toBeInTheDocument()
    })
    expect(screen.getByTestId('qtl-export-error').textContent).not.toContain('<html>')
    expect(screen.getByTestId('qtl-export-retry')).toHaveTextContent('重试导出 JSON')

    fireEvent.click(screen.getByTestId('qtl-export-retry'))
    await waitFor(() => {
      expect(dl.downloads).toHaveLength(1)
    })
    expect(screen.queryByTestId('qtl-export-error')).toBeNull()
  })

  it('D-01/D-02/D-05 regressions: downward drift copy & amber badge, unavailable neutral badge, and countsOverridden Markdown', async () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => undefined)

    // D-01: TS static mirror matches Python verbatim on upward vs downward drift
    const upDrift = computeTemporalDriftStatic(
      { earlyEvents: 2, earlyEvaluated: 50, lateEvents: 9, lateEvaluated: 50 },
      100,
    )
    expect(upDrift.available).toBe(true)
    expect(upDrift.temporalDriftDetected).toBe(true)
    expect(upDrift.driftZ).toBe(2.2372)
    expect(upDrift.interpretation).toBe(
      '检出显著时间漂移（后半程上升，z_drift = +2.2372，|z| > 2.0）：前半程 2/50（4.0%）对比后半程 9/50（18.0%），提示可换性假设可能受损，请人工核查近期偏离恶化或方案变化。',
    )

    const downDrift = computeTemporalDriftStatic(
      { earlyEvents: 12, earlyEvaluated: 50, lateEvents: 1, lateEvaluated: 50 },
      100,
    )
    expect(downDrift.available).toBe(true)
    expect(downDrift.temporalDriftDetected).toBe(true)
    expect(downDrift.driftZ).toBe(-3.2709)
    expect(downDrift.interpretation).not.toContain('近期偏离恶化')
    expect(downDrift.interpretation).toBe(
      '检出显著时间漂移（后半程下降，z_drift = -3.2709，|z| > 2.0）：前半程 12/50（24.0%）对比后半程 1/50（2.0%），提示可换性假设可能受损，请人工核查是否属实际改善、延迟上报/裁决积压或方案变化。',
    )

    const unavailDrift = computeTemporalDriftStatic(null, 80)
    expect(unavailDrift.available).toBe(false)
    expect(unavailDrift.temporalDriftDetected).toBe(false)
    expect(unavailDrift.driftZ).toBeNull()

    // D-05: TS static Markdown renderer emits countsOverridden=false vs true + override annotation + driftAvailable
    const baseDoc = evaluateQtlMonitorStatic({ scenarioId: 'SYN-QTL-INTERIM-A' })
    const defaultMd = renderQtlMonitorMarkdownStatic(baseDoc, '2027-01-02T13:30:00Z')
    expect(defaultMd).toContain('- countsOverridden: false')
    expect(defaultMd).toContain('- driftAvailable: true')
    expect(defaultMd).not.toContain('已由自定义查询参数覆盖计数')

    const overriddenDoc = {
      ...baseDoc,
      countsOverridden: true,
      temporalDriftDetected: false,
      driftZ: null,
      drift: unavailDrift,
    }
    const overriddenMd = renderQtlMonitorMarkdownStatic(overriddenDoc, '2027-01-02T13:30:00Z')
    expect(overriddenMd).toContain('- countsOverridden: true')
    expect(overriddenMd).toContain('已由自定义查询参数覆盖计数，非默认情景原始计数')
    expect(overriddenMd).toContain('- driftAvailable: false')

    // D-01 UI: downward drift renders amber badge (NOT red upward badge, NOT 近期偏离恶化)
    const downwardDoc = {
      ...baseDoc,
      temporalDriftDetected: true,
      driftZ: downDrift.driftZ,
      drift: downDrift,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            isSynthetic: true,
            dataSourceMode: 'synthetic',
            disclaimer: QTL_DISCLAIMER,
            fallbackActive: false,
            data: downwardDoc,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    const { unmount } = renderWithQuery(<QtlPredictiveMonitor />)
    await waitFor(() => {
      expect(screen.getByTestId('qtl-drift-badge')).toHaveAttribute('data-drift-state', 'drift_downward')
    })
    const downBadge = screen.getByTestId('qtl-drift-badge')
    expect(downBadge).toHaveTextContent('检出显著时间漂移（后半程下降，|z| > 2.0）')
    expect(downBadge.style.backgroundColor).toBe('rgb(254, 243, 199)')
    expect(screen.getByTestId('qtl-drift-panel').textContent).not.toContain('近期偏离恶化')
    unmount()

    // D-02 UI: drift.available === false renders neutral grey badge & print sheet (NEVER green 未检出显著时间漂移)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            isSynthetic: true,
            dataSourceMode: 'synthetic',
            disclaimer: QTL_DISCLAIMER,
            fallbackActive: false,
            data: overriddenDoc,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    renderWithQuery(<QtlPredictiveMonitor />)
    await waitFor(() => {
      expect(screen.getByTestId('qtl-drift-badge')).toHaveAttribute('data-drift-state', 'unavailable')
    })
    const unavailBadge = screen.getByTestId('qtl-drift-badge')
    expect(unavailBadge).toHaveTextContent('未执行时间漂移检验（缺少分段计数）')
    expect(unavailBadge).not.toHaveTextContent('未检出显著时间漂移')
    expect(unavailBadge.style.backgroundColor).toBe('rgb(243, 244, 246)')

    fireEvent.click(screen.getByTestId('qtl-print-view'))
    expect(printSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('qtl-print-sheet')).toHaveTextContent('已由自定义查询参数覆盖计数')
    expect(screen.getByTestId('qtl-print-drift-summary')).toHaveTextContent(
      'available=false · 未执行时间漂移检验（缺少分段计数） · driftZ=null',
    )
  })
})
