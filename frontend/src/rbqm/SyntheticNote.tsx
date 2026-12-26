import { isStaticFallbackEnabled } from '../api/staticFallback'

export const SYNTHETIC_DISCLAIMER = '合成研究验证数据，非真实临床试验监查证据'

export default function SyntheticNote() {
  const offline = isStaticFallbackEnabled()
  return (
    <p role="note" data-synthetic="true">
      {SYNTHETIC_DISCLAIMER}
      {offline ? ' 离线静态合成回退模式（fallbackActive）。' : ''}
    </p>
  )
}
