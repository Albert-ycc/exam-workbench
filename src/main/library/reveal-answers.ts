// 拆题前把答案显示出来：试卷页替用户勾上「显示全部答案和解析」，组卷中心逐题点开，单题页等页面脚本填好答案。
// 拿不到答案（未登录、没有权限、页面改版）也照常拆题，只是这些题不带答案。页面侧的判断见 extract-script.ts 的 answerStateInPage。
import type { AnswerState } from './extract-script'

export const REVEAL = {
  pollMs: 300,
  firstMs: 8_000, // 勾上后迟迟没有一道答案出现，按拿不到答案处理
  idleMs: 3_000, // 答案停止增加这么久，按已加载的拆题
  maxMs: 25_000
}

export type RevealOutcome = 'not-needed' | 'skipped' | 'complete' | 'partial' | 'page-changed'

export interface RevealDeps {
  readState: (click: boolean) => Promise<AnswerState> // 页面跳转中会抛错
  shouldStop: () => boolean // 用户取消入库
  onStop: () => never
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export async function revealAnswers(deps: RevealDeps): Promise<RevealOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = deps.now ?? Date.now
  let state: AnswerState
  try {
    state = await deps.readState(true)
  } catch {
    return 'page-changed'
  }
  if (state.total === 0 || state.filled >= state.total) return 'not-needed'
  // 没点（未登录、没有勾选框）且原本也没勾上：答案不会自己出现，不等。单题页与组卷中心（auto）登录后答案会逐题自己到，要等
  if (!state.clicked && state.toggle !== 'on' && state.toggle !== 'auto') return 'skipped'
  const startedAt = now()
  let lastFilled = state.filled
  let lastChange = startedAt
  while (now() - startedAt < REVEAL.maxMs) {
    if (deps.shouldStop()) deps.onStop()
    await sleep(REVEAL.pollMs)
    if (deps.shouldStop()) deps.onStop()
    try {
      state = await deps.readState(false)
    } catch {
      return 'page-changed'
    }
    if (state.filled >= state.total) return 'complete'
    if (state.filled !== lastFilled) {
      lastFilled = state.filled
      lastChange = now()
    } else if (now() - lastChange > (lastFilled === 0 ? REVEAL.firstMs : REVEAL.idleMs)) break
  }
  return 'partial'
}
