// 默认数据目录的选择规则（纯函数，不依赖 electron，便于单测）。
import { join } from 'node:path'

// 路径在同步盘或网络位置：OneDrive 会反复占用 SQLite 的 -wal / -shm 文件，网络路径不支持共享内存锁
export function isSyncedOrNetworkPath(path: string): boolean {
  return /onedrive/i.test(path) || path.startsWith('\\\\')
}

export function pickDefaultDataDir(opts: { documents: string; home: string; hasDatabase: (dir: string) => boolean }): string {
  const inDocuments = join(opts.documents, '组卷工作台')
  // 老用户的库在「文档」里就继续用，不能让数据看起来丢了
  if (opts.hasDatabase(inDocuments)) return inDocuments
  if (isSyncedOrNetworkPath(opts.documents)) return join(opts.home, '组卷工作台')
  return inDocuments
}
