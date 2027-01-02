import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AuditTrail from '../src/components/AuditTrail'
import {
  COMBINED_AUDIT_WATERMARK,
  CTQ_EMPTY_NOTICE,
  type CombinedAuditJsonExport,
  type CombinedAuditMarkdownExport,
} from '../src/api/hooks'
import {
  STATIC_COMBINED_AUDIT_NOTICE,
  STATIC_EXPORT_UNAVAILABLE_MESSAGE,
  fetchCombinedAudit,
} from '../src/rbqm/combinedAudit'
import offlineSnapshot from '../public/api/rbqm-offline.json'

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
  const planFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-audit-')), 'ctq-plan.json')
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
  let json: Record<string, unknown> = {}
  if (text && (res.headers.get('content-type') || '').includes('application/json')) {
    json = JSON.parse(text) as Record<string, unknown>
  }
  return { status: res.status, headers: res.headers, json, text }
}

async function captureSystemSnapshot(port: number, planFile: string) {
  const [risks, thresholds, audit, ctqVersions] = await Promise.all([
    send(port, 'GET', '/api/rbqm/risks'),
    send(port, 'GET', '/api/rbqm/thresholds'),
    send(port, 'GET', '/api/rbqm/audit'),
    send(port, 'GET', '/api/ctq/versions'),
  ])
  return {
    risks: risks.json.data,
    thresholds: thresholds.json.data,
    legacyAudit: audit.json.data,
    ctqVersions: ctqVersions.json,
    ctqFileExists: existsSync(planFile),
    ctqFileBytes: existsSync(planFile) ? readFileSync(planFile, 'utf8') : null,
  }
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('dual-store combined audit trail and deterministic JSON/Markdown archive blackbox', () => {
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

  it('covers empty CtQ boundary, SYN-STUDY-001 + SYN-FICTION-MIST-001 union, exports, 422 gates, and zero writeback', async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    planFile = started.planFile

    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rbqm-combined-audit')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    // Stage 1: Empty CtQ store -> ctqEventCount=0 + explicit notice, never creates file or fabricates CtQ events
    const emptySnapshotBefore = await captureSystemSnapshot(port, planFile)
    expect(emptySnapshotBefore.ctqFileExists).toBe(false)

    const firstRender = render(<Harness><AuditTrail /></Harness>)
    await waitFor(() => expect(screen.getByText('AUD-0005')).toBeInTheDocument())
    expect(within(firstRender.container.querySelector('[data-audit-kpi="ctq"]')!).getByText('0')).toBeInTheDocument()
    expect(firstRender.container.querySelector('[data-ctq-empty-notice="true"]')).toHaveTextContent(CTQ_EMPTY_NOTICE)
    expect(firstRender.container.querySelector('[data-source-store="ctq"]')).toBeNull()
    expect(existsSync(planFile)).toBe(false)
    cleanup()

    // Stage 2: Seed real CtQ lifecycle on SYN-FICTION-MIST-001 (extract, approve x2, rollback, reject with Markdown special chars)
    const protocolText = readFileSync(PROTOCOL_FIXTURE, 'utf8')
    const d1 = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(d1.status).toBe(200)
    const a1 = await send(port, 'POST', `/api/ctq/drafts/${String(d1.json.draftId)}/approve`, {
      operator: '审阅员-合成甲',
      decisions: [
        { candidateId: 'KRI-01', accept: true, warningThreshold: 4, actionThreshold: 9, monitoringMethod: 'CENTRAL_REVIEW' },
        { candidateId: 'QTL-01', accept: false },
      ],
    })
    expect(a1.status).toBe(200)

    const d2 = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(d2.status).toBe(200)
    const a2 = await send(port, 'POST', `/api/ctq/drafts/${String(d2.json.draftId)}/approve`, {
      operator: '审阅员-合成乙',
      decisions: [
        { candidateId: 'KRI-01', accept: true, warningThreshold: 3, actionThreshold: 8, monitoringMethod: 'CENTRAL_REVIEW' },
        { candidateId: 'QTL-01', accept: false },
      ],
    })
    expect(a2.status).toBe(200)

    const rb = await send(port, 'POST', '/api/ctq/active/rollback', {
      operator: '审阅员-合成丙',
      reason: '合成回滚：包含|管道符与`反引号`和\n换行',
      studyCode: 'SYN-FICTION-MIST-001',
    })
    expect(rb.status).toBe(200)

    const d3 = await send(port, 'POST', '/api/ctq/extract', { protocolText })
    expect(d3.status).toBe(200)
    const rej = await send(port, 'POST', `/api/ctq/drafts/${String(d3.json.draftId)}/reject`, {
      operator: '审阅员-合成丁',
      reason: '合成驳回,含逗号|与<tag>',
    })
    expect(rej.status).toBe(200)

    // Freeze byte-level snapshot BEFORE all read-only UI interactions, exports, and negative probes
    const snapshotBefore = await captureSystemSnapshot(port, planFile)
    expect(snapshotBefore.ctqFileExists).toBe(true)

    const jsonExports: Array<{ filename: string; payload: CombinedAuditJsonExport }> = []
    const mdExports: CombinedAuditMarkdownExport[] = []

    const { container } = render(
      <Harness>
        <AuditTrail
          onJsonExported={(item) => jsonExports.push(item)}
          onMarkdownExported={(item) => mdExports.push(item)}
        />
      </Harness>,
    )

    // Wait for both RBQM (5 initial) and CtQ (7 events) to render
    await waitFor(() => {
      expect(within(container.querySelector('[data-audit-kpi="rbqm"]')!).getByText('5')).toBeInTheDocument()
      expect(within(container.querySelector('[data-audit-kpi="ctq"]')!).getByText('7')).toBeInTheDocument()
    })
    expect(container.querySelector('[data-ctq-empty-notice="true"]')).toBeNull()
    expect(container.querySelector('[data-source-store="rbqm"]')).toBeTruthy()
    expect(container.querySelector('[data-source-store="ctq"]')).toBeTruthy()

    // Expand one CtQ row and check before/after/sourceHash
    fireEvent.click(screen.getByText('EV-0005'))
    const detailPanel = await waitFor(() => {
      const el = container.querySelector('[data-audit-details="EV-0005"]')
      expect(el).toBeTruthy()
      return el as HTMLElement
    })
    expect(detailPanel).toHaveTextContent('MP-0002')
    expect(detailPanel).toHaveTextContent('MP-0001')

    // Filter to SYN-FICTION-MIST-001 (1 RBQM + 7 CtQ = 8 events) and download JSON + Markdown archives
    fireEvent.change(screen.getByLabelText('研究号筛选'), { target: { value: 'SYN-FICTION-MIST-001' } })
    await waitFor(() => {
      const rbqmKpi = container.querySelector('[data-audit-kpi="rbqm"]')
      const ctqKpi = container.querySelector('[data-audit-kpi="ctq"]')
      expect(rbqmKpi).toBeTruthy()
      expect(ctqKpi).toBeTruthy()
      expect(within(rbqmKpi as HTMLElement).getByText('1')).toBeInTheDocument()
      expect(within(ctqKpi as HTMLElement).getByText('7')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /导出 JSON 归档/ }))
    await waitFor(() => expect(jsonExports).toHaveLength(1))
    expect(jsonExports[0].filename).toBe('rbm-synthetic-combined-audit-SYN-FICTION-MIST-001-all.json')
    expect(jsonExports[0].payload.totalCount).toBe(8)
    expect(jsonExports[0].payload.rbqmEventCount).toBe(1)
    expect(jsonExports[0].payload.ctqEventCount).toBe(7)
    expect(jsonExports[0].payload.physicalSeparationMaintained).toBe(true)
    expect(jsonExports[0].payload.part11Certified).toBe(false)
    expect(jsonExports[0].payload.watermark).toBe(COMBINED_AUDIT_WATERMARK)

    fireEvent.click(screen.getByRole('button', { name: /导出 Markdown 归档/ }))
    await waitFor(() => expect(mdExports).toHaveLength(1))
    expect(mdExports[0].filename).toBe('rbm-synthetic-combined-audit-SYN-FICTION-MIST-001-all.md')
    expect(mdExports[0].markdown).toContain(COMBINED_AUDIT_WATERMARK)
    expect(mdExports[0].markdown).toContain('- rbqmEventCount: 1')
    expect(mdExports[0].markdown).toContain('- ctqEventCount: 7')
    expect(mdExports[0].markdown).toContain('\\|管道符与\\`反引号\\`和<br>换行')
    expect(mdExports[0].markdown).toContain('```text\n监测计划从 MP-0002 回滚至 MP-0001：合成回滚：包含|管道符与`反引号`和\n换行。\n```')
    expect(mdExports[0].markdown).toContain('\\<tag\\>')

    // Verify 0-match deterministic empty archive and fail-closed 422 negative gates directly against live backend
    const emptyArchive = await send(port, 'GET', '/api/rbqm/audit/export.md?studyId=SYN-STUDY-999')
    expect(emptyArchive.status).toBe(200)
    expect(emptyArchive.text).toContain(COMBINED_AUDIT_WATERMARK)
    expect(emptyArchive.text).toContain('- totalCount: 0')

    const nonSyn = await send(port, 'GET', '/api/rbqm/audit/combined?studyId=REAL-CLINICAL-01')
    expect(nonSyn.status).toBe(422)
    expect(nonSyn.json.code).toBe('NON_SYNTHETIC_STUDY')

    const badStore = await send(port, 'GET', '/api/rbqm/audit/export.json?sourceStore=merged')
    expect(badStore.status).toBe(422)
    expect(badStore.json.code).toBe('INVALID_SOURCE_STORE')

    const dupParam = await send(port, 'GET', '/api/rbqm/audit/export.md?sourceStore=rbqm&sourceStore=ctq')
    expect(dupParam.status).toBe(422)
    expect(dupParam.json.code).toBe('DUPLICATE_QUERY_PARAM')

    // Byte-level zero writeback across both physical stores
    const snapshotAfter = await captureSystemSnapshot(port, planFile)
    expect(snapshotAfter).toEqual(snapshotBefore)

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
    clickSpy.mockRestore()
    cleanup()
  }, 25000)
})

const PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

describe('GitHub Pages static-host HTTP 404 HTML fallback blackbox for /audit', () => {
  let staticServer: ReturnType<typeof createHttpServer> | null = null
  let staticOrigin = ''

  beforeAll(async () => {
    staticServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '/'
      if (url === '/api/rbqm-offline.json' || url === '/RBM/api/rbqm-offline.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(offlineSnapshot))
        return
      }
      if (url.includes('entityId=NO-CONTENT-TYPE-404')) {
        res.writeHead(404)
        res.end(PAGES_404_HTML)
        return
      }
      if (url.includes('entityId=PLAIN-TEXT-404')) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('Not Found')
        return
      }
      if (url.includes('entityId=JSON-422')) {
        res.writeHead(422, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, code: 'CTQ_STORE_CORRUPTED', message: 'real 422' }))
        return
      }
      if (url.includes('entityId=JSON-500')) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, code: 'CTQ_STORE_UNREADABLE', message: 'real 500' }))
        return
      }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(PAGES_404_HTML)
    })
    await new Promise<void>((resolve) => {
      staticServer!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = staticServer.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('failed to bind static host simulator')
    }
    staticOrigin = `http://127.0.0.1:${addr.port}`
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    vi.unstubAllGlobals()
    cleanup()
  })

  afterAll(async () => {
    if (staticServer) {
      await new Promise<void>((resolve) => staticServer!.close(() => resolve()))
    }
  })

  it('degrades /audit cleanly on live HTTP 404 HTML when flag=1 and enforces fail-closed boundaries', async () => {
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = raw.startsWith('http') ? raw : `${staticOrigin}${raw}`
      return nativeFetch(url, init)
    })

    // 1) Without VITE_RBQM_STATIC_FALLBACK or with 'true' (non-'1') -> fails closed on 404 HTML
    await expect(fetchCombinedAudit()).rejects.toMatchObject({ status: 404 })
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = 'true'
    await expect(fetchCombinedAudit()).rejects.toMatchObject({ status: 404 })

    // 2) With VITE_RBQM_STATIC_FALLBACK=1 -> renders offline RBQM audit cleanly over HTTP 404 HTML
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const { container } = render(<Harness><AuditTrail /></Harness>)
    await waitFor(() => expect(screen.getByText('AUD-0005')).toBeInTheDocument())
    expect(within(container.querySelector('[data-audit-kpi="rbqm"]')!).getByText('5')).toBeInTheDocument()
    expect(within(container.querySelector('[data-audit-kpi="ctq"]')!).getByText('0')).toBeInTheDocument()
    expect(container.querySelector('[data-static-fallback-notice="true"]')).toHaveTextContent(STATIC_COMBINED_AUDIT_NOTICE)
    expect(container.querySelector('[data-ctq-empty-notice="true"]')).toHaveTextContent(CTQ_EMPTY_NOTICE)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(container.textContent).not.toContain('<!DOCTYPE html')

    // 3) Export clicks on static host return clean Chinese notice without HTML dump
    fireEvent.click(screen.getByRole('button', { name: /导出 JSON 归档/ }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(STATIC_EXPORT_UNAVAILABLE_MESSAGE))
    expect(screen.getByRole('alert').textContent).not.toContain('<!DOCTYPE html')

    fireEvent.click(screen.getByRole('button', { name: /导出 Markdown 归档/ }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(STATIC_EXPORT_UNAVAILABLE_MESSAGE))
    expect(screen.getByRole('alert').textContent).not.toContain('<!DOCTYPE html')

    // 4) Strict fail-closed boundaries preserved even with flag=1
    await expect(fetchCombinedAudit({ entityId: 'NO-CONTENT-TYPE-404' })).rejects.toMatchObject({ status: 404 })
    await expect(fetchCombinedAudit({ entityId: 'PLAIN-TEXT-404' })).rejects.toMatchObject({ status: 404 })
    await expect(fetchCombinedAudit({ entityId: 'JSON-422' })).rejects.toMatchObject({ status: 422 })
    await expect(fetchCombinedAudit({ entityId: 'JSON-500' })).rejects.toMatchObject({ status: 500 })
    await expect(fetchCombinedAudit({ studyId: 'REAL-STUDY-001' })).rejects.toMatchObject({ status: 422 })
  }, 15000)
})
