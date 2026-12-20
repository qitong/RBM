import { useRef, useState } from 'react'
import { Download, Table2 } from 'lucide-react'
import { ApiError } from '../api/client'
import { useBudgetBrief } from '../api/hooks'
import {
  NON_CLINICAL_DISCLAIMER,
  budgetBriefFilename,
  fetchBudgetBriefMarkdown,
  type BudgetBrief,
} from '../rbqm/budgetBriefStatic'
import { SYNTHETIC_OPTIMIZER_STUDY_ID } from '../rbqm/resourceOptimizerStatic'

const PRESET_QUERY = `studyId=${SYNTHETIC_OPTIMIZER_STUDY_ID}`

function signed(value: number): string {
  return value >= 0 ? `+${value}` : String(value)
}

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.body) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      const code = parsed.code ? `${parsed.code}：` : ''
      return `${code}${parsed.message ?? '跨预算简报请求已拒绝。'}`
    } catch {
      return error.body
    }
  }
  return error instanceof Error ? error.message : '跨预算简报请求失败。'
}

function downloadText(filename: string, content: string, type: string) {
  if (typeof URL.createObjectURL !== 'function') return
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

export default function BudgetBriefPanel() {
  const [query, setQuery] = useState(PRESET_QUERY)
  const [minBudget, setMinBudget] = useState('24')
  const [maxBudget, setMaxBudget] = useState('30')
  const [step, setStep] = useState('1')
  const [exportStatus, setExportStatus] = useState('')
  const [exportError, setExportError] = useState('')
  const [exportingMarkdown, setExportingMarkdown] = useState(false)
  const exportRequestToken = useRef(0)
  const briefQuery = useBudgetBrief(query)
  const data = briefQuery.data?.data

  const clearExportFeedback = () => {
    setExportStatus('')
    setExportError('')
  }

  const changeQuery = (nextQuery: string) => {
    clearExportFeedback()
    if (nextQuery !== query) {
      exportRequestToken.current += 1
      setExportingMarkdown(false)
    }
    setQuery(nextQuery)
  }

  const applyRange = () => {
    changeQuery(`studyId=${SYNTHETIC_OPTIMIZER_STUDY_ID}&minBudget=${minBudget}&maxBudget=${maxBudget}&step=${step}`)
  }

  const exportJson = () => {
    if (!data) return
    setExportError('')
    setExportStatus('已生成 JSON 简报')
    downloadText(
      budgetBriefFilename(data.studyId).replace(/\.md$/, '.json'),
      JSON.stringify(data, null, 2),
      'application/json',
    )
  }

  const exportMarkdown = async () => {
    if (!data || exportingMarkdown) return
    const requestToken = ++exportRequestToken.current
    setExportingMarkdown(true)
    setExportStatus('')
    try {
      const markdown = await fetchBudgetBriefMarkdown(query, data)
      if (requestToken !== exportRequestToken.current) return
      setExportError('')
      setExportStatus('已生成 Markdown 简报')
      downloadText(budgetBriefFilename(data.studyId), markdown, 'text/markdown')
    } catch (error) {
      if (requestToken !== exportRequestToken.current) return
      setExportStatus('')
      setExportError(
        `无法下载跨预算简报 Markdown：${errorText(error)}。未生成文件，默认模式下未静默回退离线来源。`,
      )
    } finally {
      if (requestToken === exportRequestToken.current) setExportingMarkdown(false)
    }
  }

  return (
    <section
      aria-label="跨预算档位对照"
      data-testid="budget-brief-panel"
      className="rounded-2xl p-6 bg-white border border-gray-200/80 shadow-xs space-y-4"
    >
      <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Table2 size={18} className="text-emerald-600" />
            <h2 className="text-lg font-semibold text-gray-900">跨预算档位对照</h2>
          </div>
          <p className="text-sm font-semibold text-amber-950 mt-2">{NON_CLINICAL_DISCLAIMER}</p>
          <p className="text-xs text-gray-600 mt-1 leading-relaxed">
            每一档调用既有单预算寻优。表中给出相邻档位的加权风险覆盖增益，以及局部搜索相对 6×3 精确穷举的差距。低于保底硬约束的档位标记为预算不可行。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="px-3 py-1.5 rounded-full border border-gray-200 text-xs font-medium text-gray-700 cursor-pointer"
            onClick={() => {
              changeQuery(PRESET_QUERY)
            }}
          >
            预设档位
          </button>
          <button
            type="button"
            data-testid="budget-brief-export-json"
            disabled={!data}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border border-gray-200 text-xs font-medium text-gray-700 disabled:opacity-40 cursor-pointer"
            onClick={exportJson}
          >
            <Download size={13} />
            导出 JSON
          </button>
          <button
            type="button"
            data-testid="budget-brief-export-markdown"
            disabled={!data || exportingMarkdown}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full border border-gray-200 text-xs font-medium text-gray-700 disabled:opacity-40 cursor-pointer"
            onClick={() => {
              void exportMarkdown()
            }}
          >
            <Download size={13} />
            导出 Markdown
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-gray-700">
          下限
          <input
            aria-label="预算区间下限"
            value={minBudget}
            onChange={(event) => setMinBudget(event.target.value)}
            className="mt-1 block w-24 px-3 py-1.5 rounded-lg border border-gray-300 font-mono text-sm"
          />
        </label>
        <label className="text-xs text-gray-700">
          上限
          <input
            aria-label="预算区间上限"
            value={maxBudget}
            onChange={(event) => setMaxBudget(event.target.value)}
            className="mt-1 block w-24 px-3 py-1.5 rounded-lg border border-gray-300 font-mono text-sm"
          />
        </label>
        <label className="text-xs text-gray-700">
          步长
          <input
            aria-label="预算区间步长"
            value={step}
            onChange={(event) => setStep(event.target.value)}
            className="mt-1 block w-20 px-3 py-1.5 rounded-lg border border-gray-300 font-mono text-sm"
          />
        </label>
        <button
          type="button"
          className="px-3 py-1.5 rounded-full bg-emerald-600 text-white text-xs font-semibold cursor-pointer"
          onClick={applyRange}
        >
          生成区间阶梯
        </button>
      </div>

      {exportStatus && (
        <p data-testid="budget-brief-export-status" className="text-xs font-medium text-emerald-800">
          {exportStatus}
        </p>
      )}

      {exportError && (
        <div
          role="alert"
          data-testid="budget-brief-export-error"
          className="rounded-xl p-4 bg-red-50 border border-red-300 text-sm text-red-950 space-y-2"
        >
          <p>{exportError}</p>
          <button
            type="button"
            data-testid="budget-brief-export-retry"
            disabled={!data || exportingMarkdown}
            className="px-3 py-1.5 rounded-full border border-red-300 text-xs font-medium text-red-950 disabled:opacity-40 cursor-pointer"
            onClick={() => {
              void exportMarkdown()
            }}
          >
            重试导出 Markdown
          </button>
        </div>
      )}

      {briefQuery.isLoading && (
        <p className="text-sm text-gray-600">正在汇总跨预算档位…</p>
      )}

      {briefQuery.isError && (
        <div
          role="alert"
          data-testid="budget-brief-error"
          className="rounded-xl p-4 bg-red-50 border border-red-300 text-sm text-red-950"
        >
          <p>{errorText(briefQuery.error)}</p>
          <p className="text-xs mt-1">默认模式下未静默回退，也未把不可行档位写成可行解。</p>
        </div>
      )}

      {data && <BriefTable brief={data} />}
    </section>
  )
}

function BriefTable({ brief }: { brief: BudgetBrief }) {
  return (
    <div className="overflow-x-auto" data-testid="budget-brief-table">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-500">
            <th className="py-2 pr-3 font-medium whitespace-nowrap">预算条数</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">可行性</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">贪婪得分</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">局部搜索得分</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">精确穷举得分</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">精确差距</th>
            <th className="py-2 pr-3 font-medium whitespace-nowrap">相邻增益</th>
            <th className="py-2 font-medium">冲突硬约束</th>
          </tr>
        </thead>
        <tbody>
          {brief.tiers.map((tier) => (
            <tr key={tier.maxSignals} data-testid={`budget-tier-${tier.maxSignals}`} className="border-t border-gray-100">
              <td className="py-2 pr-3 font-mono whitespace-nowrap">{tier.maxSignals}</td>
              <td className="py-2 pr-3 whitespace-nowrap">{tier.statusLabel}</td>
              <td className="py-2 pr-3 font-mono whitespace-nowrap">{tier.greedyScore ?? '—'}</td>
              <td className="py-2 pr-3 font-mono whitespace-nowrap">{tier.localSearchScore ?? '—'}</td>
              <td className="py-2 pr-3 font-mono whitespace-nowrap">{tier.exactScore ?? '—'}</td>
              <td className="py-2 pr-3 font-mono whitespace-nowrap">{tier.exactGap ? tier.exactGap.localSearchGapToExact ?? '—' : '—'}</td>
              <td className="py-2 pr-3 font-mono whitespace-nowrap">
                {tier.adjacentGain
                  ? `${signed(tier.adjacentGain.localSearchCoverageDelta)} 分 / +${tier.adjacentGain.addedSignals} 条`
                  : '—'}
              </td>
              <td className="py-2 text-xs text-gray-700">
                {tier.conflictingHardConstraints
                  ? tier.conflictingHardConstraints.map((item) => item.name).join('、')
                  : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
