// 数据库约束测试：node scripts/test-db.ts
// 验证「原题只读」「版本只增不改、连续编号、不能单独删除」「删除试卷连带删除版本与下载记录」，
// 并在拆掉触发器后确认同样的操作会成功，证明这些断言确实依赖触发器。
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pickDefaultDataDir } from '../src/main/data-dir.ts'
import { DB_FILE, enableWal, migrateTo, openDatabase, SCHEMA_VERSION } from '../src/main/db.ts'
import { computeWindowSize } from '../src/main/window-size.ts'
import { makeTempDir } from './temp-dir.ts'

const dir = makeTempDir('ewb-db-')
const now = new Date().toISOString()
let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed++
  console.log('  ✓ ' + name)
}

try {
  const db = openDatabase(dir)
  check('新库迁移到最新结构版本', () => {
    const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(user_version, SCHEMA_VERSION)
  })

  db.prepare('INSERT INTO source_papers (url, title, fetched_at) VALUES (?, ?, ?)').run('https://zujuan.xkw.com/1p1.html', '来源卷', now)
  db.prepare('INSERT INTO questions (zujuan_qid, source_paper_id, question_type, stem_html, fingerprint, created_at) VALUES (?, 1, ?, ?, ?, ?)').run('q1', '选择题', '<p>1+1=?</p>', 'fp1', now)

  check('原题不能修改', () => {
    assert.throws(() => db.prepare("UPDATE questions SET stem_html = '改过' WHERE id = 1").run(), /只读/)
  })
  check('原题可以删除', () => {
    db.prepare("INSERT INTO questions (stem_html, fingerprint, created_at) VALUES ('临时', 'fp2', ?)").run(now)
    db.prepare("DELETE FROM questions WHERE fingerprint = 'fp2'").run()
  })
  check('题目编号重复入库被拒绝', () => {
    assert.throws(() => db.prepare("INSERT INTO questions (zujuan_qid, stem_html, fingerprint, created_at) VALUES ('q1', 'x', 'fp3', ?)").run(now), /UNIQUE/)
  })

  db.prepare("INSERT INTO papers (title, draft_json, created_at, updated_at) VALUES ('试卷', '{}', ?, ?)").run(now, now)
  const addVersion = db.prepare("INSERT INTO paper_versions (paper_id, version_no, origin, snapshot_json, created_at) VALUES (1, ?, 'manual', '{}', ?)")

  check('版本号从 1 开始连续递增', () => {
    addVersion.run(1, now)
    addVersion.run(2, now)
    assert.throws(() => addVersion.run(4, now), /连续递增/)
    assert.throws(() => addVersion.run(2, now), /连续递增|UNIQUE/)
  })
  check('版本不能修改', () => {
    assert.throws(() => db.prepare("UPDATE paper_versions SET note = '改' WHERE version_no = 1").run(), /只增不改/)
  })
  check('试卷存在时版本不能单独删除', () => {
    assert.throws(() => db.prepare('DELETE FROM paper_versions WHERE version_no = 1').run(), /不能单独删除/)
  })
  check('删除试卷连带删除版本与下载记录', () => {
    db.prepare("INSERT INTO exports (version_id, format, options_json, file_path, created_at) VALUES (1, 'pdf', '{}', 'x.pdf', ?)").run(now)
    db.prepare('DELETE FROM papers WHERE id = 1').run()
    const left = db.prepare('SELECT (SELECT COUNT(*) FROM paper_versions) AS v, (SELECT COUNT(*) FROM exports) AS e').get() as { v: number; e: number }
    assert.deepEqual({ ...left }, { v: 0, e: 0 })
  })
  check('重复打开不会重复迁移', () => {
    db.close()
    const again = openDatabase(dir)
    const { user_version } = again.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(user_version, SCHEMA_VERSION)
    again.close()
  })

  check('归类约束：知识点与难度只读、章节两级、题目标签与试卷标签不能混用', () => {
    const c = openDatabase(dir)
    c.prepare("INSERT INTO questions (zujuan_qid, stem_html, fingerprint, created_at) VALUES ('kq', 'x', 'fpk', ?)").run(now)
    const qid = (c.prepare("SELECT id FROM questions WHERE zujuan_qid = 'kq'").get() as { id: number }).id
    c.prepare("INSERT INTO knowledge_points (id, name, subject) VALUES (4740, '倒数', 'czsx')").run()
    c.prepare('INSERT INTO question_knowledge (question_id, knowledge_id) VALUES (?, 4740)').run(qid)
    c.prepare('INSERT INTO question_difficulty (question_id, coefficient) VALUES (?, 0.65)').run(qid)
    assert.throws(() => c.prepare('UPDATE question_knowledge SET position = 1').run(), /只读/)
    assert.throws(() => c.prepare('UPDATE question_difficulty SET coefficient = 0.1').run(), /只读/)
    assert.throws(() => c.prepare('INSERT INTO question_difficulty (question_id, coefficient) VALUES (?, 1.5)').run(qid), /CHECK|UNIQUE|constraint/)
    c.prepare("INSERT INTO chapters (id, parent_id, name, created_at) VALUES (1, NULL, '第一章', ?), (2, 1, '1.1', ?)").run(now, now)
    assert.throws(() => c.prepare("INSERT INTO chapters (parent_id, name, created_at) VALUES (2, '1.1.1', ?)").run(now), /两级/)
    assert.throws(() => c.prepare("INSERT INTO chapters (parent_id, name, created_at) VALUES (NULL, '第一章', ?)").run(now), /UNIQUE/)
    c.prepare("INSERT INTO tags (id, scope, name, created_at) VALUES (1, 'question', '易错', ?), (2, 'paper', '易错', ?)").run(now, now)
    assert.throws(() => c.prepare("INSERT INTO tags (scope, name, created_at) VALUES ('question', 'ABC', ?), ('question', 'abc', ?)").run(now, now), /UNIQUE/)
    assert.throws(() => c.prepare('INSERT INTO question_tags (question_id, tag_id) VALUES (?, 2)').run(qid), /题目标签/)
    c.prepare("INSERT INTO papers (id, title, draft_json, created_at, updated_at) VALUES (50, '卷', '{}', ?, ?)").run(now, now)
    assert.throws(() => c.prepare('INSERT INTO paper_tags (paper_id, tag_id) VALUES (50, 1)').run(), /试卷标签/)
    c.close()
  })

  check('反向验证：拆掉触发器后同样的操作会成功', () => {
    const raw = openDatabase(dir)
    raw.exec('DROP TRIGGER question_knowledge_readonly; DROP TRIGGER chapters_two_levels; DROP TRIGGER question_tags_scope;')
    raw.prepare('UPDATE question_knowledge SET position = 1').run()
    raw.prepare("INSERT INTO chapters (parent_id, name, created_at) VALUES (2, '1.1.1', ?)").run(now)
    raw.prepare("INSERT INTO question_tags (question_id, tag_id) SELECT id, 2 FROM questions WHERE zujuan_qid = 'kq'").run()
    raw.exec('DROP TRIGGER questions_readonly; DROP TRIGGER paper_versions_no_update; DROP TRIGGER paper_versions_sequential;')
    raw.prepare("UPDATE questions SET stem_html = '改过' WHERE id = 1").run()
    const paperId = raw.prepare("INSERT INTO papers (title, draft_json, created_at, updated_at) VALUES ('试卷2', '{}', ?, ?)").run(now, now).lastInsertRowid
    raw.prepare("INSERT INTO paper_versions (paper_id, version_no, origin, snapshot_json, created_at) VALUES (?, 7, 'manual', '{}', ?)").run(paperId, now)
    raw.prepare("UPDATE paper_versions SET note = '改' WHERE paper_id = ?").run(paperId)
    raw.close()
  })

  check('旧库升级：0.3.0 结构（前三次迁移）的库打开后升到最新，数据一条不少，触发器仍在，新表建出', () => {
    const old = makeTempDir('ewb-db-old-')
    try {
      const raw = new DatabaseSync(join(old, DB_FILE))
      raw.exec('PRAGMA foreign_keys = ON;')
      migrateTo(raw, 3)
      assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 3)
      raw.prepare("INSERT INTO questions (zujuan_qid, question_type, stem_html, fingerprint, created_at) VALUES ('old1', '选择题', '<p>旧题</p>', 'fo1', ?)").run(now)
      raw.prepare("INSERT INTO papers (title, draft_json, created_at, updated_at) VALUES ('旧卷', '{\"sections\":[]}', ?, ?)").run(now, now)
      const addV = raw.prepare("INSERT INTO paper_versions (paper_id, version_no, origin, snapshot_json, created_at) VALUES (1, ?, 'manual', '{}', ?)")
      addV.run(1, now)
      addV.run(2, now)
      raw.prepare("INSERT INTO exports (version_id, format, options_json, file_path, created_at) VALUES (1, 'pdf', '{}', 'old.pdf', ?)").run(now)
      raw.close()

      const upgraded = openDatabase(old)
      const count = (table: string): number => (upgraded.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      assert.equal((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
      assert.deepEqual([count('questions'), count('papers'), count('paper_versions'), count('exports')], [1, 1, 2, 1])
      assert.equal((upgraded.prepare('SELECT kind FROM exports').get() as { kind: string }).kind, 'paper', '旧下载记录补上默认类型')
      assert.throws(() => upgraded.prepare("UPDATE questions SET stem_html = '改' WHERE id = 1").run(), /只读/)
      assert.throws(() => upgraded.prepare("UPDATE paper_versions SET note = '改' WHERE version_no = 1").run(), /只增不改/)
      assert.throws(() => upgraded.prepare('DELETE FROM paper_versions WHERE version_no = 1').run(), /不能单独删除/)
      for (const table of ['knowledge_points', 'question_knowledge', 'question_difficulty', 'chapters', 'question_chapter', 'tags', 'question_tags', 'paper_tags', 'paper_categories']) {
        assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), `缺少新表 ${table}`)
      }
      assert.ok(upgraded.prepare("SELECT 1 FROM pragma_table_info('papers') WHERE name = 'category_id'").get(), 'papers 补上分类列')
      upgraded.close()
    } finally {
      rmSync(old, { recursive: true, force: true })
    }
  })

  check('打开后日志模式为 WAL，等待锁 10 秒', () => {
    const fresh = makeTempDir('ewb-db-wal-')
    const wdb = openDatabase(fresh)
    try {
      assert.equal((wdb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal')
      assert.equal((wdb.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 10000)
    } finally {
      wdb.close()
      rmSync(fresh, { recursive: true, force: true })
    }
  })
  check('切不成 WAL 时（内存库返回 memory）照常用、不抛错', () => {
    const mem = new DatabaseSync(':memory:')
    assert.equal(enableWal(mem), 'memory')
    mem.exec('CREATE TABLE t (a)')
    mem.close()
  })

  const docsOneDrive = 'C:\\Users\\t\\OneDrive\\文档'
  const noDb = (): boolean => false
  check('默认数据目录：普通「文档」路径照旧', () => {
    assert.equal(pickDefaultDataDir({ documents: '/Users/t/Documents', home: '/Users/t', hasDatabase: noDb }), join('/Users/t/Documents', '组卷工作台'))
  })
  check('默认数据目录：「文档」在 OneDrive（不分大小写）下改放主目录', () => {
    assert.equal(pickDefaultDataDir({ documents: docsOneDrive, home: 'C:\\Users\\t', hasDatabase: noDb }), join('C:\\Users\\t', '组卷工作台'))
    assert.equal(pickDefaultDataDir({ documents: 'D:\\onedrive - 学校\\文档', home: 'C:\\Users\\t', hasDatabase: noDb }), join('C:\\Users\\t', '组卷工作台'))
  })
  check('默认数据目录：「文档」是网络路径改放主目录', () => {
    assert.equal(pickDefaultDataDir({ documents: '\\\\fileserver\\home\\t\\文档', home: 'C:\\Users\\t', hasDatabase: noDb }), join('C:\\Users\\t', '组卷工作台'))
  })
  check('默认数据目录：OneDrive 下已有老库继续用，不丢数据', () => {
    const old = join(docsOneDrive, '组卷工作台')
    assert.equal(pickDefaultDataDir({ documents: docsOneDrive, home: 'C:\\Users\\t', hasDatabase: (d) => d === old }), old)
  })
  check('窗口尺寸：1920×1040 用默认尺寸不最大化', () => {
    assert.deepEqual(computeWindowSize({ width: 1920, height: 1040 }), { width: 1280, height: 820, minWidth: 1000, minHeight: 640, maximize: false })
  })
  check('窗口尺寸：1366×728 高度收到工作区并最大化', () => {
    assert.deepEqual(computeWindowSize({ width: 1366, height: 728 }), { width: 1280, height: 728, minWidth: 1000, minHeight: 640, maximize: true })
  })
  check('窗口尺寸：1097×617 最小尺寸跟着降到工作区', () => {
    assert.deepEqual(computeWindowSize({ width: 1097, height: 617 }), { width: 1097, height: 617, minWidth: 1000, minHeight: 617, maximize: true })
  })

  console.log(`数据库约束测试通过：${passed} 项`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
