import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ResourceOptimizer from '../components/ResourceOptimizer'
import {
  evaluateBudgetBriefStatic,
  parseBudgetBriefQuery,
  renderBudgetBriefMarkdown,
} from '../rbqm/budgetBriefStatic'
import {
  OPTIMIZER_BANNER_DISCLAIMER,
  evaluateResourceOptimizerStatic,
} from '../rbqm/resourceOptimizerStatic'

function envelopeResponse(studyId: string | null, maxSignals: string | null) {
  try {
    const data = evaluateResourceOptimizerStatic(studyId, maxSignals)
    return new Response(
      JSON.stringify({
        ok: true,
        dataSourceMode: 'synthetic',
        isSynthetic: true,
        disclaimer: '合成研究验证数据，非真实临床试验监查证据',
        configVersion: 'v1',
        inputBatchHash: 'syn-seed-42',
        fallbackActive: false,
        data,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  } catch (err) {
    const bodyText = err instanceof Error && 'body' in err ? String((err as { body: string }).body) : '{"ok":false}'
    return new Response(bodyText, {
      status: 422,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

function renderOptimizer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ResourceOptimizer />
    </QueryClientProvider>,
  )
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
}

function isMarkdownBriefRequest(input: RequestInfo | URL): boolean {
  const parsed = new URL(requestUrl(input), 'http://localhost')
  return parsed.pathname.endsWith('/budget-brief') && parsed.searchParams.get('format') === 'markdown'
}

function stubDownloads() {
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: () => 'blob:budget-brief' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined })
  }
  const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:budget-brief')
  const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  return { createObjectUrl, revokeObjectUrl, anchorClick }
}

let baselineFetch: typeof fetch

function stubMarkdownFault(mode: '500' | 'network' | '422' | 'ok') {
  if (mode === 'ok') {
    vi.stubGlobal('fetch', baselineFetch)
    return
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (isMarkdownBriefRequest(input)) {
        if (mode === '500') return new Response('Internal Server Error', { status: 500 })
        if (mode === 'network') throw new Error('backend unreachable')
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'INVALID_BUDGET_RANGE',
            message: '跨预算简报 Markdown 请求已拒绝。',
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return baselineFetch(input, init)
    }),
  )
}

describe('ResourceOptimizer executive demo view', () => {
  beforeEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    baselineFetch = vi.fn(async (input: RequestInfo | URL) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const parsed = new URL(raw, 'http://localhost')
        if (parsed.pathname.endsWith('/budget-brief')) {
          const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : ''
          try {
            const requested = parseBudgetBriefQuery(query)
            const data = evaluateBudgetBriefStatic(query)
            if (requested.format === 'markdown') {
              return new Response(renderBudgetBriefMarkdown(data, '2026-12-17T00:00:00Z'), {
                status: 200,
                headers: { 'Content-Type': 'text/markdown' },
              })
            }
            return new Response(
              JSON.stringify({
                ok: true,
                dataSourceMode: 'synthetic',
                isSynthetic: true,
                fallbackActive: false,
                data,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            )
          } catch (err) {
            const bodyText = err instanceof Error && 'body' in err ? String((err as { body: string }).body) : '{"ok":false}'
            return new Response(bodyText, { status: 422, headers: { 'Content-Type': 'application/json' } })
          }
        }
        return envelopeResponse(
          parsed.searchParams.get('studyId'),
          parsed.searchParams.has('maxSignals') ? parsed.searchParams.get('maxSignals') : null,
        )
    })
    vi.stubGlobal('fetch', baselineFetch)
  })

  afterEach(() => {
    delete import.meta.env.VITE_RBQM_STATIC_FALLBACK
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('renders synthetic non-clinical banner, 4-column comparison, B_trap local search jump over greedy, and 6x4 matrix', async () => {
    const { container } = renderOptimizer()

    const banner = screen.getByTestId('optimizer-synthetic-banner')
    expect(banner).toHaveTextContent(OPTIMIZER_BANNER_DISCLAIMER)

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()
    })

    // Never uses man-hours wording anywhere
    expect(container.textContent).toContain('最大可复核信号条数')
    expect(container.textContent).not.toContain('监查人时')

    const baselineCard = screen.getByTestId('method-card-baseline_medium')
    const greedyCard = screen.getByTestId('method-card-greedy')
    const localCard = screen.getByTestId('method-card-local_search')
    const exactCard = screen.getByTestId('method-card-exact_benchmark')

    expect(within(baselineCard).getByText('295')).toBeInTheDocument()
    expect(within(greedyCard).getByText('304')).toBeInTheDocument()
    expect(within(greedyCard).getByText('距精确基准差 20 分')).toBeInTheDocument()
    expect(within(localCard).getByText('推荐权衡方案')).toBeInTheDocument()
    expect(within(localCard).getByText('324')).toBeInTheDocument()
    expect(within(localCard).getByText('+20 分')).toBeInTheDocument()
    expect(within(exactCard).getByText('324')).toBeInTheDocument()
    expect(within(exactCard).getByText(/小规模 6×3（3\^6 = 729 组）合成离散网格穷举仅作方法近似差距核验基准/)).toBeInTheDocument()

    // Improvement path and uncovered risk list
    const pathPanel = screen.getByRole('region', { name: '局部搜索改进路径与推荐理由' })
    expect(pathPanel).toHaveTextContent('1 退 2 进邻域置换')
    expect(pathPanel).toHaveTextContent('EDC 数据录入平均延迟')
    expect(pathPanel).toHaveTextContent('知情同意书逾期重签率')
    expect(pathPanel).toHaveTextContent('入排标准偏离研究级容忍限')

    const matrix = screen.getByTestId('optimizer-indicator-matrix')
    expect(within(matrix).getAllByText('保底硬约束：禁降宽档')).toHaveLength(3)
    expect(within(matrix).getByText('严重不良事件迟报率')).toBeInTheDocument()
    expect(within(matrix).getByText('访视超窗偏离离散度')).toBeInTheDocument()

    const uncovered = screen.getByRole('region', { name: '未覆盖风险清单' })
    expect(uncovered).toHaveTextContent('剩余未覆盖缺口：96 分')
  })

  it('recomputes when switching budgets via presets, slider, and integer input (including tight budget baseline over-limit)', async () => {
    renderOptimizer()
    await waitFor(() => expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument())

    // Switch to tight budget preset (34 signals < 45 baseline signals)
    fireEvent.click(screen.getByRole('button', { name: /紧预算基线超限/ }))
    await waitFor(() => {
      const baselineCard = screen.getByTestId('method-card-baseline_medium')
      expect(within(baselineCard).getByText('超出当前预算（+11 条）')).toBeInTheDocument()
    })
    expect(within(screen.getByTestId('method-card-local_search')).getByText('271')).toBeInTheDocument()

    // Adjust via integer input to ample budget (65 signals)
    const input = screen.getByLabelText('最大可复核信号条数输入')
    fireEvent.change(input, { target: { value: '65' } })
    await waitFor(() => {
      expect(within(screen.getByTestId('method-card-local_search')).getByText('388')).toBeInTheDocument()
    })

    // Adjust via range slider to 52 signals (another trap point where localSearch=341 > greedy=331)
    const slider = screen.getByLabelText('最大可复核信号条数滑块')
    fireEvent.change(slider, { target: { value: '52' } })
    await waitFor(() => {
      expect(within(screen.getByTestId('method-card-local_search')).getByText('341')).toBeInTheDocument()
      expect(within(screen.getByTestId('method-card-greedy')).getByText('331')).toBeInTheDocument()
    })
  })

  it('renders infeasible diagnostic panel below hard-floor minimum without fabricating any recommendation plans', async () => {
    renderOptimizer()
    await waitFor(() => expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /不可行保底阻断/ }))
    await waitFor(() => {
      expect(screen.getByTestId('optimizer-infeasible-panel')).toBeInTheDocument()
    })

    const diag = screen.getByTestId('optimizer-infeasible-panel')
    expect(diag).toHaveTextContent('预算不可行：低于安全与知情同意保底硬约束')
    expect(diag).toHaveTextContent('BUDGET_BELOW_HARD_CONSTRAINTS')
    expect(diag).toHaveTextContent('18 条')
    expect(diag).toHaveTextContent('26 条')
    expect(diag).toHaveTextContent('缺口 8 条')
    expect(within(diag).getAllByText(/保底硬约束：禁降宽档/)).toHaveLength(3)

    // No solution columns or matrix rendered
    expect(screen.queryByTestId('optimizer-four-columns')).not.toBeInTheDocument()
    expect(screen.queryByTestId('optimizer-indicator-matrix')).not.toBeInTheDocument()
    expect(screen.queryByText('推荐权衡方案')).not.toBeInTheDocument()
  })

  it('fails closed in default mode when backend fails (network down, HTTP 500, or HTTP 422) without silent static fallback', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('backend unreachable')))
    renderOptimizer()

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-error-alert')).toBeInTheDocument()
    })
    expect(screen.getByTestId('optimizer-error-alert')).toHaveTextContent('未静默回退至本地静态数据')
    expect(screen.queryByTestId('optimizer-four-columns')).not.toBeInTheDocument()
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
  })

  it('fails closed on HTTP 500 in default mode without silent static fallback', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Internal Server Error', { status: 500 })),
    )
    renderOptimizer()

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-error-alert')).toBeInTheDocument()
    })
    expect(screen.getByTestId('optimizer-error-alert')).toHaveTextContent('HTTP_500')
    expect(screen.queryByTestId('optimizer-four-columns')).not.toBeInTheDocument()
  })

  it('activates explicit read-only static benchmark mode only when VITE_RBQM_STATIC_FALLBACK=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('github pages static environment')))

    renderOptimizer()

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-offline-fallback-badge')).toBeInTheDocument()
    })
    expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()
    expect(within(screen.getByTestId('method-card-local_search')).getByText('324')).toBeInTheDocument()

    // Interactive recalculation still works offline and enforces 422 on invalid input
    fireEvent.click(screen.getByRole('button', { name: /不可行保底阻断/ }))
    await waitFor(() => {
      expect(screen.getByTestId('optimizer-infeasible-panel')).toBeInTheDocument()
    })

    fireEvent.change(screen.getByLabelText('最大可复核信号条数输入'), { target: { value: '-5' } })
    await waitFor(() => {
      expect(screen.getByTestId('optimizer-error-alert')).toHaveTextContent('INVALID_SIGNAL_BUDGET')
    })
  })

  it('shows the preset ladder, an infeasible tier, adjacent gain, and markdown export', async () => {
    renderOptimizer()
    const panel = await screen.findByTestId('budget-brief-panel')
    expect(panel).toHaveTextContent('完全合成商务规划演示，非临床或监管最优，试算不写回任何已绑定阈值')
    expect(await screen.findByTestId('budget-tier-18')).toHaveTextContent('预算不可行')
    expect(screen.getByTestId('budget-tier-18')).toHaveTextContent('严重不良事件迟报率')

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
    fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))

    await waitFor(() => {
      expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
      expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
    })
    const single26 = evaluateResourceOptimizerStatic('SYN-STUDY-OPT-001', 26)
    const single27 = evaluateResourceOptimizerStatic('SYN-STUDY-OPT-001', 27)
    const gain = (single27.localSearch?.weightedCoverage ?? 0) - (single26.localSearch?.weightedCoverage ?? 0)
    expect(screen.getByTestId('budget-tier-27')).toHaveTextContent(`${gain >= 0 ? '+' : ''}${gain} 分`)
    expect(screen.getByTestId('budget-tier-26')).toHaveTextContent(String(single26.localSearch?.gapToExact))

    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
    })

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '40' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '20' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-error')).toHaveTextContent('INVALID_BUDGET_RANGE')
    })
    expect(screen.queryByTestId('budget-brief-table')).not.toBeInTheDocument()
  })

  it('shows a markdown download error and retry after HTTP 500, keeps the loaded brief, then downloads once after retry', async () => {
    const downloads = stubDownloads()
    renderOptimizer()
    await screen.findByTestId('budget-brief-table')

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
    fireEvent.change(screen.getByLabelText('预算区间步长'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await waitFor(() => {
      expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
      expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
    })

    stubMarkdownFault('500')
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    const alert = await screen.findByTestId('budget-brief-export-error')
    expect(alert).toHaveTextContent('无法下载跨预算简报 Markdown')
    expect(alert).toHaveTextContent('未生成文件，默认模式下未静默回退离线来源')
    expect(screen.getByTestId('budget-brief-export-retry')).toBeInTheDocument()
    expect(screen.getByTestId('budget-brief-table')).toBeInTheDocument()
    expect(screen.getByTestId('budget-tier-25')).toHaveTextContent('预算不可行')
    expect(screen.getByLabelText('预算区间下限')).toHaveValue('25')
    expect(screen.getByLabelText('预算区间上限')).toHaveValue('27')
    expect(screen.getByLabelText('预算区间步长')).toHaveValue('1')
    expect(screen.queryByTestId('budget-brief-export-status')).not.toBeInTheDocument()
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(downloads.anchorClick).not.toHaveBeenCalled()

    stubMarkdownFault('ok')
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
    })
    expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
    expect(downloads.anchorClick).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('budget-tier-27')).toBeInTheDocument()
  })

  it('keeps the retry entry and loaded brief when markdown download stays failed on network error or HTTP 422', async () => {
    const downloads = stubDownloads()
    renderOptimizer()
    await screen.findByTestId('budget-brief-table')
    expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()

    stubMarkdownFault('network')
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    expect(await screen.findByTestId('budget-brief-export-error')).toHaveTextContent('backend unreachable')
    expect(screen.getByTestId('budget-brief-table')).toBeInTheDocument()
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-error')).toHaveTextContent('backend unreachable')
    })
    expect(screen.getByTestId('budget-brief-export-retry')).toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(downloads.anchorClick).not.toHaveBeenCalled()

    stubMarkdownFault('422')
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-error')).toHaveTextContent('INVALID_BUDGET_RANGE')
    })
    expect(screen.getByTestId('budget-brief-export-error')).toHaveTextContent('未生成文件，默认模式下未静默回退离线来源')
    expect(screen.getByTestId('budget-brief-table')).toBeInTheDocument()
    expect(screen.queryByTestId('budget-brief-export-status')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(screen.getByTestId('optimizer-four-columns')).toBeInTheDocument()
  })

  it('discards an old range download failure and lets the new range report and retry its own failure', async () => {
    const downloads = stubDownloads()
    renderOptimizer()
    await screen.findByTestId('budget-brief-table')

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await screen.findByTestId('budget-tier-27')

    let resolveOld!: (response: Response) => void
    const oldResponse = new Promise<Response>((resolve) => { resolveOld = resolve })
    let resolveNew!: (response: Response) => void
    const newResponse = new Promise<Response>((resolve) => { resolveNew = resolve })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (!isMarkdownBriefRequest(input)) return baselineFetch(input, init)
      const requested = new URL(requestUrl(input), 'http://localhost')
      if (requested.searchParams.get('minBudget') === '25') return oldResponse
      return newResponse
    }))
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '28' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '30' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await screen.findByTestId('budget-tier-30')
    expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    expect(screen.getByTestId('budget-brief-export-markdown')).toBeDisabled()

    await act(async () => { resolveOld(new Response('Internal Server Error', { status: 500 })) })
    expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('budget-brief-export-retry')).not.toBeInTheDocument()
    expect(screen.getByTestId('budget-brief-export-markdown')).toBeDisabled()
    expect(downloads.anchorClick).not.toHaveBeenCalled()

    await act(async () => { resolveNew(new Response('Internal Server Error', { status: 500 })) })
    expect(await screen.findByTestId('budget-brief-export-error')).toHaveTextContent('Internal Server Error')
    expect(screen.getByTestId('budget-brief-export-retry')).toBeInTheDocument()
    expect(screen.getByTestId('budget-tier-30')).toBeInTheDocument()
    expect(screen.queryByTestId('optimizer-offline-fallback-badge')).not.toBeInTheDocument()

    stubMarkdownFault('ok')
    fireEvent.click(screen.getByTestId('budget-brief-export-retry'))
    await waitFor(() => expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报'))
    expect(downloads.anchorClick).toHaveBeenCalledTimes(1)
    expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('budget-tier-30')).toBeInTheDocument()
  })

  it('does not download an old range markdown result after returning to presets', async () => {
    const downloads = stubDownloads()
    renderOptimizer()
    await screen.findByTestId('budget-brief-table')

    fireEvent.change(screen.getByLabelText('预算区间下限'), { target: { value: '25' } })
    fireEvent.change(screen.getByLabelText('预算区间上限'), { target: { value: '27' } })
    fireEvent.click(screen.getByRole('button', { name: '生成区间阶梯' }))
    await screen.findByTestId('budget-tier-27')

    let resolveOld!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (isMarkdownBriefRequest(input)) return new Promise<Response>((resolve) => { resolveOld = resolve })
      return baselineFetch(input, init)
    }))
    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    fireEvent.click(screen.getByRole('button', { name: '预设档位' }))
    await screen.findByTestId('budget-tier-18')

    await act(async () => { resolveOld(new Response('# old range markdown', { status: 200 })) })
    expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
    expect(screen.queryByTestId('budget-brief-export-status')).not.toBeInTheDocument()
    expect(downloads.anchorClick).not.toHaveBeenCalled()
    expect(downloads.createObjectUrl).not.toHaveBeenCalled()
    expect(screen.getByTestId('budget-brief-export-markdown')).toBeEnabled()
  })

  it('keeps explicit offline markdown export when VITE_RBQM_STATIC_FALLBACK=1', async () => {
    import.meta.env.VITE_RBQM_STATIC_FALLBACK = '1'
    const downloads = stubDownloads()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('github pages static environment')))
    renderOptimizer()

    await waitFor(() => {
      expect(screen.getByTestId('optimizer-offline-fallback-badge')).toBeInTheDocument()
    })
    expect(await screen.findByTestId('budget-brief-table')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('budget-brief-export-markdown'))
    await waitFor(() => {
      expect(screen.getByTestId('budget-brief-export-status')).toHaveTextContent('已生成 Markdown 简报')
    })
    expect(screen.queryByTestId('budget-brief-export-error')).not.toBeInTheDocument()
    expect(downloads.createObjectUrl).toHaveBeenCalledTimes(1)
  })
})
