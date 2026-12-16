import { useState, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '../api/client'
import {
  assertLiteralExportFormat,
  fetchReviewSummaryMarkdown,
  renderReviewSummaryMarkdown,
} from '../api/hooks'
import offlineSnapshot from '../../public/api/rbqm-offline.json'
import ReviewSummaryBoard from '../components/ReviewSummaryBoard'
import ReviewPack from '../components/ReviewPack'
import {
  REVIEW_SUMMARY_BANNER_TEXT,
  REVIEW_SUMMARY_WATERMARK,
  buildReviewListPath,
  evaluateReviewSummaryStatic,
  filterReviewSummaryItems,
  isReviewGapChecklistExportPackage,
  isReviewSummaryData,
  useReviewList,
  type ReviewGapChecklistExportPackage,
  type ReviewListFilters,
  type ReviewSummaryData,
  type ReviewSummaryItem,
} from '../api/hooks'

const OFFLINE_DATASETS = offlineSnapshot.datasets as unknown as Record<string, unknown>

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function makeEnvelope(data: unknown) {
  return {
    ok: true,
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    disclaimer: '合成研究验证数据，非真实临床试验监查证据',
    configVersion: 'v1',
    inputBatchHash: 'syn-seed-42',
    fallbackActive: false,
    data,
  }
}

function summaryHttpResponse(studyId: string | null): Response {
  try {
    const data = evaluateReviewSummaryStatic(studyId)
    return new Response(JSON.stringify(makeEnvelope(data)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  } catch (err) {
    const bodyText =
      err instanceof Error && 'body' in err
        ? String((err as { body: string }).body)
        : JSON.stringify({ ok: false, code: 'INVALID_STUDY' })
    return new Response(bodyText, {
      status: 422,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

describe('ReviewSummaryBoard', () => {
  beforeEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        const parsed = new URL(raw, 'http://localhost')
        if (parsed.pathname === '/api/rbqm/review-summary') {
          const studies = parsed.searchParams.getAll('studyId')
          if (studies.length > 1) {
            return new Response(
              JSON.stringify({ ok: false, code: 'MULTIPLE_STUDY_FILTERS' }),
              { status: 422 },
            )
          }
          return summaryHttpResponse(
            parsed.searchParams.has('studyId') ? parsed.searchParams.get('studyId') : null,
          )
        }
        return new Response(JSON.stringify(makeEnvelope(null)), { status: 200 })
      }),
    )
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    vi.unstubAllGlobals()
  })

  it('keeps static offline evaluator 100% deep-equal to Python Store review-summary snapshot', () => {
    expect(evaluateReviewSummaryStatic(null)).toEqual(
      OFFLINE_DATASETS['/api/rbqm/review-summary'] as ReviewSummaryData,
    )
    for (const studyId of ['SYN-STUDY-001', 'SYN-FICTION-MIST-001', 'SYN-STUDY-002']) {
      expect(evaluateReviewSummaryStatic(studyId)).toEqual(
        OFFLINE_DATASETS[`/api/rbqm/review-summary?studyId=${studyId}`] as ReviewSummaryData,
      )
    }
  })

  it('renders banner, KPI counts, fixed 6-category gap distribution, objective site table, untraceable isolation, and study switching', async () => {
    const { container } = render(
      <Harness>
        <ReviewSummaryBoard />
      </Harness>,
    )

    const banner = screen.getByTestId('review-summary-synthetic-banner')
    expect(banner).toHaveTextContent(REVIEW_SUMMARY_BANNER_TEXT)
    expect(banner).toHaveTextContent(REVIEW_SUMMARY_WATERMARK)

    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '4',
      )
    })
    expect(screen.getByTestId('summary-card-completeEvidenceCount')).toHaveAttribute(
      'data-metric-value',
      '1',
    )
    expect(screen.getByTestId('summary-card-withEvidenceGapsCount')).toHaveAttribute(
      'data-metric-value',
      '3',
    )
    expect(screen.getByTestId('summary-card-untraceableThresholdCount')).toHaveAttribute(
      'data-metric-value',
      '2',
    )
    expect(screen.getByTestId('summary-card-unopenableCount')).toHaveAttribute(
      'data-metric-value',
      '3',
    )

    // Complete historical RSK-KRI-HIST is NOT in openGapChecklist; RSK-KRI-101 is ONLY in unopenableItems
    expect(container.querySelector('[data-gap-checklist-row="RSK-KRI-HIST"]')).toBeNull()
    expect(container.querySelector('[data-gap-checklist-row="RSK-KRI-101"]')).toBeNull()
    expect(container.querySelector('[data-gap-checklist-row="RSK-KRI-01"]')).toBeTruthy()
    expect(container.querySelector('[data-unopenable-item="RSK-KRI-101"]')).toHaveAttribute(
      'data-openable',
      'false',
    )

    // Untraceable entries must show 无法溯源 and never leak threshold numbers or units
    for (const untraceableId of ['RSK-KRI-MISSING', 'RSK-KRI-WRONG-STUDY']) {
      const row = container.querySelector(
        `[data-gap-checklist-row="${untraceableId}"]`,
      ) as HTMLElement
      expect(row).toHaveAttribute('data-traceable', 'false')
      expect(row).toHaveTextContent('无法溯源')
      expect(row.textContent).not.toContain('预警')
      expect(row.textContent).not.toContain('SD')
      expect(row.textContent).not.toContain('百分比')
    }

    // Forbidden tokens check across entire rendered summary board
    expect(container.textContent).not.toContain('未记录')
    expect(container.textContent).not.toContain('已确认')
    expect(container.textContent).not.toContain('已升级')
    expect(screen.getByRole('button', { name: '导出缺口清单 Markdown' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('已导出缺口清单 Markdown')

    // Switch to SYN-STUDY-001 and verify recomputation
    fireEvent.change(screen.getByLabelText('汇总研究范围'), {
      target: { value: 'SYN-STUDY-001' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '2',
      )
    })
    expect(screen.getByTestId('summary-card-completeEvidenceCount')).toHaveAttribute(
      'data-metric-value',
      '1',
    )
    expect(screen.getByTestId('summary-card-withEvidenceGapsCount')).toHaveAttribute(
      'data-metric-value',
      '1',
    )
    expect(screen.getByTestId('summary-card-unopenableCount')).toHaveAttribute(
      'data-metric-value',
      '3',
    )
    expect(container.querySelector('[data-gap-checklist-row="RSK-KRI-01"]')).toBeNull()
    expect(container.querySelector('[data-gap-checklist-row="RSK-KRI-MISSING"]')).toBeTruthy()

    // Switch to SYN-FICTION-MIST-001
    fireEvent.change(screen.getByLabelText('汇总研究范围'), {
      target: { value: 'SYN-FICTION-MIST-001' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '1',
      )
    })
    expect(screen.getByTestId('summary-card-unopenableCount')).toHaveAttribute(
      'data-metric-value',
      '0',
    )
    const mistRow = container.querySelector(
      '[data-gap-checklist-row="RSK-KRI-01"]',
    ) as HTMLElement
    expect(mistRow).toHaveTextContent('版本 v-mist-1（预警 4 / 行动 9 百分比）')
  })

  it('penetrates from open gap checklist directly into 4-column single review pack and exports checklist JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        const parsed = new URL(raw, 'http://localhost')
        const key = `${parsed.pathname}${parsed.search}`
        if (key in OFFLINE_DATASETS) {
          return new Response(JSON.stringify(makeEnvelope(OFFLINE_DATASETS[key])), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (parsed.pathname === '/api/rbqm/reviews') {
          const rows = OFFLINE_DATASETS['/api/rbqm/reviews'] as Array<{
            studyId: string
            siteId: string | null
            hasEvidenceGap: boolean
            evidenceGapCodes: string[]
          }>
          const studies = parsed.searchParams.getAll('studyId')
          const site = parsed.searchParams.get('siteId')
          const gap = parsed.searchParams.get('hasEvidenceGap')
          const gapCode = parsed.searchParams.get('evidenceGapCode')
          const filtered = rows.filter((item) => {
            if (studies.length > 0 && !studies.includes(item.studyId)) return false
            if (site && item.siteId !== site) return false
            if (gap === 'true' && !item.hasEvidenceGap) return false
            if (gap === 'false' && item.hasEvidenceGap) return false
            if (gapCode && !item.evidenceGapCodes.includes(gapCode)) return false
            return true
          })
          return new Response(JSON.stringify(makeEnvelope(filtered)), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 })
      }),
    )

    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:gap-checklist')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    if (typeof HTMLElement.prototype.scrollIntoView !== 'function') {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
        configurable: true,
        writable: true,
        value: () => {},
      })
    }
    const scrollTargets: Element[] = []
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element) {
        scrollTargets.push(this)
      })
    const exported: Array<{ filename: string; payload: ReviewGapChecklistExportPackage }> = []

    render(
      <Harness>
        <ReviewPack onSummaryExported={(item) => exported.push(item)} />
      </Harness>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '4',
      )
    })

    // Detail section is NOT mounted before first penetration click
    expect(screen.queryByLabelText('复盘')).toBeNull()
    expect(scrollSpy).not.toHaveBeenCalled()

    // Gap category click syncs evidenceGapCode precisely -> excludes RSK-KRI-01 (which only has human-assessment gaps)
    fireEvent.click(screen.getByRole('button', { name: '按缺口筛选 历史阈值无法溯源' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code="HISTORICAL_THRESHOLD_UNTRACEABLE"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-WRONG-STUDY"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeNull()
    })

    // Clicking the same gap category button again clears the gap-code filter and restores RSK-KRI-01 & RSK-KRI-HIST
    fireEvent.click(screen.getByRole('button', { name: '按缺口筛选 历史阈值无法溯源' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeTruthy()
    })

    // First click-through penetration on RSK-KRI-01 mounts detail section AND scrolls it into view after load
    fireEvent.click(screen.getByRole('button', { name: '穿透核查 RSK-KRI-01' }))
    const detailPack = await waitFor(() => {
      const node = document.querySelector('[data-review-pack="RSK-KRI-01"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledTimes(1)
    })
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    expect(scrollTargets[0]).toBe(screen.getByLabelText('复盘'))
    expect(detailPack).toHaveTextContent('阈值版本 v-mist-1 · 单位 百分比 · 预警界限 4 · 行动界限 9')
    expect(within(detailPack).getByLabelText('系统规则触发事实')).toBeInTheDocument()
    expect(within(detailPack).getByLabelText('关联审计流转留痕')).toBeInTheDocument()
    expect(within(detailPack).getByLabelText('人工录入研判')).toBeInTheDocument()
    expect(within(detailPack).getByLabelText('证据缺口')).toBeInTheDocument()

    // Export ALL studies gap checklist JSON
    fireEvent.click(screen.getByRole('button', { name: '导出研究级证据缺口清单 JSON' }))
    await waitFor(() => expect(exported).toHaveLength(1))
    expect(exported[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.json')
    expect(exported[0].payload.isSynthetic).toBe(true)
    expect(exported[0].payload.readOnly).toBe(true)
    expect(exported[0].payload.autoInferenceDisabled).toBe(true)
    expect(exported[0].payload.siteScoringDisabled).toBe(true)
    expect(exported[0].payload.watermark).toBe(REVIEW_SUMMARY_WATERMARK)
    expect(exported[0].payload.studyFilter).toBeNull()
    expect(exported[0].payload.totals.openableCount).toBe(4)
    expect(exported[0].payload.openGapChecklist.map((i) => i.subjectId)).toEqual([
      'RSK-KRI-MISSING',
      'RSK-KRI-WRONG-STUDY',
      'RSK-KRI-01',
    ])
    expect(createUrlSpy).toHaveBeenCalledTimes(1)
    expect(revokeUrlSpy).toHaveBeenCalledTimes(1)

    // Switch study to SYN-STUDY-001 and export scoped checklist JSON
    fireEvent.change(screen.getByLabelText('汇总研究范围'), {
      target: { value: 'SYN-STUDY-001' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
        'data-metric-value',
        '2',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '导出研究级证据缺口清单 JSON' }))
    await waitFor(() => expect(exported).toHaveLength(2))
    expect(exported[1].filename).toBe('rbm-synthetic-review-gap-checklist-SYN-STUDY-001.json')
    expect(exported[1].payload.studyFilter).toBe('SYN-STUDY-001')
    expect(exported[1].payload.totals.withEvidenceGapsCount).toBe(1)

    scrollSpy.mockRestore()
    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
  })

  it('fails closed in default mode on network error, HTTP 500, HTTP 422, or tampered contract without silent static fallback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')))
    const first = render(
      <Harness>
        <ReviewSummaryBoard />
      </Harness>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('review-summary-error')).toBeInTheDocument()
    })
    expect(screen.getByTestId('review-summary-error')).toHaveTextContent(
      '未静默回退至本地静态数据',
    )
    expect(screen.queryByTestId('summary-card-openableCount')).not.toBeInTheDocument()
    expect(screen.queryByTestId('review-summary-offline-badge')).not.toBeInTheDocument()
    first.unmount()

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Internal Error', { status: 500 })),
    )
    const second = render(
      <Harness>
        <ReviewSummaryBoard />
      </Harness>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('review-summary-error')).toHaveTextContent('HTTP_500')
    })
    expect(screen.queryByTestId('summary-card-openableCount')).not.toBeInTheDocument()
    second.unmount()

    // Contract guard tests against tampered payloads
    const valid = evaluateReviewSummaryStatic(null)
    expect(isReviewSummaryData(valid)).toBe(true)
    expect(
      isReviewGapChecklistExportPackage({ ...valid, exportedAt: '2026-12-15T04:00:00Z' }),
    ).toBe(true)
    expect(isReviewSummaryData({ ...valid, siteScoringDisabled: false })).toBe(false)
    expect(isReviewSummaryData({ ...valid, autoInferenceDisabled: false })).toBe(false)
    expect(isReviewSummaryData({ ...valid, watermark: '篡改水印' })).toBe(false)
    expect(
      isReviewSummaryData({
        ...valid,
        openGapChecklist: valid.openGapChecklist.map((item) =>
          item.subjectId === 'RSK-KRI-MISSING' ? { ...item, unit: 'SD' } : item,
        ),
      }),
    ).toBe(false)
    expect(
      isReviewSummaryData({
        ...valid,
        siteBreakdown: valid.siteBreakdown.map((row, idx) =>
          idx === 0 ? ({ ...row, rank: 1 } as unknown as typeof row) : row,
        ),
      }),
    ).toBe(false)
  })

  it('activates explicit offline static mode only when VITE_RBQM_STATIC_FALLBACK=1 and keeps 422 fail-closed on bad studyId', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('github pages offline')))

    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:offline')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const exported: Array<{ filename: string; payload: ReviewGapChecklistExportPackage }> = []

    render(
      <Harness>
        <ReviewSummaryBoard onSummaryExported={(item) => exported.push(item)} />
      </Harness>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('review-summary-offline-badge')).toBeInTheDocument()
    })
    expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute(
      'data-metric-value',
      '4',
    )

    fireEvent.click(screen.getByRole('button', { name: '导出研究级证据缺口清单 JSON' }))
    await waitFor(() => expect(exported).toHaveLength(1))
    expect(exported[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.json')

    expect(() => evaluateReviewSummaryStatic('REAL-STUDY-01')).toThrow()
    expect(() => evaluateReviewSummaryStatic('SYN-UNKNOWN-999')).toThrow()

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
  })

  it('keeps precise evidenceGapCode filter sync consistent in VITE_RBQM_STATIC_FALLBACK=1 static offline mode', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url
        if (raw.includes('api/rbqm-offline.json')) {
          return new Response(JSON.stringify(offlineSnapshot), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        throw new Error('static hosting without FastAPI')
      }),
    )

    render(
      <Harness>
        <ReviewPack />
      </Harness>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('review-summary-offline-badge')).toBeInTheDocument()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
    })

    // Select HISTORICAL_THRESHOLD_UNTRACEABLE -> RSK-KRI-01 and RSK-KRI-HIST must be filtered out offline too
    fireEvent.click(screen.getByRole('button', { name: '按缺口筛选 历史阈值无法溯源' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code="HISTORICAL_THRESHOLD_UNTRACEABLE"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-WRONG-STUDY"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeNull()
    })

    // Reset filter button in ReviewPack clears synced gap code in both panels
    fireEvent.click(screen.getByRole('button', { name: '重置筛选' }))
    await waitFor(() => {
      expect(document.querySelector('[data-active-gap-code]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeTruthy()
    })
  })

  it('never silently omits empty or whitespace evidenceGapCode and fails closed in both live and offline modes', async () => {
    expect(buildReviewListPath({ evidenceGapCode: '' })).toBe('/api/rbqm/reviews?evidenceGapCode=')
    expect(buildReviewListPath({ evidenceGapCode: '   ' })).toBe('/api/rbqm/reviews?evidenceGapCode=+++')
    expect(buildReviewListPath({ evidenceGapCode: ' HISTORICAL_THRESHOLD_UNTRACEABLE ' })).toBe(
      '/api/rbqm/reviews?evidenceGapCode=+HISTORICAL_THRESHOLD_UNTRACEABLE+',
    )
    expect(buildReviewListPath({ evidenceGapCode: null })).toBe('/api/rbqm/reviews')
    expect(buildReviewListPath({ evidenceGapCode: undefined })).toBe('/api/rbqm/reviews')

    const rows = OFFLINE_DATASETS['/api/rbqm/reviews'] as ReviewSummaryItem[]
    expect(() => filterReviewSummaryItems(rows, { evidenceGapCode: '' })).toThrow()
    expect(() => filterReviewSummaryItems(rows, { evidenceGapCode: '   ' })).toThrow()
    expect(() =>
      filterReviewSummaryItems(rows, { evidenceGapCode: ' HISTORICAL_THRESHOLD_UNTRACEABLE' }),
    ).toThrow()

    // Live mode: sends raw empty/whitespace evidenceGapCode to API and fails closed on 422
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        if (parsed.searchParams.has('evidenceGapCode')) {
          const val = parsed.searchParams.get('evidenceGapCode') ?? ''
          if (!val || val !== val.trim()) {
            return new Response(
              JSON.stringify({ ok: false, code: 'INVALID_EVIDENCE_GAP_CODE' }),
              { status: 422 },
            )
          }
        }
        return new Response(JSON.stringify(makeEnvelope(rows)), { status: 200 })
      }),
    )

    for (const badCode of ['', '   ', ' HISTORICAL_THRESHOLD_UNTRACEABLE ']) {
      const { result } = renderHook(() => useReviewList({ evidenceGapCode: badCode }), {
        wrapper: Harness,
      })
      await waitFor(() => expect(result.current.isError).toBe(true))
    }

    // Offline static fallback mode: also fails closed with 422 on empty/whitespace evidenceGapCode
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (raw.includes('api/rbqm-offline.json')) {
          return new Response(JSON.stringify(offlineSnapshot), { status: 200 })
        }
        throw new Error('offline static environment')
      }),
    )

    for (const badCode of ['', '   ']) {
      const { result } = renderHook(() => useReviewList({ evidenceGapCode: badCode }), {
        wrapper: Harness,
      })
      await waitFor(() => expect(result.current.isError).toBe(true))
    }
  })

  it('rejects duplicate studyIds and illegal siteId in both live API and static offline mode', async () => {
    const rows = OFFLINE_DATASETS['/api/rbqm/reviews'] as ReviewSummaryItem[]
    expect(buildReviewListPath({ studyIds: ['SYN-STUDY-001', 'SYN-STUDY-001'] })).toBe(
      '/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001',
    )
    expect(buildReviewListPath({ studyIds: ['SYN-STUDY-001', 'SYN-FICTION-MIST-001'] })).toBe(
      '/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-FICTION-MIST-001',
    )
    expect(buildReviewListPath({ siteId: '   ' })).toBe('/api/rbqm/reviews?siteId=+++')
    expect(buildReviewListPath({ siteId: 'REAL-SITE-01' })).toBe('/api/rbqm/reviews?siteId=REAL-SITE-01')
    expect(buildReviewListPath({ siteId: undefined })).toBe('/api/rbqm/reviews')

    const distinct = filterReviewSummaryItems(rows, {
      studyIds: ['SYN-STUDY-001', 'SYN-FICTION-MIST-001'],
    })
    expect(distinct.length).toBeGreaterThan(0)
    expect(distinct.every((item) => item.studyId === 'SYN-STUDY-001' || item.studyId === 'SYN-FICTION-MIST-001')).toBe(true)

    const rejectedFilters: ReviewListFilters[] = [
      { studyIds: ['SYN-STUDY-001', 'SYN-STUDY-001'] },
      { siteId: '   ' },
      { siteId: 'REAL-SITE-01' },
    ]
    for (const filters of rejectedFilters) {
      expect(() => filterReviewSummaryItems(rows, filters)).toThrow(ApiError)
      try {
        filterReviewSummaryItems(rows, filters)
      } catch (error) {
        expect(error).toMatchObject({ status: 422 })
      }
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        const studies = parsed.searchParams.getAll('studyId')
        const site = parsed.searchParams.get('siteId')
        const duplicateStudy = studies.filter((id, index) => studies.indexOf(id) !== index).length > 0
        const illegalSite = site !== null && (site !== site.trim() || !site.startsWith('SYN-') || site.slice(4).trim().length === 0)
        if (duplicateStudy || illegalSite) {
          return new Response(JSON.stringify({ ok: false, code: 'REJECTED' }), { status: 422 })
        }
        return new Response(JSON.stringify(makeEnvelope(rows)), { status: 200 })
      }),
    )

    for (const filters of rejectedFilters) {
      const { result } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toMatchObject({ status: 422 })
    }

    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (raw.includes('api/rbqm-offline.json')) {
          return new Response(JSON.stringify(offlineSnapshot), { status: 200 })
        }
        throw new Error('offline static environment')
      }),
    )

    for (const filters of rejectedFilters) {
      const { result } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toMatchObject({ status: 422 })
    }
  })

  it('fails closed on non-literal hasEvidenceGap in both live API and static offline mode', async () => {
    const rows = OFFLINE_DATASETS['/api/rbqm/reviews'] as ReviewSummaryItem[]
    const illegalGapFilters: ReviewListFilters[] = [
      { hasEvidenceGap: 'yes' as never },
      { hasEvidenceGap: '' as never },
      { hasEvidenceGap: '1' as never },
    ]
    expect(buildReviewListPath(illegalGapFilters[0])).toBe('/api/rbqm/reviews?hasEvidenceGap=yes')
    expect(buildReviewListPath(illegalGapFilters[1])).toBe('/api/rbqm/reviews?hasEvidenceGap=')
    expect(buildReviewListPath(illegalGapFilters[2])).toBe('/api/rbqm/reviews?hasEvidenceGap=1')
    expect(buildReviewListPath({ hasEvidenceGap: 'all' })).toBe('/api/rbqm/reviews')
    expect(buildReviewListPath({ hasEvidenceGap: 'true' })).toBe('/api/rbqm/reviews?hasEvidenceGap=true')

    for (const filters of illegalGapFilters) {
      expect(() => filterReviewSummaryItems(rows, filters)).toThrow(ApiError)
      try {
        filterReviewSummaryItems(rows, filters)
      } catch (error) {
        expect(error).toMatchObject({ status: 422 })
      }
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        const gap = parsed.searchParams.get('hasEvidenceGap')
        if (gap !== null && gap !== 'true' && gap !== 'false') {
          return new Response(JSON.stringify({ ok: false, code: 'INVALID_EVIDENCE_GAP_FLAG' }), { status: 422 })
        }
        return new Response(JSON.stringify(makeEnvelope(rows)), { status: 200 })
      }),
    )
    for (const filters of illegalGapFilters) {
      const { result } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toMatchObject({ status: 422 })
      expect(result.current.data).toBeUndefined()
    }

    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (raw.includes('api/rbqm-offline.json')) {
          return new Response(JSON.stringify(offlineSnapshot), { status: 200 })
        }
        throw new Error('offline static environment')
      }),
    )
    for (const filters of illegalGapFilters) {
      const { result } = renderHook(() => useReviewList(filters), { wrapper: Harness })
      await waitFor(() => expect(result.current.isError).toBe(true))
      expect(result.current.error).toMatchObject({ status: 422 })
      expect(result.current.data).toBeUndefined()
    }
  })

  it('downloads study gap markdown from the live format=markdown route and fails closed without a blob on HTTP 422', async () => {
    const blobs: Blob[] = []
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      blobs.push(value as Blob)
      return 'blob:summary-md'
    })
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const exported: Array<{ filename: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        if (parsed.pathname !== '/api/rbqm/review-summary') {
          return new Response(JSON.stringify(makeEnvelope(null)), { status: 200 })
        }
        const format = parsed.searchParams.get('format')
        const studyId = parsed.searchParams.has('studyId') ? parsed.searchParams.get('studyId') : null
        if (format === 'markdown') {
          if (studyId === 'SYN-STUDY-001' && parsed.searchParams.getAll('format').length > 1) {
            return new Response(JSON.stringify({ ok: false, code: 'DUPLICATE_FORMAT', message: '不支持重复传入多个 format 参数，请求已拒绝。' }), { status: 422 })
          }
          const data = evaluateReviewSummaryStatic(studyId)
          const exportedAt = '2026-12-16T06:00:00Z'
          const markdown = renderReviewSummaryMarkdown(data, exportedAt)
          const scope = studyId ?? 'ALL'
          return new Response(JSON.stringify({
            ok: true,
            isSynthetic: true,
            dataSourceMode: 'synthetic',
            readOnly: true,
            autoInferenceDisabled: true,
            siteScoringDisabled: true,
            format: 'markdown',
            filename: `rbm-synthetic-review-gap-checklist-${scope}.md`,
            contentType: 'text/markdown; charset=utf-8',
            exportedAt,
            studyFilter: scope,
            markdown,
          }), { status: 200 })
        }
        if (format === 'MARKDOWN') {
          return new Response(JSON.stringify({
            ok: false,
            code: 'INVALID_EXPORT_FORMAT',
            message: 'format 仅支持字面量 json 或 markdown，非法参数已拒绝。',
          }), { status: 422 })
        }
        return summaryHttpResponse(studyId)
      }),
    )

    render(
      <Harness>
        <ReviewSummaryBoard onSummaryMarkdownExported={(item) => exported.push(item)} />
      </Harness>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('summary-card-openableCount')).toHaveAttribute('data-metric-value', '4')
    })
    fireEvent.click(screen.getByRole('button', { name: '导出缺口清单 Markdown' }))
    await waitFor(() => expect(exported).toHaveLength(1))
    expect(exported[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.md')
    expect(blobs).toHaveLength(1)
    expect(blobs[0].type).toBe('text/markdown; charset=utf-8')
    const text = await blobs[0].text()
    expect(text).toContain('完全合成复盘汇总与未闭环 RCA 证据缺口清单（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）')
    expect(text).toContain('studyFilter: ALL')
    expect(text).toContain('- openableCount: 4')
    expect(text).toContain('无法溯源')
    expect(text).toContain('### RSK-KRI-101')
    expect(text).toContain('reasonCode: REVIEW_NOT_OPENABLE')
    const missing = text.slice(text.indexOf('### RSK-KRI-MISSING'), text.indexOf('### RSK-KRI-WRONG-STUDY'))
    expect(missing).not.toContain('thresholdId')
    expect(missing).not.toContain('unit:')
    expect(screen.getByText('已导出缺口清单 Markdown：rbm-synthetic-review-gap-checklist-ALL.md（范围：ALL）')).toBeInTheDocument()

    vi.mocked(fetch).mockImplementation(async (input) => {
      const raw = String(input)
      const parsed = new URL(raw, 'http://localhost')
      if (parsed.searchParams.get('format') === 'markdown') {
        return new Response(JSON.stringify({ ok: false, code: 'INVALID_EXPORT_FORMAT', message: 'format 仅支持字面量 json 或 markdown，非法参数已拒绝。' }), { status: 500 })
      }
      return summaryHttpResponse(null)
    })
    fireEvent.click(screen.getByRole('button', { name: '导出缺口清单 Markdown' }))
    await waitFor(() => {
      expect(screen.getByTestId('review-summary-export-error')).toHaveTextContent('INVALID_EXPORT_FORMAT')
    })
    expect(blobs).toHaveLength(1)
    expect(screen.queryByTestId('review-summary-offline-badge')).not.toBeInTheDocument()

    expect(() => assertLiteralExportFormat('md')).toThrowError(ApiError)
    await expect(fetchReviewSummaryMarkdown('')).rejects.toMatchObject({ status: 422 })
    await expect(fetchReviewSummaryMarkdown('   ')).rejects.toMatchObject({ status: 422 })
    await expect(fetchReviewSummaryMarkdown('REAL-STUDY-01')).rejects.toMatchObject({ status: 422 })

    createUrlSpy.mockRestore()
    revokeUrlSpy.mockRestore()
  })

  it('builds matching offline markdown when VITE_RBQM_STATIC_FALLBACK=1 and does not coerce a bad study id', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      blobs.push(value as Blob)
      return 'blob:offline-md'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('static host offline')))
    const exported: Array<{ filename: string; payload: { markdown: string; exportedAt: string } }> = []
    render(
      <Harness>
        <ReviewSummaryBoard onSummaryMarkdownExported={(item) => exported.push(item)} />
      </Harness>,
    )
    await waitFor(() => {
      expect(screen.getByTestId('review-summary-offline-badge')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: '导出缺口清单 Markdown' }))
    await waitFor(() => expect(exported).toHaveLength(1))
    const liveShape = renderReviewSummaryMarkdown(evaluateReviewSummaryStatic(null), exported[0].payload.exportedAt)
    expect(exported[0].payload.markdown).toBe(liveShape)
    expect(await blobs[0].text()).toBe(liveShape)
    expect(exported[0].filename).toBe('rbm-synthetic-review-gap-checklist-ALL.md')
  })
})
