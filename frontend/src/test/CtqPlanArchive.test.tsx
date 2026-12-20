import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CtqPlanArchive from '../ctq/CtqPlanArchive'
import { CTQ_PLAN_ARCHIVE_WATERMARK } from '../ctq/planArchive'
import { ThresholdProvider, useThresholds } from '../context/ThresholdContext'

const EXPORTED_AT = '2026-12-17T02:00:00Z'
const APPROVED_AT = '2026-12-17T01:00:00+00:00'

const VERSIONS = [
  { versionId: 'MP-0001', status: 'superseded', approvalStatus: 'approved', studyCode: 'SYN-FICTION-MIST-001' },
  { versionId: 'MP-0002', status: 'approved', approvalStatus: 'approved', studyCode: 'SYN-FICTION-MIST-001' },
]

function archiveDocument(versionId: string, lineageRole: 'current' | 'historical', action: number) {
  const markdown = [
    `# ${CTQ_PLAN_ARCHIVE_WATERMARK}`,
    '',
    '## 归档元数据',
    `- exportedAt: ${EXPORTED_AT}`,
    `- versionId: ${versionId}`,
    `- lineageRole: ${lineageRole}`,
    '- studyCode: SYN-FICTION-MIST-001',
    `- approvedBy: ${versionId === 'MP-0002' ? '审阅员-合成乙' : '审阅员-合成甲'}`,
    `- approvedAt: ${APPROVED_AT}`,
    '',
    '## 版本谱系',
    '- lineage: MP-0001 · historical · superseded · 审阅员-合成甲 · 2026-12-17T00:00:00+00:00',
    '- lineage: MP-0002 · current · approved · 审阅员-合成乙 · 2026-12-17T01:00:00+00:00',
    '',
    '## 候选采纳与驳回',
    '- decision: KRI-01 · adopted · 采纳 · unit 百分比 · warning 4 · action 9 · appliesToSdPreset false · 不写入 SD 预设',
    '- decision: KRI-02 · adopted · 采纳 · unit % · warning 10 · action 20 · appliesToSdPreset false · 不写入 SD 预设',
    '- decision: KRI-04 · adopted · 采纳 · unit SD · warning 2 · action ' + String(action) + ' · appliesToSdPreset true · 写入 SD 预设',
    '- decision: CD-01 · rejected · 驳回 · unit null · warning null · action null · appliesToSdPreset false · 不写入 SD 预设',
    '',
    '## 审批事件轨迹',
    `- event: EV-${versionId === 'MP-0002' ? '0004' : '0002'} · approve · ${APPROVED_AT} · 审阅员-合成乙 · versionId ${versionId} · draftId DR-0002 · previousVersionId ${versionId === 'MP-0002' ? 'MP-0001' : 'null'} · fromVersionId null · toVersionId null · activeVersionId null · reason null`,
    '',
  ].join('\n')
  return {
    ok: true,
    isSynthetic: true,
    synArtifact: 'SYN-*',
    dataSourceMode: 'synthetic',
    readOnly: true,
    writesBack: false,
    fallbackActive: false,
    watermark: CTQ_PLAN_ARCHIVE_WATERMARK,
    disclaimer: '合成研究验证数据，非真实临床试验监查证据',
    format: 'json',
    filename: `ctq-plan-${versionId}.json`,
    contentType: 'application/json; charset=utf-8',
    exportedAt: EXPORTED_AT,
    versionId,
    lineageRole,
    status: lineageRole === 'current' ? 'approved' : 'superseded',
    approvalStatus: 'approved',
    studyCode: 'SYN-FICTION-MIST-001',
    studyTitle: '虚构紫雾叶茶对办公打哈欠次数的影响（非真实临床试验）',
    approvedBy: versionId === 'MP-0002' ? '审阅员-合成乙' : '审阅员-合成甲',
    approvedAt: APPROVED_AT,
    previousVersionId: versionId === 'MP-0002' ? 'MP-0001' : null,
    activeVersionId: 'MP-0002',
    sourceDraftId: 'DR-0002',
    sourceHash: 'abc123',
    lineage: [
      {
        versionId: 'MP-0001',
        status: 'superseded',
        lineageRole: 'historical',
        approvalStatus: 'approved',
        approvedBy: '审阅员-合成甲',
        approvedAt: '2026-12-17T00:00:00+00:00',
        previousVersionId: null,
      },
      {
        versionId: 'MP-0002',
        status: 'approved',
        lineageRole: 'current',
        approvalStatus: 'approved',
        approvedBy: '审阅员-合成乙',
        approvedAt: APPROVED_AT,
        previousVersionId: 'MP-0001',
      },
    ],
    decisions: [
      decision('KRI-01', 'adopted', '采纳', '百分比', 4, 9, false, '不写入 SD 预设'),
      decision('KRI-02', 'adopted', '采纳', '%', 10, 20, false, '不写入 SD 预设'),
      decision('KRI-04', 'adopted', '采纳', 'SD', 2, action, true, '写入 SD 预设'),
      decision('CD-01', 'rejected', '驳回', null, null, null, false, '不写入 SD 预设'),
    ],
    approvalEvents: [
      {
        eventId: versionId === 'MP-0002' ? 'EV-0004' : 'EV-0002',
        type: 'approve',
        at: APPROVED_AT,
        operator: '审阅员-合成乙',
        studyCode: 'SYN-FICTION-MIST-001',
        draftId: 'DR-0002',
        versionId,
        previousVersionId: versionId === 'MP-0002' ? 'MP-0001' : null,
        fromVersionId: null,
        toVersionId: null,
        activeVersionId: null,
        reason: null,
        sourceHash: 'abc123',
      },
    ],
    markdown,
  }
}

function decision(
  candidateId: string,
  kind: 'adopted' | 'rejected',
  label: '采纳' | '驳回',
  unit: string | null,
  warning: number | null,
  action: number | null,
  preset: boolean,
  presetLabel: '写入 SD 预设' | '不写入 SD 预设',
) {
  return {
    candidateId,
    decision: kind,
    decisionLabel: label,
    kind: candidateId.startsWith('CD') ? 'critical_data' : 'kri',
    title: candidateId,
    unit,
    warningThreshold: warning,
    actionThreshold: action,
    monitoringMethod: kind === 'adopted' ? 'CENTRAL_REVIEW' : null,
    appliesToSdPreset: preset,
    sdPresetLabel: presetLabel,
    quote: '虚构摘录',
    line: 1,
    rbmCategoryId: candidateId === 'KRI-04' ? 'SAFETY REPORTING' : 'INFORMED CONSENT',
  }
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }))
}

function setup(versions = VERSIONS) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <CtqPlanArchive versions={versions} />
    </QueryClientProvider>,
  )
}

describe('CtqPlanArchive', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    if (typeof window.print !== 'function') {
      Object.defineProperty(window, 'print', { configurable: true, writable: true, value: () => {} })
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('says there is nothing to archive when no approved version exists', () => {
    setup([])
    expect(screen.getByRole('heading', { level: 2, name: '已批准监测计划归档' })).toBeInTheDocument()
    expect(screen.getByText('尚无已批准版本可归档')).toBeInTheDocument()
  })

  it('downloads JSON and Markdown from the same document and prints that markdown', async () => {
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob)
      return 'blob:ctq-archive'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {})
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/ctq/versions/MP-0002/export')) return jsonResponse(archiveDocument('MP-0002', 'current', 4))
      if (url.includes('/api/ctq/versions/MP-0001/export')) return jsonResponse(archiveDocument('MP-0001', 'historical', 3))
      return jsonResponse({ ok: false, code: 'UNEXPECTED' }, 500)
    })
    setup()
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON MP-0002' }))
    await waitFor(() => expect(blobs).toHaveLength(1))
    const downloaded = JSON.parse(await blobs[0].text())
    expect(downloaded.exportedAt).toBe(EXPORTED_AT)
    expect(downloaded.decisions.find((item: { candidateId: string }) => item.candidateId === 'KRI-01').unit).toBe('百分比')
    expect(downloaded.decisions.find((item: { candidateId: string }) => item.candidateId === 'KRI-02').unit).toBe('%')
    expect(downloaded.decisions.find((item: { candidateId: string }) => item.candidateId === 'KRI-04').appliesToSdPreset).toBe(true)
    expect(downloaded.decisions.find((item: { candidateId: string }) => item.candidateId === 'CD-01').decision).toBe('rejected')
    expect(downloaded.markdown).toContain('unit SD')
    expect(downloaded.markdown).toContain('写入 SD 预设')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('format=json')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('studyCode=SYN-FICTION-MIST-001')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).not.toContain('%')

    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown MP-0002' }))
    await waitFor(() => expect(blobs).toHaveLength(2))
    expect(await blobs[1].text()).toBe(downloaded.markdown)

    fireEvent.click(screen.getByRole('button', { name: '只读打印 MP-0002' }))
    const sheet = await screen.findByLabelText('只读 CtQ 监测计划打印视图')
    expect(sheet).toHaveAttribute('data-exported-at', EXPORTED_AT)
    expect(sheet).toHaveAttribute('data-version-id', 'MP-0002')
    expect(sheet).toHaveAttribute('data-lineage-role', 'current')
    expect(sheet.querySelector('pre')?.textContent).toBe(downloaded.markdown)
    expect(sheet).toHaveTextContent('KRI-01 · 采纳 · 单位 百分比')
    expect(sheet).toHaveTextContent('KRI-02 · 采纳 · 单位 %')
    expect(sheet).toHaveTextContent('KRI-04 · 采纳 · 单位 SD')
    expect(sheet).toHaveTextContent('写入 SD 预设')
    expect(sheet).toHaveTextContent('CD-01 · 驳回')
    expect(sheet).toHaveTextContent('不写入 SD 预设')
    expect(sheet).toHaveTextContent('谱系 MP-0001 · historical')
    expect(sheet).toHaveTextContent('谱系 MP-0002 · current')
    expect(sheet).toHaveTextContent(`事件 EV-0004 · approve · ${APPROVED_AT}`)
    expect(sheet).toHaveTextContent(`UTC 导出时间 ${EXPORTED_AT}`)
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1))
    expect(document.body.getAttribute('data-ctq-print')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '只读打印 MP-0001' }))
    const historical = await screen.findByLabelText('只读 CtQ 监测计划打印视图')
    expect(historical).toHaveAttribute('data-version-id', 'MP-0001')
    expect(historical).toHaveAttribute('data-lineage-role', 'historical')
    expect(historical).toHaveTextContent('行动 3')
    const decisionRows = within(historical).getAllByText((_, node) => {
      const text = node?.textContent ?? ''
      return node?.nodeName === 'P' && text.includes('KRI-04') && text.includes('单位 SD')
    })
    expect(decisionRows.length).toBeGreaterThanOrEqual(1)
  })

  it('fails closed on HTTP 422 and does not download a file', async () => {
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL')
    vi.mocked(fetch).mockImplementation(() => jsonResponse({
      ok: false,
      code: 'DRAFT_NOT_EXPORTABLE',
      message: '未批准草稿不能归档导出，已拒绝请求。',
    }, 422))
    setup([{ versionId: 'MP-0002', status: 'approved', approvalStatus: 'approved', studyCode: 'SYN-FICTION-MIST-001' }])
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON MP-0002' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('DRAFT_NOT_EXPORTABLE')
    expect(createObjectUrl).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('只读 CtQ 监测计划打印视图')).not.toBeInTheDocument()
  })

  it('does not download when the archive contract does not match the page', async () => {
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL')
    const broken = archiveDocument('MP-0002', 'current', 4)
    broken.studyCode = 'REAL-001'
    vi.mocked(fetch).mockImplementation(() => jsonResponse(broken))
    setup()
    fireEvent.click(screen.getByRole('button', { name: '只读打印 MP-0002' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('ctq archive contract mismatch')
    expect(createObjectUrl).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('只读 CtQ 监测计划打印视图')).not.toBeInTheDocument()
  })
})

function ThresholdProbe() {
  const { categories, globalWarning, globalAction } = useThresholds()
  return <pre data-testid="threshold-snapshot">{JSON.stringify({ categories, globalWarning, globalAction })}</pre>
}

describe('Ctq plan archive leaves ThresholdContext unchanged', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })

  it('keeps resolved thresholds and does not write local storage or the RBQM store', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const methods: string[] = []
    const exportGates: Array<(response: Response) => void> = []
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      methods.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/export')) {
        return new Promise<Response>((resolve) => { exportGates.push(resolve) })
      }
      if (url.includes('/api/ctq/active')) {
        return jsonResponse({
          ok: true,
          dataSourceMode: 'synthetic',
          disclaimer: '合成研究验证数据，非真实临床试验监查证据',
          active: {
            versionId: 'MP-0002',
            status: 'approved',
            approvalStatus: 'approved',
            studyCode: 'SYN-FICTION-MIST-001',
            studyTitle: '虚构研究',
            sourceHash: 'abc123',
            sourceDraftId: 'DR-0002',
            approvedBy: '审阅员-合成乙',
            approvedAt: APPROVED_AT,
            previousVersionId: 'MP-0001',
            rules: [],
            legacyThresholdMap: [{
              rbmCategoryId: 'SAFETY REPORTING',
              warningThreshold: 2,
              actionThreshold: 4,
              monitoringMethod: 'CENTRAL_REVIEW',
              candidateId: 'KRI-04',
              unit: 'SD',
              source: 'approved_kri',
            }],
            studyQtls: [],
          },
          riskFieldMap: [],
          readEntry: { appliesTo: [], doesNotOverwrite: [] },
        })
      }
      return jsonResponse({ ok: false }, 500)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ThresholdProvider>
          <ThresholdProbe />
          <CtqPlanArchive versions={[VERSIONS[1]]} />
        </ThresholdProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('threshold-snapshot').textContent).toContain('"presetFromPlan":true'))
    const before = screen.getByTestId('threshold-snapshot').textContent
    expect(before).toContain('"id":"SAFETY REPORTING"')
    expect(before).toContain('"warningThreshold":2')
    expect(before).toContain('"actionThreshold":4')
    const printButton = () => screen.getByRole('button', { name: '只读打印 MP-0002' })
    const archiveResponse = () => new Response(JSON.stringify(archiveDocument('MP-0002', 'current', 4)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    fireEvent.click(screen.getByRole('button', { name: '导出 JSON MP-0002' }))
    await waitFor(() => expect(exportGates).toHaveLength(1))
    exportGates[0](archiveResponse())
    await waitFor(() => expect(printButton()).toBeEnabled())
    fireEvent.click(printButton())
    await waitFor(() => expect(exportGates).toHaveLength(2))
    exportGates[1](archiveResponse())
    await screen.findByLabelText('只读 CtQ 监测计划打印视图')
    expect(screen.getByTestId('threshold-snapshot').textContent).toBe(before)
    expect(setItem).not.toHaveBeenCalled()
    expect(methods.every((item) => item.startsWith('GET '))).toBe(true)
    expect(methods.some((item) => item.includes('/api/rbqm'))).toBe(false)
    setItem.mockRestore()
  })
})

describe('CtqPlanArchive version trace', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens the requested historical approved version and does not substitute the current one', async () => {
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/ctq/versions/MP-0001/export')) return jsonResponse(archiveDocument('MP-0001', 'historical', 3))
      if (url.includes('/api/ctq/versions/MP-0002/export')) return jsonResponse(archiveDocument('MP-0002', 'current', 4))
      return jsonResponse({ ok: false }, 500)
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CtqPlanArchive
          versions={VERSIONS}
          trace={{ status: 'ok', versionId: 'MP-0001', studyCode: 'SYN-FICTION-MIST-001' }}
        />
      </QueryClientProvider>,
    )
    const trace = await screen.findByRole('region', { name: 'CtQ 已批准版本只读追溯' })
    await waitFor(() => expect(trace).toHaveAttribute('data-ctq-trace', 'ok'))
    expect(trace).toHaveAttribute('data-version-id', 'MP-0001')
    expect(trace).toHaveAttribute('data-study-code', 'SYN-FICTION-MIST-001')
    expect(trace).toHaveAttribute('data-lineage-role', 'historical')
    expect(trace).toHaveTextContent('历史已批准')
    expect(trace).toHaveTextContent('行动 3')
    expect(trace).not.toHaveTextContent('版本 MP-0002')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/api/ctq/versions/MP-0001/export')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('studyCode=SYN-FICTION-MIST-001')
  })

  it('rejects a study mismatch and does not open the default archive', async () => {
    vi.mocked(fetch).mockImplementation(() => jsonResponse(archiveDocument('MP-0002', 'current', 4)))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CtqPlanArchive
          versions={VERSIONS}
          trace={{ status: 'ok', versionId: 'MP-0001', studyCode: 'SYN-STUDY-001' }}
        />
      </QueryClientProvider>,
    )
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-ctq-trace-error', 'true')
    expect(alert).toHaveTextContent('没有改用默认研究或默认版本')
    expect(screen.queryByText(/版本 MP-0002/)).not.toBeInTheDocument()
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })

  it('shows a reject message for a malformed deep link and does not fetch another version', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <CtqPlanArchive
          versions={VERSIONS}
          trace={{ status: 'reject', message: '版本追溯查询格式非法，已拒绝请求。没有改用默认研究或默认版本。' }}
        />
      </QueryClientProvider>,
    )
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('没有改用默认研究或默认版本')
    expect(vi.mocked(fetch)).not.toHaveBeenCalled()
  })
})
