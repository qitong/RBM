import { useState, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, waitFor, fireEvent, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ReviewPack from '../components/ReviewPack'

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
      exceedanceCount: 2,
      candidateStatus: '待确认',
      humanDecision: '未确认',
      generatedAt: candidate.generatedAt,
      studyQtlIds: ['RSK-QTL-001'],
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
    expect(pack.textContent).not.toContain('已确认')
    expect(pack.textContent).not.toContain('已升级')
  })
})
