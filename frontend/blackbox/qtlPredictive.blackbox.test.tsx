import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import QtlPredictiveMonitor from '../src/components/QtlPredictiveMonitor'
import { fetchQtlMonitor, fetchQtlMonitorExport } from '../src/rbqm/qtlPredictive'
import {
  QTL_DISCLAIMER,
  QTL_EXCHANGEABILITY_DISCLAIMER,
  QTL_PRIOR_SELECTION_DECISION_REF,
  QTL_PRIOR_SELECTION_NOTE,
  QTL_PRIOR_SELECTION_STATUS,
  renderQtlMonitorMarkdownStatic,
  type QtlMonitorDocument,
} from '../src/rbqm/qtlPredictiveStatic'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const nativeFetch = globalThis.fetch.bind(globalThis)

const PROPORTION_CTQ_PROTOCOL = `研究编号：SYN-STUDY-001
研究名称：合成黑盒比例型 QTL 审阅方案
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离例数/总入组例数｜建议上限 0.10｜proportion｜metric=important_pd_proportion
`

type ProxyDelayRule = {
  matches: (url: URL) => boolean
  gate: Promise<void>
  onIntercepted?: () => void
}

let proxyRule: ProxyDelayRule | null = null
let recordedMethods: string[] = []

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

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

async function startApi(): Promise<{
  port: number
  proc: ChildProcess
  planFile: string
  rbqmFile: string
}> {
  const port = await freePort()
  const workDir = mkdtempSync(path.join(tmpdir(), 'rbm-bb-qtl-'))
  const planFile = path.join(workDir, 'ctq-monitoring-plan.json')
  const rbqmFile = path.join(workDir, 'rbqm-store.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: BACKEND,
      env: { ...process.env, RBM_CTQ_STORE: planFile, RBM_RBQM_STORE: rbqmFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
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
      if (res.ok) return { port, proc, planFile, rbqmFile }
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
      const upstream = await nativeFetch(`http://127.0.0.1:${upstreamPort}${reqPath}`, {
        method: req.method ?? 'GET',
        headers: { Accept: req.headers.accept ?? '*/*' },
      })
      const bodyBuf = Buffer.from(await upstream.arrayBuffer())
      if (rule && rule.matches(parsed)) {
        rule.onIntercepted?.()
        await rule.gate
      }
      const headers: Record<string, string> = {}
      const contentType = upstream.headers.get('content-type')
      if (contentType) headers['content-type'] = contentType
      const disposition = upstream.headers.get('content-disposition')
      if (disposition) headers['content-disposition'] = disposition
      res.writeHead(upstream.status, headers)
      res.end(bodyBuf)
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(error instanceof Error ? error.message : 'Proxy error')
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

async function sendApi(port: number, method: string, pathname: string, body?: unknown) {
  const res = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return {
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    text,
    json: text && (res.headers.get('content-type') ?? '').includes('json')
      ? (JSON.parse(text) as Record<string, unknown>)
      : null,
  }
}

async function snapshotStores(port: number, planFile: string, rbqmFile: string) {
  return {
    ctqFileBytes: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
    rbqmFileBytes: existsSync(rbqmFile) ? readFileSync(rbqmFile, 'utf8') : null,
    rbqmThresholds: (await sendApi(port, 'GET', '/api/rbqm/thresholds')).json,
    rbqmRisks: (await sendApi(port, 'GET', '/api/rbqm/risks')).json,
    rbqmAudit: (await sendApi(port, 'GET', '/api/rbqm/audit')).json,
  }
}

function stubDownloads() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:qtl-bb' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined })
  }
  let seq = 0
  const blobs = new Map<string, Blob>()
  const records: Array<{ download: string; href: string }> = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    seq += 1
    const url = `blob:qtl-bb-${seq}`
    if (obj instanceof Blob) blobs.set(url, obj)
    return url
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    records.push({ download: this.download, href: this.href })
  })
  return { blobs, records }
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

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('RBM-1229-F2 study-level QTL predictive monitor blackbox integration against live FastAPI', () => {
  let port = 0
  let proxyPort = 0
  let proc: ChildProcess | null = null
  let proxyServer: HttpServer | null = null
  let planFile = ''
  let rbqmFile = ''

  beforeAll(async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile
    rbqmFile = started.rbqmFile

    const proxy = await startHttpProxy(port, () => proxyRule)
    proxyPort = proxy.proxyPort
    proxyServer = proxy.server

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = requestUrl(input)
      const targetPort = proxyRule ? proxyPort : port
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${targetPort}${raw}`
      recordedMethods.push((init?.method ?? 'GET').toUpperCase())
      return nativeFetch(url, init)
    })
  }, 20000)

  afterEach(() => {
    proxyRule = null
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

  it('drives all 5 scenarios, CtQ explicit empty state, race-safe JSON/Markdown export, and zero writeback against live FastAPI', async () => {
    const before = await snapshotStores(port, planFile, rbqmFile)
    const dl = stubDownloads()

    render(
      <Harness>
        <QtlPredictiveMonitor />
      </Harness>,
    )

    // Scenario A (default)
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.2953')
    })
    expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('0.3252')
    expect(screen.getByTestId('qtl-post-mean-jeffreys')).toHaveTextContent('0.1139')
    expect(screen.getByTestId('qtl-post-sd-jeffreys')).toHaveTextContent('0.0315')
    expect(screen.getByTestId('qtl-mstar-value')).toHaveTextContent('25')
    expect(screen.getByTestId('qtl-kstar-value')).toHaveTextContent('14')
    expect(screen.getByTestId('qtl-drift-badge')).toHaveTextContent('检出显著时间漂移（后半程上升，|z| > 2.0）')
    expect(screen.getByTestId('qtl-drift-badge')).toHaveAttribute('data-drift-state', 'drift_upward')
    expect(screen.getByTestId('qtl-drift-z')).toHaveTextContent('+2.2372')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('默认采用 Jeffreys Beta(0.5, 0.5)')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('msg_01MBB20C8W4EHN2EKTS9DJKF7P')
    expect(screen.getByTestId('qtl-prior-selection-banner')).toHaveTextContent('msg_01MBB20CAP70JE5BCHD27KJJSC')
    expect(document.body.textContent).not.toContain('尚无最终定案')
    expect(document.body.textContent).not.toContain('可逆试验假设')

    // Scenario B (available=true, no drift -> keeps green no_drift badge)
    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-EARLY-B'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.3261')
    })
    expect(screen.getByTestId('qtl-drift-badge')).toHaveAttribute('data-drift-state', 'no_drift')
    expect(screen.getByTestId('qtl-drift-badge')).toHaveTextContent('未检出显著时间漂移（|z| ≤ 2.0）')
    expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('0.3898')
    expect(screen.getByTestId('qtl-sensitivity-delta')).toHaveTextContent('+0.0637')

    // Scenario C
    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-NEAR-C'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.7134')
    })
    expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('0.7341')
    expect(screen.getByTestId('qtl-band-jeffreys')).toHaveTextContent('action_prob_alert')

    // Scenario D (N_rem=0 exact indicator 1.0000)
    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-DONE-D'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('1.0000')
    })
    expect(screen.getByTestId('qtl-breach-prob-uniform')).toHaveTextContent('1.0000')

    // Scenario E (y=0 boundary 0.0001)
    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-ZERO-E'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.0001')
    })
    expect(screen.getByTestId('qtl-post-mean-jeffreys')).toHaveTextContent('0.0098')

    // Race-safe export over real HTTP delay proxy:
    // Start Scenario E Markdown export, stall it in proxy, switch back to Scenario A, release stalled response -> stale download must be dropped!
    const gate = createDeferred<void>()
    let intercepted = false
    proxyRule = {
      matches: (url) =>
        url.pathname === '/api/rbqm/qtl-monitor/export'
        && url.searchParams.get('scenarioId') === 'SYN-QTL-ZERO-E'
        && url.searchParams.get('format') === 'markdown',
      gate: gate.promise,
      onIntercepted: () => {
        intercepted = true
      },
    }

    fireEvent.click(screen.getByTestId('qtl-export-markdown'))
    await waitFor(() => {
      expect(intercepted).toBe(true)
    })

    fireEvent.click(screen.getByTestId('qtl-scenario-SYN-QTL-INTERIM-A'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-breach-prob-jeffreys')).toHaveTextContent('0.2953')
    })
    gate.resolve()
    await delay(50)
    expect(dl.records).toHaveLength(0)

    // Now export Scenario A JSON + Markdown cleanly
    proxyRule = null
    fireEvent.click(screen.getByTestId('qtl-export-json'))
    await waitFor(() => {
      expect(dl.records).toHaveLength(1)
    })
    const jsonBlobText = await readBlobText(dl.blobs.get(dl.records[0].href)!)
    const exportedJson = JSON.parse(jsonBlobText) as Record<string, unknown>
    expect(exportedJson.breachProbJeffreys).toBe(0.2953)
    expect(exportedJson.breachProbUniform).toBe(0.3252)
    expect(exportedJson.temporalDriftDetected).toBe(true)
    expect(exportedJson.driftZ).toBe(2.2372)
    expect(exportedJson.priorSelectionStatus).toBe(QTL_PRIOR_SELECTION_STATUS)
    expect(exportedJson.priorSelectionDecisionRef).toBe(QTL_PRIOR_SELECTION_DECISION_REF)
    expect(exportedJson.priorSelectionNote).toBe(QTL_PRIOR_SELECTION_NOTE)
    expect(exportedJson.readOnlyPriorViewSwitchEnabled).toBe(true)
    expect(jsonBlobText).not.toContain('尚无最终定案')
    expect(jsonBlobText).not.toContain('可逆试验假设')

    fireEvent.click(screen.getByTestId('qtl-export-markdown'))
    await waitFor(() => {
      expect(dl.records).toHaveLength(2)
    })
    const mdText = await readBlobText(dl.blobs.get(dl.records[1].href)!)
    expect(mdText).toContain(QTL_DISCLAIMER)
    expect(mdText).toContain(QTL_EXCHANGEABILITY_DISCLAIMER)
    expect(mdText).toContain(QTL_PRIOR_SELECTION_NOTE)
    expect(mdText).toContain(QTL_PRIOR_SELECTION_DECISION_REF)
    expect(mdText).toContain('breachProbJeffreys: 0.2953')
    expect(mdText).toContain('breachProbUniform: 0.3252')
    expect(mdText).toContain('driftZ: 2.2372')
    expect(mdText).toContain('- countsOverridden: false')
    expect(mdText).toContain('- driftAvailable: true')
    expect(mdText).not.toContain('尚无最终定案')
    expect(mdText).not.toContain('可逆试验假设')

    // Verify exact byte-for-byte Python vs TS Markdown renderer parity for default AND countsOverridden=true
    const liveDefaultJson = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A',
    )
    const liveDefaultMd = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&format=markdown',
    )
    const defaultExportedAt = liveDefaultMd.text.match(/^- exportedAt: (.+)$/m)?.[1] ?? ''
    expect(defaultExportedAt).not.toBe('')
    expect(liveDefaultMd.text).toBe(
      renderQtlMonitorMarkdownStatic(liveDefaultJson.json?.data as QtlMonitorDocument, defaultExportedAt),
    )

    const liveOverrideJson = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&observedEvents=10&evaluatedSubjects=80',
    )
    const liveOverrideMd = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&observedEvents=10&evaluatedSubjects=80&format=markdown',
    )
    const overrideExportedAt = liveOverrideMd.text.match(/^- exportedAt: (.+)$/m)?.[1] ?? ''
    expect(overrideExportedAt).not.toBe('')
    expect(liveOverrideMd.text).toContain('- countsOverridden: true')
    expect(liveOverrideMd.text).toContain('已由自定义查询参数覆盖计数，非默认情景原始计数')
    expect(liveOverrideMd.text).toContain('- driftAvailable: false')
    expect(liveOverrideMd.text).toBe(
      renderQtlMonitorMarkdownStatic(liveOverrideJson.json?.data as QtlMonitorDocument, overrideExportedAt),
    )

    // Switch to sourceStore=ctq before any CtQ approval -> explicit empty state, zero fallback to RBQM
    fireEvent.click(screen.getByTestId('qtl-source-ctq'))
    await waitFor(() => {
      expect(screen.getByTestId('qtl-ctq-empty-state')).toBeInTheDocument()
    })
    expect(within(screen.getByTestId('qtl-ctq-empty-state')).getByText(/NO_APPROVED_CTQ_PLAN/)).toBeInTheDocument()

    // Strictly GET-only traffic & byte-for-byte zero store writeback
    expect(recordedMethods.every((m) => m === 'GET')).toBe(true)
    expect(await snapshotStores(port, planFile, rbqmFile)).toEqual(before)
  })

  it('verifies live HTTP n=0 priorOnlyMode, fail-closed 422 suite, live CtQ approved proportion QTL isolation, and corrupted CtQ 422', async () => {
    const before = await snapshotStores(port, planFile, rbqmFile)

    // 1) n=0 priorOnlyMode
    const nZero = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-ZERO-E&observedEvents=0&evaluatedSubjects=0',
    )
    expect(nZero.status).toBe(200)
    const nZeroData = (nZero.json?.data ?? {}) as Record<string, unknown>
    expect(nZeroData.priorOnlyMode).toBe(true)
    expect(nZeroData.breachProbJeffreys).toBe(0.7714)
    expect(nZeroData.breachProbUniform).toBe(0.8756)

    // 2) Live fail-closed 422 suite
    for (const [queryPath, expectedCode] of [
      ['/api/rbqm/qtl-monitor?studyId=REAL-STUDY-001', 'NON_SYNTHETIC_STUDY'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=merged', 'INVALID_SOURCE_STORE'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&scenarioId=NO-SUCH', 'UNKNOWN_SCENARIO_ID'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&extra=1', 'UNKNOWN_QUERY_PARAM'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001', 'DUPLICATE_QUERY_PARAM'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&evaluatedSubjects=201', 'EVALUATED_EXCEEDS_PLANNED'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&observedEvents=15&evaluatedSubjects=10', 'EVENTS_EXCEEDS_EVALUATED'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&observedEvents=-1', 'NEGATIVE_COUNT'],
      ['/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&priorAlpha=0&priorBeta=0.5', 'INVALID_PRIOR_PARAMETER'],
      ['/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&format=csv', 'INVALID_EXPORT_FORMAT'],
    ] as const) {
      const res = await sendApi(port, 'GET', queryPath)
      expect(res.status, queryPath).toBe(422)
      expect(res.json?.code, queryPath).toBe(expectedCode)
    }
    expect(await snapshotStores(port, planFile, rbqmFile)).toEqual(before)

    // 3) Approve a synthetic CtQ plan with proportion QTL (0.05 / 0.10) -> CtQ computes M*=20 independently of RBQM M*=25
    const extracted = await sendApi(port, 'POST', '/api/ctq/extract', { protocolText: PROPORTION_CTQ_PROTOCOL })
    expect(extracted.status).toBe(200)
    const draftId = String(extracted.json?.draftId ?? '')
    const approved = await sendApi(port, 'POST', `/api/ctq/drafts/${draftId}/approve`, {
      operator: '合成黑盒审阅员',
      decisions: [
        {
          candidateId: 'QTL-01',
          accept: true,
          monitoringMethod: 'CENTRAL_REVIEW',
          warningThreshold: 0.05,
          actionThreshold: 0.1,
        },
      ],
    })
    expect(approved.status).toBe(200)

    const afterApprove = await snapshotStores(port, planFile, rbqmFile)
    const ctqMonitor = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A',
    )
    expect(ctqMonitor.status).toBe(200)
    const ctqData = (ctqMonitor.json?.data ?? {}) as Record<string, unknown>
    expect(ctqData.hasApprovedProportionQtl).toBe(true)
    expect(ctqData.sourceStore).toBe('ctq')
    expect(ctqData.minBreachEventsMStar).toBe(20)
    expect(ctqData.remainingBreachThresholdKStar).toBe(9)
    expect(await snapshotStores(port, planFile, rbqmFile)).toEqual(afterApprove)

    // 4) Corrupt CtQ plan file on disk -> fail closed HTTP 422 without falling back to RBQM
    writeFileSync(planFile, '{corrupted json', 'utf8')
    const corrupted = await sendApi(
      port,
      'GET',
      '/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A',
    )
    expect(corrupted.status).toBe(422)
    expect(corrupted.json?.code).toBe('CORRUPTED_CTQ_STORE')
    expect(readFileSync(planFile, 'utf8')).toBe('{corrupted json')
  })

  it('enforces strict static-host 404 HTML fallback over real HTTP when VITE_RBQM_STATIC_FALLBACK="1"', async () => {
    const pagesServer = createHttpServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!DOCTYPE html><html><head><title>404</title></head><body>Not found</body></html>')
    })
    await new Promise<void>((resolve) => pagesServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = pagesServer.address()
    const pagesPort = typeof addr === 'object' && addr ? addr.port : 0
    try {
      import.meta.env.VITE_API_BASE_URL = `http://127.0.0.1:${pagesPort}`
      // Flag OFF or whitespace-padded ' 1 ' -> fails closed
      delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
      await expect(fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' })).rejects.toThrow()
      import.meta.env.VITE_RBQM_STATIC_FALLBACK = ' 1 '
      await expect(fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' })).rejects.toMatchObject({
        status: 404,
      })

      // Flag === '1' -> deterministic static mirror for rbqm, explicit empty state for ctq
      import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
      const rbqm = await fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' })
      expect(rbqm.fallbackActive).toBe(true)
      expect(rbqm.data.breachProbJeffreys).toBe(0.2953)
      expect(rbqm.data.breachProbUniform).toBe(0.3252)

      const ctq = await fetchQtlMonitor({ sourceStore: 'ctq', scenarioId: 'SYN-QTL-INTERIM-A' })
      expect(ctq.fallbackActive).toBe(true)
      expect(ctq.data.hasApprovedProportionQtl).toBe(false)
      expect(ctq.data.fellBackToRbqm).toBe(false)

      // Flag === '1' + real network error (closed unreachable port -> fetch TypeError) -> strictly fail closed for monitor & exports!
      const closedPort = await freePort()
      import.meta.env.VITE_API_BASE_URL = `http://127.0.0.1:${closedPort}`
      await expect(
        fetchQtlMonitor({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }),
      ).rejects.toMatchObject({ status: 0 })
      await expect(
        fetchQtlMonitorExport({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }, 'json', rbqm.data),
      ).rejects.toMatchObject({ status: 0 })
      await expect(
        fetchQtlMonitorExport({ sourceStore: 'rbqm', scenarioId: 'SYN-QTL-INTERIM-A' }, 'markdown', rbqm.data),
      ).rejects.toMatchObject({ status: 0 })
    } finally {
      pagesServer.closeAllConnections?.()
      await new Promise<void>((resolve) => pagesServer.close(() => resolve()))
    }
  })
})
