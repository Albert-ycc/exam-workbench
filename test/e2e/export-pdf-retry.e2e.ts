// 留作答区域的 PDF：隐藏窗口里量高度偏小时（高 DPI 缩放下会发生），打印页数多于计划，pdf.ts 加大余量重排一次。
// 用 EWB_PDF_MEASURE_SCALE 在主进程里模拟量高偏小，核对页数回到不偏小时的页数、没有空白页。
// 用法：node test/e2e/export-pdf-retry.e2e.ts [证据目录]；需要 pdfinfo / pdftotext
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildTo, launchApp } from '../../scripts/e2e/app.ts'
import { seedDataDir } from '../../scripts/seed-dev.ts'
import { evidenceDir, makeTempDir } from '../../scripts/temp-dir.ts'
import type { ExportOptions, PaperDraft } from '../../src/shared/domain.ts'

const evidence = evidenceDir(process.argv[2], 'ewb-export-retry-')
const filesDir = join(evidence, 'files')
rmSync(filesDir, { recursive: true, force: true })
mkdirSync(filesDir, { recursive: true })
const sh = (cmd: string, args: string[]): string => execFileSync(cmd, args, { encoding: 'utf8' })
const pages = (file: string): number => Number(/Pages:\s+(\d+)/.exec(sh('pdfinfo', [file]))![1])
const pageText = (file: string, p: number): string => sh('pdftotext', ['-f', String(p), '-l', String(p), file, '-']).replace(/\s+/g, '')

buildTo('out-export-pdf-retry')
const dataDir = makeTempDir('ewb-export-retry-data-')
seedDataDir(dataDir)
const { app, window } = await launchApp({ outDir: 'out-export-pdf-retry', dataDir })
try {
  const items = Array.from({ length: 14 }, (_, k) => ({
    id: `i${k}`,
    originQuestionId: null,
    sourceLabel: '',
    questionType: '解答题-计算题',
    numberCount: 1,
    stemHtml: `<p>计算：${k + 1}＋${k + 2}＝？</p><p>写出过程。</p>`,
    answerHtml: ''
  }))
  const draft = { sections: [{ id: 's1', title: '解答题', defaultScore: 6, items }] } as unknown as PaperDraft
  const id = await window.evaluate(async (d) => {
    const paperId = await window.workbench.papers.create('重排验证')
    await window.workbench.papers.saveDraft(paperId, d as never)
    return paperId
  }, draft)
  const options: ExportOptions = { answerPosition: 'none', sourcePosition: 'none', format: 'pdf', answerArea: true }
  const run = (): Promise<{ filePath: string; pageCount: number | null }> =>
    window.evaluate(([p, o, d]) => window.workbench.exporter.exportPaper({ paperId: p as number, kind: 'paper', options: o as ExportOptions, directory: d as string }), [id, options, filesDir] as const)

  const normal = await run()
  const normalPages = pages(normal.filePath)
  assert.ok(normalPages >= 2, `样本要跨页才有意义：${normalPages} 页`)
  console.log(`  ✓ 正常量高：${normalPages} 页`)

  await app.evaluate(() => {
    process.env.EWB_PDF_MEASURE_SCALE = '0.8'
  })
  const skewed = await run()
  const skewedPages = pages(skewed.filePath)
  assert.equal(skewedPages, normalPages, `量高偏小 20%：重排后页数应回到 ${normalPages} 页，实际 ${skewedPages} 页`)
  for (let p = 1; p <= skewedPages; p++) assert.ok(pageText(skewed.filePath, p).length > 60, `第 ${p} 页不是空白页`)
  console.log(`  ✓ 量高偏小 20%：重排后仍是 ${skewedPages} 页，没有空白页`)
} finally {
  await app.close()
}
console.log('export-pdf-retry 全部通过')
