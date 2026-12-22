import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { useState, type ReactNode } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ThresholdProvider } from '../src/context/ThresholdContext'
import ThresholdConfig from '../src/components/ThresholdConfig'
import { ThresholdSourceAuditReviewPage } from '../src/components/ThresholdSourceAuditChecklist'
import CtqPrelude from '../src/components/CtqPrelude'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const nativeFetch = globalThis.fetch.bind(globalThis)
const FIVE_PROTOCOL = `研究编号：SYN-STUDY-001
研究名称：合成跨源核对
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
关键数据｜CD-02｜安全性报告｜虚构不适获知时间｜须在获知后 24 小时内记录
关键数据｜CD-03｜试验用药｜紫雾叶茶饮用次数｜每日 1 杯，漏服超过 2 次记为依从偏离
关键数据｜CD-04｜访视与检查｜虚构访视完成时间｜须按计划完成虚构访视
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
CtQ｜CP-02｜SAFETY｜虚构安全时限｜CD-02｜须在获知后记录
CtQ｜CP-03｜IMP｜紫雾叶杯次记录｜CD-03｜漏服超过 2 次记为依从偏离
CtQ｜CP-04｜PROCEDURE｜虚构访视时限｜CD-04｜须按计划完成
KRI｜KRI-11｜CP-01｜一致指标｜中心指标说明｜建议预警 2｜建议行动 3｜SD｜INFORMED CONSENT
KRI｜KRI-12｜CP-02｜数值不一致｜中心指标说明｜建议预警 5｜建议行动 8｜SD｜SAFETY REPORTING
KRI｜KRI-13｜CP-03｜单位不一致｜中心指标说明｜建议预警 4｜建议行动 9｜百分比｜INVESTIGATIONAL PRODUCT
KRI｜KRI-14｜CP-04｜仅CtQ｜中心指标说明｜建议预警 1｜建议行动 2｜百分比｜PROCEDURES TESTS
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

async function startApi(): Promise<{ port: number; proc: ChildProcess }> {
  const port = await freePort()
  const store = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-bb-')), 'plan.json')
  const venvPython = path.join(BACKEND, '.venv', 'bin', 'python')
  const python = existsSync(venvPython) ? venvPython : 'python3'
  const proc = spawn(
    python,
    ['-m', 'uvicorn', 'src.api.main:app', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: BACKEND, env: { ...process.env, RBM_CTQ_STORE: store }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  proc.stdout?.on('data', (chunk) => { log += chunk.toString() })
  proc.stderr?.on('data', (chunk) => { log += chunk.toString() })
  const started = Date.now()
  while (Date.now() - started < 15000) {
    if (proc.exitCode !== null) throw new Error(`API exited ${proc.exitCode}: ${log}`)
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/api/health`)
      if (res.ok) return { port, proc }
    } catch {
      await delay(100)
    }
  }
  proc.kill()
  throw new Error(`API did not start: ${log}`)
}

function rawGet(port: number, pathname: string): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(chunk as Buffer))
      res.on('end', () => {
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === 'string') headers[key] = value
        }
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function send(port: number, method: string, pathname: string, body?: unknown) {
  const res = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? JSON.parse(text) as Record<string, unknown> : {}
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status} ${text}`)
  return json
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>{children}</ThresholdProvider>
    </QueryClientProvider>
  )
}

async function approveFive(port: number) {
  await approveCtqFive(port)
  await postRbqmFive(port)
}

async function approveCtqFive(port: number) {
  const extracted = await send(port, 'POST', '/api/ctq/extract', { protocolText: FIVE_PROTOCOL })
  const candidates = extracted.candidates as Array<{ id: string; kind: string; suggestedWarning: number; suggestedAction: number }>
  const draftId = extracted.draftId
  await send(port, 'POST', `/api/ctq/drafts/${draftId}/approve`, {
    operator: '审阅员-合成甲',
    decisions: candidates.filter((item) => item.kind === 'kri').map((item) => ({
      candidateId: item.id,
      accept: true,
      warningThreshold: item.suggestedWarning,
      actionThreshold: item.suggestedAction,
      monitoringMethod: 'CENTRAL_REVIEW',
    })),
  })
}

async function postRbqmFive(port: number) {
  await send(port, 'POST', '/api/rbqm/thresholds', {
    operator: '合成质量员甲',
    rules: [
      { scope: 'site_kri', ctqId: 'CTQ-ICF', metric: 'matched_indicator', dimension: 'INFORMED CONSENT', unit: 'SD', warningThreshold: 2, actionThreshold: 3, weight: 0.25, rationale: '合成一致' },
      { scope: 'site_kri', ctqId: 'CTQ-SAFETY', metric: 'numeric_indicator', dimension: 'SAFETY REPORTING', unit: 'SD', warningThreshold: 2, actionThreshold: 3, weight: 0.25, rationale: '合成数值不一致' },
      { scope: 'site_kri', ctqId: 'CTQ-IMP', metric: 'unit_indicator', dimension: 'INVESTIGATIONAL PRODUCT', unit: 'SD', warningThreshold: 4, actionThreshold: 9, weight: 0.25, rationale: '合成单位不一致' },
      { scope: 'site_kri', ctqId: 'CTQ-VISIT', metric: 'rbqm_only_indicator', dimension: 'VISIT SCHEDULE', unit: 'SD', warningThreshold: 1.5, actionThreshold: 2.5, weight: 0.25, rationale: '合成仅 RBQM' },
    ],
  })
}

describe('cross-store threshold audit checklist', () => {
  let port = 0
  let proc: ChildProcess | null = null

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

  it('classifies the current plan against the latest version and leaves both stores unchanged', async () => {
    const started = await startApi()
    port = started.port
    proc = started.proc
    render(<Harness><ThresholdConfig /></Harness>)
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('v-mist-2'))
    expect(region).toHaveTextContent('仅 RBQM 存在 1')
    expect(region).not.toHaveTextContent('v-mist-1')
    expect(region).not.toHaveTextContent('推荐')
    expect(within(region).getByRole('button', { name: '复制清单续审链接' })).toBeEnabled()

    const captured: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => captured.push(text))
      return 'blob:audit'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 JSON' }))
    await waitFor(() => expect(captured.length).toBe(1))
    const mistExport = await rawGet(port, '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-FICTION-MIST-001')
    const mistQuery = await rawGet(port, '/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-FICTION-MIST-001')
    const mistUi = JSON.parse(captured[0]) as { exportedAt: string }
    const mistApi = JSON.parse(mistExport.body) as { exportedAt: string }
    expect(mistUi.exportedAt.endsWith('Z')).toBe(true)
    expect(mistApi.exportedAt.endsWith('Z')).toBe(true)
    expect({ ...mistUi, exportedAt: '<UTC>' }).toEqual({ ...mistApi, exportedAt: '<UTC>' })
    const mistDownloaded = JSON.parse(captured[0]) as {
      exportedAt: string
      fallbackActive: boolean
      items: Array<{ rbqm: { thresholdId: string; candidateId: string; metric: string; dimension: string; studyId: string } }>
      rbqmSourceMeta: { studyId: string }
      ctqSourceMeta: { studyCode: string | null }
    }
    expect(mistDownloaded.items[0].rbqm.thresholdId).toBe('THR-KRI-01-VMIST2')
    expect(mistDownloaded.items[0].rbqm.candidateId).toBe('KRI-01')
    expect(mistDownloaded.items[0].rbqm.metric).toBe('overdue_consent_rate')
    expect(mistDownloaded.items[0].rbqm.dimension).toBe('INFORMED CONSENT')
    expect(mistDownloaded.items[0].rbqm.studyId).toBe('SYN-FICTION-MIST-001')
    expect(mistDownloaded.rbqmSourceMeta.studyId).toBe('SYN-FICTION-MIST-001')
    const { exportedAt: mistStamp, ...mistWithoutStamp } = JSON.parse(mistExport.body) as { exportedAt: string }
    expect(mistWithoutStamp).toEqual(JSON.parse(mistQuery.body).data)
    expect(mistStamp.endsWith('Z')).toBe(true)

    fireEvent.change(within(region).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-002' } })
    await waitFor(() => expect(region).toHaveTextContent('全部 0'))
    expect(region).toHaveTextContent('当前筛选没有核对项')
    expect(region).not.toHaveTextContent('2.0')

    fireEvent.change(within(region).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(region).toHaveTextContent('仅 RBQM 存在 2'))
    expect(region).toHaveTextContent('proportion')

    await approveFive(port)
    fireEvent.change(within(region).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-009' } })
    await waitFor(() => expect(region).toHaveTextContent('8'))
    fireEvent.change(within(region).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    expect(region.querySelector('[data-diff-category="MATCHED"]')).toBeTruthy()
    expect(region.querySelector('[data-diff-category="THRESHOLD_MISMATCH"]')).toBeTruthy()
    expect(region.querySelector('[data-diff-category="UNIT_MISMATCH"]')).toBeTruthy()
    expect(region.querySelector('[data-diff-category="CTQ_ONLY"]')).toBeTruthy()
    expect(region.querySelector('[data-diff-category="RBQM_ONLY"]')).toBeTruthy()
    const unitRow = region.querySelector('[data-canonical-key="site_kri|INVESTIGATIONAL PRODUCT"]') as HTMLElement
    expect(unitRow).toHaveTextContent('百分比')
    expect(unitRow).toHaveTextContent('SD')

    const beforeThresholds = await rawGet(port, '/api/rbqm/thresholds')
    const beforeVersions = await rawGet(port, '/api/ctq/versions')
    const beforeRisks = await rawGet(port, '/api/rbqm/risks')

    fireEvent.change(within(region).getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    await waitFor(() => expect(region.querySelectorAll('tbody tr')).toHaveLength(1))
    expect(region).toHaveTextContent('全部 5')
    expect(region).toHaveTextContent('当前筛选 1 条')

    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 JSON' }))
    await waitFor(() => expect(captured.length).toBe(2))
    const downloaded = JSON.parse(captured[1]) as { summaryCounts: { totalItems: number; ctqOnlyCount: number }; items: unknown[]; exportedAt: string; autoReconcileDisabled: boolean }
    expect(downloaded.summaryCounts.totalItems).toBe(5)
    expect(downloaded.summaryCounts.ctqOnlyCount).toBe(1)
    expect(downloaded.items).toHaveLength(1)
    expect(downloaded.exportedAt.endsWith('Z')).toBe(true)
    expect(downloaded.autoReconcileDisabled).toBe(true)

    const exported = await rawGet(port, '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')
    expect(exported.status).toBe(200)
    expect(exported.headers['content-disposition']).toBe('attachment; filename="rbqm-threshold-source-audit-SYN-STUDY-001.json"')
    const serverExport = JSON.parse(exported.body) as { summaryCounts: { totalItems: number }; items: Array<{ diffCategory: string }>; exportedAt: string }
    expect(serverExport.exportedAt.endsWith('Z')).toBe(true)
    expect({ ...downloaded, exportedAt: '<UTC>' }).toEqual({ ...serverExport, exportedAt: '<UTC>' })
    expect(serverExport.summaryCounts.totalItems).toBe(5)
    expect(serverExport.items).toHaveLength(1)
    expect(serverExport.items[0].diffCategory).toBe('CTQ_ONLY')

    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 Markdown' }))
    await waitFor(() => expect(captured.length).toBe(3))
    const uiMarkdown = captured[2]
    const serverMarkdown = await rawGet(port, '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&format=markdown')
    expect(serverMarkdown.status).toBe(200)
    expect(serverMarkdown.headers['content-type']).toMatch(/^text\/markdown/)
    expect(serverMarkdown.headers['content-disposition']).toBe('attachment; filename="rbqm-threshold-source-audit-SYN-STUDY-001.md"')
    expect(uiMarkdown.replace(/^- exportedAt: .*$/m, '- exportedAt: "<UTC>"')).toBe(
      serverMarkdown.body.replace(/^- exportedAt: .*$/m, '- exportedAt: "<UTC>"'),
    )
    expect(uiMarkdown).toContain('- studyId: "SYN-STUDY-001"')
    expect(uiMarkdown).toContain('- diffCategory: "CTQ_ONLY"')
    expect(uiMarkdown).toContain('- totalItems: 5')
    expect(uiMarkdown).toContain('- ctqOnlyCount: 1')
    expect(uiMarkdown).toContain('- filteredCount: 1')
    expect(uiMarkdown).toContain('- present: false\n- gap: "缺口"')
    expect(uiMarkdown).not.toContain('v-mist-1')

    for (const probe of [
      '/api/rbqm/threshold-sources/audit-checklist?studyId=REAL-001',
      '/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-OPT-001',
      '/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001&diffCategory=matched',
      '/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001',
      '/api/rbqm/threshold-sources/audit-checklist?studyId=%53YN-STUDY-001',
      '/api/rbqm/threshold-sources/audit-checklist?%73tudyId=SYN-STUDY-001',
      '/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001&diffCategory=%4dATCHED',
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=+SYN-STUDY-001',
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&format=markdown&format=json',
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&format=%6darkdown',
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=REAL-001&format=markdown',
    ]) {
      const failed = await rawGet(port, probe)
      expect(failed.status).toBe(422)
      expect(failed.body).not.toContain('Traceback')
    }

    expect((await rawGet(port, '/api/rbqm/thresholds')).body).toBe(beforeThresholds.body)
    expect((await rawGet(port, '/api/ctq/versions')).body).toBe(beforeVersions.body)
    expect((await rawGet(port, '/api/rbqm/risks')).body).toBe(beforeRisks.body)
    cleanup()
  }, 30000)

  it('reopens a live SYN-STUDY-001 CTQ_ONLY link after an RBQM-only version change without writing stores', async () => {
    proc?.kill()
    const started = await startApi()
    port = started.port
    proc = started.proc
    await approveFive(port)

    let copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { copied = value } },
    })
    render(<Harness><ThresholdConfig /></Harness>)
    const original = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    fireEvent.change(within(original).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    fireEvent.change(within(original).getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    await waitFor(() => expect(original).toHaveTextContent('当前筛选 1 条'))
    fireEvent.click(within(original).getByRole('button', { name: '复制清单续审链接' }))
    await waitFor(() => expect(copied).toContain('rbqmConfigVersion=v2'))
    expect(copied).toContain('ctqVersionId=MP-0001')
    cleanup()

    await postRbqmFive(port)
    const beforeReopen = {
      thresholds: (await rawGet(port, '/api/rbqm/thresholds')).body,
      versions: (await rawGet(port, '/api/ctq/versions')).body,
      risks: (await rawGet(port, '/api/rbqm/risks')).body,
    }
    const path = new URL(copied).pathname + new URL(copied).search
    render(
      <Harness>
        <MemoryRouter initialEntries={[path]}>
          <Routes><Route path="/" element={<ThresholdSourceAuditReviewPage />} /></Routes>
        </MemoryRouter>
      </Harness>,
    )
    const reopened = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(reopened).toHaveTextContent('当前筛选 1 条'))
    expect(reopened).toHaveAttribute('data-study-id', 'SYN-STUDY-001')
    expect(reopened).toHaveAttribute('data-diff-category', 'CTQ_ONLY')
    expect(reopened).toHaveTextContent('全部 5')
    expect(reopened.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(reopened).toHaveTextContent('RBQM 来源版本已变化：链接记录 v2，当前 v3。')
    expect(reopened).not.toHaveTextContent('CtQ 来源版本已变化')
    cleanup()

    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds/audit-checklist?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-002&ctqVersionId=MP-0001']}>
          <Routes><Route path="/thresholds/audit-checklist" element={<ThresholdSourceAuditReviewPage />} /></Routes>
        </MemoryRouter>
      </Harness>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('CROSS_STUDY_SOURCE_VERSION')
    expect(screen.queryByRole('region', { name: '跨源阈值只读核对清单' })).toBeNull()
    cleanup()

    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds/audit-checklist?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v-mist-2']}>
          <Routes><Route path="/thresholds/audit-checklist" element={<ThresholdSourceAuditReviewPage />} /></Routes>
        </MemoryRouter>
      </Harness>,
    )
    expect(await screen.findByRole('alert')).toHaveTextContent('CROSS_STUDY_SOURCE_VERSION')
    expect(screen.queryByRole('region', { name: '跨源阈值只读核对清单' })).toBeNull()
    expect((await rawGet(port, '/api/rbqm/thresholds')).body).toBe(beforeReopen.thresholds)
    expect((await rawGet(port, '/api/ctq/versions')).body).toBe(beforeReopen.versions)
    expect((await rawGet(port, '/api/rbqm/risks')).body).toBe(beforeReopen.risks)
    cleanup()
  }, 45000)

  it('notices a previously missing CtQ source on reopening without changing RBQM', async () => {
    proc?.kill()
    const started = await startApi()
    port = started.port
    proc = started.proc
    let copied = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => { copied = value } },
    })
    render(<Harness><ThresholdConfig /></Harness>)
    const original = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    fireEvent.change(within(original).getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    fireEvent.change(within(original).getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    await waitFor(() => expect(original).toHaveTextContent('当前筛选 0 条'))
    fireEvent.click(within(original).getByRole('button', { name: '复制清单续审链接' }))
    await waitFor(() => expect(copied).toContain('rbqmConfigVersion=v1'))
    expect(copied).not.toContain('ctqVersionId=')
    cleanup()

    await approveCtqFive(port)
    const beforeReopen = {
      thresholds: (await rawGet(port, '/api/rbqm/thresholds')).body,
      versions: (await rawGet(port, '/api/ctq/versions')).body,
    }
    const path = new URL(copied).pathname + new URL(copied).search
    render(
      <Harness>
        <MemoryRouter initialEntries={[path]}>
          <Routes><Route path="/" element={<ThresholdSourceAuditReviewPage />} /></Routes>
        </MemoryRouter>
      </Harness>,
    )
    const reopened = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(reopened).toHaveTextContent('CtQ 来源版本已变化：链接记录 缺失，当前 MP-0001。'))
    expect(reopened).toHaveAttribute('data-study-id', 'SYN-STUDY-001')
    expect(reopened).toHaveAttribute('data-diff-category', 'CTQ_ONLY')
    expect(reopened).not.toHaveTextContent('RBQM 来源版本已变化')
    expect(reopened).toHaveTextContent('当前筛选 3 条')
    expect((await rawGet(port, '/api/rbqm/thresholds')).body).toBe(beforeReopen.thresholds)
    expect((await rawGet(port, '/api/ctq/versions')).body).toBe(beforeReopen.versions)
    cleanup()
  }, 45000)

  it('traces SYN-FICTION-MIST-001 historical versions and refuses gaps or mismatches without writing stores', async () => {
    proc?.kill()
    const started = await startApi()
    port = started.port
    proc = started.proc
    const beforeThresholds = await rawGet(port, '/api/rbqm/thresholds')
    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds']}>
          <Routes>
            <Route path="/thresholds" element={<ThresholdConfig />} />
            <Route path="/ctq-plan" element={<CtqPrelude />} />
          </Routes>
        </MemoryRouter>
      </Harness>,
    )
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('v-mist-2'))
    const mistRow = region.querySelector('[data-canonical-key="site_kri|INFORMED CONSENT"]') as HTMLElement
    expect(mistRow).toHaveTextContent('链接不可用')
    expect(within(mistRow).queryByRole('link', { name: /追溯 CtQ/ })).toBeNull()
    const rbqmLink = within(mistRow).getByRole('link', { name: '追溯 RBQM SYN-FICTION-MIST-001 v-mist-2' })
    expect(rbqmLink).toHaveAttribute('href', '/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-2')
    fireEvent.click(rbqmLink)
    await waitFor(() => expect(screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })).toHaveAttribute('data-config-version', 'v-mist-2'))
    const current = screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })
    expect(current).toHaveTextContent('预警 1 / 行动 2')
    expect(current).not.toHaveTextContent('预警 4 / 行动 9')
    cleanup()

    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1']}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    await waitFor(() => expect(screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })).toHaveAttribute('data-rbqm-trace', 'ok'))
    const historical = screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })
    expect(historical).toHaveAttribute('data-config-version', 'v-mist-1')
    expect(historical).toHaveTextContent('预警 4 / 行动 9')
    expect(historical).not.toHaveTextContent('预警 1 / 行动 2')
    cleanup()

    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds?studyId=SYN-STUDY-001&configVersion=v-mist-1']}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    await waitFor(() => expect(screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })).toHaveAttribute('data-rbqm-trace', 'reject'))
    const mismatch = screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })
    expect(mismatch).toHaveTextContent('没有改用默认研究或默认版本')
    expect(mismatch).not.toHaveTextContent('预警 4 / 行动 9')
    cleanup()

    const mistProtocol = `研究编号：SYN-FICTION-MIST-001
研究名称：虚构紫雾叶茶对办公打哈欠次数的影响（非真实临床试验）
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
关键数据｜CD-02｜入排标准｜虚构办公志愿者年龄｜入选年龄 22 至 40 岁
关键数据｜CD-03｜试验用药｜紫雾叶茶饮用次数｜每日 1 杯，漏服超过 2 次记为依从偏离
关键数据｜CD-04｜安全性报告｜虚构不适获知时间｜须在获知后 24 小时内记录
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
CtQ｜CP-02｜IMP｜紫雾叶杯次记录｜CD-03｜漏服超过 2 次记为依从偏离
KRI｜KRI-01｜CP-01｜逾期签署比例｜中心每月逾期签署人数/随机人数｜建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 6｜百分比
`
    const extracted = await send(port, 'POST', '/api/ctq/extract', { protocolText: mistProtocol })
    const draftId = extracted.draftId
    await send(port, 'POST', `/api/ctq/drafts/${draftId}/approve`, {
      operator: '审阅员-合成甲',
      decisions: [{
        candidateId: 'KRI-01',
        accept: true,
        warningThreshold: 4,
        actionThreshold: 9,
        monitoringMethod: 'CENTRAL_REVIEW',
      }],
    })
    const extractedAgain = await send(port, 'POST', '/api/ctq/extract', {
      protocolText: mistProtocol.replace('建议预警 4｜建议行动 9', '建议预警 1｜建议行动 2').replace('版本：0.0-synth', '版本：0.0-synth-b'),
    })
    await send(port, 'POST', `/api/ctq/drafts/${extractedAgain.draftId}/approve`, {
      operator: '审阅员-合成乙',
      decisions: [{
        candidateId: 'KRI-01',
        accept: true,
        warningThreshold: 1,
        actionThreshold: 2,
        monitoringMethod: 'CENTRAL_REVIEW',
      }],
    })
    const versions = await rawGet(port, '/api/ctq/versions')
    const versionRows = (JSON.parse(versions.body) as { versions: Array<{ versionId: string; status: string }> }).versions
    const historicalId = versionRows.find((item) => item.status === 'superseded')?.versionId
    const currentId = versionRows.find((item) => item.status === 'approved')?.versionId
    expect(historicalId).toBeTruthy()
    expect(currentId).toBeTruthy()

    render(
      <Harness>
        <MemoryRouter initialEntries={[`/ctq-plan?studyCode=SYN-FICTION-MIST-001&versionId=${historicalId}`]}>
          <CtqPrelude />
        </MemoryRouter>
      </Harness>,
    )
    await waitFor(() => expect(screen.getByRole('region', { name: 'CtQ 已批准版本只读追溯' })).toHaveAttribute('data-ctq-trace', 'ok'))
    const ctqTrace = screen.getByRole('region', { name: 'CtQ 已批准版本只读追溯' })
    expect(ctqTrace).toHaveAttribute('data-version-id', historicalId)
    expect(ctqTrace).toHaveAttribute('data-lineage-role', 'historical')
    expect(ctqTrace).toHaveTextContent('历史已批准')
    expect(ctqTrace).toHaveTextContent('行动 9')
    expect(ctqTrace).not.toHaveTextContent(`版本 ${currentId}`)
    cleanup()

    render(
      <Harness>
        <MemoryRouter initialEntries={['/ctq-plan?studyCode=SYN-STUDY-001&versionId=MP-0001']}>
          <CtqPrelude />
        </MemoryRouter>
      </Harness>,
    )
    const ctqReject = await screen.findByRole('region', { name: 'CtQ 已批准版本只读追溯' })
    await waitFor(() => expect(ctqReject.querySelector('[data-ctq-trace-error="true"]')).toBeTruthy())
    expect(ctqReject).toHaveTextContent('没有改用默认研究或默认版本')
    cleanup()

    const afterSetupThresholds = await rawGet(port, '/api/rbqm/thresholds')
    const afterSetupVersions = await rawGet(port, '/api/ctq/versions')
    render(
      <Harness>
        <MemoryRouter initialEntries={[`/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1`]}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    await screen.findByRole('region', { name: 'RBQM 历史阈值只读详情' })
    cleanup()
    render(
      <Harness>
        <MemoryRouter initialEntries={[`/ctq-plan?studyCode=SYN-FICTION-MIST-001&versionId=${historicalId}`]}>
          <CtqPrelude />
        </MemoryRouter>
      </Harness>,
    )
    await screen.findByRole('region', { name: 'CtQ 已批准版本只读追溯' })
    cleanup()
    expect((await rawGet(port, '/api/rbqm/thresholds')).body).toBe(afterSetupThresholds.body)
    expect((await rawGet(port, '/api/ctq/versions')).body).toBe(afterSetupVersions.body)
    expect((await rawGet(port, '/api/rbqm/thresholds')).body).toBe(beforeThresholds.body)
    const encoded = await rawGet(port, `/api/ctq/versions/${historicalId}/export?format=json&studyCode=%53YN-FICTION-MIST-001`)
    expect(encoded.status).toBe(422)
  }, 30000)
})
