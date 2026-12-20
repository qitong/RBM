export class AuditStaticQueryError extends Error {
  status = 422
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const THRESHOLD_SOURCE_AUDIT_WATERMARK = '完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）'

export const KNOWN_AUDIT_STUDIES = [
  'SYN-FICTION-MIST-001',
  'SYN-STUDY-001',
  'SYN-STUDY-002',
  'SYN-STUDY-009',
] as const

const DIFF_FILTERS = new Set(['ALL', 'MATCHED', 'THRESHOLD_MISMATCH', 'UNIT_MISMATCH', 'CTQ_ONLY', 'RBQM_ONLY'])

const INITIAL_AUDIT_SNAPSHOTS = {
  "SYN-FICTION-MIST-001": {
    "isSynthetic": true,
    "dataSourceMode": "synthetic",
    "readOnly": true,
    "physicalSeparationMaintained": true,
    "autoSelected": false,
    "autoReconcileDisabled": true,
    "fallbackActive": false,
    "unitMatchPolicy": "literal",
    "watermark": "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）",
    "studyId": "SYN-FICTION-MIST-001",
    "availableStudies": [
      "SYN-FICTION-MIST-001",
      "SYN-STUDY-001",
      "SYN-STUDY-002",
      "SYN-STUDY-009"
    ],
    "diffCategory": "ALL",
    "ctqSourceMeta": {
      "present": false,
      "versionId": null,
      "studyCode": null,
      "ruleCount": 0
    },
    "rbqmSourceMeta": {
      "present": true,
      "configVersion": "v-mist-2",
      "studyId": "SYN-FICTION-MIST-001",
      "ruleCount": 1
    },
    "summaryCounts": {
      "totalItems": 1,
      "matchedCount": 0,
      "thresholdMismatchCount": 0,
      "unitMismatchCount": 0,
      "ctqOnlyCount": 0,
      "rbqmOnlyCount": 1
    },
    "filteredCount": 1,
    "items": [
      {
        "canonicalKey": "site_kri|INFORMED CONSENT",
        "indicator": "INFORMED CONSENT",
        "diffCategory": "RBQM_ONLY",
        "diffLabel": "仅 RBQM 存在",
        "ctq": {
          "present": false,
          "gap": "缺口"
        },
        "rbqm": {
          "present": true,
          "configVersion": "v-mist-2",
          "studyId": "SYN-FICTION-MIST-001",
          "unit": "百分比",
          "warningThreshold": 1.0,
          "actionThreshold": 2.0,
          "dimension": "INFORMED CONSENT",
          "metric": "overdue_consent_rate",
          "thresholdId": "THR-KRI-01-VMIST2",
          "candidateId": "KRI-01"
        }
      }
    ]
  },
  "SYN-STUDY-001": {
    "isSynthetic": true,
    "dataSourceMode": "synthetic",
    "readOnly": true,
    "physicalSeparationMaintained": true,
    "autoSelected": false,
    "autoReconcileDisabled": true,
    "fallbackActive": false,
    "unitMatchPolicy": "literal",
    "watermark": "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）",
    "studyId": "SYN-STUDY-001",
    "availableStudies": [
      "SYN-FICTION-MIST-001",
      "SYN-STUDY-001",
      "SYN-STUDY-002",
      "SYN-STUDY-009"
    ],
    "diffCategory": "ALL",
    "ctqSourceMeta": {
      "present": false,
      "versionId": null,
      "studyCode": null,
      "ruleCount": 0
    },
    "rbqmSourceMeta": {
      "present": true,
      "configVersion": "v1",
      "studyId": "SYN-STUDY-001",
      "ruleCount": 2
    },
    "summaryCounts": {
      "totalItems": 2,
      "matchedCount": 0,
      "thresholdMismatchCount": 0,
      "unitMismatchCount": 0,
      "ctqOnlyCount": 0,
      "rbqmOnlyCount": 2
    },
    "filteredCount": 2,
    "items": [
      {
        "canonicalKey": "site_kri|INFORMED CONSENT",
        "indicator": "INFORMED CONSENT",
        "diffCategory": "RBQM_ONLY",
        "diffLabel": "仅 RBQM 存在",
        "ctq": {
          "present": false,
          "gap": "缺口"
        },
        "rbqm": {
          "present": true,
          "configVersion": "v1",
          "studyId": "SYN-STUDY-001",
          "unit": "SD",
          "warningThreshold": 2.0,
          "actionThreshold": 3.0,
          "dimension": "INFORMED CONSENT",
          "metric": "informed_consent_sd",
          "thresholdId": "THR-KRI-ICF-V1",
          "candidateId": null
        }
      },
      {
        "canonicalKey": "study_qtl|important_pd_proportion",
        "indicator": "important_pd_proportion",
        "diffCategory": "RBQM_ONLY",
        "diffLabel": "仅 RBQM 存在",
        "ctq": {
          "present": false,
          "gap": "缺口"
        },
        "rbqm": {
          "present": true,
          "configVersion": "v1",
          "studyId": "SYN-STUDY-001",
          "unit": "proportion",
          "warningThreshold": 0.0625,
          "actionThreshold": 0.125,
          "dimension": "IMPORTANT_PD_PROPORTION",
          "metric": "important_pd_proportion",
          "thresholdId": "THR-QTL-PD-V1",
          "candidateId": null
        }
      }
    ]
  },
  "SYN-STUDY-002": {
    "isSynthetic": true,
    "dataSourceMode": "synthetic",
    "readOnly": true,
    "physicalSeparationMaintained": true,
    "autoSelected": false,
    "autoReconcileDisabled": true,
    "fallbackActive": false,
    "unitMatchPolicy": "literal",
    "watermark": "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）",
    "studyId": "SYN-STUDY-002",
    "availableStudies": [
      "SYN-FICTION-MIST-001",
      "SYN-STUDY-001",
      "SYN-STUDY-002",
      "SYN-STUDY-009"
    ],
    "diffCategory": "ALL",
    "ctqSourceMeta": {
      "present": false,
      "versionId": null,
      "studyCode": null,
      "ruleCount": 0
    },
    "rbqmSourceMeta": {
      "present": false,
      "configVersion": null,
      "studyId": null,
      "ruleCount": 0
    },
    "summaryCounts": {
      "totalItems": 0,
      "matchedCount": 0,
      "thresholdMismatchCount": 0,
      "unitMismatchCount": 0,
      "ctqOnlyCount": 0,
      "rbqmOnlyCount": 0
    },
    "filteredCount": 0,
    "items": []
  },
  "SYN-STUDY-009": {
    "isSynthetic": true,
    "dataSourceMode": "synthetic",
    "readOnly": true,
    "physicalSeparationMaintained": true,
    "autoSelected": false,
    "autoReconcileDisabled": true,
    "fallbackActive": false,
    "unitMatchPolicy": "literal",
    "watermark": "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）",
    "studyId": "SYN-STUDY-009",
    "availableStudies": [
      "SYN-FICTION-MIST-001",
      "SYN-STUDY-001",
      "SYN-STUDY-002",
      "SYN-STUDY-009"
    ],
    "diffCategory": "ALL",
    "ctqSourceMeta": {
      "present": false,
      "versionId": null,
      "studyCode": null,
      "ruleCount": 0
    },
    "rbqmSourceMeta": {
      "present": true,
      "configVersion": "v1",
      "studyId": "SYN-STUDY-009",
      "ruleCount": 1
    },
    "summaryCounts": {
      "totalItems": 1,
      "matchedCount": 0,
      "thresholdMismatchCount": 0,
      "unitMismatchCount": 0,
      "ctqOnlyCount": 0,
      "rbqmOnlyCount": 1
    },
    "filteredCount": 1,
    "items": [
      {
        "canonicalKey": "site_kri|INFORMED CONSENT",
        "indicator": "INFORMED CONSENT",
        "diffCategory": "RBQM_ONLY",
        "diffLabel": "仅 RBQM 存在",
        "ctq": {
          "present": false,
          "gap": "缺口"
        },
        "rbqm": {
          "present": true,
          "configVersion": "v1",
          "studyId": "SYN-STUDY-009",
          "unit": "SD",
          "warningThreshold": 8.0,
          "actionThreshold": 9.0,
          "dimension": "INFORMED CONSENT",
          "metric": "informed_consent_sd",
          "thresholdId": "THR-KRI-ICF-OTHER",
          "candidateId": null
        }
      }
    ]
  }
}

type Snapshot = (typeof INITIAL_AUDIT_SNAPSHOTS)[keyof typeof INITIAL_AUDIT_SNAPSHOTS]

function cloneSnapshot(studyId: (typeof KNOWN_AUDIT_STUDIES)[number]): Snapshot {
  return JSON.parse(JSON.stringify(INITIAL_AUDIT_SNAPSHOTS[studyId])) as Snapshot
}

export interface StaticRbqmVersionRecord {
  configVersion: string
  studyId: string
  rules: Array<{
    thresholdId: string
    metric: string
    dimension: string
    unit: string
    warningThreshold: number
    actionThreshold: number
    scope: string
  }>
}

const STATIC_RBQM_VERSIONS: StaticRbqmVersionRecord[] = [
  {
    configVersion: 'v1',
    studyId: 'SYN-STUDY-001',
    rules: [
      {
        thresholdId: 'THR-KRI-ICF-V1',
        metric: 'informed_consent_sd',
        dimension: 'INFORMED CONSENT',
        unit: 'SD',
        warningThreshold: 2.0,
        actionThreshold: 3.0,
        scope: 'site_kri',
      },
      {
        thresholdId: 'THR-QTL-PD-V1',
        metric: 'important_pd_proportion',
        dimension: 'IMPORTANT_PD_PROPORTION',
        unit: 'proportion',
        warningThreshold: 0.0625,
        actionThreshold: 0.125,
        scope: 'study_qtl',
      },
    ],
  },
  {
    configVersion: 'v1',
    studyId: 'SYN-STUDY-009',
    rules: [
      {
        thresholdId: 'THR-KRI-ICF-OTHER',
        metric: 'informed_consent_sd',
        dimension: 'INFORMED CONSENT',
        unit: 'SD',
        warningThreshold: 8.0,
        actionThreshold: 9.0,
        scope: 'site_kri',
      },
    ],
  },
  {
    configVersion: 'v-mist-1',
    studyId: 'SYN-FICTION-MIST-001',
    rules: [
      {
        thresholdId: 'THR-KRI-01-VMIST1',
        metric: 'overdue_consent_rate',
        dimension: 'INFORMED CONSENT',
        unit: '百分比',
        warningThreshold: 4.0,
        actionThreshold: 9.0,
        scope: 'site_kri',
      },
    ],
  },
  {
    configVersion: 'v-mist-2',
    studyId: 'SYN-FICTION-MIST-001',
    rules: [
      {
        thresholdId: 'THR-KRI-01-VMIST2',
        metric: 'overdue_consent_rate',
        dimension: 'INFORMED CONSENT',
        unit: '百分比',
        warningThreshold: 1.0,
        actionThreshold: 2.0,
        scope: 'site_kri',
      },
    ],
  },
]

export function readStaticRbqmThresholdVersion(studyId: string, configVersion: string): StaticRbqmVersionRecord | null {
  const matched = STATIC_RBQM_VERSIONS.filter((item) => item.studyId === studyId && item.configVersion === configVersion)
  if (matched.length !== 1) return null
  return JSON.parse(JSON.stringify(matched[0])) as StaticRbqmVersionRecord
}

export function evaluateThresholdSourceAuditStatic(studyId: string, diffCategory = 'ALL') {
  if (studyId.includes('%') || studyId.includes('+') || /\s/.test(studyId) || !/^SYN-[A-Z0-9]+(?:-[A-Z0-9]+)+$/.test(studyId)) {
    throw new AuditStaticQueryError('INVALID_STUDY_ID', 'studyId 必须是 SYN-* 合成研究编号，已拒绝请求。')
  }
  if (!KNOWN_AUDIT_STUDIES.includes(studyId as (typeof KNOWN_AUDIT_STUDIES)[number])) {
    throw new AuditStaticQueryError('UNKNOWN_SYNTHETIC_STUDY', 'studyId 不在已登记的合成研究集合中，已拒绝请求。')
  }
  if (!DIFF_FILTERS.has(diffCategory)) {
    throw new AuditStaticQueryError('INVALID_DIFF_CATEGORY', 'diffCategory 必须是 ALL、MATCHED、THRESHOLD_MISMATCH、UNIT_MISMATCH、CTQ_ONLY 或 RBQM_ONLY，已拒绝请求。')
  }
  const document = cloneSnapshot(studyId as (typeof KNOWN_AUDIT_STUDIES)[number])
  const items = diffCategory === 'ALL'
    ? document.items
    : document.items.filter((item) => item.diffCategory === diffCategory)
  return {
    ...document,
    fallbackActive: true,
    diffCategory,
    items,
    filteredCount: items.length,
  }
}
