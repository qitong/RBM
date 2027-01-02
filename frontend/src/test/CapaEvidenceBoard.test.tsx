import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { ApiError } from '../api/client'
import { DataSourceProvider } from '../context/DataSourceContext'
import App from '../App'
import CapaEvidenceBoard from '../components/CapaEvidenceBoard'
import offlineSnapshot from '../../public/api/rbqm-offline.json'
import inlineSeed from './fixtures/capa-inline-synthetic.json'
import allMarkdown from './fixtures/capa-evidence-all.md?raw'
import studyMarkdown from './fixtures/capa-evidence-study.md?raw'
import readyMarkdown from './fixtures/capa-evidence-ready-empty.md?raw'
import {
  buildCapaEvidencePath,
  buildCapaEvidenceReadiness,
  capaEvidenceFilename,
  evaluateCapaEvidenceStatic,
  fetchCapaEvidence,
  formatMarkdownField,
  renderCapaEvidenceMarkdown,
  type CapaEvidenceData,
} from '../rbqm/capaEvidenceStatic'

const datasets = offlineSnapshot.datasets as unknown as Record<string, CapaEvidenceData>

function renderBoard(path = "/capa/evidence") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}><CapaEvidenceBoard /></MemoryRouter>
    </QueryClientProvider>,
  )
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function installApi(options?: { fail?: boolean; status?: number }) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (options?.fail) throw new Error('offline')
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(raw, 'http://localhost')
    const studyId = url.searchParams.get('studyId')
    const readinessValues = url.searchParams.getAll('readiness')
    const readiness = readinessValues.length === 0 ? null : readinessValues
    if (options?.status === 422 || studyId === 'SYN-NO-SUCH') {
      return jsonResponse({
        ok: false,
        code: 'UNKNOWN_SYNTHETIC_STUDY',
        message: '当前合成数据集中不存在该 SYN-* 研究记录，已拒绝返回空看板。',
      }, 422)
    }
    const data = evaluateCapaEvidenceStatic(studyId, readiness)
    if (url.searchParams.get('format') === 'markdown') {
      const exportedAt = '2026-12-17T03:00:00Z'
      const filename = capaEvidenceFilename(data.studyFilter, data.readinessFilter, 'md')
      return new Response(renderCapaEvidenceMarkdown(data, exportedAt), {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      })
    }
    return jsonResponse({
      ok: true,
      isSynthetic: true,
      dataSourceMode: 'synthetic',
      fallbackActive: false,
      disclaimer: data.disclaimer,
      data,
    })
  }))
}

function installInlineApi() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(raw, 'http://localhost')
    const data = buildCapaEvidenceReadiness(
      inlineSeed.risks,
      inlineSeed.actions,
      inlineSeed.tasks,
      url.searchParams.get('studyId'),
      url.searchParams.getAll('readiness'),
    )
    return jsonResponse({ ok: true, isSynthetic: true, dataSourceMode: 'synthetic', fallbackActive: false, data })
  }))
}

beforeEach(() => {
  delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CAPA evidence static contract', () => {
  it('matches the frozen API snapshot for ALL and SYN-STUDY-001', () => {
    expect(evaluateCapaEvidenceStatic('ALL', null)).toEqual(datasets['/api/rbqm/capa/evidence-readiness'])
    expect(evaluateCapaEvidenceStatic(null, null)).toEqual(datasets['/api/rbqm/capa/evidence-readiness?studyId=ALL'])
    expect(evaluateCapaEvidenceStatic('SYN-STUDY-001', null)).toEqual(
      datasets['/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001'],
    )
    const all = evaluateCapaEvidenceStatic('ALL', null)
    expect(all.readOnly).toBe(true)
    expect(all.autoCloseDisabled).toBe(true)
    expect(all.autoInferenceDisabled).toBe(true)
    expect(all.siteScoringDisabled).toBe(true)
    expect(all.totals.multiGapCount).toBe(6)
    expect(all.items.every((item) => item.readinessCodes.length === 3)).toBe(true)
  })

  it('renders the same markdown archive as the Python exporter', () => {
    const stamp = '2026-12-17T03:00:00Z'
    expect(renderCapaEvidenceMarkdown(evaluateCapaEvidenceStatic('ALL', null), stamp)).toBe(allMarkdown)
    expect(renderCapaEvidenceMarkdown(evaluateCapaEvidenceStatic('SYN-STUDY-001', null), stamp)).toBe(studyMarkdown)
    expect(renderCapaEvidenceMarkdown(
      evaluateCapaEvidenceStatic('SYN-STUDY-001', 'close_allowed'),
      stamp,
    )).toBe(readyMarkdown)
  })

  it.each([
    ['evidence_complete', 'close_allowed'],
    ['evidence_complete', 'missing_root_cause'],
    ['missing_owner_capa', 'close_allowed'],
  ])('rejects a multi-select containing non-gap readiness %s and %s', (first, second) => {
    const selected = [first, second]
    expect(() => buildCapaEvidencePath('SYN-STUDY-001', selected)).toThrow(ApiError)
    expect(() => evaluateCapaEvidenceStatic('SYN-STUDY-001', selected)).toThrow(ApiError)
  })

  it.each(['evidence_complete', 'close_allowed'])('keeps single-status readiness %s available', (status) => {
    expect(buildCapaEvidencePath('SYN-STUDY-001', status)).toBe(
      `/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=${status}`,
    )
    expect(evaluateCapaEvidenceStatic('SYN-STUDY-001', status).readinessFilter).toBe(status)
  })

  it('counts simultaneous gaps, a ready record, and linked CAPA without a dirty site', () => {
    const board = buildCapaEvidenceReadiness(
      [
        {
          id: 'RSK-MULTI',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          status: 'Under_RCA',
          title: '多项缺失',
          rootCause: '   ',
          assignee: null,
          effectivenessNote: '',
          capaId: 'CAPA-MULTI',
        },
        {
          id: 'RSK-READY',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          status: 'Effectiveness_Check',
          title: '待人工关闭',
          rootCause: '合成根因',
          assignee: '合成CRA-甲',
          effectivenessNote: '合成复核',
          capaId: 'CAPA-READY',
          taskId: 'TASK-READY',
        },
        {
          id: 'RSK-EVIDENCE',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          status: 'Detected',
          title: '证据齐但状态不允许关闭',
          rootCause: '合成根因',
          assignee: '合成CRA-甲',
          effectivenessNote: '合成复核',
          capaId: 'CAPA-OTHER',
          taskId: 'TASK-OTHER',
        },
        {
          id: 'RSK-CLOSED',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          status: 'Closed',
          rootCause: '合成根因',
          assignee: '合成CRA-甲',
          effectivenessNote: '合成复核',
        },
      ],
      [
        { id: 'CAPA-READY', riskId: 'RSK-READY', studyId: 'SYN-STUDY-001', siteId: 'SYN-SITE-101', status: 'Open', assignee: '合成CRA-甲', summary: '待人工关闭' },
        { id: 'CAPA-DIRTY', riskId: 'RSK-READY', siteId: 'REAL-SITE-1', summary: '真实试验机密文本不应泄露' },
        { id: 'CAPA-MULTI', riskId: 'RSK-MULTI', studyId: 'SYN-STUDY-001', siteId: 'SYN-SITE-101', summary: '仍缺多项' },
        { id: 'CAPA-OTHER', riskId: 'RSK-OTHER', studyId: 'SYN-STUDY-002', siteId: 'SYN-SITE-402', summary: 'other study secret' },
        { id: 'CAPA-LEGACY', riskId: null, siteId: 'SYN-SITE-101', summary: 'legacy site only' },
      ],
      [
        { taskId: 'TASK-READY', relatedAlertId: 'RSK-READY', studyId: 'SYN-STUDY-001', siteId: 'SYN-SITE-101', title: '人工任务', status: 'Open', assignee: '合成CRA-甲', dueDate: '2026-12-20' },
        { taskId: 'TASK-OTHER', relatedAlertId: 'RSK-OTHER', studyId: 'SYN-STUDY-002', siteId: 'SYN-SITE-402', title: 'other study secret' },
      ],
      'SYN-STUDY-001',
      null,
    )
    expect(board.totals).toMatchObject({
      openRiskCount: 3,
      evidenceCompleteCount: 2,
      closeAllowedCount: 1,
      multiGapCount: 1,
      linkedActionCount: 2,
      linkedTaskCount: 1,
    })
    const ready = board.items.find((item) => item.riskId === 'RSK-READY')
    expect(ready?.readinessCodes).toEqual(['evidence_complete', 'close_allowed'])
    expect(ready?.closeAllowed).toBe(true)
    expect(ready?.actions.map((action) => action.id)).toEqual(['CAPA-READY'])
    const evidenceOnly = board.items.find((item) => item.riskId === 'RSK-EVIDENCE')
    expect(evidenceOnly?.readinessCodes).toEqual(['evidence_complete'])
    expect(evidenceOnly?.closeAllowed).toBe(false)
    expect(evidenceOnly?.actions).toEqual([])
    expect(evidenceOnly?.tasks).toEqual([])
    const markdown = renderCapaEvidenceMarkdown(board, '2026-12-17T03:00:00Z')
    expect(markdown).toContain('- rootCause: 合成根因')
    expect(markdown).toContain('- assignee: 合成CRA-甲')
    expect(markdown).toContain('summary=待人工关闭')
    expect(markdown).toContain('title=人工任务')
    expect(markdown).toContain('dueDate=2026-12-20')
    expect(JSON.stringify(board)).not.toContain('真实试验机密文本')
    expect(JSON.stringify(board)).not.toContain('other study secret')
    expect(JSON.stringify(board)).not.toContain('legacy site only')
    expect(board.items.some((item) => item.riskId === 'RSK-CLOSED')).toBe(false)
    const filtered = buildCapaEvidenceReadiness(
      [
        {
          id: 'RSK-MULTI',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          status: 'Detected',
          rootCause: null,
          assignee: null,
          effectivenessNote: null,
        },
      ],
      [],
      [],
      'ALL',
      'close_allowed',
    )
    expect(filtered.matchedCount).toBe(0)
    expect(filtered.totals.openRiskCount).toBe(1)
    expect(() => evaluateCapaEvidenceStatic('REAL-STUDY-1', null)).toThrow(ApiError)
    expect(() => evaluateCapaEvidenceStatic('SYN-NO-SUCH', null)).toThrow(ApiError)
    expect(() => buildCapaEvidencePath('ALL', 'not-a-status')).toThrow(ApiError)
    expect(() => buildCapaEvidencePath('ALL', ['missing_root_cause', 'missing_root_cause'])).toThrow(ApiError)
  })

  it('intersects multiple gap filters and keeps JSON and markdown aligned', () => {
    const risks = [
      {
        id: 'RSK-ROOT-ONLY',
        studyId: 'SYN-STUDY-001',
        siteId: 'SYN-SITE-101',
        status: 'Under_RCA',
        rootCause: null,
        assignee: '合成CRA-丙',
        effectivenessNote: '合成复核',
      },
      {
        id: 'RSK-ROOT-OWNER',
        studyId: 'SYN-STUDY-001',
        siteId: 'SYN-SITE-105',
        status: 'Action_In_Progress',
        rootCause: '',
        assignee: null,
        effectivenessNote: '合成复核',
      },
      {
        id: 'RSK-OWNER-ONLY',
        studyId: 'SYN-STUDY-001',
        siteId: 'SYN-SITE-101',
        status: 'Action_In_Progress',
        rootCause: '合成根因',
        assignee: null,
        effectivenessNote: '合成复核',
      },
      {
        id: 'RSK-MULTI-GAP',
        studyId: 'SYN-STUDY-001',
        siteId: 'SYN-SITE-101',
        status: 'Under_RCA',
        rootCause: null,
        assignee: null,
        effectivenessNote: null,
      },
    ]
    const single = buildCapaEvidenceReadiness(risks, [], [], 'SYN-STUDY-001', 'missing_root_cause')
    expect(single.items.map((item) => item.riskId)).toEqual(['RSK-MULTI-GAP', 'RSK-ROOT-ONLY', 'RSK-ROOT-OWNER'])
    const intersection = buildCapaEvidenceReadiness(
      risks,
      [],
      [],
      'SYN-STUDY-001',
      ['missing_owner_capa', 'missing_root_cause'],
    )
    expect(intersection.readinessFilter).toBe('missing_root_cause,missing_owner_capa')
    expect(intersection.items.map((item) => item.riskId)).toEqual(['RSK-MULTI-GAP', 'RSK-ROOT-OWNER'])
    expect(intersection.matchedCount).toBe(2)
    expect(intersection.totals.openRiskCount).toBe(4)
    const markdown = renderCapaEvidenceMarkdown(intersection, '2026-12-17T03:00:00Z')
    expect(markdown).toContain('- readinessFilter: missing_root_cause,missing_owner_capa')
    expect(markdown).toContain('- matchedCount: 2')
    expect(markdown).toContain('### RSK-ROOT-OWNER')
    expect(markdown).toContain('### RSK-MULTI-GAP')
    expect(markdown).not.toContain('### RSK-ROOT-ONLY')
    expect(markdown).not.toContain('### RSK-OWNER-ONLY')
    expect(capaEvidenceFilename('SYN-STUDY-001', intersection.readinessFilter, 'md')).toBe(
      'rbm-synthetic-capa-evidence-SYN-STUDY-001-missing_root_cause_missing_owner_capa.md',
    )
    expect(buildCapaEvidencePath('SYN-STUDY-001', ['missing_owner_capa', 'missing_root_cause'])).toBe(
      '/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=missing_root_cause&readiness=missing_owner_capa',
    )
  })

  it('keeps every public JSON field, including zero and empty values, in markdown', () => {
    const board = buildCapaEvidenceReadiness(
      [
        {
          id: 'RSK-CAPA-FIELDS',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          scope: 'site_kri',
          title: '动态字段样本',
          status: 'Detected',
          metric: 'query_rate',
          metricValue: 0,
          rootCause: '',
          assignee: '合成责任人',
          effectivenessNote: '合成有效性',
          taskId: 'TASK-CAPA-ZERO',
          capaId: 'CAPA-FIELDS',
          generatedAt: '2026-11-18T03:00:00Z',
        },
      ],
      [
        {
          id: 'CAPA-FIELDS',
          riskId: 'RSK-CAPA-FIELDS',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          category: 'Action category',
          status: 'open',
          assignee: 'Action owner',
          summary: 'Action summary',
          openDate: '2026-12-01',
          closeDate: '2026-12-09',
          cycleTimeDays: 8,
        },
        {
          id: 'CAPA-ZERO',
          riskId: 'RSK-CAPA-FIELDS',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          category: '',
          status: 'open',
          assignee: '',
          summary: '',
          openDate: '2026-12-02',
          closeDate: null,
          cycleTimeDays: 0,
        },
      ],
      [
        {
          taskId: 'TASK-CAPA-FIELDS',
          title: 'Task title',
          relatedAlertId: 'RSK-CAPA-FIELDS',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          siteName: 'Study 1 site',
          assignee: 'Task owner',
          category: 'Task category',
          status: 'To Do',
          priority: 'High',
          createdAt: '2026-12-01T00:00:00Z',
          dueDate: '2026-12-05T00:00:00Z',
        },
        {
          taskId: 'TASK-CAPA-ZERO',
          title: '',
          relatedAlertId: 'RSK-CAPA-FIELDS',
          studyId: 'SYN-STUDY-001',
          siteId: 'SYN-SITE-101',
          siteName: '',
          assignee: '',
          category: '',
          status: '',
          priority: '',
          createdAt: null,
          dueDate: null,
        },
      ],
      'SYN-STUDY-001',
      null,
    )
    const item = board.items.find((row) => row.riskId === 'RSK-CAPA-FIELDS')
    expect(item).toBeTruthy()
    const markdown = renderCapaEvidenceMarkdown(board, '2026-12-17T03:00:00Z')
    const riskFields = item as unknown as Record<string, unknown>
    for (const [key, value] of Object.entries(riskFields)) {
      if (key === 'actions' || key === 'tasks') continue
      expect(markdown).toContain(`- ${key}: ${formatMarkdownField(value)}`)
    }
    for (const action of item!.actions) {
      const line = `- action: ${Object.entries(action).map(([key, value]) => `${key}=${formatMarkdownField(value)}`).join(' · ')}`
      expect(markdown).toContain(line)
    }
    for (const task of item!.tasks) {
      const line = `- task: ${Object.entries(task).map(([key, value]) => `${key}=${formatMarkdownField(value)}`).join(' · ')}`
      expect(markdown).toContain(line)
    }
    expect(item!.metricValue).toBe(0)
    expect(item!.rootCause).toBe('')
    expect(item!.scope).toBe('site_kri')
    expect(item!.readinessLabels.length).toBeGreaterThan(0)
    expect(item!.actions.map((action) => action.id)).toEqual(['CAPA-FIELDS', 'CAPA-ZERO'])
    expect(item!.actions.find((action) => action.id === 'CAPA-ZERO')?.cycleTimeDays).toBe(0)
    expect(item!.actions.find((action) => action.id === 'CAPA-ZERO')?.summary).toBe('')
    expect(item!.actions.find((action) => action.id === 'CAPA-ZERO')?.closeDate).toBeNull()
    expect(item!.tasks.find((task) => task.taskId === 'TASK-CAPA-ZERO')?.siteName).toBe('')
    expect(item!.tasks.find((task) => task.taskId === 'TASK-CAPA-ZERO')?.priority).toBe('')
    expect(item!.tasks.find((task) => task.taskId === 'TASK-CAPA-ZERO')?.createdAt).toBeNull()
    expect(markdown).toContain('cycleTimeDays=0')
    expect(markdown).toContain('closeDate=null')
    expect(markdown).toContain('summary= ·')
    expect(markdown).toContain('siteName= ·')
    expect(markdown).toContain('priority= ·')
    expect(markdown).toContain('createdAt=null')
    expect(markdown).toContain('Action category')
    expect(markdown).toContain('Study 1 site')
    expect(markdown).toContain('Task category')
    expect(markdown).toContain('relatedAlertId=RSK-CAPA-FIELDS')
    expect(markdown).toContain('riskId=RSK-CAPA-FIELDS')
  })
})

describe('CapaEvidenceBoard', () => {
  it('expands the ready SYN risk with the query evidence and a human close reminder', async () => {
    installInlineApi()
    renderBoard()
    const row = await screen.findByTestId('capa-evidence-row-RSK-CAPA-READY')
    expect(screen.queryByTestId('capa-evidence-detail-RSK-CAPA-READY')).not.toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button', { name: '展开证据 RSK-CAPA-READY' }))
    const detail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-READY')
    expect(detail).toHaveTextContent('合成根因：签署顺序已核对。')
    expect(detail).toHaveTextContent('合成CRA-甲')
    expect(detail).toHaveTextContent('合成复核：随后两次访视未再超限。')
    expect(detail).toHaveTextContent('合成 CAPA：待人工关闭。')
    for (const [taskId, status, dueDate] of [
      ['TASK-CAPA-READY', 'In Progress', '2026-12-01T00:00:00Z'],
      ['TASK-CAPA-TODO', 'To Do', '2026-12-10T00:00:00Z'],
      ['TASK-CAPA-RESOLVED', 'Resolved', '2026-12-11T00:00:00Z'],
      ['TASK-CAPA-UNKNOWN', '未知状态（原始值：SYN-NOVEL-STATE）', '2026-12-12T00:00:00Z'],
    ]) {
      const taskLine = within(detail).getByText(new RegExp(`^${taskId} · 原始状态：${status.replace(/[()]/g, '\\$&')} · 到期日：${dueDate}$`))
      expect(taskLine.tagName).toBe('LI')
    }
    expect(detail).toHaveTextContent('待人工复核关闭')
    expect(detail).not.toHaveTextContent('跨研究内容不得展示')
    expect(detail).not.toHaveTextContent('非合成内容不得展示')
    expect(detail).not.toHaveTextContent('TASK-CROSS-STUDY')
    expect(detail).not.toHaveTextContent('TASK-NON-SYN')
    expect(detail).not.toHaveTextContent('TASK-WRONG-SITE')
    fireEvent.click(within(row).getByRole('button', { name: '收起证据 RSK-CAPA-READY' }))
    expect(screen.queryByTestId('capa-evidence-detail-RSK-CAPA-READY')).not.toBeInTheDocument()
  })

  it('shows missing links and empty fields as gaps, then filters without inventing closure', async () => {
    installInlineApi()
    renderBoard()
    const noLink = await screen.findByTestId('capa-evidence-row-RSK-CAPA-READY-NO-LINK')
    fireEvent.click(within(noLink).getByRole('button', { name: '展开证据 RSK-CAPA-READY-NO-LINK' }))
    const noLinkDetail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-READY-NO-LINK')
    expect(noLinkDetail).toHaveTextContent('无关联 CAPA')
    expect(noLinkDetail).toHaveTextContent('无关联任务')
    expect(noLinkDetail).toHaveTextContent('当前状态不允许关闭')
    expect(noLinkDetail).not.toHaveTextContent('待人工复核关闭')

    const multi = screen.getByTestId('capa-evidence-row-RSK-CAPA-MULTI')
    fireEvent.click(within(multi).getByRole('button', { name: '展开证据 RSK-CAPA-MULTI' }))
    const multiDetail = screen.getByTestId('capa-evidence-detail-RSK-CAPA-MULTI')
    expect(multiDetail).toHaveTextContent('缺人工根因')
    expect(multiDetail).toHaveTextContent('缺责任人/CAPA')
    expect(multiDetail).toHaveTextContent('缺有效性验证')
    expect(multiDetail).toHaveTextContent('摘要未录入')
    expect(multiDetail).toHaveTextContent('到期日未录入')
    expect(within(multiDetail).getByText('TASK-CAPA-MULTI · 原始状态：状态未录入 · 到期日：到期日未录入')).toBeInTheDocument()
    expect(within(multiDetail).getByText('TASK-CAPA-BLANK · 原始状态：状态未录入 · 到期日：到期日未录入')).toBeInTheDocument()
    const gapSummary = within(multiDetail).getByText('证据缺口').parentElement
    expect(gapSummary).toHaveTextContent('CAPA-MULTI 摘要未录入')
    expect(gapSummary).toHaveTextContent('TASK-CAPA-MULTI 到期日未录入')
    expect(multiDetail).not.toHaveTextContent('待人工复核关闭')

    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'close_allowed' } })
    expect(await screen.findByTestId('capa-evidence-row-RSK-CAPA-READY')).toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-row-RSK-CAPA-MULTI')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-detail-RSK-CAPA-READY-NO-LINK')).not.toBeInTheDocument()
  })

  it('keeps review links only on risks with recorded exceedance count and generation time', async () => {
    installApi()
    renderBoard('/capa/evidence?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_owner_capa')
    const row = await screen.findByTestId('capa-evidence-row-RSK-KRI-101')
    expect(within(row).queryByRole('link', { name: /查看复盘/ })).not.toBeInTheDocument()
    expect(row).toHaveTextContent('不可打开复盘：缺少越界次数和生成时间')
    fireEvent.click(within(row).getByRole('button', { name: '展开证据 RSK-KRI-101' }))
    const detail = screen.getByTestId('capa-evidence-detail-RSK-KRI-101')
    expect(within(detail).queryByRole('link', { name: /查看复盘/ })).not.toBeInTheDocument()
    expect(detail).toHaveTextContent('不可打开复盘：缺少越界次数和生成时间')
  })

  it('shows a loading state while the request is pending', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    renderBoard()
    expect(screen.getByText('加载中…')).toBeInTheDocument()
  })

  it('shows an error and does not advertise offline mode when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')))
    renderBoard()
    expect(await screen.findByTestId('capa-evidence-error')).toHaveTextContent('无法加载 CAPA 闭环证据看板')
    expect(screen.queryByTestId('capa-evidence-offline-badge')).not.toBeInTheDocument()
  })

  it('renders ALL counts, simultaneous gaps, and no close or score action', async () => {
    installApi()
    renderBoard()
    expect(await screen.findByTestId('capa-kpi-openRiskCount')).toHaveTextContent('6')
    expect(screen.getByTestId('capa-kpi-multi')).toHaveTextContent('6')
    expect(screen.getByTestId('capa-kpi-evidence')).toHaveTextContent('0')
    expect(screen.getByTestId('capa-kpi-close')).toHaveTextContent('0')
    const items = screen.getByTestId('capa-evidence-items')
    expect(within(items).getByRole('button', { name: '展开证据 RSK-KRI-101' })).toBeInTheDocument()
    expect(within(items).getAllByText('缺人工根因、缺责任人/CAPA、缺有效性验证').length).toBe(6)
    expect(screen.getAllByText('三项闭环证据齐备').length).toBeGreaterThan(0)
    expect(screen.getAllByText('当前状态允许人工关闭').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /关闭|自动补|打分|批量/ })).not.toBeInTheDocument()
    expect(screen.getByTestId('capa-evidence-synthetic-banner')).toHaveTextContent('保留人工决定')
  })

  it('filters by study and readiness, including an empty ready list', async () => {
    installApi()
    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')
    fireEvent.change(screen.getByTestId('capa-evidence-study'), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(screen.getByTestId('capa-kpi-openRiskCount')).toHaveTextContent('4'))
    expect(screen.queryByTestId('capa-evidence-row-RSK-KRI-01')).not.toBeInTheDocument()
    expect(screen.getByTestId('capa-evidence-row-RSK-QTL-001')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'close_allowed' } })
    expect(await screen.findByTestId('capa-evidence-empty')).toBeInTheDocument()
    expect(screen.getByTestId('capa-kpi-openRiskCount')).toHaveTextContent('4')
    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'missing_root_cause' } })
    expect(await screen.findByTestId('capa-evidence-row-RSK-KRI-101')).toBeInTheDocument()
    expect(screen.getByTestId('capa-kpi-matched')).toHaveTextContent('4')
    expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('missing_root_cause')
  })

  it('intersects selected gap checkboxes and keeps the matched count aligned', async () => {
    installApi()
    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')
    fireEvent.click(screen.getByTestId('capa-evidence-gap-missing_root_cause'))
    fireEvent.click(screen.getByTestId('capa-evidence-gap-missing_owner_capa'))
    expect(await screen.findByTestId('capa-evidence-filter-context')).toHaveTextContent(
      'missing_root_cause,missing_owner_capa',
    )
    expect(screen.getByTestId('capa-kpi-matched')).toHaveTextContent('6')
    expect(screen.getByTestId('capa-kpi-openRiskCount')).toHaveTextContent('6')
    expect(screen.getByTestId('capa-evidence-row-RSK-KRI-101')).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'close_allowed' } })
    expect(await screen.findByTestId('capa-evidence-empty')).toBeInTheDocument()
    expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('close_allowed')
    expect(screen.getByTestId('capa-kpi-matched')).toHaveTextContent('0')
  })

  it('uses the explicit offline evaluator when VITE_RBQM_STATIC_FALLBACK=1 and keeps a 422', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    installApi({ fail: true })
    renderBoard()
    expect(await screen.findByTestId('capa-evidence-offline-badge')).toBeInTheDocument()
    expect(screen.getByTestId('capa-kpi-openRiskCount')).toHaveTextContent('6')
    const offline = await fetchCapaEvidence('ALL', null)
    expect(offline.fallbackActive).toBe(true)
    expect(offline.data).toEqual(datasets['/api/rbqm/capa/evidence-readiness'])

    installApi({ status: 422 })
    await expect(fetchCapaEvidence('SYN-NO-SUCH', null)).rejects.toMatchObject({ status: 422 })
  })

  it('exports markdown that matches the archive renderer', async () => {
    installApi()
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      blobs.push(value as Blob)
      return 'blob:capa'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')
    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 Markdown' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    expect(await blobs[0].text()).toBe(allMarkdown)
    expect(screen.queryByTestId('capa-evidence-export-error')).not.toBeInTheDocument()
  })

  it('discards a stale JSON 200 export after switching study and downloads only the latest study export', async () => {
    const downloads: Array<{ filename: string; blob: Blob }> = []
    let latestBlob: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      latestBlob = value as Blob
      return `blob:capa-${downloads.length}`
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      if (latestBlob) downloads.push({ filename: this.download, blob: latestBlob })
    })

    let resolveOldExport!: (response: Response) => void
    let resolveNewExport!: (response: Response) => void
    const oldExportPromise = new Promise<Response>((resolve) => { resolveOldExport = resolve })
    const newExportPromise = new Promise<Response>((resolve) => { resolveNewExport = resolve })
    let allJsonRequests = 0
    let studyOneJsonRequests = 0

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(raw, 'http://localhost')
      const studyId = url.searchParams.get('studyId') ?? 'ALL'
      const readinessValues = url.searchParams.getAll('readiness')
      const readiness = readinessValues.length === 0 ? null : readinessValues
      const data = evaluateCapaEvidenceStatic(studyId, readiness)
      const okResponse = () => jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: data.disclaimer,
        data,
      })
      if (studyId === 'ALL') {
        allJsonRequests += 1
        if (allJsonRequests === 2) return oldExportPromise
      }
      if (studyId === 'SYN-STUDY-001') {
        studyOneJsonRequests += 1
        if (studyOneJsonRequests === 2) return newExportPromise
      }
      return Promise.resolve(okResponse())
    }))

    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')

    const jsonButton = screen.getByRole('button', { name: '导出闭环待办 JSON' })
    const markdownButton = screen.getByRole('button', { name: '导出闭环待办 Markdown' })

    fireEvent.click(jsonButton)
    expect(jsonButton).toBeDisabled()
    expect(markdownButton).toBeDisabled()

    fireEvent.change(screen.getByTestId('capa-evidence-study'), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(screen.getByTestId('capa-kpi-openRiskCount')).toHaveTextContent('4'))
    expect(jsonButton).toBeEnabled()
    expect(markdownButton).toBeEnabled()

    fireEvent.click(jsonButton)
    expect(jsonButton).toBeDisabled()

    const allData = evaluateCapaEvidenceStatic('ALL', null)
    await act(async () => {
      resolveOldExport(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: allData.disclaimer,
        data: allData,
      }))
      await Promise.resolve()
    })

    expect(downloads).toHaveLength(0)
    expect(jsonButton).toBeDisabled()
    expect(screen.queryByTestId('capa-evidence-export-error')).not.toBeInTheDocument()

    const studyOneData = evaluateCapaEvidenceStatic('SYN-STUDY-001', null)
    await act(async () => {
      resolveNewExport(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: studyOneData.disclaimer,
        data: studyOneData,
      }))
    })

    await waitFor(() => expect(downloads).toHaveLength(1))
    expect(downloads[0].filename).toBe('rbm-synthetic-capa-evidence-SYN-STUDY-001.json')
    const parsed = JSON.parse(await downloads[0].blob.text()) as { studyFilter: string }
    expect(parsed.studyFilter).toBe('SYN-STUDY-001')
    expect(jsonButton).toBeEnabled()
    expect(screen.queryByTestId('capa-evidence-export-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-offline-badge')).not.toBeInTheDocument()
  })

  it('discards a stale Markdown export failure after changing gap filters without overwriting current loading or error state', async () => {
    const downloads: Array<{ filename: string; blob: Blob }> = []
    let latestBlob: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      latestBlob = value as Blob
      return `blob:capa-md-${downloads.length}`
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      if (latestBlob) downloads.push({ filename: this.download, blob: latestBlob })
    })

    let rejectOldMarkdown!: (reason?: unknown) => void
    let resolveNewMarkdown!: (response: Response) => void
    const oldMarkdownPromise = new Promise<Response>((_resolve, reject) => { rejectOldMarkdown = reject })
    const newMarkdownPromise = new Promise<Response>((resolve) => { resolveNewMarkdown = resolve })

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(raw, 'http://localhost')
      const studyId = url.searchParams.get('studyId') ?? 'ALL'
      const readinessValues = url.searchParams.getAll('readiness')
      const readiness = readinessValues.length === 0 ? null : readinessValues
      if (url.searchParams.get('format') === 'markdown') {
        return readiness === null ? oldMarkdownPromise : newMarkdownPromise
      }
      const data = evaluateCapaEvidenceStatic(studyId, readiness)
      return Promise.resolve(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: data.disclaimer,
        data,
      }))
    }))

    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')

    const markdownButton = screen.getByRole('button', { name: '导出闭环待办 Markdown' })
    fireEvent.click(markdownButton)
    expect(markdownButton).toBeDisabled()

    fireEvent.click(screen.getByTestId('capa-evidence-gap-missing_root_cause'))
    await waitFor(() => expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('missing_root_cause'))
    expect(markdownButton).toBeEnabled()

    fireEvent.click(markdownButton)
    expect(markdownButton).toBeDisabled()

    await act(async () => {
      rejectOldMarkdown(new Error('stale network failure'))
      await Promise.resolve()
    })

    expect(downloads).toHaveLength(0)
    expect(markdownButton).toBeDisabled()
    expect(screen.queryByTestId('capa-evidence-export-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-offline-badge')).not.toBeInTheDocument()

    const filteredData = evaluateCapaEvidenceStatic('ALL', ['missing_root_cause'])
    const filename = capaEvidenceFilename(filteredData.studyFilter, filteredData.readinessFilter, 'md')
    await act(async () => {
      resolveNewMarkdown(new Response(renderCapaEvidenceMarkdown(filteredData, '2026-12-17T03:00:00Z'), {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      }))
    })

    await waitFor(() => expect(downloads).toHaveLength(1))
    expect(downloads[0].filename).toBe('rbm-synthetic-capa-evidence-ALL-missing_root_cause.md')
    expect(await downloads[0].blob.text()).toContain('- readinessFilter: missing_root_cause')
    expect(markdownButton).toBeEnabled()
    expect(screen.queryByTestId('capa-evidence-export-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('capa-evidence-offline-badge')).not.toBeInTheDocument()
  })

  it('keeps the current filter export error intact when a stale 200 response from an earlier filter arrives later', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ignored')
    let resolveOldExport!: (response: Response) => void
    const oldExportPromise = new Promise<Response>((resolve) => { resolveOldExport = resolve })
    let allJsonRequests = 0
    let filteredJsonRequests = 0

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(raw, 'http://localhost')
      const studyId = url.searchParams.get('studyId') ?? 'ALL'
      const readinessValues = url.searchParams.getAll('readiness')
      const readiness = readinessValues.length === 0 ? null : readinessValues
      if (readiness === null) {
        allJsonRequests += 1
        if (allJsonRequests === 2) return oldExportPromise
      } else {
        filteredJsonRequests += 1
        if (filteredJsonRequests === 2) {
          return Promise.resolve(jsonResponse({
            ok: false,
            code: 'EXPORT_BLOCKED',
            message: '当前筛选导出被拒绝',
          }, 422))
        }
      }
      const data = evaluateCapaEvidenceStatic(studyId, readiness)
      return Promise.resolve(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: data.disclaimer,
        data,
      }))
    }))

    renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')

    const jsonButton = screen.getByRole('button', { name: '导出闭环待办 JSON' })
    fireEvent.click(jsonButton)

    fireEvent.change(screen.getByTestId('capa-evidence-readiness'), { target: { value: 'missing_owner_capa' } })
    await waitFor(() => expect(screen.getByTestId('capa-evidence-filter-context')).toHaveTextContent('missing_owner_capa'))

    fireEvent.click(jsonButton)
    expect(await screen.findByTestId('capa-evidence-export-error')).toHaveTextContent('当前筛选导出被拒绝（EXPORT_BLOCKED）')

    const staleData = evaluateCapaEvidenceStatic('ALL', null)
    await act(async () => {
      resolveOldExport(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: staleData.disclaimer,
        data: staleData,
      }))
      await Promise.resolve()
    })

    expect(createUrl).not.toHaveBeenCalled()
    expect(screen.getByTestId('capa-evidence-export-error')).toHaveTextContent('当前筛选导出被拒绝（EXPORT_BLOCKED）')
    expect(jsonButton).toBeEnabled()
  })

  it('ignores an in-flight export response after the board unmounts', async () => {
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unmounted')
    let resolvePendingMarkdown!: (response: Response) => void
    const pendingMarkdown = new Promise<Response>((resolve) => { resolvePendingMarkdown = resolve })

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const url = new URL(raw, 'http://localhost')
      if (url.searchParams.get('format') === 'markdown') return pendingMarkdown
      const data = evaluateCapaEvidenceStatic(url.searchParams.get('studyId') ?? 'ALL', null)
      return Promise.resolve(jsonResponse({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        fallbackActive: false,
        disclaimer: data.disclaimer,
        data,
      }))
    }))

    const view = renderBoard()
    await screen.findByTestId('capa-kpi-openRiskCount')
    fireEvent.click(screen.getByRole('button', { name: '导出闭环待办 Markdown' }))
    view.unmount()

    await act(async () => {
      resolvePendingMarkdown(new Response(allMarkdown, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="rbm-synthetic-capa-evidence-ALL.md"',
        },
      }))
      await Promise.resolve()
    })

    expect(createUrl).not.toHaveBeenCalled()
  })
})

describe('CAPA evidence route', () => {
  it('opens the board from the CAPA entry', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <DataSourceProvider>
          <MemoryRouter initialEntries={['/capa/evidence']}>
            <App />
          </MemoryRouter>
        </DataSourceProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('CAPA 闭环证据')
    expect(screen.getByText('加载中…')).toBeInTheDocument()
  })
})

describe('CAPA continuation URLs', () => {
  it('restores an explicit study and gap intersection', async () => {
    installApi()
    renderBoard('/capa/evidence?studyId=SYN-STUDY-001&gap=missing_root_cause&gap=missing_effectiveness')
    expect(await screen.findByTestId('capa-evidence-filter-context')).toHaveTextContent(
      'SYN-STUDY-001 · 就绪 missing_root_cause,missing_effectiveness',
    )
    expect(screen.getByTestId('capa-evidence-gap-missing_effectiveness')).toBeChecked()
  })

  it.each([
    'studyId=ALL',
    'studyId=REAL-STUDY',
    'studyId=SYN-%FF',
    'studyId=SYN-A&studyId=SYN-A',
    'readiness=missing_root_cause&gap=missing_effectiveness',
    'gap=missing_effectiveness&gap=missing_effectiveness',
    'gap=close_allowed',
    'readiness=bad',
    'unrecognized=1',
  ])('rejects %s before requesting data', (search) => {
    installApi()
    renderBoard('/capa/evidence?' + search)
    expect(screen.getByRole('alert')).toHaveTextContent('续审链接无效')
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.queryByTestId('capa-evidence-items')).not.toBeInTheDocument()
  })
})
