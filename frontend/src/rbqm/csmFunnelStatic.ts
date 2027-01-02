/**
 * Pure TypeScript deterministic mirror of backend/src/rbqm/csm_funnel.py.
 *
 * Used strictly for explicit GitHub Pages static fallback when
 * import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1' and the static host
 * returns HTTP 404 with Content-Type text/html and an HTML document prefix.
 *
 * Methodology note (selected default estimator):
 * Per owner selection on 2027-01-02 19:19 (msg_01MBB20C8W4EHN2EKTS9DJKF7P /
 * msg_01MBB20CAP70JE5BCHD27KJJSC), the default estimator uses Spiegelhalter 10%
 * Winsorized overdispersion (phi_win) with small-site-pool warnings (m <= 5).
 * Both phi_win and phi_raw (plus their adjusted z-scores and band classifications)
 * remain computed and exposed with read-only comparison switching.
 */

import { ApiError } from '../api/client'
import { isStaticFallbackAllowedPath, isStaticHost404HtmlResponse } from '../api/staticFallback'
import { SYNTHETIC_DISCLAIMER } from './SyntheticNote'

export type CsmOverdispersionMethod = 'winsorized_10' | 'raw_pearson'
export type CsmBand = 'action_998' | 'warning_95_998' | 'within_95' | 'small_sample_exact_only'
export type CsmExportFormat = 'json' | 'markdown'

export const CSM_FUNNEL_BANNER_DISCLAIMER =
  '完全合成中心化统计监查（CSM）样本量校正漏斗图演示（SYN-* 合成数据，非真实临床试验数据；仅作统计偏离信号筛选，不构成中心质量排名、欺诈认定或自动根因推断；纯只读零写回）'

export const CSM_FUNNEL_ARCHIVE_WATERMARK =
  '完全合成中心化统计监查（CSM）样本量校正漏斗图归档（SYN-* 演示数据，非真实临床试验或患者记录，不含自动根因推断、自动风险工单或中心质量排名）'

export const METHOD_ASSUMPTION_STATUS = 'owner_selected_default' as const
export const METHOD_ASSUMPTION_NOTE =
  '已按启曈 2027-01-02 19:19 选型（msg_01MBB20C8W4EHN2EKTS9DJKF7P / msg_01MBB20CAP70JE5BCHD27KJJSC）默认采用 Spiegelhalter 10% Winsorized 过离散估计并附小中心池（m ≤ 5）提示，同时继续并列展示未 Winsorized φ̂_raw 并保留只读口径对照切换。'

export const DEFAULT_CSM_STUDY_ID = 'SYN-STUDY-FUNNEL-001'
export const DEFAULT_CSM_METRIC = 'important_pd_proportion'
export const DEFAULT_OVERDISPERSION_METHOD: CsmOverdispersionMethod = 'winsorized_10'
export const REQUIRED_CSM_UNIT = 'proportion' as const
export const CSM_SNAPSHOT_AT = '2026-12-27T00:00:00Z'

export const Z_WARNING_95 = 1.96
export const Z_ACTION_998 = 3.09
export const WINSOR_TAIL_PROPORTION = 0.1
export const SMALL_SAMPLE_MIN_EXPECTED = 5.0
export const FISHER_TOLERANCE = 1e-12

const SYNTHETIC_ID_RE = /^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const OVERDISPERSION_METHODS = new Set<string>(['winsorized_10', 'raw_pearson'])
const EXPORT_FORMATS = new Set<string>(['json', 'markdown'])
const FUNNEL_QUERY_KEYS = new Set(['studyId', 'metric', 'overdispersionMethod'])
const EXPORT_QUERY_KEYS = new Set(['studyId', 'metric', 'overdispersionMethod', 'format'])

const METHOD_LABELS: Record<CsmOverdispersionMethod, string> = {
  winsorized_10: 'Spiegelhalter 10% Winsorized φ̂_win（已选定默认口径）',
  raw_pearson: '未 Winsorized Pearson φ̂_raw（只读参照口径）',
}

const BAND_LABELS: Record<CsmBand, string> = {
  action_998: '99.8% 行动带',
  warning_95_998: '95%–99.8% 预警带',
  within_95: '95% 控制带内',
  small_sample_exact_only: '小样本精确守卫',
}

export interface CsmRawSiteInput {
  siteId: string
  siteName: string
  events: number
  denominator: number
  blindingSensitive: boolean
}

export interface CsmMetricCatalogEntry {
  metric: string
  metricLabel: string
  metricDescription: string
  unit: string
  sites: CsmRawSiteInput[]
}

export interface CsmStudyCatalogEntry {
  studyId: string
  studyTitle: string
  defaultMetric: string
  metrics: Record<string, CsmMetricCatalogEntry>
}

export interface CsmFunnelStudyOption {
  studyId: string
  studyTitle: string
  defaultMetric: string
  metrics: Array<{
    metric: string
    metricLabel: string
    unit: string
  }>
}

export interface CsmFunnelExcludedSite {
  siteId: string
  siteName: string
  events: number
  denominator: number
  errorCode: 'ERR_ZERO_DENOMINATOR'
  reason: string
}

export interface CsmFunnelCurvePoint {
  n: number
  lcl95: number
  ucl95: number
  lcl998: number
  ucl998: number
}

export interface CsmFunnelSiteRow {
  siteId: string
  siteName: string
  events: number
  denominator: number
  observedRate: number
  expectedEvents: number
  expectedNonEvents: number
  zRaw: number | null
  zWinsorized: number | null
  zAdj: number | null
  zAdjWinsorized: number | null
  zAdjRawPhi: number | null
  fisherExactP: number
  lcl95: number
  ucl95: number
  lcl998: number
  ucl998: number
  band: CsmBand
  bandLabel: string
  bandWinsorized: CsmBand
  bandWinsorizedLabel: string
  bandRawPhi: CsmBand
  bandRawPhiLabel: string
  methodDivergence: boolean
  asymptoticEligible: boolean
  guardCodes: string[]
  guardReasons: string[]
}

export interface CsmFunnelResult {
  schemaVersion: string
  isSynthetic: true
  readOnly: true
  writesStore: false
  writesCtqPlan: false
  generatesRiskTickets: false
  ranksSites: false
  disclaimer: string
  bannerDisclaimer: string
  archiveWatermark: string
  studyId: string
  studyTitle: string
  metric: string
  metricLabel: string
  metricDescription: string
  unit: 'proportion'
  snapshotAt: string
  inputBatchHash: string
  methodAssumptionStatus: typeof METHOD_ASSUMPTION_STATUS
  methodAssumptionNote: string
  overdispersionMethod: CsmOverdispersionMethod
  overdispersionMethodLabel: string
  availableOverdispersionMethods: Array<{
    id: CsmOverdispersionMethod
    label: string
    isDefault: boolean
  }>
  formulaSummary: {
    pooledRate: string
    rawZ: string
    phiRaw: string
    phiWinsorized: string
    adjustedZ: string
    controlLimits: string
    fisherExact: string
    smallSampleGuard: string
  }
  parameters: {
    zWarning95: number
    zAction998: number
    winsorTailProportion: number
    smallSampleMinExpected: number
    fisherTolerance: number
  }
  summary: {
    totalInputSites: number
    validSiteCount: number
    excludedZeroDenominatorCount: number
    totalEvents: number
    totalDenominator: number
    bandCounts: Record<CsmBand, number>
    bandCountsWinsorized: Record<CsmBand, number>
    bandCountsRawPhi: Record<CsmBand, number>
    selfMaskingDeltaSiteIds: string[]
  }
  validSiteCount: number
  pooledRate: number
  phiRaw: number | null
  phiWinsorized: number
  phiWinsorizedUnclamped: number | null
  phiClampedToOne: boolean
  activePhi: number
  q10: number | null
  q90: number | null
  overdispersionBypassed: boolean
  overdispersionBypassReason: string | null
  smallSitePoolWarning: boolean
  smallSitePoolWarningMessage: string | null
  zeroVarianceGuard: boolean
  zeroVarianceGuardMessage: string | null
  availableStudies: CsmFunnelStudyOption[]
  excludedZeroDenominatorSites: CsmFunnelExcludedSite[]
  curves: CsmFunnelCurvePoint[]
  sites: CsmFunnelSiteRow[]
}

function makeSite(siteId: string, siteName: string, events: number, denominator: number): CsmRawSiteInput {
  return { siteId, siteName, events, denominator, blindingSensitive: false }
}

export const SYNTHETIC_FUNNEL_DATASETS: Record<string, CsmStudyCatalogEntry> = {
  'SYN-STUDY-FUNNEL-001': {
    studyId: 'SYN-STUDY-FUNNEL-001',
    studyTitle: '合成中心化统计监查基准研究（6 中心非均衡入组）',
    defaultMetric: 'important_pd_proportion',
    metrics: {
      important_pd_proportion: {
        metric: 'important_pd_proportion',
        metricLabel: '重要方案偏离率',
        metricDescription: '每中心发生至少一次重要方案偏离（Important PD）的受试者比例（纯合成算例）',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-101', '合成中心 101', 15, 50),
          makeSite('SYN-SITE-102', '合成中心 102', 4, 50),
          makeSite('SYN-SITE-103', '合成中心 103', 6, 60),
          makeSite('SYN-SITE-104', '合成中心 104', 5, 50),
          makeSite('SYN-SITE-105', '合成中心 105', 3, 45),
          makeSite('SYN-SITE-106', '合成中心 106', 1, 5),
        ],
      },
      overdue_consent_proportion: {
        metric: 'overdue_consent_proportion',
        metricLabel: '逾期知情同意率',
        metricDescription: '每中心发生逾期重签知情同意的受试者比例（纯合成对照算例）',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-101', '合成中心 101', 13, 50),
          makeSite('SYN-SITE-102', '合成中心 102', 6, 50),
          makeSite('SYN-SITE-103', '合成中心 103', 7, 60),
          makeSite('SYN-SITE-104', '合成中心 104', 5, 50),
          makeSite('SYN-SITE-105', '合成中心 105', 5, 45),
          makeSite('SYN-SITE-106', '合成中心 106', 1, 5),
        ],
      },
    },
  },
  'SYN-STUDY-FUNNEL-SMALLPOOL': {
    studyId: 'SYN-STUDY-FUNNEL-SMALLPOOL',
    studyTitle: '合成小中心池边界情景（m=4 附小池提醒，含 n_i=0 排除）',
    defaultMetric: 'important_pd_proportion',
    metrics: {
      important_pd_proportion: {
        metric: 'important_pd_proportion',
        metricLabel: '重要方案偏离率',
        metricDescription: '4 个有效中心加 1 个分母为零中心（展示 m=4 小中心池告警与 ERR_ZERO_DENOMINATOR 排除）',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-201', '合成中心 201', 14, 50),
          makeSite('SYN-SITE-202', '合成中心 202', 6, 50),
          makeSite('SYN-SITE-203', '合成中心 203', 7, 60),
          makeSite('SYN-SITE-204', '合成中心 204', 6, 55),
          makeSite('SYN-SITE-205', '合成中心 205（未入组）', 0, 0),
        ],
      },
    },
  },
  'SYN-STUDY-FUNNEL-EDGE': {
    studyId: 'SYN-STUDY-FUNNEL-EDGE',
    studyTitle: '合成边界守卫验证研究（m=2 / 全零事件 / 低离散钳制）',
    defaultMetric: 'two_site_pool_proportion',
    metrics: {
      two_site_pool_proportion: {
        metric: 'two_site_pool_proportion',
        metricLabel: '双中心池重要偏离率（m=2 跳过过离散）',
        metricDescription: '仅 2 个有效中心，触发 overdispersionBypassed=true 且强制仅走 Fisher 精确检验',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-301', '合成中心 301', 10, 40),
          makeSite('SYN-SITE-302', '合成中心 302', 4, 40),
        ],
      },
      zero_event_proportion: {
        metric: 'zero_event_proportion',
        metricLabel: '全零事件率（p̂=0 零方差守卫）',
        metricDescription: '合并率 p̂=0，触发 zeroVarianceGuard=true 防止除零并全部走精确检验',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-301', '合成中心 301', 0, 40),
          makeSite('SYN-SITE-302', '合成中心 302', 0, 35),
          makeSite('SYN-SITE-303', '合成中心 303', 0, 30),
          makeSite('SYN-SITE-304', '合成中心 304', 0, 25),
        ],
      },
      underdispersed_proportion: {
        metric: 'underdispersed_proportion',
        metricLabel: '低离散均衡偏离率（φ̂_win 钳制为 1.0）',
        metricDescription: '中心间方差低于二项理论方差，验证 φ̂_win 下界钳制为 1.0 不收缩控制带',
        unit: 'proportion',
        sites: [
          makeSite('SYN-SITE-301', '合成中心 301', 8, 50),
          makeSite('SYN-SITE-302', '合成中心 302', 7, 50),
          makeSite('SYN-SITE-303', '合成中心 303', 9, 60),
          makeSite('SYN-SITE-304', '合成中心 304', 8, 55),
          makeSite('SYN-SITE-305', '合成中心 305', 7, 45),
          makeSite('SYN-SITE-306', '合成中心 306', 8, 50),
        ],
      },
    },
  },
}

/**
 * Strictly requires import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1' (no trim/coercion).
 */
export function isCsmStaticFallbackEnabled(): boolean {
  return import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
}

/**
 * Strict static-host 404 HTML fallback guard for CSM routes:
 * - import.meta.env.VITE_RBQM_STATIC_FALLBACK === '1'
 * - Allowed /api/rbqm/* read-only path
 * - HTTP 404 + Content-Type includes text/html + HTML document prefix (<!doctype html / <html)
 */
export function shouldCsmFallbackOnStaticHostResponse(
  path: string,
  res: Pick<Response, 'status' | 'headers'>,
  bodyText: string,
): boolean {
  if (!isCsmStaticFallbackEnabled()) return false
  if (!isStaticFallbackAllowedPath(path)) return false
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase().trim()
  if (!contentType.includes('text/html')) return false
  return isStaticHost404HtmlResponse(res, bodyText)
}

function fail422(code: string, message: string): never {
  throw new ApiError(
    422,
    JSON.stringify({
      ok: false,
      code,
      message,
      dataSourceMode: 'synthetic',
      isSynthetic: true,
      disclaimer: SYNTHETIC_DISCLAIMER,
      fallbackActive: false,
    }),
  )
}

function round4(value: number): number {
  const rounded = Math.round((value + Number.EPSILON * Math.sign(value)) * 10000) / 10000
  return Object.is(rounded, -0) ? 0 : rounded
}

function linearQuantile(values: number[], q: number): number {
  const ordered = [...values].sort((a, b) => a - b)
  const pos = (ordered.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return ordered[lo]
  return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)
}

function buildLogFactorials(maxN: number): Float64Array {
  const table = new Float64Array(maxN + 1)
  let acc = 0
  for (let i = 1; i <= maxN; i += 1) {
    acc += Math.log(i)
    table[i] = acc
  }
  return table
}

function logComb(logFact: Float64Array, n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity
  return logFact[n] - logFact[k] - logFact[n - k]
}

export function fisherExactTwoSided(
  siteEvents: number,
  siteN: number,
  totalEvents: number,
  totalN: number,
  tol: number = FISHER_TOLERANCE,
): number {
  const logFact = buildLogFactorials(totalN)
  const kMin = Math.max(0, totalEvents - (totalN - siteN))
  const kMax = Math.min(siteN, totalEvents)
  const logDenom = logComb(logFact, totalN, totalEvents)
  const pObs = Math.exp(
    logComb(logFact, siteN, siteEvents)
      + logComb(logFact, totalN - siteN, totalEvents - siteEvents)
      - logDenom,
  )
  const threshold = pObs + tol
  let pSum = 0
  for (let k = kMin; k <= kMax; k += 1) {
    const pk = Math.exp(
      logComb(logFact, siteN, k)
        + logComb(logFact, totalN - siteN, totalEvents - k)
        - logDenom,
    )
    if (pk <= threshold) pSum += pk
  }
  return Math.min(1, pSum)
}

// Pure-JS synchronous SHA-256 for bit-exact inputBatchHash parity with Python hashlib.sha256
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function sha256AsciiHex(input: string): string {
  const bytes = new Uint8Array(input.length)
  for (let i = 0; i < input.length; i += 1) {
    bytes[i] = input.charCodeAt(i) & 0xff
  }
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3)
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('')
}

export function computeCsmInputBatchHash(
  studyId: string,
  metric: string,
  unit: string,
  sites: CsmRawSiteInput[],
): string {
  const payload = {
    studyId,
    metric,
    unit,
    sites: sites.map((row) => ({
      siteId: row.siteId,
      events: row.events,
      denominator: row.denominator,
    })),
  }
  return `csm-syn-${sha256AsciiHex(JSON.stringify(payload)).slice(0, 16)}`
}

export function availableStudiesCatalog(): CsmFunnelStudyOption[] {
  return Object.values(SYNTHETIC_FUNNEL_DATASETS).map((study) => ({
    studyId: study.studyId,
    studyTitle: study.studyTitle,
    defaultMetric: study.defaultMetric,
    metrics: Object.values(study.metrics).map((m) => ({
      metric: m.metric,
      metricLabel: m.metricLabel,
      unit: m.unit,
    })),
  }))
}

export function parseCsmFunnelQuery(
  rawQuery: string,
  options: { exportRoute: boolean },
): {
  studyId: string
  metric: string
  overdispersionMethod: CsmOverdispersionMethod
  format?: CsmExportFormat
} {
  const allowedKeys = options.exportRoute ? EXPORT_QUERY_KEYS : FUNNEL_QUERY_KEYS
  const seen: Record<string, string> = {}
  if (rawQuery !== '') {
    const segments = rawQuery.split('&')
    if (segments.some((segment) => segment === '' || !segment.includes('='))) {
      fail422('INVALID_CSM_FUNNEL_QUERY', 'CSM 漏斗图查询参数格式非法（存在空段或缺少等号），请求已拒绝。')
    }
    for (const segment of segments) {
      const eq = segment.indexOf('=')
      const key = segment.slice(0, eq)
      const value = segment.slice(eq + 1)
      if (key.includes('%') || key.includes('+') || !allowedKeys.has(key)) {
        fail422('UNKNOWN_QUERY_PARAM', `CSM 漏斗图不接受未知、编码或覆盖类查询参数（${key}），请求已拒绝。`)
      }
      if (key in seen) {
        fail422('DUPLICATE_QUERY_PARAM', `CSM 漏斗图不支持重复传入多个 ${key} 参数，请求已拒绝。`)
      }
      if (value.includes('%') || value.includes('+') || value === '') {
        fail422('INVALID_CSM_FUNNEL_QUERY', `查询参数 ${key} 为空或包含禁止的编码字符，请求已拒绝。`)
      }
      seen[key] = value
    }
  }

  const studyId = seen.studyId ?? DEFAULT_CSM_STUDY_ID
  if (!SYNTHETIC_ID_RE.test(studyId)) {
    fail422('SYNTHETIC_STUDY_REQUIRED', `CSM 漏斗图仅接受纯合成 SYN-* 研究编号，拒绝研究号 ${studyId}。`)
  }
  const studySpec = SYNTHETIC_FUNNEL_DATASETS[studyId]
  if (!studySpec) {
    fail422('UNKNOWN_FUNNEL_STUDY', `未注册的合成 CSM 漏斗图研究编号：${studyId}。`)
  }

  const metric = seen.metric ?? studySpec.defaultMetric
  if (!(metric in studySpec.metrics)) {
    fail422('UNKNOWN_FUNNEL_METRIC', `研究 ${studyId} 不包含指标 ${metric}，请求已拒绝。`)
  }

  const rawMethod = seen.overdispersionMethod ?? DEFAULT_OVERDISPERSION_METHOD
  if (!OVERDISPERSION_METHODS.has(rawMethod)) {
    fail422(
      'INVALID_OVERDISPERSION_METHOD',
      `过离散估计方法仅支持 winsorized_10 或 raw_pearson，拒绝参数：${rawMethod}。`,
    )
  }

  const parsed: {
    studyId: string
    metric: string
    overdispersionMethod: CsmOverdispersionMethod
    format?: CsmExportFormat
  } = {
    studyId,
    metric,
    overdispersionMethod: rawMethod as CsmOverdispersionMethod,
  }
  if (options.exportRoute) {
    const rawFormat = seen.format ?? 'json'
    if (!EXPORT_FORMATS.has(rawFormat)) {
      fail422('INVALID_EXPORT_FORMAT', `导出格式仅支持字面量 json 或 markdown，拒绝参数：${rawFormat}。`)
    }
    parsed.format = rawFormat as CsmExportFormat
  }
  return parsed
}

function classifyBand(zAdj: number | null, asymptoticEligible: boolean): CsmBand {
  if (!asymptoticEligible || zAdj === null) return 'small_sample_exact_only'
  const absZ = Math.abs(zAdj)
  if (absZ > Z_ACTION_998) return 'action_998'
  if (absZ > Z_WARNING_95) return 'warning_95_998'
  return 'within_95'
}

function controlLimitsAt(
  n: number,
  pHat: number,
  activePhi: number,
  zeroVarianceGuard: boolean,
): { lcl95: number; ucl95: number; lcl998: number; ucl998: number } {
  if (zeroVarianceGuard) {
    const pr = round4(pHat)
    return { lcl95: pr, ucl95: pr, lcl998: pr, ucl998: pr }
  }
  const seAdj = Math.sqrt((activePhi * pHat * (1 - pHat)) / n)
  return {
    lcl95: round4(Math.max(0, pHat - Z_WARNING_95 * seAdj)),
    ucl95: round4(Math.min(1, pHat + Z_WARNING_95 * seAdj)),
    lcl998: round4(Math.max(0, pHat - Z_ACTION_998 * seAdj)),
    ucl998: round4(Math.min(1, pHat + Z_ACTION_998 * seAdj)),
  }
}

function buildFunnelCurves(
  validDenominators: number[],
  pHat: number,
  activePhi: number,
  zeroVarianceGuard: boolean,
): CsmFunnelCurvePoint[] {
  const maxN = Math.max(Math.max(...validDenominators), 10)
  const upperN = Math.max(maxN, Math.ceil(maxN * 1.15))
  const grid = new Set<number>(validDenominators)
  grid.add(1)
  grid.add(upperN)
  for (let nVal = 1; nVal <= Math.min(upperN, 20); nVal += 1) {
    grid.add(nVal)
  }
  const step = Math.max(1, Math.floor((upperN - 1) / 40))
  for (let nVal = 1; nVal <= upperN; nVal += step) {
    grid.add(nVal)
  }
  return Array.from(grid)
    .sort((a, b) => a - b)
    .map((n) => ({ n, ...controlLimitsAt(n, pHat, activePhi, zeroVarianceGuard) }))
}

export function evaluateCsmFunnelStatic(rawQuery: string, exportRoute = false): CsmFunnelResult {
  const parsed = parseCsmFunnelQuery(rawQuery, { exportRoute })
  const study = SYNTHETIC_FUNNEL_DATASETS[parsed.studyId]
  const metricSpec = study.metrics[parsed.metric]
  if (metricSpec.unit !== REQUIRED_CSM_UNIT) {
    fail422('UNSUPPORTED_METRIC_UNIT', `CSM 二项比例漏斗图仅支持 unit='proportion'，拒绝单位：${metricSpec.unit}。`)
  }

  const validSites: CsmRawSiteInput[] = []
  const excludedSites: CsmFunnelExcludedSite[] = []
  const seenSites = new Set<string>()
  for (const row of metricSpec.sites) {
    if (!SYNTHETIC_ID_RE.test(row.siteId)) {
      fail422('SYNTHETIC_SITE_REQUIRED', `中心编号必须符合 SYN-* 合成前缀，拒绝：${row.siteId}。`)
    }
    if (seenSites.has(row.siteId)) {
      fail422('DUPLICATE_SITE_ID', `检测到重复中心编号：${row.siteId}。`)
    }
    seenSites.add(row.siteId)
    if (row.blindingSensitive) {
      fail422('BLINDING_SENSITIVE_REJECTED', `中心 ${row.siteId} 标记为 blindingSensitive=true，为防止破盲风险已拒绝处理。`)
    }
    if (!Number.isInteger(row.denominator) || row.denominator < 0) {
      fail422('NEGATIVE_DENOMINATOR', `中心 ${row.siteId} 分母 n_i 非法。`)
    }
    if (!Number.isInteger(row.events) || row.events < 0) {
      fail422('NEGATIVE_EVENTS', `中心 ${row.siteId} 事件数 y_i 非法。`)
    }
    if (row.events > row.denominator) {
      fail422('EVENTS_EXCEED_DENOMINATOR', `中心 ${row.siteId} 事件数大于分母。`)
    }
    if (row.denominator === 0) {
      excludedSites.push({
        siteId: row.siteId,
        siteName: row.siteName,
        events: 0,
        denominator: 0,
        errorCode: 'ERR_ZERO_DENOMINATOR',
        reason: '中心分母 n_i = 0，已移出合并率与漏斗控制限计算（ERR_ZERO_DENOMINATOR）。',
      })
    } else {
      validSites.push(row)
    }
  }

  const m = validSites.length
  if (m === 0) {
    fail422('ERR_ZERO_DENOMINATOR', '全部中心分母均为 0，无有效中心可计算合并比例与漏斗控制带。')
  }

  const totalEvents = validSites.reduce((acc, item) => acc + item.events, 0)
  const totalDenominator = validSites.reduce((acc, item) => acc + item.denominator, 0)
  const pHat = totalEvents / totalDenominator
  const zeroVarianceGuard = totalEvents === 0 || totalEvents === totalDenominator
  const smallSitePoolWarning = m >= 3 && m <= 5
  const overdispersionBypassed = m <= 2 || zeroVarianceGuard

  let overdispersionBypassReason: string | null = null
  if (zeroVarianceGuard) {
    overdispersionBypassReason = '合并率 p̂ 为 0 或 1（零方差守卫），跳过过离散缩放并强制 φ̂=1.0。'
  } else if (m <= 2) {
    overdispersionBypassReason = `有效中心数 m=${m} ≤ 2，跳过过离散缩放并强制 φ̂=1.0，全部中心仅走 Fisher 精确检验。`
  }

  const zeroVarianceGuardMessage = zeroVarianceGuard
    ? `合并率 p̂=${round4(pHat).toFixed(4)} 位于边界 {0, 1}，二项标准误为零；已启用零方差守卫（不除零），全部中心强制走精确检验。`
    : null
  const smallSitePoolWarningMessage = smallSitePoolWarning
    ? `当前有效中心数 m=${m}（处于 3–5 小中心池区间），Winsorized 过离散估计仍存在小样本波动风险，请结合双侧 Fisher 精确检验与人工复核。`
    : null

  let zRawList: Array<number | null>
  let zWinList: Array<number | null>
  let phiRawVal: number | null = null
  let q10Val: number | null = null
  let q90Val: number | null = null
  let phiWinUnclampedVal: number | null = null
  let phiWinVal = 1.0
  let phiClampedToOne = false
  let phiRawEffective = 1.0

  if (zeroVarianceGuard) {
    zRawList = validSites.map(() => null)
    zWinList = validSites.map(() => null)
  } else {
    const rawFloats = validSites.map((item) => {
      const pI = item.events / item.denominator
      const seI = Math.sqrt((pHat * (1 - pHat)) / item.denominator)
      return (pI - pHat) / seI
    })
    zRawList = [...rawFloats]
    phiRawVal = m >= 2 ? rawFloats.reduce((acc, z) => acc + z * z, 0) / (m - 1) : null
    phiRawEffective = phiRawVal !== null && m >= 3 ? Math.max(1.0, phiRawVal) : 1.0
    if (m <= 2) {
      zWinList = validSites.map(() => null)
    } else {
      q10Val = linearQuantile(rawFloats, WINSOR_TAIL_PROPORTION)
      q90Val = linearQuantile(rawFloats, 1 - WINSOR_TAIL_PROPORTION)
      const winFloats = rawFloats.map((z) => Math.min(Math.max(z, q10Val!), q90Val!))
      zWinList = [...winFloats]
      phiWinUnclampedVal = winFloats.reduce((acc, z) => acc + z * z, 0) / m
      phiClampedToOne = phiWinUnclampedVal < 1.0
      phiWinVal = Math.max(1.0, phiWinUnclampedVal)
    }
  }

  const activePhiVal = overdispersionBypassed
    ? 1.0
    : parsed.overdispersionMethod === 'winsorized_10'
      ? phiWinVal
      : phiRawEffective

  const bandCountsActive: Record<CsmBand, number> = {
    action_998: 0,
    warning_95_998: 0,
    within_95: 0,
    small_sample_exact_only: 0,
  }
  const bandCountsWin: Record<CsmBand, number> = { ...bandCountsActive }
  const bandCountsRaw: Record<CsmBand, number> = { ...bandCountsActive }
  const selfMaskingDeltaSiteIds: string[] = []

  const siteRows: CsmFunnelSiteRow[] = validSites.map((item, idx) => {
    const pI = item.events / item.denominator
    const expectedEvents = item.denominator * pHat
    const expectedNonEvents = item.denominator * (1 - pHat)

    const guardCodes: string[] = []
    const guardReasons: string[] = []
    if (zeroVarianceGuard) {
      guardCodes.push('ZERO_VARIANCE_GUARD')
      guardReasons.push('合并率 p̂ 为 0 或 1（零方差），跳过渐近 z 分数与控制限，仅走 Fisher 精确检验。')
    }
    if (m <= 2) {
      guardCodes.push('SMALL_SITE_POOL_BYPASS')
      guardReasons.push(`有效中心数 m=${m} ≤ 2，跳过过离散缩放（φ 强制为 1.0），仅走 Fisher 精确检验。`)
    }
    if (!zeroVarianceGuard && expectedEvents < SMALL_SAMPLE_MIN_EXPECTED) {
      guardCodes.push('EXPECTED_EVENTS_BELOW_5')
      guardReasons.push(
        `期望事件数 n_i·p̂ = ${expectedEvents.toFixed(2)} < 5，不满足正态近似前提，强制走双侧 Fisher 精确检验。`,
      )
    }
    if (!zeroVarianceGuard && expectedNonEvents < SMALL_SAMPLE_MIN_EXPECTED) {
      guardCodes.push('EXPECTED_NON_EVENTS_BELOW_5')
      guardReasons.push(
        `期望非事件数 n_i·(1-p̂) = ${expectedNonEvents.toFixed(2)} < 5，不满足正态近似前提，强制走双侧 Fisher 精确检验。`,
      )
    }

    const asymptoticEligible = guardCodes.length === 0
    const zRaw = zRawList[idx]
    const zWin = zWinList[idx]
    let zAdjWin: number | null = null
    let zAdjRaw: number | null = null
    let zAdjActive: number | null = null
    if (zRaw !== null) {
      zAdjWin = zRaw / Math.sqrt(phiWinVal)
      zAdjRaw = phiRawVal !== null ? zRaw / Math.sqrt(Math.max(1.0, phiRawVal)) : null
      zAdjActive = zRaw / Math.sqrt(activePhiVal)
    }

    const bandWin = classifyBand(zAdjWin, asymptoticEligible)
    const bandRaw = classifyBand(zAdjRaw, asymptoticEligible)
    const bandActive = classifyBand(zAdjActive, asymptoticEligible)
    const methodDivergence = bandWin !== bandRaw

    bandCountsActive[bandActive] += 1
    bandCountsWin[bandWin] += 1
    bandCountsRaw[bandRaw] += 1
    if (methodDivergence) selfMaskingDeltaSiteIds.push(item.siteId)

    const fisherP = fisherExactTwoSided(item.events, item.denominator, totalEvents, totalDenominator)
    const limits = controlLimitsAt(item.denominator, pHat, activePhiVal, zeroVarianceGuard)

    return {
      siteId: item.siteId,
      siteName: item.siteName,
      events: item.events,
      denominator: item.denominator,
      observedRate: round4(pI),
      expectedEvents: round4(expectedEvents),
      expectedNonEvents: round4(expectedNonEvents),
      zRaw: zRaw === null ? null : round4(zRaw),
      zWinsorized: zWin === null ? null : round4(zWin),
      zAdj: zAdjActive === null ? null : round4(zAdjActive),
      zAdjWinsorized: zAdjWin === null ? null : round4(zAdjWin),
      zAdjRawPhi: zAdjRaw === null ? null : round4(zAdjRaw),
      fisherExactP: round4(fisherP),
      lcl95: limits.lcl95,
      ucl95: limits.ucl95,
      lcl998: limits.lcl998,
      ucl998: limits.ucl998,
      band: bandActive,
      bandLabel: BAND_LABELS[bandActive],
      bandWinsorized: bandWin,
      bandWinsorizedLabel: BAND_LABELS[bandWin],
      bandRawPhi: bandRaw,
      bandRawPhiLabel: BAND_LABELS[bandRaw],
      methodDivergence,
      asymptoticEligible,
      guardCodes,
      guardReasons,
    }
  })

  return {
    schemaVersion: '1.0',
    isSynthetic: true,
    readOnly: true,
    writesStore: false,
    writesCtqPlan: false,
    generatesRiskTickets: false,
    ranksSites: false,
    disclaimer: SYNTHETIC_DISCLAIMER,
    bannerDisclaimer: CSM_FUNNEL_BANNER_DISCLAIMER,
    archiveWatermark: CSM_FUNNEL_ARCHIVE_WATERMARK,
    studyId: parsed.studyId,
    studyTitle: study.studyTitle,
    metric: parsed.metric,
    metricLabel: metricSpec.metricLabel,
    metricDescription: metricSpec.metricDescription,
    unit: 'proportion',
    snapshotAt: CSM_SNAPSHOT_AT,
    inputBatchHash: computeCsmInputBatchHash(parsed.studyId, parsed.metric, metricSpec.unit, metricSpec.sites),
    methodAssumptionStatus: METHOD_ASSUMPTION_STATUS,
    methodAssumptionNote: METHOD_ASSUMPTION_NOTE,
    overdispersionMethod: parsed.overdispersionMethod,
    overdispersionMethodLabel: METHOD_LABELS[parsed.overdispersionMethod],
    availableOverdispersionMethods: [
      { id: 'winsorized_10', label: METHOD_LABELS.winsorized_10, isDefault: true },
      { id: 'raw_pearson', label: METHOD_LABELS.raw_pearson, isDefault: false },
    ],
    formulaSummary: {
      pooledRate: 'p̂ = Σy_i / Σn_i',
      rawZ: 'z_{i,raw} = (p_i - p̂) / sqrt(p̂(1 - p̂) / n_i)',
      phiRaw: 'φ̂_raw = (1 / (m - 1)) Σ z_{i,raw}^2 (m ≥ 2)',
      phiWinsorized: 'φ̂_win = max(1.0, (1 / m) Σ clip(z_{i,raw}, q_10, q_90)^2) (m ≥ 3，线性分位 10%/90%)',
      adjustedZ: 'z_{i,adj} = z_{i,raw} / sqrt(φ̂_active)',
      controlLimits: 'LCL/UCL = clip([0, 1], p̂ ± z_α · sqrt(φ̂_active · p̂(1 - p̂) / n_i))，z_95%=1.96、z_99.8%=3.09',
      fisherExact: '双侧超几何 Fisher 精确检验（中心 i vs 其余合并中心 2×2 表，P(X) ≤ P(y_i) + 1e-12 概率求和）',
      smallSampleGuard: '若 n_i·p̂ < 5 或 n_i·(1 - p̂) < 5 或 m ≤ 2 或 p̂ ∈ {0, 1}，强制进入 small_sample_exact_only',
    },
    parameters: {
      zWarning95: Z_WARNING_95,
      zAction998: Z_ACTION_998,
      winsorTailProportion: WINSOR_TAIL_PROPORTION,
      smallSampleMinExpected: SMALL_SAMPLE_MIN_EXPECTED,
      fisherTolerance: FISHER_TOLERANCE,
    },
    summary: {
      totalInputSites: metricSpec.sites.length,
      validSiteCount: m,
      excludedZeroDenominatorCount: excludedSites.length,
      totalEvents,
      totalDenominator,
      bandCounts: bandCountsActive,
      bandCountsWinsorized: bandCountsWin,
      bandCountsRawPhi: bandCountsRaw,
      selfMaskingDeltaSiteIds,
    },
    validSiteCount: m,
    pooledRate: round4(pHat),
    phiRaw: phiRawVal === null ? null : round4(phiRawVal),
    phiWinsorized: round4(phiWinVal),
    phiWinsorizedUnclamped: phiWinUnclampedVal === null ? null : round4(phiWinUnclampedVal),
    phiClampedToOne,
    activePhi: round4(activePhiVal),
    q10: q10Val === null ? null : round4(q10Val),
    q90: q90Val === null ? null : round4(q90Val),
    overdispersionBypassed,
    overdispersionBypassReason,
    smallSitePoolWarning,
    smallSitePoolWarningMessage,
    zeroVarianceGuard,
    zeroVarianceGuardMessage,
    availableStudies: availableStudiesCatalog(),
    excludedZeroDenominatorSites: excludedSites,
    curves: buildFunnelCurves(
      validSites.map((item) => item.denominator),
      pHat,
      activePhiVal,
      zeroVarianceGuard,
    ),
    sites: siteRows,
  }
}

export function csmFunnelExportFilename(studyId: string, metric: string, format: CsmExportFormat): string {
  const ext = format === 'markdown' ? 'md' : 'json'
  return `rbm-synthetic-csm-funnel-${studyId}-${metric}.${ext}`
}

function fmtNum(value: number | null, digits = 4): string {
  return value === null ? '—' : value.toFixed(digits)
}

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(2)}%`
}

function fmtBool(value: boolean): string {
  return value ? 'true' : 'false'
}

export function renderCsmFunnelMarkdown(document: CsmFunnelResult): string {
  const { summary, formulaSummary: formula, parameters: params } = document
  const { bandCounts, selfMaskingDeltaSiteIds: deltaSites } = summary

  const lines: string[] = [
    `# ${document.archiveWatermark}`,
    '',
    `> ${document.bannerDisclaimer}`,
    `> 口径状态（${document.methodAssumptionStatus}）：${document.methodAssumptionNote}`,
    '',
    '## 1. 批次与统计摘要',
    '',
    `- studyId: ${document.studyId}`,
    `- studyTitle: ${document.studyTitle}`,
    `- metric: ${document.metric}`,
    `- metricLabel: ${document.metricLabel}`,
    `- unit: ${document.unit}`,
    `- snapshotAt: ${document.snapshotAt}`,
    `- inputBatchHash: ${document.inputBatchHash}`,
    `- isSynthetic: ${fmtBool(document.isSynthetic)}`,
    `- readOnly: ${fmtBool(document.readOnly)}`,
    `- writesStore: ${fmtBool(document.writesStore)}`,
    `- writesCtqPlan: ${fmtBool(document.writesCtqPlan)}`,
    `- methodAssumptionStatus: ${document.methodAssumptionStatus}`,
    `- overdispersionMethod: ${document.overdispersionMethod} (${document.overdispersionMethodLabel})`,
    `- validSiteCount (m): ${document.validSiteCount}`,
    `- excludedZeroDenominatorCount: ${summary.excludedZeroDenominatorCount}`,
    `- totalEvents / totalDenominator: ${summary.totalEvents} / ${summary.totalDenominator}`,
    `- pooledRate (p̂): ${fmtNum(document.pooledRate)} (${fmtPct(document.pooledRate)})`,
    `- activePhi (φ̂_active): ${fmtNum(document.activePhi)}`,
    `- phiWinsorized (φ̂_win): ${fmtNum(document.phiWinsorized)}`,
    `- phiRaw (φ̂_raw): ${fmtNum(document.phiRaw)}`,
    `- q10 / q90: ${fmtNum(document.q10)} / ${fmtNum(document.q90)}`,
    `- phiClampedToOne: ${fmtBool(document.phiClampedToOne)}`,
    `- overdispersionBypassed: ${fmtBool(document.overdispersionBypassed)}`,
  ]

  if (document.overdispersionBypassReason) {
    lines.push(`- overdispersionBypassReason: ${document.overdispersionBypassReason}`)
  }
  lines.push(`- smallSitePoolWarning: ${fmtBool(document.smallSitePoolWarning)}`)
  if (document.smallSitePoolWarningMessage) {
    lines.push(`- smallSitePoolWarningMessage: ${document.smallSitePoolWarningMessage}`)
  }
  lines.push(`- zeroVarianceGuard: ${fmtBool(document.zeroVarianceGuard)}`)
  if (document.zeroVarianceGuardMessage) {
    lines.push(`- zeroVarianceGuardMessage: ${document.zeroVarianceGuardMessage}`)
  }

  lines.push(
    `- bandCounts (active): action_998=${bandCounts.action_998}, warning_95_998=${bandCounts.warning_95_998}, within_95=${bandCounts.within_95}, small_sample_exact_only=${bandCounts.small_sample_exact_only}`,
    `- selfMaskingDeltaSiteIds (win vs raw): ${deltaSites.length > 0 ? deltaSites.join(', ') : '无'}`,
    '',
    '## 2. 参数与统计公式说明',
    '',
    `- z_95%: ${params.zWarning95} ｜ z_99.8%: ${params.zAction998} ｜ winsorTailProportion: ${params.winsorTailProportion} ｜ smallSampleMinExpected: ${params.smallSampleMinExpected} ｜ fisherTolerance: ${params.fisherTolerance}`,
    `- pooledRate: ${formula.pooledRate}`,
    `- rawZ: ${formula.rawZ}`,
    `- phiRaw: ${formula.phiRaw}`,
    `- phiWinsorized: ${formula.phiWinsorized}`,
    `- adjustedZ: ${formula.adjustedZ}`,
    `- controlLimits: ${formula.controlLimits}`,
    `- fisherExact: ${formula.fisherExact}`,
    `- smallSampleGuard: ${formula.smallSampleGuard}`,
    '',
    '## 3. 逐中心明细表',
    '',
    '| siteId | y_i / n_i | p_i | n_i·p̂ | z_raw | z_adj(当前) | z_adj(φ̂_win) | z_adj(φ̂_raw) | Fisher 精确 p | 当前分带 | 参照对照(win / raw) | 守卫原因 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )

  for (const row of document.sites) {
    const reasons = row.guardReasons.length > 0 ? row.guardReasons.join('；') : '满足正态近似前提'
    const compare = `${row.bandWinsorized} / ${row.bandRawPhi}`
    lines.push(
      `| ${row.siteId} | ${row.events}/${row.denominator} | ${fmtNum(row.observedRate)} (${fmtPct(row.observedRate)}) | ${row.expectedEvents.toFixed(2)} | ${fmtNum(row.zRaw)} | ${fmtNum(row.zAdj)} | ${fmtNum(row.zAdjWinsorized)} | ${fmtNum(row.zAdjRawPhi)} | ${fmtNum(row.fisherExactP)} | ${row.band} | ${compare} | ${reasons} |`,
    )
  }

  lines.push('', '## 4. 分母为零排除中心（ERR_ZERO_DENOMINATOR）', '')
  if (document.excludedZeroDenominatorSites.length === 0) {
    lines.push('- 无分母为零的排除中心。')
  } else {
    for (const item of document.excludedZeroDenominatorSites) {
      lines.push(
        `- ${item.siteId} (${item.siteName}): ${item.events}/${item.denominator} [${item.errorCode}] ${item.reason}`,
      )
    }
  }

  lines.push(
    '',
    '## 5. 合规与使用边界声明',
    '',
    `- ${document.disclaimer}`,
    '- 漏斗图分带仅反映经样本量与过离散校正后的统计偏离度，不构成中心质量排名、临床合规结论、欺诈判定或自动根因推断。',
    '- 本归档为只读导出产物，未对 RBQM Store 或监测计划文件执行任何写入。',
    '',
  )
  return lines.join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VALID_BANDS = new Set<string>(['action_998', 'warning_95_998', 'within_95', 'small_sample_exact_only'])

export function isCsmFunnelResult(value: unknown): value is CsmFunnelResult {
  if (!isRecord(value)) return false
  if (
    value.isSynthetic !== true
    || value.readOnly !== true
    || value.writesStore !== false
    || value.writesCtqPlan !== false
    || value.unit !== 'proportion'
    || typeof value.studyId !== 'string'
    || !SYNTHETIC_ID_RE.test(value.studyId)
    || typeof value.metric !== 'string'
    || typeof value.inputBatchHash !== 'string'
    || typeof value.pooledRate !== 'number'
    || typeof value.phiWinsorized !== 'number'
    || !Array.isArray(value.sites)
    || !Array.isArray(value.curves)
    || !Array.isArray(value.excludedZeroDenominatorSites)
  ) {
    return false
  }
  return value.sites.every((row) => (
    isRecord(row)
    && typeof row.siteId === 'string'
    && SYNTHETIC_ID_RE.test(row.siteId)
    && typeof row.events === 'number'
    && typeof row.denominator === 'number'
    && typeof row.fisherExactP === 'number'
    && typeof row.band === 'string'
    && VALID_BANDS.has(row.band)
  ))
}
