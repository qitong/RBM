import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import RactProvenanceMatrix from '../components/RactProvenanceMatrix'
import snapshot from '../rbqm/ractProvenanceSnapshot.json'

function renderChecklist() {
  return render(<QueryClientProvider client={new QueryClient()}>
    <RactProvenanceMatrix />
  </QueryClientProvider>)
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('shows loading and projects both tables, then fetches the selected gap filter', async () => {
  const mockFetch = vi.fn(async (path: string) => {
    const gap = path.endsWith('gap=ANY') ? 'ANY' : 'ALL'
    return Response.json({ data: snapshot[gap].document, fallbackActive: false })
  })
  vi.stubGlobal('fetch', mockFetch)
  renderChecklist()
  expect(screen.getByRole('status')).toHaveTextContent('正在读取')
  expect(await screen.findByText('CTQ-LAB-SYN')).toBeInTheDocument()
  expect(screen.getByText('无已批准计划', { exact: false })).toBeInTheDocument()
  expect(screen.getByRole('note')).toHaveTextContent('按各数据流约定的 reconciliationFrequencyDays 判定对账超期')
  expect(screen.getByText('SYN-SRC-LAB-01')).toBeInTheDocument()
  expect(screen.getByText('约定周期（天）')).toBeInTheDocument()
  expect(screen.getByText('对账滞后 14 天，超过该流约定周期 7 天')).toBeInTheDocument()
  expect(screen.getByText('对账滞后 14 天，未超过该流约定周期 30 天')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('checkbox', { name: '仅看有缺项行' }))
  expect(await screen.findByText('SYN-SRC-ECOA-01')).toBeInTheDocument()
  expect(screen.queryByText('SYN-SRC-LAB-01')).not.toBeInTheDocument()
  expect(screen.getByText('CTQ-LAB-SYN')).toBeInTheDocument()
  expect(mockFetch).toHaveBeenLastCalledWith(
    expect.stringContaining('studyId=SYN-STUDY-001&gap=ANY'), expect.anything(),
  )
})

it('shows a rejected fetch and disables exports when static fallback is off', async () => {
  vi.stubEnv('VITE_RBQM_STATIC_FALLBACK', 'false')
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network unavailable')))
  renderChecklist()
  expect(await screen.findByRole('alert')).toHaveTextContent('无法读取检查清单（请求未完成）')
  expect(screen.getByRole('button', { name: '导出 JSON' })).toBeDisabled()
  expect(screen.getByRole('button', { name: '导出 Markdown' })).toBeDisabled()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
})

it('keeps a CtQ file error visible when offline fallback is enabled', async () => {
  vi.stubEnv('VITE_RBQM_STATIC_FALLBACK', 'true')
  vi.stubGlobal('fetch', vi.fn(async () =>
    Response.json({ detail: { message: 'CtQ 监查计划文件无法读取。' } }, { status: 503 }),
  ))
  renderChecklist()
  expect(await screen.findByRole('alert')).toHaveTextContent('CtQ 监查计划文件无法读取')
  expect(screen.getByRole('button', { name: '导出 JSON' })).toBeDisabled()
})

it('uses the labeled offline snapshot on a static-host 404', async () => {
  vi.stubEnv('VITE_RBQM_STATIC_FALLBACK', 'true')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html><html></html>', {
    status: 404, headers: { 'Content-Type': 'text/html' },
  })))
  renderChecklist()
  expect(await screen.findByRole('note')).toHaveTextContent('离线静态合成快照')
  expect(screen.getByRole('button', { name: '导出 Markdown' })).toBeEnabled()
})

it('handles an empty result and downloads the current server filter', async () => {
  const mockFetch = vi.fn(async (path: string) => {
    if (path.includes('/export?')) {
      return new Response('# Checklist', { headers: { 'Content-Type': 'text/markdown' } })
    }
    const data = {
      ...snapshot.ANY.document, coverageRows: [], provenanceRows: [],
      counts: { coverageRows: 0, coverageGapRows: 0, provenanceRows: 0, provenanceGapRows: 0 },
    }
    return Response.json({ data, fallbackActive: false })
  })
  vi.stubGlobal('fetch', mockFetch)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:test')
    static revokeObjectURL = vi.fn()
  })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  renderChecklist()
  expect(await screen.findByText('当前筛选无溯源记录')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: '仅看有缺项行' }))
  const download = screen.getByRole('button', { name: '导出 Markdown' })
  await waitFor(() => expect(download).toBeEnabled())
  fireEvent.click(download)
  await waitFor(() => expect(click).toHaveBeenCalledOnce())
  expect(mockFetch).toHaveBeenLastCalledWith(
    expect.stringContaining('/export?studyId=SYN-STUDY-001&gap=ANY&format=markdown'), expect.anything(),
  )
})
