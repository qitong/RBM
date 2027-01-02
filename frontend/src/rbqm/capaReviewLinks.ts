import { CAPA_GAP_READINESS_CODES, CAPA_READINESS_CODES } from './capaEvidenceStatic'

export interface CapaFilters {
  studyId: string
  readiness: string | null
  gapFilters: string[]
}

const STUDY_ID = /^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RISK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function parseQuery(search: string, allowed: readonly string[]): URLSearchParams | null {
  if (!search) return new URLSearchParams()
  if (!search.startsWith('?')) return null
  // URLSearchParams silently repairs malformed escapes and skips empty segments.
  try {
    if (search.slice(1).split('&').some((entry) => !entry.includes('='))) return null
    decodeURIComponent(search)
  } catch {
    return null
  }
  const params = new URLSearchParams(search)
  return [...params.keys()].every((key) => allowed.includes(key)) ? params : null
}

export function parseCapaSearch(search: string): CapaFilters | null {
  const params = parseQuery(search, ['studyId', 'readiness', 'gap'])
  if (!params) return null
  const studyId = params.get('studyId')
  const readiness = params.get('readiness')
  const gapFilters = params.getAll('gap')
  if (
    params.getAll('studyId').length > 1
    || (studyId !== null && !STUDY_ID.test(studyId))
    || params.getAll('readiness').length > 1
    || (readiness !== null && (!CAPA_READINESS_CODES.some((code) => code === readiness) || gapFilters.length > 0))
    || new Set(gapFilters).size !== gapFilters.length
    || gapFilters.some((gap) => !CAPA_GAP_READINESS_CODES.some((code) => code === gap))
  ) return null
  return {
    studyId: studyId ?? 'ALL',
    readiness,
    gapFilters: CAPA_GAP_READINESS_CODES.filter((code) => gapFilters.includes(code)),
  }
}

export function capaSearch({ studyId, readiness, gapFilters }: CapaFilters): URLSearchParams {
  const params = new URLSearchParams()
  if (studyId !== 'ALL') params.set('studyId', studyId)
  if (readiness) params.set('readiness', readiness)
  for (const gap of gapFilters) params.append('gap', gap)
  return params
}

export function reviewSearch(studyId: string, subjectId: string): URLSearchParams | null {
  if (!STUDY_ID.test(studyId) || !RISK_ID.test(subjectId)) return null
  return new URLSearchParams({ studyId, subjectId })
}

export function parseReviewSearch(search: string) {
  const params = parseQuery(search, ['studyId', 'subjectId'])
  if (params?.size !== 2) return null
  const studyId = params.get('studyId')
  const subjectId = params.get('subjectId')
  if (!studyId || !subjectId || !reviewSearch(studyId, subjectId)) return null
  return { studyId, subjectId }
}
