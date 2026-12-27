import { useState } from 'react'
import { ApiError } from '../api/client'
import type { CtqCandidate } from '../api/hooks'
import {
  SYNTHETIC_USDM_DEMO_JSON,
  createUsdmDraft,
  previewUsdmJson,
  type UsdmDraftResponse,
  type UsdmPreviewResponse,
} from './usdmPreview'

const KIND_LABEL: Record<CtqCandidate['kind'], string> = {
  critical_data: '关键数据',
  ctq: 'CtQ',
  kri: 'KRI',
  qtl: 'QTL',
}

function formatUsdmApiError(error: unknown): string {
  if (error instanceof ApiError) {
    try {
      const parsed = JSON.parse(error.body) as { code?: string; message?: string }
      if (parsed.code) return `${parsed.code}：${parsed.message ?? ''}`.trim()
    } catch {
      return error.message
    }
    return error.message
  }
  return error instanceof Error ? error.message : 'USDM 请求失败'
}

export interface CtqUsdmPreviewPanelProps {
  busy: boolean
  onDraftCreated: (draft: UsdmDraftResponse) => void
}

export default function CtqUsdmPreviewPanel({
  busy,
  onDraftCreated,
}: CtqUsdmPreviewPanelProps) {
  const [usdmText, setUsdmText] = useState('')
  const [previewedText, setPreviewedText] = useState<string | null>(null)
  const [preview, setPreview] = useState<UsdmPreviewResponse | null>(null)
  const [localBusy, setLocalBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [statusNote, setStatusNote] = useState<string | null>(null)

  const disabled = busy || localBusy
  const previewFresh = preview !== null && previewedText === usdmText
  const canConvertToDraft = previewFresh && preview.valid && preview.canCreateDraft

  function onChangeText(next: string) {
    setUsdmText(next)
    if (next !== previewedText) {
      setPreview(null)
      setPreviewedText(null)
    }
    setErrorText(null)
    setStatusNote(null)
  }

  function onFillDemo() {
    onChangeText(SYNTHETIC_USDM_DEMO_JSON)
  }

  async function onRunPreview() {
    setErrorText(null)
    setStatusNote(null)
    setPreview(null)
    setPreviewedText(null)
    if (!usdmText.trim()) {
      setErrorText('请先粘贴或填入合成 CDISC USDM v4.0 JSON')
      return
    }
    setLocalBusy(true)
    try {
      const result = await previewUsdmJson(usdmText)
      setPreview(result)
      setPreviewedText(usdmText)
      setStatusNote(
        result.valid
          ? '只读结构化预检通过（approvalStatus: preview_only，对 CtQ 与 RBQM 存储零写回）'
          : `${result.code}：${result.message}`,
      )
    } catch (error) {
      setErrorText(`预检失败：${formatUsdmApiError(error)}`)
    } finally {
      setLocalBusy(false)
    }
  }

  async function onCreateDraft() {
    if (!canConvertToDraft) return
    setErrorText(null)
    setStatusNote(null)
    setLocalBusy(true)
    try {
      const draft = await createUsdmDraft(usdmText)
      onDraftCreated(draft)
      setStatusNote(`已显式转入未批准草稿 ${draft.draftId}（approvalStatus: unapproved），仍须人工审批生效`)
    } catch (error) {
      setErrorText(`转草稿失败：${formatUsdmApiError(error)}`)
    } finally {
      setLocalBusy(false)
    }
  }

  return (
    <section
      aria-label="合成 USDM JSON 最小子集预检（实验性）"
      data-usdm-preview-panel="true"
      className="border rounded-lg p-4 flex flex-col gap-4"
      style={{ borderColor: 'var(--color-border)' }}
    >
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-h3">合成 USDM JSON 最小子集预检（实验性）</h3>
          <span
            className="text-small border rounded px-2 py-0.5"
            style={{ borderColor: 'var(--color-border)' }}
            data-usdm-experimental-badge="true"
          >
            实验性原型 · 仅 SYN-* 合成数据
          </span>
        </div>
        <p className="text-small" data-usdm-prototype-notice="true">
          USDM v4.0 最小对齐子集实验性原型，非完整 CDISC CORE 认证；只读预检对 CtQ 与 RBQM 存储零写回，零 LLM 调用、零自动阈值推导、零自动批准。
        </p>
      </div>

      <label className="flex flex-col gap-2 text-body">
        合成 USDM v4.0 JSON（最小子集）
        <textarea
          aria-label="合成 USDM JSON"
          data-testid="usdm-json-input"
          className="border rounded-lg p-3 min-h-48 text-small font-mono"
          style={{ borderColor: 'var(--color-border)' }}
          value={usdmText}
          onChange={(event) => onChangeText(event.target.value)}
        />
      </label>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className="btn-secondary"
          data-testid="usdm-fill-demo"
          disabled={disabled}
          onClick={onFillDemo}
        >
          填入合成 USDM 示例（SYN-STUDY-001）
        </button>
        <button
          type="button"
          className="btn-primary"
          data-testid="usdm-run-preview"
          disabled={disabled}
          onClick={onRunPreview}
        >
          只读结构化预检
        </button>
        <button
          type="button"
          className="btn-secondary"
          data-testid="usdm-create-draft"
          disabled={disabled || !canConvertToDraft}
          onClick={onCreateDraft}
        >
          显式转入未批准草稿
        </button>
      </div>

      {errorText && (
        <div
          role="alert"
          data-usdm-status="error"
          className="border rounded-lg p-3 text-body"
          style={{ borderColor: 'var(--color-border)' }}
        >
          {errorText}
        </div>
      )}

      {statusNote && !errorText && (
        <p role="status" data-usdm-note="true" className="text-small">
          {statusNote}
        </p>
      )}

      {previewFresh && preview && (
        <div
          data-usdm-preview-result="true"
          data-usdm-code={preview.code}
          data-usdm-approval-status={preview.approvalStatus}
          className="border rounded-lg p-4 flex flex-col gap-4"
          style={{ borderColor: 'var(--color-border)' }}
        >
          <div className="flex flex-col gap-1">
            <p className="text-body font-medium">
              研究 {preview.studyCode} · {preview.studyTitle} · USDM v{preview.usdmVersion} · 状态 {preview.approvalStatus}
            </p>
            <p className="text-small" data-usdm-source-hash={preview.sourceHash}>
              来源哈希 {preview.sourceHash}
            </p>
            <p className="text-small" data-usdm-disclaimer="true">
              {preview.prototypeDisclaimer}
            </p>
            <p className="text-small">
              映射候选 {preview.summary.totalCandidates} 条（关键数据 {preview.summary.criticalDataCount} · CtQ{' '}
              {preview.summary.ctqCount} · KRI {preview.summary.kriCount} · QTL {preview.summary.qtlCount}）· 未映射字段{' '}
              {preview.summary.unmappedFieldCount} 项 · 只读零写回（writesBack=false）
            </p>
          </div>

          {!preview.valid && (
            <div
              role="alert"
              data-usdm-status="no-candidates"
              className="border rounded p-3 text-body"
              style={{ borderColor: 'var(--color-border)' }}
            >
              {preview.code}：{preview.message}
            </div>
          )}

          {preview.mappedCandidates.length > 0 && (
            <div className="flex flex-col gap-2">
              <h4 className="text-body font-medium">映射候选（仅预检，未批准）</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-small">
                  <thead>
                    <tr className="border-b" style={{ borderColor: 'var(--color-border)' }}>
                      <th className="py-1 pr-3">编号</th>
                      <th className="py-1 pr-3">类型</th>
                      <th className="py-1 pr-3">名称与摘录</th>
                      <th className="py-1 pr-3">RBM 类别</th>
                      <th className="py-1 pr-3">关联</th>
                      <th className="py-1">建议阈值（非生效）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.mappedCandidates.map((candidate) => (
                      <tr
                        key={candidate.id}
                        data-usdm-candidate={candidate.id}
                        className="border-b"
                        style={{ borderColor: 'var(--color-border)' }}
                      >
                        <td className="py-1.5 pr-3">{candidate.id}</td>
                        <td className="py-1.5 pr-3">{KIND_LABEL[candidate.kind]}</td>
                        <td className="py-1.5 pr-3">
                          <div>{candidate.title}</div>
                          {candidate.metric && (
                            <div className="opacity-80" data-usdm-candidate-metric={candidate.metric}>
                              指标标识：{candidate.metric}
                            </div>
                          )}
                          <div className="opacity-80">{candidate.quote}</div>
                        </td>
                        <td className="py-1.5 pr-3">{candidate.rbmCategoryId ?? '—'}</td>
                        <td className="py-1.5 pr-3">
                          {candidate.linkedProcess
                            ? candidate.linkedProcess
                            : candidate.linkedCd && candidate.linkedCd.length > 0
                              ? candidate.linkedCd.join(', ')
                              : '—'}
                        </td>
                        <td className="py-1.5">
                          {candidate.suggestedWarning != null || candidate.suggestedAction != null
                            ? `${candidate.suggestedWarning ?? '—'} / ${candidate.suggestedAction ?? '—'} ${candidate.unit ?? ''}`.trim()
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2" data-usdm-unmapped-section="true">
            <h4 className="text-body font-medium">
              未映射但合法的 USDM 字段（unmappedFields · {preview.unmappedFields.length} 项）
            </h4>
            {preview.unmappedFields.length === 0 ? (
              <p className="text-small">无未映射顶层或 study 字段</p>
            ) : (
              <ul className="flex flex-col gap-1 text-small">
                {preview.unmappedFields.map((item) => (
                  <li key={item.path} data-usdm-unmapped-field={item.path}>
                    <code>{item.path}</code>（{item.valueType}
                    {item.itemCount !== null ? ` · ${item.itemCount} 项` : ''}）— {item.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
