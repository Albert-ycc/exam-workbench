// 入库测试：node scripts/test-import.ts [证据目录]
// 拆题部分用真实 Electron 页面环境（DOM、隔离世界）跑三份真实样本与几份构造页面；
// 去重、图片下载、入库提交、试题库查询用临时数据库与假的下载函数。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import { assetNameFromUrl, saveAsset } from '../src/main/assets.ts'
import { openDatabase } from '../src/main/db.ts'
import { saveQuestionMeta } from '../src/main/library/classify.ts'
import { commitPages } from '../src/main/library/commit.ts'
import { SeenQuestions } from '../src/main/library/dedupe.ts'
import { answerStateScript, extractScript, type AnswerState, type ExtractedPage } from '../src/main/library/extract-script.ts'
import { MAX_IMAGE_BYTES, downloadImage, sniffImageExt, type ImageFetcher } from '../src/main/library/images.ts'
import { preparePage, toPreview } from '../src/main/library/prepare.ts'
import { REVEAL, revealAnswers, type RevealDeps } from '../src/main/library/reveal-answers.ts'
import { deleteQuestion, listQuestionTypes, listQuestions, listSourcePapers } from '../src/main/library/queries.ts'
import { DIFFICULTY_TIERS, difficultyTier } from '../src/shared/classify.ts'
import { classifyZujuanUrl, normalizeImportUrl, primaryQuestionType, splitPastedLinks } from '../src/shared/library.ts'
import { FIXTURES_DIR, skipWithoutFixtures } from './fixtures.ts'
import { evidenceDir, makeTempDir } from './temp-dir.ts'

const ROOT = resolve(import.meta.dirname, '..')
const FIXTURES = FIXTURES_DIR
skipWithoutFixtures('入库测试')
const evidence = evidenceDir(process.argv[2], 'ewb-import-')

let passed = 0
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve(fn()).then(() => {
    passed++
    console.log('  ✓ ' + name)
  })
}

// ---------- 在 Electron 页面环境里执行拆题脚本 ----------

interface PageRun {
  page: ExtractedPage
  probe: ExtractedPage
  domBefore: string
  domAfter: string
  reveal?: { first: AnswerState; last: AnswerState; clicks: number } // 名字以 reveal 开头的页面：拆题前先跑显示答案
}

const SYNTHETIC: Record<string, string> = {
  verification: '<!doctype html><html><head><title>安全验证</title></head><body><div>访问过于频繁，请完成安全验证后继续访问</div></body></html>',
  plain: '<!doctype html><html><head><title>组卷网</title></head><body><p>首页</p></body></html>',
  answers: `<!doctype html><html><head><title>构造页面-组卷网</title></head><body>
<article class="exam-cnt"><h2 class="exam-title"><div class="title-txt"><span class="txt">构造试卷</span></div></h2>
<section class="exam-list">
<h4 class="sec-title"><span>一、单选题</span><a>添加题型下试题</a></h4>
<div class="tk-quest-item" questionid="900001"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><a class="ques-src">来源甲</a></div>
<div class="exam-item__cnt">1. 计算 <img data-src="https://staticzujuan.xkw.com/quesimg/Upload/formula/a.png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="vertical-align:middle;" onerror="alert(1)"> 的值<script>alert(1)</script><button>加入试题篮</button><a href="javascript:void 0" onclick="x()">链接文字</a><span hidden>隐藏文字</span><p style="text-align:right;color:red" class="foo" id="bar">右对齐段落</p></div>
<div hidden class="exam-item__opt"><div class="item knowlegde"><p>【知识点】有理数</p></div><div class="item answer"><img src="https://staticzujuan.xkw.com/quesimg/Upload/answer/b.png" style="width:300px"><p>【答案】C</p></div></div></div>
<div class="tk-quest-item" questionid="900002"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">填空题</span></span><a class="ques-src">来源甲</a></div>
<div class="exam-item__cnt">2. 小明有 3. 5 元；<br>(1) 第一问<br>(2) 第二问</div>
<div hidden class="exam-item__opt"><div class="item answer">  </div></div></div>
</section></article></body></html>`,
  // 页面里夹带的内部标记、伪造的待保存引用、非数字题目编号、危险图片地址
  hostile: `<!doctype html><html><body><article class="exam-cnt"><section class="exam-list">
<h4 class="sec-title"><span>一、解答题</span></h4>
<div class="tk-quest-item" questionid="1; DROP TABLE questions"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">证明题</span></span><a class="ques-src">来源丙</a></div>
<div class="exam-item__cnt">1. 文字 ewb-pending:99 <span data-ewb-qno="7">乙</span><span data-ewb-role="options">丙</span><img src="javascript:alert(1)"><img src="https://evil.example.com/x.png"> 结束</div>
<div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
</section></article></body></html>`,
  // 试卷页答案区伪造内部标记：答案不参与小题编号，页面自带的 data-ewb-* 一律不认
  evilAnswer: `<!doctype html><html><body><article class="exam-cnt"><section class="exam-list">
<h4 class="sec-title"><span>一、单选题</span></h4>
<div class="tk-quest-item" questionid="900041"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><a class="ques-src">来源己</a></div>
<div class="exam-item__cnt">1. 题干 <span data-ewb-qno="abc"></span><b data-ewb-qno="3">粗</b></div>
<div hidden class="exam-item__opt"><div class="item answer"><span data-ewb-qno="abc"></span>答案<span data-ewb-qno="0">甲</span><table><tbody><tr><td data-ewb-role="option-label">丙</td></tr></tbody></table></div></div></div>
</section></article></body></html>`,
  // 单题页答案区伪造内部标记
  evilQuestion: `<!doctype html><html><body><main class="page test-detail-page"><section class="left-box"><section class="quest-content">
<div class="quesroot" questionid="900031" bankid="2"><div class="info-list"><span class="info-item">题型：单选题</span></div>
<div class="cnt-box"><div class="quest-cnt">下列正确的是<span data-ewb-qno="9">x</span></div><div class="quest-exam"><div class="src-box"><a class="src-item" title="原始出处：某卷">来源戊</a></div></div></div></div></section>
<section class="answer-box"><div class="knowledges">知识点</div><span data-ewb-qno="abc"></span><p>答案图</p><img src="https://staticzujuan.xkw.com/a/b.png"><span data-ewb-role="option-label">戊</span></section></section></main></body></html>`,
  // 知识点与难度的畸形写法：重复编号、缺 cid 靠链接补、坏编号、系数越界、没有任何信息的题都不能让整题失败
  metaOdd: `<!doctype html><html><body><article class="exam-cnt"><section class="exam-list">
<h4 class="sec-title"><span>一、单选题</span></h4>
<div class="tk-quest-item" questionid="900051"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><b class="gap">|</b><span class="addi-info"><span class="info-cnt">较难（0.30）</span></span><a class="ques-src">来源庚</a></div>
<div class="exam-item__cnt">1. 第一题</div>
<div hidden class="exam-item__opt"><div class="item knowlegde"><p class="knowledge-box">
<a class="knowledge-name" href="/czsx/zsd12" cid="12" cname="  甲　乙 ">甲乙</a>
<a class="knowledge-name" href="/czsx/zsd12" cid="12" cname="重复编号">重复编号</a>
<a class="knowledge-name" href="/czyy/zsd77">后备名称</a>
<a class="knowledge-name" href="javascript:void 0" cid="x1" cname="坏编号">坏编号</a>
<a class="knowledge-name" href="/czsx/zsd-5" cid="-5" cname="负编号">负编号</a>
<a class="knowledge-name" href="/czsx/zsd90" cid="90" cname="">   </a>
<a class="knowledge-explain" href="javascript:void 0" cid="13" cname="解读不算">解读</a></p></div><div class="item answer"></div></div></div>
<div class="tk-quest-item" questionid="900052"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><b class="gap">|</b><span class="addi-info"><span class="info-cnt">适中 (1.5)</span></span><a class="ques-src">来源庚</a></div>
<div class="exam-item__cnt">2. 第二题</div>
<div hidden class="exam-item__opt"><div class="item answer"></div></div>
<div class="exam-item__info"><a class="addques" qdname="适中" qdvalue="0.55">加入试题篮</a></div></div>
<div class="tk-quest-item" questionid="900053"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><a class="ques-src">来源庚</a></div>
<div class="exam-item__cnt">3. 第三题</div>
<div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
</section></article></body></html>`,
  // 说明文字后面只有一道小题：行首题号去掉，不留占位符
  loneNumber: `<!doctype html><html><body><article class="exam-cnt"><section class="exam-list">
<h4 class="sec-title"><span>一、阅读</span></h4>
<div class="tk-quest-item" questionid="900021"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">阅读理解</span></span><a class="ques-src">来源丁</a></div>
<div class="exam-item__cnt">阅读材料。<br>51. 问题一？</div><div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
<div class="tk-quest-item" questionid="900022"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">阅读理解</span></span><a class="ques-src">来源丁</a></div>
<div class="exam-item__cnt">52. 下一题</div><div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
</section></article></body></html>`,
  // 单道题自带题号，题干里另有 1.、2. 开头的条目：不能被当成小题
  listInStem: `<!doctype html><html><body><article class="exam-cnt"><section class="exam-list">
<h4 class="sec-title"><span>一、填空题</span></h4>
<div class="tk-quest-item" questionid="900011"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">填空题</span></span><a class="ques-src">来源乙</a></div>
<div class="exam-item__cnt">5. 按要求排序：<br>1. 苹果<br>2. 香蕉</div><div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
<div class="tk-quest-item" questionid="900012"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">填空题</span></span><a class="ques-src">来源乙</a></div>
<div class="exam-item__cnt">6. 下一题</div><div hidden class="exam-item__opt"><div class="item answer"></div></div></div>
</section></article></body></html>`,
  // 2026-12 线上单题页的结构（.ques-detail-page）：题头「单选题 | 适中 (0.65)」，来源直接链到原始出处卷，
  // 知识点在「考查维度」（data-id 是编号，链接是 #，学科取页面上的 /czsx/zsd 链接），答案区带「答案解析」标题与版权声明，下方有相似题推荐
  newQuestion: `<!doctype html><html><head><title>构造单题-组卷网</title></head><body>
<div class="item user-entry"><a>我的</a></div>
<main class="page ques-detail-page"><article class="left-box"><div class="ques-detail-wrapper">
<section class="quest-content"><div class="quesroot tk-quest-item" questionid="900101">
<div class="ques-additional"><div class="top-msg"><a class="addi-msg ques-src" href="/2p900200.html" title="原始出处：构造中学2025-2026学年七年级上学期第一次月考数学试题">构造·七年级上·月考</a>
<div class="infos"><b class="gap"></b><span class="addi-info"><span class="info-cnt qt-name">单选题</span></span><b class="gap"></b><span class="addi-info"><span class="info-cnt">适中 (0.65)</span></span><b class="gap"></b></div><a class="share-btn">分享</a></div></div>
<div class="wrapper quesdiv"><div class="exam-item__cnt">下列各数中最小的是（　　）<br>A．1　B．0　C．-1　D．2</div></div>
<div class="exam-item__info"><div class="info-msgs"><span class="text-item">2022/11/03 更新</span></div><div class="ctrl-box"><a class="ctrl-btn">纠错</a><a class="addques add-exam-btn ctrl-btn" qyname="单选题" qdvalue="0.65">加入试题篮</a></div></div>
</div></section>
<section class="ques-dimensions"><h3 class="title-bar">考查维度</h3>
<div class="ques-dimension-item"><span class="title-txt">知识点</span><div class="dimension-list"><a class="dimension-item" href="#" data-id="4740">倒数</a><a class="dimension-item" href="#" data-id="4748">两个有理数的乘法运算</a></div></div>
<div class="ques-dimension-item"><span class="title-txt">关键能力</span><div class="dimension-list"><a class="dimension-item" href="#" data-id="77">数学运算能力</a></div></div>
</section>
<section class="answer-box"><h3 class="title-bar">答案解析</h3><div class="exam-item__opt"><img src="https://imzujuan.xkw.com/answer/a.png"></div><div class="explain-prompt">声明：本试题解析著作权归学科网及组卷网所有</div></section>
</div></article>
<section class="rec-tests tk-tabs"><h3 class="title-bar"><span class="title-txt">相似题推荐</span></h3><div class="tab-box">
<div class="tk-quest-item quesroot" questionid="900102"><div class="exam-item__cnt">推荐题</div>
<div class="ques-dimension-item"><span class="title-txt">知识点</span><a class="dimension-item" href="#" data-id="9999">推荐知识点</a></div>
<section class="answer-box"><div class="exam-item__opt">推荐答案</div></section></div></div></section>
<nav><a href="/czsx/zsd4677/">有理数</a><a href="/czsx/zsd4740/">倒数</a></nav>
</main></body></html>`,
  // 登录后的试卷页：答案区是空的，点「显示全部答案和解析」后逐题加载（第一题图片、第二题文字），再点一次取消。点击次数记在 body 上
  revealOn: revealPage('<a>我的</a>', ''),
  // 未登录：页头有可见的「登录」按钮，不点
  revealLoggedOut: revealPage('<a class="login-btn" href="#">登录</a>', ''),
  // 已经勾上但答案还没出来：不点（再点会取消勾选）
  revealAlreadyOn: revealPage('<a>我的</a>', ' checked'),
  // 组卷中心（/zujuan/，2026-12 线上结构）：没有总开关，点一下题目（.quesdiv）才展开并加载答案，再点收起。
  // 第 1 题收着、点开后加载出图片；第 2 题已经展开且有答案（不能再点）；第 3 题点开后加载失败
  revealBasket: basketPage(),
  // 登录后的单题页：答案由页面脚本在加载完后才填进答案区，不用点
  revealLateQuestion: lateQuestionPage('<div class="item join-member"><a>会员</a></div>'),
  // 未登录的单题页：答案区只有登录提示，不等
  revealLoggedOutQuestion: lateQuestionPage('<div class="item user-entry"><a class="login-btn" href="#">登录</a></div>')
}

function basketPage(): string {
  const item = (qid: string, no: number, score: number, stem: string, opt: { shown: boolean; answer: string }): string =>
    `<div class="ques-item ctrl-hide"><div class="ques-ctrl"><a href="javascript:void 0" title="详情" class="ctrl-btn look-detail" data-action="lookDetail" data-q-id="${qid}">详情</a></div>
<div class="tk-quest-item quesroot"><div class="wrapper quesdiv" id="quesdiv${qid}" data-action="openQuesAnswer" data-q-id="${qid}">
<div class="exam-item__cnt"><span class="quesindex">${no}．</span><span class="tips"></span><span class="score">(本题${score}分)</span>${stem}</div>
<div class="exam-item__opt" style="${opt.shown ? '' : 'display: none;'}"><div class="item knowlegde"><span class="knowledge-title">【知识点】</span><div class="knowledge-box"><span class="knowledge-item" data-q-id="${qid}"><a class="knowledge-name" href="/czsx/zsd4723" target="_blank">有理数大小比较</a><a class="knowledge-explain" href="javascript:void(0);">解读</a></span></div></div>
<div class="item answer">${opt.answer}</div></div></div></div></div>`
  const head = (index: string, name: string, note: string): string =>
    `<div class="questype-head"><div class="questype-head-box"><div class="questype-title"><span class="questype-index"><b>${index}</b></span><span class="questype-name" contenteditable="true">${name}</span><span class="questypenote">${note}</span></div><div class="questype-ctrl"><a title="上移" class="ctrl-icon-btn"></a></div></div></div>`
  const skeleton = '<div class="skeleton"><div class="skeleton-long"></div></div>'
  return `<!doctype html><html><head><title>组卷中心</title></head><body data-clicks="0">
<ul class="nav"><li class="item join-member"><a>开通会员</a></li><li class="item invite-award"><a>邀请有礼</a></li></ul>
<div class="paper-cnt-wrapper"><article class="paper-cnt"><div class="paper-main"><div class="paper-title"><div class="main-title">构造组卷</div></div><div class="paper-body"><div class="paper-part"><div class="part-body">
<div class="ques-type">${head('一、', '单选题', '（共8分）')}<div class="questype-body">
${item('900041', 1, 4, '下列各数中，最小的是（　　）<br>A．-3　B．0　C．2　D．-5', { shown: false, answer: skeleton })}
${item('900042', 2, 4, '-2的相反数是（　　）<br>A．2　B．-2　C．0　D．1', { shown: true, answer: '<div class="answer-parse-html"><p>【答案】A</p></div>' })}
</div></div>
<div class="ques-type">${head('二、', '解答题', '（共10分）')}<div class="questype-body">
${item('900043', 3, 10, '计算：(-3)+5．', { shown: false, answer: skeleton })}
</div></div>
</div></div></div></div></article></div>
<script>
document.addEventListener('click', (event) => {
  const div = event.target.closest('[data-action="openQuesAnswer"]')
  if (!div) return
  document.body.dataset.clicks = String(Number(document.body.dataset.clicks) + 1)
  const opt = div.querySelector('.exam-item__opt')
  const show = opt.style.display === 'none'
  opt.style.display = show ? '' : 'none'
  const answer = div.querySelector('.item.answer')
  if (!show || answer.querySelector('.answer-parse-html')) return
  const qid = div.dataset.qId
  setTimeout(() => {
    answer.innerHTML = qid === '900043'
      ? '<div class="answer-parse-fail"> 答案解析加载失败，请再次点击试题重试 </div>'
      : '<div class="answer-parse-html"><img src="https://imzujuan.xkw.com/getAnswerAndParse/' + qid + '/2/x.png"></div>'
  }, 150)
})
</script></body></html>`
}

function lateQuestionPage(header: string): string {
  const loggedIn = !header.includes('login-btn')
  return `<!doctype html><html><head><title>构造单题-组卷网</title></head><body>${header}
<main class="page ques-detail-page"><article class="left-box"><div class="ques-detail-wrapper">
<section class="quest-content"><div class="quesroot tk-quest-item" questionid="900111">
<div class="ques-additional"><div class="infos"><span class="addi-info"><span class="info-cnt qt-name">填空题</span></span></div></div>
<div class="wrapper quesdiv"><div class="exam-item__cnt">-5的绝对值是_____．</div></div>
</div></section>
<section class="answer-box"><h3 class="title-bar">答案解析</h3>${loggedIn ? '' : '<div class="need-login">登录后查看答案解析</div>'}<div class="explain-prompt">声明：本试题解析著作权归学科网及组卷网所有</div></section>
</div></article></main>
${loggedIn ? `<script>setTimeout(() => {
  const opt = document.createElement('div')
  opt.className = 'exam-item__opt'
  opt.innerHTML = '<img src="https://imzujuan.xkw.com/getAnswerAndParse/900111/2/y.png">'
  document.querySelector('.answer-box .title-bar').after(opt)
}, 500)</script>` : ''}</body></html>`
}

function revealPage(headerInner: string, checked: string): string {
  const item = (qid: string, no: number): string =>
    `<div class="tk-quest-item" questionid="${qid}"><div class="ques-additional"><span class="addi-info"><span class="info-cnt">单选题</span></span><a class="ques-src">来源戊</a></div>
<div class="exam-item__cnt">${no}. 第${no}题</div><div hidden class="exam-item__opt"><div class="item answer"></div></div></div>`
  return `<!doctype html><html><head><title>构造试卷-组卷网</title></head><body data-clicks="0">
<div class="item user-entry">${headerInner}</div>
<div class="ctrl-bar"><span class="tklabel-checkbox show-answer checkbox-default${checked}"><input hidden value="false" type="checkbox" name="showAnswer" id="isshowAnswer"><label for="isshowAnswer" class="checkbox-label"><i class="checkbox-icon"></i><span class="label-txt">显示全部答案和解析</span></label></span></div>
<article class="exam-cnt"><h2 class="exam-title"><div class="title-txt"><span class="txt">构造试卷</span></div></h2><section class="exam-list"><h4 class="sec-title"><span>一、单选题</span></h4>
${item('900031', 1)}
${item('900032', 2)}
</section></article>
<script>
document.querySelector('.show-answer label').addEventListener('click', () => {
  document.body.dataset.clicks = String(Number(document.body.dataset.clicks) + 1)
  const box = document.querySelector('.show-answer')
  box.classList.toggle('checked')
  const on = box.classList.contains('checked')
  document.querySelectorAll('.exam-item__opt .item.answer').forEach((a, i) => setTimeout(() => {
    a.parentElement.hidden = !on
    a.innerHTML = on ? (i === 0 ? '<img src="https://imzujuan.xkw.com/answer/1.png">' : '<p>【答案】B</p>') : ''
  }, 150 * (i + 1)))
})
</script></body></html>`
}

async function runPages(files: Record<string, string>): Promise<Record<string, PageRun>> {
  const dir = makeTempDir('ewb-import-host-')
  writeFileSync(join(dir, 'main.cjs'), "require('electron').app.whenReady().then(() => {}); require('electron').app.on('window-all-closed', () => {})")
  const electronPath = createRequire(import.meta.url)('electron') as unknown as string
  const app = await electron.launch({ executablePath: electronPath, args: [join(dir, 'main.cjs')] })
  try {
    const result = await app.evaluate(
      async ({ BrowserWindow, session }, { files, extract, probe, revealClick, revealRead }) => {
        // 样本页里的图片地址指向真实站点：测试期间一律拦截，不产生网络访问
        const ses = session.fromPartition('import-test')
        ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !/^(file|data|devtools):/.test(details.url) }))
        const out: Record<string, unknown> = {}
        for (const [name, file] of Object.entries(files)) {
          const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true } })
          await win.loadFile(file)
          const run = (code: string): Promise<unknown> => win.webContents.executeJavaScriptInIsolatedWorld(7001, [{ code }])
          let reveal: unknown = undefined
          if (name.startsWith('reveal')) {
            const first = (await run(revealClick)) as { clicked: boolean; filled: number; total: number; toggle: string }
            let last = first
            const t0 = Date.now()
            // 点了（或答案会自己到）就等答案加载齐；不然也等一会儿，确认答案不会自己出现
            const waits = first.clicked || first.toggle === 'auto'
            while (Date.now() - t0 < (waits ? 3000 : 600)) {
              await new Promise((resolve) => setTimeout(resolve, 100))
              last = (await run(revealRead)) as typeof first
              if (waits && last.filled >= last.total) break
            }
            reveal = { first, last, clicks: Number(await run('document.body.dataset.clicks')) }
          }
          const domBefore = await run('document.documentElement.outerHTML')
          const probeResult = await run(probe)
          const page = await run(extract)
          const domAfter = await run('document.documentElement.outerHTML')
          out[name] = { page, probe: probeResult, domBefore, domAfter, reveal }
          win.destroy()
        }
        return out
      },
      { files, extract: extractScript(), probe: extractScript(true), revealClick: answerStateScript(true), revealRead: answerStateScript(false) }
    )
    return result as Record<string, PageRun>
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------- 白名单校验器（先反向验证它能抓出违规） ----------

const ALLOWED_TAGS = new Set('p br span b strong i em u sub sup img table thead tbody tr td th div ol ul li'.split(' '))
const ALLOWED_ATTRS = new Set('src width height alt colspan rowspan data-ewb-qno data-role'.split(' '))
function whitelistViolations(html: string): string[] {
  const bad: string[] = []
  for (const m of html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    if (!ALLOWED_TAGS.has(m[1].toLowerCase())) bad.push(`标签 ${m[1]}`)
    for (const a of m[2].matchAll(/\s+([^\s=>]+)/g)) if (!ALLOWED_ATTRS.has(a[1])) bad.push(`属性 ${a[1]}（${m[1]}）`)
  }
  // 标签总数与匹配到的数量对得上，防止正则漏掉畸形标签
  const lt = (html.match(/</g) ?? []).length
  const matched = (html.match(/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s+[^\s=>]+(?:="[^"]*")?)*\s*\/?>/g) ?? []).length
  if (lt !== matched) bad.push(`存在无法解析的尖括号（${lt} 个 <，匹配 ${matched} 个标签）`)
  return bad
}

// ---------- 假的下载函数 ----------

const PNG_HEAD = Buffer.from('89504e470d0a1a0a', 'hex')
function fakePng(seed: string): Buffer {
  return Buffer.concat([PNG_HEAD, Buffer.from(createHash('sha256').update(seed).digest('hex'))])
}
function makeFetcher(failing: (url: string) => boolean = () => false): { fetcher: ImageFetcher; calls: string[] } {
  const calls: string[] = []
  const fetcher: ImageFetcher = async (url) => {
    calls.push(url)
    if (failing(url)) return { status: 404, contentType: 'text/html', bytes: Buffer.from('not found') }
    return { status: 200, contentType: 'image/png', bytes: fakePng(url) }
  }
  return { fetcher, calls }
}

// ---------- 主流程 ----------

const FILES: Record<string, string> = {
  math: join(FIXTURES, 'zujuan-math-7a.html'),
  english: join(FIXTURES, 'zujuan-english-7a.html'),
  physics: join(FIXTURES, 'zujuan-physics-8a.html'),
  question: join(FIXTURES, 'zujuan-question-math.html')
}
const synthDir = makeTempDir('ewb-import-synth-')
for (const [name, html] of Object.entries(SYNTHETIC)) {
  FILES[name] = join(synthDir, `${name}.html`)
  writeFileSync(FILES[name], html, 'utf8')
}

// 从数学卷样本派生：去掉知识点区块 / 同时去掉难度。先确认去掉的确实是 23 题的全部，再拿来测「读不到」
const mathHtml = readFileSync(FILES.math, 'utf8')
const countOf = (html: string, re: RegExp): number => (html.match(re) ?? []).length
const KNOWLEDGE_BLOCK = /<div class="item knowlegde">[\s\S]*?<\/div>/g
const DIFFICULTY_CELL = /<b class="gap">\|<\/b>\s*<span class="addi-info">\s*<span class="info-cnt">\s*[^<(（]*[（(]\s*[\d.]+\s*[)）]\s*<\/span>\s*<\/span>/g
const DIFFICULTY_ATTRS = /\sqd(?:id|name|value)="[^"]*"/g
const noKnowledgeHtml = mathHtml.replace(KNOWLEDGE_BLOCK, '')
const noDifficultyHtml = mathHtml.replace(DIFFICULTY_CELL, '').replace(DIFFICULTY_ATTRS, '')
const bareHtml = noKnowledgeHtml.replace(DIFFICULTY_CELL, '').replace(DIFFICULTY_ATTRS, '')
assert.ok(countOf(mathHtml, /knowledge-name/g) >= 23, '样本里应有知识点')
assert.equal(countOf(mathHtml, /class="item knowlegde"/g), 23)
assert.equal(countOf(noKnowledgeHtml, /knowledge-name/g), 0)
assert.equal(countOf(noDifficultyHtml, /class="item knowlegde"/g), 23, '只去难度时知识点区块都在')
assert.equal(countOf(noDifficultyHtml, /(?:容易|适中|困难)\s*[（(]\s*\d/g), 0)
assert.equal(countOf(mathHtml, DIFFICULTY_CELL), 23)
assert.equal(countOf(bareHtml, /(?:容易|适中|困难)\s*[（(]\s*\d/g), 0)
assert.equal(countOf(bareHtml, /qd(?:id|name|value)=/g), 0)
FILES.mathNoKnowledge = join(synthDir, 'mathNoKnowledge.html')
FILES.mathNoDifficulty = join(synthDir, 'mathNoDifficulty.html')
FILES.mathBare = join(synthDir, 'mathBare.html')
writeFileSync(FILES.mathNoKnowledge, noKnowledgeHtml, 'utf8')
writeFileSync(FILES.mathNoDifficulty, noDifficultyHtml, 'utf8')
writeFileSync(FILES.mathBare, bareHtml, 'utf8')

console.log('拆题（真实页面环境）')
const runs = await runPages(FILES)
// 样本是本地文件，页面地址换成它们在组卷网上的样子（数学卷、英语卷与单题页的链接是真实的，物理卷是示意编号）
const PAPER_URL = 'https://zujuan.xkw.com/2p3543573.html'
const QUESTION_URL = 'https://zujuan.xkw.com/2q17150767.html'
const PAGE_URLS: Record<string, string> = { math: PAPER_URL, english: 'https://zujuan.xkw.com/3p3537274.html', physics: 'https://zujuan.xkw.com/4p9000002.html', question: QUESTION_URL }
for (const [name, url] of Object.entries(PAGE_URLS)) runs[name].page.url = url
writeFileSync(join(evidence, 'extracted-summary.json'), JSON.stringify(Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, { kind: v.page.kind, title: v.page.title, questions: v.page.questions.map((q) => ({ qid: q.qid, type: q.questionType, label: q.sourceLabel, section: q.sectionTitle, n: q.numberCount, start: q.start, text: q.stemText.slice(0, 40), hasAnswer: q.answerHtml !== null })), diagnostics: v.page.diagnostics }])), null, 1))

await check('白名单校验器能抓出违规（反向验证）', () => {
  assert.ok(whitelistViolations('<p>ok</p>').length === 0)
  assert.ok(whitelistViolations('<a href="x">t</a>').length >= 2)
  assert.ok(whitelistViolations('<p style="color:red">t</p>').length === 1)
  assert.ok(whitelistViolations('<p class="a" onclick="x()">t</p>').length === 2)
  assert.ok(whitelistViolations('<p>1 < 2</p>').length === 1)
})

const EXPECTED: [string, number][] = [['math', 23], ['english', 20], ['physics', 26]]
for (const [name, count] of EXPECTED) {
  const { page } = runs[name]
  await check(`${name}：识别为试卷页，拆出 ${count} 道题，标题非空`, () => {
    assert.equal(page.kind, 'paper')
    assert.equal(page.questions.length, count)
    assert.equal(page.questionCount, count)
    assert.ok(page.title.length > 5, page.title)
    assert.equal(page.declaredCount, count, '页面自己标明的题数应与拆出的题数一致')
  })
  await check(`${name}：题目编号不重复，题型、来源标签、大题标题都不为空`, () => {
    const qids = page.questions.map((q) => q.qid)
    assert.ok(qids.every((q) => q && /^\d+$/.test(q)))
    assert.equal(new Set(qids).size, count)
    for (const q of page.questions) {
      assert.ok(q.questionType, `第 ${q.order + 1} 题题型为空`)
      assert.ok(q.sourceLabel, `第 ${q.order + 1} 题来源标签为空`)
      assert.ok(q.sectionTitle, `第 ${q.order + 1} 题大题标题为空`)
      assert.ok(q.stemText.length > 0, `第 ${q.order + 1} 题题干为空`)
    }
  })
  await check(`${name}：题干不以题号开头，起始题号逐题连续，小题数与题号间隔一致`, () => {
    for (const q of page.questions) {
      assert.ok(!/^\s*\d{1,3}\s*[.．、]/.test(q.stemText), `题干以题号开头：${q.stemText.slice(0, 20)}`)
      assert.ok(!/^<p>\s*\d{1,3}\s*[.．、]/.test(q.stemHtml), `题干 HTML 以题号开头：${q.stemHtml.slice(0, 40)}`)
      assert.ok(q.start !== null, `第 ${q.order + 1} 题没有识别到起始题号`)
    }
    page.questions.forEach((q, i) => {
      const next = page.questions[i + 1]
      if (next) assert.equal(q.start! + q.numberCount, next.start!, `第 ${i + 1} 题块：起始 ${q.start} + 小题数 ${q.numberCount} 应等于下一块起始 ${next.start}`)
    })
    assert.deepEqual(page.diagnostics, [])
    const total = page.questions.reduce((sum, q) => sum + q.numberCount, 0)
    assert.equal(total, page.questions.at(-1)!.start! + page.questions.at(-1)!.numberCount - page.questions[0].start!)
  })
  await check(`${name}：题干与答案里没有白名单外的标签和属性`, () => {
    for (const q of page.questions) {
      assert.deepEqual(whitelistViolations(q.stemHtml), [], `第 ${q.order + 1} 题`)
      if (q.answerHtml) assert.deepEqual(whitelistViolations(q.answerHtml), [])
    }
  })
  await check(`${name}：图片地址全部改写为待保存引用，原地址不留在内容里`, () => {
    for (const q of page.questions) {
      const srcs = [...q.stemHtml.matchAll(/src="([^"]*)"/g)].map((m) => m[1])
      for (const src of srcs) {
        const m = /^ewb-pending:(\d+)$/.exec(src)
        assert.ok(m, `图片地址未改写：${src}`)
        assert.ok(Number(m![1]) < page.images.length)
      }
      assert.ok(!/xkw\.com|zxxk\.com|https?:/.test(q.stemHtml))
    }
    assert.ok(page.images.every((u) => /^https:\/\/(staticzujuan|img)\.xkw\.com\//.test(u)))
    assert.equal(new Set(page.images).size, page.images.length)
  })
  await check(`${name}：未登录样本没有答案；拆题不修改页面 DOM`, () => {
    assert.ok(page.questions.every((q) => q.answerHtml === null))
    assert.equal(runs[name].domBefore, runs[name].domAfter)
    assert.equal(runs[name].probe.questions.length, 0)
    assert.equal(runs[name].probe.questionCount, count)
  })
}

await check('英语：完形填空 15 空、阅读理解等多小题块的小题数与占位符', () => {
  const qs = runs.english.page.questions
  const byLabel = (q: (typeof qs)[number]): number => {
    const blanks = /-(\d+)空/.exec(q.questionType)
    const reading = /阅读单选\/选择(\d+)题/.exec(q.questionType)
    return Number((blanks ?? reading)?.[1] ?? 0)
  }
  const multi = qs.filter((q) => q.numberCount > 1)
  assert.deepEqual(multi.map((q) => q.numberCount), [5, 15, 5, 5, 5, 5, 5, 10])
  for (const q of qs) if (byLabel(q)) assert.equal(q.numberCount, byLabel(q), q.questionType)
  for (const q of multi) {
    const ks = [...q.stemHtml.matchAll(/<span data-ewb-qno="(\d+)"><\/span>/g)].map((m) => Number(m[1]))
    assert.ok(ks.length >= q.numberCount, `${q.questionType} 占位符不足`)
    assert.deepEqual([...new Set(ks)].sort((a, b) => a - b), Array.from({ length: q.numberCount }, (_, i) => i))
  }
  for (const q of qs.filter((q) => q.numberCount === 1)) assert.ok(!q.stemHtml.includes('data-ewb-qno'), '单题不应有占位符')
  const cloze = qs.find((q) => q.questionType.startsWith('完形填空'))!
  assert.equal(cloze.numberCount, 15)
  assert.ok(cloze.stemHtml.includes('data-role="option-label"'), '小题行应合并成带号码格的选项表')
})

await check('英语：书面表达的长下划线标成横线区；选项表标 options；带框表格标 bordered', () => {
  const qs = runs.english.page.questions
  assert.ok(qs[18].stemHtml.includes('<div data-role="writing-lines">___'))
  assert.ok(qs[1].stemHtml.includes('<table data-role="options">'))
  assert.ok(qs[12].stemHtml.includes('<table data-role="bordered">'))
})

await check('数学物理：公式图保留、数据表标 bordered、着重号标 dot、右对齐不丢', () => {
  assert.ok(runs.math.page.questions[0].stemHtml.includes('<img src="ewb-pending:0">'))
  assert.ok(runs.math.page.questions[7].stemHtml.includes('<table data-role="bordered">'))
  assert.ok(runs.physics.page.questions[15].stemHtml.includes('<em data-role="dot">合理</em>'))
})

await check('单题页：只取主题目，不带相似题推荐；题干与试卷页一致；识别原始出处卷', () => {
  const { page } = runs.question
  assert.equal(page.kind, 'question')
  assert.equal(page.questions.length, 1)
  const q = page.questions[0]
  assert.equal(q.qid, '17150767')
  assert.equal(q.questionType, '单选题')
  assert.ok(q.sourceLabel)
  assert.equal(q.numberCount, 1)
  const paperQ = runs.math.page.questions.find((x) => x.qid === '17150767')!
  assert.equal(q.stemText, paperQ.stemText)
  assert.equal(q.stemHtml.replace(/ewb-pending:\d+/g, 'P'), paperQ.stemHtml.replace(/ewb-pending:\d+/g, 'P'))
  assert.equal(q.answerHtml, null)
  assert.equal(new URL(page.origin!.url).pathname, '/2p3543573.html')
  assert.ok(page.origin!.title.includes('七年级第一学期10月学情自测数学试题'))
  assert.equal(runs.question.domBefore, runs.question.domAfter)
})

await check('构造页面：清洗杂项、隐藏内容、懒加载图片、答案图片、行首列表不误判', () => {
  const { page } = runs.answers
  assert.equal(page.questions.length, 2)
  const q1 = page.questions[0]
  assert.equal(q1.stemHtml, '<p>计算 <img src="ewb-pending:0"> 的值链接文字</p><p data-role="right-aligned">右对齐段落</p>')
  assert.equal(page.images[0], 'https://staticzujuan.xkw.com/quesimg/Upload/formula/a.png') // 取 data-src，不取占位的 data: 图
  assert.equal(q1.answerHtml, '<p><img src="ewb-pending:1"></p><p>【答案】C</p>')
  assert.equal(page.images[1], 'https://staticzujuan.xkw.com/quesimg/Upload/answer/b.png')
  assert.equal(page.questions[1].answerHtml, null, '空白答案区不算答案')
  assert.equal(page.questions[1].stemHtml, '<p>小明有 3. 5 元；</p><p>(1) 第一问</p><p>(2) 第二问</p>')
  assert.equal(page.questions[1].numberCount, 1)
  const list = runs.listInStem.page
  assert.deepEqual(list.questions.map((q) => q.numberCount), [1, 1])
  assert.ok(list.questions[0].stemHtml.includes('1. 苹果'), '题干里的列表序号应原样保留')
  assert.ok(!list.questions[0].stemHtml.startsWith('<p>5.'))
})

await check('答案区不认页面自带的内部标记，也不生成占位符（试卷页与单题页）', () => {
  const a = runs.evilAnswer.page.questions[0]
  assert.equal(a.stemHtml, '<p>题干 <b>粗</b></p>')
  assert.equal(a.answerHtml, '<p>答案甲</p><table><tbody><tr><td>丙</td></tr></tbody></table>')
  const q = runs.evilQuestion.page.questions[0]
  assert.equal(q.stemHtml, '<p>下列正确的是x</p>')
  assert.equal(q.answerHtml, '<p>答案图</p><p><img src="ewb-pending:0">戊</p>')
  // 所有样本与构造页面：答案里没有任何内部标记，题干里的占位符只在多小题块里
  for (const [name, run] of Object.entries(runs)) {
    for (const item of run.page.questions) {
      assert.ok(!item.answerHtml || !/data-ewb|data-role="option-label"/.test(item.answerHtml), `${name} 答案含内部标记`)
      const placeholders = [...item.stemHtml.matchAll(/data-ewb-qno="([^"]*)"/g)].map((m) => m[1])
      assert.ok(placeholders.every((k) => /^\d{1,3}$/.test(k) && Number(k) < item.numberCount), `${name} 占位符取值异常`)
      if (item.numberCount === 1) assert.equal(placeholders.length, 0, `${name} 单题不该有占位符`)
    }
  }
})

await check('构造页面：伪造的内部标记与待保存引用不起作用；非数字题目编号按无编号处理；说明文字后的单道小题去掉行首题号', () => {
  const q = runs.hostile.page.questions[0]
  assert.equal(q.qid, null)
  assert.equal(q.stemHtml, '<p>文字 ewb-pending:99 乙丙<img src="ewb-pending:0"><img src="ewb-pending:1"> 结束</p>')
  assert.deepEqual(runs.hostile.page.images, ['javascript:alert(1)', 'https://evil.example.com/x.png'])
  assert.ok(!q.stemHtml.includes('data-ewb') && !q.stemHtml.includes('data-role'))
  assert.equal(runs.hostile.page.declaredCount, null)
  const lone = runs.loneNumber.page.questions
  assert.deepEqual(lone.map((x) => x.numberCount), [1, 1])
  assert.equal(lone[0].stemHtml, '<p>阅读材料。</p><p>问题一？</p>')
})

await check('验证页与非题目页：kind 为 none，验证页标出 verification', () => {
  assert.equal(runs.verification.page.kind, 'none')
  assert.equal(runs.verification.page.verification, true)
  assert.equal(runs.plain.page.kind, 'none')
  assert.equal(runs.plain.page.verification, false)
  assert.equal(runs.math.page.verification, false)
})

console.log('知识点与难度（拆题）')
const SUBJECT_OF: Record<string, string> = { math: 'czsx', english: 'czyy', physics: 'czwl' }
const sampleQuestions = ['math', 'english', 'physics'].flatMap((name) => runs[name].page.questions.map((q) => ({ name, q })))

await check('三份试卷页 69 题：逐题都读到 1–6 个知识点与难度系数，学科代码与卷一致，编号不重复', () => {
  assert.equal(sampleQuestions.length, 69)
  for (const { name, q } of sampleQuestions) {
    const where = `${name} 第 ${q.order + 1} 题`
    assert.ok(q.knowledge.length >= 1 && q.knowledge.length <= 6, `${where} 知识点 ${q.knowledge.length} 个`)
    assert.equal(new Set(q.knowledge.map((k) => k.id)).size, q.knowledge.length, `${where} 知识点编号重复`)
    for (const k of q.knowledge) {
      assert.ok(Number.isSafeInteger(k.id) && k.id > 0 && k.name.length > 0, `${where} 知识点异常：${JSON.stringify(k)}`)
      assert.equal(k.subject, SUBJECT_OF[name], `${where} 学科代码`)
    }
    assert.ok(q.difficulty !== null && q.difficulty >= 0 && q.difficulty <= 1, `${where} 难度系数 ${q.difficulty}`)
    assert.ok(q.difficultyLabel, `${where} 没读到档位文字`)
  }
  assert.ok(runs.question.page.questions.every((q) => q.difficultyLabel === ''), '单题页只有系数，没有档位文字')
})

await check('数学第 1 题与单题页主题：知识点编号、名称、顺序、学科、难度系数一致', () => {
  const expected = [
    { id: 4740, name: '倒数', subject: 'czsx' },
    { id: 4748, name: '两个有理数的乘法运算', subject: 'czsx' },
    { id: 4717, name: '绝对值的几何意义', subject: 'czsx' },
    { id: 4731, name: '有理数加法运算', subject: 'czsx' }
  ]
  const paperQ = runs.math.page.questions[0]
  const pageQ = runs.question.page.questions[0]
  assert.equal(paperQ.qid, '17150767')
  assert.deepEqual(paperQ.knowledge, expected)
  assert.deepEqual(pageQ.knowledge, expected, '单题页只取答案区的知识点，不带相似题推荐里的')
  assert.equal(paperQ.difficulty, 0.65)
  assert.equal(pageQ.difficulty, 0.65)
  assert.equal(paperQ.difficultyLabel, '适中')
})

await check('单题页答案里不混知识点（知识点区块仍从答案里剔除）', () => {
  const q = runs.question.page.questions[0]
  assert.equal(q.answerHtml, null)
  const evil = runs.evilQuestion.page.questions[0]
  assert.equal(evil.answerHtml, '<p>答案图</p><p><img src="ewb-pending:0">戊</p>')
  assert.deepEqual(evil.knowledge, [])
})

await check('2026-12 新版单题页：题型、难度、原始出处、考查维度里的知识点、答案只取图不带声明，不读相似题推荐', () => {
  const { page, probe, domBefore, domAfter } = runs.newQuestion
  assert.equal(probe.kind, 'question')
  assert.equal(page.kind, 'question')
  assert.equal(page.questions.length, 1)
  const q = page.questions[0]
  assert.equal(q.qid, '900101')
  assert.equal(q.questionType, '单选题')
  assert.equal(q.sourceLabel, '构造·七年级上·月考')
  assert.equal(q.difficulty, 0.65)
  assert.equal(q.difficultyLabel, '适中')
  assert.deepEqual(q.knowledge, [
    { id: 4740, name: '倒数', subject: 'czsx' },
    { id: 4748, name: '两个有理数的乘法运算', subject: 'czsx' }
  ])
  assert.ok(q.stemText.startsWith('下列各数中最小的是'))
  assert.ok(!/纠错|加入试题篮|推荐/.test(q.stemText))
  assert.match(q.answerHtml ?? '', /^<p><img src="ewb-pending:\d+"><\/p>$/)
  const answerImage = page.images[Number(/ewb-pending:(\d+)/.exec(q.answerHtml!)![1])]
  assert.equal(answerImage, 'https://imzujuan.xkw.com/answer/a.png')
  assert.deepEqual(page.origin, { url: 'https://zujuan.xkw.com/2p900200.html', title: '构造中学2025-2026学年七年级上学期第一次月考数学试题' })
  assert.equal(domBefore, domAfter)
})

await check('试卷页显示答案：已登录且没勾选时点一下，答案加载齐后拆进每道题', () => {
  const { reveal, page } = runs.revealOn
  assert.deepEqual(reveal!.first, { loggedIn: true, toggle: 'off', total: 2, filled: 0, clicked: true })
  assert.deepEqual(reveal!.last, { loggedIn: true, toggle: 'on', total: 2, filled: 2, clicked: false })
  assert.equal(reveal!.clicks, 1)
  assert.match(page.questions[0].answerHtml ?? '', /^<p><img src="ewb-pending:\d+"><\/p>$/)
  assert.equal(page.questions[1].answerHtml, '<p>【答案】B</p>')
})

await check('试卷页显示答案：未登录不点；已勾上的不再点（再点会取消）', () => {
  const out = runs.revealLoggedOut
  assert.deepEqual(out.reveal!.first, { loggedIn: false, toggle: 'off', total: 2, filled: 0, clicked: false })
  assert.equal(out.reveal!.clicks, 0)
  assert.deepEqual(out.page.questions.map((q) => q.answerHtml), [null, null])
  const on = runs.revealAlreadyOn
  assert.deepEqual(on.reveal!.first, { loggedIn: true, toggle: 'on', total: 2, filled: 0, clicked: false })
  assert.equal(on.reveal!.clicks, 0)
  // 真实样本是未登录时存的：不点
  for (const name of ['math', 'english', 'physics']) {
    assert.equal(runs[name].reveal, undefined)
  }
})

await check('组卷中心：逐题点开收着且没答案的题，已展开的不点；卷名、大题、题号、题型取自页面，去掉「(本题N分)」，加载失败的提示不当答案', () => {
  const { reveal, page, probe } = runs.revealBasket
  assert.equal(probe.kind, 'paper')
  assert.deepEqual(reveal!.first, { loggedIn: true, toggle: 'auto', total: 3, filled: 1, clicked: true })
  assert.equal(reveal!.clicks, 2, '只点第 1、3 题；第 2 题已展开，再点会收起')
  assert.equal(reveal!.last.filled, 2)
  assert.equal(page.title, '构造组卷')
  assert.deepEqual(page.questions.map((q) => q.qid), ['900041', '900042', '900043'])
  assert.deepEqual(page.questions.map((q) => q.sectionTitle), ['一、单选题', '一、单选题', '二、解答题'])
  assert.deepEqual(page.questions.map((q) => q.questionType), ['单选题', '单选题', '解答题'])
  assert.deepEqual(page.questions.map((q) => q.start), [1, 2, 3])
  for (const q of page.questions) {
    assert.ok(!/本题|^\d/.test(q.stemText), `题干不带题号与分值标注：${q.stemText}`)
    assert.deepEqual(q.knowledge, [{ id: 4723, name: '有理数大小比较', subject: 'czsx' }])
  }
  assert.ok(page.questions[0].stemText.startsWith('下列各数中，最小的是'))
  assert.match(page.questions[0].answerHtml ?? '', /^<p><img src="ewb-pending:\d+"><\/p>$/)
  assert.equal(page.images[Number(/ewb-pending:(\d+)/.exec(page.questions[0].answerHtml!)![1])], 'https://imzujuan.xkw.com/getAnswerAndParse/900041/2/x.png')
  assert.equal(page.questions[1].answerHtml, '<p>【答案】A</p>')
  assert.equal(page.questions[2].answerHtml, null, '「答案解析加载失败」不是答案')
  assert.ok(!page.questions.some((q) => /解读|详情/.test(q.stemText + (q.answerHtml ?? ''))))
})

await check('单题页：登录后答案晚到，等它填好再拆；未登录不等', () => {
  const late = runs.revealLateQuestion
  assert.deepEqual(late.reveal!.first, { loggedIn: true, toggle: 'auto', total: 1, filled: 0, clicked: false })
  assert.deepEqual(late.reveal!.last, { loggedIn: true, toggle: 'auto', total: 1, filled: 1, clicked: false })
  assert.equal(late.page.kind, 'question')
  assert.match(late.page.questions[0].answerHtml ?? '', /^<p><img src="ewb-pending:\d+"><\/p>$/)
  const out = runs.revealLoggedOutQuestion
  assert.deepEqual(out.reveal!.first, { loggedIn: false, toggle: 'none', total: 0, filled: 0, clicked: false })
  assert.equal(out.page.questions[0].answerHtml, null)
  // 已带答案的单题页（新版样本）不用等
  const ready = runs.newQuestion.page
  assert.ok(ready.questions[0].answerHtml)
})

// 等待逻辑：假时钟，按给定的答案数序列推进
function fakeReveal(states: Array<Partial<AnswerState> | Error>, opts: { stopAfter?: number } = {}): { deps: RevealDeps; calls: boolean[]; elapsed: () => number } {
  let t = 0
  const calls: boolean[] = []
  let polls = 0
  const base: AnswerState = { loggedIn: true, toggle: 'off', total: 3, filled: 0, clicked: false }
  return {
    calls,
    elapsed: () => t,
    deps: {
      readState: async (click) => {
        calls.push(click)
        const next = states[Math.min(calls.length - 1, states.length - 1)]
        if (next instanceof Error) throw next
        return { ...base, ...next }
      },
      shouldStop: () => opts.stopAfter !== undefined && polls >= opts.stopAfter,
      onStop: () => {
        throw new Error('已取消')
      },
      sleep: async (ms) => {
        t += ms
        polls++
      },
      now: () => t
    }
  }
}

await check('显示答案的等待：不需要、跳过、加载齐、停滞、一直没有、页面跳转、取消', async () => {
  let f = fakeReveal([{ filled: 3 }])
  assert.equal(await revealAnswers(f.deps), 'not-needed')
  assert.deepEqual(f.calls, [true])
  f = fakeReveal([{ total: 0 }])
  assert.equal(await revealAnswers(f.deps), 'not-needed')
  f = fakeReveal([{ loggedIn: false }])
  assert.equal(await revealAnswers(f.deps), 'skipped')
  assert.deepEqual(f.calls, [true])
  f = fakeReveal([{ toggle: 'none' }])
  assert.equal(await revealAnswers(f.deps), 'skipped')
  // 单题页、组卷中心（auto）：没点也要等答案自己到，到了就拆；一直不到按 firstMs 放弃
  f = fakeReveal([{ toggle: 'auto', total: 1 }, { toggle: 'auto', total: 1 }, { toggle: 'auto', total: 1, filled: 1 }])
  assert.equal(await revealAnswers(f.deps), 'complete')
  assert.deepEqual(f.calls, [true, false, false])
  f = fakeReveal([{ toggle: 'auto', total: 1 }])
  assert.equal(await revealAnswers(f.deps), 'partial')
  assert.ok(f.elapsed() > REVEAL.firstMs && f.elapsed() <= REVEAL.firstMs + 2 * REVEAL.pollMs)

  f = fakeReveal([{ clicked: true }, { toggle: 'on', filled: 1 }, { toggle: 'on', filled: 2 }, { toggle: 'on', filled: 3 }])
  assert.equal(await revealAnswers(f.deps), 'complete')
  assert.deepEqual(f.calls, [true, false, false, false])

  // 已勾上、答案还在加载：不点，照样等
  f = fakeReveal([{ toggle: 'on' }, { toggle: 'on', filled: 3 }])
  assert.equal(await revealAnswers(f.deps), 'complete')

  // 加载到一半停住：停了 idleMs 就按已有的拆
  f = fakeReveal([{ clicked: true }, { toggle: 'on', filled: 2 }])
  assert.equal(await revealAnswers(f.deps), 'partial')
  assert.ok(f.elapsed() > REVEAL.idleMs && f.elapsed() <= REVEAL.idleMs + 2 * REVEAL.pollMs, `停滞后等了 ${f.elapsed()}ms`)

  // 点了一道答案都没出来（没有权限等）：等 firstMs
  f = fakeReveal([{ clicked: true }, { toggle: 'on', filled: 0 }])
  assert.equal(await revealAnswers(f.deps), 'partial')
  assert.ok(f.elapsed() > REVEAL.firstMs && f.elapsed() <= REVEAL.firstMs + 2 * REVEAL.pollMs, `没有答案时等了 ${f.elapsed()}ms`)

  // 一直在涨但很慢：最多等 maxMs
  const slow: Partial<AnswerState>[] = [{ clicked: true, total: 1000 }]
  for (let i = 1; i < 1000; i++) slow.push({ toggle: 'on', total: 1000, filled: i })
  f = fakeReveal(slow)
  assert.equal(await revealAnswers(f.deps), 'partial')
  assert.ok(f.elapsed() >= REVEAL.maxMs && f.elapsed() <= REVEAL.maxMs + REVEAL.pollMs)

  f = fakeReveal([new Error('跳转中')])
  assert.equal(await revealAnswers(f.deps), 'page-changed')
  f = fakeReveal([{ clicked: true }, new Error('跳转中')])
  assert.equal(await revealAnswers(f.deps), 'page-changed')

  f = fakeReveal([{ clicked: true }, { toggle: 'on', filled: 1 }], { stopAfter: 2 })
  await assert.rejects(revealAnswers(f.deps), /已取消/)
  assert.ok(f.calls.length <= 3, '取消后不再读页面')
})

// 档位表与组卷网页面一致的守卫：试卷页上每一对（档位文字，系数）都要落在 difficultyTier 给出的同名档位里
const tierPairs = sampleQuestions.map(({ name, q }) => ({ where: `${name} 第 ${q.order + 1} 题`, label: q.difficultyLabel, coefficient: q.difficulty as number }))
function tierViolations(): string[] {
  return tierPairs.filter((p) => difficultyTier(p.coefficient)?.label !== p.label).map((p) => `${p.where}：页面「${p.label}」(${p.coefficient})，档位表给「${difficultyTier(p.coefficient)?.label}」`)
}
await check('档位不变量：试卷页每一对（档位文字，系数）都满足 difficultyTier(系数).label === 档位文字', () => {
  assert.equal(tierPairs.length, 69)
  assert.deepEqual(tierViolations(), [])
  // 样本里各档的系数范围（档位表依据）：容易 0.81–0.95、适中 0.57–0.79、困难 0.40
  const range = (label: string): [number, number] => {
    const values = tierPairs.filter((p) => p.label === label).map((p) => p.coefficient)
    return [Math.min(...values), Math.max(...values)]
  }
  assert.deepEqual(new Set(tierPairs.map((p) => p.label)), new Set(['容易', '适中', '困难']))
  assert.deepEqual(range('容易'), [0.81, 0.95])
  assert.deepEqual(range('适中'), [0.57, 0.79])
  assert.deepEqual(range('困难'), [0.4, 0.4])
  writeFileSync(join(evidence, 'difficulty-pairs.json'), JSON.stringify(Object.fromEntries(['容易', '适中', '困难'].map((l) => [l, { range: range(l), count: tierPairs.filter((p) => p.label === l).length }])), null, 1))
})

await check('档位不变量的守卫有效（反向验证）：临时改坏档位表，不变量变红，改回后恢复', () => {
  const saved = DIFFICULTY_TIERS.map((t) => ({ min: t.min, max: t.max, label: t.label }))
  const damage: [string, (t: (typeof DIFFICULTY_TIERS)[number][]) => void][] = [
    ['适中下界抬到 0.6（0.57 的题落进困难）', (t) => void (t[1].min = 0.6, t[2].max = 0.6)],
    ['容易下界抬到 0.9（0.81–0.89 的题落进适中）', (t) => void (t[0].min = 0.9, t[1].max = 0.9)],
    ['困难上界压到 0.3（0.40 的题落进适中）', (t) => void (t[2].max = 0.3, t[1].min = 0.3)],
    ['档位名写错', (t) => void (t[1].label = '中等')]
  ]
  const tiers = DIFFICULTY_TIERS as unknown as (typeof DIFFICULTY_TIERS)[number][]
  try {
    for (const [what, apply] of damage) {
      apply(tiers)
      assert.ok(tierViolations().length > 0, `改坏档位表（${what}）后不变量没有变红`)
      tiers.forEach((t, i) => Object.assign(t, saved[i]))
    }
  } finally {
    tiers.forEach((t, i) => Object.assign(t, saved[i]))
  }
  assert.deepEqual(tierViolations(), [], '档位表应已还原')
})

await check('读不到时为空、不让整题失败：去掉知识点 / 去掉难度 / 两样都去掉的页面', () => {
  const noK = runs.mathNoKnowledge.page
  assert.equal(noK.questions.length, 23)
  assert.ok(noK.questions.every((q) => q.knowledge.length === 0 && q.difficulty !== null && q.difficultyLabel !== ''))
  const noD = runs.mathNoDifficulty.page
  assert.equal(noD.questions.length, 23)
  assert.ok(noD.questions.every((q) => q.knowledge.length > 0 && q.difficulty === null && q.difficultyLabel === ''), '只去掉难度：知识点照读，难度为空')
  assert.deepEqual(noD.questions.map((q) => q.knowledge), runs.math.page.questions.map((q) => q.knowledge))
  const bare = runs.mathBare.page
  assert.equal(bare.questions.length, 23)
  assert.ok(bare.questions.every((q) => q.knowledge.length === 0 && q.difficulty === null && q.difficultyLabel === ''))
  assert.deepEqual(bare.questions.map((q) => q.stemText), runs.math.page.questions.map((q) => q.stemText), '去掉知识点与难度不影响题干')
  assert.equal(bare.declaredCount, 23)
})

await check('畸形写法：重复编号只留第一个、缺 cid 靠链接补、坏编号与空名称跳过、解读链接不算；全角括号与系数越界', () => {
  const [a, b, c] = runs.metaOdd.page.questions
  assert.deepEqual(a.knowledge, [
    { id: 12, name: '甲 乙', subject: 'czsx' },
    { id: 77, name: '后备名称', subject: 'czyy' }
  ])
  assert.equal(a.difficulty, 0.3)
  assert.equal(a.difficultyLabel, '较难')
  assert.deepEqual(b.knowledge, [])
  assert.equal(b.difficulty, 0.55, '页面文字的系数越界时退到加入试题篮按钮上的属性')
  assert.equal(b.difficultyLabel, '适中')
  assert.deepEqual([c.knowledge, c.difficulty, c.difficultyLabel], [[], null, ''])
  assert.equal(runs.metaOdd.page.questions.length, 3)
})

console.log('链接规则')
await check('组卷网链接分类、规范化与粘贴拆分', () => {
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/2p3543573.html'), 'paper')
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/2q17150767.html?from=x#top'), 'question')
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/zhineng-view'), 'smart')
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/zujuan/'), 'basket')
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/zujuan'), 'basket')
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/zujuan/x'), null)
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com/czsx/zsd4740'), null)
  assert.equal(classifyZujuanUrl('https://evil.example.com/2p3543573.html'), null)
  assert.equal(classifyZujuanUrl('https://zujuan.xkw.com.evil.com/2p3543573.html'), null)
  assert.equal(classifyZujuanUrl('javascript:alert(1)'), null)
  assert.equal(classifyZujuanUrl('not a url'), null)
  assert.equal(normalizeImportUrl(' http://zujuan.xkw.com/2p3543573.html?x=1#a '), 'https://zujuan.xkw.com/2p3543573.html')
  assert.equal(normalizeImportUrl('https://zujuan.xkw.com/zhineng-view'), null)
  assert.equal(normalizeImportUrl('https://zujuan.xkw.com/zujuan/'), null)
  assert.deepEqual(splitPastedLinks('a\n\n b  a\r\nc'), ['a', 'b', 'c'])
  assert.equal(primaryQuestionType('解答题-计算题'), '解答题')
  assert.equal(primaryQuestionType('单选题'), '单选题')
})

console.log('图片下载')
await check('按文件头判断格式；非图片、超大、非组卷网域名一律拒绝', async () => {
  assert.equal(sniffImageExt(fakePng('a')), 'png')
  assert.equal(sniffImageExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpg')
  assert.equal(sniffImageExt(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'svg')
  assert.equal(sniffImageExt(Buffer.from('<html><body>验证码</body></html>')), null)
  const ok = makeFetcher()
  assert.equal((await downloadImage('https://staticzujuan.xkw.com/a.png', ok.fetcher))?.ext, 'png')
  assert.equal(await downloadImage('https://evil.example.com/a.png', ok.fetcher), null)
  assert.equal(await downloadImage('https://xkw.com.evil.com/a.png', ok.fetcher), null)
  assert.equal(await downloadImage('http://127.0.0.1:8765/a.png', ok.fetcher), null)
  assert.equal(ok.calls.length, 1, '不该请求非组卷网域名')
  const html: ImageFetcher = async () => ({ status: 200, contentType: 'image/png', bytes: Buffer.from('<html>验证页</html>') })
  assert.equal(await downloadImage('https://img.xkw.com/a.png', html), null)
  const big: ImageFetcher = async () => ({ status: 200, contentType: 'image/png', bytes: Buffer.concat([PNG_HEAD, Buffer.alloc(MAX_IMAGE_BYTES)]) })
  assert.equal(await downloadImage('https://img.xkw.com/a.png', big), null)
  let tries = 0
  const flaky: ImageFetcher = async () => {
    if (tries++ === 0) throw new Error('reset')
    return { status: 200, contentType: 'image/png', bytes: fakePng('x') }
  }
  assert.equal((await downloadImage('https://img.xkw.com/a.png', flaky))?.ext, 'png')
  const data = 'data:image/png;base64,' + fakePng('d').toString('base64')
  assert.equal((await downloadImage(data, ok.fetcher))?.ext, 'png')
})

await check('data: 地址里有裸 % 或解不开的转义：按这一张图下载失败处理，不抛异常', async () => {
  const none = makeFetcher().fetcher
  const bare = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="10"></svg>'
  assert.equal(await downloadImage(bare, none), null)
  const escaped = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22%3E%3C/svg%3E'
  assert.equal((await downloadImage(escaped, none))?.ext, 'svg')
})

await check('地址栏输入：只有 scheme:// 才算带协议，host:port 补 https://，非网页协议拒绝', () => {
  // browser.ts 依赖 Electron 无法在 node 里直接导入，取出函数源码单独求值
  const source = readFileSync(join(ROOT, 'src/main/browser.ts'), 'utf8')
  const start = source.indexOf('export function normalizeAddress')
  const body = source.slice(start, source.indexOf('\n}\n', start) + 3).replace('export ', '')
  const normalizeAddress = new Function(`${stripTypeScriptTypes(body)}; return normalizeAddress`)() as (input: string) => string | null
  assert.equal(normalizeAddress('example.com:8080/x'), 'https://example.com:8080/x')
  assert.equal(normalizeAddress('localhost:3000'), 'https://localhost:3000/')
  assert.equal(normalizeAddress('zujuan.xkw.com'), 'https://zujuan.xkw.com/')
  assert.equal(normalizeAddress('http://zujuan.xkw.com/a'), 'http://zujuan.xkw.com/a')
  assert.equal(normalizeAddress('  HTTPS://Zujuan.xkw.com  '), 'https://zujuan.xkw.com/')
  assert.equal(normalizeAddress('javascript:alert(1)'), null)
  assert.equal(normalizeAddress('file:///etc/passwd'), null)
  assert.equal(normalizeAddress('weixin://x'), null)
  assert.equal(normalizeAddress('   '), null)
})

console.log('入库：预览、去重、提交')
const dataDir = makeTempDir('ewb-import-data-')
mkdirSync(join(dataDir, 'assets'), { recursive: true })
const db = openDatabase(dataDir)
try {
  // 先入库单题页，再入库整张试卷：单题页的那道题在试卷里应被识别为已在库
  const seen = new SeenQuestions()
  const net = makeFetcher()
  const questionPage = await preparePage(runs.question.page, QUESTION_URL, { db, fetchImage: net.fetcher, seen, pageIndex: 0 })
  await check('单题页：来源卷取原始出处，预览显示题型与来源，图片已下载', () => {
    assert.equal(questionPage.sourceUrl, PAPER_URL)
    assert.ok(questionPage.sourceTitle.includes('数学试题'))
    assert.equal(questionPage.questions.length, 1)
    const preview = toPreview(questionPage, questionPage.sourceTitle)
    assert.equal(preview.questions[0].duplicate, false)
    assert.equal(preview.questions[0].questionType, '单选题')
    assert.equal(preview.imageTotal, 2)
    assert.equal(preview.imageFailed, 0)
    assert.ok(preview.questions[0].previewText.startsWith('下列说法正确的是'))
  })
  const r1 = commitPages(db, dataDir, [questionPage])
  await check('提交单题：新增 1 道，来源卷记录生成', () => {
    assert.deepEqual(r1, { added: 1, skipped: 0, filled: 0 })
    const papers = listSourcePapers(db)
    assert.equal(papers.length, 1)
    assert.equal(papers[0].url, PAPER_URL)
    assert.equal(papers[0].questionCount, 1)
    const q = listQuestions(db, {}).items[0]
    assert.ok(q.stemHtml.includes('ewb-asset://') && !q.stemHtml.includes('ewb-pending'))
    assert.equal(q.sourcePaperTitle, questionPage.sourceTitle)
    assert.equal(q.zujuanQid, '17150767')
  })

  const seen2 = new SeenQuestions()
  const failedUrl = runs.math.page.images[3]
  const failing = makeFetcher((url) => url === failedUrl)
  const mathPage = await preparePage(runs.math.page, PAPER_URL, { db, fetchImage: failing.fetcher, seen: seen2, pageIndex: 0 })
  const preview = toPreview(mathPage, runs.math.page.title)
  await check('整张试卷：22 道新题、1 道已在库；已在库的题不下载图片；失败图片计入预览', () => {
    assert.equal(mathPage.questions.length, 23)
    assert.equal(mathPage.questions.filter((q) => q.duplicate).length, 1)
    assert.equal(mathPage.questions.find((q) => q.qid === '17150767')!.duplicate, true)
    assert.ok(!failing.calls.includes(runs.question.page.images[0]), '已在库的题不该再下载图片')
    assert.equal(preview.questions.filter((q) => q.duplicate).length, 1)
    assert.equal(preview.imageFailed, 1)
    assert.equal(preview.questions.reduce((sum, q) => sum + q.failedImages, 0) >= 1, true)
    assert.equal(preview.questions.filter((q) => q.hasAnswer).length, 0)
  })
  const r2 = commitPages(db, dataDir, [mathPage])
  await check('提交试卷：新增 22、跳过 1；内容里没有待保存引用，图片文件都在；失败的图片被去掉', () => {
    assert.deepEqual(r2, { added: 22, skipped: 1, filled: 0 })
    const all = listQuestions(db, {}).items
    assert.equal(all.length, 23)
    assert.equal(listSourcePapers(db).length, 1, '单题页的出处卷与整卷是同一条来源卷记录')
    for (const q of all) {
      assert.ok(!q.stemHtml.includes('ewb-pending'))
      for (const m of q.stemHtml.matchAll(/src="([^"]+)"/g)) {
        const name = assetNameFromUrl(m[1])
        assert.ok(name, `图片地址不是本地协议：${m[1]}`)
        assert.ok(existsSync(join(dataDir, 'assets', name!)), `图片文件缺失：${name}`)
      }
      assert.deepEqual(whitelistViolations(q.stemHtml), [])
    }
    const assets = db.prepare('SELECT COUNT(*) AS n FROM assets').get() as { n: number }
    assert.ok(assets.n > 50)
    const stored = db.prepare('SELECT source_order FROM questions WHERE source_paper_id = 1 ORDER BY source_order').all() as { source_order: number }[]
    assert.equal(new Set(stored.map((r) => r.source_order)).size, 23)
  })

  const seen3 = new SeenQuestions()
  const again = await preparePage(runs.math.page, PAPER_URL, { db, fetchImage: makeFetcher().fetcher, seen: seen3, pageIndex: 0 })
  await check('同一链接再入一次：全部已在库，提交为 0 新增 23 跳过，库里题数不变', () => {
    assert.ok(again.questions.every((q) => q.duplicate))
    assert.ok(toPreview(again, 't').questions.every((q) => q.duplicate))
    assert.deepEqual(commitPages(db, dataDir, [again]), { added: 0, skipped: 23, filled: 0 })
    assert.equal(listQuestions(db, {}).total, 23)
  })

  await check('同一次任务里重复出现的题算重复；预览之后库里又多了同一道题，提交时仍会跳过', async () => {
    const seenJob = new SeenQuestions()
    const fetchOk = makeFetcher().fetcher
    const pageA = await preparePage(runs.physics.page, 'https://zujuan.xkw.com/3p1.html', { db, fetchImage: fetchOk, seen: seenJob, pageIndex: 0 })
    const pageB = await preparePage(runs.physics.page, 'https://zujuan.xkw.com/3p2.html', { db, fetchImage: fetchOk, seen: seenJob, pageIndex: 1 })
    assert.equal(pageA.questions.filter((q) => q.duplicate).length, 0)
    assert.ok(pageB.questions.every((q) => q.duplicate), '第二页的题在本次任务里已出现过')
    assert.deepEqual(commitPages(db, dataDir, [pageA]), { added: 26, skipped: 0, filled: 0 })
    // pageC 在 pageA 提交之前做的预览：全部显示为新题，提交时被核对出重复
    const emptyDir = makeTempDir('ewb-empty-')
    const emptyDb = openDatabase(emptyDir)
    const stale = await preparePage(runs.physics.page, 'https://zujuan.xkw.com/3p3.html', { db: emptyDb, fetchImage: fetchOk, seen: new SeenQuestions(), pageIndex: 0 })
    emptyDb.close()
    rmSync(emptyDir, { recursive: true, force: true })
    assert.ok(stale.questions.every((q) => !q.duplicate))
    assert.deepEqual(commitPages(db, dataDir, [stale]), { added: 0, skipped: 26, filled: 0 })
  })

  await check('没有题目编号时按内容指纹去重（题干文字加图片哈希）', async () => {
    const noQid: ExtractedPage = structuredClone(runs.english.page)
    noQid.questions = noQid.questions.slice(0, 3).map((q) => ({ ...q, qid: null }))
    const fetchOk = makeFetcher().fetcher
    const first = await preparePage(noQid, 'https://zujuan.xkw.com/3p9.html', { db, fetchImage: fetchOk, seen: new SeenQuestions(), pageIndex: 0 })
    assert.ok(first.questions.every((q) => !q.duplicate))
    assert.deepEqual(commitPages(db, dataDir, [first]), { added: 3, skipped: 0, filled: 0 })
    const second = await preparePage(noQid, 'https://zujuan.xkw.com/3p9.html', { db, fetchImage: fetchOk, seen: new SeenQuestions(), pageIndex: 0 })
    assert.ok(second.questions.every((q) => q.duplicate))
    assert.deepEqual(commitPages(db, dataDir, [second]), { added: 0, skipped: 3, filled: 0 })
    // 同题带编号再入：与「无编号入库的同内容题」算重复
    const withQid = structuredClone(runs.english.page)
    withQid.questions = withQid.questions.slice(0, 3)
    const third = await preparePage(withQid, 'https://zujuan.xkw.com/3p9.html', { db, fetchImage: fetchOk, seen: new SeenQuestions(), pageIndex: 0 })
    assert.ok(third.questions.every((q) => q.duplicate))
  })

  await check('无编号题的指纹不随图片下载成败变化：同一页先失败后成功两次入库只有一道题', async () => {
    const dir = makeTempDir('ewb-import-fp-')
    mkdirSync(join(dir, 'assets'))
    const fresh = openDatabase(dir)
    try {
      const page = (): ExtractedPage => ({
        kind: 'paper', url: 'https://zujuan.xkw.com/2p9.html', title: 'T', origin: null, declaredCount: 1, verification: false, questionCount: 1,
        images: ['https://staticzujuan.xkw.com/a.png?v=1'], diagnostics: [],
        questions: [{ qid: null, questionType: '填空题', sourceLabel: 's', sectionTitle: '', order: 0, numberCount: 1, stemHtml: '<p>如图，求面积 <img src="ewb-pending:0"></p>', stemText: '如图，求面积 [图]', answerHtml: null, start: null, knowledge: [], difficulty: null, difficultyLabel: '' }]
      }) as ExtractedPage
      const failing: ImageFetcher = async () => ({ status: 404, contentType: '', bytes: new Uint8Array() })
      const fetchers = [failing, makeFetcher().fetcher]
      const prints: string[] = []
      for (const fetchImage of fetchers) {
        const prepared = await preparePage(page(), 'u', { db: fresh, fetchImage, seen: new SeenQuestions(), pageIndex: 0 })
        prints.push(prepared.questions[0].fingerprint)
        commitPages(fresh, dir, [prepared])
      }
      assert.equal(prints[0], prints[1])
      assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM questions').get()!.n, 1)
      // 反向顺序：先成功后失败也是同一道
      const reverse = await preparePage(page(), 'u', { db: fresh, fetchImage: failing, seen: new SeenQuestions(), pageIndex: 0 })
      assert.equal(reverse.questions[0].fingerprint, prints[0])
      assert.equal(reverse.questions[0].duplicate, true)
    } finally {
      fresh.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('保存图片：原子写入，预置的半截文件被修复成完整大小', () => {
    const dir = makeTempDir('ewb-import-asset-')
    mkdirSync(join(dir, 'assets'))
    const fresh = openDatabase(dir)
    try {
      const bytes = Buffer.concat([PNG_HEAD, Buffer.alloc(5000, 7)])
      const name = `${createHash('sha256').update(bytes).digest('hex')}.png`
      const file = join(dir, 'assets', name)
      writeFileSync(file, bytes.subarray(0, 100))
      assert.equal(saveAsset(fresh, dir, bytes, 'png'), name)
      assert.equal(readFileSync(file).length, bytes.length)
      assert.ok(readFileSync(file).equals(bytes))
      assert.deepEqual(readdirSync(join(dir, 'assets')), [name], '不留临时文件')
      saveAsset(fresh, dir, bytes, 'png') // 已完整时不重写，同样不留临时文件
      assert.deepEqual(readdirSync(join(dir, 'assets')), [name])
    } finally {
      fresh.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('危险图片地址与伪造引用：不下载、不崩溃，提交时图片被去掉', async () => {
    const calls = makeFetcher()
    const page = await preparePage(runs.hostile.page, 'https://zujuan.xkw.com/5p1.html', { db, fetchImage: calls.fetcher, seen: new SeenQuestions(), pageIndex: 0 })
    assert.equal(calls.calls.length, 0, '非组卷网域名与 javascript: 地址都不该请求')
    const preview = toPreview(page, 't')
    assert.equal(preview.imageFailed, 2)
    assert.equal(preview.questions[0].failedImages, 2)
    assert.deepEqual(commitPages(db, dataDir, [page]), { added: 1, skipped: 0, filled: 0 })
    const stored = listQuestions(db, { keyword: 'ewb-pending:99' }).items[0]
    assert.equal(stored.stemHtml, '<p>文字 ewb-pending:99 乙丙 结束</p>')
  })

  await check('智能组卷预览页与组卷中心（共用网址）用题目编号哈希区分来源卷', async () => {
    const smart = structuredClone(runs.english.page)
    smart.url = 'https://zujuan.xkw.com/zhineng-view'
    smart.questions = smart.questions.slice(10, 13)
    const other = structuredClone(smart)
    other.questions = other.questions.slice(0, 2)
    const a = await preparePage(smart, smart.url, { db, fetchImage: makeFetcher().fetcher, seen: new SeenQuestions(), pageIndex: 0 })
    const b = await preparePage(other, other.url, { db, fetchImage: makeFetcher().fetcher, seen: new SeenQuestions(), pageIndex: 0 })
    assert.match(a.sourceUrl!, /^https:\/\/zujuan\.xkw\.com\/zhineng-view#sp-[0-9a-f]{12}$/)
    assert.notEqual(a.sourceUrl, b.sourceUrl)
    // 组卷中心同样共用网址
    const basket = structuredClone(smart)
    basket.url = 'https://zujuan.xkw.com/zujuan/'
    const c = await preparePage(basket, basket.url, { db, fetchImage: makeFetcher().fetcher, seen: new SeenQuestions(), pageIndex: 0 })
    assert.match(c.sourceUrl!, /^https:\/\/zujuan\.xkw\.com\/zujuan\/#sp-[0-9a-f]{12}$/)
  })

  await check('试题库查询：题型大类含子类、来源卷、关键词只匹配文字、分页', () => {
    const types = listQuestionTypes(db)
    assert.ok(types.includes('解答题-计算题') && types.includes('单选题'))
    const solve = listQuestions(db, { questionType: '解答题' })
    assert.equal(solve.total, 8)
    assert.ok(solve.items.every((q) => primaryQuestionType(q.questionType) === '解答题'))
    assert.equal(listQuestions(db, { questionType: '解答题-计算题' }).total, 2)
    assert.equal(listQuestions(db, { questionType: '解答' }).total, 0, '前缀必须到「-」为止')
    const paperId = listSourcePapers(db).find((p) => p.url === PAPER_URL)!.id
    assert.equal(listQuestions(db, { sourcePaperId: paperId }).total, 23)
    assert.equal(listQuestions(db, { keyword: '倒数' }).total > 0, true)
    assert.equal(listQuestions(db, { keyword: 'span' }).total, 0, '关键词不能命中标签名')
    assert.equal(listQuestions(db, { keyword: 'ewb-asset' }).total, 0, '关键词不能命中图片文件名')
    assert.equal(listQuestions(db, { keyword: 'data-role' }).total, 0)
    const page1 = listQuestions(db, { limit: 10, offset: 0 })
    const page2 = listQuestions(db, { limit: 10, offset: 10 })
    assert.equal(page1.items.length, 10)
    assert.equal(new Set([...page1.items, ...page2.items].map((q) => q.id)).size, 20)
    const kw = listQuestions(db, { keyword: 'Cindy' })
    assert.equal(kw.total, 1)
    assert.ok(kw.items[0].stemHtml.includes('Cindy'))
  })

  await check('删除题目：来源卷下没有题时一并清理；原题只读仍然成立', () => {
    assert.throws(() => db.prepare("UPDATE questions SET stem_html = 'x' WHERE id = 1").run(), /只读/)
    const before = listSourcePapers(db).length
    const lone = listQuestions(db, { keyword: 'Cindy' }).items[0]
    const siblings = listQuestions(db, { sourcePaperId: lone.sourcePaperId! }).total
    for (const q of listQuestions(db, { sourcePaperId: lone.sourcePaperId! }).items) deleteQuestion(db, q.id)
    assert.ok(siblings > 0)
    assert.equal(listSourcePapers(db).length, before - 1)
    assert.equal(listQuestions(db, { sourcePaperId: lone.sourcePaperId! }).total, 0)
  })

  // ---------- 知识点与难度入库、补齐（每个用例各用一个全新的库） ----------
  type Db = ReturnType<typeof openDatabase>
  async function withFreshDb(fn: (fresh: Db, freshDir: string) => Promise<void>): Promise<void> {
    const freshDir = makeTempDir('ewb-import-meta-')
    mkdirSync(join(freshDir, 'assets'), { recursive: true })
    const fresh = openDatabase(freshDir)
    try {
      await fn(fresh, freshDir)
    } finally {
      fresh.close()
      rmSync(freshDir, { recursive: true, force: true })
    }
  }
  const prep = (fresh: Db, page: ExtractedPage, seenJob = new SeenQuestions(), pageIndex = 0) =>
    preparePage(page, PAPER_URL, { db: fresh, fetchImage: makeFetcher().fetcher, seen: seenJob, pageIndex })
  const libraryOf = (fresh: Db): Map<string, { id: number; knowledge: unknown; difficulty: number | null }> =>
    new Map(listQuestions(fresh, {}).items.map((q) => [q.zujuanQid ?? `#${q.id}`, { id: q.id, knowledge: q.knowledge, difficulty: q.difficulty }]))
  const pageMeta = (q: ExtractedPage['questions'][number]): { knowledge: unknown; difficulty: number | null } => ({ knowledge: q.knowledge, difficulty: q.difficulty })
  const fills = (preview: ReturnType<typeof toPreview>): number => preview.questions.filter((q) => q.fill).length

  await check('入库写知识点与难度：新题入库后逐题与页面一致（页面顺序），预览带知识点数与系数', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      const page = await prep(fresh, runs.math.page)
      const preview = toPreview(page, 't')
      assert.equal(preview.noKnowledge, 0)
      assert.deepEqual(preview.questions.map((q) => q.knowledgeCount), runs.math.page.questions.map((q) => q.knowledge.length))
      assert.deepEqual(preview.questions.map((q) => q.difficulty), runs.math.page.questions.map((q) => q.difficulty))
      assert.ok(preview.questions.every((q) => !q.fill && !q.duplicate))
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 23, skipped: 0, filled: 0 })
      const stored = libraryOf(fresh)
      assert.equal(stored.size, 23)
      for (const q of runs.math.page.questions) assert.deepEqual({ knowledge: stored.get(q.qid!)!.knowledge, difficulty: stored.get(q.qid!)!.difficulty }, pageMeta(q), `第 ${q.order + 1} 题`)
    })
  })

  await check('去掉知识点区块的页面：noKnowledge 等于题数，题照常入库（有难度的照存），库里没有知识点', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      const page = await prep(fresh, runs.mathNoKnowledge.page)
      const preview = toPreview(page, 't')
      assert.equal(preview.noKnowledge, 23)
      assert.equal(preview.noDifficulty, 0)
      assert.equal(preview.noKnowledge, preview.questions.length)
      assert.ok(preview.questions.every((q) => q.knowledgeCount === 0 && q.difficulty !== null))
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 23, skipped: 0, filled: 0 })
      const items = listQuestions(fresh, {}).items
      assert.equal(items.length, 23)
      assert.ok(items.every((q) => q.knowledge.length === 0 && q.difficulty !== null))
      assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM question_knowledge').get()!.n, 0)
    })
  })

  await check('noKnowledge 含已在库的题：本页没读到的算，读到的不算；页面读数异常（坏编号、空名称、越界系数）被规整掉', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      assert.deepEqual(commitPages(fresh, freshDir, [await prep(fresh, runs.english.page)]), { added: 20, skipped: 0, filled: 0 })
      const partial = structuredClone(runs.english.page)
      for (const i of [0, 5, 19]) partial.questions[i].knowledge = []
      for (const i of [1, 2]) partial.questions[i].difficulty = null
      const preview = toPreview(await prep(fresh, partial), 't')
      assert.ok(preview.questions.every((q) => q.duplicate))
      assert.equal(preview.noKnowledge, 3, '已在库的题也要计入')
      assert.equal(preview.noDifficulty, 2, '没取到难度的题同样计入，含已在库的')
      assert.equal(fills(preview), 0, '库里已有知识点与难度，不需要补')
      const hostile = structuredClone(runs.english.page)
      hostile.questions[0].knowledge = [
        { id: -1, name: '负编号', subject: 'czyy' },
        { id: 5, name: '   ', subject: 'czyy' },
        { id: 7, name: '有效', subject: '<script>' },
        { id: 7, name: '同编号', subject: 'czyy' },
        { id: 1.5, name: '小数编号', subject: 'czyy' }
      ]
      hostile.questions[0].difficulty = 7
      hostile.questions[1].difficulty = Number.NaN
      const prepared = await prep(fresh, hostile)
      assert.deepEqual(prepared.questions[0].knowledge, [{ id: 7, name: '有效', subject: '' }])
      assert.equal(prepared.questions[0].difficulty, null)
      assert.equal(prepared.questions[1].difficulty, null)
    })
  })

  await check('去掉难度的页面：noDifficulty 等于题数，题照常入库（知识点照存）；之后再入原页面只补难度，已有知识点不动', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      const page = await prep(fresh, runs.mathNoDifficulty.page)
      const preview = toPreview(page, 't')
      assert.equal(preview.noDifficulty, 23)
      assert.equal(preview.noDifficulty, preview.questions.length)
      assert.equal(preview.noKnowledge, 0)
      assert.ok(preview.questions.every((q) => q.difficulty === null && q.knowledgeCount > 0))
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 23, skipped: 0, filled: 0 })
      const first = libraryOf(fresh)
      assert.ok([...first.values()].every((q) => q.difficulty === null && (q.knowledge as unknown[]).length > 0))
      assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM question_difficulty').get()!.n, 0)

      const again = await prep(fresh, runs.math.page)
      const againPreview = toPreview(again, 't')
      assert.equal(againPreview.noDifficulty, 0)
      assert.equal(fills(againPreview), 23, '库里只缺难度也要补')
      assert.deepEqual(commitPages(fresh, freshDir, [again]), { added: 0, skipped: 23, filled: 23 })
      const after = libraryOf(fresh)
      for (const q of runs.math.page.questions) {
        assert.deepEqual(after.get(q.qid!)!.knowledge, first.get(q.qid!)!.knowledge, `第 ${q.order + 1} 题已有的知识点不动`)
        assert.equal(after.get(q.qid!)!.difficulty, q.difficulty)
      }
      // 反过来：库里只缺知识点，用只去掉知识点的页面补不了任何东西
      const stripped = await prep(fresh, runs.mathNoKnowledge.page)
      assert.equal(fills(toPreview(stripped, 't')), 0)
    })
  })

  await check('补齐：先入库去掉知识点与难度的页面，再入原页面——预览 fill 与提交 filled 正确，不新增题，已有的不被改', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      assert.deepEqual(commitPages(fresh, freshDir, [await prep(fresh, runs.mathBare.page)]), { added: 23, skipped: 0, filled: 0 })
      assert.ok([...libraryOf(fresh).values()].every((q) => (q.knowledge as unknown[]).length === 0 && q.difficulty === null))
      // 库里已有的三种情形：两样都有 / 只有知识点 / 只有难度（来自更早的入库），补齐不能改动它们
      const qids = runs.math.page.questions.map((q) => q.qid!)
      const before = libraryOf(fresh)
      const oldK = [{ id: 999999, name: '旧知识点', subject: 'czsx' }]
      saveQuestionMeta(fresh, before.get(qids[1])!.id, { knowledge: oldK, difficulty: 0.3 })
      saveQuestionMeta(fresh, before.get(qids[2])!.id, { knowledge: [{ id: 888888, name: '只有知识点', subject: 'czsx' }], difficulty: null })
      saveQuestionMeta(fresh, before.get(qids[3])!.id, { knowledge: [], difficulty: 0.11 })

      const page = await prep(fresh, runs.math.page)
      const preview = toPreview(page, 't')
      assert.ok(preview.questions.every((q) => q.duplicate), '全部已在库')
      assert.equal(preview.questions[1].fill, false, '两样都有，不补')
      assert.equal(fills(preview), 22)
      assert.equal(preview.noKnowledge, 0)
      assert.equal(preview.questions.filter((q) => !q.duplicate).length, 0)
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 0, skipped: 23, filled: 22 })

      const after = libraryOf(fresh)
      assert.equal(after.size, 23, '不新增题')
      for (const q of runs.math.page.questions) {
        const got = after.get(q.qid!)!
        const i = q.order
        if (i === 1) assert.deepEqual({ knowledge: got.knowledge, difficulty: got.difficulty }, { knowledge: oldK, difficulty: 0.3 }, '已有知识点与难度的题不被改')
        else if (i === 2) assert.deepEqual({ knowledge: got.knowledge, difficulty: got.difficulty }, { knowledge: [{ id: 888888, name: '只有知识点', subject: 'czsx' }], difficulty: q.difficulty }, '只补缺的难度，已有知识点不动')
        else if (i === 3) assert.deepEqual({ knowledge: got.knowledge, difficulty: got.difficulty }, { knowledge: q.knowledge, difficulty: 0.11 }, '只补缺的知识点，已有难度不动')
        else assert.deepEqual({ knowledge: got.knowledge, difficulty: got.difficulty }, pageMeta(q), `第 ${i + 1} 题`)
      }
      // 再入一次：没有可补的了；用去掉信息的页面再入，页面读不到就什么也不改
      const again = await prep(fresh, runs.math.page)
      assert.equal(fills(toPreview(again, 't')), 0)
      assert.deepEqual(commitPages(fresh, freshDir, [again]), { added: 0, skipped: 23, filled: 0 })
      const bareAgain = await prep(fresh, runs.mathBare.page)
      assert.equal(fills(toPreview(bareAgain, 't')), 0)
      assert.equal(toPreview(bareAgain, 't').noKnowledge, 23)
      assert.equal(toPreview(bareAgain, 't').noDifficulty, 23)
      assert.deepEqual(commitPages(fresh, freshDir, [bareAgain]), { added: 0, skipped: 23, filled: 0 })
      assert.deepEqual(libraryOf(fresh), after, '库内容不变')
    })
  })

  await check('补齐只算一次：同一次入库里前面出现过的重复题不算；预览之后库里才多出的题，提交时也能补', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      commitPages(fresh, freshDir, [await prep(fresh, runs.mathBare.page)])
      const job = new SeenQuestions()
      const a = await prep(fresh, runs.math.page, job, 0)
      const b = await prep(fresh, runs.math.page, job, 1)
      assert.equal(fills(toPreview(a, 't')), 23)
      assert.equal(fills(toPreview(b, 't')), 0, '同一次入库里前面补过的题，后面重复出现的不再算')
      assert.ok(b.questions.every((q) => q.duplicate && q.repeatInJob))
      assert.deepEqual(commitPages(fresh, freshDir, [a, b]), { added: 0, skipped: 46, filled: 23 })
    })
    await withFreshDb(async (fresh, freshDir) => {
      // pageStale 在库里还没有这些题时做的预览（全是新题）；之后另一次入库把无知识点的版本写进库，再提交 stale
      const emptyDir = makeTempDir('ewb-empty-meta-')
      const emptyDb = openDatabase(emptyDir)
      const stale = await prep(emptyDb, runs.math.page)
      emptyDb.close()
      rmSync(emptyDir, { recursive: true, force: true })
      assert.ok(stale.questions.every((q) => !q.duplicate && !q.fill))
      commitPages(fresh, freshDir, [await prep(fresh, runs.mathBare.page)])
      assert.deepEqual(commitPages(fresh, freshDir, [stale]), { added: 0, skipped: 23, filled: 23 })
      assert.ok([...libraryOf(fresh).values()].every((q) => (q.knowledge as unknown[]).length > 0 && q.difficulty !== null))
    })
  })

  await check('新题与待补齐的题混在一页：单题页先以无信息入库，再入整张试卷——新增 22、补齐 1', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      const bareQuestion = structuredClone(runs.question.page)
      bareQuestion.questions[0].knowledge = []
      bareQuestion.questions[0].difficulty = null
      assert.deepEqual(commitPages(fresh, freshDir, [await prep(fresh, bareQuestion)]), { added: 1, skipped: 0, filled: 0 })
      const page = await prep(fresh, runs.math.page)
      const preview = toPreview(page, 't')
      assert.equal(preview.questions.filter((q) => !q.duplicate).length, 22)
      assert.equal(fills(preview), 1)
      assert.equal(preview.questions.find((q) => q.fill)!.duplicate, true)
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 22, skipped: 1, filled: 1 })
      const stored = libraryOf(fresh)
      assert.equal(stored.size, 23)
      for (const q of runs.math.page.questions) assert.deepEqual({ knowledge: stored.get(q.qid!)!.knowledge, difficulty: stored.get(q.qid!)!.difficulty }, pageMeta(q))
    })
  })

  await check('无题目编号按内容指纹找到库里那道题补齐；补齐写到一半失败，整次入库回滚（新增的题也不留）', async () => {
    await withFreshDb(async (fresh, freshDir) => {
      const noQid = structuredClone(runs.english.page)
      noQid.questions = noQid.questions.slice(0, 3).map((q) => ({ ...q, qid: null, knowledge: [], difficulty: null }))
      assert.deepEqual(commitPages(fresh, freshDir, [await prep(fresh, noQid)]), { added: 3, skipped: 0, filled: 0 })
      const withMeta = structuredClone(runs.english.page)
      withMeta.questions = withMeta.questions.slice(0, 3).map((q) => ({ ...q, qid: null }))
      const page = await prep(fresh, withMeta)
      assert.equal(fills(toPreview(page, 't')), 3)
      assert.deepEqual(commitPages(fresh, freshDir, [page]), { added: 0, skipped: 3, filled: 3 })
      assert.equal(listQuestions(fresh, {}).items.length, 3)
      // 回滚：补齐写到一半失败（知识点表被占住），整次入库一条都不留
      const before = libraryOf(fresh)
      const failing = await prep(fresh, runs.mathBare.page)
      const filling = await prep(fresh, runs.math.page)
      // 先入的 failing 新增 23 道，后一页 filling 的同一批题在提交时才发现已在库、去补难度——触发器让这一步失败
      fresh.exec('CREATE TRIGGER fail_meta BEFORE INSERT ON question_difficulty BEGIN SELECT RAISE(ABORT, \'故意失败\'); END')
      assert.throws(() => commitPages(fresh, freshDir, [failing, filling]), /故意失败/)
      fresh.exec('DROP TRIGGER fail_meta')
      assert.deepEqual(libraryOf(fresh), before)
      assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM questions').get()!.n, 3)
    })
  })
} finally {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
  rmSync(synthDir, { recursive: true, force: true })
}

console.log(`入库测试通过：${passed} 项，证据在 ${evidence}`)
