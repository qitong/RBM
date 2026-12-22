import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { ThresholdProvider } from '../context/ThresholdContext'
import ThresholdConfig from '../components/ThresholdConfig'
import ThresholdSourceAuditChecklist from '../components/ThresholdSourceAuditChecklist'
import {
  assertAuditQuery,
  buildAuditChecklistPath,
  buildAuditExportDocument,
  buildAuditReviewHref,
  ctqAuditTraceLink,
  parseAuditChecklist,
  renderAuditChecklistMarkdown,
  parseCtqVersionTraceQuery,
  parseRbqmVersionTraceQuery,
  rbqmAuditTraceLink,
  resolveRbqmVersionRecord,
} from '../thresholdSources/thresholdSourceAudit'
import {
  evaluateThresholdSourceAuditStatic,
  KNOWN_AUDIT_STUDIES,
} from '../thresholdSources/thresholdSourceAuditStatic'

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>{children}</ThresholdProvider>
    </QueryClientProvider>
  )
}

function renderReviewUrl(search: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[search.startsWith('/?') ? search : `/thresholds/audit-checklist?${search}`]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }))
}

function gap() {
  return { present: false, gap: '缺口' }
}

function documentFor(items: Array<Record<string, unknown>>, diffCategory = 'ALL') {
  const counts = {
    totalItems: 5,
    matchedCount: 1,
    thresholdMismatchCount: 1,
    unitMismatchCount: 1,
    ctqOnlyCount: 1,
    rbqmOnlyCount: 1,
  }
  const filtered = diffCategory === 'ALL' ? items : items.filter((item) => item.diffCategory === diffCategory)
  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    physicalSeparationMaintained: true,
    autoSelected: false,
    autoReconcileDisabled: true,
    fallbackActive: false,
    unitMatchPolicy: 'literal',
    watermark: '完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）',
    studyId: 'SYN-STUDY-001',
    availableStudies: [...KNOWN_AUDIT_STUDIES],
    diffCategory,
    ctqSourceMeta: { present: true, versionId: 'MP-0001', studyCode: 'SYN-STUDY-001', ruleCount: 4 },
    rbqmSourceMeta: { present: true, configVersion: 'v2', studyId: 'SYN-STUDY-001', ruleCount: 4 },
    summaryCounts: counts,
    filteredCount: filtered.length,
    items: filtered,
  }
}

function row(key: string, category: string, label: string, ctq: unknown, rbqm: unknown) {
  return { canonicalKey: key, indicator: key.split('|')[1], diffCategory: category, diffLabel: label, ctq, rbqm }
}

function presentCtq(unit: string, warning: number, action: number) {
  return {
    present: true,
    versionId: 'MP-0001',
    studyCode: 'SYN-STUDY-001',
    unit,
    warningThreshold: warning,
    actionThreshold: action,
    candidateId: 'KRI-01',
    metric: 'overdue_consent_rate',
    rbmCategoryId: 'INFORMED CONSENT',
  }
}

function presentRbqm(unit: string, warning: number, action: number) {
  return {
    present: true,
    configVersion: 'v2',
    studyId: 'SYN-STUDY-001',
    unit,
    warningThreshold: warning,
    actionThreshold: action,
    thresholdId: 'THR-KRI-01-VMIST2',
    candidateId: 'KRI-01',
    metric: 'overdue_consent_rate',
    dimension: 'INFORMED CONSENT',
  }
}

const FIVE = [
  row('site_kri|INFORMED CONSENT', 'MATCHED', '数值与单位一致', presentCtq('SD', 2, 3), presentRbqm('SD', 2, 3)),
  row('site_kri|SAFETY REPORTING', 'THRESHOLD_MISMATCH', '界限数值不一致', presentCtq('SD', 5, 8), presentRbqm('SD', 2, 3)),
  row('site_kri|INVESTIGATIONAL PRODUCT', 'UNIT_MISMATCH', '单位不一致', presentCtq('百分比', 4, 9), presentRbqm('SD', 4, 9)),
  row('site_kri|PROCEDURES TESTS', 'CTQ_ONLY', '仅 CtQ 存在', presentCtq('百分比', 1, 2), gap()),
  row('site_kri|VISIT SCHEDULE', 'RBQM_ONLY', '仅 RBQM 存在', gap(), presentRbqm('SD', 1.5, 2.5)),
]

function exportDocument(diff: string) {
  return { ...documentFor(FIVE, diff), exportedAt: '2026-12-16T08:00:00Z' }
}

function mockAudit(input: RequestInfo | URL) {
  const url = String(input)
  if (url.includes('/api/ctq/versions')) return jsonResponse({ versions: [
    { versionId: 'MP-0001', studyCode: 'SYN-STUDY-001' },
    { versionId: 'MP-0002', studyCode: 'SYN-STUDY-001' },
  ] })
  if (url.includes('/api/rbqm/thresholds')) return jsonResponse({ data: { versions: [
    { configVersion: 'v1', studyId: 'SYN-STUDY-001', rules: [] },
    { configVersion: 'v2', studyId: 'SYN-STUDY-001', rules: [] },
  ] } })
  if (!url.includes('/audit-checklist')) return jsonResponse({ ok: true, active: null, rules: [] })
  const parsed = new URL(url, 'http://localhost')
  const diff = parsed.searchParams.get('diffCategory') ?? 'ALL'
  if (url.includes('/audit-checklist/export')) {
    if (parsed.searchParams.get('format') === 'markdown') {
      return Promise.resolve(new Response(renderAuditChecklistMarkdown(parseAuditChecklist(exportDocument(diff))), {
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      }))
    }
    return jsonResponse(exportDocument(diff))
  }
  return jsonResponse({ data: documentFor(FIVE, diff) })
}

describe('ThresholdSourceAuditChecklist', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('fetch', vi.fn())
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
  })

  it('shows a loading state while the read is pending', () => {
    vi.mocked(fetch).mockImplementation(() => new Promise(() => {}))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    expect(screen.getByRole('region', { name: '跨源阈值只读核对清单' })).toHaveTextContent('正在读取跨源核对清单')
  })

  it('shows a network error and does not fill either side from slider defaults', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('offline'))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('没有改用默认滑块')
    expect(alert).toHaveAttribute('data-audit-status', 'network')
    expect(region.querySelector('tbody')).toBeNull()
    expect(region).not.toHaveTextContent('2.0 SD')
    expect(region).not.toHaveTextContent('3.0 SD')
  })

  it('shows HTTP 422 without a silent fallback', async () => {
    vi.mocked(fetch).mockImplementation(() => jsonResponse({ code: 'UNKNOWN_SYNTHETIC_STUDY', message: '拒绝' }, 422))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-audit-status', '422')
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('lists five categories and filters without dropping the study counts', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    expect(region).toHaveTextContent('数值与单位一致 1')
    expect(region).toHaveTextContent('界限数值不一致 1')
    expect(region).toHaveTextContent('单位不一致 1')
    expect(region).toHaveTextContent('仅 CtQ 存在 1')
    expect(region).toHaveTextContent('仅 RBQM 存在 1')
    const mismatch = region.querySelector('[data-canonical-key="site_kri|INVESTIGATIONAL PRODUCT"]') as HTMLElement
    expect(mismatch).toHaveAttribute('data-diff-category', 'UNIT_MISMATCH')
    expect(mismatch).toHaveTextContent('百分比')
    expect(mismatch).toHaveTextContent('SD')
    const onlyCtq = region.querySelector('[data-canonical-key="site_kri|PROCEDURES TESTS"]') as HTMLElement
    expect(onlyCtq).toHaveTextContent('缺口')
    expect(onlyCtq).not.toHaveTextContent('1.5')
    expect(within(region).getByRole('button', { name: '复制清单续审链接' })).toBeEnabled()
    expect(region).not.toHaveTextContent('recommendedSource')
    expect(region).not.toHaveTextContent('推荐')

    fireEvent.change(screen.getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    await waitFor(() => expect(region.querySelectorAll('tbody tr')).toHaveLength(1))
    expect(region).toHaveTextContent('全部 5')
    expect(region).toHaveTextContent('当前筛选 1 条')
    expect(region.querySelector('[data-canonical-key="site_kri|INFORMED CONSENT"]')).toBeNull()
    expect(region.querySelector('[data-canonical-key="site_kri|PROCEDURES TESTS"]')).toBeTruthy()
  })

  it('copies the selected study and category with both source versions', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    fireEvent.change(screen.getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    const region = screen.getByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('当前筛选 1 条'))

    fireEvent.click(within(region).getByRole('button', { name: '复制清单续审链接' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(new URL(
      '/?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0001&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v2',
      window.location.origin,
    ).href))
    expect(region).toHaveTextContent('续审链接已复制')
  })

  it('copies an index URL within the deployed base path so a static host can reopen it', () => {
    vi.stubEnv('BASE_URL', '/RBM/')
    try {
      expect(buildAuditReviewHref(parseAuditChecklist(documentFor(FIVE, 'CTQ_ONLY')))).toBe(
        '/RBM/?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0001&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v2',
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('shows a copy error when the clipboard is unavailable', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    const region = screen.getByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('仅 RBQM 存在 1'))
    fireEvent.click(within(region).getByRole('button', { name: '复制清单续审链接' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('续审链接复制失败')
  })

  it('reopens the copied SYN study and CTQ_ONLY filter with current counts', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    renderReviewUrl('/?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0001&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v2')
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('当前筛选 1 条'))
    expect(region).toHaveAttribute('data-study-id', 'SYN-STUDY-001')
    expect(region).toHaveAttribute('data-diff-category', 'CTQ_ONLY')
    expect(region).toHaveTextContent('全部 5')
    expect(region.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(screen.queryByText(/来源版本已变化/)).toBeNull()
  })

  it('flags only the changed RBQM source version', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    renderReviewUrl('studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0001&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v1')
    expect(await screen.findByText('RBQM 来源版本已变化：链接记录 v1，当前 v2。')).toBeInTheDocument()
    expect(screen.queryByText(/CtQ 来源版本已变化/)).toBeNull()
  })

  it('flags only the changed CtQ source version', async () => {
    const currentRows = FIVE.map((item) => ({
      ...item,
      ctq: (item.ctq as { present: boolean }).present
        ? { ...(item.ctq as object), versionId: 'MP-0002' }
        : item.ctq,
    }))
    const current = documentFor(currentRows, 'CTQ_ONLY')
    vi.mocked(fetch).mockImplementation((input) => String(input).includes('/audit-checklist')
      ? jsonResponse({ data: {
        ...current,
        ctqSourceMeta: { ...current.ctqSourceMeta, versionId: 'MP-0002' },
      } })
      : mockAudit(input))
    renderReviewUrl('studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0001&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v2')
    expect(await screen.findByText('CtQ 来源版本已变化：链接记录 MP-0001，当前 MP-0002。')).toBeInTheDocument()
    expect(screen.queryByText(/RBQM 来源版本已变化/)).toBeNull()
  })

  it('flags a CtQ source that was missing when the link was copied', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    renderReviewUrl('studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v2')
    expect(await screen.findByText('CtQ 来源版本已变化：链接记录 缺失，当前 MP-0001。')).toBeInTheDocument()
    expect(screen.queryByText(/RBQM 来源版本已变化/)).toBeNull()
  })

  it.each([
    ['encoded study', 'studyId=%53YN-STUDY-001&diffCategory=CTQ_ONLY', 'INVALID_AUDIT_REVIEW_QUERY'],
    ['duplicate study', 'studyId=SYN-STUDY-001&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY', 'DUPLICATE_AUDIT_REVIEW_PARAM'],
    ['unknown study', 'studyId=SYN-UNKNOWN-999&diffCategory=CTQ_ONLY', 'UNKNOWN_SYNTHETIC_STUDY'],
    ['invalid category', 'studyId=SYN-STUDY-001&diffCategory=ctq_only', 'INVALID_DIFF_CATEGORY'],
    ['partial version', 'studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqVersionId=MP-0001', 'INCOMPLETE_SOURCE_VERSION'],
    ['unknown parameter', 'studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&extra=1', 'UNKNOWN_AUDIT_REVIEW_PARAM'],
    ['invalid entry marker', 'auditReview=2&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY', 'INVALID_AUDIT_REVIEW_QUERY'],
    ['cross-study CtQ', 'studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&ctqStudyCode=SYN-STUDY-002&ctqVersionId=MP-0001', 'CROSS_STUDY_SOURCE_VERSION'],
    ['cross-study RBQM', 'studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&rbqmStudyId=SYN-STUDY-002&rbqmConfigVersion=v2', 'CROSS_STUDY_SOURCE_VERSION'],
  ])('rejects %s links without a default checklist', (_case, search, code) => {
    renderReviewUrl(search)
    expect(screen.getByRole('alert')).toHaveTextContent(code)
    expect(screen.getByRole('alert')).toHaveTextContent('没有改用默认研究')
    expect(screen.queryByRole('region', { name: '跨源阈值只读核对清单' })).toBeNull()
    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/audit-checklist'))).toBe(false)
  })

  it.each([
    ['CtQ', 'ctqStudyCode=SYN-STUDY-001&ctqVersionId=MP-0009'],
    ['RBQM', 'rbqmStudyId=SYN-STUDY-001&rbqmConfigVersion=v-mist-2'],
  ])('rejects a %s version owned by another study even if the link claims this study', async (_side, sourceQuery) => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/ctq/versions')) return jsonResponse({ versions: [{ versionId: 'MP-0009', studyCode: 'SYN-STUDY-002' }] })
      if (url.includes('/api/rbqm/thresholds')) return jsonResponse({ data: { versions: [{ configVersion: 'v-mist-2', studyId: 'SYN-FICTION-MIST-001', rules: [] }] } })
      return mockAudit(input)
    })
    renderReviewUrl(`studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&${sourceQuery}`)
    expect(await screen.findByRole('alert')).toHaveTextContent('CROSS_STUDY_SOURCE_VERSION')
    expect(screen.queryByRole('region', { name: '跨源阈值只读核对清单' })).toBeNull()
  })

  it('downloads JSON whose counts match the rows on the page', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    let captured: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      captured = blob as Blob
      return 'blob:audit'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 JSON' }))
    await waitFor(() => expect(captured).toBeInstanceOf(Blob))
    const blob = captured as unknown as Blob
    const text = await blob.text()
    const payload = JSON.parse(text) as {
      studyId: string
      summaryCounts: { totalItems: number }
      items: Array<{ rbqm: { thresholdId: string; candidateId: string; metric: string; dimension: string; studyId: string }; ctq: { candidateId: string; metric: string; studyCode: string } }>
      exportedAt: string
      watermark: string
      ctqSourceMeta: { studyCode: string }
      rbqmSourceMeta: { studyId: string }
    }
    expect(text).toBe(JSON.stringify(exportDocument('ALL')))
    expect(payload.studyId).toBe('SYN-STUDY-001')
    expect(payload.summaryCounts.totalItems).toBe(5)
    expect(payload.items).toHaveLength(5)
    expect(payload.items[0].rbqm.thresholdId).toBe('THR-KRI-01-VMIST2')
    expect(payload.items[0].rbqm.candidateId).toBe('KRI-01')
    expect(payload.items[0].rbqm.metric).toBe('overdue_consent_rate')
    expect(payload.items[0].rbqm.dimension).toBe('INFORMED CONSENT')
    expect(payload.items[0].rbqm.studyId).toBe('SYN-STUDY-001')
    expect(payload.items[0].ctq.candidateId).toBe('KRI-01')
    expect(payload.items[0].ctq.metric).toBe('overdue_consent_rate')
    expect(payload.items[0].ctq.studyCode).toBe('SYN-STUDY-001')
    expect(payload.ctqSourceMeta.studyCode).toBe('SYN-STUDY-001')
    expect(payload.rbqmSourceMeta.studyId).toBe('SYN-STUDY-001')
    expect(payload.exportedAt).toBe('2026-12-16T08:00:00Z')
    expect(payload.watermark).toContain('不自动择一、不写回')
    expect(JSON.stringify(payload)).not.toContain('recommendedSource')
    expect(JSON.stringify(payload)).not.toContain('mergedThreshold')
  })

  it('downloads Markdown with the same study, filter, versions, counts and one-sided gap', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    let captured: Blob | null = null
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      captured = blob as Blob
      return 'blob:audit-markdown'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    fireEvent.change(within(region).getByRole('combobox', { name: '差异类别' }), { target: { value: 'CTQ_ONLY' } })
    await waitFor(() => expect(region).toHaveTextContent('当前筛选 1 条'))
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 Markdown' }))
    await waitFor(() => expect(captured).toBeInstanceOf(Blob))
    const markdown = await (captured as unknown as Blob).text()
    expect(markdown).toBe(renderAuditChecklistMarkdown(parseAuditChecklist(exportDocument('CTQ_ONLY'))))
    expect(markdown).toContain('- studyId: "SYN-STUDY-001"')
    expect(markdown).toContain('- diffCategory: "CTQ_ONLY"')
    expect(markdown).toContain('- totalItems: 5')
    expect(markdown).toContain('- ctqOnlyCount: 1')
    expect(markdown).toContain('- configVersion: "v2"')
    expect(markdown).toContain('- present: false\n- gap: "缺口"')
    expect(markdown).toContain('- exportedAt: "2026-12-16T08:00:00Z"')
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch).mock.calls.some((call) => String(call[0]).includes('format=markdown'))).toBe(true)
  })

  it('shows Markdown export failure without silently using the static snapshot', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      if (String(input).includes('format=markdown')) return jsonResponse({ code: 'INVALID_EXPORT_FORMAT' }, 422)
      return mockAudit(input)
    })
    const createUrl = vi.spyOn(URL, 'createObjectURL')
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('仅 RBQM 存在 1'))
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 Markdown' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-export-error', 'true')
    expect(alert).toHaveAttribute('data-audit-status', '422')
    expect(createUrl).not.toHaveBeenCalled()
  })

  it('surfaces an export HTTP 422 and does not download an offline document', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/audit-checklist/export')) {
        return jsonResponse({ code: 'INCOMPLETE_THRESHOLD_SOURCE_RULE', message: '不完整' }, 422)
      }
      return mockAudit(input)
    })
    const createUrl = vi.spyOn(URL, 'createObjectURL')
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 JSON' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveAttribute('data-export-error', 'true')
    expect(alert).toHaveAttribute('data-audit-status', '422')
    expect(alert).toHaveTextContent('没有改用离线快照填上')
    expect(createUrl).not.toHaveBeenCalled()
  })

  it('uses the static snapshot only when the offline flag is set', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.mocked(fetch).mockRejectedValue(new Error('offline'))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveAttribute('data-fallback-active', 'true'))
    expect(vi.mocked(fetch).mock.calls.some((call) => String(call[0]).includes('audit-checklist'))).toBe(false)
    expect(region).toHaveAttribute('data-study-id', 'SYN-FICTION-MIST-001')
    expect(region).toHaveTextContent('v-mist-2')
    expect(region).toHaveTextContent('百分比')
    expect(region).toHaveTextContent('仅 RBQM 存在 1')
    expect(region).not.toHaveTextContent('v-mist-1')
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-002' } })
    await waitFor(() => expect(region).toHaveTextContent('当前筛选没有核对项'))
    expect(region).toHaveTextContent('全部 0')
    expect(vi.mocked(fetch).mock.calls.some((call) => String(call[0]).includes('audit-checklist'))).toBe(false)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-FICTION-MIST-001' } })
    await waitFor(() => expect(region).toHaveTextContent('v-mist-2'))
    let captured: Blob | null = null
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      captured = blob as Blob
      return 'blob:static-audit'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 JSON' }))
    await waitFor(() => expect(captured).toBeInstanceOf(Blob))
    const downloaded = JSON.parse(await (captured as unknown as Blob).text()) as {
      fallbackActive: boolean
      exportedAt: string
      items: Array<{ rbqm: { thresholdId: string; candidateId: string; metric: string; dimension: string; studyId: string } }>
      rbqmSourceMeta: { studyId: string }
    }
    const { exportedAt, ...withoutStamp } = downloaded
    const expected = evaluateThresholdSourceAuditStatic('SYN-FICTION-MIST-001')
    expect(exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(withoutStamp).toEqual(expected)
    expect(downloaded.fallbackActive).toBe(true)
    expect(downloaded.items[0].rbqm.thresholdId).toBe('THR-KRI-01-VMIST2')
    expect(downloaded.items[0].rbqm.candidateId).toBe('KRI-01')
    expect(downloaded.items[0].rbqm.metric).toBe('overdue_consent_rate')
    expect(downloaded.items[0].rbqm.dimension).toBe('INFORMED CONSENT')
    expect(downloaded.items[0].rbqm.studyId).toBe('SYN-FICTION-MIST-001')
    expect(downloaded.rbqmSourceMeta.studyId).toBe('SYN-FICTION-MIST-001')
    fireEvent.click(within(region).getByRole('button', { name: '导出跨源核对 Markdown' }))
    await waitFor(() => expect(createUrl).toHaveBeenCalledTimes(2))
    const markdown = await (captured as unknown as Blob).text()
    expect(markdown).toContain('- studyId: "SYN-FICTION-MIST-001"')
    expect(markdown).toContain('- configVersion: "v-mist-2"')
    expect(markdown).toContain('- rbqmOnlyCount: 1')
    expect(markdown).toContain('- fallbackActive: true')
    expect(markdown).not.toContain('v-mist-1')
    expect(vi.mocked(fetch).mock.calls.some((call) => String(call[0]).includes('audit-checklist'))).toBe(false)
  })

  it('keeps the approved-plan section readable when the checklist is mounted', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/audit-checklist')) return mockAudit(input)
      return jsonResponse({
        ok: true,
        active: {
          versionId: 'MP-0001',
          status: 'approved',
          approvalStatus: 'approved',
          studyCode: 'SYN-FICTION-MIST-001',
          approvedBy: '审阅员-合成甲',
          legacyThresholdMap: [{
            rbmCategoryId: 'INFORMED CONSENT',
            warningThreshold: 4,
            actionThreshold: 9,
            monitoringMethod: 'CENTRAL_REVIEW',
            candidateId: 'KRI-01',
            unit: '百分比',
            source: 'approved_kri',
          }],
        },
        effectiveThresholds: [],
        pendingCapabilities: [],
        rules: [],
      })
    })
    render(<Harness><ThresholdConfig /></Harness>)
    await waitFor(() => expect(screen.getByText(/INFORMED CONSENT 已生效预警 4 \/ 行动 9/)).toBeInTheDocument())
    expect(screen.getByRole('region', { name: '跨源阈值只读核对清单' })).toBeInTheDocument()
    expect(screen.queryByDisplayValue('9')).not.toBeInTheDocument()
  })
})

describe('audit query helpers', () => {
  it('rejects malformed arguments and keeps the static snapshot aligned', () => {
    expect(KNOWN_AUDIT_STUDIES).toEqual([
      'SYN-FICTION-MIST-001',
      'SYN-STUDY-001',
      'SYN-STUDY-002',
      'SYN-STUDY-009',
    ])
    expect(buildAuditChecklistPath('SYN-STUDY-001', 'MATCHED', true)).toBe(
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=MATCHED',
    )
    expect(buildAuditChecklistPath('SYN-STUDY-001', 'MATCHED', true, 'markdown')).toBe(
      '/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=MATCHED&format=markdown',
    )
    expect(() => assertAuditQuery('REAL-001')).toThrowError(expect.objectContaining({ status: 422, code: 'INVALID_STUDY_ID' }))
    expect(() => assertAuditQuery('SYN-STUDY-OPT-001')).toThrowError(expect.objectContaining({ status: 422, code: 'UNKNOWN_SYNTHETIC_STUDY' }))
    expect(() => assertAuditQuery('SYN-STUDY-001', 'matched')).toThrowError(expect.objectContaining({ status: 422 }))
    expect(() => assertAuditQuery('%53YN-STUDY-001')).toThrowError(expect.objectContaining({ status: 422 }))
    expect(() => evaluateThresholdSourceAuditStatic('SYN-UNKNOWN-999')).toThrowError(expect.objectContaining({ status: 422 }))
    const mist = parseAuditChecklist(evaluateThresholdSourceAuditStatic('SYN-FICTION-MIST-001'))
    expect(mist.fallbackActive).toBe(true)
    expect(mist.rbqmSourceMeta.configVersion).toBe('v-mist-2')
    expect(mist.items[0].rbqm.warningThreshold).toBe(1)
    expect(mist.items[0].rbqm.actionThreshold).toBe(2)
    expect(mist.items[0].rbqm.thresholdId).toBe('THR-KRI-01-VMIST2')
    expect(mist.items[0].rbqm.candidateId).toBe('KRI-01')
    expect(mist.items[0].rbqm.metric).toBe('overdue_consent_rate')
    expect(mist.items[0].rbqm.dimension).toBe('INFORMED CONSENT')
    expect(mist.items[0].rbqm.studyId).toBe('SYN-FICTION-MIST-001')
    expect(mist.rbqmSourceMeta.studyId).toBe('SYN-FICTION-MIST-001')
    expect(mist.items[0].ctq).toEqual({ present: false, gap: '缺口' })
    const study = evaluateThresholdSourceAuditStatic('SYN-STUDY-001', 'RBQM_ONLY')
    expect(study.summaryCounts.totalItems).toBe(2)
    expect(study.summaryCounts.rbqmOnlyCount).toBe(2)
    expect(study.filteredCount).toBe(2)
    expect(evaluateThresholdSourceAuditStatic('SYN-STUDY-001', 'MATCHED').items).toEqual([])
    expect(evaluateThresholdSourceAuditStatic('SYN-STUDY-002').items).toEqual([])
    const exported = buildAuditExportDocument(mist, '2026-12-16T00:00:00Z')
    expect(exported.exportedAt).toBe('2026-12-16T00:00:00Z')
    expect(exported.summaryCounts).toEqual(mist.summaryCounts)
    expect(() => buildAuditExportDocument(mist, 'yesterday')).toThrowError(expect.objectContaining({ status: 422 }))
  })
})

describe('threshold version trace links', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.stubGlobal('fetch', vi.fn())
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
  })

  it('builds same-study same-version links and marks one-sided gaps unavailable', async () => {
    vi.mocked(fetch).mockImplementation((input) => mockAudit(input))
    render(<Harness><ThresholdSourceAuditChecklist /></Harness>)
    fireEvent.change(screen.getByRole('combobox', { name: '合成研究' }), { target: { value: 'SYN-STUDY-001' } })
    const region = await screen.findByRole('region', { name: '跨源阈值只读核对清单' })
    await waitFor(() => expect(region).toHaveTextContent('全部 5'))
    const matched = region.querySelector('[data-canonical-key="site_kri|INFORMED CONSENT"]') as HTMLElement
    expect(within(matched).getByRole('link', { name: '追溯 CtQ SYN-STUDY-001 MP-0001' })).toHaveAttribute(
      'href',
      '/ctq-plan?studyCode=SYN-STUDY-001&versionId=MP-0001',
    )
    expect(within(matched).getByRole('link', { name: '追溯 RBQM SYN-STUDY-001 v2' })).toHaveAttribute(
      'href',
      '/thresholds?studyId=SYN-STUDY-001&configVersion=v2',
    )
    const onlyCtq = region.querySelector('[data-canonical-key="site_kri|PROCEDURES TESTS"]') as HTMLElement
    expect(onlyCtq.querySelector('[data-trace-source="ctq"]')).toHaveAttribute('data-trace-version', 'MP-0001')
    expect(onlyCtq.querySelectorAll('[data-trace-available="false"]')).toHaveLength(1)
    expect(onlyCtq).toHaveTextContent('链接不可用')
    expect(within(onlyCtq).queryByRole('link', { name: /追溯 RBQM/ })).toBeNull()
    const onlyRbqm = region.querySelector('[data-canonical-key="site_kri|VISIT SCHEDULE"]') as HTMLElement
    expect(onlyRbqm.querySelector('[data-trace-source="rbqm"]')).toHaveAttribute('data-trace-version', 'v2')
    expect(within(onlyRbqm).queryByRole('link', { name: /追溯 CtQ/ })).toBeNull()
    expect(region).not.toHaveTextContent('版本矩阵')
    expect(region).not.toHaveTextContent('推荐')
  })

  it('opens the specified historical RBQM version instead of the current default', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/thresholds')) {
        return jsonResponse({
          isSynthetic: true,
          data: {
            configVersion: 'v1',
            rules: [{ unit: 'SD', warningThreshold: 2, actionThreshold: 3, configVersion: 'v1' }],
            versions: [
              {
                configVersion: 'v-mist-1',
                studyId: 'SYN-FICTION-MIST-001',
                rules: [{ thresholdId: 'THR-KRI-01-VMIST1', metric: 'overdue_consent_rate', unit: '百分比', warningThreshold: 4, actionThreshold: 9, scope: 'site_kri' }],
              },
              {
                configVersion: 'v-mist-2',
                studyId: 'SYN-FICTION-MIST-001',
                rules: [{ thresholdId: 'THR-KRI-01-VMIST2', metric: 'overdue_consent_rate', unit: '百分比', warningThreshold: 1, actionThreshold: 2, scope: 'site_kri' }],
              },
            ],
          },
        })
      }
      if (url.includes('/audit-checklist')) return mockAudit(input)
      return jsonResponse({
        ok: true,
        active: null,
        rules: [],
        versions: [],
      })
    })
    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1']}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    await waitFor(() => expect(screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })).toHaveAttribute('data-rbqm-trace', 'ok'))
    const detail = screen.getByRole('region', { name: 'RBQM 历史阈值只读详情' })
    expect(detail).toHaveAttribute('data-study-id', 'SYN-FICTION-MIST-001')
    expect(detail).toHaveAttribute('data-config-version', 'v-mist-1')
    expect(detail).toHaveTextContent('预警 4 / 行动 9')
    expect(detail).not.toHaveTextContent('预警 1 / 行动 2')
    expect(detail).toHaveTextContent('不写回')
  })

  it('rejects unknown, malformed, and cross-study RBQM deep links without a default version', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/thresholds')) {
        return jsonResponse({
          isSynthetic: true,
          data: {
            configVersion: 'v1',
            rules: [{ unit: 'SD', warningThreshold: 2, actionThreshold: 3 }],
            versions: [
              {
                configVersion: 'v-mist-2',
                studyId: 'SYN-FICTION-MIST-001',
                rules: [{ metric: 'overdue_consent_rate', unit: '百分比', warningThreshold: 1, actionThreshold: 2, scope: 'site_kri' }],
              },
            ],
          },
        })
      }
      return jsonResponse({ ok: true, active: null, rules: [] })
    })
    const cases = [
      '/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-9',
      '/thresholds?studyId=SYN-STUDY-001&configVersion=v-mist-2',
      '/thresholds?studyId=SYN-FICTION-MIST-001',
      '/thresholds?studyId=%53YN-FICTION-MIST-001&configVersion=v-mist-2',
      '/thresholds?studyId=REAL-001&configVersion=v-mist-2',
    ]
    for (const entry of cases) {
      const view = render(
        <Harness>
          <MemoryRouter initialEntries={[entry]}>
            <ThresholdConfig />
          </MemoryRouter>
        </Harness>,
      )
      const detail = await screen.findByRole('region', { name: 'RBQM 历史阈值只读详情' })
      await waitFor(() => expect(detail).toHaveAttribute('data-rbqm-trace', 'reject'))
      expect(detail).toHaveTextContent('没有改用默认研究或默认版本')
      expect(detail).not.toHaveAttribute('data-config-version', 'v-mist-2')
      expect(detail).not.toHaveTextContent('预警 1 / 行动 2')
      view.unmount()
    }
  })

  it('keeps helper parsing fail-closed and does not invent a missing-side link', () => {
    expect(parseRbqmVersionTraceQuery('')).toEqual({ kind: 'absent' })
    expect(parseCtqVersionTraceQuery('?studyCode=SYN-FICTION-MIST-001&versionId=MP-0001')).toEqual({
      kind: 'ok',
      study: 'SYN-FICTION-MIST-001',
      version: 'MP-0001',
    })
    expect(parseRbqmVersionTraceQuery('studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1').kind).toBe('ok')
    expect(resolveRbqmVersionRecord([
      {
        configVersion: 'v-mist-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ metric: 'overdue_consent_rate', configVersion: 'v-mist-1', warningThreshold: 4, actionThreshold: 9 }],
      },
    ], 'SYN-FICTION-MIST-001', 'v-mist-1')?.configVersion).toBe('v-mist-1')
    expect(parseRbqmVersionTraceQuery('studyId=SYN-STUDY-001&studyId=SYN-STUDY-002&configVersion=v1').kind).toBe('reject')
    expect(parseCtqVersionTraceQuery('studyCode=SYN-FICTION-MIST-001&versionId=MP-0001&extra=1').kind).toBe('reject')
    expect(ctqAuditTraceLink('SYN-STUDY-001', { present: false, gap: '缺口' })).toEqual({ available: false, reason: '链接不可用' })
    expect(rbqmAuditTraceLink('SYN-STUDY-001', presentRbqm('SD', 2, 3) as never).available).toBe(true)
    expect(rbqmAuditTraceLink('SYN-FICTION-MIST-001', presentRbqm('SD', 2, 3) as never).available).toBe(false)
  })

  it('rejects inner rule study mismatch even when the outer study and version match', async () => {
    const versions = [
      {
        configVersion: 'v-mist-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{
          thresholdId: 'THR-KRI-ICF-OTHER',
          studyId: 'SYN-STUDY-009',
          configVersion: 'v-mist-1',
          metric: 'informed_consent_sd',
          unit: 'SD',
          warningThreshold: 8,
          actionThreshold: 9,
          scope: 'site_kri',
        }],
      },
    ]
    expect(resolveRbqmVersionRecord(versions, 'SYN-FICTION-MIST-001', 'v-mist-1')).toBeNull()
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/thresholds')) {
        return jsonResponse({
          isSynthetic: true,
          data: { configVersion: 'v1', rules: [], versions },
        })
      }
      return jsonResponse({ ok: true, active: null, rules: [] })
    })
    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1']}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    const detail = await screen.findByRole('region', { name: 'RBQM 历史阈值只读详情' })
    await waitFor(() => expect(detail).toHaveAttribute('data-rbqm-trace', 'reject'))
    expect(detail).toHaveTextContent('没有改用默认研究或默认版本')
    expect(detail).not.toHaveAttribute('data-config-version', 'v-mist-1')
    expect(detail).not.toHaveTextContent('预警 8 / 行动 9')
    expect(detail).not.toHaveTextContent('SYN-STUDY-009')
  })

  it('rejects inner rule version mismatch even when the outer study and version match', async () => {
    const versions = [
      {
        configVersion: 'v-mist-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{
          thresholdId: 'THR-KRI-01-VMIST2',
          studyId: 'SYN-FICTION-MIST-001',
          configVersion: 'v-mist-2',
          metric: 'overdue_consent_rate',
          unit: '百分比',
          warningThreshold: 1,
          actionThreshold: 2,
          scope: 'site_kri',
        }],
      },
    ]
    expect(resolveRbqmVersionRecord(versions, 'SYN-FICTION-MIST-001', 'v-mist-1')).toBeNull()
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/thresholds')) {
        return jsonResponse({
          isSynthetic: true,
          data: { configVersion: 'v1', rules: [], versions },
        })
      }
      return jsonResponse({ ok: true, active: null, rules: [] })
    })
    render(
      <Harness>
        <MemoryRouter initialEntries={['/thresholds?studyId=SYN-FICTION-MIST-001&configVersion=v-mist-1']}>
          <ThresholdConfig />
        </MemoryRouter>
      </Harness>,
    )
    const detail = await screen.findByRole('region', { name: 'RBQM 历史阈值只读详情' })
    await waitFor(() => expect(detail).toHaveAttribute('data-rbqm-trace', 'reject'))
    expect(detail).toHaveTextContent('没有改用默认研究或默认版本')
    expect(detail).not.toHaveAttribute('data-config-version', 'v-mist-1')
    expect(detail).not.toHaveTextContent('预警 1 / 行动 2')
    expect(detail).not.toHaveTextContent('v-mist-2')
  })
})
