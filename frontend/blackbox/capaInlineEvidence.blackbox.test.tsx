import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CapaEvidenceBoard from '../src/components/CapaEvidenceBoard'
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

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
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
    render(<QueryClientProvider client={client}><CapaEvidenceBoard /></QueryClientProvider>)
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

    const afterRbqm = await captureRbqm(port)
    const afterCtq = readFileSync(planFile)
    expect(afterRbqm).toEqual(beforeRbqm)
    expect(afterCtq.equals(beforeCtq)).toBe(true)
  }, 30000)
})
