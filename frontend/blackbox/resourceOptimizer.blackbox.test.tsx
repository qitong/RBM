import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ResourceOptimizer from '../src/components/ResourceOptimizer'
import {
  budgetBriefFilename,
  evaluateBudgetBriefStatic,
  isBudgetBrief,
  renderBudgetBriefMarkdown,
  type BudgetBrief,
} from '../src/rbqm/budgetBriefStatic'
import {
  OPTIMIZER_BANNER_DISCLAIMER,
  evaluateResourceOptimizerStatic,
} from '../src/rbqm/resourceOptimizerStatic'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const PROTOCOL_FIXTURE = path.join(BACKEND, 'tests', 'fixtures', 'synthetic_mist_protocol.txt')
const nativeFetch = globalThis.fetch.bind(globalThis)
type MarkdownFault = 'live' | '500' | 'network' | '422'
type ProxyDelayedRule = {
  matches: (url: URL) => boolean
  mode: 'delay-200' | 'delay-500'
  gate: Promise<void>
  onIntercepted?: (upstreamBody?: string) => void
}

let markdownFault: MarkdownFault = 'live'
let proxyRule: ProxyDelayedRule | null = null
let fetchResponseObserver: ((url: string, responsePromise: Promise<Response>) => Promise<Response>) | null = null
let recordedFetchMethods: string[] = []

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

function isMarkdownBriefRequest(raw: string): boolean {
  const parsed = new URL(raw, 'http://localhost')
  return parsed.pathname.endsWith('/budget-brief') && parsed.searchParams.get('format') === 'markdown'
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let settled = false
  const promise = new Promise<T>((res) => {
    resolve = (value) => {
      settled = true
      res(value)
    }
  })
  return { promise, resolve, isSettled: () => settled }
}

function observeResponseConsumption(
  responsePromise: Promise<Response>,
  onConsumed: (status: number) => void,
): Promise<Response> {
  return responsePromise.then((res) => {
    const originalText = res.text.bind(res)
    const originalBlob = res.blob.bind(res)
    let signaled = false
    const signal = () => {
      if (!signaled) {
        signaled = true
        onConsumed(res.status)
      }
    }
    Object.defineProperty(res, 'text', {
      configurable: true,
      value: () => originalText().finally(signal),
    })
    Object.defineProperty(res, 'blob', {
      configurable: true,
      value: () => originalBlob().finally(signal),
    })
    return res
  })
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

async function startHttpProxy(
  upstreamPort: number,
  getRule: () => ProxyDelayedRule | null,
): Promise<{ proxyPort: number; server: HttpServer }> {
  const server = createHttpServer(async (req, res) => {
    try {
      const reqPath = req.url ?? '/'
      const parsed = new URL(reqPath, `http://127.0.0.1:${upstreamPort}`)
      const rule = getRule()
      if (rule && rule.matches(parsed)) {
        if (rule.mode === 'delay-200') {
          const upstream = await nativeFetch(`http://127.0.0.1:${upstreamPort}${reqPath}`, {
            method: req.method ?? 'GET',
            headers: { Accept: req.headers.accept ?? '*/*' },
          })
          const bodyBuf = Buffer.from(await upstream.arrayBuffer())
          rule.onIntercepted?.(bodyBuf.toString('utf8'))
          await rule.gate
          const headers: Record<string, string> = {}
          const contentType = upstream.headers.get('content-type')
          if (contentType) headers['content-type'] = contentType
          const contentDisposition = upstream.headers.get('content-disposition')
          if (contentDisposition) headers['content-disposition'] = contentDisposition
          res.writeHead(upstream.status, headers)
          res.end(bodyBuf)
          return
        }
        rule.onIntercepted?.()
        await rule.gate
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Internal Server Error')
        return
      }

      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const hasBody = Boolean(req.method && !['GET', 'HEAD'].includes(req.method.toUpperCase()))
      const upstreamHeaders: Record<string, string> = {}
      if (req.headers.accept) upstreamHeaders.accept = req.headers.accept
      if (req.headers['content-type']) upstreamHeaders['content-type'] = req.headers['content-type']
      const upstream = await nativeFetch(`http://127.0.0.1:${upstreamPort}${reqPath}`, {
        method: req.method ?? 'GET',
        headers: upstreamHeaders,
        body: hasBody ? Buffer.concat(chunks) : undefined,
      })
      const bodyBuf = Buffer.from(await upstream.arrayBuffer())
      const headers: Record<string, string> = {}
      const contentType = upstream.headers.get('content-type')
      if (contentType) headers['content-type'] = contentType
      const contentDisposition = upstream.headers.get('content-disposition')
      if (contentDisposition) headers['content-disposition'] = contentDisposition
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

function assertMarkdownMatchesLiveBrief(downloadedMarkdown: string, liveBriefPayload: unknown) {
  expect(isBudgetBrief(liveBriefPayload)).toBe(true)
  const liveBrief = liveBriefPayload as BudgetBrief

  expect(liveBrief.studyId).toBe('SYN-STUDY-OPT-001')
  expect(liveBrief.minBudget).toBe(28)
  expect(liveBrief.maxBudget).toBe(30)
  expect(liveBrief.step).toBe(1)
  expect(liveBrief.requestedBudgets).toEqual([28, 29, 30])
  expect(liveBrief.tierCount).toBe(3)
  expect(liveBrief.feasibleTierCount).toBe(3)
  expect(liveBrief.infeasibleTierCount).toBe(0)

  const exportedAt = downloadedMarkdown.split('\n')[2]?.replace('- exportedAt: ', '') ?? ''
  expect(exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  expect(downloadedMarkdown).toBe(renderBudgetBriefMarkdown(liveBrief, exportedAt))

  // Field-by-field consistency against parsed live FastAPI JSON response body
  expect(downloadedMarkdown).toContain(`- studyId: ${liveBrief.studyId}`)
  expect(downloadedMarkdown).toContain(`- studyTitle: ${liveBrief.studyTitle}`)
  expect(downloadedMarkdown).toContain(`- budgetUnitLabel: ${liveBrief.budgetUnitLabel}`)
  expect(downloadedMarkdown).toContain(`- nonClinicalDisclaimer: ${liveBrief.nonClinicalDisclaimer}`)
  expect(downloadedMarkdown).toContain(`- minBudget: ${liveBrief.minBudget}`)
  expect(downloadedMarkdown).toContain(`- maxBudget: ${liveBrief.maxBudget}`)
  expect(downloadedMarkdown).toContain(`- step: ${liveBrief.step}`)
  expect(downloadedMarkdown).toContain(`- tierCount: ${liveBrief.tierCount}`)
  expect(downloadedMarkdown).toContain(`- feasibleTierCount: ${liveBrief.feasibleTierCount}`)
  expect(downloadedMarkdown).toContain(`- infeasibleTierCount: ${liveBrief.infeasibleTierCount}`)

  liveBrief.tiers.forEach((tier, tierIdx) => {
    expect(tier.evaluation.localSearch).not.toBeNull()
    const localSearch = tier.evaluation.localSearch!
    expect(downloadedMarkdown).toContain(`- tiers[${tierIdx}].maxSignals: ${tier.maxSignals}`)
    expect(downloadedMarkdown).toContain(`- tiers[${tierIdx}].statusLabel: ${tier.statusLabel}`)
    expect(downloadedMarkdown).toContain(`- tiers[${tierIdx}].greedyScore: ${tier.greedyScore}`)
    expect(downloadedMarkdown).toContain(`- tiers[${tierIdx}].localSearchScore: ${tier.localSearchScore}`)
    expect(downloadedMarkdown).toContain(`- tiers[${tierIdx}].exactScore: ${tier.exactScore}`)
    expect(downloadedMarkdown).toContain(
      `- tiers[${tierIdx}].evaluation.localSearch.usedSignals: ${localSearch.usedSignals}`,
    )
    expect(downloadedMarkdown).toContain(
      `- tiers[${tierIdx}].evaluation.localSearch.weightedCoverage: ${localSearch.weightedCoverage}`,
    )
    localSearch.selections.forEach((selection, selIdx) => {
      expect(downloadedMarkdown).toContain(
        `- tiers[${tierIdx}].evaluation.localSearch.selections[${selIdx}].indicatorId: ${selection.indicatorId}`,
      )
      expect(downloadedMarkdown).toContain(
        `- tiers[${tierIdx}].evaluation.localSearch.selections[${selIdx}].tier: ${selection.tier}`,
      )
      expect(downloadedMarkdown).toContain(
        `- tiers[${tierIdx}].evaluation.localSearch.selections[${selIdx}].reviewSignals: ${selection.reviewSignals}`,
      )
      expect(downloadedMarkdown).toContain(
        `- tiers[${tierIdx}].evaluation.localSearch.selections[${selIdx}].weightedCoverage: ${selection.weightedCoverage}`,
      )
    })
  })

  expect(downloadedMarkdown).not.toContain('- minBudget: 25')
  expect(downloadedMarkdown).not.toContain('- maxBudget: 27')
  expect(downloadedMarkdown).not.toContain('预算不可行')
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
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:budget-brief-bb' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined })
  }
  let counter = 0
  const blobsByUrl = new Map<string, Blob>()
  const records: Array<{ download: string; href: string }> = []
  const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    counter += 1
    const url = `blob:budget-brief-bb-${counter}`
    if (obj instanceof Blob) blobsByUrl.set(url, obj)
    return url
  })
  const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    records.push({ download: this.download, href: this.href })
  })
  return { createObjectUrl, revokeObjectUrl, anchorClick, blobsByUrl, records }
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

async function startApi(): Promise<{ port: number; proc: ChildProcess; planFile: string }> {
  const port = await freePort()
  const planFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-opt-')), 'plan.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: BACKEND, env: { ...process.env, RBM_CTQ_STORE: planFile }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  proc.stdout?.on('data', (chunk) => { log += chunk.toString() })
  proc.stderr?.on('data', (chunk) => { log += chunk.toString() })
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

async function send(port: number, method: string, pathname: string, body?: unknown) {
  const res = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  return { status: res.status, json }
}

async function snapshotStores(port: number, planFile: string) {
  return {
    ctqActive: (await send(port, 'GET', '/api/ctq/active')).json,
    ctqFile: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
    rbqmThresholds: (await send(port, 'GET', '/api/rbqm/thresholds')).json,
    rbqmRisks: (await send(port, 'GET', '/api/rbqm/risks')).json,
    rbqmCandidates: (await send(port, 'GET', '/api/rbqm/study-candidates')).json,
    rbqmAudit: (await send(port, 'GET', '/api/rbqm/audit')).json,
  }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('resource optimizer blackbox integration against live FastAPI', () => {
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
    const proxy = await startHttpProxy(port, () => proxyRule)
    proxyPort = proxy.proxyPort
    proxyServer = proxy.server
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = requestUrl(input)
      const targetPort = proxyRule ? proxyPort : port
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${targetPort}${raw}`
      recordedFetchMethods.push((init?.method ?? 'GET').toUpperCase())
      if (isMarkdownBriefRequest(url) && markdownFault !== 'live') {
        if (markdownFault === '500') return Promise.resolve(new Response('Internal Server Error', { status: 500 }))
        if (markdownFault === 'network') return Promise.reject(new Error('backend unreachable'))
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              code: 'INVALID_BUDGET_RANGE',
              message: '跨预算简报 Markdown 请求已拒绝。',
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          ),
        )
      }
      const responsePromise = nativeFetch(url, init)
      if (fetchResponseObserver) {
        return fetchResponseObserver(url, responsePromise)
      }
      return responsePromise
    })
  }, 20000)

  afterEach(() => {
    markdownFault = 'live'
    proxyRule = null
    fetchResponseObserver = null
    recordedFetchMethods = []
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

  it('drives the UI through live FastAPI across B_trap, tight, infeasible, and 422 fail-closed states', async () => {
    render(
      <Harness>
        <ResourceOptimizer />
      </Harness>,
    )

    expect(screen.getByTestId('optimizer-synthetic-banner')).toHaveTextContent(OPTIMIZER_BANNER_DISCLAIMER)

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()
    })

    // B_trap (46): localSearch (324) > greedy (304), matching exactBenchmark (324)
    expect(within(screen.getByTestId('method-card-greedy')).getByText('304')).toBeInTheDocument()
    expect(within(screen.getByTestId('method-card-local_search')).getByText('324')).toBeInTheDocument()
    expect(within(screen.getByTestId('method-card-exact_benchmark')).getByText('324')).toBeInTheDocument()

    // Tight budget (34): baselineMedium exceeds budget
    fireEvent.click(screen.getByRole('button', { name: /紧预算基线超限/ }))
    await waitFor(() => {
      expect(
        within(screen.getByTestId('method-card-baseline_medium')).getByText('超出当前预算（+11 条）'),
      ).toBeInTheDocument()
    })

    // Below hard floor (18): infeasible panel, zero fabricated recommendations
    fireEvent.click(screen.getByRole('button', { name: /不可行保底阻断/ }))
    await waitFor(() => {
      expect(screen.getByTestId('optimizer-infeasible-panel')).toBeInTheDocument()
    })
    expect(screen.queryByTestId('optimizer-four-columns')).not.toBeInTheDocument()

    // Invalid budget (0): live backend returns HTTP 422 INVALID_SIGNAL_BUDGET and UI fails closed
    fireEvent.change(screen.getByLabelText('最大可复核信号条数输入'), { target: { value: '0' } })
    await waitFor(() => {
      expect(screen.getByTestId('optimizer-error-alert')).toHaveTextContent('INVALID_SIGNAL_BUDGET')
    })
    expect(screen.queryByTestId('optimizer-four-columns')).not.toBeInTheDocument()
  }, 20000)

  it('maintains 100% exact parity between backend API and frontend static evaluator and zero writeback to stores', async () => {
    // Seed CtQ active plan + RBQM candidate first
    const protocolText = readFileSync(PROTOCOL_FIXTURE, 'utf8')
    const draft = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(draft.status).toBe(200)
    const approved = await send(port, 'POST', `/api/ctq/drafts/${String(draft.json.draftId)}/approve`, {
      operator: '审阅员-黑盒合成',
      decisions: [
        {
          candidateId: 'KRI-01',
          accept: true,
          warningThreshold: 4,
          actionThreshold: 9,
          monitoringMethod: 'CENTRAL_REVIEW',
        },
        { candidateId: 'CD-01', accept: false },
        { candidateId: 'QTL-01', accept: false },
      ],
    })
    expect(approved.status).toBe(200)

    const ctqActiveBefore = await send(port, 'GET', '/api/ctq/active')
    const ctqFileBefore = readFileSync(planFile, 'utf8')
    const rbqmThresholdsBefore = await send(port, 'GET', '/api/rbqm/thresholds')
    const rbqmRisksBefore = await send(port, 'GET', '/api/rbqm/risks')
    const rbqmCandidatesBefore = await send(port, 'GET', '/api/rbqm/study-candidates')
    const rbqmAuditBefore = await send(port, 'GET', '/api/rbqm/audit')

    // Parity across infeasible, floor, tight, trap, non-zero-gap, ample, and full-strict budgets
    for (const budget of [18, 26, 34, 46, 52, 64, 65, 83]) {
      const apiRes = await send(
        port,
        'GET',
        `/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&maxSignals=${budget}`,
      )
      expect(apiRes.status).toBe(200)
      const staticData = evaluateResourceOptimizerStatic('SYN-STUDY-OPT-001', budget)
      expect(apiRes.json.data).toEqual(staticData)
    }

    // Rejects huge integer & bad studyId with HTTP 422 (zero 500)
    const huge = await send(
      port,
      'GET',
      `/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&maxSignals=1${'0'.repeat(4000)}`,
    )
    expect(huge.status).toBe(422)
    expect(huge.json.code).toBe('INVALID_SIGNAL_BUDGET')

    const nonSyn = await send(port, 'GET', '/api/rbqm/resource-optimizer?studyId=REAL-CLINICAL-01&maxSignals=46')
    expect(nonSyn.status).toBe(422)
    expect(nonSyn.json.code).toBe('SYNTHETIC_BENCHMARK_REQUIRED')

    const briefQuery = 'studyId=SYN-STUDY-OPT-001&budgets=18,26,46'
    const brief = await send(port, 'GET', `/api/rbqm/resource-optimizer/budget-brief?${briefQuery}`)
    expect(brief.status).toBe(200)
    const staticBrief = evaluateBudgetBriefStatic(briefQuery)
    expect(brief.json.data).toEqual(staticBrief)
    for (const tier of staticBrief.tiers) {
      expect(tier.evaluation).toEqual(evaluateResourceOptimizerStatic('SYN-STUDY-OPT-001', tier.maxSignals))
    }
    const markdownRes = await nativeFetch(
      `http://127.0.0.1:${port}/api/rbqm/resource-optimizer/budget-brief?${briefQuery}&format=markdown`,
    )
    expect(markdownRes.status).toBe(200)
    const markdown = await markdownRes.text()
    const exportedAt = markdown.split('\n')[2]?.replace('- exportedAt: ', '') ?? ''
    expect(markdown).toBe(renderBudgetBriefMarkdown(staticBrief, exportedAt))
    expect(markdown).toContain('预算不可行')
    expect(markdown).toContain('完全合成商务规划演示，非临床或监管最优，试算不写回任何已绑定阈值')

    // Verify zero mutation across all CtQ & RBQM stores
    expect((await send(port, 'GET', '/api/ctq/active')).json).toEqual(ctqActiveBefore.json)
    expect(readFileSync(planFile, 'utf8')).toBe(ctqFileBefore)
    expect((await send(port, 'GET', '/api/rbqm/thresholds')).json).toEqual(rbqmThresholdsBefore.json)
    expect((await send(port, 'GET', '/api/rbqm/risks')).json).toEqual(rbqmRisksBefore.json)
    expect((await send(port, 'GET', '/api/rbqm/study-candidates')).json).toEqual(rbqmCandidatesBefore.json)
    expect((await send(port, 'GET', '/api/rbqm/audit')).json).toEqual(rbqmAuditBefore.json)
  }, 20000)

  it('shows markdown download failure and retry on the live brief, then downloads once after recovery without store writeback', async () => {
    const downloads = stubDownloads()
    const ctqActiveBefore = await send(port, 'GET', '/api/ctq/active')
    const ctqFileBefore = readFileSync(planFile, 'utf8')
    const rbqmThresholdsBefore = await send(port, 'GET', '/api/rbqm/thresholds')

    render(
      <Harness>
        <ResourceOptimizer />
      </Harness>,
    )

    expect(await screen.findByTestId('budget-brief-table')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
    fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await waitFor(() => {
      expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
      expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
    })

    markdownFault = '500'
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    const alert = await screen.findByTestId('budget-brief-export-error')
    expect(alert).toHaveTextContent('无法下载跨预算简报 Markdown')
    expect(alert).toHaveTextContent('未生成文件，默认模式下未静默回退离线来源')
    expect(screen.getByTestId('budget-brief-export-retry')).toBeInTheDocument()
    expect(screen.getByTestId('budget-brief-table')).toBeInTheDocument()
    expect(screen.getByLabelText('预算区间下限')).toHaveValue('25')
    expect(screen.getByLabelText('预算区间上限')).toHaveValue('27')
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(downloads.anchorClick).not.toHaveBeenCalled()

    markdownFault = 'network'
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-error')).toHaveTextContent('backend unreachable')
    })
    expect(screen.getByTestId('budget-brief-table')).toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()

    markdownFault = '422'
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-error')).toHaveTextContent('INVALID_BUDGET_RANGE')
    })
    expect(screen.getByTestId('budget-brief-export-retry')).toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()

    markdownFault = 'live'
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
    })
    expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
    expect(downloads.anchorClick).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
    expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()

    expect((await send(port, 'GET', '/api/ctq/active')).json).toEqual(ctqActiveBefore.json)
    expect(readFileSync(planFile, 'utf8')).toBe(ctqFileBefore)
    expect((await send(port, 'GET', '/api/rbqm/thresholds')).json).toEqual(rbqmThresholdsBefore.json)
  }, 20000)

  it('discards a delayed live 200 markdown response from an older budget range (25-27) after switching to and downloading 28-30 without store writeback', async () => {
    const downloads = stubDownloads()
    const storesBefore = await snapshotStores(port, planFile)
    recordedFetchMethods = []

    const oldRequestReady = createDeferred<string>()
    const releaseOldResponse = createDeferred<void>()
    const oldBodyConsumed = createDeferred<number>()

    proxyRule = {
      matches: (parsed) =>
        isMarkdownBriefRequest(parsed.toString())
        && parsed.searchParams.get('minBudget') === '25'
        && parsed.searchParams.get('maxBudget') === '27',
      mode: 'delay-200',
      gate: releaseOldResponse.promise,
      onIntercepted: (upstreamBody) => {
        oldRequestReady.resolve(upstreamBody ?? '')
      },
    }
    fetchResponseObserver = (url, responsePromise) => {
      const parsed = new URL(url)
      if (
        isMarkdownBriefRequest(url)
        && parsed.searchParams.get('minBudget') === '25'
        && parsed.searchParams.get('maxBudget') === '27'
      ) {
        return observeResponseConsumption(responsePromise, (status) => {
          oldBodyConsumed.resolve(status)
        })
      }
      return responsePromise
    }

    try {
      render(
        <Harness>
          <ResourceOptimizer />
        </Harness>,
      )

      expect(await screen.findByTestId('budget-brief-table')).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
      fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
      fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
      await waitFor(() => {
        expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
        expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
      })

      // Trigger 25-27 markdown download over real loopback HTTP proxy; live FastAPI returns HTTP 200, held behind proxy gate
      fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeDisabled()
      const staleMarkdown = await oldRequestReady.promise
      expect(staleMarkdown).toContain('- minBudget: 25')
      expect(staleMarkdown).toContain('- maxBudget: 27')
      expect(staleMarkdown).toContain('预算不可行')

      // Switch rapidly to 28-30 while 25-27 HTTP response is still pending, then complete live 28-30 download
      fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '28' } })
      fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '30' } })
      fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
      await waitFor(() => {
        expect(screen.getByTestId('budget-tier-28')).toHaveTextContent('预算可行')
        expect(screen.getByTestId('budget-tier-30')).toHaveTextContent('预算可行')
      })
      expect(screen.queryByTestId('budget-tier-25')).not.toBeInTheDocument()
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()

      fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
      await waitFor(() => {
        expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
      })
      expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.anchorClick).toHaveBeenCalledTimes(1)

      // Release real HTTP 200 response from proxy, await actual res.text() consumption, and deterministically flush React/microtask queue
      let observedStaleStatus = 0
      await act(async () => {
        releaseOldResponse.resolve()
        observedStaleStatus = await oldBodyConsumed.promise
        await flushMicrotasks()
      })
      expect(observedStaleStatus).toBe(200)

      // Assert exactly one download (28-30 only), matching filename & live 28-30 JSON field-by-field parity, no stale overwrite
      expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.revokeObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.anchorClick).toHaveBeenCalledTimes(1)
      expect(downloads.records).toHaveLength(1)

      const expectedFilename = budgetBriefFilename('SYN-STUDY-OPT-001')
      expect(downloads.records[0].download).toBe(expectedFilename)
      expect(downloads.revokeObjectUrl).toHaveBeenCalledWith(downloads.records[0].href)

      const downloadedBlob = downloads.blobsByUrl.get(downloads.records[0].href)
      expect(downloadedBlob).toBeDefined()
      const downloadedMarkdown = await readBlobText(downloadedBlob!)
      const brief28to30Query = 'studyId=SYN-STUDY-OPT-001&minBudget=28&maxBudget=30&step=1'
      const live28to30Json = await send(port, 'GET', `/api/rbqm/resource-optimizer/budget-brief?${brief28to30Query}`)
      expect(live28to30Json.status).toBe(200)
      assertMarkdownMatchesLiveBrief(downloadedMarkdown, live28to30Json.json.data)

      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
      expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
      expect(screen.queryByTestId('budget-brief-export-retry')).not.toBeInTheDocument()
      expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()
      expect(screen.getByTestId('budget-tier-30')).toBeInTheDocument()
      expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()

      expect(recordedFetchMethods.every((method) => method === 'GET')).toBe(true)
      expect(await snapshotStores(port, planFile)).toEqual(storesBefore)
    } finally {
      if (!releaseOldResponse.isSettled()) releaseOldResponse.resolve()
    }
  }, 20000)

  it('discards a delayed 500 markdown error from an older budget range (25-27) after switching to and downloading 28-30 without error overwrite, fallback, or store writeback', async () => {
    const downloads = stubDownloads()
    const storesBefore = await snapshotStores(port, planFile)
    recordedFetchMethods = []

    const oldRequestIntercepted = createDeferred<void>()
    const releaseOldError = createDeferred<void>()
    const oldBodyConsumed = createDeferred<number>()

    proxyRule = {
      matches: (parsed) =>
        isMarkdownBriefRequest(parsed.toString())
        && parsed.searchParams.get('minBudget') === '25'
        && parsed.searchParams.get('maxBudget') === '27',
      mode: 'delay-500',
      gate: releaseOldError.promise,
      onIntercepted: () => {
        oldRequestIntercepted.resolve()
      },
    }
    fetchResponseObserver = (url, responsePromise) => {
      const parsed = new URL(url)
      if (
        isMarkdownBriefRequest(url)
        && parsed.searchParams.get('minBudget') === '25'
        && parsed.searchParams.get('maxBudget') === '27'
      ) {
        return observeResponseConsumption(responsePromise, (status) => {
          oldBodyConsumed.resolve(status)
        })
      }
      return responsePromise
    }

    try {
      render(
        <Harness>
          <ResourceOptimizer />
        </Harness>,
      )

      expect(await screen.findByTestId('budget-brief-table')).toBeInTheDocument()
      fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
      fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
      fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
      await waitFor(() => {
        expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
        expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
      })

      // Trigger 25-27 markdown download over real loopback HTTP proxy that will return a real HTTP 500 when released
      fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeDisabled()
      await oldRequestIntercepted.promise

      // Switch to 28-30 and complete live FastAPI markdown download through the same loopback HTTP proxy
      fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '28' } })
      fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '30' } })
      fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
      fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
      await waitFor(() => {
        expect(screen.getByTestId('budget-tier-28')).toHaveTextContent('预算可行')
        expect(screen.getByTestId('budget-tier-30')).toHaveTextContent('预算可行')
      })
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()

      fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
      await waitFor(() => {
        expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
      })
      expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.anchorClick).toHaveBeenCalledTimes(1)

      // Release real HTTP 500 response from proxy, await actual res.text() consumption, and deterministically flush React/microtask queue
      let observedStaleStatus = 0
      await act(async () => {
        releaseOldError.resolve()
        observedStaleStatus = await oldBodyConsumed.promise
        await flushMicrotasks()
      })
      expect(observedStaleStatus).toBe(500)

      // Assert stale 500 produces no error alert, does not clear success status, does not fallback, and triggers no extra download
      expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
      expect(screen.queryByTestId('budget-brief-export-retry')).not.toBeInTheDocument()
      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
      expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
      expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()
      expect(screen.getByTestId('budget-tier-30')).toBeInTheDocument()
      expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()

      expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.revokeObjectUrl).toHaveBeenCalledTimes(1)
      expect(downloads.anchorClick).toHaveBeenCalledTimes(1)
      expect(downloads.records).toHaveLength(1)
      expect(downloads.records[0].download).toBe(budgetBriefFilename('SYN-STUDY-OPT-001'))
      expect(downloads.revokeObjectUrl).toHaveBeenCalledWith(downloads.records[0].href)

      const downloadedBlob = downloads.blobsByUrl.get(downloads.records[0].href)
      expect(downloadedBlob).toBeDefined()
      const downloadedMarkdown = await readBlobText(downloadedBlob!)
      const brief28to30Query = 'studyId=SYN-STUDY-OPT-001&minBudget=28&maxBudget=30&step=1'
      const live28to30Json = await send(port, 'GET', `/api/rbqm/resource-optimizer/budget-brief?${brief28to30Query}`)
      expect(live28to30Json.status).toBe(200)
      assertMarkdownMatchesLiveBrief(downloadedMarkdown, live28to30Json.json.data)

      expect(recordedFetchMethods.every((method) => method === 'GET')).toBe(true)
      expect(await snapshotStores(port, planFile)).toEqual(storesBefore)
    } finally {
      if (!releaseOldError.isSettled()) releaseOldError.resolve()
    }
  }, 20000)
})
