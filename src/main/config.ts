// 程序配置与数据目录。配置文件放在系统用户目录下的应用数据里，只记录数据目录位置。
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pickDefaultDataDir } from './data-dir'
import { DB_FILE } from './db'

interface AppConfig {
  dataDir?: string
}

function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

// 默认数据目录：「文档」下已有库就继续用；「文档」被 OneDrive 或网络路径接管时改放用户主目录（规则见 data-dir.ts）
export function defaultDataDir(): string {
  return pickDefaultDataDir({
    documents: app.getPath('documents'),
    home: app.getPath('home'),
    hasDatabase: (dir) => existsSync(join(dir, DB_FILE))
  })
}

export function readConfig(): AppConfig {
  try {
    return JSON.parse(readFileSync(configPath(), 'utf8')) as AppConfig
  } catch {
    return {}
  }
}

export function writeConfig(config: AppConfig): void {
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(configPath(), JSON.stringify(config, null, 2), 'utf8')
}

// 数据库打开成功后调用：config 里没记数据目录时把实际用的目录记下来，以后「文档」被迁移也不会像丢了库
export function rememberDataDir(dir: string): void {
  const config = readConfig()
  if (!config.dataDir) writeConfig({ ...config, dataDir: dir })
}

// 返回当前数据目录，并确保目录与 assets 子目录存在
export function resolveDataDir(): string {
  const dir = readConfig().dataDir || defaultDataDir()
  mkdirSync(join(dir, 'assets'), { recursive: true })
  return dir
}
