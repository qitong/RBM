import type {
  ReviewOpenGapChecklistItem,
  ReviewSummaryData,
  ReviewUnopenableItem,
} from './reviewSummaryStatic'

export const SINGLE_REVIEW_ARCHIVE_WATERMARK =
  '完全合成监查复盘归档摘要（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）'

export const SUMMARY_ARCHIVE_WATERMARK =
  '完全合成复盘汇总与未闭环 RCA 证据缺口清单（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）'

export const MARKDOWN_CONTENT_TYPE = 'text/markdown; charset=utf-8'

interface MarkdownAssessmentField {
  displayText: string
}

interface MarkdownObservation {
  value: number
  observedAt: string
}

interface MarkdownAuditEvent {
  id: string
  eventType: string
  actor: string
  timestamp: string
  fromStatus: string | null
  toStatus: string | null
  note: string
}

interface MarkdownGap {
  code: string
  label: string
}

export interface ReviewMarkdownSource {
  isSynthetic?: boolean
  autoInferenceDisabled?: boolean
  exportedAt?: string
  subjectId?: string
  subjectKind?: string
  studyId?: string | null
  candidateStatus?: string
  humanDecision?: string
  traceable?: boolean
  thresholdId?: string
  configVersion?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  rcaEvidence: {
    triggerFact: {
      metric: string | null
      metricValue: number | null
      level: string | null
      scope: string | null
      siteId: string | null
      observations: MarkdownObservation[]
    }
    humanAssessment: {
      rootCause: MarkdownAssessmentField
      actionSummary: MarkdownAssessmentField
      effectivenessNote: MarkdownAssessmentField
    }
    auditTrail: MarkdownAuditEvent[]
    evidenceGaps: MarkdownGap[]
  }
}

export function markdownScalar(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') {
    if (Number.isInteger(value)) return String(value)
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return value.replace(/\r|\n/g, ' ')
  return JSON.stringify(value)
}

function mdLine(key: string, value: unknown): string {
  return `- ${key}: ${markdownScalar(value)}`
}

function appendBoundThreshold(lines: string[], source: {
  traceable?: boolean
  thresholdId?: string
  configVersion?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
}): void {
  if (source.traceable === true) {
    if (source.thresholdId) lines.push(mdLine('thresholdId', source.thresholdId))
    lines.push(mdLine('configVersion', source.configVersion))
    lines.push(mdLine('unit', source.unit))
    lines.push(mdLine('warningThreshold', source.warningThreshold))
    lines.push(mdLine('actionThreshold', source.actionThreshold))
    return
  }
  lines.push('- 无法溯源')
}

export function renderReviewMarkdown(exported: ReviewMarkdownSource): string {
  const fact = exported.rcaEvidence.triggerFact
  const assessment = exported.rcaEvidence.humanAssessment
  const gaps = exported.rcaEvidence.evidenceGaps
  const audits = exported.rcaEvidence.auditTrail
  const observations = fact.observations ?? []
  const lines: string[] = [
    `# ${SINGLE_REVIEW_ARCHIVE_WATERMARK}`,
    '',
    '## 归档元数据',
    mdLine('isSynthetic', exported.isSynthetic ?? true),
    mdLine('autoInferenceDisabled', exported.autoInferenceDisabled ?? true),
    mdLine('siteScoringDisabled', true),
    mdLine('exportedAt', exported.exportedAt),
    mdLine('subjectId', exported.subjectId),
    mdLine('subjectType', exported.subjectKind),
    mdLine('studyId', exported.studyId),
    mdLine('siteId', fact.siteId),
    mdLine('metricId', fact.metric),
    mdLine('category', fact.scope),
    mdLine('status', `${exported.candidateStatus} / ${exported.humanDecision}`),
    '',
    '## 历史绑定阈值',
  ]
  if (exported.traceable === true) {
    lines.push(mdLine('traceable', true))
    appendBoundThreshold(lines, exported)
  } else {
    lines.push(mdLine('traceable', false))
    lines.push('- 无法溯源')
  }
  lines.push(
    '',
    '## 四栏 RCA 证据链',
    '### 触发与历史阈值溯源',
    mdLine('metricId', fact.metric),
    mdLine('category', fact.scope),
    mdLine('level', fact.level),
    mdLine('siteId', fact.siteId),
    mdLine('metricValue', fact.metricValue),
    mdLine('traceable', exported.traceable === true),
  )
  if (exported.traceable === true) {
    appendBoundThreshold(lines, exported)
  } else {
    lines.push('- 无法溯源')
  }
  if (observations.length > 0) {
    for (const item of observations) {
      lines.push(`- observation: ${markdownScalar(item.value)} · ${markdownScalar(item.observedAt)}`)
    }
  } else {
    lines.push('- observationCount: 0')
  }
  lines.push(
    '',
    '### 人工根因记录',
    mdLine('rootCause', assessment.rootCause.displayText),
    '',
    '### CAPA / 处置与任务',
    mdLine('actionSummary', assessment.actionSummary.displayText),
    '',
    '### 有效性验证与审计留痕',
    mdLine('effectivenessNote', assessment.effectivenessNote.displayText),
  )
  if (audits.length > 0) {
    for (const event of audits) {
      lines.push(
        '- audit: '
        + `${markdownScalar(event.id)} · `
        + `${markdownScalar(event.eventType)} · `
        + `${markdownScalar(event.timestamp)} · `
        + `${markdownScalar(event.fromStatus)} → ${markdownScalar(event.toStatus)} · `
        + `${markdownScalar(event.actor)} · `
        + `${markdownScalar(event.note)}`,
      )
    }
  } else {
    lines.push('- auditTrailCount: 0')
  }
  lines.push('', '## 未闭环证据缺口')
  if (gaps.length > 0) {
    lines.push(mdLine('evidenceGapCount', gaps.length))
    for (const gap of gaps) {
      lines.push(`- gap: ${gap.code} · ${gap.label}`)
    }
  } else {
    lines.push('- evidenceGapCount: 0')
  }
  return `${lines.join('\n')}\n`
}

function appendChecklistItem(lines: string[], item: ReviewOpenGapChecklistItem): void {
  lines.push(
    `### ${item.subjectId}`,
    mdLine('subjectId', item.subjectId),
    mdLine('subjectType', item.subjectKind),
    mdLine('studyId', item.studyId),
    mdLine('siteId', item.siteId),
    mdLine('metricId', item.metric),
    mdLine('category', item.scope),
    mdLine('traceable', item.traceable === true),
  )
  if (item.traceable === true) {
    appendBoundThreshold(lines, item)
  } else {
    lines.push('- 无法溯源')
  }
  lines.push(mdLine('status', `${item.candidateStatus} / ${item.humanDecision}`))
  lines.push(mdLine('evidenceGapCount', item.evidenceGaps.length))
  for (const gap of item.evidenceGaps) {
    lines.push(`- gap: ${gap.code} · ${gap.label}`)
  }
}

function appendUnopenableItem(lines: string[], item: ReviewUnopenableItem): void {
  lines.push(
    `### ${item.subjectId}`,
    mdLine('subjectId', item.subjectId),
    mdLine('subjectType', item.subjectKind),
    mdLine('studyId', item.studyId),
    mdLine('siteId', item.siteId),
    mdLine('reasonCode', item.reasonCode),
    mdLine('reasonLabel', item.reasonLabel),
  )
}

export function renderReviewSummaryMarkdown(summary: ReviewSummaryData, exportedAt: string): string {
  const totals = summary.totals
  const lines: string[] = [
    `# ${SUMMARY_ARCHIVE_WATERMARK}`,
    '',
    '## 归档元数据',
    mdLine('isSynthetic', summary.isSynthetic ?? true),
    mdLine('autoInferenceDisabled', summary.autoInferenceDisabled ?? true),
    mdLine('siteScoringDisabled', summary.siteScoringDisabled ?? true),
    mdLine('exportedAt', exportedAt),
    mdLine('generatedAt', summary.generatedAt),
    mdLine('studyFilter', summary.studyFilter ? summary.studyFilter : 'ALL'),
    '',
    '## 汇总计数',
    mdLine('openableCount', totals.openableCount),
    mdLine('completeCount', totals.completeEvidenceCount),
    mdLine('withGapCount', totals.withEvidenceGapsCount),
    mdLine('untraceableCount', totals.untraceableThresholdCount),
    mdLine('unopenableCount', totals.unopenableCount),
    '',
    '## 缺口类别分布',
  ]
  for (const row of summary.gapDistribution) {
    lines.push(
      '- gap: '
      + `code=${row.code} · `
      + `label=${row.label} · `
      + `subjectCount=${row.subjectCount} · `
      + `subjectIds=${row.subjectIds.join(', ')}`,
    )
  }
  lines.push('', '## 中心客观计数')
  if (summary.siteBreakdown.length > 0) {
    for (const row of summary.siteBreakdown) {
      lines.push(
        '- site: '
        + `studyId=${markdownScalar(row.studyId)} · `
        + `siteId=${markdownScalar(row.siteId)} · `
        + `scopeLabel=${markdownScalar(row.scopeLabel)} · `
        + `openableCount=${row.openableCount} · `
        + `completeCount=${row.completeEvidenceCount} · `
        + `withGapCount=${row.withEvidenceGapsCount} · `
        + `untraceableCount=${row.untraceableThresholdCount} · `
        + `unopenableCount=${row.unopenableCount}`,
      )
    }
  } else {
    lines.push('- siteCount: 0')
  }
  lines.push('', '## 未闭环证据缺口清单')
  if (summary.openGapChecklist.length === 0) {
    lines.push('- openGapChecklistCount: 0')
  }
  for (const item of summary.openGapChecklist) {
    appendChecklistItem(lines, item)
  }
  lines.push('', '## 不可打开复盘提示')
  if (summary.unopenableItems.length === 0) {
    lines.push('- unopenableItemCount: 0')
  }
  for (const item of summary.unopenableItems) {
    appendUnopenableItem(lines, item)
  }
  return `${lines.join('\n')}\n`
}

export function reviewMarkdownFilename(subjectId: string): string {
  return `rbqm-review-${subjectId.replace(/[^A-Za-z0-9._-]/g, '_')}.md`
}

export function reviewSummaryMarkdownFilename(studyFilter: string | null | undefined): string {
  const scope = studyFilter ? studyFilter : 'ALL'
  return `rbm-synthetic-review-gap-checklist-${scope.replace(/[^A-Za-z0-9._-]/g, '_')}.md`
}
