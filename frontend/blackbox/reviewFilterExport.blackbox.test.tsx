import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ReviewPack from '../src/components/ReviewPack'
import { SYNTHETIC_REVIEW_WATERMARK, type ReviewExportPackage, type ReviewMarkdownExport } from '../src/api/hooks'
import { renderReviewMarkdown } from '../src/rbqm/reviewMarkdown'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const PROTOCOL_FIXTURE = path.join(BACKEND, 'tests', 'fixtures', 'synthetic_mist_protocol.txt')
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
  const planFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-review-')), 'plan.json')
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
  return { status: res.status, headers: res.headers, json, text }
}

async function captureSystemSnapshot(port: number, planFile: string) {
  const [risks, candidates, actions, tasks, audit, ctqActive] = await Promise.all([
    send(port, 'GET', '/api/rbqm/risks'),
    send(port, 'GET', '/api/rbqm/study-candidates'),
    send(port, 'GET', '/api/rbqm/actions'),
    send(port, 'GET', '/api/rbqm/tasks'),
    send(port, 'GET', '/api/rbqm/audit'),
    send(port, 'GET', '/api/ctq/active'),
  ])
  return {
    risks: risks.json.data,
    studyCandidates: candidates.json.data,
    studyQtlIds: (candidates.json.data as { studyQtlIds: string[] }).studyQtlIds,
    actions: actions.json.data,
    tasks: tasks.json.data,
    events: (audit.json.data as { events: unknown[] }).events,
    ctqActive: ctqActive.json.active,
    ctqFileContent: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
  }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('synthetic review pack read-only filter, JSON export, and print view blackbox', () => {
  let port = 0
  let proc: ChildProcess | null = null
  let planFile = ''

  beforeAll(() => {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${port}${raw}`
      return nativeFetch(url, init)
    })
  })

  afterAll(() => {
    proc?.kill()
    vi.unstubAllGlobals()
  })

  it('covers positive filter/export/print cases and fail-closed zero-write negative gates end-to-end', async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile

    // Seed CtQ store with different thresholds (1.5 / 12) to verify zero store borrowing and zero CtQ mutation
    const protocolText = readFileSync(PROTOCOL_FIXTURE, 'utf8')
    const draft = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(draft.status).toBe(200)
    const approved = await send(port, 'POST', `/api/ctq/drafts/${String(draft.json.draftId)}/approve`, {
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
    })
    expect(approved.status).toBe(200)

    // Record two exceedances (3.5, 3.8) for SYN-SITE-101 informed_consent_sd -> pending candidate
    const recorded = await send(port, 'POST', '/api/rbqm/site-exceedances', {
      operator: '中央监查员-合成',
      observations: [
        { studyId: 'SYN-STUDY-001', siteId: 'SYN-SITE-101', metric: 'informed_consent_sd', value: 3.5, observedAt: '2026-11-02' },
        { studyId: 'SYN-STUDY-001', siteId: 'SYN-SITE-101', metric: 'informed_consent_sd', value: 3.8, observedAt: '2026-11-09' },
      ],
    })
    expect(recorded.status).toBe(200)

    // Capture full deep snapshot BEFORE any read-only filter, export, or print operation
    const snapshotBefore = await captureSystemSnapshot(port, planFile)
    expect(snapshotBefore.studyQtlIds).toEqual(['RSK-QTL-001'])

    const exports: Array<{ filename: string; payload: ReviewExportPackage }> = []
    const markdownExports: Array<{ filename: string; payload: ReviewMarkdownExport }> = []
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rbqm-bb')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    if (typeof window.print !== 'function') {
      Object.defineProperty(window, 'print', { configurable: true, writable: true, value: () => {} })
    }
    const printSnapshots: Array<{
      subjectId: string | null
      printedAt: string | null
      sheetInBody: boolean
      sheetText: string
      hasIsolatedMainView: boolean
      isolatedPackSubjectId: string | null
      fourColumnsPresent: boolean
    }> = []
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      const sheet = document.body.querySelector('.review-print-sheet')
      const isolatedMain = document.body.querySelector('[data-print-active="true"] .no-print-when-sheet')
      const isolatedPack = isolatedMain?.querySelector('[data-review-pack]')
      printSnapshots.push({
        subjectId: sheet?.getAttribute('data-review-print-view') ?? null,
        printedAt: sheet?.getAttribute('data-printed-at') ?? null,
        sheetInBody: Boolean(sheet && document.body.contains(sheet)),
        sheetText: sheet?.textContent ?? '',
        hasIsolatedMainView: Boolean(isolatedMain),
        isolatedPackSubjectId: isolatedPack?.getAttribute('data-review-pack') ?? null,
        fourColumnsPresent: Boolean(
          sheet?.querySelector('[aria-label="系统规则触发事实"]')
          && sheet?.querySelector('[aria-label="关联审计流转留痕"]')
          && sheet?.querySelector('[aria-label="人工录入研判"]')
          && sheet?.querySelector('[aria-label="证据缺口"]'),
        ),
      })
    })

    render(<Harness><ReviewPack onExported={(item) => exports.push(item)} onMarkdownExported={(item) => markdownExports.push(item)} /></Harness>)
    expect(await screen.findByLabelText('可复盘记录只读筛选')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导出缺口清单 Markdown' })).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('已导出 Markdown 摘要')
    expect(document.querySelector('[data-filtered-review="RSK-KRI-101"]')).toBeNull()

    // Positive 1: Multi-study (SYN-STUDY-001 + SYN-FICTION-MIST-001) + hasEvidenceGap=true / false
    fireEvent.change(screen.getByLabelText('研究筛选'), {
      target: { value: 'SYN-STUDY-001,SYN-FICTION-MIST-001' },
    })
    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'true' },
    })
    await waitFor(() => {
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy()
      expect(document.querySelector(`[data-filtered-review="${CANDIDATE_ID}"]`)).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-WRONG-STUDY"]')).toBeNull()
    })

    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'false' },
    })
    await waitFor(() => {
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
      expect(document.querySelector(`[data-filtered-review="${CANDIDATE_ID}"]`)).toBeNull()
    })

    // Positive 2: Complete historical record RSK-KRI-HIST JSON export and read-only print view
    fireEvent.click(screen.getByRole('button', { name: '查看复盘 RSK-KRI-HIST' }))
    expect(await screen.findByRole('button', { name: '导出结构化 JSON' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '导出结构化 JSON' }))
    await waitFor(() => expect(exports).toHaveLength(1))
    expect(exports[0].filename).toBe('rbqm-review-RSK-KRI-HIST.json')
    expect(exports[0].payload.isSynthetic).toBe(true)
    expect(exports[0].payload.dataSourceMode).toBe('synthetic')
    expect(exports[0].payload.autoInferenceDisabled).toBe(true)
    expect(exports[0].payload.syntheticWatermark).toBe(SYNTHETIC_REVIEW_WATERMARK)
    expect(exports[0].payload.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(exports[0].payload.configVersion).toBe('v1')
    expect(exports[0].payload.warningThreshold).toBe(2)
    expect(exports[0].payload.actionThreshold).toBe(3)
    expect(exports[0].payload.unit).toBe('SD')
    expect(exports[0].payload.rcaEvidence.auditTrail.map((a) => a.id)).toEqual(['AUD-0004'])
    expect(exports[0].payload.rcaEvidence.humanAssessment.rootCause.displayText).toBe(
      '人工录入研判：合成根因：旧版知情同意书仍在使用。',
    )
    expect(exports[0].payload.rcaEvidence.evidenceGaps).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown 摘要' }))
    await waitFor(() => expect(markdownExports).toHaveLength(1))
    expect(markdownExports[0].filename).toBe('rbqm-review-RSK-KRI-HIST.md')
    expect(markdownExports[0].payload.contentType).toBe('text/markdown; charset=utf-8')
    expect(markdownExports[0].payload.markdown).toContain('完全合成监查复盘归档摘要（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）')
    expect(markdownExports[0].payload.markdown).toContain('thresholdId: THR-KRI-ICF-V1')
    expect(markdownExports[0].payload.markdown).toContain('### 触发与历史阈值溯源')
    expect(markdownExports[0].payload.markdown).toContain('### 人工根因记录')
    expect(markdownExports[0].payload.markdown).toContain('### CAPA / 处置与任务')
    expect(markdownExports[0].payload.markdown).toContain('### 有效性验证与审计留痕')
    expect(renderReviewMarkdown({
      ...exports[0].payload,
      exportedAt: markdownExports[0].payload.exportedAt,
    })).toBe(markdownExports[0].payload.markdown)

    // Print trigger path 1: first click on "打印只读复盘视图" in an already-open review detail pane
    fireEvent.click(screen.getByRole('button', { name: '打印只读复盘视图' }))
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1))
    expect(printSnapshots).toHaveLength(1)
    expect(printSnapshots[0].sheetInBody).toBe(true)
    expect(printSnapshots[0].subjectId).toBe('RSK-KRI-HIST')
    expect(printSnapshots[0].printedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
    expect(printSnapshots[0].sheetText).toContain('主体 ID：RSK-KRI-HIST')
    expect(printSnapshots[0].sheetText).toContain(SYNTHETIC_REVIEW_WATERMARK)
    expect(printSnapshots[0].sheetText).toContain(`打印视图时间戳：${String(printSnapshots[0].printedAt)}`)
    expect(printSnapshots[0].sheetText).toContain('阈值版本 v1 · 单位 SD · 预警界限 2 · 行动界限 3')
    expect(printSnapshots[0].sheetText).toContain('AUD-0004')
    expect(printSnapshots[0].sheetText).toContain('人工录入研判：合成根因：旧版知情同意书仍在使用。')
    expect(printSnapshots[0].sheetText).toContain('无证据缺口')
    expect(printSnapshots[0].fourColumnsPresent).toBe(true)
    expect(printSnapshots[0].hasIsolatedMainView).toBe(true)
    expect(printSnapshots[0].isolatedPackSubjectId).toBe('RSK-KRI-HIST')

    const histPrint = await screen.findByLabelText('只读复盘打印视图')
    expect(histPrint).toHaveTextContent(SYNTHETIC_REVIEW_WATERMARK)
    expect(histPrint).toHaveTextContent('阈值版本 v1 · 单位 SD · 预警界限 2 · 行动界限 3')
    expect(histPrint).toHaveTextContent('AUD-0004')
    expect(histPrint).toHaveTextContent('人工录入研判：合成根因：旧版知情同意书仍在使用。')
    expect(histPrint).toHaveTextContent('无证据缺口')

    // Positive 3: Filter SYN-STUDY-001 + SYN-SITE-101 + hasEvidenceGap=true -> row-level "打印视图" before opening detail, plus pending candidate export
    fireEvent.change(screen.getByLabelText('研究筛选'), {
      target: { value: 'SYN-STUDY-001' },
    })
    fireEvent.change(screen.getByLabelText('中心筛选'), {
      target: { value: 'SYN-SITE-101' },
    })
    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'true' },
    })
    await waitFor(() => {
      expect(document.querySelector(`[data-filtered-review="${CANDIDATE_ID}"]`)).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
    })

    // Print trigger path 2: directly click "打印视图" on a filter result row not yet opened in the detail pane
    fireEvent.click(screen.getByRole('button', { name: `打印视图 ${CANDIDATE_ID}` }))
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(2))
    expect(printSnapshots).toHaveLength(2)
    expect(printSnapshots[1].sheetInBody).toBe(true)
    expect(printSnapshots[1].subjectId).toBe(CANDIDATE_ID)
    expect(printSnapshots[1].printedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
    expect(printSnapshots[1].sheetText).toContain(`主体 ID：${CANDIDATE_ID}`)
    expect(printSnapshots[1].sheetText).toContain(SYNTHETIC_REVIEW_WATERMARK)
    expect(printSnapshots[1].sheetText).toContain(`打印视图时间戳：${String(printSnapshots[1].printedAt)}`)
    expect(printSnapshots[1].sheetText).toContain('越界观测 3.5 · 2026-11-02')
    expect(printSnapshots[1].sheetText).toContain('越界观测 3.8 · 2026-11-09')
    expect(printSnapshots[1].sheetText).toContain('候选状态：待确认')
    expect(printSnapshots[1].sheetText).toContain('人的决定：未确认')
    expect(printSnapshots[1].fourColumnsPresent).toBe(true)
    expect(printSnapshots[1].hasIsolatedMainView).toBe(true)
    expect(printSnapshots[1].isolatedPackSubjectId).toBe(CANDIDATE_ID)

    const candPrint = await screen.findByLabelText('只读复盘打印视图')
    expect(candPrint).toHaveTextContent('越界观测 3.5 · 2026-11-02')
    expect(candPrint).toHaveTextContent('越界观测 3.8 · 2026-11-09')
    expect(candPrint).toHaveTextContent('候选状态：待确认')
    expect(candPrint).toHaveTextContent('人的决定：未确认')
    expect(candPrint.textContent).not.toContain('已确认')
    expect(candPrint.textContent).not.toContain('已升级')

    fireEvent.click(screen.getByRole('button', { name: '导出结构化 JSON' }))
    await waitFor(() => expect(exports).toHaveLength(2))
    const candExport = exports[1].payload
    expect(candExport.subjectId).toBe(CANDIDATE_ID)
    expect(candExport.dataSourceMode).toBe('synthetic')
    expect(candExport.exceedanceCount).toBe(2)
    expect(candExport.candidateStatus).toBe('待确认')
    expect(candExport.humanDecision).toBe('未确认')
    expect(candExport.configVersion).toBe('v1')
    expect(candExport.warningThreshold).toBe(2)
    expect(candExport.actionThreshold).toBe(3)
    expect(candExport.unit).toBe('SD')
    expect(candExport.rcaEvidence.triggerFact.observations).toEqual([
      { value: 3.5, observedAt: '2026-11-02' },
      { value: 3.8, observedAt: '2026-11-09' },
    ])
    expect(JSON.stringify(candExport)).not.toContain('已确认')
    expect(JSON.stringify(candExport)).not.toContain('已升级')

    // Negative 1: Untraceable records export & print without borrowed limits; unopenable RSK-KRI-101 returns 422
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }))
    await waitFor(() => expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy())
    for (const untraceableId of ['RSK-KRI-MISSING', 'RSK-KRI-WRONG-STUDY']) {
      fireEvent.click(screen.getByRole('button', { name: `查看复盘 ${untraceableId}` }))
      await waitFor(() => expect(document.querySelector(`[data-review-pack="${untraceableId}"]`)).toBeTruthy())
      fireEvent.click(screen.getByRole('button', { name: '导出结构化 JSON' }))
      await waitFor(() => expect(exports[exports.length - 1]?.payload.subjectId).toBe(untraceableId))
      const untraceableExport = exports[exports.length - 1].payload
      expect(untraceableExport.traceable).toBe(false)
      expect(untraceableExport.label).toBe('无法溯源')
      expect('configVersion' in untraceableExport).toBe(false)
      expect('unit' in untraceableExport).toBe(false)
      expect('warningThreshold' in untraceableExport).toBe(false)
      expect('actionThreshold' in untraceableExport).toBe(false)
      expect(untraceableExport.rcaEvidence.triggerFact.configVersion).toBeNull()
      expect(untraceableExport.rcaEvidence.triggerFact.unit).toBeNull()
      expect(untraceableExport.rcaEvidence.triggerFact.warningThreshold).toBeNull()
      expect(untraceableExport.rcaEvidence.triggerFact.actionThreshold).toBeNull()

      const prevPrints = printSnapshots.length
      fireEvent.click(screen.getByRole('button', { name: '打印只读复盘视图' }))
      await waitFor(() => expect(printSnapshots).toHaveLength(prevPrints + 1))
      const untraceableSnap = printSnapshots[printSnapshots.length - 1]
      expect(untraceableSnap.sheetInBody).toBe(true)
      expect(untraceableSnap.subjectId).toBe(untraceableId)
      expect(untraceableSnap.sheetText).toContain(SYNTHETIC_REVIEW_WATERMARK)
      expect(untraceableSnap.sheetText).toContain('历史绑定阈值：无法溯源')
      expect(untraceableSnap.sheetText).not.toContain('预警界限')
      expect(untraceableSnap.hasIsolatedMainView).toBe(true)
      expect(untraceableSnap.fourColumnsPresent).toBe(true)

      const untraceablePrint = await screen.findByLabelText('只读复盘打印视图')
      expect(untraceablePrint).toHaveTextContent('历史绑定阈值：无法溯源')
      expect(untraceablePrint).not.toHaveTextContent('预警界限')
    }

    const blockedExport = await send(port, 'GET', '/api/rbqm/reviews/RSK-KRI-101/export')
    expect(blockedExport.status).toBe(422)
    expect(blockedExport.json.code).toBe('REVIEW_NOT_OPENABLE')

    // Negative 2: Non-SYN-* query rejection & 100% zero state writeback across RBQM + CtQ
    const nonSynFilter = await send(port, 'GET', '/api/rbqm/reviews?studyId=REAL-STUDY-01')
    expect(nonSynFilter.status).toBe(422)
    expect(nonSynFilter.json.code).toBe('NON_SYNTHETIC_STUDY')

    for (const subjectId of ['RSK-KRI-HIST', 'RSK-KRI-MISSING', 'RSK-KRI-WRONG-STUDY']) {
      const markdownExport = await send(port, 'GET', `/api/rbqm/reviews/${subjectId}/export?format=markdown`)
      const jsonExport = await send(port, 'GET', `/api/rbqm/reviews/${subjectId}/export?format=json`)
      expect(markdownExport.status).toBe(200)
      expect(jsonExport.status).toBe(200)
      const rendered = renderReviewMarkdown({
        ...(jsonExport.json as ReviewExportPackage),
        exportedAt: String(markdownExport.json.exportedAt),
      })
      expect(rendered).toBe(markdownExport.json.markdown)
      if (subjectId !== 'RSK-KRI-HIST') {
        expect(String(markdownExport.json.markdown)).toContain('无法溯源')
        expect(String(markdownExport.json.markdown)).not.toContain('thresholdId')
        expect(String(markdownExport.json.markdown)).not.toContain('warningThreshold')
      }
    }
    expect((await send(port, 'GET', '/api/rbqm/reviews/RSK-KRI-101/export?format=markdown')).json.code).toBe('REVIEW_NOT_OPENABLE')
    expect((await send(port, 'GET', '/api/rbqm/reviews/RSK-KRI-HIST/export?format=MARKDOWN')).status).toBe(422)
    expect((await send(port, 'GET', '/api/rbqm/reviews/RSK-KRI-HIST/export?format=json&format=markdown')).status).toBe(422)
    expect((await send(port, 'GET', '/api/rbqm/reviews/%20RSK-KRI-HIST/export?format=markdown')).status).toBe(422)

    expect(document.body.textContent).not.toContain('未记录')

    const snapshotAfter = await captureSystemSnapshot(port, planFile)
    expect(snapshotAfter).toEqual(snapshotBefore)

    printSpy.mockRestore()
    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
    cleanup()
  }, 25000)
})
