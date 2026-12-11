import { useState } from 'react'
import { useRbqmRisks, useReviewPack, useStudyCandidates, type ReviewRecord } from '../api/hooks'
import SyntheticNote from '../rbqm/SyntheticNote'

function canOpenRisk(risk: { exceedanceCount?: number; generatedAt?: string }): boolean {
  return typeof risk.exceedanceCount === 'number' && typeof risk.generatedAt === 'string' && risk.generatedAt.length > 0
}

function ReviewBody({ review }: { review: ReviewRecord }) {
  const warning = review.warningThreshold
  const action = review.actionThreshold
  const traceable = review.traceable === true
    && typeof review.configVersion === 'string'
    && review.configVersion.length > 0
    && typeof review.unit === 'string'
    && review.unit.length > 0
    && typeof warning === 'number'
    && typeof action === 'number'
  const qtlCount = Array.isArray(review.studyQtlIds) ? review.studyQtlIds.length : 0
  if (typeof review.exceedanceCount !== 'number' || !review.generatedAt) {
    return <p className="text-red-600">这条记录没有记下越界次数和生成时间，未打开复盘。</p>
  }
  return (
    <article
      data-review-pack={review.subjectId}
      data-traceable={traceable ? 'true' : 'false'}
      data-config-version={traceable ? review.configVersion : undefined}
      data-unit={traceable ? review.unit : undefined}
      data-warning={traceable ? String(warning) : undefined}
      data-action={traceable ? String(action) : undefined}
      data-exceedance-count={review.exceedanceCount == null ? undefined : String(review.exceedanceCount)}
      data-candidate-status={review.candidateStatus}
      data-human-decision={review.humanDecision}
      data-generated-at={review.generatedAt ?? undefined}
      data-qtl-count={String(qtlCount)}
      className="card-minimal"
    >
      <h3 className="text-h3 mb-3">只读复盘</h3>
      <p className="text-small mb-3">
        {traceable
          ? `阈值版本 ${review.configVersion} · 单位 ${review.unit} · 预警界限 ${warning} · 行动界限 ${action}`
          : '无法溯源'}
      </p>
      <p className="text-small mb-2">越界次数 {review.exceedanceCount}</p>
      <p className="text-small mb-2">候选状态 {review.candidateStatus}</p>
      <p className="text-small mb-2">人的决定 {review.humanDecision}</p>
      <p className="text-small mb-2">生成时间 {review.generatedAt}</p>
      <p className="text-small mb-4">研究级 QTL 条数 {qtlCount}</p>
      <p className="text-small mb-4" role="note">{review.rcaEvidence.disclaimer}</p>
      <div className="grid-cards grid-cols-1 xl:grid-cols-2">
        <section aria-label="系统规则触发事实" className="card-minimal">
          <h4 className="text-h3 mb-2">系统规则触发事实</h4>
          <p className="text-small">指标 {review.rcaEvidence.triggerFact.metric ?? '—'}</p>
          {review.subjectKind === 'risk' && <p className="text-small">观测值 {review.rcaEvidence.triggerFact.metricValue ?? '—'}</p>}
          <p className="text-small">级别 {review.rcaEvidence.triggerFact.level ?? '—'} · 范围 {review.rcaEvidence.triggerFact.scope ?? '—'} · 中心 {review.rcaEvidence.triggerFact.siteId ?? '—'}</p>
          {review.rcaEvidence.triggerFact.observations.map((item, index) => (
            <p className="text-small" key={`${item.observedAt}-${index}`}>越界观测 {item.value} · {item.observedAt}</p>
          ))}
        </section>
        <section aria-label="关联审计流转留痕" className="card-minimal">
          <h4 className="text-h3 mb-2">关联审计流转留痕</h4>
          {review.rcaEvidence.auditTrail.length === 0 && <p className="text-small">关联审计留痕未录入（证据缺口）</p>}
          {review.rcaEvidence.auditTrail.map((event) => (
            <div className="text-small mb-2" key={event.id}>
              <p>{event.id} · {event.eventType} · {event.timestamp}</p>
              <p>{event.fromStatus ?? '—'} → {event.toStatus ?? '—'} · {event.actor}</p>
              <p>{event.note}</p>
            </div>
          ))}
        </section>
        <section aria-label="人工录入研判" className="card-minimal">
          <h4 className="text-h3 mb-2">人工录入研判</h4>
          <p className="text-small">根因：{review.rcaEvidence.humanAssessment.rootCause.displayText}</p>
          <p className="text-small">处置摘要：{review.rcaEvidence.humanAssessment.actionSummary.displayText}</p>
          <p className="text-small">有效性验证说明：{review.rcaEvidence.humanAssessment.effectivenessNote.displayText}</p>
        </section>
        <section aria-label="证据缺口" className="card-minimal">
          <h4 className="text-h3 mb-2">证据缺口</h4>
          {review.rcaEvidence.evidenceGaps.length === 0 ? <p className="text-small">无证据缺口</p> : (
            <ul className="text-small list-disc pl-5">
              {review.rcaEvidence.evidenceGaps.map((gap) => <li key={gap.code}>{gap.label}：{gap.detail}</li>)}
            </ul>
          )}
        </section>
      </div>
    </article>
  )
}

export default function ReviewPack() {
  const risks = useRbqmRisks()
  const candidates = useStudyCandidates()
  const [openId, setOpenId] = useState<string | null>(null)
  const review = useReviewPack(openId)

  if (risks.isLoading || candidates.isLoading) return <div className="text-slate-500">加载中…</div>
  if (risks.isError || candidates.isError || !risks.data || !candidates.data) {
    return <div className="text-red-600">无法加载复盘。未改用另一套阈值。</div>
  }

  const rows = risks.data.filter((risk) => risk.studyId.startsWith('SYN-'))
  const pending = candidates.data.pending

  return (
    <div>
      <header className="mb-8">
        <h2 className="text-h1 mb-4">单条监查复盘</h2>
        <SyntheticNote />
        <p className="text-large leading-relaxed mt-3">
          打开一条合成风险或一条待确认候选，只读它已经绑定的历史阈值。人还没确认时，决定写未确认。
        </p>
      </header>
      <div className="grid-cards grid-cols-1 xl:grid-cols-2">
        <section className="card">
          <h3 className="text-h3 mb-4">合成风险</h3>
          {rows.map((risk) => {
            const openable = canOpenRisk(risk)
            const label = risk.candidateId ?? risk.id
            return (
              <article key={risk.id} data-review-subject={risk.id} data-openable={openable ? 'true' : 'false'} className="card-minimal mb-4">
                <p className="text-small mb-2">{risk.studyId} · {label}</p>
                <p className="text-small mb-3">{risk.title}</p>
                {openable ? (
                  <button type="button" className="btn-primary" onClick={() => setOpenId(label)}>
                    打开复盘 {label}
                  </button>
                ) : (
                  <p className="text-small">没有记下越界次数和生成时间，不能打开复盘。</p>
                )}
              </article>
            )
          })}
        </section>
        <section className="card">
          <h3 className="text-h3 mb-4">待确认候选</h3>
          {pending.length === 0 && <p className="text-small">没有待确认候选。</p>}
          {pending.map((item) => (
            <article key={item.id} data-review-subject={item.id} className="card-minimal mb-4">
              <p className="text-small mb-2">{item.studyId} · {item.siteId} · {item.metric}</p>
              <p className="text-small mb-3">越界次数 {item.exceedanceCount}</p>
              <button type="button" className="btn-primary" onClick={() => setOpenId(item.id)}>
                打开复盘 {item.id}
              </button>
            </article>
          ))}
        </section>
      </div>
      {openId && (
        <section className="mt-8" aria-label="复盘">
          {review.isLoading && <p className="text-small">加载复盘…</p>}
          {review.isError && <p className="text-red-600">无法加载这条复盘。未改用另一套阈值。</p>}
          {review.data && <ReviewBody review={review.data} />}
        </section>
      )}
    </div>
  )
}
