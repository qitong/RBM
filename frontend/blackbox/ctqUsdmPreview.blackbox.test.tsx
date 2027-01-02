import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CtqPrelude from '../src/components/CtqPrelude'
import { ThresholdProvider } from '../src/context/ThresholdContext'
import { SYNTHETIC_USDM_DEMO_DOCUMENT } from '../src/ctq/usdmPreview'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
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

async function startApi(): Promise<{ port: number; proc: ChildProcess; storeFile: string }> {
  const port = await freePort()
  const storeFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-ctq-usdm-bb-')), 'plan.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: BACKEND, env: { ...process.env, RBM_CTQ_STORE: storeFile }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  proc.stdout?.on('data', (chunk) => { log += chunk.toString() })
  proc.stderr?.on('data', (chunk) => { log += chunk.toString() })
  const started = Date.now()
  while (Date.now() - started < 15000) {
    if (proc.exitCode !== null) throw new Error(`API exited ${proc.exitCode}: ${log}`)
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return { port, proc, storeFile }
    } catch {
      await delay(100)
    }
  }
  proc.kill()
  throw new Error(`API did not start: ${log}`)
}

async function sendRaw(port: number, method: string, pathname: string, body?: unknown) {
  const res = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  return { status: res.status, json }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>
        <MemoryRouter initialEntries={['/ctq-plan']}>
          {children}
        </MemoryRouter>
      </ThresholdProvider>
    </QueryClientProvider>
  )
}

describe('CtQ USDM v4.0 minimal subset preview black-box end-to-end (/ctq-plan + FastAPI)', () => {
  let port = 0
  let proc: ChildProcess | null = null
  let storeFile = ''

  beforeAll(() => {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = raw.startsWith('http') ? raw : `http://127.0.0.1:${port}${raw}`
      return nativeFetch(url, init)
    })
  })

  afterEach(() => {
    localStorage.clear()
    cleanup()
  })

  afterAll(() => {
    if (proc) proc.kill()
    vi.unstubAllGlobals()
  })

  async function boot() {
    if (proc) proc.kill()
    const started = await startApi()
    port = started.port
    proc = started.proc
    storeFile = started.storeFile
  }

  it('Positive: previews SYN-STUDY-001 with zero write-back, explicitly creates unapproved draft, and requires human approval', async () => {
    await boot()
    const rbqmBefore = await sendRaw(port, 'GET', '/api/rbqm/thresholds')

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())

    // Switch to USDM tab and fill built-in synthetic demo
    fireEvent.click(screen.getByTestId('ctq-mode-usdm'))
    fireEvent.click(screen.getByTestId('usdm-fill-demo'))
    expect((screen.getByTestId('usdm-json-input') as HTMLTextAreaElement).value).toContain('SYN-STUDY-001')
    fireEvent.click(screen.getByTestId('usdm-run-preview'))

    await waitFor(() =>
      expect(document.querySelector('[data-usdm-preview-result="true"]')).not.toBeNull(),
    )
    const resultEl = document.querySelector('[data-usdm-preview-result="true"]') as HTMLElement
    expect(resultEl.getAttribute('data-usdm-code')).toBe('PREVIEW_OK')
    expect(resultEl.getAttribute('data-usdm-approval-status')).toBe('preview_only')
    expect(document.querySelector('[data-usdm-disclaimer="true"]')).toHaveTextContent('非完整 CDISC CORE 认证')
    expect(document.querySelector('[data-usdm-unmapped-field="study.epochs"]')).not.toBeNull()
    expect(document.querySelector('[data-usdm-unmapped-field="study.studyDesigns"]')).not.toBeNull()
    expect(document.querySelector('[data-usdm-unmapped-field="study.encounters"]')).not.toBeNull()
    expect(document.querySelector('[data-usdm-candidate="KRI-01"]')).not.toBeNull()
    expect(document.querySelector('[data-usdm-candidate-metric="important_pd_proportion"]')).not.toBeNull()

    // Preview MUST cause byte-for-byte zero write-back on CtQ store & RBQM store
    expect(existsSync(storeFile)).toBe(false)
    const activeAfterPreview = await sendRaw(port, 'GET', '/api/ctq/active')
    expect(activeAfterPreview.json.active).toBeNull()
    const rbqmAfterPreview = await sendRaw(port, 'GET', '/api/rbqm/thresholds')
    expect(rbqmAfterPreview.json).toEqual(rbqmBefore.json)

    // Explicitly convert to unapproved draft
    fireEvent.click(screen.getByTestId('usdm-create-draft'))
    await waitFor(() => expect(screen.getByText('草稿 DR-0001 · 未批准')).toBeInTheDocument())

    // Draft alone does NOT become active
    const activeAfterDraft = await sendRaw(port, 'GET', '/api/ctq/active')
    expect(activeAfterDraft.json.active).toBeNull()

    // Human explicitly approves KRI-01 & QTL-01 via existing approval gate
    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    fireEvent.click(screen.getByLabelText('接受 QTL-01'))
    fireEvent.change(screen.getByLabelText('操作者'), { target: { value: '质量负责人-合成USDM' } })
    fireEvent.click(screen.getByRole('button', { name: '批准所选' }))

    await waitFor(() => expect(screen.getByText('已写入版本 MP-0001')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())
    const activeSection = screen.getByRole('heading', { name: '生效监测计划' }).closest('section') as HTMLElement
    expect(within(activeSection).getByText(/研究 SYN-STUDY-001/)).toBeInTheDocument()

    const rbqmAfterApprove = await sendRaw(port, 'GET', '/api/rbqm/thresholds')
    expect(rbqmAfterApprove.json).toEqual(rbqmBefore.json)
  }, 30000)

  it('Boundary & Negative: surfaces NO_CANDIDATES + unmappedFields, fails closed 422 on invalid USDM inputs with zero write-back, and preserves Chinese text mode', async () => {
    await boot()

    // Seed one draft to capture non-empty disk bytes for byte-for-byte non-mutation checks
    const seeded = await sendRaw(port, 'POST', '/api/ctq/usdm/drafts', SYNTHETIC_USDM_DEMO_DOCUMENT)
    expect(seeded.status).toBe(200)
    const diskBefore = readFileSync(storeFile, 'utf8')
    const rbqmBefore = await sendRaw(port, 'GET', '/api/rbqm/thresholds')

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByLabelText('合成方案文本')).toBeInTheDocument())

    // Switch to USDM tab and test NO_CANDIDATES boundary with extra valid USDM fields
    fireEvent.click(screen.getByTestId('ctq-mode-usdm'))
    const noCandidatesDoc = JSON.stringify({
      usdmVersion: '4.0',
      study: {
        id: 'SYN-USDM-EMPTY-002',
        title: '无候选合成骨架',
        epochs: [{ id: 'EP-01', name: 'Screening' }],
        studyDesigns: [{ id: 'SD-01', name: 'Parallel' }],
      },
    })
    fireEvent.change(screen.getByTestId('usdm-json-input'), { target: { value: noCandidatesDoc } })
    fireEvent.click(screen.getByTestId('usdm-run-preview'))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('NO_CANDIDATES'))
    expect(document.querySelector('[data-usdm-unmapped-field="study.epochs"]')).not.toBeNull()
    expect(document.querySelector('[data-usdm-unmapped-field="study.studyDesigns"]')).not.toBeNull()
    expect(screen.getByTestId('usdm-create-draft')).toBeDisabled()

    // Test malformed JSON in UI -> 422 INVALID_JSON
    fireEvent.change(screen.getByTestId('usdm-json-input'), { target: { value: '{not valid json' } })
    fireEvent.click(screen.getByTestId('usdm-run-preview'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('INVALID_JSON'))
    expect(screen.getByTestId('usdm-create-draft')).toBeDisabled()

    // Direct API negative fail-closed checks (non-SYN, broken link, negative threshold, 400-digit int)
    const badNonSyn = structuredClone(SYNTHETIC_USDM_DEMO_DOCUMENT) as unknown as Record<string, unknown>
    ;(badNonSyn.study as Record<string, unknown>).id = 'NCT09999999'
    ;(badNonSyn.study as Record<string, unknown>).studyIdentifiers = [
      { id: 'SYN-STUDY-001', text: 'SYN-STUDY-001', studyIdentifier: 'NCT09999999' },
    ]
    expect((await sendRaw(port, 'POST', '/api/ctq/usdm/preview', badNonSyn)).status).toBe(422)

    const badLink = structuredClone(SYNTHETIC_USDM_DEMO_DOCUMENT) as unknown as Record<string, unknown>
    const ext = (badLink.study as Record<string, unknown>).rbmExtensions as Record<string, Array<Record<string, unknown>>>
    ext.kri[0].linkedProcess = 'CP-999'
    expect((await sendRaw(port, 'POST', '/api/ctq/usdm/preview', badLink)).status).toBe(422)

    const badNeg = structuredClone(SYNTHETIC_USDM_DEMO_DOCUMENT) as unknown as Record<string, unknown>
    const extNeg = (badNeg.study as Record<string, unknown>).rbmExtensions as Record<string, Array<Record<string, unknown>>>
    extNeg.kri[0].suggestedWarning = -5
    expect((await sendRaw(port, 'POST', '/api/ctq/usdm/preview', badNeg)).status).toBe(422)

    const hugeIntRaw = `{"usdmVersion":"4.0","study":{"id":"SYN-USDM-01","title":"t","rbmExtensions":{"qtl":[{"id":"QTL-01","title":"x","quote":"q","unit":"SD","suggestedAction":1${'0'.repeat(400)}}]}}}`
    const hugeRes = await sendRaw(port, 'POST', '/api/ctq/usdm/preview', hugeIntRaw)
    expect(hugeRes.status).toBe(422)
    expect(hugeRes.json.code).toBe('NUMERIC_OVERFLOW')

    // Verify byte-for-byte zero write-back across all boundary & negative operations
    expect(readFileSync(storeFile, 'utf8')).toBe(diskBefore)
    expect((await sendRaw(port, 'GET', '/api/rbqm/thresholds')).json).toEqual(rbqmBefore.json)

    // Switch back to existing Chinese plain-text mode and confirm full backward compatibility
    fireEvent.click(screen.getByTestId('ctq-mode-text'))
    expect(screen.getByLabelText('合成方案文本')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '填入合成样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByText(/草稿 DR-0002 · 未批准/)).toBeInTheDocument())
  }, 30000)
})
