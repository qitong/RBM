import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ApiError, apiGetStrict, apiSendStrict } from '../src/api/client'
import {
  SINGLE_REVIEW_ARCHIVE_WATERMARK,
  fetchReviewMarkdownExport,
} from '../src/api/hooks'
import {
  CAPA_EVIDENCE_ARCHIVE_WATERMARK,
  fetchCapaEvidenceMarkdown,
} from '../src/rbqm/capaEvidenceStatic'
import offlineSnapshot from '../public/api/rbqm-offline.json'

const GITHUB_PAGES_404_HTML =
  '<!DOCTYPE html><html><head><title>Page not found · GitHub Pages</title></head><body><h1>404</h1></body></html>'

let baseUrl = ''
let server: ReturnType<typeof createServer> | null = null
const recordedRequests: Array<{ method: string; url: string }> = []

function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const method = req.method ?? 'GET'
  const url = req.url ?? '/'
  recordedRequests.push({ method, url })

  if (url === '/api/rbqm-offline.json' || url === '/RBM/api/rbqm-offline.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(offlineSnapshot))
    return
  }

  // Real backend JSON 404 / 422 simulation paths
  if (url.includes('RSK-JSON-404') || url.includes('SYN-JSON-404')) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'real backend 404' }))
    return
  }
  if (url.includes('RSK-JSON-422') || url.includes('SYN-JSON-422')) {
    res.writeHead(422, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, code: 'VALIDATION_ERROR', message: 'real backend 422' }))
    return
  }
  if (url.includes('RSK-PLAIN-TEXT-404')) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('Not Found')
    return
  }
  if (url.includes('RSK-EMPTY-404')) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('')
    return
  }
  if (url.includes('RSK-HTTP-500')) {
    res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><body>500 Internal Server Error</body></html>')
    return
  }

  // Static host (GitHub Pages) default HTTP 404 text/html
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(GITHUB_PAGES_404_HTML)
}

describe('GitHub Pages static-host HTTP 404 HTML fallback blackbox contract', () => {
  beforeAll(async () => {
    server = createServer(handleRequest)
    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('failed to bind local static-host simulator')
    }
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    delete import.meta.env.VITE_API_BASE_URL
    recordedRequests.length = 0
  })

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
  })

  it('falls back deterministically to synthetic SYN-* fixtures over live HTTP 404 text/html when flag=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    import.meta.env.VITE_API_BASE_URL = baseUrl

    // Override relative fallback fetch URL by matching localhost server origin
    const nativeFetch = globalThis.fetch.bind(globalThis)
    const origFetch = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (raw.startsWith('/')) {
        return nativeFetch(`${baseUrl}${raw}`, init)
      }
      return nativeFetch(input, init)
    }) as typeof fetch

    try {
      // 1) apiGetStrict
      const risks = await apiGetStrict<{ fallbackActive: boolean; isSynthetic: boolean; data: Array<{ studyId: string }> }>('/api/rbqm/risks')
      expect(risks.fallbackActive).toBe(true)
      expect(risks.isSynthetic).toBe(true)
      expect(risks.data.every((row) => row.studyId.startsWith('SYN-'))).toBe(true)

      // 2) fetchCapaEvidenceMarkdown
      const capaMd = await fetchCapaEvidenceMarkdown('SYN-STUDY-001', null)
      expect(capaMd.isSynthetic).toBe(true)
      expect(capaMd.markdown).toContain(CAPA_EVIDENCE_ARCHIVE_WATERMARK)
      expect(capaMd.markdown).toContain('studyFilter: SYN-STUDY-001')

      // 3) fetchReviewMarkdownExport
      const reviewMd = await fetchReviewMarkdownExport('RSK-KRI-HIST')
      expect(reviewMd.isSynthetic).toBe(true)
      expect(reviewMd.markdown).toContain(SINGLE_REVIEW_ARCHIVE_WATERMARK)
      expect(reviewMd.markdown).toContain('SYN-STUDY-001')

      // Zero writeback
      expect(recordedRequests.every((req) => req.method === 'GET')).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('enforces fail-closed boundaries over real HTTP for flag-off, JSON 404/422, empty 404, 500, and /api/ctq/*', async () => {
    import.meta.env.VITE_API_BASE_URL = baseUrl

    // 1) Flag OFF + HTTP 404 text/html -> fail closed
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    await expect(apiGetStrict('/api/rbqm/risks')).rejects.toMatchObject({ status: 404 })
    await expect(fetchCapaEvidenceMarkdown('SYN-STUDY-001', null)).rejects.toMatchObject({ status: 404 })
    await expect(fetchReviewMarkdownExport('RSK-KRI-HIST')).rejects.toMatchObject({ status: 404 })

    // 2) Flag ON + real backend application/json 404 & 422 -> fail closed
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    await expect(apiGetStrict('/api/rbqm/risks/RSK-JSON-404')).rejects.toMatchObject({ status: 404 })
    await expect(apiGetStrict('/api/rbqm/risks/RSK-JSON-422')).rejects.toMatchObject({ status: 422 })
    await expect(fetchReviewMarkdownExport('RSK-JSON-404')).rejects.toMatchObject({ status: 404 })
    await expect(fetchReviewMarkdownExport('RSK-JSON-422')).rejects.toMatchObject({ status: 422 })
    await expect(fetchCapaEvidenceMarkdown('SYN-JSON-404', null)).rejects.toMatchObject({ status: 404 })
    await expect(fetchCapaEvidenceMarkdown('SYN-JSON-422', null)).rejects.toMatchObject({ status: 422 })

    // 3) Flag ON + plain-text text/html 404, empty 404, or HTTP 500 -> fail closed
    await expect(apiGetStrict('/api/rbqm/risks/RSK-PLAIN-TEXT-404')).rejects.toMatchObject({ status: 404 })
    await expect(fetchReviewMarkdownExport('RSK-PLAIN-TEXT-404')).rejects.toMatchObject({ status: 404 })
    await expect(apiGetStrict('/api/rbqm/risks/RSK-EMPTY-404')).rejects.toMatchObject({ status: 404 })
    await expect(apiGetStrict('/api/rbqm/risks/RSK-HTTP-500')).rejects.toMatchObject({ status: 500 })

    // 4) Flag ON + /api/ctq/* -> fail closed
    await expect(apiGetStrict('/api/ctq/active')).rejects.toBeInstanceOf(ApiError)
    await expect(apiGetStrict('/api/ctq/active')).rejects.toMatchObject({ status: 404 })
    await expect(apiSendStrict('/api/ctq/versions')).rejects.toMatchObject({ status: 404 })

    // Zero fallback JSON fetches occurred during any fail-closed probe
    expect(recordedRequests.some((req) => req.url.includes('rbqm-offline.json'))).toBe(false)
  })

  it('verify_pages_dist.mjs rejects any tampered non-SYN studyId (e.g. PATIENT-REAL-001) in rbqm-offline.json', () => {
    const scriptPath = path.resolve(import.meta.dirname, '../../scripts/verify_pages_dist.mjs')
    const tmpDist = mkdtempSync(path.join(tmpdir(), 'rbm-pages-smoke-'))
    try {
      mkdirSync(path.join(tmpDist, 'assets'), { recursive: true })
      mkdirSync(path.join(tmpDist, 'api'), { recursive: true })
      const validHtml = [
        '<!doctype html><html><head>',
        '<meta name="rbqm-static-fallback" content="1" />',
        '<script type="module" src="/RBM/assets/index.js"></script>',
        '</head><body><div id="root"></div></body></html>',
      ].join('\n')
      writeFileSync(path.join(tmpDist, 'index.html'), validHtml)
      writeFileSync(path.join(tmpDist, '404.html'), validHtml)
      writeFileSync(
        path.join(tmpDist, 'assets', 'index.js'),
        'const marker = ["api/rbqm-offline.json","fallbackActive","离线静态合成回退模式（fallbackActive）","VITE_RBQM_STATIC_FALLBACK=1"];',
      )
      writeFileSync(path.join(tmpDist, 'api', 'rbqm-offline.json'), JSON.stringify(offlineSnapshot))

      const okOut = execFileSync(process.execPath, [scriptPath, '--dist', tmpDist, '--base', '/RBM/'], {
        encoding: 'utf8',
      })
      const parsed = JSON.parse(okOut) as { ok: boolean; validatedStudyIds: number; validatedSiteIds: number }
      expect(parsed.ok).toBe(true)
      expect(parsed.validatedStudyIds).toBeGreaterThan(0)
      expect(parsed.validatedSiteIds).toBeGreaterThan(0)

      // Tamper a single studyId to non-SYN-* while other SYN-* strings remain present
      const tampered = structuredClone(offlineSnapshot) as {
        datasets: Record<string, unknown>
      }
      const risks = tampered.datasets['/api/rbqm/risks'] as Array<{ studyId: string }>
      risks[0].studyId = 'PATIENT-REAL-001'
      writeFileSync(path.join(tmpDist, 'api', 'rbqm-offline.json'), JSON.stringify(tampered))

      let exitCode = 0
      let stderr = ''
      try {
        execFileSync(process.execPath, [scriptPath, '--dist', tmpDist, '--base', '/RBM/'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (err) {
        const execErr = err as { status?: number; stderr?: string }
        exitCode = execErr.status ?? 1
        stderr = String(execErr.stderr ?? '')
      }
      expect(exitCode).not.toBe(0)
      expect(stderr).toContain('PATIENT-REAL-001')
    } finally {
      rmSync(tmpDist, { recursive: true, force: true })
    }
  })
})
