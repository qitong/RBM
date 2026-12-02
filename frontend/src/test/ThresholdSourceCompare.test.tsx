import { useState, type ReactNode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, waitFor, fireEvent, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ThresholdProvider } from '../context/ThresholdContext'
import AlertTracking from '../components/AlertTracking'
import ThresholdSourceCompare from '../components/ThresholdSourceCompare'

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>{children}</ThresholdProvider>
    </QueryClientProvider>
  )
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

const planLimit = {
  present: true,
  sourceLabel: 'CtQ 计划文件',
  recordId: 'MP-0001',
  unit: '百分比',
  warningThreshold: 4,
  actionThreshold: 9,
}

const versionLimit = {
  present: true,
  sourceLabel: 'RBQM 阈值版本',
  recordId: 'v1',
  unit: 'SD',
  warningThreshold: 2,
  actionThreshold: 3,
}

function sources(ctq: unknown, rbqm: unknown) {
  return {
    riskId: 'RSK-KRI-101',
    autoSelected: false,
    statement: '没有自动选择',
    ctqPlanFile: ctq,
    rbqmThresholdVersion: rbqm,
  }
}

function column(name: string) {
  return screen.getByRole('article', { name })
}

describe('ThresholdSourceCompare', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn())
  })

  it('shows both sources and says there is no automatic selection', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/threshold-sources')) return jsonResponse(envelope(sources(planLimit, versionLimit)))
      return jsonResponse({ ok: true, active: null })
    })
    render(<Harness><ThresholdSourceCompare riskId="RSK-KRI-101" /></Harness>)
    const section = await screen.findByRole('region', { name: '两套阈值只读对照' })
    expect(section).toHaveTextContent('没有自动选择')
    expect(within(section).queryByRole('button')).toBeNull()
    const plan = await screen.findByRole('article', { name: '来源：CtQ 计划文件' })
    const version = column('来源：RBQM 阈值版本')
    expect(plan).toHaveAttribute('data-present', 'true')
    expect(plan).toHaveAttribute('data-unit', planLimit.unit)
    expect(plan).toHaveAttribute('data-warning', String(planLimit.warningThreshold))
    expect(plan).toHaveAttribute('data-action', String(planLimit.actionThreshold))
    expect(version).toHaveAttribute('data-unit', versionLimit.unit)
    expect(version).toHaveAttribute('data-warning', String(versionLimit.warningThreshold))
    expect(version).toHaveAttribute('data-action', String(versionLimit.actionThreshold))
    expect(plan).not.toHaveTextContent(String(versionLimit.warningThreshold))
    expect(version).not.toHaveTextContent(String(planLimit.warningThreshold))
  })

  it('shows a gap and does not copy the other column into it', async () => {
    const stolen = {
      present: false,
      sourceLabel: 'CtQ 计划文件',
      gap: '缺口',
      warningThreshold: versionLimit.warningThreshold,
      actionThreshold: versionLimit.actionThreshold,
      unit: versionLimit.unit,
    }
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/threshold-sources')) return jsonResponse(envelope(sources(stolen, versionLimit)))
      return jsonResponse({ ok: true, active: null })
    })
    render(<Harness><ThresholdSourceCompare riskId="RSK-KRI-101" /></Harness>)
    const plan = await screen.findByRole('article', { name: '来源：CtQ 计划文件' })
    const version = screen.getByRole('article', { name: '来源：RBQM 阈值版本' })
    expect(plan).toHaveAttribute('data-present', 'false')
    expect(plan).toHaveTextContent('缺口')
    expect(plan).not.toHaveAttribute('data-warning')
    expect(plan).not.toHaveTextContent(String(versionLimit.warningThreshold))
    expect(plan).not.toHaveTextContent(String(versionLimit.actionThreshold))
    expect(version).toHaveAttribute('data-warning', String(versionLimit.warningThreshold))
    expect(within(plan).queryByRole('button')).toBeNull()
  })

  it('shows a gap when the version side is missing', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/threshold-sources')) {
        return jsonResponse(envelope(sources(planLimit, {
          present: false,
          sourceLabel: 'RBQM 阈值版本',
          gap: '缺口',
          warningThreshold: planLimit.warningThreshold,
          actionThreshold: planLimit.actionThreshold,
        })))
      }
      return jsonResponse({ ok: true, active: null })
    })
    render(<Harness><ThresholdSourceCompare riskId="RSK-KRI-101" /></Harness>)
    const version = await screen.findByRole('article', { name: '来源：RBQM 阈值版本' })
    expect(version).toHaveAttribute('data-present', 'false')
    expect(version).toHaveTextContent('缺口')
    expect(version).not.toHaveTextContent(String(planLimit.warningThreshold))
    expect(version).not.toHaveTextContent('预警界限')
  })

  it('does not fill either column when the read fails', async () => {
    vi.mocked(fetch).mockImplementation((input) => {
      const url = String(input)
      if (url.includes('/threshold-sources')) return Promise.reject(new Error('offline'))
      return jsonResponse({ ok: true, active: null })
    })
    render(<Harness><ThresholdSourceCompare riskId="RSK-KRI-101" /></Harness>)
    const section = await screen.findByRole('region', { name: '两套阈值只读对照' })
    await waitFor(() => expect(section).toHaveTextContent('没有用另一套存储填上'))
    expect(within(section).queryByRole('article')).toBeNull()
    expect(section).not.toHaveTextContent('预警界限')
  })

  it('opens from a synthetic risk and only reads', async () => {
    const calls: string[] = []
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/threshold-sources')) {
        return jsonResponse(envelope(sources(
          { present: false, sourceLabel: 'CtQ 计划文件', gap: '缺口' },
          { present: false, sourceLabel: 'RBQM 阈值版本', gap: '缺口' },
        )))
      }
      if (url.includes('/api/rbqm/risks/')) {
        return jsonResponse(envelope({
          risk: riskRow(),
          audits: [],
          boundThreshold: { traceable: false, label: '无法溯源' },
        }))
      }
      if (url.includes('/api/rbqm/risks')) return jsonResponse(envelope([riskRow()]))
      return jsonResponse({ ok: true, active: null })
    })
    render(<Harness><AlertTracking /></Harness>)
    const card = await waitFor(() => {
      const node = document.querySelector('[data-alert-id="RSK-KRI-101"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    fireEvent.click(within(card).getByRole('button', { name: '填写人工研判' }))
    const dialog = await screen.findByRole('dialog')
    const section = await within(dialog).findByRole('region', { name: '两套阈值只读对照' })
    expect(section).toHaveTextContent('没有自动选择')
    expect(within(section).getAllByText('缺口')).toHaveLength(2)
    expect(within(section).queryByRole('button')).toBeNull()
    expect(calls.some((line) => line.startsWith('POST') && line.includes('/threshold-sources'))).toBe(false)
    expect(calls.some((line) => line.includes('/threshold-sources'))).toBe(true)
  })
})

function riskRow() {
  return {
    id: 'RSK-KRI-101',
    studyId: 'SYN-STUDY-001',
    siteId: 'SYN-SITE-101',
    scope: 'site_kri',
    ctqId: 'CTQ-ICF',
    dimension: 'INFORMED CONSENT',
    title: '知情同意签署合规性',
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
    boundThreshold: { traceable: false, label: '无法溯源' },
  }
}
