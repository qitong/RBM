export function canOpenRisk(risk: { exceedanceCount?: number | null; generatedAt?: string | null }): boolean {
  return typeof risk.exceedanceCount === 'number' && typeof risk.generatedAt === 'string' && risk.generatedAt.length > 0
}

export function unavailableReviewReason(risk: { exceedanceCount?: number | null; generatedAt?: string | null }): string {
  const missing = [
    ...(typeof risk.exceedanceCount === 'number' ? [] : ['越界次数']),
    ...(typeof risk.generatedAt === 'string' && risk.generatedAt.length > 0 ? [] : ['生成时间']),
  ]
  return `不可打开复盘：缺少${missing.join('和')}`
}
