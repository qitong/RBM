import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CtqPrelude from '../components/CtqPrelude'

const EMPTY_ACTIVE = {
  ok: true,
  dataSourceMode: 'synthetic',
  disclaimer: '合成研究验证数据，非真实临床试验监查证据',
  active: null,
  riskFieldMap: [],
  readEntry: { appliesTo: [], doesNotOverwrite: [] },
}

const EMPTY_VERSIONS = {
  ok: true,
  dataSourceMode: 'synthetic',
  disclaimer: '合成研究验证数据，非真实临床试验监查证据',
  versions: [],
  events: [],
}

const PREVIEW_OK = {
  ok: true,
  valid: true,
  code: 'PREVIEW_OK',
  message: '已完成合成 CDISC USDM v4.0 最小子集只读结构化预检；未写入 CtQ 监测计划或 RBQM 阈值库。',
  experimental: true,
  prototypeDisclaimer: 'USDM v4.0 最小对齐子集实验性原型，非完整 CDISC CORE 认证；仅接受完全合成（SYN-*）研究数据，零 LLM 调用、零自动阈值推导、零自动批准。',
  disclaimer: EMPTY_ACTIVE.disclaimer,
  dataSourceMode: 'synthetic',
  isSynthetic: true,
  readOnly: true,
  writesBack: false,
  autoApplied: false,
  approvalStatus: 'preview_only',
  canCreateDraft: true,
  usdmVersion: '4.0',
  studyCode: 'SYN-STUDY-001',
  studyTitle: '虚构星露草本茶对办公专注度波动的影响',
  sourceHash: 'hash-usdm-demo-001',
  mappedCandidates: [
    {
      id: 'KRI-01',
      kind: 'kri',
      approvalStatus: 'candidate',
      title: '逾期签署比例',
      quote: '中心每月逾期签署人数/随机人数',
      line: 1,
      rbmCategoryId: 'INFORMED CONSENT',
      linkedProcess: 'CP-01',
      suggestedWarning: 4,
      suggestedAction: 9,
      unit: '百分比',
    },
    {
      id: 'QTL-01',
      kind: 'qtl',
      approvalStatus: 'candidate',
      title: '全研究重要偏离比例',
      metric: 'important_pd_proportion',
      quote: '重要偏离的虚构志愿者数/随机人数',
      line: 2,
      rbmCategoryId: 'OTHER',
      linkedProcess: null,
      suggestedWarning: 3,
      suggestedAction: 6,
      unit: '百分比',
    },
  ],
  unlinkedCriticalData: [],
  unmappedFields: [
    {
      path: 'study.epochs',
      field: 'epochs',
      scope: 'study',
      valueType: 'array',
      itemCount: 2,
      knownUsdmField: true,
      reason: '合法 USDM v4.0 字段，未纳入当前最小 CtQ/KRI/QTL 对齐子集；已透明保留提示，不阻断预检',
    },
  ],
  summary: {
    totalCandidates: 2,
    criticalDataCount: 0,
    ctqCount: 0,
    kriCount: 1,
    qtlCount: 1,
    unmappedFieldCount: 1,
  },
}

const USDM_DRAFT = {
  ok: true,
  dataSourceMode: 'synthetic',
  disclaimer: EMPTY_ACTIVE.disclaimer,
  draftId: 'DR-0001',
  approvalStatus: 'unapproved',
  studyCode: 'SYN-STUDY-001',
  studyTitle: PREVIEW_OK.studyTitle,
  sourceHash: PREVIEW_OK.sourceHash,
  unlinkedCriticalData: [],
  candidates: PREVIEW_OK.mappedCandidates,
  experimental: true,
  prototypeDisclaimer: PREVIEW_OK.prototypeDisclaimer,
  usdmVersion: '4.0',
  sourceFormat: 'usdm_v4_minimal_subset',
  autoApplied: false,
  unmappedFields: PREVIEW_OK.unmappedFields,
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><CtqPrelude /></MemoryRouter>
    </QueryClientProvider>,
  )
}

function respond(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }))
}

describe('CtqPrelude USDM v4.0 minimal subset preview (experimental)', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })

  it('keeps text mode default, previews synthetic USDM JSON read-only, and converts explicitly to unapproved draft', async () => {
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/api/ctq/usdm/preview')) return respond(PREVIEW_OK)
      if (init?.method === 'POST' && url.endsWith('/api/ctq/usdm/drafts')) return respond(USDM_DRAFT)
      if (url.includes('/api/ctq/versions')) return respond(EMPTY_VERSIONS)
      return respond(EMPTY_ACTIVE)
    })

    setup()
    await waitFor(() => expect(screen.getByLabelText('合成方案文本')).toBeInTheDocument())

    // Switch to experimental USDM tab
    fireEvent.click(screen.getByTestId('ctq-mode-usdm'))
    expect(screen.getByTestId('usdm-json-input')).toBeInTheDocument()
    expect(screen.getByTestId('usdm-create-draft')).toBeDisabled()

    // Fill built-in synthetic demo and run read-only preview
    fireEvent.click(screen.getByTestId('usdm-fill-demo'))
    const filled = (screen.getByTestId('usdm-json-input') as HTMLTextAreaElement).value
    expect(filled).toContain('SYN-STUDY-001')
    expect(filled).toContain('important_pd_proportion')

    fireEvent.click(screen.getByTestId('usdm-run-preview'))
    await waitFor(() => expect(screen.getByText(/hash-usdm-demo-001/)).toBeInTheDocument())
    expect(document.querySelector('[data-usdm-disclaimer="true"]')).toHaveTextContent('非完整 CDISC CORE 认证')
    expect(document.querySelector('[data-usdm-candidate-metric="important_pd_proportion"]')).not.toBeNull()
    expect(screen.getByText(/study\.epochs/)).toBeInTheDocument()
    expect(screen.getByTestId('usdm-create-draft')).not.toBeDisabled()
    expect(screen.queryByText(/草稿 DR-0001/)).not.toBeInTheDocument()

    // Explicitly convert to unapproved draft
    fireEvent.click(screen.getByTestId('usdm-create-draft'))
    await waitFor(() => expect(screen.getByText('草稿 DR-0001 · 未批准')).toBeInTheDocument())
    expect(screen.getByLabelText('接受 KRI-01')).toBeInTheDocument()
    expect(screen.queryByText(/已写入版本/)).not.toBeInTheDocument()
  })

  it('keeps draft creation disabled on NO_CANDIDATES and shows 422 error on invalid USDM', async () => {
    let callIdx = 0
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' && url.endsWith('/api/ctq/usdm/preview')) {
        callIdx += 1
        if (callIdx === 1) {
          return respond({
            ...PREVIEW_OK,
            valid: false,
            code: 'NO_CANDIDATES',
            message: 'USDM 文档未声明显式 rbmExtensions 监测候选',
            canCreateDraft: false,
            mappedCandidates: [],
            summary: { ...PREVIEW_OK.summary, totalCandidates: 0, kriCount: 0 },
          })
        }
        return respond({ ok: false, code: 'NON_SYNTHETIC_STUDY_CODE', message: 'study.id 必须以 SYN- 开头' }, 422)
      }
      if (url.includes('/api/ctq/versions')) return respond(EMPTY_VERSIONS)
      return respond(EMPTY_ACTIVE)
    })

    setup()
    await waitFor(() => expect(screen.getByTestId('ctq-mode-usdm')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('ctq-mode-usdm'))
    fireEvent.change(screen.getByTestId('usdm-json-input'), {
      target: { value: '{"usdmVersion":"4.0","study":{"id":"SYN-USDM-EMPTY-001","title":"t"}}' },
    })
    fireEvent.click(screen.getByTestId('usdm-run-preview'))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('NO_CANDIDATES'))
    expect(screen.getByTestId('usdm-create-draft')).toBeDisabled()

    // Editing JSON clears stale preview and triggers 422 on non-SYN input
    fireEvent.change(screen.getByTestId('usdm-json-input'), {
      target: { value: '{"usdmVersion":"4.0","study":{"id":"REAL-001","title":"t"}}' },
    })
    fireEvent.click(screen.getByTestId('usdm-run-preview'))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('NON_SYNTHETIC_STUDY_CODE'))
    expect(screen.getByTestId('usdm-create-draft')).toBeDisabled()
  })
})
