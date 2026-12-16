import { useState, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, renderHook, waitFor, fireEvent, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ReviewPack from '../components/ReviewPack'
import { ApiError } from '../api/client'
import {
  SINGLE_REVIEW_ARCHIVE_WATERMARK,
  SYNTHETIC_REVIEW_WATERMARK,
  assertExportSubjectId,
  assertLiteralExportFormat,
  fetchReviewExport,
  isReviewExportPackage,
  isReviewSummaryItem,
  renderReviewMarkdown,
  useReviewList,
  useReviewPack,
  type ReviewExportPackage,
  type ReviewSummaryItem,
} from '../api/hooks'

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function envelope(data: unknown) {
  return {
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    disclaimer: '合成研究验证数据，非真实临床试验监查证据',
    fallbackActive: false,
    data,
  }
}

function jsonResponse(body: unknown) {
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
}

function risk(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-101',
    scope: 'site_kri',
    ctqId: 'CTQ-ICF',
    dimension: 'INFORMED CONSENT',
    title: id,
    metric: 'informed_consent_sd',
    metricValue: 3.5,
    unit: 'SD',
    level: 'action',
    status: 'Detected',
    configVersion: 'v1',
    rootCause: null,
    assignee: null,
    dueDate: null,
    actionSummary: null,
    effectivenessNote: null,
    taskId: null,
    capaId: null,
    ...extra,
  }
}

function evidence(extra: Record<string, unknown> = {}) {
  const missing = { entered: false, value: null, displayText: '未录入（证据缺口）' }
  return {
    autoInferenceDisabled: true,
    disclaimer: '不含自动根因推断，规则触发不等同于已证实根因',
    triggerFact: {
      metric: 'informed_consent_sd', metricValue: 3.5, level: 'action', scope: 'site_kri', siteId: 'SYN-SITE-101',
      observations: [], configVersion: 'v1', unit: 'SD', warningThreshold: 2, actionThreshold: 3, thresholdId: 'THR-KRI-ICF-V1',
    },
    auditTrail: [],
    humanAssessment: { sourceLabel: '人工录入研判', rootCause: missing, actionSummary: missing, effectivenessNote: missing },
    evidenceGaps: [
      { code: 'ROOT_CAUSE_MISSING', label: '根因未录入（证据缺口）', detail: '根因未录入（证据缺口）。' },
      { code: 'ACTION_SUMMARY_MISSING', label: '处置摘要未录入（证据缺口）', detail: '处置摘要未录入（证据缺口）。' },
      { code: 'EFFECTIVENESS_NOTE_MISSING', label: '有效性验证说明未录入（证据缺口）', detail: '有效性验证说明未录入（证据缺口）。' },
    ],
    ...extra,
  }
}

describe('ReviewPack', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  it('shows loading and then an error without borrowing another store', async () => {
    vi.mocked(fetch).mockReturnValue(new Promise(() => {}))
    const loading = render(<Harness><ReviewPack /></Harness>)
    expect(loading.getByText('加载中…')).toBeInTheDocument()
    loading.unmount()

    vi.mocked(fetch).mockRejectedValue(new Error('offline'))
    render(<Harness><ReviewPack /></Harness>)
    expect(await screen.findByText('无法加载复盘。未改用另一套阈值。')).toBeInTheDocument()
    expect(screen.queryByText('预警界限')).not.toBeInTheDocument()
    expect(String(vi.mocked(fetch).mock.calls)).not.toContain('/api/ctq')
  })

  it('copies the bound historical version for SYN-FICTION-MIST-001 KRI-01', async () => {
    const bound = {
      subjectId: 'RSK-KRI-01',
      subjectKind: 'risk',
      studyId: 'SYN-FICTION-MIST-001',
      candidateId: 'KRI-01',
      readOnly: true,
      traceable: true,
      configVersion: 'v-mist-1',
      unit: '百分比',
      warningThreshold: 4,
      actionThreshold: 9,
      thresholdId: 'THR-KRI-01-VMIST1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-18T03:00:00Z',
      studyQtlIds: [],
      rcaEvidence: evidence({
        triggerFact: { ...evidence().triggerFact, metric: 'overdue_consent_rate', metricValue: 9, configVersion: 'v-mist-1', unit: '百分比', warningThreshold: 4, actionThreshold: 9, thresholdId: 'THR-KRI-01-VMIST1' },
        auditTrail: [{ id: 'AUD-0005', eventType: 'RISK_DETECTED', actor: '合成规则引擎', timestamp: '2026-11-18T03:00:00Z', fromStatus: null, toStatus: 'Detected', note: '合成规则触发。' }],
      }),
    }
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/ctq') || url.includes('/api/rbqm/thresholds')) {
        return jsonResponse({
          ok: true,
          active: { legacyThresholdMap: [{ candidateId: 'KRI-01', unit: '百分比', warningThreshold: 1.5, actionThreshold: 12 }] },
          data: { rules: [{ unit: '百分比', warningThreshold: 1, actionThreshold: 2, configVersion: 'v-mist-2' }] },
        })
      }
      if (url.includes('/api/rbqm/reviews/KRI-01')) return jsonResponse(envelope(bound))
      if (url.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      }
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-01', {
            studyId: 'SYN-FICTION-MIST-001',
            candidateId: 'KRI-01',
            title: '逾期签署比例',
            metric: 'overdue_consent_rate',
            unit: '百分比',
            configVersion: 'v-mist-1',
            exceedanceCount: 1,
            generatedAt: '2026-11-18T03:00:00Z',
          }),
        ]))
      }
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 KRI-01' }))
    const pack = await waitFor(() => {
      const node = document.querySelector('[data-review-pack="RSK-KRI-01"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    expect(pack).toHaveAttribute('data-traceable', 'true')
    expect(pack).toHaveAttribute('data-config-version', 'v-mist-1')
    expect(pack).toHaveAttribute('data-unit', '百分比')
    expect(pack).toHaveAttribute('data-warning', '4')
    expect(pack).toHaveAttribute('data-action', '9')
    expect(pack).toHaveAttribute('data-human-decision', '未确认')
    expect(pack).toHaveTextContent('阈值版本 v-mist-1 · 单位 百分比 · 预警界限 4 · 行动界限 9')
    expect(pack).toHaveTextContent('人的决定 未确认')
    expect(pack).toHaveAttribute('data-qtl-count', '0')
    expect(pack).toHaveTextContent('研究级 QTL 条数 0')
    expect(pack).toHaveTextContent('越界次数 1')
    expect(pack).toHaveTextContent('生成时间 2026-11-18T03:00:00Z')
    expect(pack).toHaveTextContent('系统规则触发事实')
    expect(pack).toHaveTextContent('关联审计流转留痕')
    expect(pack).toHaveTextContent('AUD-0005')
    expect(pack).toHaveTextContent('人工录入研判')
    expect(pack).toHaveTextContent('根因：未录入（证据缺口）')
    expect(pack).toHaveTextContent('证据缺口')
    expect(pack).toHaveTextContent('不含自动根因推断，规则触发不等同于已证实根因')
    expect(pack).not.toHaveTextContent('已升级')
    expect(pack).not.toHaveTextContent('未记录')
    expect(pack).not.toHaveTextContent('RSK-QTL-001')
    expect(pack).not.toHaveTextContent('1.5')
    expect(pack).not.toHaveTextContent('12')
    expect(pack).not.toHaveTextContent('v-mist-2')
    expect(String(vi.mocked(fetch).mock.calls)).not.toContain('/api/ctq')
    expect(String(vi.mocked(fetch).mock.calls)).not.toContain('/api/rbqm/thresholds')
  })

  it('shows 无法溯源 when the version is missing or the study does not match', async () => {
    const untraceable = {
      subjectId: 'RSK-KRI-MISSING',
      subjectKind: 'risk',
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      readOnly: true,
      traceable: false,
      label: '无法溯源',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-03T00:00:00Z',
      studyQtlIds: ['RSK-QTL-001'],
      rcaEvidence: evidence({
        triggerFact: { ...evidence().triggerFact, configVersion: null, unit: null, warningThreshold: null, actionThreshold: null, thresholdId: null },
        evidenceGaps: [{ code: 'HISTORICAL_THRESHOLD_UNTRACEABLE', label: '历史阈值无法溯源', detail: '绑定版本或研究号无法溯源。' }, ...evidence().evidenceGaps],
      }),
    }
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/reviews/')) return jsonResponse(envelope({ ...untraceable, subjectId: url.split('/').pop() }))
      if (url.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      }
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-MISSING', {
            configVersion: 'v0',
            title: '版本缺失的合成信号',
            exceedanceCount: 1,
            generatedAt: '2026-11-03T00:00:00Z',
          }),
          risk('RSK-KRI-WRONG-STUDY', {
            studyId: 'SYN-STUDY-002',
            title: '研究号不符的合成信号',
            exceedanceCount: 1,
            generatedAt: '2026-11-04T00:00:00Z',
          }),
        ]))
      }
      return jsonResponse({
        active: { legacyThresholdMap: [{ warningThreshold: 8, actionThreshold: 9, unit: '百分比', candidateId: 'KRI-01' }] },
      })
    })

    render(<Harness><ReviewPack /></Harness>)
    for (const id of ['RSK-KRI-MISSING', 'RSK-KRI-WRONG-STUDY']) {
      fireEvent.click(await screen.findByRole('button', { name: `打开复盘 ${id}` }))
      const pack = await waitFor(() => {
        const node = document.querySelector(`[data-review-pack="${id}"]`)
        expect(node).toBeTruthy()
        return node as HTMLElement
      })
      expect(pack).toHaveAttribute('data-traceable', 'false')
      expect(pack).toHaveTextContent('无法溯源')
      expect(pack).toHaveTextContent('历史阈值无法溯源')
      expect(pack).toHaveTextContent('根因：未录入（证据缺口）')
      expect(pack).not.toHaveAttribute('data-warning')
      expect(pack).not.toHaveAttribute('data-action')
      expect(pack).not.toHaveAttribute('data-unit')
      expect(pack).not.toHaveTextContent('预警界限')
      expect(pack).toHaveAttribute('data-exceedance-count', '1')
      expect(pack).toHaveAttribute('data-generated-at', '2026-11-03T00:00:00Z')
      expect(pack).toHaveTextContent('越界次数 1')
      expect(pack).toHaveTextContent('生成时间 2026-11-03T00:00:00Z')
      expect(pack).not.toHaveTextContent('未记录')
      expect(pack.textContent).not.toContain('8')
      expect(pack.textContent).not.toContain('9')
    }
  })

  it('does not open a synthetic risk that has no recorded count or generation time', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/reviews/')) {
        return Promise.resolve(new Response(JSON.stringify({ code: 'REVIEW_NOT_OPENABLE' }), { status: 422 }))
      }
      if (url.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      }
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-101', { title: '知情同意签署合规性' }),
          risk('RSK-KRI-01', {
            studyId: 'SYN-FICTION-MIST-001',
            candidateId: 'KRI-01',
            title: '逾期签署比例',
            exceedanceCount: 1,
            generatedAt: '2026-11-18T03:00:00Z',
          }),
        ]))
      }
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack /></Harness>)
    const blocked = await screen.findByText('知情同意签署合规性')
    const card = blocked.closest('article') as HTMLElement
    expect(card).toHaveAttribute('data-openable', 'false')
    expect(card).toHaveTextContent('没有记下越界次数和生成时间，不能打开复盘。')
    expect(screen.queryByRole('button', { name: '打开复盘 RSK-KRI-101' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开复盘 KRI-01' })).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('未记录')
  })

  it('shows one pending candidate with count 2 and does not say it is confirmed', async () => {
    const candidate = {
      id: 'CAND-SYN-SITE-101-informed_consent_sd',
      status: 'pending_confirmation',
      studyId: 'SYN-STUDY-001',
      siteId: 'SYN-SITE-101',
      metric: 'informed_consent_sd',
      exceedanceCount: 2,
      generatedAt: '2026-11-24T08:00:01Z',
    }
    const review = {
      subjectId: candidate.id,
      subjectKind: 'candidate',
      studyId: 'SYN-STUDY-001',
      candidateId: candidate.id,
      readOnly: true,
      traceable: true,
      configVersion: 'v1',
      unit: 'SD',
      warningThreshold: 2,
      actionThreshold: 3,
      thresholdId: 'THR-KRI-ICF-V1',
      exceedanceCount: 2,
      candidateStatus: '待确认',
      humanDecision: '未确认',
      generatedAt: candidate.generatedAt,
      studyQtlIds: ['RSK-QTL-001'],
      rcaEvidence: evidence({
        triggerFact: { ...evidence().triggerFact, metricValue: null, scope: 'study_candidate', observations: [{ value: 3.5, observedAt: '2026-11-02' }, { value: 3.8, observedAt: '2026-11-09' }] },
        auditTrail: [{ id: 'AUD-0006', eventType: 'CANDIDATE_RECORDED', actor: '中央监查员-合成', timestamp: '2026-11-24T08:00:02Z', fromStatus: null, toStatus: 'pending_confirmation', note: '生成待人确认候选。' }],
      }),
    }
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/reviews/')) return jsonResponse(envelope(review))
      if (url.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [candidate], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      }
      if (url.includes('/api/rbqm/risks')) return jsonResponse(envelope([]))
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: `打开复盘 ${candidate.id}` }))
    const pack = await waitFor(() => {
      const node = document.querySelector(`[data-review-pack="${candidate.id}"]`)
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    expect(pack).toHaveAttribute('data-exceedance-count', '2')
    expect(pack).toHaveAttribute('data-candidate-status', '待确认')
    expect(pack).toHaveAttribute('data-human-decision', '未确认')
    expect(pack).toHaveAttribute('data-qtl-count', '1')
    expect(pack).toHaveTextContent('越界次数 2')
    expect(pack).toHaveTextContent('候选状态 待确认')
    expect(pack).toHaveTextContent('人的决定 未确认')
    expect(pack).toHaveTextContent('越界观测 3.5 · 2026-11-02')
    expect(pack).toHaveTextContent('越界观测 3.8 · 2026-11-09')
    expect(pack).toHaveTextContent('AUD-0006')
    expect(pack).toHaveTextContent('根因：未录入（证据缺口）')
    expect(pack.textContent).not.toContain('已确认')
    expect(pack.textContent).not.toContain('已升级')
  })

  it('shows complete historical assessment and no evidence gap', async () => {
    const entered = (value: string) => ({ entered: true, value, displayText: `人工录入研判：${value}` })
    const review = {
      subjectId: 'RSK-KRI-HIST', subjectKind: 'risk', studyId: 'SYN-STUDY-001', candidateId: null,
      readOnly: true, traceable: true, configVersion: 'v1', unit: 'SD', warningThreshold: 2, actionThreshold: 3,
      thresholdId: 'THR-KRI-ICF-V1',
      exceedanceCount: 1, candidateStatus: '未确认', humanDecision: '未确认', generatedAt: '2026-10-05T00:00:00Z', studyQtlIds: ['RSK-QTL-001'],
      rcaEvidence: evidence({
        auditTrail: [{ id: 'AUD-0004', eventType: 'TRANSITION', actor: '合成质量员甲', timestamp: '2026-10-20T00:00:00Z', fromStatus: 'Effectiveness_Check', toStatus: 'Closed', note: '历史合成例子已关闭。' }],
        humanAssessment: { sourceLabel: '人工录入研判', rootCause: entered('合成根因：旧版知情同意书仍在使用。'), actionSummary: entered('合成中心更换现行版本并复训。'), effectivenessNote: entered('合成复核：随后两次访视未再使用旧版。') },
        evidenceGaps: [],
      }),
    }
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/api/rbqm/reviews/')) return jsonResponse(envelope(review))
      if (url.includes('/api/rbqm/study-candidates')) return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      if (url.includes('/api/rbqm/risks')) return jsonResponse(envelope([risk('RSK-KRI-HIST', { exceedanceCount: 1, generatedAt: review.generatedAt })]))
      return jsonResponse(envelope(null))
    })
    render(<Harness><ReviewPack /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 RSK-KRI-HIST' }))
    const pack = await screen.findByText('无证据缺口')
    const article = pack.closest('[data-review-pack]') as HTMLElement
    expect(article).toHaveTextContent('AUD-0004')
    expect(article).toHaveTextContent('Effectiveness_Check → Closed')
    expect(article).toHaveTextContent('人工录入研判：合成根因：旧版知情同意书仍在使用。')
    expect(article).toHaveTextContent('人工录入研判：合成中心更换现行版本并复训。')
    expect(article).toHaveTextContent('人工录入研判：合成复核：随后两次访视未再使用旧版。')
  })

  it('accepts a non-SYN read only as untraceable and keeps one subject audit trail', async () => {
    const review = {
      subjectId: 'RSK-EXTERNAL', subjectKind: 'risk', studyId: 'OTHER-STUDY', candidateId: null,
      readOnly: true, traceable: false, label: '无法溯源', exceedanceCount: 1,
      candidateStatus: '未确认', humanDecision: '未确认', generatedAt: '2026-11-19T00:00:00Z', studyQtlIds: [],
      rcaEvidence: evidence({
        triggerFact: { ...evidence().triggerFact, configVersion: null, unit: null, warningThreshold: null, actionThreshold: null, thresholdId: null },
        auditTrail: [{ id: 'AUD-OWN', eventType: 'RISK_DETECTED', actor: '合成规则引擎', timestamp: '2026-11-19T00:00:00Z', fromStatus: null, toStatus: 'Detected', note: '当前主体。' }],
        evidenceGaps: [{ code: 'HISTORICAL_THRESHOLD_UNTRACEABLE', label: '历史阈值无法溯源', detail: '绑定版本或研究号无法溯源。' }, ...evidence().evidenceGaps],
      }),
    }
    vi.mocked(fetch).mockImplementation(() => jsonResponse(envelope(review)))
    const { result } = renderHook(() => useReviewPack('RSK-EXTERNAL'), { wrapper: Harness })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.rcaEvidence.auditTrail.map((item) => item.id)).toEqual(['AUD-OWN'])
    expect(result.current.data?.rcaEvidence.triggerFact.unit).toBeNull()
    expect(vi.mocked(fetch).mock.calls).toHaveLength(1)
    expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ headers: { Accept: 'application/json' } })
  })

  it('rejects an untraceable response that borrows a limit', async () => {
    const malformed = {
      subjectId: 'RSK-KRI-MISSING', subjectKind: 'risk', studyId: 'SYN-STUDY-001', candidateId: null,
      readOnly: true, traceable: false, label: '无法溯源', unit: 'SD', exceedanceCount: 1,
      candidateStatus: '未确认', humanDecision: '未确认', generatedAt: '2026-11-03T00:00:00Z', studyQtlIds: [],
      rcaEvidence: evidence({ triggerFact: { ...evidence().triggerFact, configVersion: null, unit: null, warningThreshold: null, actionThreshold: null, thresholdId: null } }),
    }
    vi.mocked(fetch).mockImplementation(() => jsonResponse(envelope(malformed)))
    const { result } = renderHook(() => useReviewPack('RSK-KRI-MISSING'), { wrapper: Harness })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
  })

  it('filters openable SYN-* reviews by multi-study, site, and evidence gap', async () => {
    const summaryRow = (overrides: Partial<ReviewSummaryItem> & { subjectId: string }): ReviewSummaryItem => {
      const base: ReviewSummaryItem = {
        subjectId: overrides.subjectId,
        subjectKind: 'risk',
        studyId: 'SYN-STUDY-001',
        candidateId: null,
        siteId: 'SYN-SITE-201',
        metric: 'informed_consent_sd',
        level: 'action',
        exceedanceCount: 1,
        traceable: true,
        configVersion: 'v1',
        unit: 'SD',
        warningThreshold: 2,
        actionThreshold: 3,
        thresholdId: 'THR-KRI-ICF-V1',
        candidateStatus: '未确认',
        humanDecision: '未确认',
        generatedAt: '2026-10-05T00:00:00Z',
        hasEvidenceGap: false,
        evidenceGapCount: 0,
        evidenceGapCodes: [],
        evidenceGaps: [],
        isSynthetic: true,
        readOnly: true,
        autoInferenceDisabled: true,
      }
      return { ...base, ...overrides }
    }

    const hist = summaryRow({ subjectId: 'RSK-KRI-HIST', siteId: 'SYN-SITE-201' })
    const mistGap = summaryRow({
      subjectId: 'RSK-KRI-01',
      studyId: 'SYN-FICTION-MIST-001',
      candidateId: 'KRI-01',
      siteId: 'SYN-SITE-101',
      metric: 'overdue_consent_rate',
      configVersion: 'v-mist-1',
      unit: '百分比',
      warningThreshold: 4,
      actionThreshold: 9,
      thresholdId: 'THR-KRI-01-VMIST1',
      generatedAt: '2026-11-18T03:00:00Z',
      hasEvidenceGap: true,
      evidenceGapCount: 3,
      evidenceGapCodes: ['ROOT_CAUSE_MISSING', 'ACTION_SUMMARY_MISSING', 'EFFECTIVENESS_NOTE_MISSING'],
      evidenceGaps: evidence().evidenceGaps,
    })
    const untraceableGap: ReviewSummaryItem = {
      subjectId: 'RSK-KRI-MISSING',
      subjectKind: 'risk',
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      siteId: 'SYN-SITE-401',
      metric: 'informed_consent_sd',
      level: 'action',
      exceedanceCount: 1,
      traceable: false,
      label: '无法溯源',
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-03T00:00:00Z',
      hasEvidenceGap: true,
      evidenceGapCount: 1,
      evidenceGapCodes: ['HISTORICAL_THRESHOLD_UNTRACEABLE'],
      evidenceGaps: [{ code: 'HISTORICAL_THRESHOLD_UNTRACEABLE', label: '历史阈值无法溯源', detail: '绑定版本或研究号无法溯源。' }],
      isSynthetic: true,
      readOnly: true,
      autoInferenceDisabled: true,
    }
    const wrongStudyGap: ReviewSummaryItem = {
      ...untraceableGap,
      subjectId: 'RSK-KRI-WRONG-STUDY',
      studyId: 'SYN-STUDY-002',
      siteId: 'SYN-SITE-402',
    }
    const allOpenable = [hist, untraceableGap, wrongStudyGap, mistGap]

    vi.mocked(fetch).mockImplementation((input) => {
      const rawUrl = String(input)
      if (rawUrl.startsWith('/api/rbqm/reviews') && !rawUrl.includes('/api/rbqm/reviews/')) {
        const parsed = new URL(rawUrl, 'http://localhost')
        const studies = parsed.searchParams.getAll('studyId').flatMap((s) => s.split(',')).filter(Boolean)
        const site = parsed.searchParams.get('siteId')
        const gap = parsed.searchParams.get('hasEvidenceGap')
        const filtered = allOpenable.filter((item) => {
          if (studies.length > 0 && !studies.includes(item.studyId)) return false
          if (site && item.siteId !== site) return false
          if (gap === 'true' && !item.hasEvidenceGap) return false
          if (gap === 'false' && item.hasEvidenceGap) return false
          return true
        })
        return jsonResponse(envelope(filtered))
      }
      if (rawUrl.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      }
      if (rawUrl.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-101', { title: '知情同意签署合规性' }),
          risk('RSK-KRI-HIST', { siteId: 'SYN-SITE-201', exceedanceCount: 1, generatedAt: '2026-10-05T00:00:00Z' }),
          risk('RSK-KRI-01', { studyId: 'SYN-FICTION-MIST-001', siteId: 'SYN-SITE-101', exceedanceCount: 1, generatedAt: '2026-11-18T03:00:00Z' }),
        ]))
      }
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack /></Harness>)
    expect(await screen.findByLabelText('可复盘记录只读筛选')).toBeInTheDocument()
    expect(document.querySelector('[data-filtered-review="RSK-KRI-101"]')).toBeNull()
    expect(screen.getByRole('button', { name: '导出缺口清单 Markdown' })).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('已导出 Markdown 摘要')

    fireEvent.change(screen.getByLabelText('研究筛选'), {
      target: { value: 'SYN-STUDY-001,SYN-FICTION-MIST-001' },
    })
    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'true' },
    })

    await waitFor(() => {
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-WRONG-STUDY"]')).toBeNull()
    })
    const untraceableRow = document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]') as HTMLElement
    expect(untraceableRow).toHaveTextContent('无法溯源')
    expect(untraceableRow).not.toHaveTextContent('SD')
    expect(untraceableRow).not.toHaveTextContent('预警界限')

    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'false' },
    })
    await waitFor(() => {
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeNull()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-MISSING"]')).toBeNull()
    })

    fireEvent.change(screen.getByLabelText('研究筛选'), {
      target: { value: 'SYN-FICTION-MIST-001' },
    })
    fireEvent.change(screen.getByLabelText('中心筛选'), {
      target: { value: 'SYN-SITE-101' },
    })
    fireEvent.change(screen.getByLabelText('证据缺口筛选'), {
      target: { value: 'all' },
    })
    await waitFor(() => {
      expect(document.querySelector('[data-filtered-review="RSK-KRI-01"]')).toBeTruthy()
      expect(document.querySelector('[data-filtered-review="RSK-KRI-HIST"]')).toBeNull()
    })
  })

  it('exports structured JSON and renders read-only print view with watermark for RSK-KRI-HIST', async () => {
    const entered = (value: string) => ({ entered: true, value, displayText: `人工录入研判：${value}` })
    const histReview = {
      subjectId: 'RSK-KRI-HIST',
      subjectKind: 'risk' as const,
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      readOnly: true,
      traceable: true,
      configVersion: 'v1',
      unit: 'SD',
      warningThreshold: 2,
      actionThreshold: 3,
      thresholdId: 'THR-KRI-ICF-V1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-10-05T00:00:00Z',
      studyQtlIds: ['RSK-QTL-001'],
      rcaEvidence: evidence({
        auditTrail: [{ id: 'AUD-0004', eventType: 'TRANSITION', actor: '合成质量员甲', timestamp: '2026-10-20T00:00:00Z', fromStatus: 'Effectiveness_Check', toStatus: 'Closed', note: '历史合成例子已关闭。' }],
        humanAssessment: {
          sourceLabel: '人工录入研判',
          rootCause: entered('合成根因：旧版知情同意书仍在使用。'),
          actionSummary: entered('合成中心更换现行版本并复训。'),
          effectivenessNote: entered('合成复核：随后两次访视未再使用旧版。'),
        },
        evidenceGaps: [],
      }) as ReviewExportPackage['rcaEvidence'],
    }
    const exportedPayload: ReviewExportPackage = {
      ...histReview,
      isSynthetic: true,
      dataSourceMode: 'synthetic',
      syntheticWatermark: SYNTHETIC_REVIEW_WATERMARK,
      exportedAt: '2026-12-14T05:00:00Z',
      readOnly: true,
      autoInferenceDisabled: true,
    }

    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:rbqm-review')
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    if (typeof window.print !== 'function') {
      Object.defineProperty(window, 'print', { configurable: true, writable: true, value: () => {} })
    }
    const printSnapshots: Array<{
      subjectId: string | null
      printedAt: string | null
      sheetInBody: boolean
      sheetText: string
      hasIsolatedMainView: boolean
      isolatedPackSubjectId: string | null
      fourColumnsPresent: boolean
    }> = []
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {
      const sheet = document.body.querySelector('.review-print-sheet')
      const isolatedMain = document.body.querySelector('[data-print-active="true"] .no-print-when-sheet')
      const isolatedPack = isolatedMain?.querySelector('[data-review-pack]')
      printSnapshots.push({
        subjectId: sheet?.getAttribute('data-review-print-view') ?? null,
        printedAt: sheet?.getAttribute('data-printed-at') ?? null,
        sheetInBody: Boolean(sheet && document.body.contains(sheet)),
        sheetText: sheet?.textContent ?? '',
        hasIsolatedMainView: Boolean(isolatedMain),
        isolatedPackSubjectId: isolatedPack?.getAttribute('data-review-pack') ?? null,
        fourColumnsPresent: Boolean(
          sheet?.querySelector('[aria-label="系统规则触发事实"]')
          && sheet?.querySelector('[aria-label="关联审计流转留痕"]')
          && sheet?.querySelector('[aria-label="人工录入研判"]')
          && sheet?.querySelector('[aria-label="证据缺口"]'),
        ),
      })
    })
    const exportedHook = vi.fn()

    const mistReview = {
      subjectId: 'RSK-KRI-01',
      subjectKind: 'risk' as const,
      studyId: 'SYN-FICTION-MIST-001',
      candidateId: 'KRI-01',
      readOnly: true,
      traceable: true,
      configVersion: 'v-mist-1',
      unit: '百分比',
      warningThreshold: 4,
      actionThreshold: 9,
      thresholdId: 'THR-KRI-01-VMIST1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-18T03:00:00Z',
      studyQtlIds: [],
      rcaEvidence: evidence({
        triggerFact: {
          ...evidence().triggerFact,
          metric: 'overdue_consent_rate',
          metricValue: 9,
          configVersion: 'v-mist-1',
          unit: '百分比',
          warningThreshold: 4,
          actionThreshold: 9,
          thresholdId: 'THR-KRI-01-VMIST1',
        },
        auditTrail: [{
          id: 'AUD-0005',
          eventType: 'RISK_DETECTED',
          actor: '合成规则引擎',
          timestamp: '2026-11-18T03:00:00Z',
          fromStatus: null,
          toStatus: 'Detected',
          note: '合成规则触发。',
        }],
      }) as ReviewExportPackage['rcaEvidence'],
    }

    const summaryRows: ReviewSummaryItem[] = [
      {
        subjectId: 'RSK-KRI-HIST',
        subjectKind: 'risk',
        studyId: 'SYN-STUDY-001',
        candidateId: null,
        siteId: 'SYN-SITE-201',
        metric: 'informed_consent_sd',
        level: 'action',
        exceedanceCount: 1,
        traceable: true,
        configVersion: 'v1',
        unit: 'SD',
        warningThreshold: 2,
        actionThreshold: 3,
        thresholdId: 'THR-KRI-ICF-V1',
        candidateStatus: '未确认',
        humanDecision: '未确认',
        generatedAt: histReview.generatedAt,
        hasEvidenceGap: false,
        evidenceGapCount: 0,
        evidenceGapCodes: [],
        evidenceGaps: [],
        isSynthetic: true,
        readOnly: true,
        autoInferenceDisabled: true,
      },
      {
        subjectId: 'RSK-KRI-01',
        subjectKind: 'risk',
        studyId: 'SYN-FICTION-MIST-001',
        candidateId: 'KRI-01',
        siteId: 'SYN-SITE-101',
        metric: 'overdue_consent_rate',
        level: 'action',
        exceedanceCount: 1,
        traceable: true,
        configVersion: 'v-mist-1',
        unit: '百分比',
        warningThreshold: 4,
        actionThreshold: 9,
        thresholdId: 'THR-KRI-01-VMIST1',
        candidateStatus: '未确认',
        humanDecision: '未确认',
        generatedAt: mistReview.generatedAt,
        hasEvidenceGap: true,
        evidenceGapCount: 3,
        evidenceGapCodes: ['ROOT_CAUSE_MISSING', 'ACTION_SUMMARY_MISSING', 'EFFECTIVENESS_NOTE_MISSING'],
        evidenceGaps: evidence().evidenceGaps,
        isSynthetic: true,
        readOnly: true,
        autoInferenceDisabled: true,
      },
    ]

    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.startsWith('/api/rbqm/reviews') && !url.includes('/api/rbqm/reviews/')) {
        return jsonResponse(envelope(summaryRows))
      }
      if (url.includes('/api/rbqm/reviews/RSK-KRI-HIST/export')) return jsonResponse(exportedPayload)
      if (url.includes('/api/rbqm/reviews/RSK-KRI-HIST')) return jsonResponse(envelope(histReview))
      if (url.includes('/api/rbqm/reviews/RSK-KRI-01')) return jsonResponse(envelope(mistReview))
      if (url.includes('/api/rbqm/study-candidates')) return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: ['RSK-QTL-001'] }))
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-HIST', { siteId: 'SYN-SITE-201', exceedanceCount: 1, generatedAt: histReview.generatedAt }),
          risk('RSK-KRI-01', { studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', siteId: 'SYN-SITE-101', exceedanceCount: 1, generatedAt: mistReview.generatedAt }),
        ]))
      }
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack onExported={exportedHook} /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 RSK-KRI-HIST' }))
    expect(await screen.findByRole('button', { name: '导出结构化 JSON' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导出 Markdown 摘要' })).toBeInTheDocument()
    expect(printSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '导出结构化 JSON' }))
    await waitFor(() => expect(exportedHook).toHaveBeenCalledTimes(1))
    expect(exportedHook.mock.calls[0][0]).toEqual({
      filename: 'rbqm-review-RSK-KRI-HIST.json',
      payload: exportedPayload,
    })
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByText('已导出结构化 JSON：rbqm-review-RSK-KRI-HIST.json')).toBeInTheDocument()

    // Path 1: First print click on an already-open review detail view
    fireEvent.click(screen.getByRole('button', { name: '打印只读复盘视图' }))
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(1))
    expect(printSnapshots).toHaveLength(1)
    expect(printSnapshots[0].sheetInBody).toBe(true)
    expect(printSnapshots[0].subjectId).toBe('RSK-KRI-HIST')
    expect(printSnapshots[0].printedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
    expect(printSnapshots[0].sheetText).toContain('主体 ID：RSK-KRI-HIST')
    expect(printSnapshots[0].sheetText).toContain(SYNTHETIC_REVIEW_WATERMARK)
    expect(printSnapshots[0].sheetText).toContain(`打印视图时间戳：${String(printSnapshots[0].printedAt)}`)
    expect(printSnapshots[0].sheetText).toContain('AUD-0004')
    expect(printSnapshots[0].sheetText).toContain('人工录入研判：合成根因：旧版知情同意书仍在使用。')
    expect(printSnapshots[0].sheetText).toContain('无证据缺口')
    expect(printSnapshots[0].fourColumnsPresent).toBe(true)
    expect(printSnapshots[0].hasIsolatedMainView).toBe(true)
    expect(printSnapshots[0].isolatedPackSubjectId).toBe('RSK-KRI-HIST')

    const printSheet = await screen.findByLabelText('只读复盘打印视图')
    expect(printSheet).toHaveTextContent(SYNTHETIC_REVIEW_WATERMARK)
    expect(printSheet).toHaveTextContent('复盘生成时间：2026-10-05T00:00:00Z')
    expect(printSheet).toHaveTextContent('打印视图时间戳：')
    expect(printSheet).toHaveTextContent('阈值版本 v1 · 单位 SD · 预警界限 2 · 行动界限 3')
    expect(printSheet).toHaveTextContent('AUD-0004')
    expect(printSheet).toHaveTextContent('人工录入研判：合成根因：旧版知情同意书仍在使用。')
    expect(printSheet).toHaveTextContent('无证据缺口')
    expect(printSheet).toHaveTextContent('不含自动根因推断，规则触发不等同于已证实根因')
    expect(printSheet).not.toHaveTextContent('未记录')

    // Collapsing preview does not invoke window.print again
    fireEvent.click(screen.getByRole('button', { name: '收起打印视图' }))
    expect(printSpy).toHaveBeenCalledTimes(1)

    // Path 2: Clicking row-level "打印视图" on another record not currently open in detail view
    fireEvent.click(await screen.findByRole('button', { name: '打印视图 RSK-KRI-01' }))
    await waitFor(() => expect(printSpy).toHaveBeenCalledTimes(2))
    expect(printSnapshots).toHaveLength(2)
    expect(printSnapshots[1].sheetInBody).toBe(true)
    expect(printSnapshots[1].subjectId).toBe('RSK-KRI-01')
    expect(printSnapshots[1].printedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)
    expect(printSnapshots[1].sheetText).toContain('主体 ID：RSK-KRI-01')
    expect(printSnapshots[1].sheetText).toContain(SYNTHETIC_REVIEW_WATERMARK)
    expect(printSnapshots[1].sheetText).toContain(`打印视图时间戳：${String(printSnapshots[1].printedAt)}`)
    expect(printSnapshots[1].sheetText).toContain('阈值版本 v-mist-1 · 单位 百分比 · 预警界限 4 · 行动界限 9')
    expect(printSnapshots[1].sheetText).toContain('AUD-0005')
    expect(printSnapshots[1].sheetText).toContain('根因：未录入（证据缺口）')
    expect(printSnapshots[1].fourColumnsPresent).toBe(true)
    expect(printSnapshots[1].hasIsolatedMainView).toBe(true)
    expect(printSnapshots[1].isolatedPackSubjectId).toBe('RSK-KRI-01')

    printSpy.mockRestore()
    createObjectUrlSpy.mockRestore()
    revokeObjectUrlSpy.mockRestore()
  })

  it('refuses 422 or malformed exports without forging a local JSON file and enforces SYN-* contracts', async () => {
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:should-not-create')
    const exportedHook = vi.fn()
    const mistReview = {
      subjectId: 'RSK-KRI-01',
      subjectKind: 'risk',
      studyId: 'SYN-FICTION-MIST-001',
      candidateId: 'KRI-01',
      readOnly: true,
      traceable: true,
      configVersion: 'v-mist-1',
      unit: '百分比',
      warningThreshold: 4,
      actionThreshold: 9,
      thresholdId: 'THR-KRI-01-VMIST1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-18T03:00:00Z',
      studyQtlIds: [],
      rcaEvidence: evidence({
        triggerFact: { ...evidence().triggerFact, metric: 'overdue_consent_rate', metricValue: 9, configVersion: 'v-mist-1', unit: '百分比', warningThreshold: 4, actionThreshold: 9, thresholdId: 'THR-KRI-01-VMIST1' },
      }),
    }

    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/export')) {
        return Promise.resolve(new Response(
          JSON.stringify({ ok: false, code: 'REVIEW_NOT_OPENABLE', message: '这条记录没有记下越界次数和生成时间，未导出复盘包。' }),
          { status: 422 },
        ))
      }
      if (url.includes('/api/rbqm/reviews/')) return jsonResponse(envelope(mistReview))
      if (url.includes('/api/rbqm/study-candidates')) return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: [] }))
      if (url.includes('/api/rbqm/risks')) return jsonResponse(envelope([risk('RSK-KRI-01', { studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', exceedanceCount: 1, generatedAt: mistReview.generatedAt })]))
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack onExported={exportedHook} /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 KRI-01' }))
    fireEvent.click(await screen.findByRole('button', { name: '导出结构化 JSON' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('REVIEW_NOT_OPENABLE')
    expect(alert).not.toHaveTextContent('未记录')
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
    expect(exportedHook).not.toHaveBeenCalled()

    await expect(fetchReviewExport('RSK-KRI-101')).rejects.toMatchObject({ status: 422 })

    expect(isReviewSummaryItem({
      subjectId: 'RSK-KRI-MISSING',
      subjectKind: 'risk',
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      siteId: 'SYN-SITE-401',
      metric: 'informed_consent_sd',
      level: 'action',
      exceedanceCount: 1,
      traceable: false,
      label: '无法溯源',
      unit: 'SD',
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-03T00:00:00Z',
      hasEvidenceGap: true,
      evidenceGapCount: 1,
      evidenceGapCodes: ['HISTORICAL_THRESHOLD_UNTRACEABLE'],
      evidenceGaps: [{ code: 'HISTORICAL_THRESHOLD_UNTRACEABLE', label: '历史阈值无法溯源', detail: '绑定版本或研究号无法溯源。' }],
      isSynthetic: true,
      readOnly: true,
      autoInferenceDisabled: true,
    })).toBe(false)

    expect(isReviewExportPackage({
      ...mistReview,
      studyId: 'REAL-STUDY-01',
      isSynthetic: true,
      dataSourceMode: 'synthetic',
      syntheticWatermark: SYNTHETIC_REVIEW_WATERMARK,
      exportedAt: '2026-12-14T05:00:00Z',
      autoInferenceDisabled: true,
    })).toBe(false)

    vi.mocked(fetch).mockImplementation(() =>
      Promise.resolve(new Response(JSON.stringify({ ok: false, code: 'NON_SYNTHETIC_STUDY', message: '仅允许筛选 SYN-* 完全合成研究复盘，非合成研究请求已拒绝。' }), { status: 422 })),
    )
    const { result } = renderHook(() => useReviewList({ studyIds: ['REAL-STUDY-01'] }), { wrapper: Harness })
    await waitFor(() => expect(result.current.isError).toBe(true))

    createObjectUrlSpy.mockRestore()
  })

  it('fails closed without downloading JSON when export response has clinical mode, tampered watermark, or invalid exportedAt, and never prints on 422 row load failure', async () => {
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:must-not-download')
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    if (typeof window.print !== 'function') {
      Object.defineProperty(window, 'print', { configurable: true, writable: true, value: () => {} })
    }
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {})
    const exportedHook = vi.fn()

    const validExportBase = {
      subjectId: 'RSK-KRI-01',
      subjectKind: 'risk' as const,
      studyId: 'SYN-FICTION-MIST-001',
      candidateId: 'KRI-01',
      readOnly: true as const,
      traceable: true,
      configVersion: 'v-mist-1',
      unit: '百分比',
      warningThreshold: 4,
      actionThreshold: 9,
      thresholdId: 'THR-KRI-01-VMIST1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-18T03:00:00Z',
      studyQtlIds: [],
      rcaEvidence: evidence({
        triggerFact: {
          ...evidence().triggerFact,
          metric: 'overdue_consent_rate',
          metricValue: 9,
          configVersion: 'v-mist-1',
          unit: '百分比',
          warningThreshold: 4,
          actionThreshold: 9,
          thresholdId: 'THR-KRI-01-VMIST1',
        },
      }),
      isSynthetic: true as const,
      dataSourceMode: 'synthetic' as const,
      syntheticWatermark: SYNTHETIC_REVIEW_WATERMARK,
      exportedAt: '2026-12-14T05:00:00Z',
      autoInferenceDisabled: true as const,
    }

    expect(isReviewExportPackage(validExportBase)).toBe(true)
    expect(isReviewExportPackage({ ...validExportBase, exportedAt: '2026-12-14T05:00:00.250+00:00' })).toBe(true)

    const malformedPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: 'clinical dataSourceMode', payload: { ...validExportBase, dataSourceMode: 'clinical' } },
      { label: 'missing dataSourceMode', payload: { ...validExportBase, dataSourceMode: undefined } },
      { label: 'tampered watermark containing SYN-*', payload: { ...validExportBase, syntheticWatermark: '篡改水印（SYN-*）非官方声明' } },
      { label: 'non-timestamp exportedAt', payload: { ...validExportBase, exportedAt: 'invalid-time' } },
      { label: 'non-UTC exportedAt offset', payload: { ...validExportBase, exportedAt: '2026-12-14T05:00:00+08:00' } },
      { label: 'impossible calendar date exportedAt', payload: { ...validExportBase, exportedAt: '2026-02-30T05:00:00Z' } },
      { label: 'non-synthetic flag', payload: { ...validExportBase, isSynthetic: false } },
      { label: 'readOnly false', payload: { ...validExportBase, readOnly: false } },
      { label: 'autoInferenceDisabled false', payload: { ...validExportBase, autoInferenceDisabled: false } },
    ]

    for (const bad of malformedPayloads) {
      expect(isReviewExportPackage(bad.payload), bad.label).toBe(false)
    }

    let currentBadExport = malformedPayloads[0].payload
    const brokenRow: ReviewSummaryItem = {
      subjectId: 'RSK-KRI-BROKEN',
      subjectKind: 'risk',
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      siteId: 'SYN-SITE-101',
      metric: 'informed_consent_sd',
      level: 'action',
      exceedanceCount: 1,
      traceable: true,
      configVersion: 'v1',
      unit: 'SD',
      warningThreshold: 2,
      actionThreshold: 3,
      thresholdId: 'THR-KRI-ICF-V1',
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-11-18T03:00:00Z',
      hasEvidenceGap: true,
      evidenceGapCount: 3,
      evidenceGapCodes: ['ROOT_CAUSE_MISSING', 'ACTION_SUMMARY_MISSING', 'EFFECTIVENESS_NOTE_MISSING'],
      evidenceGaps: evidence().evidenceGaps,
      isSynthetic: true,
      readOnly: true,
      autoInferenceDisabled: true,
    }

    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.startsWith('/api/rbqm/reviews') && !url.includes('/api/rbqm/reviews/')) {
        return jsonResponse(envelope([brokenRow]))
      }
      if (url.includes('/api/rbqm/reviews/RSK-KRI-01/export')) {
        return jsonResponse(currentBadExport)
      }
      if (url.includes('/api/rbqm/reviews/RSK-KRI-BROKEN')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: false, code: 'REVIEW_NOT_OPENABLE' }), { status: 422 }))
      }
      if (url.includes('/api/rbqm/reviews/')) {
        return jsonResponse(envelope(validExportBase))
      }
      if (url.includes('/api/rbqm/study-candidates')) {
        return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: [] }))
      }
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-01', {
            studyId: 'SYN-FICTION-MIST-001',
            candidateId: 'KRI-01',
            exceedanceCount: 1,
            generatedAt: validExportBase.generatedAt,
          }),
        ]))
      }
      return jsonResponse(envelope(null))
    })

    render(<Harness><ReviewPack onExported={exportedHook} /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 KRI-01' }))
    const exportBtn = await screen.findByRole('button', { name: '导出结构化 JSON' })

    for (const bad of malformedPayloads.slice(0, 4)) {
      currentBadExport = bad.payload
      fireEvent.click(exportBtn)
      const alert = await screen.findByRole('alert')
      expect(alert).toHaveAttribute('data-review-export-error', 'true')
      expect(alert).toHaveTextContent('无法导出只读复盘 JSON，未生成本地文件。')
      expect(createObjectUrlSpy).not.toHaveBeenCalled()
      expect(anchorClickSpy).not.toHaveBeenCalled()
      expect(exportedHook).not.toHaveBeenCalled()
    }

    // Row print trigger on a record that fails with 422 must never invoke window.print
    fireEvent.click(await screen.findByRole('button', { name: '打印视图 RSK-KRI-BROKEN' }))
    expect(await screen.findByText('无法加载这条复盘。未改用另一套阈值。')).toBeInTheDocument()
    expect(printSpy).not.toHaveBeenCalled()

    printSpy.mockRestore()
    anchorClickSpy.mockRestore()
    createObjectUrlSpy.mockRestore()
  })

  it('downloads a markdown archive from format=markdown and fails closed without a local file on 422', async () => {
    const blobs: Blob[] = []
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((value) => {
      blobs.push(value as Blob)
      return 'blob:review-md'
    })
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const markdownHook = vi.fn()
    const histReview = {
      subjectId: 'RSK-KRI-HIST',
      subjectKind: 'risk' as const,
      studyId: 'SYN-STUDY-001',
      candidateId: null,
      readOnly: true as const,
      traceable: true,
      configVersion: 'v1',
      unit: 'SD',
      warningThreshold: 2,
      actionThreshold: 3,
      thresholdId: 'THR-KRI-ICF-V1',
      exceedanceCount: 1,
      candidateStatus: '未确认',
      humanDecision: '未确认',
      generatedAt: '2026-10-05T00:00:00Z',
      studyQtlIds: ['RSK-QTL-001'],
      rcaEvidence: evidence({
        triggerFact: {
          ...evidence().triggerFact,
          siteId: 'SYN-SITE-201',
          configVersion: 'v1',
          unit: 'SD',
          warningThreshold: 2,
          actionThreshold: 3,
          thresholdId: 'THR-KRI-ICF-V1',
        },
        auditTrail: [{
          id: 'AUD-0004',
          eventType: 'TRANSITION',
          actor: '合成质量员甲',
          timestamp: '2026-10-20T00:00:00Z',
          fromStatus: 'Effectiveness_Check',
          toStatus: 'Closed',
          note: '历史合成例子已关闭。',
        }],
        humanAssessment: {
          sourceLabel: '人工录入研判',
          rootCause: { entered: true, value: '合成根因：旧版知情同意书仍在使用。', displayText: '人工录入研判：合成根因：旧版知情同意书仍在使用。' },
          actionSummary: { entered: true, value: '合成中心更换现行版本并复训。', displayText: '人工录入研判：合成中心更换现行版本并复训。' },
          effectivenessNote: { entered: true, value: '合成复核：随后两次访视未再使用旧版。', displayText: '人工录入研判：合成复核：随后两次访视未再使用旧版。' },
        },
        evidenceGaps: [],
      }),
    }
    const exportedAt = '2026-12-16T06:00:00Z'
    const markdown = renderReviewMarkdown({ ...histReview, isSynthetic: true, autoInferenceDisabled: true, exportedAt })
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/export?format=markdown')) {
        return jsonResponse({
          ok: true,
          isSynthetic: true,
          dataSourceMode: 'synthetic',
          readOnly: true,
          autoInferenceDisabled: true,
          siteScoringDisabled: true,
          format: 'markdown',
          filename: 'rbqm-review-RSK-KRI-HIST.md',
          contentType: 'text/markdown; charset=utf-8',
          exportedAt,
          subjectId: 'RSK-KRI-HIST',
          markdown,
        })
      }
      if (url.includes('/api/rbqm/reviews/RSK-KRI-HIST')) return jsonResponse(envelope(histReview))
      if (url.startsWith('/api/rbqm/reviews')) return jsonResponse(envelope([]))
      if (url.includes('/api/rbqm/study-candidates')) return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: [] }))
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-HIST', { siteId: 'SYN-SITE-201', exceedanceCount: 1, generatedAt: histReview.generatedAt }),
        ]))
      }
      if (url.includes('/api/rbqm/review-summary')) return jsonResponse(envelope(null))
      return jsonResponse(envelope(null))
    })

    expect(() => assertLiteralExportFormat('MARKDOWN')).toThrowError(ApiError)
    expect(() => assertLiteralExportFormat('')).toThrowError(ApiError)
    expect(() => assertLiteralExportFormat('   ')).toThrowError(ApiError)
    expect(() => assertExportSubjectId(' RSK-KRI-HIST')).toThrowError(ApiError)

    render(<Harness><ReviewPack onMarkdownExported={markdownHook} /></Harness>)
    fireEvent.click(await screen.findByRole('button', { name: '打开复盘 RSK-KRI-HIST' }))
    fireEvent.click(await screen.findByRole('button', { name: '导出 Markdown 摘要' }))
    await waitFor(() => expect(markdownHook).toHaveBeenCalledTimes(1))
    expect(markdownHook.mock.calls[0][0].filename).toBe('rbqm-review-RSK-KRI-HIST.md')
    expect(blobs).toHaveLength(1)
    expect(blobs[0].type).toBe('text/markdown; charset=utf-8')
    expect(await blobs[0].text()).toContain(SINGLE_REVIEW_ARCHIVE_WATERMARK)
    expect(await blobs[0].text()).toContain('thresholdId: THR-KRI-ICF-V1')
    expect(screen.getByText('已导出 Markdown 摘要：rbqm-review-RSK-KRI-HIST.md')).toBeInTheDocument()

    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/export')) {
        return Promise.resolve(new Response(
          JSON.stringify({ ok: false, code: 'REVIEW_NOT_OPENABLE', message: '这条记录没有记下越界次数和生成时间，未导出复盘包。' }),
          { status: 422 },
        ))
      }
      if (url.includes('/api/rbqm/reviews/RSK-KRI-HIST')) return jsonResponse(envelope(histReview))
      if (url.includes('/api/rbqm/study-candidates')) return jsonResponse(envelope({ pending: [], studyLevel: [], studyQtlIds: [] }))
      if (url.includes('/api/rbqm/risks')) {
        return jsonResponse(envelope([
          risk('RSK-KRI-HIST', { siteId: 'SYN-SITE-201', exceedanceCount: 1, generatedAt: histReview.generatedAt }),
        ]))
      }
      return jsonResponse(envelope(null))
    })
    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown 摘要' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('REVIEW_NOT_OPENABLE')
    expect(blobs).toHaveLength(1)

    createObjectUrlSpy.mockRestore()
    revokeObjectUrlSpy.mockRestore()
  })
})
