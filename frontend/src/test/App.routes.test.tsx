import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DataSourceProvider } from '../context/DataSourceContext'
import App from '../App'
import { isAuditReviewRootSearch } from '../thresholdSources/thresholdSourceAudit'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <DataSourceProvider>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </DataSourceProvider>
    </QueryClientProvider>,
  )
}

describe('App routes', () => {
  it('renders dashboard at /dashboard', () => {
    renderAt('/dashboard')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('全局风险大屏')
  })

  it('renders alerts at /alerts', () => {
    renderAt('/alerts')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('预警跟踪与闭环')
  })

  it('renders thresholds at /thresholds', () => {
    renderAt('/thresholds')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('预警阈值配置')
  })

  it('renders correlation page at /correlation', () => {
    renderAt('/correlation')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('PD \u00D7 Query \u76F8\u5173\u6027')
  })

  it('renders investigators page at /investigators', () => {
    renderAt('/investigators')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('\u7814\u7A76\u8005\u753B\u50CF')
  })

  it('renders forecast page at /forecast/:siteId', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    renderAt('/forecast/101')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('\u98CE\u9669\u9884\u6D4B')
  })

  it('renders CAPA page at /capa', () => {
    renderAt('/capa')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('CAPA \u6548\u7387\u5206\u6790')
  })

  it('renders the review pack at /review', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    renderAt('/review')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('监查复盘')
  })

  it('renders the review pack at /reviews', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    renderAt('/reviews')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('监查复盘')
  })

  it('renders the resource optimizer demo at /resource-optimizer', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    renderAt('/resource-optimizer')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('资源约束阈值寻优')
  })

  it('matches only explicit auditReview root queries in isAuditReviewRootSearch', () => {
    expect(isAuditReviewRootSearch('?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')).toBe(true)
    expect(isAuditReviewRootSearch('?auditReview=2&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')).toBe(true)
    expect(isAuditReviewRootSearch('?auditReview=')).toBe(true)
    expect(isAuditReviewRootSearch('?%61uditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')).toBe(true)

    expect(isAuditReviewRootSearch('')).toBe(false)
    expect(isAuditReviewRootSearch('?')).toBe(false)
    expect(isAuditReviewRootSearch('?=')).toBe(false)
    expect(isAuditReviewRootSearch('?utm_source=github&ref=readme')).toBe(false)
    expect(isAuditReviewRootSearch('?foo=bar')).toBe(false)
    expect(isAuditReviewRootSearch('?studyId=SYN-STUDY-001')).toBe(false)
    expect(isAuditReviewRootSearch('?studyId=SYN-STUDY-001&configVersion=v2')).toBe(false)
    expect(isAuditReviewRootSearch('?studyCode=SYN-STUDY-001&versionId=MP-0001')).toBe(false)
    expect(isAuditReviewRootSearch('?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')).toBe(false)
  })

  it.each([
    ['bare root', '/'],
    ['tracking params', '/?utm_source=github&ref=readme'],
    ['unknown params', '/?foo=bar'],
    ['empty assignment', '/?='],
    ['generic studyId only', '/?studyId=SYN-STUDY-001'],
    ['cross-view RBQM trace params', '/?studyId=SYN-STUDY-001&configVersion=v2'],
    ['cross-view CtQ trace params', '/?studyCode=SYN-STUDY-001&versionId=MP-0001'],
    ['cross-view CAPA params', '/?studyId=SYN-STUDY-001&readiness=close_allowed'],
    ['diffCategory without auditReview marker', '/?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY'],
  ])('redirects %s to /dashboard without misrouting into audit review', (_label, path) => {
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    renderAt(path)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('全局风险大屏')
    expect(screen.queryByRole('region', { name: '跨源阈值续审链接' })).toBeNull()
    expect(screen.queryByRole('region', { name: '跨源阈值只读核对清单' })).toBeNull()
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/audit-checklist'))).toBe(false)
  })

  it('dispatches valid auditReview root deep links to the cross-source audit review page', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    renderAt('/?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('跨源阈值续审清单')
    expect(screen.getByRole('status')).toHaveTextContent('正在核对清单链接中的来源版本')
  })

  it.each([
    ['invalid auditReview value', '/?auditReview=2&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY', 'INVALID_AUDIT_REVIEW_QUERY'],
    ['empty auditReview value', '/?auditReview=', 'INVALID_AUDIT_REVIEW_QUERY'],
    ['percent-encoded auditReview key', '/?%61uditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY', 'INVALID_AUDIT_REVIEW_QUERY'],
    ['extra unknown parameter alongside auditReview', '/?auditReview=1&studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY&extra=1', 'UNKNOWN_AUDIT_REVIEW_PARAM'],
    ['incomplete auditReview query', '/?auditReview=1&studyId=SYN-STUDY-001', 'INCOMPLETE_AUDIT_REVIEW_QUERY'],
  ])('keeps %s fail-closed on audit review instead of redirecting to dashboard', (_label, path, code) => {
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    renderAt(path)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('跨源阈值续审清单')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(code)
    expect(alert).toHaveTextContent('没有改用默认研究')
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/audit-checklist'))).toBe(false)
  })
})
