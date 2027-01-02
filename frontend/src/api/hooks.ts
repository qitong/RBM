import { useQuery } from '@tanstack/react-query'
import { fetchBudgetBrief } from '../rbqm/budgetBriefStatic'
import { fetchCapaEvidence } from '../rbqm/capaEvidenceStatic'
import { fetchRactCoverage, type RactGap } from '../rbqm/ractProvenanceStatic'
import {
  COMBINED_AUDIT_ACTIONS,
  COMBINED_AUDIT_WATERMARK,
  CTQ_EMPTY_NOTICE,
  NON_PART11_NOTICE,
  buildCombinedAuditPath,
  buildCombinedAuditQuery,
  combinedAuditFilename,
  fetchCombinedAudit,
  fetchCombinedAuditJsonExport,
  fetchCombinedAuditMarkdownExport,
  formatCombinedAuditError,
  isCombinedAuditData,
  isCombinedAuditEvent,
  isCombinedAuditJsonExport,
  triggerArchiveDownload,
  type AuditSourceStore,
  type AuditSourceStoreFilter,
  type CombinedAuditAction,
  type CombinedAuditData,
  type CombinedAuditEvent,
  type CombinedAuditFilters,
  type CombinedAuditJsonExport,
  type CombinedAuditMarkdownExport,
  type CombinedAuditStoreMeta,
} from '../rbqm/combinedAudit'
import { ApiError, apiGet, apiGetStrict, apiSendStrict } from './client'
import {
  isStaticFallbackEnabled,
  shouldFallbackOnNetworkError,
  shouldFallbackOnStaticHostResponse,
} from './staticFallback'
import {
  SYNTHETIC_OPTIMIZER_STUDY_ID,
  evaluateResourceOptimizerStatic,
  isResourceOptimizerResult,
  type OptimizerHardConstraint,
  type OptimizerImprovementStep,
  type OptimizerIndicator,
  type OptimizerIndicatorSelection,
  type OptimizerMethodPlan,
  type OptimizerPresetScenario,
  type OptimizerTierKey,
  type OptimizerTierSpec,
  type OptimizerUncoveredRisk,
  type ResourceOptimizerResult,
} from '../rbqm/resourceOptimizerStatic'
import {
  EVIDENCE_GAP_CATALOG,
  REVIEW_SUMMARY_BANNER_TEXT,
  REVIEW_SUMMARY_WATERMARK,
  evaluateReviewSummaryStatic,
  isCleanSyntheticId,
  isReviewGapChecklistExportPackage,
  isReviewSummaryData,
  type ReviewEvidenceGap,
  type ReviewGapChecklistExportPackage,
  type ReviewGapDistributionItem,
  type ReviewOpenGapChecklistItem,
  type ReviewSiteBreakdownItem,
  type ReviewSummaryData,
  type ReviewSummaryTotals,
  type ReviewUnopenableItem,
} from '../rbqm/reviewSummaryStatic'
import {
  MARKDOWN_CONTENT_TYPE,
  SINGLE_REVIEW_ARCHIVE_WATERMARK,
  SUMMARY_ARCHIVE_WATERMARK,
  renderReviewMarkdown,
  renderReviewSummaryMarkdown,
  reviewMarkdownFilename,
  reviewSummaryMarkdownFilename,
} from '../rbqm/reviewMarkdown'

export interface Site {
  id: string
  name: string
  region: string
  enrolled: number
  target: number
  pi: string
}

export interface SiteMetrics {
  siteId: string
  timeline: string[]
  pd: number[]
  ae: number[]
  enrollment: number[]
  query: number[]
}

export function useSites() {
  return useQuery({ queryKey: ['sites'], queryFn: () => apiGet<Site[]>('/api/sites') })
}

export function useSite(id: string) {
  return useQuery({ queryKey: ['site', id], queryFn: () => apiGet<Site>(`/api/sites/${id}`), enabled: !!id })
}

export function useSiteMetrics(id: string) {
  return useQuery({ queryKey: ['site-metrics', id], queryFn: () => apiGet<SiteMetrics>(`/api/sites/${id}/metrics`), enabled: !!id })
}

export interface BenchmarkRow {
  siteId: string
  name: string
  progressPct: number
  pdTotal: number
  pdZScore: number
  queryTotal: number
}

export interface TrendPoint {
  x: number
  y: number
}

export interface TrendAnalysis {
  trendLine: TrendPoint[]
  upperBand: TrendPoint[]
  lowerBand: TrendPoint[]
  slope: number
  intercept: number
  r_squared: number
}

export interface BenchmarkData {
  points: BenchmarkRow[]
  trend: TrendAnalysis
}

export function useBenchmark() {
  return useQuery({ queryKey: ['benchmark'], queryFn: () => apiGet<BenchmarkData>('/api/benchmark') })
}

export interface CorrelationPoint {
  siteId: string
  name: string
  pdTotal: number
  queryTotal: number
}

export interface CorrelationData {
  points: CorrelationPoint[]
  pearson: number
  spearman: number
  slope: number
  intercept: number
}

export function useCorrelation() {
  return useQuery({ queryKey: ['correlation'], queryFn: () => apiGet<CorrelationData>('/api/correlation') })
}

export interface Investigator {
  id: string
  name: string
  experience: string
  siteIds: string[]
}

export interface InvestigatorMetrics {
  investigatorId: string
  timeline: string[]
  pdByCategory: Record<string, number[]>
  pdTotal: number[]
  aeCounts: number[]
}

export function useInvestigators() {
  return useQuery({ queryKey: ['investigators'], queryFn: () => apiGet<Investigator[]>('/api/investigators') })
}

export function useInvestigator(id: string) {
  return useQuery({ queryKey: ['investigator', id], queryFn: () => apiGet<Investigator>(`/api/investigators/${id}`), enabled: !!id })
}

export function useInvestigatorMetrics(id: string) {
  return useQuery({ queryKey: ['investigator-metrics', id], queryFn: () => apiGet<InvestigatorMetrics>(`/api/investigators/${id}/metrics`), enabled: !!id })
}

export interface ForecastSeries {
  forecast: number[]
  lower: number[]
  upper: number[]
  slope: number
  intercept: number
}

export interface ForecastData {
  siteId: string
  historical: { timeline: string[]; pd: number[]; ae: number[] }
  forecastTimeline: string[]
  pd: ForecastSeries
  ae: ForecastSeries
}

export function useForecast(siteId: string) {
  return useQuery({
    queryKey: ['forecast', siteId],
    queryFn: () => apiGet<ForecastData>(`/api/sites/${siteId}/forecast`),
    enabled: !!siteId,
  })
}

export interface CapaRecord {
  id: string
  siteId: string
  category: string
  openDate: string
  closeDate: string
  status: string
  cycleTimeDays?: number
}

export interface CapaSiteEfficiency {
  siteId: string
  avgCycleTimeDays: number
  count: number
  closureRate: number
}

export interface CapaCategoryEfficiency {
  category: string
  avgCycleTimeDays: number
  count: number
}

export interface CapaEfficiency {
  avgCycleTimeDays: number
  medianCycleTimeDays: number
  closureRate: number
  bySite: CapaSiteEfficiency[]
  byCategory: CapaCategoryEfficiency[]
}

export function useCapaList() {
  return useQuery({
    queryKey: ['capa'],
    queryFn: async () => {
      const body = unwrapContract<CapaRecord[]>(await apiGetStrict<unknown>('/api/rbqm/actions'))
      if (!Array.isArray(body)) throw new Error('CAPA action contract mismatch')
      return body
    },
  })
}

export function useCapaEfficiency() {
  return useQuery({
    queryKey: ['capa-efficiency'],
    queryFn: async () => {
      const body = unwrapContract<CapaEfficiency>(await apiGetStrict<unknown>('/api/rbqm/capa/efficiency'))
      if (!body || typeof body !== 'object' || !('avgCycleTimeDays' in body)) {
        throw new Error('CAPA efficiency contract mismatch')
      }
      return body
    },
  })
}

export interface Task {
  taskId: string
  title: string
  relatedAlertId: string | null
  siteId: string
  siteName: string
  assignee: string
  category: string
  status: 'To Do' | 'In Progress' | 'Resolved'
  priority: 'Low' | 'Medium' | 'High' | 'Critical'
  createdAt: string
  dueDate: string
}

export function useTaskList() {
  return useQuery({
    queryKey: ['tasks'],
    queryFn: async () => {
      const body = unwrapContract<Task[]>(await apiGetStrict<unknown>('/api/rbqm/tasks'))
      if (!Array.isArray(body)) throw new Error('task contract mismatch')
      return body
    },
  })
}

export type ClinicalEventType = 'AE' | 'SAE' | 'Diagnosis' | 'LabFinding' | 'TreatmentChange' | 'Surgery' | 'Progression' | 'Hospitalization'
export type TrialEventType = 'Screening' | 'Enrollment' | 'Visit' | 'PD' | 'MissedVisit' | 'EarlyTermination' | 'StudyDrugHold'

export interface ClinicalEvent {
  type: ClinicalEventType
  date: string
  severity: string
  description: string
}

export interface TrialEvent {
  type: TrialEventType
  date: string
  severity: string
  description: string
}

export interface ProblemItem {
  diagnosis: string
  onsetDate: string
  category: string
}

export interface Treatment {
  name: string
  type: 'medication' | 'surgery' | 'procedure'
  startDate: string
  status: 'ongoing' | 'discontinued' | 'completed'
}

export interface Subject {
  subjectId: string
  siteId: string
  siteName: string
  enrollmentDate: string
  riskScore: number
  aeCount: number
  pdCount: number
  missedVisitCount: number
  problemList: ProblemItem[]
  treatments: Treatment[]
  clinicalEvents: ClinicalEvent[]
  trialEvents: TrialEvent[]
}

export function useSubjectList() {
  return useQuery({ queryKey: ['subjects'], queryFn: () => apiGet<Subject[]>('/api/subjects') })
}

export interface SiteDataQuality {
  siteId: string
  siteName: string
  metricsMonth: string
  avgEntryDelayDays: number
  totalQueriesIssued: number
  openQueries: number
  resolvedQueries: number
  avgQueryResolutionDays: number
  missingPagesCount: number
}

export function useDataQuality() {
  return useQuery({ queryKey: ['data-quality'], queryFn: () => apiGet<SiteDataQuality[]>('/api/data-quality') })
}

export interface ForecastHistoryPoint {
  month: string
  value: number
}

export interface SiteForecast {
  siteId: string
  siteName: string
  metricName: string
  historicalData: ForecastHistoryPoint[]
  forecast: {
    nextMonth: string
    predictedValue: number
    confidenceInterval: [number, number]
  }
}

export function useRiskForecast() {
  return useQuery({ queryKey: ['risk-forecast'], queryFn: () => apiGet<SiteForecast[]>('/api/risk-forecast') })
}

export type AuditActionType =
  | 'UPDATE_THRESHOLD'
  | 'CLOSE_ALERT'
  | 'CREATE_TASK'
  | 'RESOLVE_TASK'
  | 'UPDATE_SUBJECT'
  | 'EXPORT_REPORT'
  | 'STATE_TRANSITION'

export interface AuditLog {
  logId: string
  timestamp: string
  userId: string
  userName: string
  actionType: AuditActionType
  description: string
  details: Record<string, unknown>
}

export function useAuditLogs() {
  return useQuery({
    queryKey: ['audit-logs'],
    queryFn: async () => {
      const body = unwrapContract<AuditLog[] | { logs: AuditLog[] }>(await apiGetStrict<unknown>('/api/rbqm/audit'))
      if (Array.isArray(body)) return body
      if (body && Array.isArray(body.logs)) return body.logs
      throw new Error('audit contract mismatch')
    },
  })
}

export function useCombinedAudit(filters?: CombinedAuditFilters) {
  const path = buildCombinedAuditPath('/api/rbqm/audit/combined', filters)
  return useQuery({
    queryKey: ['rbqm-combined-audit', path],
    queryFn: () => fetchCombinedAudit(filters),
  })
}

export {
  COMBINED_AUDIT_ACTIONS,
  COMBINED_AUDIT_WATERMARK,
  CTQ_EMPTY_NOTICE,
  NON_PART11_NOTICE,
  buildCombinedAuditPath,
  buildCombinedAuditQuery,
  combinedAuditFilename,
  fetchCombinedAudit,
  fetchCombinedAuditJsonExport,
  fetchCombinedAuditMarkdownExport,
  formatCombinedAuditError,
  isCombinedAuditData,
  isCombinedAuditEvent,
  isCombinedAuditJsonExport,
  triggerArchiveDownload,
}

export type {
  AuditSourceStore,
  AuditSourceStoreFilter,
  CombinedAuditAction,
  CombinedAuditData,
  CombinedAuditEvent,
  CombinedAuditFilters,
  CombinedAuditJsonExport,
  CombinedAuditMarkdownExport,
  CombinedAuditStoreMeta,
}

function unwrapContract<T>(payload: unknown): T {
  if (
    payload !== null &&
    typeof payload === 'object' &&
    'isSynthetic' in payload &&
    'data' in payload
  ) {
    return (payload as { data: T }).data
  }
  return payload as T
}

export type ReportType = 'Monthly' | 'SiteDeepDive' | 'CapaAnalysis' | 'Custom'

export interface ReportSummary {
  totalCriticalAlerts: number
  unresolvedTasks: number
  avgEntryDelayDays: number
  highestRiskSite: string
}

export interface Report {
  reportId: string
  title: string
  type: ReportType
  period: string
  generatedBy: string
  generatedAt: string
  status: 'Ready' | 'Generating' | 'Failed'
  format: 'PDF' | 'Excel'
  sizeMb: number
  summary: ReportSummary
}

export function useReportList() {
  return useQuery({ queryKey: ['reports'], queryFn: () => apiGet<Report[]>('/api/reports') })
}

export type CtqCandidateKind = 'critical_data' | 'ctq' | 'qtl' | 'kri'
export type MonitoringMethod = 'SDV' | 'SDR' | 'CENTRAL_REVIEW' | 'SYSTEM_CHECK'

export interface CtqCandidate {
  id: string
  kind: CtqCandidateKind
  approvalStatus: 'candidate'
  title: string
  quote: string
  line: number
  rbmCategoryId: string | null
  linkedProcess: string | null
  suggestedWarning: number | null
  suggestedAction: number | null
  unit: string | null
}

export interface CtqDraft {
  ok: true
  dataSourceMode: 'synthetic'
  disclaimer: string
  draftId: string
  approvalStatus: 'unapproved'
  studyCode: string
  studyTitle: string
  sourceHash: string
  unlinkedCriticalData: string[]
  candidates: CtqCandidate[]
}

export interface MonitoringRule {
  candidateId: string
  kind: CtqCandidateKind
  title: string
  rbmCategoryId: string | null
  warningThreshold: number | null
  actionThreshold: number | null
  monitoringMethod: MonitoringMethod
  quote: string
  line: number
}

export interface LegacyThresholdMapping {
  rbmCategoryId: string
  warningThreshold: number
  actionThreshold: number
  monitoringMethod: MonitoringMethod
  candidateId: string
  unit?: string | null
  source: 'approved_kri'
}

export interface ApprovedMonitoringVersion {
  versionId: string
  status: 'approved' | 'superseded' | 'rolled_back'
  approvalStatus: 'approved'
  studyCode: string
  studyTitle: string
  sourceHash: string
  sourceDraftId: string
  approvedBy: string
  approvedAt: string
  previousVersionId: string | null
  rules: MonitoringRule[]
  legacyThresholdMap: LegacyThresholdMapping[]
  studyQtls: MonitoringRule[]
}

export interface ActivePlanResponse {
  ok: true
  dataSourceMode: 'synthetic'
  disclaimer: string
  active: ApprovedMonitoringVersion | null
  effectiveThresholds?: Array<{
    id: string
    warningThreshold: number
    actionThreshold: number
    monitoringMethod: string | null
    candidateId: string | null
    versionId: string | null
    effective: boolean
  }>
  pendingCapabilities?: Array<{ id: string; status: string; reason: string }>
  riskFieldMap: Array<{ rbmField: string; joinsOn?: string; source?: string; note?: string }>
  readEntry: { page?: string; appliesTo: string[]; doesNotOverwrite: string[] }
}

export interface CtqVersionsResponse {
  ok: true
  dataSourceMode: 'synthetic'
  disclaimer: string
  versions: ApprovedMonitoringVersion[]
  events: Array<{ eventId: string; type: string; at: string; operator: string | null }>
}

export function useActiveMonitoringPlan() {
  return useQuery({
    queryKey: ['ctq-active'],
    queryFn: () => apiSendStrict<ActivePlanResponse>('/api/ctq/active'),
  })
}

export function useCtqVersions() {
  return useQuery({
    queryKey: ['ctq-versions'],
    queryFn: () => apiSendStrict<CtqVersionsResponse>('/api/ctq/versions'),
  })
}

export type RbqmStatus =
  | 'Detected'
  | 'Triaged'
  | 'Under_RCA'
  | 'Action_In_Progress'
  | 'Escalated'
  | 'Effectiveness_Check'
  | 'Closed'

export interface BoundThreshold {
  traceable: boolean
  label?: string
  configVersion?: string
  studyId?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  thresholdId?: string
}

export interface RbqmRisk {
  id: string
  studyId: string
  siteId: string | null
  scope: 'site_kri' | 'study_qtl'
  ctqId: string
  dimension: string
  title: string
  metric: string
  metricValue: number
  unit: string
  level: 'action' | 'warning'
  status: RbqmStatus | string
  configVersion: string
  rootCause: string | null
  assignee: string | null
  dueDate: string | null
  actionSummary: string | null
  effectivenessNote: string | null
  taskId: string | null
  capaId: string | null
  candidateId?: string
  exceedanceCount?: number
  generatedAt?: string
  boundThreshold?: BoundThreshold
}

export interface RbqmRiskDetail {
  risk: RbqmRisk
  audits: unknown[]
  boundThreshold: BoundThreshold
}

export interface RbqmSiteComparison {
  seed: number
  points: Array<{ siteId: string; siteLabel: string; counts: Record<string, number> }>
  visits: Record<string, Array<Record<string, string | number>>>
}

export interface RbqmThresholdRule {
  thresholdId?: string
  configVersion?: string
  scope: string
  ctqId: string
  metric: string
  dimension?: string
  unit: string
  warningThreshold: number
  actionThreshold: number
  weight: number
  rationale?: string
}

export interface RbqmThresholds {
  configVersion: string
  versions: Array<{ configVersion: string; operator?: string; rules: RbqmThresholdRule[] }>
  rules: RbqmThresholdRule[]
}

export function useRbqmRisks() {
  return useQuery({
    queryKey: ['rbqm-risks'],
    queryFn: async () => {
      const body = unwrapContract<RbqmRisk[]>(await apiGetStrict<unknown>('/api/rbqm/risks'))
      if (!Array.isArray(body)) throw new Error('RBQM risks contract mismatch')
      return body
    },
  })
}

export function useRbqmRiskDetail(id: string | null) {
  return useQuery({
    queryKey: ['rbqm-risk', id],
    enabled: Boolean(id),
    queryFn: async () => {
      const body = unwrapContract<RbqmRiskDetail>(await apiGetStrict<unknown>(`/api/rbqm/risks/${id}`))
      if (!body || typeof body !== 'object' || !body.boundThreshold || !body.risk) {
        throw new Error('RBQM risk detail contract mismatch')
      }
      return body
    },
  })
}

export function useRbqmSiteComparison() {
  return useQuery({
    queryKey: ['rbqm-site-comparison'],
    queryFn: async () => {
      const body = unwrapContract<RbqmSiteComparison>(await apiGetStrict<unknown>('/api/rbqm/sites/comparison'))
      if (!body || !Array.isArray(body.points)) throw new Error('site comparison contract mismatch')
      return body
    },
  })
}

export function useRbqmThresholds() {
  return useQuery({
    queryKey: ['rbqm-thresholds'],
    queryFn: async () => {
      const body = unwrapContract<RbqmThresholds>(await apiGetStrict<unknown>('/api/rbqm/thresholds'))
      if (!body || !Array.isArray(body.versions)) return null
      return body
    },
  })
}

export function postRiskTransition(id: string, body: Record<string, unknown>) {
  return apiSendStrict(`/api/rbqm/risks/${id}/transitions`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export function postThresholdVersion(body: Record<string, unknown>) {
  return apiSendStrict('/api/rbqm/thresholds', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export interface StudyCandidateRow {
  id: string
  status: string
  studyId: string
  siteId: string
  metric: string
  exceedanceCount: number
  generatedAt?: string
}

export interface StudyCandidateView {
  pending: StudyCandidateRow[]
  studyLevel: StudyCandidateRow[]
  studyQtlIds: string[]
}

export interface ReviewRecord {
  subjectId: string
  subjectKind: 'risk' | 'candidate'
  studyId: string | null
  candidateId: string | null
  readOnly: boolean
  traceable: boolean
  label?: string
  configVersion?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  thresholdId?: string
  exceedanceCount: number | null
  candidateStatus: string
  humanDecision: string
  generatedAt: string | null
  studyQtlIds: string[]
  rcaEvidence: {
    autoInferenceDisabled: true
    disclaimer: string
    triggerFact: {
      metric: string | null
      metricValue: number | null
      level: string | null
      scope: string | null
      siteId: string | null
      observations: { value: number; observedAt: string }[]
      configVersion: string | null
      unit: string | null
      warningThreshold: number | null
      actionThreshold: number | null
      thresholdId: string | null
    }
    auditTrail: {
      id: string
      eventType: string
      actor: string
      timestamp: string
      fromStatus: string | null
      toStatus: string | null
      note: string
    }[]
    humanAssessment: {
      sourceLabel: string
      rootCause: ReviewAssessmentField
      actionSummary: ReviewAssessmentField
      effectivenessNote: ReviewAssessmentField
    }
    evidenceGaps: { code: string; label: string; detail: string }[]
  }
}

interface ReviewAssessmentField {
  entered: boolean
  value: string | null
  displayText: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function isAssessmentField(value: unknown): value is ReviewAssessmentField {
  return isObject(value) && typeof value.entered === 'boolean'
    && isNullableString(value.value) && typeof value.displayText === 'string'
    && (value.entered ? typeof value.value === 'string' && value.value.trim().length > 0 && value.displayText.startsWith('人工录入研判：') : value.value === null && value.displayText === '未录入（证据缺口）')
}

function hasRcaEvidence(value: unknown, traceable: boolean, subjectKind: string): value is ReviewRecord['rcaEvidence'] {
  if (!isObject(value) || value.autoInferenceDisabled !== true || value.disclaimer !== '不含自动根因推断，规则触发不等同于已证实根因') return false
  const fact = value.triggerFact
  const assessment = value.humanAssessment
  if (!isObject(fact) || !isNullableString(fact.metric) || !isNullableNumber(fact.metricValue)
    || !isNullableString(fact.level) || !isNullableString(fact.scope) || !isNullableString(fact.siteId)
    || !isNullableString(fact.configVersion) || !isNullableString(fact.unit)
    || !isNullableNumber(fact.warningThreshold) || !isNullableNumber(fact.actionThreshold)
    || !isNullableString(fact.thresholdId) || !Array.isArray(fact.observations)
    || !fact.observations.every((item) => isObject(item) && typeof item.value === 'number' && Number.isFinite(item.value) && typeof item.observedAt === 'string')
    || (subjectKind === 'risk' && fact.observations.length > 0)
    || (!traceable && [fact.configVersion, fact.unit, fact.warningThreshold, fact.actionThreshold, fact.thresholdId].some((item) => item !== null))) return false
  if (!Array.isArray(value.auditTrail) || !value.auditTrail.every((item) => isObject(item)
    && typeof item.id === 'string' && typeof item.eventType === 'string' && typeof item.actor === 'string'
    && typeof item.timestamp === 'string' && isNullableString(item.fromStatus) && isNullableString(item.toStatus)
    && typeof item.note === 'string')) return false
  if (!isObject(assessment) || assessment.sourceLabel !== '人工录入研判'
    || !isAssessmentField(assessment.rootCause) || !isAssessmentField(assessment.actionSummary)
    || !isAssessmentField(assessment.effectivenessNote)
    || (subjectKind === 'candidate' && [assessment.rootCause, assessment.actionSummary, assessment.effectivenessNote].some((item) => (item as ReviewAssessmentField).entered))) return false
  return Array.isArray(value.evidenceGaps) && value.evidenceGaps.every((item) => isObject(item)
    && typeof item.code === 'string' && typeof item.label === 'string' && typeof item.detail === 'string')
}

function isReviewRecord(value: unknown): value is ReviewRecord {
  if (!isObject(value) || typeof value.subjectId !== 'string' || !['risk', 'candidate'].includes(String(value.subjectKind))
    || !isNullableString(value.studyId) || !isNullableString(value.candidateId)
    || value.readOnly !== true || typeof value.traceable !== 'boolean'
    || !isNullableNumber(value.exceedanceCount) || typeof value.candidateStatus !== 'string'
    || typeof value.humanDecision !== 'string' || !isNullableString(value.generatedAt)
    || !Array.isArray(value.studyQtlIds) || !value.studyQtlIds.every((item) => typeof item === 'string')
    || !hasRcaEvidence(value.rcaEvidence, value.traceable, String(value.subjectKind))) return false
  const fact = value.rcaEvidence.triggerFact
  if (value.traceable) {
    return typeof value.configVersion === 'string' && value.configVersion.length > 0
      && typeof value.unit === 'string' && value.unit.length > 0
      && typeof value.warningThreshold === 'number' && Number.isFinite(value.warningThreshold)
      && typeof value.actionThreshold === 'number' && Number.isFinite(value.actionThreshold)
      && fact.configVersion === value.configVersion && fact.unit === value.unit
      && fact.warningThreshold === value.warningThreshold && fact.actionThreshold === value.actionThreshold
      && fact.thresholdId === (value.thresholdId ?? null)
  }
  return value.label === '无法溯源' && ['configVersion', 'unit', 'warningThreshold', 'actionThreshold', 'thresholdId']
    .every((key) => !Object.prototype.hasOwnProperty.call(value, key))
}

export function useStudyCandidates() {
  return useQuery({
    queryKey: ['rbqm-study-candidates'],
    queryFn: async () => {
      const body = unwrapContract<StudyCandidateView>(await apiGetStrict<unknown>('/api/rbqm/study-candidates'))
      if (!body || !Array.isArray(body.pending) || !Array.isArray(body.studyQtlIds)) {
        throw new Error('study candidate contract mismatch')
      }
      return body
    },
  })
}

export function useReviewPack(subjectId: string | null) {
  return useQuery({
    queryKey: ['rbqm-review', subjectId],
    enabled: Boolean(subjectId),
    queryFn: async () => {
      const body = unwrapContract<ReviewRecord>(await apiGetStrict<unknown>(`/api/rbqm/reviews/${subjectId}`))
      if (!isReviewRecord(body)) {
        throw new Error('review pack contract mismatch')
      }
      return body
    },
  })
}

export const SYNTHETIC_REVIEW_WATERMARK =
  '完全合成数据只读复盘包（SYN-*）· 仅供 RBQM 方法学演示与复盘归档，非临床或监管系统记录'

export interface ReviewSummaryItem {
  subjectId: string
  subjectKind: 'risk' | 'candidate'
  studyId: string
  candidateId: string | null
  siteId: string | null
  metric: string | null
  level: string | null
  exceedanceCount: number
  traceable: boolean
  label?: string
  configVersion?: string
  unit?: string
  warningThreshold?: number
  actionThreshold?: number
  thresholdId?: string
  candidateStatus: string
  humanDecision: string
  generatedAt: string
  hasEvidenceGap: boolean
  evidenceGapCount: number
  evidenceGapCodes: string[]
  evidenceGaps: { code: string; label: string; detail: string }[]
  isSynthetic: true
  readOnly: true
  autoInferenceDisabled: true
}

export interface ReviewExportPackage extends ReviewRecord {
  isSynthetic: true
  dataSourceMode: 'synthetic'
  syntheticWatermark: string
  exportedAt: string
  readOnly: true
  autoInferenceDisabled: true
}

export interface ReviewListFilters {
  studyIds?: string[]
  siteId?: string
  hasEvidenceGap?: 'all' | 'true' | 'false'
  evidenceGapCode?: string | null
}

function isSyntheticCode(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('SYN-') && value.slice(4).trim().length > 0
}

export function isReviewSummaryItem(value: unknown): value is ReviewSummaryItem {
  if (
    !isObject(value)
    || typeof value.subjectId !== 'string'
    || !['risk', 'candidate'].includes(String(value.subjectKind))
    || !isSyntheticCode(value.studyId)
    || !isNullableString(value.candidateId)
    || !(value.siteId === null || isSyntheticCode(value.siteId))
    || !isNullableString(value.metric)
    || !isNullableString(value.level)
    || typeof value.exceedanceCount !== 'number'
    || !Number.isFinite(value.exceedanceCount)
    || typeof value.traceable !== 'boolean'
    || typeof value.candidateStatus !== 'string'
    || typeof value.humanDecision !== 'string'
    || typeof value.generatedAt !== 'string'
    || value.generatedAt.length === 0
    || typeof value.hasEvidenceGap !== 'boolean'
    || typeof value.evidenceGapCount !== 'number'
    || !Array.isArray(value.evidenceGapCodes)
    || !value.evidenceGapCodes.every((code) => typeof code === 'string')
    || !Array.isArray(value.evidenceGaps)
    || !value.evidenceGaps.every(
      (item) => isObject(item) && typeof item.code === 'string' && typeof item.label === 'string' && typeof item.detail === 'string',
    )
    || value.hasEvidenceGap !== (value.evidenceGapCount > 0)
    || value.evidenceGapCount !== value.evidenceGapCodes.length
    || value.evidenceGapCount !== value.evidenceGaps.length
    || value.isSynthetic !== true
    || value.readOnly !== true
    || value.autoInferenceDisabled !== true
  ) {
    return false
  }
  if (value.traceable) {
    return (
      typeof value.configVersion === 'string'
      && value.configVersion.length > 0
      && typeof value.unit === 'string'
      && value.unit.length > 0
      && typeof value.warningThreshold === 'number'
      && Number.isFinite(value.warningThreshold)
      && typeof value.actionThreshold === 'number'
      && Number.isFinite(value.actionThreshold)
    )
  }
  return (
    value.label === '无法溯源'
    && ['configVersion', 'unit', 'warningThreshold', 'actionThreshold', 'thresholdId'].every(
      (key) => !Object.prototype.hasOwnProperty.call(value, key),
    )
  )
}

const UTC_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|\+00:00)$/

function isValidUtcIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = UTC_ISO_TIMESTAMP_RE.exec(value)
  if (!match) return false
  const epoch = Date.parse(value)
  if (Number.isNaN(epoch)) return false
  const parsed = new Date(epoch)
  return (
    parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() + 1 === Number(match[2])
    && parsed.getUTCDate() === Number(match[3])
    && parsed.getUTCHours() === Number(match[4])
    && parsed.getUTCMinutes() === Number(match[5])
    && parsed.getUTCSeconds() === Number(match[6])
  )
}

export function isReviewExportPackage(value: unknown): value is ReviewExportPackage {
  if (!isReviewRecord(value)) return false
  const record = value as unknown as Record<string, unknown>
  const siteId = value.rcaEvidence.triggerFact.siteId
  return (
    record.isSynthetic === true
    && record.dataSourceMode === 'synthetic'
    && isSyntheticCode(record.studyId)
    && (siteId === null || isSyntheticCode(siteId))
    && record.syntheticWatermark === SYNTHETIC_REVIEW_WATERMARK
    && isValidUtcIsoTimestamp(record.exportedAt)
    && record.readOnly === true
    && record.autoInferenceDisabled === true
  )
}

const VALID_EVIDENCE_GAP_CODES: ReadonlySet<string> = new Set(
  EVIDENCE_GAP_CATALOG.map((item) => item.code),
)

function assertValidEvidenceGapCodeFilter(rawCode: string): string {
  if (rawCode !== rawCode.trim() || !VALID_EVIDENCE_GAP_CODES.has(rawCode)) {
    throw new ApiError(
      422,
      JSON.stringify({
        ok: false,
        code: 'INVALID_EVIDENCE_GAP_CODE',
        message: '仅允许按已知证据缺口编码筛选，非法缺口编码已拒绝。',
        dataSourceMode: 'synthetic',
        isSynthetic: true,
      }),
    )
  }
  return rawCode
}

export function buildReviewListPath(filters?: ReviewListFilters): string {
  const params = new URLSearchParams()
  for (const raw of filters?.studyIds ?? []) {
    params.append('studyId', raw)
  }
  if (filters?.siteId !== undefined) {
    params.set('siteId', filters.siteId)
  }
  if (filters?.hasEvidenceGap !== undefined && filters.hasEvidenceGap !== 'all') {
    if (filters.hasEvidenceGap === 'true' || filters.hasEvidenceGap === 'false') {
      params.set('hasEvidenceGap', filters.hasEvidenceGap)
    } else {
      params.set('hasEvidenceGap', String(filters.hasEvidenceGap))
    }
  }
  if (filters?.evidenceGapCode !== undefined && filters.evidenceGapCode !== null) {
    params.set('evidenceGapCode', filters.evidenceGapCode)
  }
  const query = params.toString()
  return query ? `/api/rbqm/reviews?${query}` : '/api/rbqm/reviews'
}

function rejectReviewListFilter(code: string, message: string): never {
  throw new ApiError(
    422,
    JSON.stringify({
      ok: false,
      code,
      message,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
    }),
  )
}

export function filterReviewSummaryItems(
  items: readonly ReviewSummaryItem[],
  filters?: ReviewListFilters,
): ReviewSummaryItem[] {
  const allowedStudies: string[] = []
  const seenStudies = new Set<string>()
  for (const raw of filters?.studyIds ?? []) {
    for (const part of raw.split(',')) {
      if (part !== part.trim() || !isCleanSyntheticId(part)) {
        rejectReviewListFilter(
          'NON_SYNTHETIC_STUDY',
          '仅允许筛选 SYN-* 完全合成研究复盘，非合成研究请求已拒绝。',
        )
      }
      if (seenStudies.has(part)) {
        rejectReviewListFilter(
          'DUPLICATE_STUDY_FILTER',
          '复盘筛选不支持重复传入相同的 studyId 参数，请求已拒绝。',
        )
      }
      seenStudies.add(part)
      allowedStudies.push(part)
    }
  }
  let allowedSites: Set<string> | null = null
  if (filters?.siteId !== undefined) {
    const seenSites = new Set<string>()
    for (const part of filters.siteId.split(',')) {
      if (part !== part.trim() || !isCleanSyntheticId(part)) {
        rejectReviewListFilter(
          'INVALID_SITE_FILTER',
          '仅允许按有效 SYN-* 合成中心编号筛选，非法或空白中心参数已拒绝。',
        )
      }
      if (seenSites.has(part)) {
        rejectReviewListFilter(
          'DUPLICATE_SITE_FILTER',
          '复盘筛选不支持重复传入相同的 siteId 参数，请求已拒绝。',
        )
      }
      seenSites.add(part)
    }
    allowedSites = seenSites
  }
  const gap = filters?.hasEvidenceGap
  if (gap !== undefined && gap !== 'all' && gap !== 'true' && gap !== 'false') {
    rejectReviewListFilter(
      'INVALID_EVIDENCE_GAP_FLAG',
      '复盘筛选 hasEvidenceGap 仅支持字面量 true 或 false，非法参数已拒绝。',
    )
  }
  const gapCode =
    filters?.evidenceGapCode !== undefined && filters.evidenceGapCode !== null
      ? assertValidEvidenceGapCodeFilter(filters.evidenceGapCode)
      : null

  return items.filter((item) => {
    if (allowedStudies.length > 0 && !allowedStudies.includes(item.studyId)) return false
    if (allowedSites !== null && !allowedSites.has(item.siteId ?? '')) return false
    if (gap === 'true' && !item.hasEvidenceGap) return false
    if (gap === 'false' && item.hasEvidenceGap) return false
    if (gapCode && !item.evidenceGapCodes.includes(gapCode)) return false
    return true
  })
}

export function useReviewList(filters?: ReviewListFilters) {
  const path = buildReviewListPath(filters)
  return useQuery({
    queryKey: ['rbqm-reviews', path],
    queryFn: async () => {
      const raw = await apiGetStrict<unknown>(path)
      if (!isObject(raw) || !('isSynthetic' in raw) || !('data' in raw)) {
        return null
      }
      const body = unwrapContract<unknown>(raw)
      if (body === null) {
        if (
          isStaticFallbackEnabled()
          && raw.fallbackActive === true
          && path !== '/api/rbqm/reviews'
        ) {
          const baseRaw = await apiGetStrict<unknown>('/api/rbqm/reviews')
          const baseBody = unwrapContract<unknown>(baseRaw)
          if (Array.isArray(baseBody) && baseBody.every(isReviewSummaryItem)) {
            return filterReviewSummaryItems(baseBody, filters)
          }
        }
        return null
      }
      if (!Array.isArray(body) || !body.every(isReviewSummaryItem)) {
        throw new Error('review list contract mismatch')
      }
      return body
    },
  })
}

export async function fetchReviewExport(subjectId: string): Promise<ReviewExportPackage> {
  const raw = await apiGetStrict<unknown>(`/api/rbqm/reviews/${encodeURIComponent(subjectId)}/export`)
  if (!isReviewExportPackage(raw)) {
    throw new Error('review export contract mismatch')
  }
  return raw
}

const LITERAL_EXPORT_FORMATS = new Set(['json', 'markdown'])

export function assertLiteralExportFormat(format: string | null | undefined): 'json' | 'markdown' {
  if (format === undefined || format === null) return 'json'
  if (!LITERAL_EXPORT_FORMATS.has(format)) {
    throw new ApiError(
      422,
      JSON.stringify({
        ok: false,
        code: 'INVALID_EXPORT_FORMAT',
        message: 'format 仅支持字面量 json 或 markdown，非法参数已拒绝。',
        dataSourceMode: 'synthetic',
        isSynthetic: true,
      }),
    )
  }
  return format as 'json' | 'markdown'
}

export function assertExportSubjectId(subjectId: string): string {
  if (
    typeof subjectId !== 'string'
    || subjectId.length === 0
    || subjectId !== subjectId.trim()
    || /\s/.test(subjectId)
  ) {
    throw new ApiError(
      422,
      JSON.stringify({
        ok: false,
        code: 'INVALID_SUBJECT_ID',
        message: '复盘导出主体编号含空白或为空，请求已拒绝。',
        dataSourceMode: 'synthetic',
        isSynthetic: true,
      }),
    )
  }
  return subjectId
}

export function assertSummaryStudyFilter(studyId: string | null | undefined): string | null {
  if (studyId === undefined || studyId === null) return null
  if (!isCleanSyntheticId(studyId)) {
    throw new ApiError(
      422,
      JSON.stringify({
        ok: false,
        code: 'NON_SYNTHETIC_STUDY',
        message: '仅允许汇总 SYN-* 完全合成研究复盘，非合成或格式非法研究号已拒绝。',
        dataSourceMode: 'synthetic',
        isSynthetic: true,
      }),
    )
  }
  return studyId
}

export interface ReviewMarkdownExport {
  ok: true
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoInferenceDisabled: true
  siteScoringDisabled: true
  format: 'markdown'
  filename: string
  contentType: typeof MARKDOWN_CONTENT_TYPE
  exportedAt: string
  subjectId: string
  markdown: string
}

export interface ReviewSummaryMarkdownExport {
  ok: true
  isSynthetic: true
  dataSourceMode: 'synthetic'
  readOnly: true
  autoInferenceDisabled: true
  siteScoringDisabled: true
  format: 'markdown'
  filename: string
  contentType: typeof MARKDOWN_CONTENT_TYPE
  exportedAt: string
  studyFilter: string
  markdown: string
}

export function isReviewMarkdownExport(value: unknown, subjectId: string): value is ReviewMarkdownExport {
  if (!isObject(value)) return false
  return (
    value.ok === true
    && value.isSynthetic === true
    && value.dataSourceMode === 'synthetic'
    && value.readOnly === true
    && value.autoInferenceDisabled === true
    && value.siteScoringDisabled === true
    && value.format === 'markdown'
    && value.filename === reviewMarkdownFilename(subjectId)
    && value.contentType === MARKDOWN_CONTENT_TYPE
    && value.subjectId === subjectId
    && isValidUtcIsoTimestamp(value.exportedAt)
    && typeof value.markdown === 'string'
    && value.markdown.startsWith(`# ${SINGLE_REVIEW_ARCHIVE_WATERMARK}\n`)
    && value.markdown.includes(`exportedAt: ${value.exportedAt}`)
    && value.markdown.includes('siteScoringDisabled: true')
  )
}

export function isReviewSummaryMarkdownExport(
  value: unknown,
  studyFilter: string | null,
): value is ReviewSummaryMarkdownExport {
  if (!isObject(value)) return false
  const scope = studyFilter ?? 'ALL'
  return (
    value.ok === true
    && value.isSynthetic === true
    && value.dataSourceMode === 'synthetic'
    && value.readOnly === true
    && value.autoInferenceDisabled === true
    && value.siteScoringDisabled === true
    && value.format === 'markdown'
    && value.filename === reviewSummaryMarkdownFilename(studyFilter)
    && value.contentType === MARKDOWN_CONTENT_TYPE
    && value.studyFilter === scope
    && isValidUtcIsoTimestamp(value.exportedAt)
    && typeof value.markdown === 'string'
    && value.markdown.startsWith(`# ${SUMMARY_ARCHIVE_WATERMARK}\n`)
    && value.markdown.includes(`exportedAt: ${value.exportedAt}`)
    && value.markdown.includes(`studyFilter: ${scope}`)
  )
}

export async function fetchReviewMarkdownExport(subjectId: string): Promise<ReviewMarkdownExport> {
  const cleanId = assertExportSubjectId(subjectId)
  assertLiteralExportFormat('markdown')
  const path = `/api/rbqm/reviews/${encodeURIComponent(cleanId)}/export?format=markdown`
  if (!isStaticFallbackEnabled()) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isReviewMarkdownExport(raw, cleanId)) {
      throw new Error('review markdown export contract mismatch')
    }
    return raw
  }
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      return buildOfflineReviewMarkdown(cleanId)
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text) {
    const parsed = JSON.parse(text) as unknown
    if (!isReviewMarkdownExport(parsed, cleanId)) {
      throw new Error('review markdown export contract mismatch')
    }
    return parsed
  }
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    return buildOfflineReviewMarkdown(cleanId)
  }
  throw new ApiError(res.status, text || res.statusText)
}

async function buildOfflineReviewMarkdown(subjectId: string): Promise<ReviewMarkdownExport> {
  const detailPath = `/api/rbqm/reviews/${encodeURIComponent(subjectId)}`
  const raw = await apiGetStrict<unknown>(detailPath)
  const data = isObject(raw) && 'data' in raw ? raw.data : raw
  if (!isReviewRecord(data)) {
    throw new ApiError(
      422,
      JSON.stringify({
        ok: false,
        code: 'REVIEW_NOT_OPENABLE',
        message: '这条记录没有记下越界次数和生成时间，未导出复盘包。',
        dataSourceMode: 'synthetic',
        isSynthetic: true,
      }),
    )
  }
  const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const markdown = renderReviewMarkdown({ ...data, isSynthetic: true, autoInferenceDisabled: true, exportedAt })
  return {
    ok: true,
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    autoInferenceDisabled: true,
    siteScoringDisabled: true,
    format: 'markdown',
    filename: reviewMarkdownFilename(subjectId),
    contentType: MARKDOWN_CONTENT_TYPE,
    exportedAt,
    subjectId,
    markdown,
  }
}

function buildOfflineReviewSummaryMarkdown(
  normalized: string | null,
): ReviewSummaryMarkdownExport {
  const summary = evaluateReviewSummaryStatic(normalized)
  const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  return {
    ok: true,
    isSynthetic: true,
    dataSourceMode: 'synthetic',
    readOnly: true,
    autoInferenceDisabled: true,
    siteScoringDisabled: true,
    format: 'markdown',
    filename: reviewSummaryMarkdownFilename(normalized),
    contentType: MARKDOWN_CONTENT_TYPE,
    exportedAt,
    studyFilter: normalized ?? 'ALL',
    markdown: renderReviewSummaryMarkdown(summary, exportedAt),
  }
}

export async function fetchReviewSummaryMarkdown(
  studyId?: string | null,
): Promise<ReviewSummaryMarkdownExport> {
  assertLiteralExportFormat('markdown')
  const normalized = assertSummaryStudyFilter(studyId === undefined ? null : studyId)
  const params = new URLSearchParams()
  params.set('format', 'markdown')
  if (normalized !== null) params.set('studyId', normalized)
  const path = `/api/rbqm/review-summary?${params.toString()}`
  if (!isStaticFallbackEnabled()) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isReviewSummaryMarkdownExport(raw, normalized)) {
      throw new Error('review summary markdown export contract mismatch')
    }
    return raw
  }
  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      return buildOfflineReviewSummaryMarkdown(normalized)
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text) {
    const parsed = JSON.parse(text) as unknown
    if (!isReviewSummaryMarkdownExport(parsed, normalized)) {
      throw new Error('review summary markdown export contract mismatch')
    }
    return parsed
  }
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    return buildOfflineReviewSummaryMarkdown(normalized)
  }
  throw new ApiError(res.status, text || res.statusText)
}

export {
  EVIDENCE_GAP_CATALOG,
  MARKDOWN_CONTENT_TYPE,
  REVIEW_SUMMARY_BANNER_TEXT,
  REVIEW_SUMMARY_WATERMARK,
  SINGLE_REVIEW_ARCHIVE_WATERMARK,
  SUMMARY_ARCHIVE_WATERMARK,
  evaluateReviewSummaryStatic,
  isCleanSyntheticId,
  isReviewGapChecklistExportPackage,
  isReviewSummaryData,
  renderReviewMarkdown,
  renderReviewSummaryMarkdown,
}

export type {
  ReviewEvidenceGap,
  ReviewGapChecklistExportPackage,
  ReviewGapDistributionItem,
  ReviewOpenGapChecklistItem,
  ReviewSiteBreakdownItem,
  ReviewSummaryData,
  ReviewSummaryTotals,
  ReviewUnopenableItem,
}

export interface ReviewSummaryEnvelope {
  data: ReviewSummaryData
  fallbackActive: boolean
}

export function buildReviewSummaryPath(studyId?: string | null): string {
  if (studyId === undefined || studyId === null) {
    return '/api/rbqm/review-summary'
  }
  const params = new URLSearchParams()
  params.set('studyId', studyId)
  return `/api/rbqm/review-summary?${params.toString()}`
}

export async function fetchReviewSummary(
  studyId?: string | null,
): Promise<ReviewSummaryEnvelope> {
  const normalized = studyId === undefined ? null : studyId
  const path = buildReviewSummaryPath(normalized)

  if (!isStaticFallbackEnabled()) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isObject(raw) || raw.isSynthetic !== true || !('data' in raw)) {
      throw new Error('review summary envelope mismatch')
    }
    const body = unwrapContract<unknown>(raw)
    if (!isReviewSummaryData(body)) {
      throw new Error('review summary contract mismatch')
    }
    return {
      data: body,
      fallbackActive: raw.fallbackActive === true,
    }
  }

  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      return {
        data: evaluateReviewSummaryStatic(normalized),
        fallbackActive: true,
      }
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text) {
    const parsed = JSON.parse(text) as unknown
    if (isObject(parsed) && parsed.isSynthetic === true && 'data' in parsed) {
      const body = unwrapContract<unknown>(parsed)
      if (isReviewSummaryData(body)) {
        return {
          data: body,
          fallbackActive: parsed.fallbackActive === true,
        }
      }
    }
    throw new Error('review summary contract mismatch')
  }
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    return {
      data: evaluateReviewSummaryStatic(normalized),
      fallbackActive: true,
    }
  }
  throw new ApiError(res.status, text || res.statusText)
}

export function useReviewSummary(studyId?: string | null) {
  const normalized = studyId === undefined ? null : studyId
  return useQuery({
    queryKey: ['rbqm-review-summary', normalized ?? 'ALL'],
    queryFn: () => fetchReviewSummary(normalized),
  })
}

export type {
  OptimizerHardConstraint,
  OptimizerImprovementStep,
  OptimizerIndicator,
  OptimizerIndicatorSelection,
  OptimizerMethodPlan,
  OptimizerPresetScenario,
  OptimizerTierKey,
  OptimizerTierSpec,
  OptimizerUncoveredRisk,
  ResourceOptimizerResult,
}

export interface ResourceOptimizerEnvelope {
  data: ResourceOptimizerResult
  fallbackActive: boolean
}

export function buildResourceOptimizerPath(
  studyId: string = SYNTHETIC_OPTIMIZER_STUDY_ID,
  maxSignals?: string | number | null,
): string {
  const params = new URLSearchParams()
  params.set('studyId', studyId)
  if (maxSignals !== undefined && maxSignals !== null) {
    params.set('maxSignals', String(maxSignals))
  }
  return `/api/rbqm/resource-optimizer?${params.toString()}`
}

export async function fetchResourceOptimizer(
  studyId: string = SYNTHETIC_OPTIMIZER_STUDY_ID,
  maxSignals?: string | number | null,
): Promise<ResourceOptimizerEnvelope> {
  const path = buildResourceOptimizerPath(studyId, maxSignals)

  if (!isStaticFallbackEnabled()) {
    const raw = await apiGetStrict<unknown>(path)
    if (!isObject(raw) || raw.isSynthetic !== true || !('data' in raw)) {
      throw new Error('resource optimizer envelope mismatch')
    }
    const body = unwrapContract<unknown>(raw)
    if (!isResourceOptimizerResult(body)) {
      throw new Error('resource optimizer contract mismatch')
    }
    return {
      data: body,
      fallbackActive: raw.fallbackActive === true,
    }
  }

  const base = (import.meta.env.VITE_API_BASE_URL ?? '').toString()
  let res: Response
  try {
    res = await fetch(`${base}${path}`, { headers: { Accept: 'application/json' } })
  } catch (error) {
    if (shouldFallbackOnNetworkError(path)) {
      return {
        data: evaluateResourceOptimizerStatic(studyId, maxSignals),
        fallbackActive: true,
      }
    }
    throw new ApiError(0, error instanceof Error ? error.message : 'API unavailable')
  }
  const text = await res.text()
  if (res.ok && text) {
    const parsed = JSON.parse(text) as unknown
    if (isObject(parsed) && parsed.isSynthetic === true && 'data' in parsed) {
      const body = unwrapContract<unknown>(parsed)
      if (isResourceOptimizerResult(body)) {
        return {
          data: body,
          fallbackActive: parsed.fallbackActive === true,
        }
      }
    }
    throw new Error('resource optimizer contract mismatch')
  }
  if (shouldFallbackOnStaticHostResponse(path, res, text)) {
    return {
      data: evaluateResourceOptimizerStatic(studyId, maxSignals),
      fallbackActive: true,
    }
  }
  throw new ApiError(res.status, text || res.statusText)
}

export function useCapaEvidence(studyId: string, readiness: string | readonly string[] | null) {
  const readinessKey = Array.isArray(readiness) ? readiness.join(',') : (readiness ?? 'ALL')
  return useQuery({
    queryKey: ['rbqm-capa-evidence', studyId, readinessKey],
    queryFn: () => fetchCapaEvidence(studyId, readiness),
  })
}

export {
  CAPA_EVIDENCE_BANNER_TEXT,
  CAPA_EVIDENCE_WATERMARK,
  CAPA_GAP_READINESS_CODES,
  CAPA_READINESS_CATALOG,
  buildCapaEvidenceReadiness,
  capaEvidenceFilename,
  evaluateCapaEvidenceStatic,
  fetchCapaEvidenceMarkdown,
  renderCapaEvidenceMarkdown,
} from '../rbqm/capaEvidenceStatic'

export { fetchCapaEvidence }

export type { CapaEvidenceData, CapaEvidenceMarkdownExport } from '../rbqm/capaEvidenceStatic'

export function useResourceOptimizer(
  studyId: string = SYNTHETIC_OPTIMIZER_STUDY_ID,
  maxSignals?: string | number | null,
) {
  return useQuery({
    queryKey: ['rbqm-resource-optimizer', studyId, maxSignals ?? 'default'],
    queryFn: () => fetchResourceOptimizer(studyId, maxSignals),
  })
}

export { fetchBudgetBrief }
export type { BudgetBrief, BudgetBriefTier } from '../rbqm/budgetBriefStatic'

export function useBudgetBrief(rawQuery: string) {
  return useQuery({
    queryKey: ['rbqm-budget-brief', rawQuery],
    queryFn: () => fetchBudgetBrief(rawQuery),
  })
}

export function useRactCoverage(studyId: string, gap: RactGap) {
  return useQuery({
    queryKey: ['rbqm-ract-coverage', studyId, gap],
    queryFn: ({ signal }) => fetchRactCoverage(studyId, gap, signal),
    retry: false,
  })
}
