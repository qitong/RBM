import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CsmFunnelBoard from '../src/components/CsmFunnelBoard'
import { fetchCsmFunnel, fetchCsmFunnelExport } from '../src/rbqm/csmFunnel'
import {
  CSM_FUNNEL_ARCHIVE_WATERMARK,
  CSM_FUNNEL_BANNER_DISCLAIMER,
  METHOD_ASSUMPTION_NOTE,
  SYNTHETIC_FUNNEL_DATASETS,
  evaluateCsmFunnelStatic,
  renderCsmFunnelMarkdown,
  type CsmFunnelResult,
  type CsmOverdispersionMethod,
} from '../src/rbqm/csmFunnelStatic'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const nativeFetch = globalThis.fetch.bind(globalThis)
const GITHUB_PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

type ProxyDelayRule = {
  matches: (url: URL) => boolean
  gate: Promise<void>
  onIntercepted?: () => void
}

let activeProxyRule: ProxyDelayRule | null = null
let recordedMethods: string[] = []

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function startApi(): Promise<{ port: number; proc: ChildProcess; planFile: string }> {
  const port = await freePort()
  const planFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-csm-')), 'plan.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: BACKEND, env: { ...process.env, RBM_CTQ_STORE: planFile }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  proc.stdout?.on('data', (chunk) => {
    log += chunk.toString()
  })
  proc.stderr?.on('data', (chunk) => {
    log += chunk.toString()
  })
  const started = Date.now()
  while (Date.now() - started < 15000) {
    if (proc.exitCode !== null) throw new Error(`API exited ${proc.exitCode}: ${log}`)
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return { port, proc, planFile }
    } catch {
      await delay(100)
    }
  }
  proc.kill()
  throw new Error(`API did not start: ${log}`)
}

async function startHttpProxy(
  upstreamPort: number,
  getRule: () => ProxyDelayRule | null,
): Promise<{ proxyPort: number; server: HttpServer }> {
  const server = createHttpServer(async (req, res) => {
    try {
      const reqPath = req.url ?? '/'
      const parsed = new URL(reqPath, `http://127.0.0.1:${upstreamPort}`)
      const rule = getRule()
      if (rule && rule.matches(parsed)) {
        const upstream = await nativeFetch(`http://127.0.0.1:${upstreamPort}${reqPath}`, {
          method: req.method ?? 'GET',
          headers: { Accept: req.headers.accept ?? '*/*' },
        })
        const bodyBuf = Buffer.from(await upstream.arrayBuffer())
        rule.onIntercepted?.()
        await rule.gate
        const headers: Record<string, string> = {}
        const ct = upstream.headers.get('content-type')
        if (ct) headers['content-type'] = ct
        const cd = upstream.headers.get('content-disposition')
        if (cd) headers['content-disposition'] = cd
        res.writeHead(upstream.status, headers)
        res.end(bodyBuf)
        return
      }
      const upstream = await nativeFetch(`http://127.0.0.1:${upstreamPort}${reqPath}`, {
        method: req.method ?? 'GET',
        headers: { Accept: req.headers.accept ?? '*/*' },
      })
      const bodyBuf = Buffer.from(await upstream.arrayBuffer())
      const headers: Record<string, string> = {}
      const ct = upstream.headers.get('content-type')
      if (ct) headers['content-type'] = ct
      const cd = upstream.headers.get('content-disposition')
      if (cd) headers['content-disposition'] = cd
      res.writeHead(upstream.status, headers)
      res.end(bodyBuf)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(err instanceof Error ? err.message : 'Proxy error')
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  const proxyPort = typeof address === 'object' && address ? address.port : 0
  return { proxyPort, server }
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read Blob'))
    reader.readAsText(blob)
  })
}

function stubDownloads() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => 'blob:csm-bb',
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
  const blobsByUrl = new Map<string, Blob>()
  const records: Array<{ download: string; href: string }> = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    counter += 1
    const url = `blob:csm-bb-${counter}`
    if (obj instanceof Blob) blobsByUrl.set(url, obj)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    records.push({ download: this.download, href: this.href })
  })
  return { blobsByUrl, records }
}

async function snapshotStores(port: number, planFile: string) {
  const getJson = async (p: string) => {
    const res = await nativeFetch(`http://127.0.0.1:${port}${p}`)
    return res.json()
  }
  return {
    ctqActive: await getJson('/api/ctq/active'),
    ctqFile: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
    rbqmThresholds: await getJson('/api/rbqm/thresholds'),
    rbqmRisks: await getJson('/api/rbqm/risks'),
    rbqmAudit: await getJson('/api/rbqm/audit'),
  }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('CSM funnel blackbox integration against live FastAPI', () => {
  let port = 0
  let proxyPort = 0
  let proc: ChildProcess | null = null
  let proxyServer: HttpServer | null = null
  let planFile = ''

  beforeAll(async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile
    const proxy = await startHttpProxy(port, () => activeProxyRule)
    proxyPort = proxy.proxyPort
    proxyServer = proxy.server

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const targetPort = activeProxyRule ? proxyPort : port
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${targetPort}${raw}`
      recordedMethods.push((init?.method ?? 'GET').toUpperCase())
      return nativeFetch(url, init)
    })
  }, 20000)

  afterEach(() => {
    activeProxyRule = null
    recordedMethods = []
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    cleanup()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    if (proxyServer) {
      proxyServer.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        proxyServer?.close(() => resolve())
      })
    }
    proc?.kill()
    vi.unstubAllGlobals()
  })

  it('drives CsmFunnelBoard live across benchmark, reversible estimator switch, boundary scenarios, and exports with zero writeback', async () => {
    const before = await snapshotStores(port, planFile)
    const { blobsByUrl, records } = stubDownloads()

    render(
      <Harness>
        <CsmFunnelBoard />
      </Harness>,
    )

    expect(screen.getByTestId('csm-synthetic-banner')).toHaveTextContent(CSM_FUNNEL_BANNER_DISCLAIMER)
    const assumptionBanner = screen.getByTestId('csm-assumption-banner')
    expect(assumptionBanner).toHaveTextContent(METHOD_ASSUMPTION_NOTE)
    expect(assumptionBanner.textContent).not.toContain('尚待')
    expect(assumptionBanner.textContent).not.toContain('可逆试验假设')

    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })

    // #89 §5 benchmark values from live FastAPI
    expect(screen.getByTestId('csm-pooled-rate')).toHaveTextContent('0.1308')
    expect(screen.getByTestId('csm-phi-win')).toHaveTextContent('1.2745')
    expect(screen.getByTestId('csm-phi-raw')).toHaveTextContent('3.2970')
    expect(screen.getByTestId('csm-band-badge-SYN-SITE-101')).toHaveTextContent('action_998')
    expect(screen.getByTestId('csm-band-badge-SYN-SITE-106')).toHaveTextContent('small_sample_exact_only')
    expect(screen.getByTestId('csm-method-divergence-note')).toHaveTextContent('SYN-SITE-101')
    expect(screen.getByTestId('funnel-curve-ucl95')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-ucl998')).toBeInTheDocument()
    expect(screen.queryByTestId('funnel-asymptotic-hidden-note')).toBeNull()

    // Open print archive sheet and verify D-03 sync across studies
    fireEvent.click(screen.getByTestId('csm-print-toggle'))
    expect(screen.getByTestId('csm-print-method-divergence')).toHaveTextContent('SYN-SITE-101')
    expect(screen.queryByTestId('csm-print-small-pool-warning')).toBeNull()
    expect(screen.queryByTestId('csm-print-excluded-sites')).toBeNull()

    // Export JSON & Markdown against live FastAPI and verify byte-exact parity with live endpoints
    fireEvent.click(screen.getByTestId('csm-export-json'))
    await waitFor(() => {
      expect(records).toHaveLength(1)
    })
    const jsonBlob = blobsByUrl.get(records[0].href)!
    const exportedJson = JSON.parse(await readBlobText(jsonBlob)) as CsmFunnelResult
    expect(exportedJson.studyId).toBe('SYN-STUDY-FUNNEL-001')
    expect(exportedJson.pooledRate).toBe(0.1308)
    expect(exportedJson.phiWinsorized).toBe(1.2745)

    expect(exportedJson.methodAssumptionStatus).toBe('owner_selected_default')
    expect(exportedJson.methodAssumptionNote).toBe(METHOD_ASSUMPTION_NOTE)

    fireEvent.click(screen.getByTestId('csm-export-markdown'))
    await waitFor(() => {
      expect(records).toHaveLength(2)
    })
    const mdBlob = blobsByUrl.get(records[1].href)!
    const exportedMd = await readBlobText(mdBlob)
    expect(exportedMd).toContain(CSM_FUNNEL_ARCHIVE_WATERMARK)
    expect(exportedMd).toContain(exportedJson.inputBatchHash)
    expect(exportedMd).toContain(METHOD_ASSUMPTION_NOTE)
    expect(exportedMd).not.toContain('尚待')
    expect(exportedMd).not.toContain('可逆试验假设')
    expect(exportedMd).toBe(renderCsmFunnelMarkdown(exportedJson))

    // Reversible read-only switch to raw_pearson shows self-masking on SYN-SITE-101 in both table and print sheet
    fireEvent.change(screen.getByTestId('csm-method-select'), { target: { value: 'raw_pearson' } })
    await waitFor(() => {
      const badges = screen.getAllByTestId('csm-band-badge-SYN-SITE-101')
      expect(badges).toHaveLength(2)
      for (const badge of badges) {
        expect(badge).toHaveTextContent('within_95')
      }
    })

    // Small site pool (m=4) + n_i=0 exclusion: curves stay visible & print sheet syncs warning + excluded site
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-SMALLPOOL' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-small-pool-warning')).toBeInTheDocument()
      expect(screen.getByTestId('csm-excluded-sites')).toHaveTextContent('SYN-SITE-205')
      expect(screen.getByTestId('csm-excluded-sites')).toHaveTextContent('ERR_ZERO_DENOMINATOR')
      expect(screen.getByTestId('csm-print-small-pool-warning')).toBeInTheDocument()
      expect(screen.getByTestId('csm-print-excluded-sites')).toHaveTextContent('SYN-SITE-205')
    })
    expect(screen.getByTestId('funnel-curve-ucl95')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-curve-ucl998')).toBeInTheDocument()
    expect(screen.queryByTestId('funnel-asymptotic-hidden-note')).toBeNull()

    // Edge study: m=2 bypass hides asymptotic curves & syncs print bypass reason
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-EDGE' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-overdispersion-bypass')).toBeInTheDocument()
      expect(screen.getByTestId('csm-print-overdispersion-bypass')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('funnel-curve-ucl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-ucl998')).toBeNull()
    expect(screen.getByTestId('funnel-asymptotic-hidden-note')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-pooled-line')).toBeInTheDocument()
    expect(screen.getByTestId('funnel-point-SYN-SITE-301')).toBeInTheDocument()

    // zero_event_proportion: hides asymptotic curves & syncs print zero-variance guard message
    fireEvent.change(screen.getByTestId('csm-metric-select'), {
      target: { value: 'zero_event_proportion' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-zero-variance-guard')).toBeInTheDocument()
      expect(screen.getByTestId('csm-print-zero-variance-guard')).toBeInTheDocument()
      expect(screen.getByTestId('csm-pooled-rate')).toHaveTextContent('0.0000')
    })
    expect(screen.queryByTestId('funnel-curve-ucl95')).toBeNull()
    expect(screen.queryByTestId('funnel-curve-ucl998')).toBeNull()
    expect(screen.getByTestId('funnel-asymptotic-hidden-note')).toBeInTheDocument()

    // Live fail-closed 422 checks
    for (const badPath of [
      '/api/rbqm/csm/funnel?studyId=REAL-TRIAL-01&metric=important_pd_proportion',
      '/api/rbqm/csm/funnel?studyId=SYN-STUDY-FUNNEL-001&override_p=0.5',
      '/api/rbqm/csm/funnel?studyId=SYN-STUDY-FUNNEL-001&studyId=SYN-STUDY-FUNNEL-001',
      '/api/rbqm/csm/funnel/export?studyId=SYN-STUDY-FUNNEL-001&format=pdf',
    ]) {
      const res = await nativeFetch(`http://127.0.0.1:${port}${badPath}`)
      expect(res.status).toBe(422)
      const body = (await res.json()) as { ok: boolean; code: string }
      expect(body.ok).toBe(false)
      expect(body.code).toBeTruthy()
    }

    // All frontend requests strictly GET-only and byte-level zero writeback to both stores
    expect(recordedMethods.every((m) => m === 'GET')).toBe(true)
    const after = await snapshotStores(port, planFile)
    expect(after).toEqual(before)
  })

  it('guarantees bit-exact parity between live FastAPI and TypeScript static mirror across every study, metric, and method', async () => {
    const methods: CsmOverdispersionMethod[] = ['winsorized_10', 'raw_pearson']
    for (const study of Object.values(SYNTHETIC_FUNNEL_DATASETS)) {
      for (const metricSpec of Object.values(study.metrics)) {
        for (const method of methods) {
          const qs = `studyId=${study.studyId}&metric=${metricSpec.metric}&overdispersionMethod=${method}`
          const liveJsonRes = await nativeFetch(`http://127.0.0.1:${port}/api/rbqm/csm/funnel?${qs}`)
          expect(liveJsonRes.status).toBe(200)
          const livePayload = (await liveJsonRes.json()) as { data: CsmFunnelResult }
          const staticMirror = evaluateCsmFunnelStatic(qs, false)
          expect(staticMirror).toEqual(livePayload.data)

          const liveMdRes = await nativeFetch(
            `http://127.0.0.1:${port}/api/rbqm/csm/funnel/export?${qs}&format=markdown`,
          )
          expect(liveMdRes.status).toBe(200)
          expect(liveMdRes.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
          const liveMdText = await liveMdRes.text()
          expect(liveMdText).toBe(renderCsmFunnelMarkdown(staticMirror))
        }
      }
    }
  })

  it('drops stale in-flight Markdown export over real delayed HTTP proxy when switching study mid-flight', async () => {
    const { records } = stubDownloads()
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let markIntercepted!: () => void
    const intercepted = new Promise<void>((resolve) => {
      markIntercepted = resolve
    })

    activeProxyRule = {
      matches: (url) =>
        url.pathname === '/api/rbqm/csm/funnel/export'
        && url.searchParams.get('studyId') === 'SYN-STUDY-FUNNEL-001'
        && url.searchParams.get('format') === 'markdown',
      gate,
      onIntercepted: () => markIntercepted(),
    }

    render(
      <Harness>
        <CsmFunnelBoard />
      </Harness>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('csm-funnel-svg')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId('csm-export-markdown'))
    await intercepted

    // Switch study while export request is still held by the real HTTP proxy
    fireEvent.change(screen.getByTestId('csm-study-select'), {
      target: { value: 'SYN-STUDY-FUNNEL-SMALLPOOL' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('csm-small-pool-warning')).toBeInTheDocument()
    })

    // Release delayed response and confirm stale export is ignored
    await act(async () => {
      releaseGate()
      await delay(120)
    })

    expect(records).toHaveLength(0)
    expect(screen.queryByTestId('csm-export-status')).toBeNull()
  })

  it('falls back cleanly over a real static-host 404 text/html server only when VITE_RBQM_STATIC_FALLBACK === "1"', async () => {
    const staticServer = createHttpServer((req, res) => {
      if ((req.url ?? '').includes('JSON-422')) {
        res.writeHead(422, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, code: 'SYNTHETIC_STUDY_REQUIRED', message: 'backend 422' }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(GITHUB_PAGES_404_HTML)
    })
    await new Promise<void>((resolve) => staticServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = staticServer.address()
    const staticPort = typeof addr === 'object' && addr ? addr.port : 0

    try {
      import.meta.env.VITE_API_BASE_URL = `http://127.0.0.1:${staticPort}`

      // Flag OFF or whitespace-padded ' 1 ' -> fail closed, no HTML leak
      delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
      await expect(
        fetchCsmFunnel({
          studyId: 'SYN-STUDY-FUNNEL-001',
          metric: 'important_pd_proportion',
          overdispersionMethod: 'winsorized_10',
        }),
      ).rejects.toMatchObject({ status: 404 })

      import.meta.env.VITE_RBQM_STATIC_FALLBACK = ' 1 '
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

      // Flag === '1' -> clean deterministic read-only fallback
      import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
      const fallbackEnv = await fetchCsmFunnel({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
      })
      expect(fallbackEnv.fallbackActive).toBe(true)
      expect(fallbackEnv.data.pooledRate).toBe(0.1308)
      expect(fallbackEnv.data.phiWinsorized).toBe(1.2745)

      const fallbackMd = await fetchCsmFunnelExport({
        studyId: 'SYN-STUDY-FUNNEL-001',
        metric: 'important_pd_proportion',
        overdispersionMethod: 'winsorized_10',
        format: 'markdown',
      })
      expect(fallbackMd.fallbackActive).toBe(true)
      expect(fallbackMd.content).toContain(CSM_FUNNEL_ARCHIVE_WATERMARK)

      // Flag === '1' + JSON 422 -> fail closed
      await expect(
        fetchCsmFunnel({
          studyId: 'SYN-JSON-422',
          metric: 'important_pd_proportion',
          overdispersionMethod: 'winsorized_10',
        }),
      ).rejects.toMatchObject({ status: 422 })

      // Flag === '1' + real network error (closed loopback port) -> fail closed for query & exports
      const closedPort = await freePort()
      import.meta.env.VITE_API_BASE_URL = `http://127.0.0.1:${closedPort}`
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
    } finally {
      await new Promise<void>((resolve) => staticServer.close(() => resolve()))
    }
  })
})
