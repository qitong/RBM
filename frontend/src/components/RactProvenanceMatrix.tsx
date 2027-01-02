import { useState } from 'react'
import { ApiError } from '../api/client'
import { useRactCoverage } from '../api/hooks'
import {
  fetchRactExport, RACT_DEMO_STUDY, RACT_OFFLINE_LABEL,
  type RactCoverageRow, type RactExportFormat, type RactGap,
} from '../rbqm/ractProvenanceStatic'
import './RactProvenanceMatrix.css'

function GapCodes({ codes }: { codes: string[] }) {
  if (!codes.length) return <span className="text-emerald-800">OK</span>
  return <ul className="space-y-1">
    {codes.map(code => <li key={code}><code className="text-xs text-amber-900">{code}</code></li>)}
  </ul>
}

function Evidence({ exists, values }: { exists: boolean; values: string[] }) {
  return <>{exists ? '有' : '缺'}{values.length > 0 && <span className="block text-xs">{values.join('、')}</span>}</>
}

function CoverageTable({ rows, title }: { rows: RactCoverageRow[]; title: string }) {
  return <section className="space-y-2">
    <h3 className="font-semibold">{title}</h3>
    {rows.length === 0 ? <p>当前筛选无记录</p> :
      <div className="ract-table-wrap">
        <table aria-label={title}>
          <thead><tr>{['CtQ / 项目', '风险评估', '监查控制', '周期复核留痕', '覆盖缺口'].map(label =>
            <th key={label} scope="col">{label}</th>,
          )}</tr></thead>
          <tbody>{rows.map(row =>
            <tr key={row.rowId}>
              <th scope="row">{row.ctqId ?? row.rowId}<span className="block font-normal">{row.title}</span></th>
              <td><Evidence exists={row.hasAssessment} values={row.assessmentIds} /></td>
              <td><Evidence exists={row.hasMonitoringControl} values={row.monitoringControlIds} /></td>
              <td><Evidence exists={row.hasPeriodicReviewStamp} values={row.periodicReviewStamps} /></td>
              <td><GapCodes codes={row.coverageGapCodes} /></td>
            </tr>,
          )}</tbody>
        </table>
      </div>}
  </section>
}

function readError(error: unknown) {
  if (error instanceof ApiError) {
    try {
      const detail = JSON.parse(error.body)?.detail
      if (typeof detail?.message === 'string') return detail.message
    } catch {
      // Use the status when the response does not contain a readable API error.
    }
    return `HTTP ${error.status}`
  }
  return '请求未完成'
}

export default function RactProvenanceMatrix() {
  const [study, setStudy] = useState(RACT_DEMO_STUDY)
  const [gap, setGap] = useState<RactGap>('ALL')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const query = useRactCoverage(study, gap)
  const checklist = query.data?.data

  async function download(format: RactExportFormat) {
    if (!query.data) return
    setExporting(true)
    setExportError('')
    try {
      const blob = await fetchRactExport(study, gap, format, query.data.fallbackActive)
      const url = URL.createObjectURL(blob)
      try {
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = `ract-coverage-${study}.${format === 'json' ? 'json' : 'md'}`
        anchor.click()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0)
      }
    } catch (error) {
      setExportError(`导出检查准备清单失败（${readError(error)}）`)
    } finally {
      setExporting(false)
    }
  }

  const coverage = checklist?.rbqmControlCoverage
  return <div className="ract-checklist space-y-6">
    <div className="flex flex-wrap items-center gap-4 ract-actions">
      <label className="flex items-center gap-2">研究
        <select value={study} onChange={event => setStudy(event.target.value)} disabled={exporting}>
          <option value={RACT_DEMO_STUDY}>{RACT_DEMO_STUDY}</option>
        </select>
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={gap === 'ANY'} disabled={exporting}
          onChange={event => { setGap(event.target.checked ? 'ANY' : 'ALL'); setExportError('') }} />
        仅看有缺项行
      </label>
      <button className="btn-secondary" disabled={!checklist || query.isError || exporting}
        onClick={() => void download('json')}>导出 JSON</button>
      <button className="btn-secondary" disabled={!checklist || query.isError || exporting}
        onClick={() => void download('markdown')}>导出 Markdown</button>
      <button className="btn-secondary" disabled={!checklist || query.isError}
        onClick={() => window.print()}>打印</button>
    </div>
    {query.isPending && <p role="status">正在读取合成检查清单…</p>}
    {query.isError && <p role="alert">无法读取检查清单（{readError(query.error)}）</p>}
    {exportError && <p role="alert">{exportError}</p>}
    {checklist && coverage && !query.isError && <>
      <div className="ract-snapshot" role="note">
        <p className="font-semibold">{checklist.disclaimer}</p>
        <p>{checklist.demoThresholdNote}</p>
        <p className="text-sm">
          {checklist.studyId} · 合成快照基准日 {checklist.asOfDate} · {gap === 'ANY' ? '仅缺项' : '全部行'}
          {query.data?.fallbackActive && ` · ${RACT_OFFLINE_LABEL}`}
        </p>
      </div>
      <section className="space-y-4">
        <h2 className="text-h3">RACT → CtQ → 监查控制覆盖</h2>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <p>RBQM 控制覆盖（筛选前）<strong>{coverage.covered}/{coverage.total}
            {coverage.percent === null ? '' : `（${coverage.percent}%）`}</strong></p>
          <p>当前筛选 <strong>{checklist.counts.coverageRows} 行</strong> · {checklist.counts.coverageGapRows} 行有缺项</p>
        </div>
        <CoverageTable title="RBQM · rbqm" rows={checklist.coverageRows.filter(row => row.sourceStore === 'rbqm')} />
        <p className="text-sm">CtQ 生效版本 {checklist.ctqActiveVersionId ?? '无已批准计划'}</p>
        {checklist.ctqActiveVersionId && <CoverageTable title="CtQ 已批计划 · ctq_plan"
          rows={checklist.coverageRows.filter(row => row.sourceStore === 'ctq_plan')} />}
      </section>
      <section className="space-y-3">
        <h2 className="text-h3">Annex 2 非 EDC 数据源溯源</h2>
        <p className="text-sm">当前筛选 <strong>{checklist.counts.provenanceRows} 行</strong> · {checklist.counts.provenanceGapRows} 行有缺项</p>
        {checklist.provenanceRows.length === 0 ? <p>当前筛选无溯源记录</p> :
          <div className="ract-table-wrap">
            <table aria-label="非 EDC 溯源">
              <thead><tr>{['数据源', '源系统', '数据来源', '第三方', '最近对账日', '约定周期（天）', '滞后天数', '周期判定', '溯源缺口'].map(label =>
                <th key={label} scope="col">{label}</th>,
              )}</tr></thead>
              <tbody>{checklist.provenanceRows.map(row =>
                <tr key={row.sourceId}>
                  <th scope="row">{row.sourceId}<span className="block font-normal text-xs">{row.sourceStore}</span></th>
                  <td>{row.sourceSystemName || '—'}</td><td>{row.linkedDataOrigin || '—'}</td>
                  <td>{row.isThirdParty ? '是' : '否'}</td><td>{row.lastReconciledAt ?? '—'}</td>
                  <td>{row.reconciliationFrequencyDays ?? '—'}</td><td>{row.reconciliationLagDays ?? '—'}</td>
                  <td>{row.reconciliationStatusText}</td><td><GapCodes codes={row.provenanceGapCodes} /></td>
                </tr>,
              )}</tbody>
            </table>
          </div>}
      </section>
    </>}
  </div>
}
