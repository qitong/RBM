import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import CapaEvidenceBoard from '../src/components/CapaEvidenceBoard'
import { ReviewPage } from '../src/components/ReviewPack'
import { CAPA_EVIDENCE_ARCHIVE_WATERMARK } from '../src/rbqm/capaEvidenceStatic'
import inlineSeed from '../src/test/fixtures/capa-inline-synthetic.json'

const BACKEND = path.resolve(import.meta.dirname, '../../backend')
const PROTOCOL = path.join(BACKEND, 'tests', 'fixtures', 'synthetic_mist_protocol.txt')
const nativeFetch = globalThis.fetch.bind(globalThis)
const BOOTSTRAP = `
import json
import os
import uvicorn
from src.rbqm.service import get_store

seed = json.loads(os.environ["RBM_CAPA_INLINE_FIXTURE"])
reference = next(risk for risk in get_store().risks() if risk["id"] == "RSK-KRI-101")
for risk in seed["risks"][:2]:
    risk.update(
        exceedanceCount=2,
        generatedAt="2026-12-17T03:00:00Z",
        metric=reference["metric"],
        metricValue=reference["metricValue"],
        configVersion=reference["configVersion"],
    )
for key in ("risks", "actions", "tasks"):
    get_store()._state[key].extend(seed[key])
uvicorn.run("src.api.main:app", host="127.0.0.1", port=int(os.environ["RBM_TEST_PORT"]))
`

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
  const planFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-capa-inline-')), 'plan.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const cleanEnv = { ...process.env }
  delete cleanEnv.PYTHONPATH
  const proc = spawn(python, ['-c', BOOTSTRAP], {
    cwd: BACKEND,
    env: {
      ...cleanEnv,
      RBM_CTQ_STORE: planFile,
      RBM_CAPA_INLINE_FIXTURE: JSON.stringify(inlineSeed),
      RBM_TEST_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout?.on('data', (chunk) => { log += chunk.toString() })
  proc.stderr?.on('data', (chunk) => { log += chunk.toString() })
  const started = Date.now()
  while (Date.now() - started < 15000) {
    if (proc.exitCode !== null) throw new Error(`API exited ${proc.exitCode}: ${log}`)
    try {
      const response = await nativeFetch(`http://127.0.0.1:${port}/api/health`)
      if (response.ok) return { port, proc, planFile }
    } catch {
      await delay(100)
    }
  }
  proc.kill()
  throw new Error(`API did not start: ${log}`)
}

async function request(port: number, pathname: string, init?: RequestInit) {
  const response = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, init)
  const body = await response.text()
  const isJson = response.headers.get('content-type')?.includes('application/json')
  return { status: response.status, body, json: body && isJson ? JSON.parse(body) as Record<string, unknown> : {} }
}

async function captureRbqm(port: number) {
  const paths = [
    '/api/rbqm/risks',
    '/api/rbqm/actions',
    '/api/rbqm/tasks',
    '/api/rbqm/audit',
    '/api/rbqm/study-candidates',
    '/api/rbqm/thresholds',
  ]
  return Promise.all(paths.map(async (pathname) => {
    const response = await request(port, pathname)
    expect(response.status).toBe(200)
    return response.body
  }))
}

describe('CAPA inline evidence with the live synthetic API', () => {
  let proc: ChildProcess | null = null

  afterAll(() => {
    proc?.kill()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('matches same-query JSON/Markdown, excludes foreign links, and leaves RBQM/CtQ bytes unchanged', async () => {
    const started = await startApi()
    const { port, planFile } = started
    proc = started.proc

    const protocolText = readFileSync(PROTOCOL, 'utf8')
    const extracted = await request(port, '/api/ctq/extract', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ protocolText }),
    })
    expect(extracted.status).toBe(200)
    const approved = await request(port, `/api/ctq/drafts/${String(extracted.json.draftId)}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operator: '审阅员-合成甲',
        decisions: [
          { candidateId: 'KRI-01', accept: true, warningThreshold: 1.5, actionThreshold: 9, monitoringMethod: 'CENTRAL_REVIEW' },
          { candidateId: 'CD-01', accept: false },
          { candidateId: 'QTL-01', accept: false },
        ],
      }),
    })
    expect(approved.status).toBe(200)
    const beforeRbqm = await captureRbqm(port)
    const beforeCtq = readFileSync(planFile)

    const frontendRequests: Array<{ path: string; method: string }> = []
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      frontendRequests.push({ path: raw, method: init?.method ?? 'GET' })
      return nativeFetch(raw.startsWith('http') ? raw : `http://127.0.0.1:${port}${raw}`, init)
    })
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob)
      return 'blob:capa-inline'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const routes = [
      { path: '/capa/evidence', element: <CapaEvidenceBoard /> },
      { path: '/review', element: <ReviewPage /> },
    ]
    const router = createMemoryRouter(routes, { initialEntries: ['/capa/evidence'] })
    const view = render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
    const navigate = (url: string) => act(() => router.navigate(url))
    await screen.findByTestId('capa-evidence-row-RSK-CAPA-READY')
    fireEvent.change(screen.getByTestId('capa-evidence-study'), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('研究 SYN-STUDY-001'))

    const query = await request(port, '/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001')
    const archiveJson = await request(port, '/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&format=json')
    const archiveMarkdown = await request(port, '/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&format=markdown')
    expect(query.status).toBe(200)
    expect(archiveJson.status).toBe(200)
    expect(archiveMarkdown.status).toBe(200)
    expect(archiveJson.json.data).toEqual(query.json.data)
    const data = query.json.data as { items: Array<Record<string, unknown>> }
    const ready = data.items.find((item) => item.riskId === 'RSK-CAPA-READY')!
    expect(ready.actions).toMatchObject([{ id: 'CAPA-READY', summary: '合成 CAPA：待人工关闭。' }])
    expect(ready.tasks).toMatchObject([
      { taskId: 'TASK-CAPA-READY', status: 'In Progress', dueDate: '2026-12-01T00:00:00Z' },
      { taskId: 'TASK-CAPA-RESOLVED', status: 'Resolved', dueDate: '2026-12-11T00:00:00Z' },
      { taskId: 'TASK-CAPA-TODO', status: 'To Do', dueDate: '2026-12-10T00:00:00Z' },
      { taskId: 'TASK-CAPA-UNKNOWN', status: 'SYN-NOVEL-STATE', dueDate: '2026-12-12T00:00:00Z' },
    ])
    expect(archiveMarkdown.body).toContain(`- rootCause: ${ready.rootCause}`)
    expect(archiveMarkdown.body).toContain(`summary=${(ready.actions as Array<{ summary: string }>)[0].summary}`)
    expect(archiveMarkdown.body).toContain(`dueDate=${(ready.tasks as Array<{ dueDate: string }>)[0].dueDate}`)
    for (const task of ready.tasks as Array<{ taskId: string; status: string; dueDate: string }>) {
      const line = archiveMarkdown.body.split('\n').find((text) => text.startsWith(`- task: taskId=${task.taskId} ·`))
      expect(line).toContain(`status=${task.status}`)
      expect(line).toContain(`dueDate=${task.dueDate}`)
    }
    const multi = data.items.find((item) => item.riskId === 'RSK-CAPA-MULTI')!
    expect(multi.tasks).toMatchObject([
      { taskId: 'TASK-CAPA-BLANK', status: '   ', dueDate: '' },
      { taskId: 'TASK-CAPA-MULTI', status: null, dueDate: null },
    ])
    const blankLine = archiveMarkdown.body.split('\n').find((text) => text.startsWith('- task: taskId=TASK-CAPA-BLANK ·'))
    const nullLine = archiveMarkdown.body.split('\n').find((text) => text.startsWith('- task: taskId=TASK-CAPA-MULTI ·'))
    expect(blankLine).toContain('status=   ')
    expect(blankLine).toContain('dueDate=')
    expect(nullLine).toContain('status=null')
    expect(nullLine).toContain('dueDate=null')
    expect(archiveMarkdown.body).toContain('### RSK-CAPA-READY-NO-LINK')
    expect(archiveMarkdown.body).toContain('### RSK-CAPA-MULTI')
    expect(archiveMarkdown.body).not.toContain('跨研究内容不得展示')
    expect(archiveMarkdown.body).not.toContain('非合成内容不得展示')
    expect(archiveMarkdown.body).not.toContain('TASK-WRONG-SITE')

    const readyRow = screen.getByTestId('capa-evidence-row-RSK-CAPA-READY')
    fireEvent.click(within(readyRow).getByRole('button', { name: '展开证据 RSK-CAPA-READY' }))
    const readyDetail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-READY')
    for (const value of [ready.rootCause, ready.assignee, ready.effectivenessNote, (ready.actions as Array<{ summary: string }>)[0].summary, (ready.tasks as Array<{ dueDate: string }>)[0].dueDate]) {
      expect(readyDetail).toHaveTextContent(String(value))
    }
    expect(readyDetail).toHaveTextContent('待人工复核关闭')
    expect(readyDetail).not.toHaveTextContent('逾期')
    for (const task of ready.tasks as Array<{ taskId: string; status: string; dueDate: string }>) {
      const shownStatus = task.status === 'SYN-NOVEL-STATE' ? '未知状态（原始值：SYN-NOVEL-STATE）' : task.status
      expect(within(readyDetail).getByText(`${task.taskId} · 原始状态：${shownStatus} · 到期日：${task.dueDate}`)).toBeInTheDocument()
    }
    expect(readyDetail).not.toHaveTextContent('跨研究内容不得展示')
    expect(readyDetail).not.toHaveTextContent('非合成内容不得展示')
    expect(readyDetail).not.toHaveTextContent('TASK-CROSS-STUDY')
    expect(readyDetail).not.toHaveTextContent('TASK-NON-SYN')
    expect(readyDetail).not.toHaveTextContent('TASK-WRONG-SITE')

    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 JSON' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    const downloaded = JSON.parse(await blobs[0].text()) as { exportedAt: string; items: unknown[] }
    const { exportedAt, ...withoutExportTime } = downloaded
    expect(exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(withoutExportTime).toEqual(query.json.data)
    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 Markdown' }))
    await waitFor(() => expect(blobs).toHaveLength(2))
    const normalizeExportTime = (markdown: string) => markdown.replace(/^- exportedAt: .*$/m, '- exportedAt: <UTC>')
    expect(normalizeExportTime(await blobs[1].text())).toBe(normalizeExportTime(archiveMarkdown.body))

    const noLinkRow = screen.getByTestId('capa-evidence-row-RSK-CAPA-READY-NO-LINK')
    fireEvent.click(within(noLinkRow).getByRole('button', { name: '展开证据 RSK-CAPA-READY-NO-LINK' }))
    const noLinkDetail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-READY-NO-LINK')
    expect(noLinkDetail).toHaveTextContent('无关联 CAPA')
    expect(noLinkDetail).toHaveTextContent('无关联任务')
    expect(noLinkDetail).toHaveTextContent('当前状态不允许关闭')

    const multiRow = screen.getByTestId('capa-evidence-row-RSK-CAPA-MULTI')
    fireEvent.click(within(multiRow).getByRole('button', { name: '展开证据 RSK-CAPA-MULTI' }))
    const multiDetail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-MULTI')
    expect(multiDetail).toHaveTextContent('缺人工根因')
    expect(multiDetail).toHaveTextContent('缺责任人/CAPA')
    expect(multiDetail).toHaveTextContent('缺有效性验证')
    expect(multiDetail).toHaveTextContent('摘要未录入')
    expect(multiDetail).toHaveTextContent('到期日未录入')
    expect(within(multiDetail).getByText('TASK-CAPA-MULTI · 原始状态：状态未录入 · 到期日：到期日未录入')).toBeInTheDocument()
    expect(within(multiDetail).getByText('TASK-CAPA-BLANK · 原始状态：状态未录入 · 到期日：到期日未录入')).toBeInTheDocument()
    expect(multiDetail).not.toHaveTextContent('待人工复核关闭')

    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'close_allowed' } })
    await waitFor(() => expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('close_allowed'))
    expect(screen.getByTestId('capa-evidence-row-RSK-CAPA-READY')).toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-row-RSK-CAPA-READY-NO-LINK')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-row-RSK-CAPA-MULTI')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-detail-RSK-CAPA-MULTI')).not.toBeInTheDocument()

    const link = within(screen.getByTestId('capa-evidence-row-RSK-CAPA-READY'))
      .getByRole('link', { name: '查看复盘 RSK-CAPA-READY' })
    expect(link).toHaveAttribute('href', '/review?studyId=SYN-STUDY-001&readiness=close_allowed&subjectId=RSK-CAPA-READY')
    fireEvent.click(link)
    const review = await screen.findByRole('heading', { name: '只读复盘' })
    const pack = review.closest('[data-review-pack]')
    expect(pack).toHaveAttribute('data-review-pack', 'RSK-CAPA-READY')
    expect(pack).toHaveAttribute('data-traceable', 'true')
    const liveReview = await request(port, '/api/rbqm/reviews/RSK-CAPA-READY')
    expect(pack).toHaveAttribute('data-config-version', (liveReview.json.data as { configVersion: string }).configVersion)
    expect(within(pack as HTMLElement).getByRole('region', { name: '系统规则触发事实' })).toBeInTheDocument()
    // Re-enter the review URL without navigation state, as in a copied URL or a fresh history entry.
    await navigate(link.getAttribute('href')!)
    fireEvent.click(screen.getByRole('link', { name: '返回 CAPA 看板' }))
    expect(await screen.findByTestId('capa-evidence-filter-context')).toHaveTextContent('SYN-STUDY-001 · 就绪 close_allowed')
    expect(screen.getByTestId('capa-kpi-matched')).toHaveTextContent('1')
    expect(screen.getByTestId('capa-evidence-row-RSK-CAPA-READY')).toBeInTheDocument()

    await navigate('/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY-NO-LINK')
    expect(await screen.findByRole('heading', { name: '只读复盘' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '返回 CAPA 看板' })).toHaveAttribute('href', '/capa/evidence?studyId=SYN-STUDY-001')
    await navigate('/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-MULTI')
    expect(await screen.findByRole('alert')).toHaveTextContent('不能打开复盘')

    for (const invalid of [
      '/review?studyId=SYN-STUDY-999&subjectId=RSK-CAPA-READY',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-DOES-NOT-EXIST',
      '/review?studyId=REAL-STUDY&subjectId=RSK-CAPA-READY',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY&subjectId=RSK-CAPA-MULTI',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-%2Fwrong',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY&readiness=close_allowed&gap=missing_effectiveness',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY&studyId=SYN-STUDY-999',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY&gap=missing_root_cause&gap=missing_root_cause',
      '/review?studyId=SYN-STUDY-001&subjectId=RSK-CAPA-READY&returnTo=https%3A%2F%2Fexample.invalid',
      '/capa/evidence?studyId=SYN-DOES-NOT-EXIST',
      '/capa/evidence?readiness=close_allowed&gap=missing_effectiveness',
    ]) {
      frontendRequests.length = 0
      await navigate(invalid)
      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: '只读复盘' })).not.toBeInTheDocument()
      expect(screen.queryByTestId('capa-evidence-items')).not.toBeInTheDocument()
      expect(frontendRequests.some(({ path }) => path.includes('/reviews') || path.includes('studyId=ALL'))).toBe(false)
    }

    const oldLinkContext = '/capa/evidence?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_owner_capa'
    await navigate(oldLinkContext)
    const unavailableRow = await screen.findByTestId('capa-evidence-row-RSK-KRI-101')
    expect(within(unavailableRow).queryByRole('link', { name: /查看复盘/ })).toBeNull()
    expect(unavailableRow).toHaveTextContent('不可打开复盘：缺少越界次数和生成时间')
    fireEvent.click(within(unavailableRow).getByRole('button', { name: '展开证据 RSK-KRI-101' }))
    const unavailableDetail = screen.getByTestId('capa-evidence-detail-RSK-KRI-101')
    expect(within(unavailableDetail).queryByRole('link', { name: /查看复盘/ })).toBeNull()
    expect(unavailableDetail).toHaveTextContent('不可打开复盘：缺少越界次数和生成时间')
    await navigate('/review?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_owner_capa&subjectId=RSK-KRI-101')
    expect(await screen.findByRole('alert')).toHaveTextContent('不能打开复盘')
    fireEvent.click(screen.getByRole('link', { name: '返回 CAPA 看板' }))
    expect(await screen.findByTestId('capa-evidence-filter-context')).toHaveTextContent('missing_root_cause,missing_owner_capa')
    expect(Array.from(screen.getByTestId('capa-evidence-items').querySelectorAll('[data-testid^="capa-evidence-row-"]')).map((row) => row.getAttribute('data-testid')?.replace('capa-evidence-row-', ''))).toEqual(['RSK-CAPA-MULTI', 'RSK-KRI-101', 'RSK-KRI-105', 'RSK-KRI-MISSING', 'RSK-QTL-001'])

    const intersection = '/capa/evidence?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_effectiveness'
    await navigate(intersection)
    expect(await screen.findByTestId('capa-evidence-row-RSK-CAPA-MULTI')).toBeInTheDocument()
    const visibleRiskIds = () => Array.from(screen.getByTestId('capa-evidence-items').querySelectorAll('[data-testid^="capa-evidence-row-"]'))
      .map((row) => row.getAttribute('data-testid')?.replace('capa-evidence-row-', ''))
    const initialRiskIds = visibleRiskIds()
    const multiRowAfterReturn = screen.getByTestId('capa-evidence-row-RSK-CAPA-MULTI')
    expect(within(multiRowAfterReturn).queryByRole('link', { name: /查看复盘/ })).toBeNull()
    expect(multiRowAfterReturn).toHaveTextContent('不可打开复盘：缺少越界次数和生成时间')
    await navigate('/review?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_effectiveness&subjectId=RSK-CAPA-MULTI')
    expect(await screen.findByRole('alert')).toHaveTextContent('不能打开复盘')
    fireEvent.click(screen.getByRole('link', { name: '返回 CAPA 看板' }))
    expect(await screen.findByTestId('capa-evidence-filter-context')).toHaveTextContent('SYN-STUDY-001 · 就绪 missing_root_cause,missing_effectiveness')
    expect(visibleRiskIds()).toEqual(initialRiskIds)
    const writeText = vi.fn<Clipboard['writeText']>().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.create(navigator, {
      clipboard: { value: { writeText } },
    }))
    fireEvent.click(screen.getByRole('button', { name: '复制续审链接' }))
    expect(await screen.findByRole('status')).toHaveTextContent('已复制续审链接')
    const copiedUrl = new URL(writeText.mock.calls[0][0])
    expect(copiedUrl.pathname + copiedUrl.search).toBe(intersection)

    view.unmount()
    const freshClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const freshRouter = createMemoryRouter(routes, { initialEntries: [copiedUrl.pathname + copiedUrl.search] })
    render(<QueryClientProvider client={freshClient}><RouterProvider router={freshRouter} /></QueryClientProvider>)
    await screen.findByTestId('capa-evidence-row-RSK-CAPA-MULTI')
    const currentRiskIds = visibleRiskIds()
    expect(screen.getByTestId('capa-kpi-matched')).toHaveTextContent(String(currentRiskIds.length))
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      expect(screen.getByTestId('capa-print-watermark')).toHaveTextContent(CAPA_EVIDENCE_ARCHIVE_WATERMARK)
      expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('SYN-STUDY-001 · 就绪 missing_root_cause,missing_effectiveness')
    })
    fireEvent.click(screen.getByRole('button', { name: '打印只读归档' }))
    expect(print).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 JSON' }))
    await waitFor(() => expect(blobs).toHaveLength(3))
    const intersectionJson = JSON.parse(await blobs[2].text())
    expect(intersectionJson.matchedCount).toBe(currentRiskIds.length)
    expect(intersectionJson.items.map((item: { riskId: string }) => item.riskId)).toEqual(currentRiskIds)
    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 Markdown' }))
    await waitFor(() => expect(blobs).toHaveLength(4))
    const intersectionMarkdown = await blobs[3].text()
    expect(intersectionMarkdown).toContain(`- matchedCount: ${currentRiskIds.length}`)
    expect(Array.from(intersectionMarkdown.matchAll(/^### (RSK-.*)$/gm), (match) => match[1])).toEqual(currentRiskIds)
    expect(frontendRequests.every(({ method }) => method === 'GET')).toBe(true)

    const afterRbqm = await captureRbqm(port)
    const afterCtq = readFileSync(planFile)
    expect(afterRbqm).toEqual(beforeRbqm)
    expect(afterCtq.equals(beforeCtq)).toBe(true)
  }, 30000)
})
