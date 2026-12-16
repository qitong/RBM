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
import { ThresholdProvider, useThresholds } from '../src/context/ThresholdContext'
import CtqPrelude from '../src/components/CtqPrelude'
import {
  BLOCKING_PREVIEW_LABEL,
  SYNTHETIC_PREVIEW_BANNER,
  SYNTHETIC_SD_PROTOCOL,
  computeCtqVersionPreview,
  verifyPreviewPayload,
  type CtqVersionPreviewResult,
} from '../src/ctq/versionPreview'

const REPO = path.resolve(import.meta.dirname, '../..')
const BACKEND = path.join(REPO, 'backend')
const MIST_PROTOCOL = readFileSync(
  path.join(BACKEND, 'tests/fixtures/synthetic_mist_protocol.txt'),
  'utf8',
)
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
  const storeFile = path.join(mkdtempSync(path.join(tmpdir(), 'rbm-ctq-preview-bb-')), 'plan.json')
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

function stopApi(proc: ChildProcess) {
  proc.kill()
}

async function sendRaw(port: number, method: string, pathname: string, body?: unknown) {
  const res = await nativeFetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  return { status: res.status, json }
}

function ThresholdStateSnapshot() {
  const { categories, checkApprovedMetric } = useThresholds()
  const snapshot = categories
    .map((c) => `${c.id}:${c.warningThreshold}:${c.actionThreshold}:${Boolean(c.presetFromPlan)}`)
    .join('|')
  return (
    <div
      data-testid="threshold-context-snapshot"
      data-categories={snapshot}
      data-percent-gate={String(checkApprovedMetric(9, 'KRI-01'))}
    />
  )
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>
        <MemoryRouter initialEntries={['/ctq-plan']}>
          {children}
          <ThresholdStateSnapshot />
        </MemoryRouter>
      </ThresholdProvider>
    </QueryClientProvider>
  )
}

describe('CtQ version impact preview black-box end-to-end (/ctq-plan + FastAPI)', () => {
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
    if (proc) stopApi(proc)
    vi.unstubAllGlobals()
  })

  async function boot() {
    if (proc) stopApi(proc)
    const started = await startApi()
    port = started.port
    proc = started.proc
    storeFile = started.storeFile
  }

  it('Positive 1: previews SYN-FICTION-MIST-001 v-mist-1 -> v-mist-2 across all 3 authorized % rules (overdue_consent_rate, query_overdue_pct, visit_out_of_window_pct) + SD rule on one screen', async () => {
    await boot()
    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 4% \/ 行动 9% → 目标界限：预警 1% \/ 行动 2%/),
      ).toBeInTheDocument(),
    )

    expect(document.querySelector('[data-overall-summary="true"]')).toHaveTextContent(
      '共 4 条对比规则 · 12 项合成中心评估 · 分级迁移 8 项（收紧升级 6 · 放宽降级 2 · 不变 4）',
    )

    const kri01Site1 = document.querySelector('[data-preview-rule-site="KRI-01:SYN-SITE-01"]') as HTMLElement
    const kri01Site2 = document.querySelector('[data-preview-rule-site="KRI-01:SYN-SITE-02"]') as HTMLElement
    const kri01Site3 = document.querySelector('[data-preview-rule-site="KRI-01:SYN-SITE-03"]') as HTMLElement
    expect(within(kri01Site1).getByText('1.5%')).toBeInTheDocument()
    expect(within(kri01Site1).getByText('正常 -> 预警（收紧升级）')).toBeInTheDocument()
    expect(within(kri01Site2).getByText('4.0%')).toBeInTheDocument()
    expect(within(kri01Site2).getByText('预警 -> 行动（收紧升级）')).toBeInTheDocument()
    expect(within(kri01Site3).getByText('9.0%')).toBeInTheDocument()
    expect(within(kri01Site3).getByText('行动 -> 行动（不变）')).toBeInTheDocument()

    const kri02Site1 = document.querySelector('[data-preview-rule-site="KRI-02:SYN-SITE-01"]') as HTMLElement
    const kri02Site2 = document.querySelector('[data-preview-rule-site="KRI-02:SYN-SITE-02"]') as HTMLElement
    expect(within(kri02Site1).getByText('8.0%')).toBeInTheDocument()
    expect(within(kri02Site1).getByText('正常 -> 预警（收紧升级）')).toBeInTheDocument()
    expect(within(kri02Site2).getByText('15.0%')).toBeInTheDocument()
    expect(within(kri02Site2).getByText('预警 -> 行动（收紧升级）')).toBeInTheDocument()

    const kri03Site1 = document.querySelector('[data-preview-rule-site="KRI-03:SYN-SITE-01"]') as HTMLElement
    const kri03Site2 = document.querySelector('[data-preview-rule-site="KRI-03:SYN-SITE-02"]') as HTMLElement
    expect(within(kri03Site1).getByText('5.0%')).toBeInTheDocument()
    expect(within(kri03Site1).getByText('预警 -> 正常（放宽降级）')).toBeInTheDocument()
    expect(within(kri03Site2).getByText('12.0%')).toBeInTheDocument()
    expect(within(kri03Site2).getByText('行动 -> 预警（放宽降级）')).toBeInTheDocument()

    const kri04Site2 = document.querySelector('[data-preview-rule-site="KRI-04:SYN-SITE-02"]') as HTMLElement
    expect(within(kri04Site2).getByText('-2.5 SD')).toBeInTheDocument()
    expect(within(kri04Site2).getByText('预警 -> 行动（收紧升级）')).toBeInTheDocument()
  }, 25000)

  it('Positive 2: previews live /ctq-plan SD draft before approval and historical SD version before rollback without adding 2nd-3rd % rules', async () => {
    await boot()

    // Confirm built-in scenarios contain zero unauthorized 2nd/3rd percentage rules
    const scenariosRes = await sendRaw(port, 'GET', '/api/ctq/version-preview/scenarios')
    expect(scenariosRes.status).toBe(200)
    expect((scenariosRes.json.scenarios as Array<{ scenarioId: string }>).map((s) => s.scenarioId)).toEqual([
      'mist-v1-to-v2',
      'sd-v1-to-v2',
    ])

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())

    // Step 1: Extract & approve MP-0001 for SYN-FICTION-SD-001 (2 SD / 3 SD)
    fireEvent.click(screen.getByRole('button', { name: '填入合成 SD 样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-02')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('接受 KRI-02'))
    fireEvent.change(screen.getByLabelText('操作者'), { target: { value: '质量负责人-合成甲' } })
    fireEvent.click(screen.getByRole('button', { name: '批准所选' }))
    await waitFor(() => expect(screen.getByText('已写入版本 MP-0001')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: '提取候选' })).not.toBeDisabled())

    // Step 2: Extract second SD draft DR-0002, tighten to 1.5 SD / 2.5 SD, and preview BEFORE approving
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-02')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('接受 KRI-02'))
    fireEvent.change(screen.getByLabelText('KRI-02 预警阈值'), { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('KRI-02 行动阈值'), { target: { value: '2.5' } })

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/基线 v-mist-1 → 目标 v-mist-2/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 2 SD \/ 行动 3 SD → 目标界限：预警 1\.5 SD \/ 行动 2\.5 SD/),
      ).toBeInTheDocument(),
    )
    const sdSite1 = document.querySelector('[data-preview-site="SYN-SITE-SD-01"]') as HTMLElement
    const sdSite2 = document.querySelector('[data-preview-site="SYN-SITE-SD-02"]') as HTMLElement
    const sdSite3 = document.querySelector('[data-preview-site="SYN-SITE-SD-03"]') as HTMLElement
    expect(within(sdSite1).getByText('1.6 SD')).toBeInTheDocument()
    expect(within(sdSite1).getByText('正常 -> 预警（收紧升级）')).toBeInTheDocument()
    expect(within(sdSite2).getByText('-2.5 SD')).toBeInTheDocument()
    expect(within(sdSite2).getByText('预警 -> 行动（收紧升级）')).toBeInTheDocument()
    expect(within(sdSite3).getByText('3.0 SD')).toBeInTheDocument()
    expect(within(sdSite3).getByText('行动 -> 行动（不变）')).toBeInTheDocument()

    // Verify active plan is still MP-0001 (pre-approve preview did not auto-approve)
    const activeMid = await sendRaw(port, 'GET', '/api/ctq/active')
    expect((activeMid.json.active as { versionId: string }).versionId).toBe('MP-0001')

    // Step 3: Actually approve MP-0002, then preview rollback MP-0002 -> MP-0001 BEFORE rolling back
    fireEvent.click(screen.getByRole('button', { name: '批准所选' }))
    await waitFor(() => expect(screen.getByText('已写入版本 MP-0002')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0002/)).toBeInTheDocument())
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '回滚前预演（当前生效 vs 历史版本）' })).not.toBeDisabled(),
    )

    fireEvent.click(screen.getByRole('button', { name: '回滚前预演（当前生效 vs 历史版本）' }))
    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 1\.5 SD \/ 行动 2\.5 SD → 目标界限：预警 2 SD \/ 行动 3 SD/),
      ).toBeInTheDocument(),
    )
    const rbSite1 = document.querySelector('[data-preview-site="SYN-SITE-SD-01"]') as HTMLElement
    const rbSite2 = document.querySelector('[data-preview-site="SYN-SITE-SD-02"]') as HTMLElement
    expect(within(rbSite1).getByText('预警 -> 正常（放宽降级）')).toBeInTheDocument()
    expect(within(rbSite2).getByText('行动 -> 预警（放宽降级）')).toBeInTheDocument()

    // Active plan remains MP-0002 (pre-rollback preview did not auto-rollback)
    const activeEnd = await sendRaw(port, 'GET', '/api/ctq/active')
    expect((activeEnd.json.active as { versionId: string }).versionId).toBe('MP-0002')
  }, 30000)

  it('Negative 1 & Negative 2: fails closed on unit/study mismatch in API and UI, and causes zero changes to CtQ store, RBQM, and ThresholdContext', async () => {
    await boot()

    // Approve an initial SYN-FICTION-MIST-001 plan with 2% / 3% (which matches default SD 2/3 so checkApprovedMetric stays fail-closed null)
    const extracted = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: MIST_PROTOCOL })
    const draftId = String(extracted.json.draftId)
    await sendRaw(port, 'POST', `/api/ctq/drafts/${draftId}/approve`, {
      operator: '审阅员-合成甲',
      decisions: [
        {
          candidateId: 'KRI-01',
          accept: true,
          warningThreshold: 2,
          actionThreshold: 3,
          monitoringMethod: 'CENTRAL_REVIEW',
        },
      ],
    })

    // Capture deep snapshots before opening/interacting with preview
    const activeBefore = await sendRaw(port, 'GET', '/api/ctq/active')
    const versionsBefore = await sendRaw(port, 'GET', '/api/ctq/versions')
    const rbqmThresholdsBefore = await sendRaw(port, 'GET', '/api/rbqm/thresholds')
    const rbqmRisksBefore = await sendRaw(port, 'GET', '/api/rbqm/risks')
    const diskBytesBefore = readFileSync(storeFile, 'utf8')

    const pureMistBase = {
      versionId: 'v-mist-1',
      studyId: 'SYN-FICTION-MIST-001',
      rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
    }

    // Direct API fail-closed checks: missing unit, SD mixed into KRI-01, study mismatch, non-SYN-* study, and cross-mode mixed payload
    for (const badBody of [
      {
        mode: 'inline',
        baseVersion: pureMistBase,
        targetVersion: {
          versionId: 'v-missing-unit',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '' }],
        },
      },
      {
        mode: 'inline',
        baseVersion: pureMistBase,
        targetVersion: {
          versionId: 'v-sd-mixed',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }],
        },
      },
      {
        mode: 'inline',
        baseVersion: pureMistBase,
        targetVersion: {
          versionId: 'v-sd-2',
          studyId: 'SYN-FICTION-SD-001',
          rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1.5, actionThreshold: 2.5, unit: 'SD' }],
        },
      },
      {
        mode: 'inline',
        baseVersion: {
          versionId: 'v-real-1',
          studyId: 'CLINICAL-REAL-001',
          rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }],
        },
        targetVersion: {
          versionId: 'v-real-2',
          studyId: 'CLINICAL-REAL-001',
          rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1, actionThreshold: 2, unit: 'SD' }],
        },
      },
      {
        baseVersionId: 'v-mist-1',
        targetVersion: pureMistBase,
      },
    ]) {
      const failed = await sendRaw(port, 'POST', '/api/ctq/version-preview', badBody)
      expect(failed.status).toBe(422)
      expect(failed.json.blockingLabel).toBe(BLOCKING_PREVIEW_LABEL)
      expect(String(failed.json.message)).toContain(BLOCKING_PREVIEW_LABEL)
    }

    // UI fail-closed check on /ctq-plan: active is SYN-FICTION-MIST-001 (%), extract SYN-FICTION-SD-001 (SD) draft and click pre-approve preview
    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())

    const ctxBefore = screen.getByTestId('threshold-context-snapshot')
    const categoriesBefore = ctxBefore.getAttribute('data-categories')
    expect(ctxBefore.getAttribute('data-percent-gate')).toBe('null')

    fireEvent.change(screen.getByLabelText('合成方案文本'), { target: { value: SYNTHETIC_SD_PROTOCOL } })
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-02')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('接受 KRI-02'))

    // Before closing, compare active SYN-FICTION-MIST-001 against draft SYN-FICTION-SD-001 -> study & unit mismatch fail-closed!
    // Note: extract created an unapproved draft in store; let's verify preview itself never changes active pointer, presets, or RBQM,
    // and let's also verify pure preview session without extract leaves disk store byte-for-byte identical.
    const activeAfterExtract = await sendRaw(port, 'GET', '/api/ctq/active')
    const versionsAfterExtract = await sendRaw(port, 'GET', '/api/ctq/versions')
    const diskBytesAfterExtract = readFileSync(storeFile, 'utf8')

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/基线 v-mist-1 → 目标 v-mist-2/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    const alertEl = await screen.findByRole('alert')
    expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
    expect(alertEl).toHaveTextContent(BLOCKING_PREVIEW_LABEL)

    // Switch back to built-in scenarios and exit preview
    fireEvent.click(screen.getByRole('button', { name: '内置 SD 预演（v-sd-1 → v-sd-2）' }))
    await waitFor(() => expect(screen.getByText(/基线 v-sd-1 → 目标 v-sd-2/)).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('close-version-preview'))

    // Verify 100% zero mutation across open -> switch -> fail-closed -> close preview
    const activeAfterPreview = await sendRaw(port, 'GET', '/api/ctq/active')
    const versionsAfterPreview = await sendRaw(port, 'GET', '/api/ctq/versions')
    const rbqmThresholdsAfter = await sendRaw(port, 'GET', '/api/rbqm/thresholds')
    const rbqmRisksAfter = await sendRaw(port, 'GET', '/api/rbqm/risks')
    const diskBytesAfterPreview = readFileSync(storeFile, 'utf8')

    expect(activeAfterPreview.json).toEqual(activeBefore.json)
    expect(activeAfterPreview.json).toEqual(activeAfterExtract.json)
    expect(versionsAfterPreview.json).toEqual(versionsAfterExtract.json)
    expect((versionsAfterPreview.json.versions as unknown[])).toEqual(versionsBefore.json.versions)
    expect(diskBytesAfterPreview).toBe(diskBytesAfterExtract)
    expect(diskBytesBefore.length).toBeGreaterThan(0)
    expect(rbqmThresholdsAfter.json).toEqual(rbqmThresholdsBefore.json)
    expect(rbqmRisksAfter.json).toEqual(rbqmRisksBefore.json)

    const ctxAfter = screen.getByTestId('threshold-context-snapshot')
    expect(ctxAfter.getAttribute('data-categories')).toBe(categoriesBefore)
    expect(ctxAfter.getAttribute('data-percent-gate')).toBe('null')
  }, 30000)

  it('Blocker 1 & 2 black-box: draft preview fails closed 422 when all draftDecisions are accept=false, after unchecking, or with forged client unit', async () => {
    await boot()

    const d1 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: MIST_PROTOCOL })
    await sendRaw(port, 'POST', `/api/ctq/drafts/${String(d1.json.draftId)}/approve`, {
      operator: '审阅员-合成甲',
      decisions: [
        {
          candidateId: 'KRI-01',
          accept: true,
          warningThreshold: 4,
          actionThreshold: 9,
          monitoringMethod: 'CENTRAL_REVIEW',
        },
      ],
    })

    // Forged unit over server SD draft must return 422
    const sdMistProtocol = MIST_PROTOCOL.replace(
      '建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT',
      '建议预警 1｜建议行动 2｜SD｜INFORMED CONSENT',
    )
    const sdMistDraft = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: sdMistProtocol })
    const forgedRes = await sendRaw(port, 'POST', '/api/ctq/version-preview', {
      baseVersionId: 'MP-0001',
      targetDraftId: String(sdMistDraft.json.draftId),
      draftDecisions: [
        {
          candidateId: 'KRI-01',
          accept: true,
          unit: '%',
          warningThreshold: 1,
          actionThreshold: 2,
        },
      ],
    })
    expect(forgedRes.status).toBe(422)
    expect(String(forgedRes.json.message)).toContain(BLOCKING_PREVIEW_LABEL)

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())

    // Extract fresh MIST draft (default accept: false)
    fireEvent.click(screen.getByRole('button', { name: '填入合成样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-01')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    // Unchecked by default -> 422 fail-closed blocked state, zero migration table
    await waitFor(() => {
      const alertEl = screen.getByRole('alert')
      expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
      expect(alertEl).toHaveAttribute('data-preview-code', 'NO_ACCEPTED_KRI')
      expect(alertEl).toHaveTextContent(BLOCKING_PREVIEW_LABEL)
    })
    expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).toBeNull()

    // Check KRI-01 and tighten to 1% / 2% -> 200 migration table
    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    fireEvent.change(screen.getByLabelText('KRI-01 预警阈值'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('KRI-01 行动阈值'), { target: { value: '2' } })
    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 4% \/ 行动 9% → 目标界限：预警 1% \/ 行动 2%/),
      ).toBeInTheDocument(),
    )
    expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).not.toBeNull()

    // Uncheck KRI-01 -> immediately returns 422 fail-closed and clears migration table
    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    await waitFor(() => {
      const alertEl = screen.getByRole('alert')
      expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
      expect(alertEl).toHaveAttribute('data-preview-code', 'NO_ACCEPTED_KRI')
    })
    expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).toBeNull()
  }, 30000)

  it('Blocker 3 black-box: MP-0001 -> MP-0002 -> MP-0003 rollback preview only offers MP-0002 and rejects MP-0003 -> MP-0001 with 422', async () => {
    await boot()

    for (const [warnVal, actVal] of [
      [2.5, 3.5],
      [2.0, 3.0],
      [1.5, 2.5],
    ]) {
      const d = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: SYNTHETIC_SD_PROTOCOL })
      const approved = await sendRaw(port, 'POST', `/api/ctq/drafts/${String(d.json.draftId)}/approve`, {
        operator: '质量负责人-合成甲',
        decisions: [
          {
            candidateId: 'KRI-02',
            accept: true,
            warningThreshold: warnVal,
            actionThreshold: actVal,
            monitoringMethod: 'CENTRAL_REVIEW',
          },
        ],
      })
      expect(approved.status).toBe(200)
    }

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0003/)).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '回滚前预演（当前生效 vs 历史版本）' }))

    const selectEl = (await screen.findByLabelText('回滚对比目标版本')) as HTMLSelectElement
    const options = Array.from(selectEl.options).map((o) => o.value)
    expect(options).toEqual(['MP-0002'])
    expect(options).not.toContain('MP-0001')

    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 1\.5 SD \/ 行动 2\.5 SD → 目标界限：预警 2 SD \/ 行动 3 SD/),
      ).toBeInTheDocument(),
    )

    // Manual HTTP requests bypassing UI for MP-0003 -> MP-0001 across every mode MUST return 422
    for (const bypassPayload of [
      { mode: 'rollback', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: null, baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'inline', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'scenario', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'draft', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'scenario', scenarioId: 'sd-v1-to-v2', targetVersionId: 'MP-0001' },
    ]) {
      const rejected = await sendRaw(port, 'POST', '/api/ctq/version-preview', bypassPayload)
      expect(rejected.status).toBe(422)
      expect(rejected.json.blockingLabel).toBe(BLOCKING_PREVIEW_LABEL)
      expect(String(rejected.json.message)).toContain(BLOCKING_PREVIEW_LABEL)
    }
  }, 30000)

  it('Round 2 Blocker 2 black-box: live draft preview and SD inline preview preserve exact high-precision decimals (0.1234567 / 2.3456789 / 1e-5 / 1e-7 / 1000000) end-to-end while blocking single-digit tamper', async () => {
    await boot()

    const d1 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: MIST_PROTOCOL })
    const approved = await sendRaw(port, 'POST', `/api/ctq/drafts/${String(d1.json.draftId)}/approve`, {
      operator: '审阅员-合成甲',
      decisions: [
        {
          candidateId: 'KRI-01',
          accept: true,
          warningThreshold: 4,
          actionThreshold: 9,
          monitoringMethod: 'CENTRAL_REVIEW',
        },
      ],
    })
    expect(approved.status).toBe(200)

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '填入合成样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-01')).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    fireEvent.change(screen.getByLabelText('KRI-01 预警阈值'), { target: { value: '0.1234567' } })
    fireEvent.change(screen.getByLabelText('KRI-01 行动阈值'), { target: { value: '2.3456789' } })

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 4% \/ 行动 9% → 目标界限：预警 0\.1234567% \/ 行动 2\.3456789%/),
      ).toBeInTheDocument(),
    )
    expect(document.querySelector('[data-preview-status="ready"]')).not.toBeNull()
    expect(document.querySelector('[data-preview-status="blocked"]')).toBeNull()

    // Update inputs to tiny scientific notation 1e-7 and upper valid bound 100%, then 1e-5, and verify >100% fails closed
    fireEvent.change(screen.getByLabelText('KRI-01 预警阈值'), { target: { value: '1e-7' } })
    fireEvent.change(screen.getByLabelText('KRI-01 行动阈值'), { target: { value: '100' } })
    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 4% \/ 行动 9% → 目标界限：预警 1e-7% \/ 行动 100%/),
      ).toBeInTheDocument(),
    )

    fireEvent.change(screen.getByLabelText('KRI-01 预警阈值'), { target: { value: '1e-5' } })
    await waitFor(() =>
      expect(
        screen.getByText(/基线界限：预警 4% \/ 行动 9% → 目标界限：预警 0\.00001% \/ 行动 100%/),
      ).toBeInTheDocument(),
    )

    fireEvent.change(screen.getByLabelText('KRI-01 行动阈值'), { target: { value: '1000000' } })
    await waitFor(() => {
      const alertEl = screen.getByRole('alert')
      expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
      expect(alertEl).toHaveAttribute('data-preview-code', 'INVALID_BOUNDS')
    })

    // Verify high-precision positive/negative SD observations and bounds from real FastAPI pass verifyPreviewPayload,
    // while tampering any single digit or unit is strictly rejected
    const sdRes = await sendRaw(port, 'POST', '/api/ctq/version-preview', {
      mode: 'inline',
      baseVersion: {
        versionId: 'v-sd-hi-1',
        studyId: 'SYN-FICTION-SD-001',
        rules: [
          {
            candidateId: 'KRI-02',
            rbmCategoryId: 'SAFETY REPORTING',
            warningThreshold: 1e-5,
            actionThreshold: 1000000,
            unit: 'SD',
          },
        ],
      },
      targetVersion: {
        versionId: 'v-sd-hi-2',
        studyId: 'SYN-FICTION-SD-001',
        rules: [
          {
            candidateId: 'KRI-02',
            rbmCategoryId: 'SAFETY REPORTING',
            warningThreshold: 1e-7,
            actionThreshold: 0.1234567,
            unit: 'SD',
          },
        ],
      },
      observations: [
        { siteId: 'SYN-SITE-SD-01', studyId: 'SYN-FICTION-SD-001', value: -0.1234567, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-02', studyId: 'SYN-FICTION-SD-001', value: -1e-7, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-03', studyId: 'SYN-FICTION-SD-001', value: 1000000, unit: 'SD' },
      ],
    })
    expect(sdRes.status).toBe(200)
    const verifiedSd = verifyPreviewPayload(sdRes.json)
    expect(verifiedSd.ok).toBe(true)
    if (!verifiedSd.ok) return
    expect(verifiedSd.data.ruleComparisons[0].siteImpacts.map((s) => s.formattedValue)).toEqual([
      '-0.1234567 SD',
      '-1e-7 SD',
      '1000000.0 SD',
    ])

    const tamperedDigit = structuredClone(sdRes.json) as unknown as CtqVersionPreviewResult
    tamperedDigit.ruleComparisons[0].siteImpacts[0].formattedValue = '-0.123457 SD'
    expect(verifyPreviewPayload(tamperedDigit)).toMatchObject({
      ok: false,
      kind: 'blocked',
      code: 'FORMAT_MISMATCH',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })

    const tamperedUnit = structuredClone(sdRes.json) as unknown as CtqVersionPreviewResult
    tamperedUnit.ruleComparisons[0].targetBounds.formattedAction = '0.1234567%'
    expect(verifyPreviewPayload(tamperedUnit)).toMatchObject({
      ok: false,
      kind: 'blocked',
      code: 'FORMAT_MISMATCH',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })
  }, 35000)

  it('Round 3 non-blocking black-box: real Uvicorn HTTP stack returns 422 fail-closed (never 500) on 400-digit JSON integers with zero store mutation', async () => {
    await boot()

    const d1 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: SYNTHETIC_SD_PROTOCOL })
    const approved = await sendRaw(port, 'POST', `/api/ctq/drafts/${String(d1.json.draftId)}/approve`, {
      operator: '质量负责人-合成甲',
      decisions: [
        {
          candidateId: 'KRI-02',
          accept: true,
          warningThreshold: 2,
          actionThreshold: 3,
          monitoringMethod: 'CENTRAL_REVIEW',
        },
      ],
    })
    expect(approved.status).toBe(200)
    const d2 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: SYNTHETIC_SD_PROTOCOL })
    const draftId = String(d2.json.draftId)

    const activeBefore = await sendRaw(port, 'GET', '/api/ctq/active')
    const diskBefore = readFileSync(storeFile, 'utf8')

    const hugePosLiteral = `1${'0'.repeat(400)}`
    const hugeNegLiteral = `-1${'0'.repeat(400)}`

    const rawJsonPayloads: Array<[string, string, string]> = [
      [
        'obs_pos_400_digits',
        `{"mode":"scenario","scenarioId":"mist-v1-to-v2","observations":[{"siteId":"SYN-SITE-01","studyId":"SYN-FICTION-MIST-001","candidateId":"KRI-01","value":${hugePosLiteral},"unit":"%"}]}`,
        'INVALID_OBSERVATION_VALUE',
      ],
      [
        'obs_neg_400_digits',
        `{"mode":"scenario","scenarioId":"sd-v1-to-v2","observations":[{"siteId":"SYN-SITE-SD-01","studyId":"SYN-FICTION-SD-001","candidateId":"KRI-02","value":${hugeNegLiteral},"unit":"SD"}]}`,
        'INVALID_OBSERVATION_VALUE',
      ],
      [
        'draft_action_400_digits',
        `{"mode":"draft","baseVersionId":"MP-0001","targetDraftId":${JSON.stringify(draftId)},"draftDecisions":[{"candidateId":"KRI-02","accept":true,"warningThreshold":1.5,"actionThreshold":${hugePosLiteral}}]}`,
        'INVALID_BOUNDS',
      ],
      [
        'inline_warning_400_digits',
        `{"mode":"inline","baseVersion":{"versionId":"v-sd-1","studyId":"SYN-FICTION-SD-001","rules":[{"candidateId":"KRI-02","rbmCategoryId":"SAFETY REPORTING","warningThreshold":2,"actionThreshold":3,"unit":"SD"}]},"targetVersion":{"versionId":"v-sd-2","studyId":"SYN-FICTION-SD-001","rules":[{"candidateId":"KRI-02","rbmCategoryId":"SAFETY REPORTING","warningThreshold":${hugePosLiteral},"actionThreshold":3,"unit":"SD"}]}}`,
        'INVALID_BOUNDS',
      ],
    ]

    for (const [label, rawJson, expectedCode] of rawJsonPayloads) {
      const res = await nativeFetch(`http://127.0.0.1:${port}/api/ctq/version-preview`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: rawJson,
      })
      expect(res.status, label).toBe(422)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.ok, label).toBe(false)
      expect(body.comparable, label).toBe(false)
      expect(body.readOnly, label).toBe(true)
      expect(body.autoApplied, label).toBe(false)
      expect(body.code, label).toBe(expectedCode)
      expect(body.blockingLabel, label).toBe(BLOCKING_PREVIEW_LABEL)
      expect(String(body.message), label).toContain(BLOCKING_PREVIEW_LABEL)
      expect(body.ruleComparisons, label).toBeUndefined()
    }

    const activeAfter = await sendRaw(port, 'GET', '/api/ctq/active')
    const diskAfter = readFileSync(storeFile, 'utf8')
    expect(activeAfter.json).toEqual(activeBefore.json)
    expect(diskAfter).toBe(diskBefore)
  }, 25000)

  it('Option A black-box: live /ctq-plan multi-rule (% + SD) draft & rollback preview, scenario query 422 gate, 4th % rule 422 gate, and byte-for-byte zero mutation', async () => {
    await boot()

    // Scenario query parameter gate on GET /api/ctq/version-preview/scenarios
    for (const badQuery of [
      '?unknown=1',
      '?studyId=SYN-FICTION-MIST-001&studyId=SYN-FICTION-SD-001',
      '?studyId=REAL-001',
      '?studyId=%20SYN-FICTION-MIST-001',
    ]) {
      const qRes = await sendRaw(port, 'GET', `/api/ctq/version-preview/scenarios${badQuery}`)
      expect(qRes.status).toBe(422)
      expect(qRes.json.blockingLabel).toBe(BLOCKING_PREVIEW_LABEL)
    }

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())

    // Step 1: Fill full multi-rule SYN-FICTION-MIST-001 sample (KRI-01..03 % + KRI-04 SD) and approve MP-0001
    fireEvent.click(screen.getByRole('button', { name: '填入合成样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-01')).toBeInTheDocument())
    for (const cid of ['KRI-01', 'KRI-02', 'KRI-03', 'KRI-04']) {
      fireEvent.click(screen.getByLabelText(`接受 ${cid}`))
    }
    fireEvent.change(screen.getByLabelText('操作者'), { target: { value: '质量负责人-合成甲' } })
    fireEvent.click(screen.getByRole('button', { name: '批准所选' }))
    await waitFor(() => expect(screen.getByText('已写入版本 MP-0001')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())

    // Extract DR-0002, check all 4 rules with updated bounds, then capture byte-for-byte baseline BEFORE previewing
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-02')).toBeInTheDocument())
    for (const cid of ['KRI-01', 'KRI-02', 'KRI-03', 'KRI-04']) {
      fireEvent.click(screen.getByLabelText(`接受 ${cid}`))
    }
    fireEvent.change(screen.getByLabelText('KRI-01 预警阈值'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('KRI-01 行动阈值'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('KRI-02 预警阈值'), { target: { value: '8' } })
    fireEvent.change(screen.getByLabelText('KRI-02 行动阈值'), { target: { value: '15' } })
    fireEvent.change(screen.getByLabelText('KRI-03 预警阈值'), { target: { value: '6' } })
    fireEvent.change(screen.getByLabelText('KRI-03 行动阈值'), { target: { value: '15' } })
    fireEvent.change(screen.getByLabelText('KRI-04 预警阈值'), { target: { value: '1.5' } })
    fireEvent.change(screen.getByLabelText('KRI-04 行动阈值'), { target: { value: '2.5' } })

    const activeBefore = await sendRaw(port, 'GET', '/api/ctq/active')
    const versionsBefore = await sendRaw(port, 'GET', '/api/ctq/versions')
    const rbqmThresholdsBefore = await sendRaw(port, 'GET', '/api/rbqm/thresholds')
    const rbqmRisksBefore = await sendRaw(port, 'GET', '/api/rbqm/risks')
    const diskBefore = readFileSync(storeFile, 'utf8')
    const ctxSnapBefore = screen.getByTestId('threshold-context-snapshot').getAttribute('data-categories')

    // Preview live draft with all 3 % rules + 1 SD rule
    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    await waitFor(() =>
      expect(document.querySelector('[data-overall-summary="true"]')).toHaveTextContent(
        '共 4 条对比规则 · 12 项合成中心评估 · 分级迁移 8 项',
      ),
    )
    expect(document.querySelector('[data-preview-rule="KRI-01"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-02"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-03"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-04"]')).toHaveAttribute('data-rule-unit', 'SD')

    // Direct 422 fail-closed check for unauthorized 4th % rule & out-of-range % value
    const fourthPct = await sendRaw(port, 'POST', '/api/ctq/version-preview', {
      mode: 'inline',
      baseVersion: {
        versionId: 'v-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-04', metric: 'fourth_custom_pct', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 5, actionThreshold: 10, unit: '%' }],
      },
      targetVersion: {
        versionId: 'v-2',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-04', metric: 'fourth_custom_pct', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 6, unit: '%' }],
      },
      observations: [{ siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-04', value: 4, unit: '%' }],
    })
    expect(fourthPct.status).toBe(422)
    expect(fourthPct.json.code).toBe('UNSUPPORTED_PERCENT_RULE')

    // Assert byte-for-byte zero mutation across valid multi-rule preview + 422 fail-closed preview
    expect((await sendRaw(port, 'GET', '/api/ctq/active')).json).toEqual(activeBefore.json)
    expect((await sendRaw(port, 'GET', '/api/ctq/versions')).json).toEqual(versionsBefore.json)
    expect((await sendRaw(port, 'GET', '/api/rbqm/thresholds')).json).toEqual(rbqmThresholdsBefore.json)
    expect((await sendRaw(port, 'GET', '/api/rbqm/risks')).json).toEqual(rbqmRisksBefore.json)
    expect(readFileSync(storeFile, 'utf8')).toBe(diskBefore)
    expect(screen.getByTestId('threshold-context-snapshot').getAttribute('data-categories')).toBe(ctxSnapBefore)

    // Now actually approve MP-0002 and verify live multi-rule rollback preview MP-0002 -> MP-0001
    fireEvent.click(screen.getByRole('button', { name: '批准所选' }))
    await waitFor(() => expect(screen.getByText('已写入版本 MP-0002')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '回滚前预演（当前生效 vs 历史版本）' }))
    await waitFor(() =>
      expect(document.querySelector('[data-overall-summary="true"]')).toHaveTextContent(
        '收紧升级 2 · 放宽降级 6 · 不变 4',
      ),
    )
    expect(((await sendRaw(port, 'GET', '/api/ctq/active')).json.active as { versionId: string }).versionId).toBe(
      'MP-0002',
    )
  }, 35000)

  it('Round 1 black-box: omitted metric/title cannot disguise KRI-02/KRI-03 as SD, and SYN-FICTION-SD-001 KRI-02 still previews', async () => {
    await boot()

    function inline(studyId: string, rule: Record<string, unknown>, obsUnit: string) {
      const siteId = studyId === 'SYN-FICTION-SD-001' ? 'SYN-SITE-SD-01' : 'SYN-SITE-01'
      return {
        mode: 'inline',
        baseVersion: { versionId: 'v-base', studyId, rules: [rule] },
        targetVersion: { versionId: 'v-target', studyId, rules: [rule] },
        observations: [{ siteId, studyId, candidateId: rule.candidateId, value: 2, unit: obsUnit }],
      }
    }

    const disguised: Array<[string, string, Record<string, unknown>, string]> = [
      ['kri01_sd', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['kri02_other_sd', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-02', rbmCategoryId: 'OTHER', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['kri03_visit_sd', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['kri02_fake_sd_in_mist', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-02', metric: 'safety_reporting_zscore', title: '安全性报告偏离 Z 分数', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['kri02_cross_visit', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-02', metric: 'visit_out_of_window_pct', rbmCategoryId: 'OTHER', warningThreshold: 5, actionThreshold: 12, unit: '%' }, '%'],
      ['kri03_cross_consent', 'SYN-FICTION-MIST-001', { candidateId: 'KRI-03', metric: 'overdue_consent_rate', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 4, actionThreshold: 9, unit: '%' }, '%'],
    ]
    for (const [label, studyId, rule, obsUnit] of disguised) {
      const res = await sendRaw(port, 'POST', '/api/ctq/version-preview', inline(studyId, rule, obsUnit))
      expect(res.status, label).toBe(422)
      expect(res.json.ok, label).toBe(false)
      expect(res.json.comparable, label).toBe(false)
      expect(res.json.blockingLabel, label).toBe(BLOCKING_PREVIEW_LABEL)
      expect(String(res.json.message), label).toContain('无法对比（单位或研究不匹配）')
      expect(res.json.ruleComparisons, label).toBeUndefined()
      const local = computeCtqVersionPreview({
        studyId,
        baseVersion: { versionId: 'v-base', studyId, rules: [rule] },
        targetVersion: { versionId: 'v-target', studyId, rules: [rule] },
        observations: [{
          siteId: studyId === 'SYN-FICTION-SD-001' ? 'SYN-SITE-SD-01' : 'SYN-SITE-01',
          studyId,
          candidateId: String(rule.candidateId),
          value: 2,
          unit: obsUnit,
        }],
      })
      expect(local.ok, label).toBe(false)
    }

    const sdRule = {
      candidateId: 'KRI-02',
      metric: 'safety_reporting_zscore',
      title: '安全性报告偏离 Z 分数',
      rbmCategoryId: 'SAFETY REPORTING',
      warningThreshold: 2,
      actionThreshold: 3,
      unit: 'SD',
    }
    const ok = await sendRaw(port, 'POST', '/api/ctq/version-preview', inline('SYN-FICTION-SD-001', sdRule, 'SD'))
    expect(ok.status).toBe(200)
    expect(ok.json.ok).toBe(true)
    const comparisons = ok.json.ruleComparisons as Array<{ unit: string; candidateId: string }>
    expect(comparisons[0].candidateId).toBe('KRI-02')
    expect(comparisons[0].unit).toBe('SD')
    expect(verifyPreviewPayload(ok.json).ok).toBe(true)

    const disguisedPayload = structuredClone(ok.json) as CtqVersionPreviewResult
    disguisedPayload.studyId = 'SYN-FICTION-MIST-001'
    disguisedPayload.baseVersion.studyId = 'SYN-FICTION-MIST-001'
    disguisedPayload.targetVersion.studyId = 'SYN-FICTION-MIST-001'
    disguisedPayload.ruleComparisons[0].rbmCategoryId = 'OTHER'
    disguisedPayload.ruleComparisons[0].metric = 'sd_other'
    disguisedPayload.ruleComparisons[0].title = 'KRI-02'
    expect(verifyPreviewPayload(disguisedPayload).ok).toBe(false)
  }, 20000)

  it('Round 2 black-box: forged SD title or metric on KRI-02/KRI-03 is HTTP 422 outside the trusted allowlist', async () => {
    await boot()

    function inline(studyId: string, rule: Record<string, unknown>, obsUnit: string) {
      const siteId = studyId.includes('SD-00') ? 'SYN-SITE-SD-01' : 'SYN-SITE-01'
      return {
        mode: 'inline',
        baseVersion: { versionId: 'v-base', studyId, rules: [rule] },
        targetVersion: { versionId: 'v-target', studyId, rules: [rule] },
        observations: [{ siteId, studyId, candidateId: rule.candidateId, value: 2, unit: obsUnit }],
      }
    }

    const forged: Array<[string, string, Record<string, unknown>, string]> = [
      ['other_kri02', 'SYN-OTHER-001', { candidateId: 'KRI-02', rbmCategoryId: 'OTHER', metric: 'custom_sd_metric', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['other_kri03', 'SYN-OTHER-001', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', metric: 'custom_sd_metric', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['other_kri02_copied', 'SYN-OTHER-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd001_forged_metric', 'SYN-FICTION-SD-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'custom_sd_metric', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd001_forged_title', 'SYN-FICTION-SD-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd001_kri03', 'SYN-FICTION-SD-001', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', title: '访视超窗偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd002_kri02_forged_metric', 'SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'custom_sd_metric', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd002_kri02_forged_title', 'SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd002_forged_metric', 'SYN-FICTION-SD-002', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', metric: 'custom_sd_metric', title: '访视超窗偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd002_forged_title', 'SYN-FICTION-SD-002', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
      ['sd002_kri02_visit', 'SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'],
    ]
    for (const [label, studyId, rule, obsUnit] of forged) {
      const res = await sendRaw(port, 'POST', '/api/ctq/version-preview', inline(studyId, rule, obsUnit))
      expect(res.status, label).toBe(422)
      expect(res.json.ok, label).toBe(false)
      expect(res.json.blockingLabel, label).toBe(BLOCKING_PREVIEW_LABEL)
      expect(String(res.json.message), label).toContain('无法对比（单位或研究不匹配）')
      const local = computeCtqVersionPreview({
        studyId,
        baseVersion: { versionId: 'v-base', studyId, rules: [rule] },
        targetVersion: { versionId: 'v-target', studyId, rules: [rule] },
        observations: [{
          siteId: studyId.includes('SD-00') ? 'SYN-SITE-SD-01' : 'SYN-SITE-01',
          studyId,
          candidateId: String(rule.candidateId),
          value: 2,
          unit: obsUnit,
        }],
      })
      expect(local.ok, label).toBe(false)
    }

    const trusted = {
      candidateId: 'KRI-03',
      title: '访视超窗偏离 Z 分数',
      rbmCategoryId: 'VISIT SCHEDULE',
      warningThreshold: 2,
      actionThreshold: 3,
      unit: 'SD',
    }
    const ok = await sendRaw(port, 'POST', '/api/ctq/version-preview', inline('SYN-FICTION-SD-002', trusted, 'SD'))
    expect(ok.status).toBe(200)
    expect(ok.json.ok).toBe(true)
    expect((ok.json.ruleComparisons as Array<{ unit: string; candidateId: string }>)[0]).toMatchObject({
      candidateId: 'KRI-03',
      unit: 'SD',
    })
    expect(verifyPreviewPayload(ok.json).ok).toBe(true)
    const forgedPayload = structuredClone(ok.json) as CtqVersionPreviewResult
    forgedPayload.ruleComparisons[0].title = '虚构 SD 指标'
    forgedPayload.ruleComparisons[0].metric = 'custom_sd_metric'
    expect(verifyPreviewPayload(forgedPayload).ok).toBe(false)
  }, 20000)

  it('Round 3 black-box: SYN-FICTION-SD-002 approves both SD rules and previews the pending draft and the rollback', async () => {
    await boot()
    const protocol = `研究编号：SYN-FICTION-SD-002
研究名称：虚构双指标茶饮记录演练（非真实临床试验）
版本：0.0-synth-sd2

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
关键数据｜CD-02｜访视计划｜虚构访视窗记录｜须在计划窗内完成虚构记录
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
CtQ｜CP-02｜VISIT｜虚构访视依从性｜CD-02｜超窗记为访视偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
KRI｜KRI-03｜CP-02｜访视超窗偏离 Z 分数｜中心月度虚构超窗标准化得分｜建议预警 2｜建议行动 3｜SD｜VISIT SCHEDULE
`
    const v1 = [
      { candidateId: 'KRI-02', accept: true, warningThreshold: 2, actionThreshold: 3, monitoringMethod: 'CENTRAL_REVIEW' },
      { candidateId: 'KRI-03', accept: true, warningThreshold: 2, actionThreshold: 3, monitoringMethod: 'CENTRAL_REVIEW' },
    ]
    const v2 = [
      { candidateId: 'KRI-02', accept: true, warningThreshold: 1.5, actionThreshold: 2.5, monitoringMethod: 'CENTRAL_REVIEW' },
      { candidateId: 'KRI-03', accept: true, warningThreshold: 1.5, actionThreshold: 2.5, monitoringMethod: 'CENTRAL_REVIEW' },
    ]
    const draft1 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: protocol })
    const approved1 = await sendRaw(port, 'POST', `/api/ctq/drafts/${String(draft1.json.draftId)}/approve`, {
      operator: '质量负责人-合成甲',
      decisions: v1,
    })
    expect(approved1.status).toBe(200)
    const draft2 = await sendRaw(port, 'POST', '/api/ctq/extract', { protocolText: protocol })
    const preview = await sendRaw(port, 'POST', '/api/ctq/version-preview', {
      baseVersionId: 'MP-0001',
      targetDraftId: draft2.json.draftId,
      draftDecisions: v2,
    })
    expect(preview.status).toBe(200)
    expect(preview.json.ok).toBe(true)
    expect(preview.json.studyId).toBe('SYN-FICTION-SD-002')
    const compared = preview.json.ruleComparisons as Array<{ candidateId: string; unit: string; rbmCategoryId: string }>
    expect(compared.map((rule) => [rule.candidateId, rule.unit, rule.rbmCategoryId])).toEqual([
      ['KRI-02', 'SD', 'SAFETY REPORTING'],
      ['KRI-03', 'SD', 'VISIT SCHEDULE'],
    ])
    expect(verifyPreviewPayload(preview.json).ok).toBe(true)

    const approved2 = await sendRaw(port, 'POST', `/api/ctq/drafts/${String(draft2.json.draftId)}/approve`, {
      operator: '质量负责人-合成甲',
      decisions: v2,
    })
    expect(approved2.status).toBe(200)
    const rollback = await sendRaw(port, 'POST', '/api/ctq/version-preview', {
      baseVersionId: 'MP-0002',
      targetVersionId: 'MP-0001',
    })
    expect(rollback.status).toBe(200)
    expect(rollback.json.ok).toBe(true)
    const rolled = rollback.json.ruleComparisons as Array<{ candidateId: string; unit: string }>
    expect(rolled.map((rule) => [rule.candidateId, rule.unit])).toEqual([
      ['KRI-02', 'SD'],
      ['KRI-03', 'SD'],
    ])
    expect(verifyPreviewPayload(rollback.json).ok).toBe(true)
  }, 20000)
})
