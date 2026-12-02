import { useThresholdSources, type ThresholdSourceColumn } from '../thresholdSources/useThresholdSources'

function SourceColumn({ column }: { column: ThresholdSourceColumn }) {
  const present = column.present
    && typeof column.recordId === 'string'
    && typeof column.unit === 'string'
    && typeof column.warningThreshold === 'number'
    && typeof column.actionThreshold === 'number'
  return (
    <article
      aria-label={`来源：${column.sourceLabel}`}
      data-present={present ? 'true' : 'false'}
      data-record-id={present ? column.recordId : undefined}
      data-unit={present ? column.unit : undefined}
      data-warning={present ? String(column.warningThreshold) : undefined}
      data-action={present ? String(column.actionThreshold) : undefined}
      className="border rounded-lg p-3"
      style={{ borderColor: 'var(--color-border)' }}
    >
      <h3 className="text-small font-bold mb-2">来源：{column.sourceLabel}</h3>
      {present ? (
        <p className="text-small">
          {`记录 ${column.recordId} · 单位 ${column.unit} · 预警界限 ${column.warningThreshold} · 行动界限 ${column.actionThreshold}`}
        </p>
      ) : (
        <p className="text-small" data-gap="true">缺口</p>
      )}
    </article>
  )
}

export default function ThresholdSourceCompare({ riskId }: { riskId: string }) {
  const query = useThresholdSources(riskId)
  return (
    <section aria-label="两套阈值只读对照" data-threshold-sources={riskId} className="mt-4">
      <p className="text-small mb-3">没有自动选择。两栏只读并列，不合并，不写回。</p>
      {query.isLoading && <p className="text-small">正在读取两套来源</p>}
      {query.isError && (
        <p className="text-small" data-source-error="true">只读对照没有读到。没有用另一套存储填上。</p>
      )}
      {query.data && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <SourceColumn column={query.data.ctqPlanFile} />
          <SourceColumn column={query.data.rbqmThresholdVersion} />
        </div>
      )}
    </section>
  )
}
