import { apiSendStrict } from '../api/client'
import type { CtqCandidate, CtqDraft } from '../api/hooks'

export interface UsdmPreviewCandidate extends CtqCandidate {
  metric?: string | null
  domain?: string | null
  jsonPath?: string
  linkedCd?: string[]
}

export interface UsdmUnmappedField {
  path: string
  field: string
  scope: 'root' | 'study'
  valueType: string
  itemCount: number | null
  knownUsdmField: boolean
  reason: string
}

export interface UsdmPreviewSummary {
  totalCandidates: number
  criticalDataCount: number
  ctqCount: number
  kriCount: number
  qtlCount: number
  unmappedFieldCount: number
}

export interface UsdmPreviewResponse {
  ok: true
  valid: boolean
  code: 'PREVIEW_OK' | 'NO_CANDIDATES'
  message: string
  experimental: true
  prototypeDisclaimer: string
  disclaimer: string
  dataSourceMode: 'synthetic'
  isSynthetic: true
  readOnly: true
  writesBack: false
  autoApplied: false
  approvalStatus: 'preview_only'
  canCreateDraft: boolean
  usdmVersion: string
  studyCode: string
  studyTitle: string
  sourceHash: string
  mappedCandidates: UsdmPreviewCandidate[]
  unlinkedCriticalData: string[]
  unmappedFields: UsdmUnmappedField[]
  summary: UsdmPreviewSummary
}

export interface UsdmDraftResponse extends CtqDraft {
  experimental: true
  prototypeDisclaimer: string
  usdmVersion: string
  sourceFormat: 'usdm_v4_minimal_subset'
  autoApplied: false
  unmappedFields: UsdmUnmappedField[]
}

export const SYNTHETIC_USDM_DEMO_DOCUMENT = {
  usdmVersion: '4.0',
  systemName: 'SYN-USDM-AUTHOR',
  systemVersion: '0.1-synth',
  study: {
    id: 'SYN-STUDY-001',
    title: '虚构星露草本茶对办公专注度波动的影响（USDM v4.0 最小子集合成示例，非真实临床试验）',
    studyIdentifiers: [
      {
        id: 'SYN-STUDY-001',
        text: 'SYN-STUDY-001',
      },
    ],
    studyDesigns: [
      {
        id: 'SD-01',
        name: 'SYN-Parallel-2Arm',
        model: 'Parallel',
      },
    ],
    epochs: [
      { id: 'EP-01', name: 'Screening' },
      { id: 'EP-02', name: 'Treatment' },
    ],
    encounters: [
      { id: 'EN-01', name: 'Visit 1' },
      { id: 'EN-02', name: 'Visit 2' },
    ],
    rbmExtensions: {
      criticalData: [
        {
          id: 'CD-01',
          title: '虚构同意签署日期',
          rbmCategoryId: 'INFORMED CONSENT',
          quote: '须在任何合成研究步骤之前完成虚构知情同意签署',
        },
        {
          id: 'CD-02',
          title: '虚构随访时间窗记录',
          rbmCategoryId: 'VISIT SCHEDULE',
          quote: '须在计划访视窗内完成虚构随访登记',
        },
        {
          id: 'CD-03',
          title: '虚构不适获知时间',
          rbmCategoryId: 'SAFETY REPORTING',
          quote: '须在获知后 24 小时内完成虚构安全性事件登记',
        },
      ],
      ctq: [
        {
          id: 'CP-01',
          title: '虚构同意签署时限',
          rbmCategoryId: 'INFORMED CONSENT',
          linkedCd: ['CD-01'],
          quote: '须在随机前 7 日内完成虚构同意签署',
        },
        {
          id: 'CP-02',
          title: '虚构访视窗依从性',
          rbmCategoryId: 'VISIT SCHEDULE',
          linkedCd: ['CD-02'],
          quote: '超出计划时间窗记为访视超窗偏离',
        },
        {
          id: 'CP-03',
          title: '虚构安全性上报及时性',
          rbmCategoryId: 'SAFETY REPORTING',
          linkedCd: ['CD-03'],
          quote: '逾期录入记为安全性上报偏离',
        },
      ],
      kri: [
        {
          id: 'KRI-01',
          title: '逾期签署比例',
          rbmCategoryId: 'INFORMED CONSENT',
          linkedProcess: 'CP-01',
          quote: '中心每月逾期签署人数/随机人数',
          suggestedWarning: 4,
          suggestedAction: 9,
          unit: '百分比',
        },
        {
          id: 'KRI-02',
          title: '访视超窗率',
          rbmCategoryId: 'VISIT SCHEDULE',
          linkedProcess: 'CP-02',
          quote: '中心每月超窗访视例次/应访视例次',
          suggestedWarning: 5,
          suggestedAction: 12,
          unit: '百分比',
        },
        {
          id: 'KRI-03',
          title: '安全性报告偏离 Z 分数',
          rbmCategoryId: 'SAFETY REPORTING',
          linkedProcess: 'CP-03',
          quote: '中心月度虚构安全性偏离标准化得分',
          suggestedWarning: 2,
          suggestedAction: 3,
          unit: 'SD',
        },
      ],
      qtl: [
        {
          id: 'QTL-01',
          title: '全研究重要偏离比例',
          metric: 'important_pd_proportion',
          rbmCategoryId: 'OTHER',
          quote: '重要偏离的虚构志愿者数/随机人数',
          suggestedWarning: 3,
          suggestedAction: 6,
          unit: '百分比',
        },
      ],
    },
  },
} as const

export const SYNTHETIC_USDM_DEMO_JSON = JSON.stringify(SYNTHETIC_USDM_DEMO_DOCUMENT, null, 2)

export function previewUsdmJson(usdmText: string): Promise<UsdmPreviewResponse> {
  return apiSendStrict<UsdmPreviewResponse>('/api/ctq/usdm/preview', {
    method: 'POST',
    body: JSON.stringify({ usdmText }),
  })
}

export function createUsdmDraft(usdmText: string): Promise<UsdmDraftResponse> {
  return apiSendStrict<UsdmDraftResponse>('/api/ctq/usdm/drafts', {
    method: 'POST',
    body: JSON.stringify({ usdmText }),
  })
}
