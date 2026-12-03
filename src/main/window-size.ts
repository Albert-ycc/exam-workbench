// 主窗口尺寸：按主屏工作区（已扣除任务栏）计算，纯函数便于单测。
export const WINDOW_DEFAULT = { width: 1280, height: 820 }
export const WINDOW_MIN = { width: 1000, height: 640 }

export interface WindowSize {
  width: number
  height: number
  minWidth: number
  minHeight: number
  maximize: boolean
}

export function computeWindowSize(workArea: { width: number; height: number }): WindowSize {
  return {
    width: Math.min(WINDOW_DEFAULT.width, workArea.width),
    height: Math.min(WINDOW_DEFAULT.height, workArea.height),
    minWidth: Math.min(WINDOW_MIN.width, workArea.width),
    minHeight: Math.min(WINDOW_MIN.height, workArea.height),
    maximize: workArea.height < WINDOW_DEFAULT.height || workArea.width < WINDOW_DEFAULT.width
  }
}
