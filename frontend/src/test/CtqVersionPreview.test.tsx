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
  formatPreviewBound,
  formatPreviewObservation,
  resolveAcceptedDraftPreviewRules,
  resolveReachableRollbackPredecessor,
  validatePreviewRequestPayload,
  verifyPreviewPayload,
  type CtqVersionPreviewRequest,
  type CtqVersionPreviewResult,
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

  it('Blocker 1 & 2: fails closed when draftDecisions are all accept=false, unchecked after check, or forge client unit over candidate.unit', async () => {
    const draftCandidates = [
      {
        id: 'KRI-01',
        kind: 'kri',
        title: '逾期签署比例',
        rbmCategoryId: 'INFORMED CONSENT',
        suggestedWarning: 4,
        suggestedAction: 9,
        unit: '百分比',
      },
    ]

    // Pure sync validation: all accept=false, empty, null, forged unit over SD/empty candidate unit
    for (const badOutcome of [
      resolveAcceptedDraftPreviewRules(draftCandidates, [
        { candidateId: 'KRI-01', accept: false, warningThreshold: 1, actionThreshold: 2, unit: '百分比' },
      ]),
      resolveAcceptedDraftPreviewRules(draftCandidates, []),
      resolveAcceptedDraftPreviewRules(draftCandidates, null),
      resolveAcceptedDraftPreviewRules(
        [{ ...draftCandidates[0], unit: 'SD' }],
        [{ candidateId: 'KRI-01', accept: true, warningThreshold: 1, actionThreshold: 2, unit: '%' }],
      ),
      resolveAcceptedDraftPreviewRules(
        [{ ...draftCandidates[0], unit: '' }],
        [{ candidateId: 'KRI-01', accept: true, warningThreshold: 1, actionThreshold: 2, unit: '%' }],
      ),
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'MP-0001',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-01', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
        },
        targetDraft: {
          draftId: 'DR-0002',
          studyCode: 'SYN-FICTION-MIST-001',
          candidates: draftCandidates,
        },
        draftDecisions: [
          { candidateId: 'KRI-01', accept: false, warningThreshold: 1, actionThreshold: 2, unit: '百分比' },
        ],
        observations: [{ siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 1.5, unit: '%' }],
      }),
    ]) {
      expect(badOutcome).toMatchObject({
        ok: false,
        kind: 'blocked',
        blockingLabel: BLOCKING_PREVIEW_LABEL,
      })
    }

    // UI flow: extract draft (default accept=false) -> live-draft fails closed -> check KRI-01 -> succeeds -> uncheck KRI-01 -> fails closed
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
          warningThreshold: 4,
          actionThreshold: 9,
          monitoringMethod: 'CENTRAL_REVIEW',
          candidateId: 'KRI-01',
          unit: '百分比',
          source: 'approved_kri',
        },
      ],
    }

    const validPreview = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'MP-0001',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
      },
      targetVersion: {
        versionId: 'DR-0002',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' }],
      },
      observations: [
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 1.5, unit: '%' },
        { siteId: 'SYN-SITE-02', studyId: 'SYN-FICTION-MIST-001', value: 4.0, unit: '%' },
        { siteId: 'SYN-SITE-03', studyId: 'SYN-FICTION-MIST-001', value: 9.0, unit: '%' },
      ],
    })
    if (!validPreview.ok) throw new Error('expected valid fixture')

    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/ctq/extract')) {
        return respond({
          ok: true,
          dataSourceMode: 'synthetic',
          disclaimer: '合成研究验证数据，非真实临床试验监查证据',
          draftId: 'DR-0002',
          approvalStatus: 'unapproved',
          studyCode: 'SYN-FICTION-MIST-001',
          studyTitle: '虚构紫雾叶茶',
          sourceHash: 'hash-2',
          unlinkedCriticalData: [],
          candidates: [
            {
              id: 'KRI-01',
              kind: 'kri',
              approvalStatus: 'candidate',
              title: '逾期签署比例',
              quote: '中心每月逾期签署人数/随机人数',
              line: 11,
              rbmCategoryId: 'INFORMED CONSENT',
              linkedProcess: 'CP-01',
              suggestedWarning: 1,
              suggestedAction: 2,
              unit: '百分比',
            },
          ],
        })
      }
      if (url.includes('/api/ctq/version-preview')) {
        const parsed = init?.body ? (JSON.parse(String(init.body)) as { targetDraftId?: string; draftDecisions?: Array<{ accept: boolean }> }) : {}
        if (parsed.targetDraftId) {
          const anyAccepted = parsed.draftDecisions?.some((d) => d.accept === true) ?? false
          if (!anyAccepted) {
            return respond(
              {
                ok: false,
                comparable: false,
                code: 'NO_ACCEPTED_KRI',
                blockingLabel: BLOCKING_PREVIEW_LABEL,
                message: `${BLOCKING_PREVIEW_LABEL}：待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则`,
              },
              422,
            )
          }
        }
        return respond(validPreview.data)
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

    fireEvent.click(screen.getByRole('button', { name: '填入合成样例' }))
    fireEvent.click(screen.getByRole('button', { name: '提取候选' }))
    await waitFor(() => expect(screen.getByLabelText('接受 KRI-01')).toBeInTheDocument())

    // Default unchecked -> draft preview MUST fail closed 422 without showing suggested 1%/2% migration
    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '批准前预演（当前生效 vs 待审草稿）' }))

    await waitFor(() => {
      const alertEl = screen.getByRole('alert')
      expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
      expect(alertEl).toHaveAttribute('data-preview-code', 'NO_ACCEPTED_KRI')
      expect(alertEl).toHaveTextContent(BLOCKING_PREVIEW_LABEL)
    })
    expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).toBeNull()

    // Check KRI-01 -> preview succeeds
    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    await waitFor(() => expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).not.toBeNull())

    // Uncheck KRI-01 -> immediately transitions back to 422 fail-closed and clears migration table
    fireEvent.click(screen.getByLabelText('接受 KRI-01'))
    await waitFor(() => {
      const alertEl = screen.getByRole('alert')
      expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
      expect(alertEl).toHaveAttribute('data-preview-code', 'NO_ACCEPTED_KRI')
    })
    expect(document.querySelector('[data-preview-site="SYN-SITE-01"]')).toBeNull()
  })

  it('Blocker 3: restricts rollback preview strictly to active.previousVersionId across MP-0001 -> MP-0002 -> MP-0003', async () => {
    const makeVersion = (versionId: string, status: 'approved' | 'superseded', previousVersionId: string | null, warn: number, act: number) => ({
      versionId,
      status,
      approvalStatus: 'approved' as const,
      studyCode: 'SYN-FICTION-SD-001',
      studyTitle: '虚构木槿茶',
      sourceHash: `hash-${versionId}`,
      sourceDraftId: `DR-${versionId}`,
      approvedBy: '质量负责人-合成甲',
      approvedAt: '2026-12-14T00:00:00+00:00',
      previousVersionId,
      rules: [],
      studyQtls: [],
      legacyThresholdMap: [
        {
          rbmCategoryId: 'SAFETY REPORTING',
          warningThreshold: warn,
          actionThreshold: act,
          monitoringMethod: 'CENTRAL_REVIEW' as const,
          candidateId: 'KRI-02',
          unit: 'SD',
          source: 'approved_kri' as const,
        },
      ],
    })

    const mp1 = makeVersion('MP-0001', 'superseded', null, 2.5, 3.5)
    const mp2 = makeVersion('MP-0002', 'superseded', 'MP-0001', 2.0, 3.0)
    const mp3 = makeVersion('MP-0003', 'approved', 'MP-0002', 1.5, 2.5)

    const resolved = resolveReachableRollbackPredecessor(mp3, [mp1, mp2, mp3])
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.predecessor.versionId).toBe('MP-0002')
    }
    expect(resolveReachableRollbackPredecessor(mp1, [mp1]).ok).toBe(false)
    expect(
      resolveReachableRollbackPredecessor(mp2, [{ ...mp1, studyCode: 'SYN-OTHER-001' }, mp2]).ok,
    ).toBe(false)

    const rollback3To2Payload = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-SD-001',
      baseVersion: {
        versionId: 'MP-0003',
        studyId: 'SYN-FICTION-SD-001',
        rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1.5, actionThreshold: 2.5, unit: 'SD' }],
      },
      targetVersion: {
        versionId: 'MP-0002',
        studyId: 'SYN-FICTION-SD-001',
        rules: [{ candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2.0, actionThreshold: 3.0, unit: 'SD' }],
      },
      observations: [
        { siteId: 'SYN-SITE-SD-01', studyId: 'SYN-FICTION-SD-001', value: 1.6, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-02', studyId: 'SYN-FICTION-SD-001', value: -2.5, unit: 'SD' },
        { siteId: 'SYN-SITE-SD-03', studyId: 'SYN-FICTION-SD-001', value: 3.0, unit: 'SD' },
      ],
    })
    if (!rollback3To2Payload.ok) throw new Error('expected valid rollback fixture')

    let lastPreviewReq: Record<string, unknown> | null = null
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/ctq/version-preview')) {
        lastPreviewReq = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null
        return respond(rollback3To2Payload.data)
      }
      if (url.includes('/api/ctq/versions')) {
        return respond({
          ok: true,
          dataSourceMode: 'synthetic',
          disclaimer: '合成研究验证数据，非真实临床试验监查证据',
          versions: [mp1, mp2, mp3],
          events: [],
        })
      }
      return respond({
        ok: true,
        dataSourceMode: 'synthetic',
        disclaimer: '合成研究验证数据，非真实临床试验监查证据',
        active: mp3,
        riskFieldMap: [],
        readEntry: { appliesTo: [], doesNotOverwrite: [] },
      })
    })

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText(/当前版本 MP-0003/)).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(screen.getByText(SYNTHETIC_PREVIEW_BANNER)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '回滚前预演（当前生效 vs 历史版本）' }))

    const selectEl = (await screen.findByLabelText('回滚对比目标版本')) as HTMLSelectElement
    const optionValues = Array.from(selectEl.options).map((opt) => opt.value)
    expect(optionValues).toEqual(['MP-0002'])
    expect(optionValues).not.toContain('MP-0001')

    await waitFor(() =>
      expect(screen.getByText(/基线 MP-0003 → 目标 MP-0002/)).toBeInTheDocument(),
    )
    expect(lastPreviewReq).toEqual({
      mode: 'rollback',
      baseVersionId: 'MP-0003',
      targetVersionId: 'MP-0002',
    })
  })

  it('Blocker 4: verifyPreviewPayload and panel reject tampered formattedValue, bounds, transitionLabel/directionLabel, targetLevel, or summary counts', async () => {
    const validOutcome = computeCtqVersionPreview({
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
    if (!validOutcome.ok) throw new Error('expected valid baseline payload')
    expect(verifyPreviewPayload(validOutcome.data).ok).toBe(true)

    const clonePayload = (): CtqVersionPreviewResult => structuredClone(validOutcome.data)

    const tamperCases: Array<{
      name: string
      forbiddenDomText: string
      mutate: (draft: CtqVersionPreviewResult) => void
    }> = [
      {
        name: '1_tampered_site_formattedValue_to_SD',
        forbiddenDomText: '1.5 SD',
        mutate: (draft) => {
          draft.ruleComparisons[0].siteImpacts[0].formattedValue = '1.5 SD'
        },
      },
      {
        name: '2a_tampered_formatted_bound_unit',
        forbiddenDomText: '4 SD',
        mutate: (draft) => {
          draft.ruleComparisons[0].baseBounds.formattedWarning = '4 SD'
        },
      },
      {
        name: '2b_tampered_formatted_bound_number',
        forbiddenDomText: '99%',
        mutate: (draft) => {
          draft.ruleComparisons[0].targetBounds.formattedAction = '99%'
        },
      },
      {
        name: '3a_tampered_transitionLabel',
        forbiddenDomText: '行动 -> 正常',
        mutate: (draft) => {
          draft.ruleComparisons[0].siteImpacts[0].transitionLabel = '行动 -> 正常'
        },
      },
      {
        name: '3b_tampered_directionLabel',
        forbiddenDomText: '正常 -> 预警（放宽降级）',
        mutate: (draft) => {
          draft.ruleComparisons[0].siteImpacts[0].directionLabel = '放宽降级'
        },
      },
      {
        name: '4_lied_targetLevel_disagreeing_with_value_and_bounds',
        forbiddenDomText: '正常 -> 正常（不变）',
        mutate: (draft) => {
          const site0 = draft.ruleComparisons[0].siteImpacts[0]
          site0.targetLevel = 'normal'
          site0.targetLevelLabel = '正常'
          site0.changed = false
          site0.direction = 'unchanged'
          site0.directionLabel = '不变'
          site0.transitionLabel = '正常 -> 正常'
        },
      },
      {
        name: '5a_tampered_rule_summary_changedSites_zero',
        forbiddenDomText: '分级迁移 0 个',
        mutate: (draft) => {
          draft.ruleComparisons[0].summary.changedSites = 0
        },
      },
      {
        name: '5b_tampered_overallSummary_non_conserved',
        forbiddenDomText: 'SYN-SITE-01',
        mutate: (draft) => {
          draft.overallSummary.changedEvaluations = 0
        },
      },
    ]

    for (const tc of tamperCases) {
      const mutated = clonePayload()
      tc.mutate(mutated)
      const verified = verifyPreviewPayload(mutated)
      expect(verified.ok, tc.name).toBe(false)
      if (!verified.ok && verified.kind === 'blocked') {
        expect(verified.blockingLabel, tc.name).toBe(BLOCKING_PREVIEW_LABEL)
        expect(verified.message, tc.name).toContain(BLOCKING_PREVIEW_LABEL)
      }
    }

    // Verify UI component fails closed and never renders any tampered strings
    let activeTamperIndex = 0
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/ctq/version-preview')) {
        const mutated = clonePayload()
        tamperCases[activeTamperIndex].mutate(mutated)
        return respond(mutated)
      }
      if (url.includes('/api/ctq/versions')) {
        return respond({
          ok: true,
          dataSourceMode: 'synthetic',
          disclaimer: '合成研究验证数据，非真实临床试验监查证据',
          versions: [],
          events: [],
        })
      }
      return respond({
        ok: true,
        dataSourceMode: 'synthetic',
        disclaimer: '合成研究验证数据，非真实临床试验监查证据',
        active: null,
        riskFieldMap: [],
        readEntry: { appliesTo: [], doesNotOverwrite: [] },
      })
    })

    const { unmount } = render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('open-version-preview'))

    for (let idx = 0; idx < tamperCases.length; idx += 1) {
      activeTamperIndex = idx
      fireEvent.click(screen.getByRole('button', { name: '内置百分比预演（v-mist-1 → v-mist-2）' }))
      await waitFor(() => {
        const alertEl = screen.getByRole('alert')
        expect(alertEl).toHaveAttribute('data-preview-status', 'blocked')
        expect(alertEl).toHaveTextContent(BLOCKING_PREVIEW_LABEL)
      })
      expect(screen.queryByText(tamperCases[idx].forbiddenDomText)).toBeNull()
      expect(document.querySelector('[data-preview-status="ready"]')).toBeNull()
    }
    unmount()
  })

  it('Round 2 Blocker 1 & 2: enforces strict single-mode request validation and isomorphic high-precision / scientific-notation formatting while blocking single-digit rounding tamper', () => {
    expect(validatePreviewRequestPayload({ mode: 'scenario', scenarioId: 'mist-v1-to-v2' })).toEqual({
      ok: true,
      mode: 'scenario',
    })
    expect(
      validatePreviewRequestPayload({
        mode: 'draft',
        baseVersionId: 'MP-0001',
        targetDraftId: 'DR-0002',
        draftDecisions: [{ candidateId: 'KRI-01', accept: true, warningThreshold: 0.1234567, actionThreshold: 2.3456789 }],
      }),
    ).toEqual({ ok: true, mode: 'draft' })
    expect(
      validatePreviewRequestPayload({
        mode: 'rollback',
        baseVersionId: 'MP-0003',
        targetVersionId: 'MP-0002',
      }),
    ).toEqual({ ok: true, mode: 'rollback' })

    const spoofedRequests: CtqVersionPreviewRequest[] = [
      { mode: 'inline', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'scenario', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'draft', baseVersionId: 'MP-0003', targetVersionId: 'MP-0001' },
      { mode: 'scenario', scenarioId: 'mist-v1-to-v2', targetVersionId: 'MP-0001' },
      { mode: 'rollback', baseVersionId: 'MP-0003', targetVersionId: 'MP-0002', scenarioId: 'mist-v1-to-v2' },
    ]
    for (const badReq of spoofedRequests) {
      const checked = validatePreviewRequestPayload(badReq)
      expect(checked).toMatchObject({
        ok: false,
        kind: 'blocked',
        blockingLabel: BLOCKING_PREVIEW_LABEL,
      })
    }

    // High-precision, tiny scientific, and large number formatting parity
    expect(formatPreviewBound(-0, '%')).toBe('0%')
    expect(formatPreviewBound(0.1234567, '%')).toBe('0.1234567%')
    expect(formatPreviewBound(2.3456789, '%')).toBe('2.3456789%')
    expect(formatPreviewBound(1e-5, '%')).toBe('0.00001%')
    expect(formatPreviewBound(1e-7, '%')).toBe('1e-7%')
    expect(formatPreviewBound(1000000, '%')).toBe('1000000%')
    expect(formatPreviewBound(1e21, 'SD')).toBe('1e+21 SD')
    expect(formatPreviewObservation(-0.1234567, 'SD')).toBe('-0.1234567 SD')
    expect(formatPreviewObservation(-1e-7, 'SD')).toBe('-1e-7 SD')
    expect(formatPreviewObservation(1e21, 'SD')).toBe('1e+21 SD')

    const highPrecisionOutcome = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'MP-0001',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-01',
            metric: 'overdue_consent_rate',
            rbmCategoryId: 'INFORMED CONSENT',
            warningThreshold: 4,
            actionThreshold: 9,
            unit: '%',
          },
        ],
      },
      targetVersion: {
        versionId: 'DR-0002',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          {
            candidateId: 'KRI-01',
            metric: 'overdue_consent_rate',
            rbmCategoryId: 'INFORMED CONSENT',
            warningThreshold: 0.1234567,
            actionThreshold: 2.3456789,
            unit: '%',
          },
        ],
      },
      observations: [
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 1e-7, unit: '%' },
        { siteId: 'SYN-SITE-02', studyId: 'SYN-FICTION-MIST-001', value: 1e-5, unit: '%' },
        { siteId: 'SYN-SITE-03', studyId: 'SYN-FICTION-MIST-001', value: 0.1234567, unit: '%' },
        { siteId: 'SYN-SITE-04', studyId: 'SYN-FICTION-MIST-001', value: 100, unit: '%' },
      ],
    })
    expect(highPrecisionOutcome.ok).toBe(true)
    if (!highPrecisionOutcome.ok) return
    expect(verifyPreviewPayload(highPrecisionOutcome.data).ok).toBe(true)

    // Out-of-[0, 100] percentage observation (e.g. 1000000) fails closed
    const outOfRangeOutcome = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'MP-0001',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' }],
      },
      targetVersion: {
        versionId: 'DR-0002',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [{ candidateId: 'KRI-01', metric: 'overdue_consent_rate', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' }],
      },
      observations: [{ siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', value: 1000000, unit: '%' }],
    })
    expect(outOfRangeOutcome).toMatchObject({
      ok: false,
      kind: 'blocked',
      code: 'INVALID_OBSERVATION_VALUE',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })

    // Rounding 0.1234567% -> 0.123457% (6-sig-digit :g truncation) MUST still be strictly blocked by verifyPreviewPayload
    const roundedTamper = structuredClone(highPrecisionOutcome.data)
    roundedTamper.ruleComparisons[0].targetBounds.formattedWarning = '0.123457%'
    const blockedRounded = verifyPreviewPayload(roundedTamper)
    expect(blockedRounded).toMatchObject({
      ok: false,
      kind: 'blocked',
      code: 'FORMAT_MISMATCH',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })

    // Leading-zero exponent 1e-07% instead of 1e-7% MUST also be strictly blocked
    const expTamper = structuredClone(highPrecisionOutcome.data)
    expTamper.ruleComparisons[0].siteImpacts[0].formattedValue = '1e-07%'
    const blockedExp = verifyPreviewPayload(expTamper)
    expect(blockedExp).toMatchObject({
      ok: false,
      kind: 'blocked',
      code: 'FORMAT_MISMATCH',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })
  })

  it('Option A: supports all 3 authorized % rules + SD rule on one screen, rejects 4th % rule / >100 / padded IDs / skip-rollback lineage, and surfaces HTTP 500 without fallback', async () => {
    const multiOutcome = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-MIST-001',
      baseVersion: {
        versionId: 'v-mist-1',
        status: 'approved',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          { candidateId: 'KRI-01', metric: 'overdue_consent_rate', title: '逾期签署比例', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 4, actionThreshold: 9, unit: '%' },
          { candidateId: 'KRI-02', metric: 'query_overdue_pct', title: '质疑逾期未答率', rbmCategoryId: 'OTHER', warningThreshold: 10, actionThreshold: 20, unit: '百分比' },
          { candidateId: 'KRI-03', metric: 'visit_out_of_window_pct', title: '访视超窗率', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 5, actionThreshold: 12, unit: '%' },
          { candidateId: 'KRI-04', metric: 'safety_reporting_zscore', title: '安全性报告偏离 Z 分数', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 3, unit: 'SD' },
        ],
      },
      targetVersion: {
        versionId: 'v-mist-2',
        status: 'draft',
        studyId: 'SYN-FICTION-MIST-001',
        rules: [
          { candidateId: 'KRI-01', metric: 'overdue_consent_rate', title: '逾期签署比例', rbmCategoryId: 'INFORMED CONSENT', warningThreshold: 1, actionThreshold: 2, unit: '%' },
          { candidateId: 'KRI-02', metric: 'query_overdue_pct', title: '质疑逾期未答率', rbmCategoryId: 'OTHER', warningThreshold: 8, actionThreshold: 15, unit: '%' },
          { candidateId: 'KRI-03', metric: 'visit_out_of_window_pct', title: '访视超窗率', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 6, actionThreshold: 15, unit: '百分比' },
          { candidateId: 'KRI-04', metric: 'safety_reporting_zscore', title: '安全性报告偏离 Z 分数', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1.5, actionThreshold: 2.5, unit: 'SD' },
        ],
      },
      observations: [
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-01', value: 1.5, unit: '%' },
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-02', value: 8.0, unit: '%' },
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-03', value: 5.0, unit: '%' },
        { siteId: 'SYN-SITE-01', studyId: 'SYN-FICTION-MIST-001', candidateId: 'KRI-04', value: -2.5, unit: 'SD' },
      ],
    })
    expect(multiOutcome.ok).toBe(true)
    if (!multiOutcome.ok) return
    expect(verifyPreviewPayload(multiOutcome.data).ok).toBe(true)
    expect(multiOutcome.data.overallSummary).toEqual({
      totalRules: 4,
      totalSiteEvaluations: 4,
      changedEvaluations: 4,
      escalatedEvaluations: 3,
      deescalatedEvaluations: 1,
      unchangedEvaluations: 0,
    })

    // Reject 4th custom % rule, >100 bounds, padded IDs, and inline skip-level rollback lineage
    const badCases = [
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-04', metric: 'fourth_custom_pct', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 5, actionThreshold: 10, unit: '%' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-04', metric: 'fourth_custom_pct', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 6, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 4, unit: '%' }],
      }),
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 10, actionThreshold: 105, unit: '%' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 8, actionThreshold: 15, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 10, unit: '%' }],
      }),
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'v-1',
          studyId: ' SYN-FICTION-MIST-001 ',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 10, actionThreshold: 20, unit: '%' }],
        },
        targetVersion: {
          versionId: 'v-2',
          studyId: ' SYN-FICTION-MIST-001 ',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 8, actionThreshold: 15, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 10, unit: '%' }],
      }),
      computeCtqVersionPreview({
        baseVersion: {
          versionId: 'MP-0003',
          status: 'approved',
          previousVersionId: 'MP-0002',
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 8, actionThreshold: 15, unit: '%' }],
        },
        targetVersion: {
          versionId: 'MP-0001',
          status: 'superseded',
          previousVersionId: null,
          studyId: 'SYN-FICTION-MIST-001',
          rules: [{ candidateId: 'KRI-02', metric: 'query_overdue_pct', rbmCategoryId: 'OTHER', warningThreshold: 10, actionThreshold: 20, unit: '%' }],
        },
        observations: [{ siteId: 'SYN-SITE-01', value: 10, unit: '%' }],
      }),
    ]
    for (const outcome of badCases) {
      expect(outcome).toMatchObject({ ok: false, kind: 'blocked', blockingLabel: BLOCKING_PREVIEW_LABEL })
    }

    // Panel renders all 4 rules + overallSummary, and surfaces HTTP 500 cleanly without silent fallback
    let return500 = false
    vi.mocked(fetch).mockImplementation((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/ctq/version-preview')) {
        if (return500) {
          return respond({ ok: false, message: 'internal failure' }, 500)
        }
        return respond(multiOutcome.data)
      }
      if (url.includes('/api/ctq/versions')) {
        return respond({ ok: true, dataSourceMode: 'synthetic', disclaimer: '合成', versions: [], events: [] })
      }
      return respond({
        ok: true,
        dataSourceMode: 'synthetic',
        disclaimer: '合成',
        active: null,
        riskFieldMap: [],
        readEntry: { appliesTo: [], doesNotOverwrite: [] },
      })
    })

    render(<Harness><CtqPrelude /></Harness>)
    await waitFor(() => expect(screen.getByText('尚无已批准监测计划')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('open-version-preview'))
    await waitFor(() => expect(document.querySelector('[data-overall-summary="true"]')).not.toBeNull())
    expect(document.querySelector('[data-overall-summary="true"]')).toHaveTextContent('共 4 条对比规则')
    expect(document.querySelector('[data-preview-rule="KRI-01"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-02"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-03"]')).toHaveAttribute('data-rule-unit', '%')
    expect(document.querySelector('[data-preview-rule="KRI-04"]')).toHaveAttribute('data-rule-unit', 'SD')

    return500 = true
    fireEvent.click(screen.getByRole('button', { name: '内置 SD 预演（v-sd-1 → v-sd-2）' }))
    const errAlert = await screen.findByRole('alert')
    expect(errAlert).toHaveAttribute('data-preview-status', 'error')
    expect(errAlert).toHaveTextContent('HTTP 500')
    expect(document.querySelector('[data-preview-status="ready"]')).toBeNull()
  })

  it('Round 1: KRI-02/KRI-03 omitted metric and title cannot disguise as SD, while SYN-FICTION-SD-001 KRI-02 stays SD', () => {
    function preview(studyId: string, rule: Record<string, unknown>, obsUnit: string) {
      const siteId = studyId === 'SYN-FICTION-SD-001' ? 'SYN-SITE-SD-01' : 'SYN-SITE-01'
      return computeCtqVersionPreview({
        studyId,
        baseVersion: {
          versionId: 'v-base',
          studyId,
          rules: [rule],
        },
        targetVersion: {
          versionId: 'v-target',
          studyId,
          rules: [rule],
        },
        observations: [{ siteId, studyId, candidateId: String(rule.candidateId), value: 2, unit: obsUnit }],
      })
    }

    const disguised = [
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-01',
        rbmCategoryId: 'INFORMED CONSENT',
        warningThreshold: 2,
        actionThreshold: 3,
        unit: 'SD',
      }, 'SD'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-02',
        rbmCategoryId: 'OTHER',
        warningThreshold: 2,
        actionThreshold: 3,
        unit: 'SD',
      }, 'SD'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-03',
        rbmCategoryId: 'VISIT SCHEDULE',
        warningThreshold: 2,
        actionThreshold: 3,
        unit: 'SD',
      }, 'SD'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-02',
        metric: 'safety_reporting_zscore',
        title: '安全性报告偏离 Z 分数',
        rbmCategoryId: 'SAFETY REPORTING',
        warningThreshold: 2,
        actionThreshold: 3,
        unit: 'SD',
      }, 'SD'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-03',
        metric: 'visit_out_of_window_pct',
        title: '访视超窗率',
        rbmCategoryId: 'OTHER',
        warningThreshold: 5,
        actionThreshold: 12,
        unit: '%',
      }, '%'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-01',
        metric: 'query_overdue_pct',
        rbmCategoryId: 'INFORMED CONSENT',
        warningThreshold: 8,
        actionThreshold: 15,
        unit: '%',
      }, '%'),
      preview('SYN-FICTION-MIST-001', {
        candidateId: 'KRI-03',
        metric: 'overdue_consent_rate',
        rbmCategoryId: 'VISIT SCHEDULE',
        warningThreshold: 4,
        actionThreshold: 9,
        unit: '%',
      }, '%'),
    ]
    for (const outcome of disguised) {
      expect(outcome).toMatchObject({
        ok: false,
        kind: 'blocked',
        blockingLabel: BLOCKING_PREVIEW_LABEL,
      })
    }

    const legitimateSd = preview('SYN-FICTION-SD-001', {
      candidateId: 'KRI-02',
      metric: 'safety_reporting_zscore',
      title: '安全性报告偏离 Z 分数',
      rbmCategoryId: 'SAFETY REPORTING',
      warningThreshold: 2,
      actionThreshold: 3,
      unit: 'SD',
    }, 'SD')
    expect(legitimateSd.ok).toBe(true)
    if (!legitimateSd.ok) return
    expect(legitimateSd.data.ruleComparisons[0].unit).toBe('SD')
    expect(verifyPreviewPayload(legitimateSd.data).ok).toBe(true)

    const disguisedAsSd = structuredClone(legitimateSd.data)
    disguisedAsSd.studyId = 'SYN-FICTION-MIST-001'
    disguisedAsSd.baseVersion.studyId = 'SYN-FICTION-MIST-001'
    disguisedAsSd.targetVersion.studyId = 'SYN-FICTION-MIST-001'
    disguisedAsSd.ruleComparisons[0].rbmCategoryId = 'OTHER'
    disguisedAsSd.ruleComparisons[0].metric = 'sd_other'
    disguisedAsSd.ruleComparisons[0].title = 'KRI-02'
    const rejectedMist = verifyPreviewPayload(disguisedAsSd)
    expect(rejectedMist).toMatchObject({
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })

    const disguisedCategory = structuredClone(legitimateSd.data)
    disguisedCategory.ruleComparisons[0].candidateId = 'KRI-03'
    disguisedCategory.ruleComparisons[0].rbmCategoryId = 'VISIT SCHEDULE'
    disguisedCategory.ruleComparisons[0].metric = 'sd_visit_schedule'
    disguisedCategory.ruleComparisons[0].title = 'KRI-03'
    const rejectedVisit = verifyPreviewPayload(disguisedCategory)
    expect(rejectedVisit).toMatchObject({
      ok: false,
      kind: 'blocked',
      blockingLabel: BLOCKING_PREVIEW_LABEL,
    })
  })

  it('Round 2: forged SD titles and metrics cannot move KRI-02/KRI-03 onto the generic SD branch', () => {
    function preview(studyId: string, rule: Record<string, unknown>, obsUnit: string) {
      const siteId = studyId.includes('SD-00') ? 'SYN-SITE-SD-01' : 'SYN-SITE-01'
      return computeCtqVersionPreview({
        studyId,
        baseVersion: { versionId: 'v-base', studyId, rules: [rule] },
        targetVersion: { versionId: 'v-target', studyId, rules: [rule] },
        observations: [{ siteId, studyId, candidateId: String(rule.candidateId), value: 2, unit: obsUnit }],
      })
    }

    const forged = [
      preview('SYN-OTHER-001', { candidateId: 'KRI-02', rbmCategoryId: 'OTHER', metric: 'custom_sd_metric', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-OTHER-001', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', metric: 'custom_sd_metric', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-OTHER-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'custom_sd_metric', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-001', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-001', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', title: '访视超窗偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'OTHER', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'custom_sd_metric', title: '安全性报告偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-002', { candidateId: 'KRI-02', rbmCategoryId: 'SAFETY REPORTING', metric: 'safety_reporting_zscore', title: '虚构 SD 指标', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-002', { candidateId: 'KRI-03', rbmCategoryId: 'VISIT SCHEDULE', metric: 'custom_sd_metric', title: '访视超窗偏离 Z 分数', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-SD-002', { candidateId: 'KRI-03', rbmCategoryId: 'OTHER', warningThreshold: 2, actionThreshold: 3, unit: 'SD' }, 'SD'),
      preview('SYN-FICTION-MIST-001', { candidateId: 'KRI-02', metric: 'custom_pct_metric', rbmCategoryId: 'OTHER', warningThreshold: 8, actionThreshold: 15, unit: '%' }, '%'),
    ]
    for (const outcome of forged) {
      expect(outcome).toMatchObject({ ok: false, kind: 'blocked', blockingLabel: BLOCKING_PREVIEW_LABEL })
    }

    const trusted = preview('SYN-FICTION-SD-002', {
      candidateId: 'KRI-03',
      title: '访视超窗偏离 Z 分数',
      rbmCategoryId: 'VISIT SCHEDULE',
      warningThreshold: 2,
      actionThreshold: 3,
      unit: 'SD',
    }, 'SD')
    expect(trusted.ok).toBe(true)
    if (!trusted.ok) return
    expect(trusted.data.ruleComparisons[0].unit).toBe('SD')
    expect(verifyPreviewPayload(trusted.data).ok).toBe(true)

    const forgedTitle = structuredClone(trusted.data)
    forgedTitle.ruleComparisons[0].title = '虚构 SD 指标'
    forgedTitle.ruleComparisons[0].metric = 'custom_sd_metric'
    expect(verifyPreviewPayload(forgedTitle).ok).toBe(false)

    const forgedStudy = structuredClone(trusted.data)
    forgedStudy.studyId = 'SYN-OTHER-001'
    forgedStudy.baseVersion.studyId = 'SYN-OTHER-001'
    forgedStudy.targetVersion.studyId = 'SYN-OTHER-001'
    expect(verifyPreviewPayload(forgedStudy).ok).toBe(false)

    const bothRules = [
      { candidateId: 'KRI-02', title: '安全性报告偏离 Z 分数', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 2, actionThreshold: 3, unit: 'SD' },
      { candidateId: 'KRI-03', title: '访视超窗偏离 Z 分数', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 2, actionThreshold: 3, unit: 'SD' },
    ]
    const tightened = [
      { candidateId: 'KRI-02', title: '安全性报告偏离 Z 分数', rbmCategoryId: 'SAFETY REPORTING', warningThreshold: 1.5, actionThreshold: 2.5, unit: 'SD' },
      { candidateId: 'KRI-03', title: '访视超窗偏离 Z 分数', rbmCategoryId: 'VISIT SCHEDULE', warningThreshold: 1.5, actionThreshold: 2.5, unit: 'SD' },
    ]
    const observations = [
      { siteId: 'SYN-SITE-SD-01', studyId: 'SYN-FICTION-SD-002', candidateId: 'KRI-02', value: 1.6, unit: 'SD' },
      { siteId: 'SYN-SITE-SD-01', studyId: 'SYN-FICTION-SD-002', candidateId: 'KRI-03', value: 1.6, unit: 'SD' },
    ]
    const draftPreview = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-SD-002',
      baseVersion: { versionId: 'MP-0001', status: 'approved', studyId: 'SYN-FICTION-SD-002', rules: bothRules },
      targetVersion: { versionId: 'DR-0002', status: 'draft', studyId: 'SYN-FICTION-SD-002', rules: tightened },
      observations,
    })
    expect(draftPreview.ok).toBe(true)
    if (!draftPreview.ok) return
    expect(draftPreview.data.ruleComparisons.map((rule) => [rule.candidateId, rule.unit, rule.rbmCategoryId])).toEqual([
      ['KRI-02', 'SD', 'SAFETY REPORTING'],
      ['KRI-03', 'SD', 'VISIT SCHEDULE'],
    ])
    expect(verifyPreviewPayload(draftPreview.data).ok).toBe(true)

    const rollbackPreview = computeCtqVersionPreview({
      studyId: 'SYN-FICTION-SD-002',
      baseVersion: { versionId: 'MP-0002', status: 'approved', previousVersionId: 'MP-0001', studyId: 'SYN-FICTION-SD-002', rules: tightened },
      targetVersion: { versionId: 'MP-0001', status: 'superseded', studyId: 'SYN-FICTION-SD-002', rules: bothRules },
      observations,
    })
    expect(rollbackPreview.ok).toBe(true)
    if (!rollbackPreview.ok) return
    expect(verifyPreviewPayload(rollbackPreview.data).ok).toBe(true)
    expect(rollbackPreview.data.ruleComparisons.every((rule) => rule.unit === 'SD')).toBe(true)
  })
})
