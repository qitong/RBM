import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CtqPrelude from '../components/CtqPrelude'
import { ThresholdProvider, useThresholds } from '../context/ThresholdContext'
import {
  BLOCKING_PREVIEW_LABEL,
  SYNTHETIC_PREVIEW_BANNER,
  computeCtqVersionPreview,
  verifyPreviewPayload,
} from '../ctq/versionPreview'

function respond(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  )
}

function ThresholdProbe() {
  const { categories, checkApprovedMetric } = useThresholds()
  const safety = categories.find((item) => item.id === 'SAFETY REPORTING')
  const consent = categories.find((item) => item.id === 'INFORMED CONSENT')
  return (
    <div
      data-testid="threshold-probe"
      data-safety={`${safety?.warningThreshold}/${safety?.actionThreshold}/${Boolean(safety?.presetFromPlan)}`}
      data-consent={`${consent?.warningThreshold}/${consent?.actionThreshold}/${Boolean(consent?.presetFromPlan)}`}
      data-percent-gate={String(checkApprovedMetric(9, 'KRI-01'))}
    />
  )
}

function Harness({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return (
    <QueryClientProvider client={client}>
      <ThresholdProvider>
        <MemoryRouter>
          {children}
          <ThresholdProbe />
        </MemoryRouter>
      </ThresholdProvider>
    </QueryClientProvider>
  )
}

describe('CtqVersionPreview logic and /ctq-plan panel', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn())
  })

  it('Positive 1: computes SYN-FICTION-MIST-001 v-mist-1 -> v-mist-2 grade migrations with % preserved and inclusive bounds', () => {
    const outcome = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'v-mist-1',
        status: 'approved',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-01',
            metric: 'overdue_consent_rate',
            title: '逾期签署比例',
            rbmCategoryId: 'INFORMED CONSENT',
            warningThreshold: 4,
            actionThreshold: 9,
            unit: '%',
          },
        ],
      },
      targetVersion: {
        versionId: 'v-mist-2',
        status: 'draft',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-01',
            metric: 'overdue_consent_rate',
            title: '逾期签署比例',
            rbmCategoryId: 'INFORMED CONSENT',
            warningThreshold: 1,
            actionThreshold: 2,
            unit: '%',
          },
        ],
      },
      observations: [
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', value: 1.5, unit: '%' },
        { siteId: 'SYN-SITE-02', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', value: 4.0, unit: '%' },
        { siteId: 'SYN-SITE-03', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', value: 9.0, unit: '%' },
      ],
    })

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.data.isSynthetic).toBe(true)
    expect(outcome.data.readOnly).toBe(true)
    expect(outcome.data.autoApplied).toBe(false)
    const rule = outcome.data.ruleComparisons[0]
    expect(rule.unit).toBe('%')
    expect(rule.baseBounds.formattedWarning).toBe('4%')
    expect(rule.baseBounds.formattedAction).toBe('9%')
    expect(rule.targetBounds.formattedWarning).toBe('1%')
    expect(rule.targetBounds.formattedAction).toBe('2%')
    expect(rule.siteImpacts.map((s) => [s.formattedValue, s.transitionLabel, s.direction])).toEqual([
      ['1.5%', '正常 -> 预警', 'escalated'],
      ['4.0%', '预警 -> 行动', 'escalated'],
      ['9.0%', '行动 -> 行动', 'unchanged'],
    ])
  })

  it('Positive 2: computes bidirectional SD rule migrations for pre-approval and pre-rollback while rejecting extra % rules', () => {
    const sdTighten = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-SD-001',
      baseVersion: {
        versionId: 'MP-0001',
        studyId: 'SYN-FICTION-SD-001',
        rules: [
          {
            candidateId: 'KRI-02',
            rbmCategoryId: 'SAFETY REPORTING',
            warningThreshold: 2,
            actionThreshold: 3,
            unit: 'SD',
          },
        ],
      },
      targetVersion: {
        versionId: 'DR-0002',
        studyId: 'SYN-FICTION-SD-001',
        rules: [
          {
            candidateId: 'KRI-02',
            rbmCategoryId: 'SAFETY REPORTING',
            warningThreshold: 1.5,
            actionThreshold: 2.5,
            unit: 'SD',
          },
        ],
      },
      observations: [
        { siteId: 'SYN-SITE-SD-01', studyId: 'SYN-FICTION-SD-001', value: 1.6, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-02', studyId: 'SYN-FICTION-SD-001', value: -2.5, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-03', studyId: 'SYN-FICTION-SD-001', value: 3.0, unit: 'SD' },
      ],
    })
    expect(sdTighten.ok).toBe(true)
    if (sdTighten.ok) {
      const rule = sdTighten.data.ruleComparisons[0]
      expect(rule.unit).toBe('SD')
      expect(rule.siteImpacts.map((s) => [s.formattedValue, s.transitionLabel])).toEqual([
        ['1.6 SD', '正常 -> 预警'],
        ['-2.5 SD', '预警 -> 行动'],
        ['3.0 SD', '行动 -> 行动'],
      ])
    }

    const extraPercent = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'v-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-02',
            metric: 'extra_percent_metric',
            rbmCategoryId: 'VISIT SCHEDULE',
            warningThreshold: 2,
            actionThreshold: 5,
            unit: '%',
          },
        ],
      },
      targetVersion: {
        versionId: 'v-2',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-02',
            metric: 'extra_percent_metric',
            rbmCategoryId: 'VISIT SCHEDULE',
            warningThreshold: 1,
            actionThreshold: 3,
            unit: '%',
          },
        ],
      },
      observations: [{ siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 2, unit: '%' }],
    })
    expect(extraPercent.ok).toBe(false)
    if (!extraPercent.ok && extraPercent.kind === 'blocked') {
      expect(extraPercent.blockingLabel).toBe(BLOCKING_PREVIEW_LABEL)
    }
  })

  it('Negative 1: fails closed with exact copy on missing unit, SD/% mixing, study mismatch, non-SYN IDs, or tampered payload', () => {
    const cases = [
      // Missing unit
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 1.5, unit: '%' }],
      }),
      // Mixing SD into overdue_consent_rate (KRI-01)
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 2.5, unit: '%' }],
      }),
      // Study mismatch
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'SYN-OTHER-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 1.5, unit: '%' }],
      }),
      // Non-SYN study
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'REAL-STUDY-01',
          rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'REAL-STUDY-01',
          rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1, actionThreshold: 2, unit: 'SD' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 1.5, unit: 'SD' }],
      }),
      // Tampered backend response verification
      verifyPreviewPayload({
        ok: true,
        isSynthetic: true,
        dataSourceMode: 'synthetic',
        readOnly: true,
        autoApplied: false,
        comparable: true,
        studyId: 'REAL-001',
        baseVersion: { versionId: 'v1', label: 'v1', status: 'approved', studyId: 'REAL-001' },
        targetVersion: { versionId: 'v2', label: 'v2', status: 'draft', studyId: 'REAL-001' },
        ruleComparisons: [],
      }),
    ]

    for (const item of cases) {
      expect(item.ok).toBe(false)
      if (!item.ok && item.kind === 'blocked') {
        expect(item.blockingLabel).toBe(BLOCKING_PREVIEW_LABEL)
        expect(item.message).toContain(BLOCKING_PREVIEW_LABEL)
      }
    }
  })

  it('renders /ctq-plan preview panel, displays migrations and fail-closed errors, and keeps ThresholdContext untouched (Negative 2)', async () => {
    const activeVersion = {
      versionId: 'MP-0001',
      status: 'approved',
      approvalStatus: 'approved',
      studyCode: 'SYN-FICTION-MIST-001',
      studyTitle: '虚构紫雾叶茶',
      sourceHash: 'hash-1',
      sourceDraftId: 'DR-0001',
      approvedBy: '审阅员-合成甲',
      approvedAt: '2026-12-14T00:00:00+00:00',
      previousVersionId: null,
      rules: [],
      studyQtls: [],
      legacyThresholdMap: [
        {
          rbmCategoryId: 'INFORMED CONSENT',
          warningThreshold: 2,
          actionThreshold: 3,
          monitoringMethod: 'CENTRAL_REVIEW',
          candidateId: 'KRI-01',
          unit: '百分比',
          source: 'approved_kri',
        },
      ],
    }

    const mistPreviewPayload = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'v-mist-1',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
      },
      targetVersion: {
        versionId: 'v-mist-2',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' }],
      },
      observations: [
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 1.5, unit: '%' },
        { siteId: 'SYN-SITE-02', studyId: 'SYN-FICTION-MIST-001', value: 4.0, unit: '%' },
        { siteId: 'SYN-SITE-03', studyId: 'SYN-FICTION-MIST-001', value: 9.0, unit: '%' },
      ],
    })
    if (!mistPreviewPayload.ok) throw new Error('expected valid fixture')

    let nextPreviewBlocked = false
    const calledPaths: string[] = []
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calledPaths.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/api/ctq/version-preview')) {
        if (nextPreviewBlocked) {
          return respond(
            {
              ok: false,
              comparable: false,
              code: 'UNIT_MISMATCH',
              blockingLabel: BLOCKING_PREVIEW_LABEL,
              message: `${BLOCKING_PREVIEW_LABEL}：百分比指标不能使用 SD 单位`,
            },
            422,
          )
        }
        return respond(mistPreviewPayload.data)
      }
      if (url.includes('/api/ctq/versions')) {
        return respond({
          ok: true,
          dataSourceMode: 'synthetic',
          disclaimer: '合成研究验证数据，非真实临床试验监查证据',
          versions: [activeVersion],
          events: [],
        })
      }
      return respond({
        ok: true,
        dataSourceMode: 'synthetic',
        disclaimer: '合成研究验证数据，非真实临床试验监查证据',
        active: activeVersion,
        riskFieldMap: [],
        readEntry: { appliesTo: [], doesNotOverwrite: [] },
      })
    })

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0001/)).toBeInTheDocument())

    const probeBefore = screen.getByTestId('threshold-probe')
    const consentBefore = probeBefore.getAttribute('data-consent')
    const safetyBefore = probeBefore.getAttribute('data-safety')
    // KRI-01 with 2/3 copied from default SD bounds still fails closed in ThresholdContext.checkApprovedMetric
    expect(probeBefore.getAttribute('data-percent-gate')).toBe('null')

    // Open read-only preview
    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText(/预警 4% \/ 行动 9% → 目标界限：预警 1% \/ 行动 2%/)).toBeInTheDocument())

    const row1 = document.querySelector('[data-preview-site="SYN-SITE-01"]') as HTMLElement
    const row2 = document.querySelector('[data-preview-site="SYN-SITE-02"]') as HTMLElement
    const row3 = document.querySelector('[data-preview-site="SYN-SITE-03"]') as HTMLElement
    expect(within(row1).getByText('1.5%')).toBeInTheDocument()
    expect(within(row1).getByText('正常 -> 预警（收紧升级）')).toBeInTheDocument()
    expect(within(row2).getByText('4.0%')).toBeInTheDocument()
    expect(within(row2).getByText('预警 -> 行动（收紧升级）')).toBeInTheDocument()
    expect(within(row3).getByText('9.0%')).toBeInTheDocument()
    expect(within(row3).getByText('行动 -> 行动（不变）')).toBeInTheDocument()

    // Trigger fail-closed response
    nextPreviewBlocked = true
    fireEvent.click(screen.getByRole('button', { name: '内置 SD 预演（v-sd-1 → v-sd-2）' }))
    const blockedAlert = await screen.findByRole('alert')
    expect(blockedAlert).toHaveAttribute('data-preview-status', 'blocked')
    expect(blockedAlert).toHaveTextContent(BLOCKING_PREVIEW_LABEL)

    // Close preview and confirm zero approve/rollback calls and zero ThresholdContext changes
    fireEvent.click(screen.getByTestId('close-version-preview'))
    expect(calledPaths.some((entry) => entry.includes('/approve') || entry.includes('/rollback'))).toBe(false)
    const probeAfter = screen.getByTestId('threshold-probe')
    expect(probeAfter.getAttribute('data-consent')).toBe(consentBefore)
    expect(probeAfter.getAttribute('data-safety')).toBe(safetyBefore)
    expect(probeAfter.getAttribute('data-percent-gate')).toBe('null')
  })
})
