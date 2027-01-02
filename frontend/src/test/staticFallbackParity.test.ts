/// <reference types="node" />
import { writeFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { evaluateCapaEvidenceStatic } from '../rbqm/capaEvidenceStatic'
import { evaluateReviewSummaryStatic } from '../rbqm/reviewSummaryStatic'
import { evaluateBudgetBriefStatic } from '../rbqm/budgetBriefStatic'
import { evaluateResourceOptimizerStatic } from '../rbqm/resourceOptimizerStatic'
import { evaluateThresholdSourceAuditStatic } from '../thresholdSources/thresholdSourceAuditStatic'

describe('five real static engines', () => {
  it('exports deterministic SYN fixtures for Python parity', () => {
    const snapshot = {
      capa: evaluateCapaEvidenceStatic('SYN-STUDY-001', null),
      capaEmpty: evaluateCapaEvidenceStatic('SYN-STUDY-001', 'close_allowed'),
      capaIntersection: evaluateCapaEvidenceStatic('SYN-STUDY-001', ['missing_root_cause', 'missing_effectiveness']),
      review: evaluateReviewSummaryStatic('SYN-STUDY-001'),
      budget: evaluateBudgetBriefStatic('studyId=SYN-STUDY-OPT-001&budgets=46'),
      optimizer: evaluateResourceOptimizerStatic('SYN-STUDY-OPT-001', 46),
      audit: evaluateThresholdSourceAuditStatic('SYN-STUDY-001'),
      auditEmpty: evaluateThresholdSourceAuditStatic('SYN-STUDY-001', 'MATCHED'),
    }
    expect(snapshot.capa.studyFilter).toBe('SYN-STUDY-001')
    expect(snapshot.review.studyFilter).toBe('SYN-STUDY-001')
    expect(snapshot.audit.studyId).toBe('SYN-STUDY-001')
    if (process.env.RBM_PARITY_SNAPSHOT_PATH) {
      writeFileSync(process.env.RBM_PARITY_SNAPSHOT_PATH, JSON.stringify(snapshot))
    }
  })
})
