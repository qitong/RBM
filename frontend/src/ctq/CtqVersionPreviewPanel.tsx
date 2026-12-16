import { useEffect, useRef, useState } from 'react'
import type {
  ApprovedMonitoringVersion,
  CtqDraft,
  MonitoringMethod,
} from '../api/hooks'
import {
  BLOCKING_PREVIEW_LABEL,
  SYNTHETIC_PREVIEW_BANNER,
  requestCtqVersionPreview,
  resolveReachableRollbackPredecessor,
  type CtqVersionPreviewOutcome,
  type CtqVersionPreviewRequest,
  type DraftDecisionPreviewInput,
} from './versionPreview'

export interface DraftDecisionField {
  accept: boolean
  warning: string
  action: string
  method: MonitoringMethod
}

export interface CtqVersionPreviewPanelProps {
  active: ApprovedMonitoringVersion | null
  versions: ApprovedMonitoringVersion[]
  draft: CtqDraft | null
  decisions: Record<string, DraftDecisionField>
}

export type PreviewMode = 'builtin-mist' | 'builtin-sd' | 'live-draft' | 'live-rollback'

function parseDecisionNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const num = Number(trimmed)
  return Number.isFinite(num) ? num : null
}

function buildDraftDecisions(
  draft: CtqDraft,
  decisions: Record<string, DraftDecisionField>,
): DraftDecisionPreviewInput[] {
  return draft.candidates
    .filter((candidate) => candidate.kind === 'kri')
    .map((candidate) => {
      const decision = decisions[candidate.id]
      return {
        candidateId: candidate.id,
        accept: decision?.accept === true,
        warningThreshold: decision
          ? parseDecisionNumber(decision.warning)
          : candidate.suggestedWarning,
        actionThreshold: decision
          ? parseDecisionNumber(decision.action)
          : candidate.suggestedAction,
        unit: candidate.unit,
      }
    })
}

export default function CtqVersionPreviewPanel({
  active,
  versions,
  draft,
  decisions,
}: CtqVersionPreviewPanelProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [mode, setMode] = useState<PreviewMode>('builtin-mist')
  const [loading, setLoading] = useState(false)
  const [outcome, setOutcome] = useState<CtqVersionPreviewOutcome | null>(null)
  const reqSeqRef = useRef(0)

  const rollbackResolution = resolveReachableRollbackPredecessor(active, versions)
  const rollbackCandidates = rollbackResolution.ok ? [rollbackResolution.predecessor] : []
  const effectiveRollbackId = rollbackResolution.ok ? rollbackResolution.predecessor.versionId : ''
  const draftDecisionsPayload = draft ? buildDraftDecisions(draft, decisions) : []

  async function executePreview(nextMode: PreviewMode, explicitRollbackId?: string) {
    const seq = ++reqSeqRef.current
    setLoading(true)
    try {
      let req: CtqVersionPreviewRequest
      if (nextMode === 'builtin-mist') {
        req = { mode: 'scenario', scenarioId: 'mist-v1-to-v2' }
      } else if (nextMode === 'builtin-sd') {
        req = { mode: 'scenario', scenarioId: 'sd-v1-to-v2' }
      } else if (nextMode === 'live-draft') {
        if (!active || !draft) {
          if (seq === reqSeqRef.current) {
            setOutcome({
              ok: false,
              kind: 'blocked',
              blockingLabel: BLOCKING_PREVIEW_LABEL,
              code: 'MISSING_VERSION',
              message: `${BLOCKING_PREVIEW_LABEL}：需要同时存在已批准生效版本与待审草稿`,
            })
          }
          return
        }
        req = {
          mode: 'draft',
          baseVersionId: active.versionId,
          targetDraftId: draft.draftId,
          draftDecisions: buildDraftDecisions(draft, decisions),
        }
      } else {
        if (!active || !rollbackResolution.ok) {
          if (seq === reqSeqRef.current) {
            setOutcome(
              rollbackResolution.ok
                ? {
                    ok: false,
                    kind: 'blocked',
                    blockingLabel: BLOCKING_PREVIEW_LABEL,
                    code: 'NO_ACTIVE_PLAN',
                    message: `${BLOCKING_PREVIEW_LABEL}：尚无已批准的当前生效监测计划`,
                  }
                : rollbackResolution,
            )
          }
          return
        }
        const targetId = explicitRollbackId ?? rollbackResolution.predecessor.versionId
        req = {
          mode: 'rollback',
          baseVersionId: active.versionId,
          targetVersionId: targetId,
        }
        const nextOutcome = await requestCtqVersionPreview(req)
        if (seq === reqSeqRef.current) {
          if (targetId !== rollbackResolution.predecessor.versionId && nextOutcome.ok) {
            setOutcome({
              ok: false,
              kind: 'blocked',
              blockingLabel: BLOCKING_PREVIEW_LABEL,
              code: 'UNREACHABLE_ROLLBACK_TARGET',
              message: `${BLOCKING_PREVIEW_LABEL}：真实回滚仅支持回滚至直接前驱版本 ${rollbackResolution.predecessor.versionId}`,
            })
          } else {
            setOutcome(nextOutcome)
          }
        }
        return
      }
      const nextOutcome = await requestCtqVersionPreview(req)
      if (seq === reqSeqRef.current) {
        setOutcome(nextOutcome)
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }

  const previewTriggerKey = !isOpen
    ? 'closed'
    : mode === 'builtin-mist'
      ? 'open:builtin-mist'
      : mode === 'builtin-sd'
        ? 'open:builtin-sd'
        : mode === 'live-draft'
          ? `open:live-draft:${active?.versionId ?? ''}:${draft?.draftId ?? ''}:${JSON.stringify(draftDecisionsPayload)}`
          : `open:live-rollback:${active?.versionId ?? ''}:${effectiveRollbackId}:${rollbackResolution.ok ? rollbackResolution.predecessor.studyCode : rollbackResolution.code}`

  useEffect(() => {
    if (!isOpen) return
    void executePreview(mode)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewTriggerKey])

  function onOpen() {
    setIsOpen(true)
  }

  function onClose() {
    setIsOpen(false)
  }

  function onSelectMode(nextMode: PreviewMode) {
    if (nextMode === mode) {
      void executePreview(nextMode)
    } else {
      setMode(nextMode)
    }
  }

  function onChangeRollbackTarget(nextTargetId: string) {
    if (mode !== 'live-rollback') {
      setMode('live-rollback')
    }
    void executePreview('live-rollback', nextTargetId)
  }

  return (
    <section
      aria-label="版本变更只读影响预演"
      data-ctq-version-preview="true"
      data-preview-open={isOpen ? 'true' : 'false'}
      className="border rounded-lg p-4 flex flex-col gap-3"
      style={{ borderColor: 'var(--color-border)' }}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-h3">版本变更只读影响预演</h2>
          <p className="text-small">
            支持固定 3 条合成百分比规则（KRI-01 overdue_consent_rate、KRI-02 query_overdue_pct、KRI-03
            visit_out_of_window_pct）与既有 SD 规则同屏只读对比，不自动修改生效版本。
          </p>
        </div>
        {!isOpen ? (
          <button
            type="button"
            className="btn-secondary"
            aria-expanded="false"
            data-testid="open-version-preview"
            onClick={onOpen}
          >
            打开版本变更只读影响预演
          </button>
        ) : (
          <button
            type="button"
            className="btn-secondary"
            aria-expanded="true"
            data-testid="close-version-preview"
            onClick={onClose}
          >
            关闭只读预演
          </button>
        )}
      </div>

      {isOpen && (
        <div className="flex flex-col gap-4">
          <p
            className="text-small font-medium border rounded px-3 py-2"
            style={{ borderColor: 'var(--color-border)' }}
            data-preview-banner="true"
          >
            {SYNTHETIC_PREVIEW_BANNER}
          </p>

          <div className="flex flex-wrap gap-2 items-center" role="group" aria-label="预演对比模式">
            <button
              type="button"
              className={mode === 'builtin-mist' ? 'btn-primary' : 'btn-secondary'}
              data-preview-mode="builtin-mist"
              onClick={() => onSelectMode('builtin-mist')}
            >
              内置百分比预演（v-mist-1 → v-mist-2）
            </button>
            <button
              type="button"
              className={mode === 'builtin-sd' ? 'btn-primary' : 'btn-secondary'}
              data-preview-mode="builtin-sd"
              onClick={() => onSelectMode('builtin-sd')}
            >
              内置 SD 预演（v-sd-1 → v-sd-2）
            </button>
            <button
              type="button"
              className={mode === 'live-draft' ? 'btn-primary' : 'btn-secondary'}
              data-preview-mode="live-draft"
              disabled={!active || !draft}
              onClick={() => onSelectMode('live-draft')}
            >
              批准前预演（当前生效 vs 待审草稿）
            </button>
            <button
              type="button"
              className={mode === 'live-rollback' ? 'btn-primary' : 'btn-secondary'}
              data-preview-mode="live-rollback"
              disabled={!active}
              onClick={() => onSelectMode('live-rollback')}
            >
              回滚前预演（当前生效 vs 历史版本）
            </button>
          </div>

          {mode === 'live-rollback' && rollbackCandidates.length > 0 && (
            <label className="text-small flex items-center gap-2">
              回滚对比目标版本
              <select
                aria-label="回滚对比目标版本"
                className="border rounded px-2 py-1 text-body"
                value={effectiveRollbackId}
                onChange={(event) => onChangeRollbackTarget(event.target.value)}
              >
                {rollbackCandidates.map((version) => (
                  <option key={version.versionId} value={version.versionId}>
                    {version.versionId}（{version.status}）
                  </option>
                ))}
              </select>
            </label>
          )}

          {loading && <p className="text-body">正在计算只读版本影响预演…</p>}

          {!loading && outcome && !outcome.ok && outcome.kind === 'blocked' && (
            <div
              role="alert"
              data-preview-status="blocked"
              data-preview-code={outcome.code}
              className="border rounded-lg p-3 flex flex-col gap-1"
              style={{ borderColor: 'var(--color-border)' }}
            >
              <p className="text-body font-bold">{BLOCKING_PREVIEW_LABEL}</p>
              <p className="text-small">{outcome.message}</p>
              <p className="text-small">
                未借用 RBQM 历史阈值存储，未回退默认 SD 界限，当前生效计划与预设零变化。
              </p>
            </div>
          )}

          {!loading && outcome && !outcome.ok && outcome.kind === 'network' && (
            <div
              role="alert"
              data-preview-status="error"
              className="border rounded-lg p-3 flex flex-col gap-1"
              style={{ borderColor: 'var(--color-border)' }}
            >
              <p className="text-body">{outcome.message}</p>
            </div>
          )}

          {!loading && outcome && outcome.ok && (
            <div
              data-preview-status="ready"
              data-preview-study={outcome.data.studyId}
              className="flex flex-col gap-4"
            >
              <p className="text-body">
                研究 {outcome.data.studyId} · 基线 {outcome.data.baseVersion.versionId} → 目标{' '}
                {outcome.data.targetVersion.versionId} · 只读预演（autoApplied=false）
              </p>
              <p className="text-small font-medium" data-overall-summary="true">
                全局汇总：共 {outcome.data.overallSummary.totalRules} 条对比规则 ·{' '}
                {outcome.data.overallSummary.totalSiteEvaluations} 项合成中心评估 · 分级迁移{' '}
                {outcome.data.overallSummary.changedEvaluations} 项（收紧升级{' '}
                {outcome.data.overallSummary.escalatedEvaluations} · 放宽降级{' '}
                {outcome.data.overallSummary.deescalatedEvaluations} · 不变{' '}
                {outcome.data.overallSummary.unchangedEvaluations}）
              </p>

              {outcome.data.ruleComparisons.map((rule) => (
                <article
                  key={rule.candidateId}
                  aria-label={`规则预演 ${rule.candidateId}`}
                  data-preview-rule={rule.candidateId}
                  data-preview-metric={rule.metric}
                  data-rule-unit={rule.unit}
                  className="border rounded-lg p-3 flex flex-col gap-3"
                  style={{ borderColor: 'var(--color-border)' }}
                >
                  <div className="flex flex-col gap-1">
                    <p className="text-body font-medium">
                      {rule.candidateId} · {rule.title}（{rule.metric}） · 对应类别 {rule.rbmCategoryId} · 单位{' '}
                      {rule.unit}
                    </p>
                    <p className="text-small" data-bounds-comparison={rule.candidateId}>
                      基线界限：预警 {rule.baseBounds.formattedWarning} / 行动{' '}
                      {rule.baseBounds.formattedAction} → 目标界限：预警{' '}
                      {rule.targetBounds.formattedWarning} / 行动 {rule.targetBounds.formattedAction}
                    </p>
                    <p className="text-small" data-rule-summary={rule.candidateId}>
                      共 {rule.summary.totalSites} 个合成中心 · 分级迁移 {rule.summary.changedSites} 个（收紧升级{' '}
                      {rule.summary.escalatedSites} · 放宽降级 {rule.summary.deescalatedSites} · 不变{' '}
                      {rule.summary.unchangedSites}）
                    </p>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-small">
                      <thead>
                        <tr className="border-b" style={{ borderColor: 'var(--color-border)' }}>
                          <th className="py-1 pr-3">合成中心</th>
                          <th className="py-1 pr-3">观测值（原单位）</th>
                          <th className="py-1 pr-3">基线分级</th>
                          <th className="py-1 pr-3">目标分级</th>
                          <th className="py-1">分级迁移</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rule.siteImpacts.map((site) => (
                          <tr
                            key={site.siteId}
                            data-preview-site={site.siteId}
                            data-preview-rule-site={`${rule.candidateId}:${site.siteId}`}
                            data-site-unit={site.unit}
                            data-base-level={site.baseLevel}
                            data-target-level={site.targetLevel}
                            data-migration-direction={site.direction}
                            className="border-b"
                            style={{ borderColor: 'var(--color-border)' }}
                          >
                            <td className="py-1.5 pr-3">{site.siteId}</td>
                            <td className="py-1.5 pr-3">{site.formattedValue}</td>
                            <td className="py-1.5 pr-3">{site.baseLevelLabel}</td>
                            <td className="py-1.5 pr-3">{site.targetLevelLabel}</td>
                            <td className="py-1.5">
                              {site.transitionLabel}（{site.directionLabel}）
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
