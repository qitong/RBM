import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AuditTrail, { type AuditTrailProps } from '../components/AuditTrail'
import {
  COMBINED_AUDIT_WATERMARK,
  CTQ_EMPTY_NOTICE,
  NON_PART11_NOTICE,
  type CombinedAuditData,
  type CombinedAuditEvent,
} from '../api/hooks'

const MOCK_EVENTS: CombinedAuditEvent[] = [
  {
    eventId: 'EV-0002',
    sourceStore: 'ctq',
    sourceStoreLabel: 'CtQ 监测计划',
    rawEventType: 'approve',
    action: 'approve',
    timestamp: '2026-12-20T10:15:00+00:00',
    studyId: 'SYN-FICTION-MIST-001',
    entityId: 'MP-0001',
    versionId: 'MP-0001',
    actorName: '审阅员-合成甲',
    actorRole: 'ctq_reviewer',
    description: '人工批准草稿 DR-0001，生成监测计划版本 MP-0001。',
    before: { draftId: 'DR-0001', approvalStatus: 'unapproved', previousVersionId: null },
    after: { versionId: 'MP-0001', approvalStatus: 'approved', sourceHash: 'hash-ctq-001' },
    configVersion: null,
    inputBatchHash: null,
    sourceHash: 'hash-ctq-001',
    details: { draftId: 'DR-0001', versionId: 'MP-0001', sourceHash: 'hash-ctq-001' },
  },
  {
    eventId: 'AUD-0005',
    sourceStore: 'rbqm',
    sourceStoreLabel: 'RBQM 风险库',
    rawEventType: 'RISK_DETECTED',
    action: 'RISK_DETECTED',
    timestamp: '2026-11-18T03:00:00Z',
    studyId: 'SYN-FICTION-MIST-001',
    entityId: 'RSK-KRI-01',
    versionId: null,
    actorName: '合成规则引擎',
    actorRole: 'system',
    description: '合成逾期签署比例达到绑定行动界限。',
    before: {},
    after: { status: 'Detected', metricValue: 9 },
    configVersion: 'v1',
    inputBatchHash: 'batch-hash-001',
    sourceHash: null,
    details: { riskId: 'RSK-KRI-01', toStatus: 'Detected', configVersion: 'v1', inputBatchHash: 'batch-hash-001' },
  },
  {
    eventId: 'AUD-0001',
    sourceStore: 'rbqm',
    sourceStoreLabel: 'RBQM 风险库',
    rawEventType: 'THRESHOLD_SET',
    action: 'UPDATE_THRESHOLD',
    timestamp: '2026-11-01T00:00:00Z',
    studyId: 'SYN-STUDY-001',
    entityId: 'v1',
    versionId: null,
    actorName: '合成质量员甲',
    actorRole: 'rbqm_lead',
    description: '批准合成阈值版本 v1，含中心级 KRI 与研究级 QTL。',
    before: {},
    after: { configVersion: 'v1' },
    configVersion: 'v1',
    inputBatchHash: 'batch-hash-001',
    sourceHash: null,
    details: { configVersion: 'v1', inputBatchHash: 'batch-hash-001' },
  },
]

function makeCombinedData(events: CombinedAuditEvent[], opts?: { ctqEmpty?: boolean }): CombinedAuditData {
  const rbqmCount = events.filter((e) => e.sourceStore === 'rbqm').length
  const ctqCount = events.filter((e) => e.sourceStore === 'ctq').length
  const ctqEmpty = opts?.ctqEmpty ?? ctqCount === 0
  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    writesBack: false,
    physicalSeparationMaintained: true,
    part11Certified: false,
    aiSummaryDisabled: true,
    watermark: COMBINED_AUDIT_WATERMARK,
    disclaimer: '合成研究验证数据，非真实临床试验监查证据',
    nonPart11Notice: NON_PART11_NOTICE,
    filters: { studyId: null, sourceStore: 'all', action: null, entityId: null },
    availableStudies: ['SYN-FICTION-MIST-001', 'SYN-STUDY-001'],
    stores: {
      rbqm: {
        sourceStore: 'rbqm',
        label: 'RBQM 风险库',
        storageKind: 'in_memory_synthetic_store',
        eventCount: rbqmCount,
        totalStoreEvents: rbqmCount,
      },
      ctq: {
        sourceStore: 'ctq',
        label: 'CtQ 监测计划',
        storageKind: 'local_persisted_plan_json',
        eventCount: ctqCount,
        totalStoreEvents: ctqEmpty ? 0 : ctqCount,
        storeStatus: ctqEmpty ? 'missing_file' : 'ok',
        empty: ctqEmpty,
      },
    },
    totalCount: events.length,
    rbqmEventCount: rbqmCount,
    ctqEventCount: ctqCount,
    ctqStoreEmpty: ctqEmpty,
    ctqEmptyNotice: ctqEmpty ? CTQ_EMPTY_NOTICE : null,
    events,
  }
}

function envelope(data: CombinedAuditData) {
  return new Response(
    JSON.stringify({
      ok: true,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
      disclaimer: data.disclaimer,
      configVersion: 'v1',
      inputBatchHash: 'batch-hash-001',
      fallbackActive: false,
      data,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function setup(props?: AuditTrailProps) {
  const c = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={c}>
      <MemoryRouter>
        <AuditTrail
          onJsonExported={props?.onJsonExported}
          onMarkdownExported={props?.onMarkdownExported}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('AuditTrail (dual-store combined)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('shows loading state', () => {
    ;(fetch as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => {}))
    setup()
    expect(screen.getByText(/加载中/)).toBeInTheDocument()
  })

  it('shows error state on fetch failure and does not fall back offline', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'))
    vi.stubGlobal('fetch', fetchMock)
    setup()
    await waitFor(() => expect(screen.getByText(/无法加载审计日志/)).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('renders dual-store badges, counts, non-Part-11 notice, and removes legacy CSV export', async () => {
    ;(fetch as ReturnType<typeof vi.fn>).mockResolvedValue(envelope(makeCombinedData(MOCK_EVENTS)))
    const { container } = setup()
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    expect(screen.getByText(NON_PART11_NOTICE)).toBeInTheDocument()
    expect(within(container.querySelector('[data-audit-kpi="rbqm"]')!).getByText('2')).toBeInTheDocument()
    expect(within(container.querySelector('[data-audit-kpi="ctq"]')!).getByText('1')).toBeInTheDocument()
    expect(container.querySelector('[data-source-store="rbqm"]')).toBeTruthy()
    expect(container.querySelector('[data-source-store="ctq"]')).toBeTruthy()
    expect(screen.getByText('MP-0001')).toBeInTheDocument()
    expect(screen.getByText('RSK-KRI-01')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /导出 JSON 归档/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /导出 Markdown 归档/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /导出 CSV/ })).not.toBeInTheDocument()
  })

  it('shows explicit CtQ empty state when ctqEventCount is 0 without fabricating events', async () => {
    const rbqmOnly = MOCK_EVENTS.filter((e) => e.sourceStore === 'rbqm')
    ;(fetch as ReturnType<typeof vi.fn>).mockResolvedValue(envelope(makeCombinedData(rbqmOnly, { ctqEmpty: true })))
    const { container } = setup()
    await waitFor(() => expect(screen.getByText('AUD-0005')).toBeInTheDocument())

    expect(within(container.querySelector('[data-audit-kpi="ctq"]')!).getByText('0')).toBeInTheDocument()
    expect(container.querySelector('[data-ctq-empty-notice="true"]')).toHaveTextContent(CTQ_EMPTY_NOTICE)
    expect(container.querySelector('[data-source-store="ctq"]')).toBeNull()
  })

  it('expands row to show before, after, details, and provenance hashes', async () => {
    ;(fetch as ReturnType<typeof vi.fn>).mockResolvedValue(envelope(makeCombinedData(MOCK_EVENTS)))
    const { container } = setup()
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    fireEvent.click(screen.getByText('EV-0002'))
    const panel = await waitFor(() => {
      const el = container.querySelector('[data-audit-details="EV-0002"]')
      expect(el).toBeTruthy()
      return el as HTMLElement
    })
    expect(panel).toHaveTextContent('hash-ctq-001')
    expect(panel).toHaveTextContent('DR-0001')
    expect(panel).toHaveTextContent('before')
    expect(panel).toHaveTextContent('after')
    expect(panel).toHaveTextContent('details')
  })

  it('passes studyId, sourceStore, action, and entityId filters to backend query and filters by keyword', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('sourceStore=ctq')) {
        return envelope(makeCombinedData(MOCK_EVENTS.filter((e) => e.sourceStore === 'ctq'), { ctqEmpty: false }))
      }
      return envelope(makeCombinedData(MOCK_EVENTS))
    })
    vi.stubGlobal('fetch', fetchMock)
    setup()
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('来源存储'), { target: { value: 'ctq' } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/rbqm/audit/combined?sourceStore=ctq',
      expect.anything(),
    ))

    fireEvent.change(screen.getByLabelText('搜索日志'), { target: { value: 'NOMATCH_XXXXXX' } })
    await waitFor(() => expect(screen.getByText(/未找到匹配的审计记录/)).toBeInTheDocument())
  })

  it('downloads backend JSON and Markdown archives and fails loudly without creating empty files', async () => {
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:combined-audit')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const data = makeCombinedData(MOCK_EVENTS)
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.startsWith('/api/rbqm/audit/combined')) {
        return envelope(data)
      }
      if (url.startsWith('/api/rbqm/audit/export.json')) {
        return new Response(
          JSON.stringify({
            ok: true,
            format: 'json',
            filename: 'rbm-synthetic-combined-audit-ALL-all.json',
            contentType: 'application/json; charset=utf-8',
            exportedAt: '2026-12-26T14:00:00Z',
            fallbackActive: false,
            ...data,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.startsWith('/api/rbqm/audit/export.md')) {
        return new Response(
          JSON.stringify({ ok: false, code: 'EXPORT_UNAVAILABLE', message: '归档通道暂不可用' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    setup()
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /导出 JSON 归档/ }))
    await waitFor(() => expect(screen.getByText(/已导出 JSON 归档/)).toBeInTheDocument())
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)

    // Markdown fails -> explicit alert, NO second createObjectURL (no empty file created)
    fireEvent.click(screen.getByRole('button', { name: /导出 Markdown 归档/ }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('EXPORT_UNAVAILABLE'))
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
    clickSpy.mockRestore()
  })

  it('clears stale audit rows immediately when switching filters and shows explicit error state (never empty state) on filter failure', async () => {
    const ctqDeferred = deferred<Response>()
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('studyId=SYN-STUDY-001')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: false, code: 'CTQ_STORE_CORRUPTED', message: 'CtQ 监测计划存储文件 JSON 损坏' }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          ),
        )
      }
      if (url.includes('sourceStore=ctq')) return ctqDeferred.promise
      return Promise.resolve(envelope(makeCombinedData(MOCK_EVENTS)))
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container } = setup()
    await waitFor(() => expect(screen.getByText('AUD-0001')).toBeInTheDocument())
    expect(screen.getByText('EV-0002')).toBeInTheDocument()

    // Switch filter while new request is still pending -> stale rows & KPIs MUST disappear immediately
    fireEvent.change(screen.getByLabelText('来源存储'), { target: { value: 'ctq' } })
    await waitFor(() => expect(container.querySelector('[data-audit-loading="true"]')).toBeTruthy())
    expect(screen.queryByText('AUD-0001')).not.toBeInTheDocument()
    expect(screen.queryByText('EV-0002')).not.toBeInTheDocument()
    expect(container.querySelector('[data-audit-kpi="total"]')).toBeNull()

    // Resolve the ctq request -> only ctq row appears
    ctqDeferred.resolve(envelope(makeCombinedData(MOCK_EVENTS.filter((e) => e.sourceStore === 'ctq'), { ctqEmpty: false })))
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())
    expect(screen.queryByText('AUD-0001')).not.toBeInTheDocument()

    // Switch filter to a failing request (e.g. corrupted CtQ store 422) -> explicit error state, NO stale rows, NO empty state
    fireEvent.change(screen.getByLabelText('研究号筛选'), { target: { value: 'SYN-STUDY-001' } })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('CTQ_STORE_CORRUPTED'))
    expect(screen.queryByText('EV-0002')).not.toBeInTheDocument()
    expect(screen.queryByText(/未找到匹配的审计记录/)).not.toBeInTheDocument()
    expect(container.querySelector('[data-audit-error-placeholder="true"]')).toBeTruthy()
  })

  it('discards stale export responses on filter change, newer export supersession, and unmount', async () => {
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:combined-race')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const firstJsonDeferred = deferred<Response>()
    const staleMdFailureDeferred = deferred<Response>()
    const newerMdDeferred = deferred<Response>()
    const unmountJsonDeferred = deferred<Response>()

    let jsonCall = 0
    let mdCall = 0
    const dataAll = makeCombinedData(MOCK_EVENTS)
    const dataCtq = makeCombinedData(MOCK_EVENTS.filter((e) => e.sourceStore === 'ctq'), { ctqEmpty: false })

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('/api/rbqm/audit/combined')) {
        return Promise.resolve(envelope(url.includes('sourceStore=ctq') ? dataCtq : dataAll))
      }
      if (url.startsWith('/api/rbqm/audit/export.json')) {
        jsonCall += 1
        if (jsonCall === 1) return firstJsonDeferred.promise
        return unmountJsonDeferred.promise
      }
      if (url.startsWith('/api/rbqm/audit/export.md')) {
        mdCall += 1
        if (mdCall === 1) return staleMdFailureDeferred.promise
        return newerMdDeferred.promise
      }
      return Promise.resolve(new Response('not found', { status: 404 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const onJson = vi.fn<NonNullable<AuditTrailProps['onJsonExported']>>()
    const onMd = vi.fn<NonNullable<AuditTrailProps['onMarkdownExported']>>()
    const view = setup({ onJsonExported: onJson, onMarkdownExported: onMd })
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    // Case 1: Start JSON export, change filter before it resolves -> late resolution must be silently discarded
    fireEvent.click(screen.getByRole('button', { name: /导出 JSON 归档/ }))
    await waitFor(() => expect(jsonCall).toBe(1))
    fireEvent.change(screen.getByLabelText('来源存储'), { target: { value: 'ctq' } })
    await waitFor(() => expect(screen.getByText('EV-0002')).toBeInTheDocument())

    firstJsonDeferred.resolve(new Response(
      JSON.stringify({
        ok: true,
        format: 'json',
        filename: 'rbm-synthetic-combined-audit-ALL-all.json',
        contentType: 'application/json; charset=utf-8',
        exportedAt: '2026-12-26T14:00:00Z',
        fallbackActive: false,
        ...dataAll,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 20))
    expect(createUrlSpy).toHaveBeenCalledTimes(0)
    expect(onJson).toHaveBeenCalledTimes(0)
    expect(screen.queryByText(/已导出 JSON 归档/)).not.toBeInTheDocument()

    // Case 2: Start Markdown export #1 (will reject later), then supersede by changing filter & starting Markdown export #2
    fireEvent.click(screen.getByRole('button', { name: /导出 Markdown 归档/ }))
    await waitFor(() => expect(mdCall).toBe(1))
    fireEvent.change(screen.getByLabelText('来源存储'), { target: { value: 'all' } })
    await waitFor(() => expect(screen.getByText('AUD-0001')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /导出 Markdown 归档/ }))
    await waitFor(() => expect(mdCall).toBe(2))

    newerMdDeferred.resolve(new Response(
      `# ${COMBINED_AUDIT_WATERMARK}\n\n- totalCount: 3\n`,
      {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="rbm-synthetic-combined-audit-ALL-all.md"',
        },
      },
    ))
    await waitFor(() => expect(screen.getByText(/已导出 Markdown 归档/)).toBeInTheDocument())
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(onMd).toHaveBeenCalledTimes(1)

    // Now late failure of stale Markdown export #1 arrives -> must NOT show alert or overwrite success state
    staleMdFailureDeferred.reject(new Error('late stale failure'))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(/已导出 Markdown 归档/)).toBeInTheDocument()

    // Case 3: Start JSON export #2, unmount component before it resolves -> late resolution must NOT download
    fireEvent.click(screen.getByRole('button', { name: /导出 JSON 归档/ }))
    await waitFor(() => expect(jsonCall).toBe(2))
    view.unmount()

    unmountJsonDeferred.resolve(new Response(
      JSON.stringify({
        ok: true,
        format: 'json',
        filename: 'rbm-synthetic-combined-audit-ALL-all.json',
        contentType: 'application/json; charset=utf-8',
        exportedAt: '2026-12-26T14:05:00Z',
        fallbackActive: false,
        ...dataAll,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ))
    await new Promise((r) => setTimeout(r, 20))
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(onJson).toHaveBeenCalledTimes(0)

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
    clickSpy.mockRestore()
  })
})
