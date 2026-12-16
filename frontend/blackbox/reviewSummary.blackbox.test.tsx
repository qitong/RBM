import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ReviewPack from '../src/components/ReviewPack'
import { ApiError } from '../src/api/client'
import offlineSnapshot from '../public/api/rbqm-offline.json'
import {
  REVIEW_SUMMARY_BANNER_TEXT,
  REVIEW_SUMMARY_WATERMARK,
  buildReviewListPath,
  evaluateReviewSummaryStatic,
  filterReviewSummaryItems,
  useReviewList,
  type ReviewGapChecklistExportPackage,
  type ReviewListFilters,
  type ReviewSummaryData,
  type ReviewSummaryItem,
  type ReviewSummaryMarkdownExport,
} from '../src/api/hooks'
import { renderReviewSummaryMarkdown } from '../src/rbqm/reviewMarkdown'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const PROTOCOL_FIXTURE = path.join(
  BACKEND,
  'tests',
  'fixtures',
  'synthetic_mist_protocol.txt',
)
const nativeFetch = globalThis.fetch.bind(globalThis)
const CANDIDATE_ID = 'CAND-SYN-SITE-101-informed_consent_sd'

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
  const planFile = path.join(
    mkdtempSync(path.join(tmpdir(), 'rbm-bb-review-summary-')),
    'plan.json',
  )
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: BACKEND,
      env: { ...process.env, RBM_CTQ_STORE: planFile },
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
    if (proc.exitCode !== null) {
      throw new Error(`API exited ${proc.exitCode}: ${log}`)
    }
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
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  return { status: res.status, headers: res.headers, json, text }
}

async function captureSystemSnapshot(port: number, planFile: string) {
  const [risks, candidates, actions, tasks, audit, thresholds, ctqActive, ctqVersions] =
    await Promise.all([
      send(port, 'GET', '/api/rbqm/risks'),
      send(port, 'GET', '/api/rbqm/study-candidates'),
      send(port, 'GET', '/api/rbqm/actions'),
      send(port, 'GET', '/api/rbqm/tasks'),
      send(port, 'GET', '/api/rbqm/audit'),
      send(port, 'GET', '/api/rbqm/thresholds'),
      send(port, 'GET', '/api/ctq/active'),
      send(port, 'GET', '/api/ctq/versions'),
    ])
  return {
    risks: risks.json.data,
    studyCandidates: candidates.json.data,
    studyQtlIds: (candidates.json.data as { studyQtlIds: string[] }).studyQtlIds,
    actions: actions.json.data,
    tasks: tasks.json.data,
    events: (audit.json.data as { events: unknown[] }).events,
    thresholds: thresholds.json.data,
    ctqActive: ctqActive.json.active,
    ctqVersions: ctqVersions.json.versions,
    ctqFileBytes: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
  }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('study review summary board and RCA evidence-gap checklist blackbox', () => {
  let port = 0
  let proc: ChildProcess | null = null
  let planFile = ''

  beforeAll(() => {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${port}${raw}`
      return nativeFetch(url, init)
    })
  })

  afterAll(() => {
    proc?.kill()
    vi.unstubAllGlobals()
  })

  it('verifies summary parity with single review lists, pending candidate live aggregation, penetration, JSON export, 422 gates, and zero dual-store mutation', async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile

    // Verify seed static offline evaluator matches live FastAPI 100% byte-for-byte before writes
    const initialLiveAll = await send(port, 'GET', '/api/rbqm/review-summary')
    expect(initialLiveAll.status).toBe(200)
    expect(evaluateReviewSummaryStatic(null)).toEqual(initialLiveAll.json.data)
    for (const sid of ['SYN-STUDY-001', 'SYN-FICTION-MIST-001', 'SYN-STUDY-002']) {
      const subLive = await send(port, 'GET', `/api/rbqm/review-summary?studyId=${sid}`)
      expect(subLive.status).toBe(200)
      expect(evaluateReviewSummaryStatic(sid)).toEqual(subLive.json.data)
    }
    for (const sid of [null, 'SYN-STUDY-001', 'SYN-FICTION-MIST-001', 'SYN-STUDY-002'] as const) {
      const query = sid === null ? '?format=markdown' : `?format=markdown&studyId=${sid}`
      const markdownExport = await send(port, 'GET', `/api/rbqm/review-summary${query}`)
      expect(markdownExport.status).toBe(200)
      const summaryData = sid === null ? initialLiveAll.json.data : (await send(port, 'GET', `/api/rbqm/review-summary?studyId=${sid}`)).json.data
      const exportedAt = String(markdownExport.json.exportedAt)
      expect(renderReviewSummaryMarkdown(summaryData as ReviewSummaryData, exportedAt)).toBe(markdownExport.json.markdown)
      expect(renderReviewSummaryMarkdown(evaluateReviewSummaryStatic(sid), exportedAt)).toBe(markdownExport.json.markdown)
    }

    // Seed CtQ store with different thresholds (1.5 / 12) to verify zero store borrowing and zero CtQ disk writeback
    const protocolText = readFileSync(PROTOCOL_FIXTURE, 'utf8')
    const draft = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(draft.status).toBe(200)
    const approved = await send(
      port,
      'POST',
      `/api/ctq/drafts/${String(draft.json.draftId)}/approve`,
      {
        operator: '审阅员-合成甲',
        decisions: [
          {
            candidateId: 'KRI-01',
            accept: true,
            warningThreshold: 1.5,
            actionThreshold: 12,
            monitoringMethod: 'CENTRAL_REVIEW',
          },
          { candidateId: 'CD-01', accept: false },
          { candidateId: 'QTL-01', accept: false },
        ],
      },
    )
    expect(approved.status).toBe(200)

    // Record two site exceedances -> creates pending candidate CAND-SYN-SITE-101-informed_consent_sd
    const recorded = await send(port, 'POST', '/api/rbqm/site-exceedances', {
      operator: '中央监查员-合成',
      observations: [
        {
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          metric: 'informed_consent_sd',
          value: 3.5,
          observedAt: '2026-11-02',
        },
        {
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          metric: 'informed_consent_sd',
          value: 3.8,
          observedAt: '2026-11-09',
        },
      ],
    })
    expect(recorded.status).toBe(200)

    // Snapshot BOTH stores BEFORE any read-only summary, penetration, or checklist export operation
    const snapshotBefore = await captureSystemSnapshot(port, planFile)
    expect(snapshotBefore.studyQtlIds).toEqual(['RSK-QTL-001'])

    const summaryExports: Array<{
      filename: string
      payload: ReviewGapChecklistExportPackage
    }> = []
    const markdownExports: Array<{ filename: string; payload: ReviewSummaryMarkdownExport }> = []
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rbqm-summary-bb')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    render(
      <Harness>
        <ReviewPack
          onSummaryExported={(item) => summaryExports.push(item)}
          onSummaryMarkdownExported={(item) => markdownExports.push(item)}
        />
      </Harness>,
    )

    expect(await screen.findByTestId('review-summary-synthetic-banner')).toHaveTextContent(
      REVIEW_SUMMARY_BANNER_TEXT,
    )

    // All SYN-* studies including pending candidate: 5 openable = 1 complete + 4 with gaps, 2 untraceable, 3 unopenable
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '5',
      )
    })
    expect(screen.getByTestId('summary-card-completeEvidenceCount')).toHaveAttribute(
      'data-metric-value',
      '1',
    )
    expect(screen.getByTestId('summary-card-withEvidenceGapsCount')).toHaveAttribute(
      'data-metric-value',
      '4',
    )
    expect(screen.getByTestId('summary-card-untraceableThresholdCount')).toHaveAttribute(
      'data-metric-value',
      '2',
    )
    expect(screen.getByTestId('summary-card-unopenableCount')).toHaveAttribute(
      'data-metric-value',
      '3',
    )

    const candRow = document.querySelector(
      `[data-gap-checklist-row="${CANDIDATE_ID}"]`,
    ) as HTMLElement
    expect(candRow).toBeTruthy()
    expect(candRow).toHaveTextContent('候选状态：待确认 · 人的决定：未确认')
    expect(candRow.textContent).not.toContain('已确认')
    expect(candRow.textContent).not.toContain('已升级')

    // Precise gap-category click sync against real FastAPI: HISTORICAL_THRESHOLD_UNTRACEABLE excludes RSK-KRI-01 & candidate
    fireEvent.click(screen.getByRole('button', { name: '按缺口筛选 历史阈值无法溯源' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code="HISTORICAL_THRESHOLD_UNTRACEABLE"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-WRONG-STUDY"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
      expect(document.querySelector(`[data-filtered-review="${CANDIDATE_ID}"]`)).toBeNull()
    })
    fireEvent.click(screen.getByRole('button', { name: '按缺口筛选 历史阈值无法溯源' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector(`[data-filtered-review="${CANDIDATE_ID}"]`)).toBeTruthy()
    })

    // Export ALL studies checklist JSON
    fireEvent.click(screen.getByRole('button', { name: '导出研究级证据缺口清单 JSON' }))
    await waitFor(() => expect(summaryExports).toHaveLength(1))
    expect(summaryExports[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.json')
    expect(summaryExports[0].payload.watermark).toBe(REVIEW_SUMMARY_WATERMARK)
    expect(summaryExports[0].payload.siteScoringDisabled).toBe(true)
    expect(summaryExports[0].payload.autoInferenceDisabled).toBe(true)
    expect(summaryExports[0].payload.totals.openableCount).toBe(5)
    expect(JSON.stringify(summaryExports[0].payload)).not.toContain('已确认')
    expect(JSON.stringify(summaryExports[0].payload)).not.toContain('已升级')
    expect(JSON.stringify(summaryExports[0].payload)).not.toContain('未记录')

    fireEvent.click(screen.getByRole('button', { name: '导出缺口清单 Markdown' }))
    await waitFor(() => expect(markdownExports).toHaveLength(1))
    expect(markdownExports[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.md')
    expect(markdownExports[0].payload.markdown).toContain('待确认 / 未确认')
    expect(markdownExports[0].payload.markdown).toContain('siteScoringDisabled: true')
    expect(markdownExports[0].payload.studyFilter).toBe('ALL')

    // Switch to SYN-STUDY-001 -> 3 openable (RSK-KRI-HIST + RSK-KRI-MISSING + pending candidate), 3 unopenable
    fireEvent.change(screen.getByLabelText('汇总研究范围'), {
      target: { value: 'SYN-STUDY-001' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '3',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '导出研究级证据缺口清单 JSON' }))
    await waitFor(() => expect(summaryExports).toHaveLength(2))
    expect(summaryExports[1].filename).toBe(
      'rbm-synthetic-review-gap-checklist-SYN-STUDY-001.json',
    )
    expect(summaryExports[1].payload.studyFilter).toBe('SYN-STUDY-001')
    expect(summaryExports[1].payload.openGapChecklist.map((i) => i.subjectId)).toEqual([
      'RSK-KRI-MISSING',
      CANDIDATE_ID,
    ])

    // Penetrate from candidate row in checklist to open its 4-column single review pack
    fireEvent.click(screen.getByRole('button', { name: `穿透核查 ${CANDIDATE_ID}` }))
    const candPack = await waitFor(() => {
      const node = document.querySelector(`[data-review-pack="${CANDIDATE_ID}"]`)
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    expect(candPack).toHaveTextContent('候选状态 待确认')
    expect(candPack).toHaveTextContent('人的决定 未确认')
    expect(candPack).toHaveTextContent('越界观测 3.5 · 2026-11-02')
    expect(candPack).toHaveTextContent('越界观测 3.8 · 2026-11-09')

    // Switch to SYN-FICTION-MIST-001 and penetrate RSK-KRI-01 -> bound v-mist-1 (4 / 9), zero CtQ borrowing (1.5 / 12)
    fireEvent.change(screen.getByLabelText('汇总研究范围'), {
      target: { value: 'SYN-FICTION-MIST-001' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '1',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '穿透核查 RSK-KRI-01' }))
    const mistPack = await waitFor(() => {
      const node = document.querySelector('[data-review-pack="RSK-KRI-01"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    expect(mistPack).toHaveTextContent('阈值版本 v-mist-1 · 单位 百分比 · 预警界限 4 · 行动界限 9')
    expect(mistPack.textContent).not.toContain('1.5')
    expect(mistPack.textContent).not.toContain('12')

    // Negative HTTP 422 gates against real FastAPI
    for (const badQuery of [
      '?studyId=REAL-STUDY-01',
      '?studyId=SYN-UNKNOWN-999',
      '?studyId=SYN-STUDY-009',
      '?studyId=',
      '?studyId=%20SYN-STUDY-001',
      '?studyId=SYN-STUDY-001&studyId=SYN-STUDY-002',
      '?extra=1',
    ]) {
      const bad = await send(port, 'GET', `/api/rbqm/review-summary${badQuery}`)
      expect(bad.status).toBe(422)
      expect(bad.json.ok).toBe(false)
    }

    for (const badReviewsQuery of [
      '?evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE&evidenceGapCode=ROOT_CAUSE_MISSING',
      '?evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE&evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE',
      '?evidenceGapCode=&evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE',
      '?evidenceGapCode=',
      '?evidenceGapCode=%20%20',
    ]) {
      const badList = await send(port, 'GET', `/api/rbqm/reviews${badReviewsQuery}`)
      expect(badList.status).toBe(422)
      expect(badList.json.ok).toBe(false)
    }

    const duplicateStudy = await send(
      port,
      'GET',
      '/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001',
    )
    expect(duplicateStudy.status).toBe(422)
    expect(duplicateStudy.json.code).toBe('DUPLICATE_STUDY_FILTER')
    const duplicateSite = await send(
      port,
      'GET',
      '/api/rbqm/reviews?siteId=SYN-SITE-101&siteId=SYN-SITE-101',
    )
    expect(duplicateSite.status).toBe(422)
    expect(duplicateSite.json.code).toBe('DUPLICATE_SITE_FILTER')
    const blankSite = await send(port, 'GET', '/api/rbqm/reviews?siteId=%20%20')
    expect(blankSite.status).toBe(422)
    expect(blankSite.json.code).toBe('INVALID_SITE_FILTER')
    const realSite = await send(port, 'GET', '/api/rbqm/reviews?siteId=REAL-SITE-01')
    expect(realSite.status).toBe(422)
    expect(realSite.json.code).toBe('INVALID_SITE_FILTER')
    const distinctStudies = await send(
      port,
      'GET',
      '/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-FICTION-MIST-001',
    )
    expect(distinctStudies.status).toBe(200)
    const distinctSites = await send(
      port,
      'GET',
      '/api/rbqm/reviews?siteId=SYN-SITE-101&siteId=SYN-SITE-102',
    )
    expect(distinctSites.status).toBe(200)
    for (const badGap of ['yes', '1', 'on', '0', 'no', 'off', 'TRUE', '', ' ', 'all']) {
      const badFlag = await send(
        port,
        'GET',
        `/api/rbqm/reviews?hasEvidenceGap=${encodeURIComponent(badGap)}`,
      )
      expect(badFlag.status).toBe(422)
      expect(badFlag.json.code).toBe('INVALID_EVIDENCE_GAP_FLAG')
    }
    expect((await send(port, 'GET', '/api/rbqm/reviews?hasEvidenceGap=true')).status).toBe(200)
    expect((await send(port, 'GET', '/api/rbqm/reviews?hasEvidenceGap=false')).status).toBe(200)

    expect(buildReviewListPath({ studyIds: ['SYN-STUDY-001', 'SYN-STUDY-001'] })).toContain(
      'studyId=SYN-STUDY-001&studyId=SYN-STUDY-001',
    )
    expect(buildReviewListPath({ siteId: '   ' })).toContain('siteId=')
    expect(buildReviewListPath({ siteId: 'REAL-SITE-01' })).toContain('siteId=REAL-SITE-01')

    const rejectedFilters: ReviewListFilters[] = [
      { studyIds: ['SYN-STUDY-001', 'SYN-STUDY-001'] },
      { siteId: '   ' },
      { siteId: 'REAL-SITE-01' },
      { hasEvidenceGap: 'yes' as never },
      { hasEvidenceGap: '' as never },
      { hasEvidenceGap: '1' as never },
    ]
    expect(buildReviewListPath({ hasEvidenceGap: 'yes' as never })).toContain('hasEvidenceGap=yes')
    expect(buildReviewListPath({ hasEvidenceGap: '' as never })).toContain('hasEvidenceGap=')
    expect(buildReviewListPath({ hasEvidenceGap: '1' as never })).toContain('hasEvidenceGap=1')
    for (const filters of rejectedFilters) {
      const { result, unmount } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toBeInstanceOf(ApiError)
      expect(result.current.error).toMatchObject({ status: 422 })
      unmount()
    }

    for (const bad of [
      '/api/rbqm/review-summary?format=MARKDOWN',
      '/api/rbqm/review-summary?format=',
      '/api/rbqm/review-summary?format=markdown&format=json',
      '/api/rbqm/review-summary?studyId=%20SYN-STUDY-001&format=markdown',
      '/api/rbqm/review-summary?format=markdown&foo=1',
    ]) {
      const rejected = await send(port, 'GET', bad)
      expect(rejected.status).toBe(422)
      expect(rejected.json.ok).toBe(false)
    }
    const afterCandidate = await send(port, 'GET', '/api/rbqm/review-summary?format=markdown')
    expect(afterCandidate.status).toBe(200)
    expect(String(afterCandidate.json.markdown)).toContain('待确认 / 未确认')
    expect(String(afterCandidate.json.markdown)).toContain('### RSK-KRI-101')

    expect(document.body.textContent).not.toContain('未记录')

    // Verify 100% zero mutation across RBQM Store AND CtQ plan memory + disk file
    const snapshotAfter = await captureSystemSnapshot(port, planFile)
    expect(snapshotAfter).toEqual(snapshotBefore)

    const offlineRows = (offlineSnapshot.datasets as { '/api/rbqm/reviews': ReviewSummaryItem[] })[
      '/api/rbqm/reviews'
    ]
    for (const filters of rejectedFilters) {
      try {
        filterReviewSummaryItems(offlineRows, filters)
        throw new Error('offline filter should fail closed')
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError)
        expect(error).toMatchObject({ status: 422 })
      }
    }

    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (String(raw).includes('api/rbqm-offline.json')) {
        return new Response(JSON.stringify(offlineSnapshot), { status: 200 })
      }
      throw new Error('offline static environment')
    })
    for (const filters of rejectedFilters) {
      const { result, unmount } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toBeInstanceOf(ApiError)
      expect(result.current.error).toMatchObject({ status: 422 })
      unmount()
    }
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
    cleanup()
  }, 40000)
})
