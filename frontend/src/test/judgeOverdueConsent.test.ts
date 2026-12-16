import { describe, expect, it } from 'vitest'
import {
  QUERY_OVERDUE_CANDIDATE,
  QUERY_OVERDUE_METRIC,
  VISIT_OUT_OF_WINDOW_CANDIDATE,
  VISIT_OUT_OF_WINDOW_METRIC,
  judgeCtqPercentageRule,
  judgeOverdueConsentRate,
} from '../ctq/judgeOverdueConsent'

const study = 'SYN-FICTION-MIST-001'
const rule = {
  candidateId: 'KRI-01',
  unit: '百分比',
  warningThreshold: 4,
  actionThreshold: 9,
}

describe('judgeOverdueConsentRate', () => {
  it('treats the warning and action bounds as inclusive percentages within [0, 100]', () => {
    expect(judgeOverdueConsentRate(0, rule, study)).toMatchObject({ ok: true, level: 'normal', unit: '百分比' })
    expect(judgeOverdueConsentRate(3.9, rule, study)).toMatchObject({ ok: true, level: 'normal', unit: '百分比' })
    expect(judgeOverdueConsentRate(4, rule, study)).toMatchObject({ ok: true, level: 'warning' })
    expect(judgeOverdueConsentRate(8.9, rule, study)).toMatchObject({ ok: true, level: 'warning' })
    expect(judgeOverdueConsentRate(9, rule, study)).toMatchObject({ ok: true, level: 'action' })
    expect(judgeOverdueConsentRate(100, rule, study)).toMatchObject({ ok: true, level: 'action' })
  })

  it('fails closed instead of borrowing an SD scale, out-of-[0, 100] values, or a static stand-in', () => {
    expect(judgeOverdueConsentRate(null, rule, study).ok).toBe(false)
    expect(judgeOverdueConsentRate(undefined, rule, study)).toMatchObject({ code: 'MISSING_VALUE' })
    expect(judgeOverdueConsentRate(Number.NaN, rule, study)).toMatchObject({ code: 'INVALID_VALUE' })
    expect(judgeOverdueConsentRate(Number.POSITIVE_INFINITY, rule, study)).toMatchObject({ code: 'INVALID_VALUE' })
    expect(judgeOverdueConsentRate(-4, rule, study)).toMatchObject({ code: 'INVALID_VALUE' })
    expect(judgeOverdueConsentRate(100.01, rule, study)).toMatchObject({ code: 'INVALID_VALUE' })
    expect(judgeOverdueConsentRate(9, null, study)).toMatchObject({ code: 'MISSING_RULE' })
    expect(judgeOverdueConsentRate(9, rule, null)).toMatchObject({ code: 'MISSING_RULE' })
    expect(judgeOverdueConsentRate(9, rule, 'SYN-OTHER')).toMatchObject({ code: 'WRONG_STUDY' })
    expect(judgeOverdueConsentRate(9, { ...rule, unit: 'SD' }, study)).toMatchObject({ code: 'WRONG_UNIT' })
    expect(judgeOverdueConsentRate(9, { ...rule, candidateId: 'QTL-01' }, study)).toMatchObject({ code: 'MISSING_RULE' })
    expect(judgeOverdueConsentRate(9, { ...rule, warningThreshold: 9, actionThreshold: 4 }, study)).toMatchObject({ code: 'INVALID_BOUNDS' })
    expect(judgeOverdueConsentRate(9, { ...rule, warningThreshold: 4, actionThreshold: 105 }, study)).toMatchObject({ code: 'INVALID_BOUNDS' })
  })
})

describe('judgeCtqPercentageRule (3 authorized synthetic percentage rules)', () => {
  const queryRule = {
    candidateId: QUERY_OVERDUE_CANDIDATE,
    metric: QUERY_OVERDUE_METRIC,
    rbmCategoryId: 'OTHER',
    unit: '%',
    warningThreshold: 8,
    actionThreshold: 15,
  }

  const visitRule = {
    candidateId: VISIT_OUT_OF_WINDOW_CANDIDATE,
    metric: VISIT_OUT_OF_WINDOW_METRIC,
    rbmCategoryId: 'VISIT SCHEDULE',
    unit: '百分比',
    warningThreshold: 5,
    actionThreshold: 12,
  }

  it('grades query_overdue_pct and visit_out_of_window_pct with upper-bound inclusive >= in [0, 100]', () => {
    expect(judgeCtqPercentageRule(0, queryRule, study)).toEqual({
      ok: true,
      level: 'normal',
      unit: '%',
      candidateId: 'KRI-02',
      metric: 'query_overdue_pct',
    })
    expect(judgeCtqPercentageRule(7.99, queryRule, study)).toMatchObject({ ok: true, level: 'normal' })
    expect(judgeCtqPercentageRule(8, queryRule, study)).toMatchObject({ ok: true, level: 'warning' })
    expect(judgeCtqPercentageRule(14.99, queryRule, study)).toMatchObject({ ok: true, level: 'warning' })
    expect(judgeCtqPercentageRule(15, queryRule, study)).toMatchObject({ ok: true, level: 'action' })
    expect(judgeCtqPercentageRule(100, queryRule, study)).toMatchObject({ ok: true, level: 'action' })

    expect(judgeCtqPercentageRule(4.9, visitRule, 'SYN-STUDY-001')).toMatchObject({
      ok: true,
      level: 'normal',
      unit: '%',
      candidateId: 'KRI-03',
      metric: 'visit_out_of_window_pct',
    })
    expect(judgeCtqPercentageRule(5, visitRule, 'SYN-STUDY-001')).toMatchObject({ ok: true, level: 'warning' })
    expect(judgeCtqPercentageRule(12, visitRule, 'SYN-STUDY-001')).toMatchObject({ ok: true, level: 'action' })
  })

  it('fails closed on 4th/unknown percentage rules, unit mismatch, out-of-[0, 100], non-SYN or padded IDs', () => {
    expect(
      judgeCtqPercentageRule(
        10,
        { candidateId: 'KRI-04', metric: 'custom_fourth_pct', unit: '%', warningThreshold: 5, actionThreshold: 15 },
        study,
      ),
    ).toEqual({ ok: false, code: 'UNSUPPORTED_PERCENT_RULE' })
    expect(
      judgeCtqPercentageRule(10, { ...queryRule, metric: 'visit_out_of_window_pct' }, study),
    ).toEqual({ ok: false, code: 'METRIC_MISMATCH' })
    expect(
      judgeCtqPercentageRule(10, { ...queryRule, rbmCategoryId: 'SAFETY REPORTING' }, study),
    ).toEqual({ ok: false, code: 'CATEGORY_MISMATCH' })
    expect(judgeCtqPercentageRule(10, { ...queryRule, unit: 'SD' }, study)).toEqual({ ok: false, code: 'WRONG_UNIT' })
    expect(judgeCtqPercentageRule(10, { ...queryRule, unit: ' % ' }, study)).toEqual({ ok: false, code: 'WRONG_UNIT' })
    expect(judgeCtqPercentageRule(-0.1, queryRule, study)).toEqual({ ok: false, code: 'INVALID_VALUE' })
    expect(judgeCtqPercentageRule(100.1, queryRule, study)).toEqual({ ok: false, code: 'INVALID_VALUE' })
    expect(judgeCtqPercentageRule(10, { ...queryRule, actionThreshold: 100.5 }, study)).toEqual({
      ok: false,
      code: 'INVALID_BOUNDS',
    })
    expect(judgeCtqPercentageRule(10, queryRule, 'REAL-STUDY-001')).toEqual({ ok: false, code: 'WRONG_STUDY' })
    expect(judgeCtqPercentageRule(10, queryRule, ' SYN-FICTION-MIST-001 ')).toEqual({ ok: false, code: 'WRONG_STUDY' })
  })
})
