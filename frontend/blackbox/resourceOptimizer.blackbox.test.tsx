import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ResourceOptimizer from '../src/components/ResourceOptimizer'
import {
  evaluateBudgetBriefStatic,
  renderBudgetBriefMarkdown,
} from '../src/rbqm/budgetBriefStatic'
import {
  OPTIMIZER_BANNER_DISCLAIMER,
  evaluateResourceOptimizerStatic,
} from '../src/rbqm/resourceOptimizerStatic'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const PROTOCOL_FIXTURE = path.join(BACKEND, 'tests', 'fixtures', 'synthetic_mist_protocol.txt')
const nativeFetch = globalThis.fetch.bind(globalThis)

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

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('resource optimizer blackbox integration against live FastAPI', () => {
  let port = 0
  let proc: ChildProcess | null = null
  let planFile = ''

  beforeAll(async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${port}${raw}`
      return nativeFetch(url, init)
    })
  }, 20000)

  afterEach(() => {
    cleanup()
  })

  afterAll(() => {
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
})
