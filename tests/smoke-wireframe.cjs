// 整页调整（wireframe）无头冒烟：真实 CDP 鼠标事件驱动，验证 srcdoc 渲染 / 抓取 / 拖拽 / 改尺寸 / 历史 / 撤销 / 时间跳转。
// Chrome 稳定版无头模式禁用 --load-extension，故用本地 HTTP + chrome API mock 跑页面层；
// background 消息链路由 tests/wireframe.test.cjs 的 vm 单测覆盖。
// 用法：node smoke-wireframe.cjs <browser-ws-url> [page-origin]
const BROWSER_WS = process.argv[2]
const PAGE_URL = (process.argv[3] || 'http://127.0.0.1:10410') + '/wireframe.html?src=1'

const MOCK_HTML = `<!DOCTYPE html><html><head><style>
body{margin:0;font-family:sans-serif}
h1{margin:0;padding:20px;background:#eee;font-size:24px}
p{padding:12px;margin:0}
button{margin:12px;padding:8px 16px}
.spacer{height:1200px}
.overlap-big{position:absolute;left:0;top:620px;width:400px;height:80px;padding:10px}
.overlap-small{position:absolute;left:200px;top:640px;padding:8px 14px;margin:0}
.mixed{padding:8px;font-size:14px}
.pseudo-title{width:200px;height:28px;font-size:16px}
.pseudo-title::before{content:"伪元素标题"}
.card{background-image:url("data:image/gif;base64,R0lGODlhAQABAIAAAP7//wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==")}
.card-broken{display:block;width:300px;height:100px;background-image:url('/no-such-image.png')}
.card-broken .cb-title{font-size:14px}
.card-hang{display:block;width:300px;height:100px}
.card-hang .ch-title{font-size:14px}
/* 内部滚动容器（ai-bot.cn tab 组件同构）：固定高、内容更高，原页面已滚 210px */
.scroll-pane{position:relative;width:460px;height:120px;overflow:auto;padding:0}
.scroll-pane .sp-card{display:block;width:440px;height:100px;margin:0 0 10px 0;background:#eef;text-decoration:none;color:#111;font-size:14px}
.hclip{width:200px;height:40px;overflow:auto;white-space:nowrap}
.hclip .hc-item{display:inline-block;width:180px;height:30px;font-size:14px}
</style></head><body>
<h1>Smoke Test Page</h1>
<p>First paragraph with some text content here.</p>
<button><span>Click me</span></button>
<div class="mixed">栏目文字<a class="more-link" href="#">更多</a></div>
<a class="card" href="#"><span class="card-title">卡片标题</span><button class="card-go">GO</button></a>
<a class="card-broken" href="#"><span class="cb-title">坏图卡片</span></a>
<a class="card-hang" href="#" style="background-image:url('http://10.255.255.1/hang.png')"><span class="ch-title">慢图卡片</span></a>
<div class="pseudo-title"></div>
<div class="scroll-pane" id="scroll-pane">
<a class="sp-card sp-hidden" href="#">滚出视野的卡</a>
<a class="sp-card sp-shown" href="#">滚动后可见的卡</a>
</div>
<div class="hclip"><span class="hc-item">横向被裁项</span><span class="hc-item">横向可见项</span></div>
<div class="spacer"></div>
<div class="overlap-big">DOM 靠后的大容器，视觉覆盖小按钮</div>
<button class="overlap-small">重叠小按钮</button>
<p>Second paragraph near the bottom.</p>
</body></html>`

// 内部滚动容器的滚动位置随快照一起存（background 采集端同口径）：
// #scroll-pane 已下滚 100px（第一张卡滚出视野），.hclip 已横滚 160px（第一项被裁）。
const SCROLL_STATE = [
  { path: [8], top: 100, left: 0 },
  { path: [9], top: 0, left: 160 }
]

const SNAPSHOT = {
  html: MOCK_HTML, url: 'https://example.com/', title: 'Smoke',
  viewport: { w: 500, h: 800, scrollX: 0, scrollY: 0 }, beforeShot: null, capturedAt: '2026-11-30T16:00:00+08:00',
  scrollState: SCROLL_STATE
}

const CHROME_MOCK = `(function() {
  if (window.chrome && window.chrome.runtime) return
  window.__evts = []
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: (t) => { (window.__clip = window.__clip || []).push(t); return Promise.resolve() } }, configurable: true })
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    window.addEventListener(type, (e) => {
      if (window.__evts.length < 3000) {
        const tgt = (e.target && (e.target.className || e.target.tagName)) || 'none'
        window.__evts.push(type.replace('pointer', 'P') + '@' + Math.round(e.clientX) + ',' + Math.round(e.clientY) +
          ' b=' + e.button + '/' + e.buttons + ' pid=' + e.pointerId + ' t=' + String(tgt).slice(0, 24))
      }
    }, true)
  }
  window.chrome = {
    runtime: {
      sendMessage: (msg) => {
        if (msg.type === 'GET_WIREFRAME_SNAPSHOT') return Promise.resolve(${JSON.stringify(SNAPSHOT)})
        if (msg.type === 'CAPTURE_WIREFRAME_AFTER') return Promise.resolve({ dataUrl: null })
        return Promise.resolve({})
      }
    },
    storage: {
      sync: { get: () => Promise.resolve({ language: 'zh' }) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {} }
    }
  }
})()`

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const api = {
      ws, nextId: 1, pending: new Map(),
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const id = api.nextId++
          api.pending.set(id, { res, rej })
          const msg = { id, method, params }
          if (sessionId) msg.sessionId = sessionId
          ws.send(JSON.stringify(msg))
        })
      }
    }
    ws.onerror = () => reject(new Error('ws error ' + url))
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id && api.pending.has(msg.id)) {
        const { res, rej } = api.pending.get(msg.id)
        api.pending.delete(msg.id)
        msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result)
      }
    }
    ws.onopen = () => resolve(api)
  })
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function evalIn(page, expression) {
  const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails))
  return r.result.value
}

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail !== undefined ? ' | ' + detail : ''))
}

async function main() {
  const browser = await connect(BROWSER_WS)

  // 1. 开页面（about:blank）→ attach → 注入 chrome mock → 导航到 wireframe.html
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Network.enable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })  // 改 wireframe.js 后重跑必须禁缓存（http.server 无 Cache-Control，Chrome 启发式缓存会拿旧 JS）
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CHROME_MOCK })
  await page.send('Page.navigate', { url: PAGE_URL })
  await sleep(8000)  // 等待 srcdoc load + capture()（夹具含挂起资源时 probe load 走 6s 兜底）

  // 3. 抓取结果
  const blockCount = await evalIn(page, 'document.querySelectorAll(".block").length')
  check('线框块抓取数量（预期 16：h1/p/button/span/mixed文字/更多/卡片a/卡片GO/坏图卡片a/慢图卡片a/pseudo/滚动后可见卡/横向可见项/overlap div/overlap button/p2）', blockCount === 16, 'got ' + blockCount)
  const countText = await evalIn(page, 'document.getElementById("block-count").textContent')
  check('画布头计数文案', /16/.test(String(countText)), countText)
  // 混合容器（<div>栏目文字<a>更多</a></div>）与伪元素标题必须各有块（防回归：曾整块丢字）
  const blockTexts = await evalIn(page, `(()=>{
    return Array.from(document.querySelectorAll(".block")).map(b => {
      const chip = b.querySelector(".tag-chip")
      return b.textContent.replace(chip.textContent, "").trim()
    })
  })()`)
  check('混合容器自有文字独立成块（"栏目文字"）', blockTexts.includes('栏目文字'), JSON.stringify(blockTexts))
  check('混合容器内链接独立成块（"更多"）', blockTexts.includes('更多'))
  check('伪元素 ::before content 成块（"伪元素标题"）', blockTexts.includes('伪元素标题'))
  const histEmpty = await evalIn(page, 'document.querySelector("#history-list li").textContent')
  check('空历史占位文案', histEmpty.includes('还没有操作') || /No changes/i.test(histEmpty), histEmpty)
  const chipText = await evalIn(page, 'document.querySelector(".block.tag-h1 .tag-chip").textContent')
  check('编号 chip（#1 h1）', /^#1 h1/.test(chipText), chipText)
  // 编号 chip 默认隐藏，「编号」按钮切换显示
  const chipHidden = await evalIn(page, 'document.querySelector(".block.tag-h1 .tag-chip").offsetParent === null')
  check('编号 chip 默认隐藏', chipHidden === true)
  await evalIn(page, 'document.getElementById("btn-chips").click()')
  await sleep(150)
  const chipShown = await evalIn(page, 'document.querySelector(".block.tag-h1 .tag-chip").offsetParent !== null && document.getElementById("btn-chips").classList.contains("on")')
  check('「编号」按钮点开：chip 显示且按钮高亮', chipShown === true)
  await evalIn(page, 'document.getElementById("btn-chips").click()')
  await sleep(150)
  // UI 库标准结构 <button><span>文字</span></button>：button 块必须显示内层文字（防回归：曾有整体丢字 bug）
  const spanTexts = await evalIn(page, `(()=>{return Array.from(document.querySelectorAll(".block.tag-span")).map(x=>{const c=x.querySelector(".tag-chip");return x.textContent.replace(c.textContent,"").trim()})})()`)
  check('button 内层 span 文字独立成块（"Click me"）', spanTexts.includes('Click me'), JSON.stringify(spanTexts))
  const btnDup = await evalIn(page, `(()=>{return Array.from(document.querySelectorAll(".block.tag-button")).some(x=>x.textContent.includes("Click me"))})()`)
  check('按钮框不再重复内层文字（无重影）', btnDup === false)
  // 原子链接：卡片 <a> 整体一个块（标题文字在精确位置），内部 GO 按钮独立成块，标题 span 不再产生碎块
  const cardBlock = await evalIn(page, `(()=>{const b=Array.from(document.querySelectorAll('.block.tag-a')).find(x=>x.textContent.includes('卡片标题'));if(!b)return null;const c=b.querySelector('.tag-chip');return {text:b.textContent.replace(c.textContent,'').trim(), cls:b.className}})()`)
  check('原子链接：卡片 a 块承载标题文字', !!(cardBlock && cardBlock.text === '卡片标题'), JSON.stringify(cardBlock))
  const cardSpanDup = await evalIn(page, `(()=>{return Array.from(document.querySelectorAll('.block.tag-span')).some(x=>x.textContent.includes('卡片标题'))})()`)
  check('原子链接：卡片标题 span 不再产生碎块', cardSpanDup === false)
  const cardGo = await evalIn(page, `(()=>{const b=Array.from(document.querySelectorAll('.block.tag-button')).find(x=>x.textContent.includes('GO'));return !!b})()`)
  check('原子链接：卡片内 GO 按钮保留独立块', cardGo === true)
  // 卡片块的尺寸 = 整个 <a>（不是标题文字的小块）
  const cardRect = await evalIn(page, `(()=>{
    const probeDoc = document.getElementById('probe').contentDocument
    const a = probeDoc.querySelector('a.card')
    const ra = a.getBoundingClientRect()
    const b = Array.from(document.querySelectorAll('.block.tag-a')).find(x=>x.textContent.includes('卡片标题'))
    const rb = b.getBoundingClientRect()
    return { aW: Math.round(ra.width), bW: Math.round(rb.width), aH: Math.round(ra.height), bH: Math.round(rb.height) }
  })()`)
  check('原子链接：卡片块尺寸=整个卡片', Math.abs(cardRect.aW - cardRect.bW) < 2 && Math.abs(cardRect.aH - cardRect.bH) < 2, JSON.stringify(cardRect))
  // 视觉重叠（DOM 靠后的大容器 vs 小按钮）：小块必须浮在上层可点可拖（防回归：曾按 DOM 序渲染导致大块盖小块）
  const overlapHit = await evalIn(page, `(()=>{
    const small = Array.from(document.querySelectorAll(".block.tag-button")).find(b => b.textContent.includes("重叠小按钮"))
    const r = small.getBoundingClientRect()
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return hit === small
  })()`)
  check('重叠区域：小按钮块在大容器块之上可点', overlapHit === true)
  const probeDoc = await evalIn(page, '!!document.getElementById("probe").contentDocument.body.querySelector("h1")')
  check('srcdoc 快照 iframe 渲染出原页面', probeDoc === true)

  // 3.5 内部滚动容器：快照必须还原 scrollTop/Left，否则被裁内容露出来（多抓块）+ 可见内容整体位移
  const scrollState = await evalIn(page, `(()=>{
    const d = document.getElementById('probe').contentDocument
    const pane = d.getElementById('scroll-pane')
    const hclip = d.querySelector('.hclip')
    const shown = d.querySelector('.sp-shown')
    const hidden = d.querySelector('.sp-hidden')
    const pr = pane.getBoundingClientRect(), sr = shown.getBoundingClientRect(), hr = hidden.getBoundingClientRect()
    const texts = Array.from(document.querySelectorAll('.block')).map(b => b.textContent.replace(b.querySelector('.tag-chip').textContent,'').trim())
    const shownBlock = Array.from(document.querySelectorAll('.block.tag-a')).find(b => b.textContent.includes('滚动后可见的卡'))
    return {
      paneTop: pane.scrollTop, hclipLeft: hclip.scrollLeft,
      shownInside: sr.top >= pr.top - 1 && sr.bottom <= pr.bottom + 1,
      hiddenOutside: hr.bottom <= pr.top + 1,
      hasShown: texts.some(t => t.includes('滚动后可见的卡')),
      hasHidden: texts.some(t => t.includes('滚出视野的卡')),
      hasHcVisible: texts.some(t => t === '横向可见项'),
      hasHcClipped: texts.some(t => t === '横向被裁项'),
      blockTop: shownBlock ? parseFloat(shownBlock.style.top) : null,
      elTop: Math.round(sr.y)
    }
  })()`)
  check('内部滚动：纵向 scrollTop 还原（100）', scrollState.paneTop === 100, JSON.stringify(scrollState))
  check('内部滚动：横向 scrollLeft 还原（160）', scrollState.hclipLeft === 160, 'left=' + scrollState.hclipLeft)
  check('内部滚动：可见卡仍在容器可视区内（位置与原页面一致）', scrollState.shownInside === true)
  check('内部滚动：滚出视野的卡不产生块（不多抓）', scrollState.hasHidden === false && scrollState.hiddenOutside === true, JSON.stringify(scrollState))
  check('内部滚动：滚动后可见的卡有块且坐标对齐元素', scrollState.hasShown === true && Math.abs(scrollState.blockTop - scrollState.elTop) <= 8, JSON.stringify(scrollState))
  check('横向裁剪：被裁项不产生块、可见项保留', scrollState.hasHcClipped === false && scrollState.hasHcVisible === true, JSON.stringify(scrollState))

  // 4. 模拟拖拽第一个块（中心按住 → 移动 80px → 抬起）
  const b1 = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-h1");const r=b.getBoundingClientRect();return {x:r.x+r.width/2, y:r.y+r.height/2, left:parseFloat(b.style.left), top:parseFloat(b.style.top)}})()')
  const mouse = async (type, x, y, buttons, modifiers = 0) => page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mousePressed' || type === 'mouseReleased' ? 'left' : 'none', buttons: buttons || 0, modifiers, clickCount: type.includes('Pressed') || type.includes('Released') ? 1 : 0 })
  await mouse('mouseMoved', b1.x, b1.y, 0)
  await mouse('mousePressed', b1.x, b1.y, 1)
  for (let step = 1; step <= 8; step++) {
    await mouse('mouseMoved', b1.x + step * 10, b1.y + step * 10, 1)
    await sleep(30)
  }
  await mouse('mouseReleased', b1.x + 80, b1.y + 80, 0)
  await sleep(300)
  const b1After = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-h1");return {left:parseFloat(b.style.left), top:parseFloat(b.style.top)}})()')
  check('拖拽 80px 吸附后位置（x/y 各 +80）', b1After.left === b1.left + 80 && b1After.top === b1.top + 80, JSON.stringify(b1After))
  const histCount = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
  check('历史列表新增 1 条真实记录', histCount === 1, 'got ' + histCount)
  const undoEnabled = await evalIn(page, '!document.getElementById("btn-undo").disabled')
  check('撤销按钮可用', undoEnabled)
  const intent = await evalIn(page, 'document.getElementById("intent-box").value')
  check('意图文本生成（含移动描述）', /右移/.test(intent) || /右/.test(intent), JSON.stringify(intent))

  // 5. 撤销 → h1 回原位；再重做 → h1 回 (+80,+80)
  await evalIn(page, 'document.getElementById("btn-undo").click()')
  await sleep(150)
  const b1Undo = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-h1").style.left)')
  check('撤销后 h1 回到初始位置', b1Undo === b1.left, 'left=' + b1Undo)
  await evalIn(page, 'document.getElementById("btn-redo").click()')
  await sleep(150)
  const b1Redo = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-h1").style.left)')
  check('重做后 h1 回到拖动后位置', b1Redo === b1After.left, 'left=' + b1Redo)

  // 6. 撤销 h1 移动后再改尺寸（避免移动后的 h1 以 z-index:10 挡住 p 的右下角）
  await evalIn(page, 'document.getElementById("btn-undo").click()')
  await sleep(150)
  const b2 = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-p");const r=b.getBoundingClientRect();return {x:r.right-2, y:r.bottom-2, w:parseFloat(b.style.width), h:parseFloat(b.style.height)}})()')
  const hitEl = await evalIn(page, 'document.elementFromPoint(' + b2.x + ', ' + b2.y + ')?.className || "none"')
  check('resize 起点 hit-test 命中 p 块', String(hitEl).includes('block'), hitEl)
  await mouse('mouseMoved', b2.x, b2.y, 0)
  await mouse('mousePressed', b2.x, b2.y, 1)
  for (let step = 1; step <= 4; step++) {
    await mouse('mouseMoved', b2.x + step * 10, b2.y + step * 6, 1)
    await sleep(30)
  }
  await mouse('mouseReleased', b2.x + 40, b2.y + 24, 0)
  await sleep(300)
  const b2After = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-p");return {w:parseFloat(b.style.width), h:parseFloat(b.style.height)}})()')
  const expectW = 500 + 40 + (8 - (500 + 40) % 8) % 8  // snap(540) = 544
  const expectH = 42 + 24 - ((42 + 24) % 8)            // snap(66) = 64
  check('边缘改尺寸（吸附后 w+44, h+22）', b2After.w === expectW && b2After.h === expectH, JSON.stringify(b2After))
  const histCount2 = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
  check('undo 到底后新操作截断旧历史（只剩 resize 1 条）', histCount2 === 1, 'got ' + histCount2)
  const redoDisabled = await evalIn(page, 'document.getElementById("btn-redo").disabled')
  check('历史截断后重做不可用', redoDisabled === true)
  const intent2 = await evalIn(page, 'document.getElementById("intent-box").value')
  check('意图文本含尺寸变化', /宽/.test(intent2) && /高/.test(intent2), JSON.stringify(intent2))

  // 7. 撤销 resize → 尺寸恢复、h1 保持已撤销状态
  await evalIn(page, 'document.getElementById("btn-undo").click()')
  await sleep(200)
  const b2Undo = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-p");return {w:parseFloat(b.style.width), h:parseFloat(b.style.height)}})()')
  check('撤销后尺寸恢复', b2Undo.w === b2.w && b2Undo.h === b2.h, JSON.stringify(b2Undo))
  const b1Still = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-h1").style.left)')
  check('撤销 resize 不影响 h1 的状态', b1Still === b1.left, 'left=' + b1Still)

  // 8. 时间跳转：点击历史条目 1（resize 步）跳回该状态，再 undo 回初始
  const liCount = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
  if (liCount >= 1) {
    await evalIn(page, 'document.getElementById("btn-undo").click()')
    await sleep(200)
    const b2Undo2 = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-p").style.width)')
    check('撤销后 p 恢复初始宽', b2Undo2 === 500, 'w=' + b2Undo2)
    await evalIn(page, 'document.querySelector("#history-list li").click()')
    await sleep(200)
    const b2Jump = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-p");return {w:parseFloat(b.style.width), h:parseFloat(b.style.height)}})()')
    check('点击历史条目跳转：p 尺寸恢复为改后值', b2Jump.w === expectW && b2Jump.h === expectH, JSON.stringify(b2Jump))
    const h1Jump = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-h1").style.left)')
    check('跳转后 h1 保持初始位置（移动已被截断出历史）', h1Jump === b1.left, 'left=' + h1Jump)
  }

  // 9. 半透明模式：快照垫底、线框半透明覆盖，切换后交互仍正常
  await evalIn(page, 'document.getElementById("btn-mode-overlay").click()')
  await sleep(200)
  const overlayState = await evalIn(page, `(()=>{
    const probe = document.getElementById('probe')
    const vp = document.querySelector('.canvas-viewport')
    const canvas = document.getElementById('canvas')
    const probeRect = probe.getBoundingClientRect()
    const canvasRect = canvas.getBoundingClientRect()
    return {
      bodyMode: document.body.classList.contains('mode-overlay'),
      probeInViewport: vp.contains(probe) && probe.parentElement === vp,
      aligned: Math.abs(probeRect.left - canvasRect.left) < 1 && Math.abs(probeRect.top - canvasRect.top) < 1,
      canvasTransparent: getComputedStyle(canvas).backgroundColor === 'rgba(0, 0, 0, 0)',
      sameWidth: Math.abs(probeRect.width - canvasRect.width) < 1
    }
  })()`)
  check('半透明：模式类生效', overlayState.bodyMode === true)
  check('半透明：快照移入画布滚动容器下层', overlayState.probeInViewport === true)
  check('半透明：快照与画布左上角像素对齐', overlayState.aligned === true)
  check('半透明：画布背景透明（露出原页面）', overlayState.canvasTransparent === true)
  check('半透明：快照与画布等宽', overlayState.sameWidth === true, JSON.stringify(overlayState))
  // 蒙版层：canvas::before 整页灰色蒙版，块画在蒙版上；滑杆调蒙版浓度，切回左右隐藏
  const maskAlphaAt = () => evalIn(page, `(()=>{const m=getComputedStyle(document.getElementById('canvas'),'::before').backgroundColor.match(/([\\d.]+)\\)$/);return m?parseFloat(m[1]):0})()`)
  const maskDefault = await maskAlphaAt()
  check('半透明：默认蒙版浓度 0.6', Math.abs(maskDefault - 0.6) < 0.01, 'mask=' + maskDefault)
  await evalIn(page, `(()=>{const s=document.getElementById('ov-alpha');s.value=90;s.dispatchEvent(new Event('input'))})()`)
  await sleep(150)
  const maskHigh = await maskAlphaAt()
  check('半透明：滑杆调蒙版浓度生效（0.9）', Math.abs(maskHigh - 0.9) < 0.01, 'mask=' + maskHigh)
  // 文字重叠：镜像文字必须与原页面文字严丝合缝（±3px），否则出现"两个标题"重影
  //（iframe 里 Range 返回 iframe 本地坐标，需加上 probe 在窗口里的偏移再比）
  const overlapDelta = await evalIn(page, `(()=>{
    const probe = document.getElementById('probe')
    const pr = probe.getBoundingClientRect()
    const probeDoc = probe.contentDocument
    const h1 = probeDoc.querySelector('h1')
    const range = probeDoc.createRange()
    range.selectNodeContents(h1)
    const t = range.getBoundingClientRect()
    const m = document.querySelector('.block.tag-h1 .mirror').getBoundingClientRect()
    return { dx: Math.abs(m.x - (t.x + pr.x)), dy: Math.abs(m.y - (t.y + pr.y)) }
  })()`)
  check('半透明：块文字与原页面文字重叠（±3px）', overlapDelta.dx < 3 && overlapDelta.dy < 3, JSON.stringify(overlapDelta))
  const mirrorColor = await evalIn(page, `(()=>{
    const probeDoc = document.getElementById('probe').contentDocument
    const c = probeDoc.defaultView.getComputedStyle(probeDoc.querySelector('h1')).color
    const m = getComputedStyle(document.querySelector('.block.tag-h1 .mirror')).color
    return { original: c, mirror: m, same: c === m }
  })()`)
  check('半透明：镜像文字用原文字颜色', mirrorColor.same === true, JSON.stringify(mirrorColor))
  const overlayHit = await evalIn(page, `(()=>{
    const b = document.querySelector('.block.tag-h1')
    const r = b.getBoundingClientRect()
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b
  })()`)
  check('半透明：块仍可命中（线框层在原页面之上）', overlayHit === true)
  // 半透明模式下拖拽仍写入历史
  const histBeforeOverlayDrag = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
  const h1LeftBefore = await evalIn(page, 'parseFloat(document.querySelector(".block.tag-h1").style.left)')
  {
    const c = await evalIn(page, '(()=>{const b=document.querySelector(".block.tag-h1");const r=b.getBoundingClientRect();return {x:r.x+r.width/2, y:r.y+r.height/2}})()')
    await mouse('mouseMoved', c.x, c.y, 0)
    await mouse('mousePressed', c.x, c.y, 1)
    for (let s = 1; s <= 6; s++) await mouse('mouseMoved', c.x + 80 * s / 6, c.y + 80 * s / 6, 1)
    await mouse('mouseReleased', c.x + 80, c.y + 80, 0)
    await sleep(250)
  }
  const overlayDrag = await evalIn(page, `(()=>({
    left: parseFloat(document.querySelector('.block.tag-h1').style.left),
    hist: document.querySelectorAll("#history-list li:not(.muted)").length
  }))()`)
  check('半透明：拖拽生效且入历史', overlayDrag.left === h1LeftBefore + 80 && overlayDrag.hist === histBeforeOverlayDrag + 1, JSON.stringify(overlayDrag))
  // 切回左右模式（先滚画布到 200：切回时快照应自动对齐到同一滚动位置——验证 setMode 对齐语句真实执行）
  await evalIn(page, 'document.querySelector(".canvas-viewport").scrollTop = 200')
  await evalIn(page, 'document.getElementById("btn-mode-side").click()')
  await sleep(200)
  const backSide = await evalIn(page, `(()=>{
    const probe = document.getElementById('probe')
    return {
      bodyMode: document.body.classList.contains('mode-overlay'),
      probeHome: !!probe.closest('.snapshot-scroll'),
      sideOn: document.getElementById('btn-mode-side').classList.contains('on'),
      snapTop: document.querySelector('.snapshot-scroll').scrollTop
    }
  })()`)
  check('切回左右：快照回原面板、高亮正确', backSide.bodyMode === false && backSide.probeHome === true && backSide.sideOn === true, JSON.stringify(backSide))
  check('切回左右：滚动位置自动对齐（200）', backSide.snapTop === 200, 'snapTop=' + backSide.snapTop)
  // iframe 移回左面板会被浏览器强制重载 → 内部滚动归零；load 后必须重新还原，否则又对不上
  await sleep(600)
  const afterReload = await evalIn(page, `(()=>{const d=document.getElementById('probe').contentDocument;return {top:d.getElementById('scroll-pane').scrollTop,left:d.querySelector('.hclip').scrollLeft}})()`)
  check('切模式后 iframe 重载：内部滚动位置重新还原', afterReload.top === 100 && afterReload.left === 160, JSON.stringify(afterReload))
  const sliderHidden = await evalIn(page, 'document.getElementById("ov-alpha").offsetParent === null')
  check('切回左右：浓度滑杆隐藏', sliderHidden === true)

  // 10. 多选：Ctrl+点击加选，拖动整组一起动，一条历史整组撤销
  {
    // 动态挑两个"中心点可命中自身"的干净块 A/B（重叠区命中最上层小块是预期行为，不能写死目标；
    // Ctrl+点击走页面内合成 PointerEvent——CDP 长序列下 modifiers 递送不稳，测的是同一处理器）
    const picked = await evalIn(page, `(()=>{
      const picked = []
      for (const b of document.querySelectorAll('.block')) {
        if (picked.length >= 2) break
        const r = b.getBoundingClientRect()
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        if (document.elementFromPoint(x, y) === b) { b.dataset.seltest = picked.length === 0 ? 'a' : 'b'; picked.push(b) }
      }
      return picked.length
    })()`)
    check('多选：存在两个干净可点的块', picked === 2, 'picked=' + picked)
    const qa = 'document.querySelector(".block[data-seltest=a]")'
    const qb = 'document.querySelector(".block[data-seltest=b]")'
    const ctrlClick = (sel) => evalIn(page, `(()=>{
      const b = ${sel}
      const r = b.getBoundingClientRect()
      b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 9, isPrimary: true, ctrlKey: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9 }))
      return document.querySelectorAll('.block.selected').length
    })()`)
    const centerOf = (sel) => evalIn(page, `(()=>{const b=${sel};const r=b.getBoundingClientRect();return {x:r.x+r.width/2, y:r.y+r.height/2}})()`)
    const leftOf = (sel) => evalIn(page, `parseFloat(${sel}.style.left)`)
    // 单击 A 单选
    const ca = await centerOf(qa)
    await mouse('mouseMoved', ca.x, ca.y, 0)
    await mouse('mousePressed', ca.x, ca.y, 1)
    await mouse('mouseReleased', ca.x, ca.y, 0)
    await sleep(150)
    const soloSel = await evalIn(page, 'document.querySelectorAll(".block.selected").length')
    const aSolo = await evalIn(page, `${qa}.classList.contains('selected')`)
    check('多选：单击只选一个（且是点中的那个）', soloSel === 1 && aSolo, 'selected=' + soloSel)
    // Ctrl+点击 B 加选
    const afterAdd = await ctrlClick(qb)
    await sleep(150)
    check('多选：Ctrl+点击加选到 2 个', afterAdd === 2, 'selected=' + afterAdd)
    // 拖 A：整组一起动，一条历史
    const histBeforeGroup = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
    const aLeft0 = await leftOf(qa)
    const bLeft0 = await leftOf(qb)
    const ca2 = await centerOf(qa)
    await mouse('mouseMoved', ca2.x, ca2.y, 0)
    await mouse('mousePressed', ca2.x, ca2.y, 1)
    for (let s = 1; s <= 6; s++) await mouse('mouseMoved', ca2.x + 80 * s / 6, ca2.y + 80 * s / 6, 1)
    await mouse('mouseReleased', ca2.x + 80, ca2.y + 80, 0)
    await sleep(250)
    const groupMove = await evalIn(page, `(()=>({
      a: parseFloat(document.querySelector(".block[data-seltest=a]").style.left),
      b: parseFloat(document.querySelector(".block[data-seltest=b]").style.left),
      hist: document.querySelectorAll("#history-list li:not(.muted)").length,
      label: document.querySelector('#history-list li:last-child span:nth-child(2)').textContent
    }))()`)
    check('多选：拖一个整组位移（各 +80）', groupMove.a === aLeft0 + 80 && groupMove.b === bLeft0 + 80, JSON.stringify(groupMove))
    check('多选：一条历史记录（标签含元素数）', groupMove.hist === histBeforeGroup + 1 && /2/.test(groupMove.label), JSON.stringify(groupMove))
    const groupIntent = await evalIn(page, 'document.getElementById("intent-box").value')
    check('多选：意图文本含组内两个元素', groupIntent.includes('右移 80px') && groupIntent.includes('、'), JSON.stringify(groupIntent))
    // 撤销整组一步
    await evalIn(page, 'document.getElementById("btn-undo").click()')
    await sleep(200)
    const groupUndo = await evalIn(page, `(()=>({
      a: parseFloat(document.querySelector(".block[data-seltest=a]").style.left),
      b: parseFloat(document.querySelector(".block[data-seltest=b]").style.left)
    }))()`)
    check('多选：撤销整组一步回位', groupUndo.a === aLeft0 && groupUndo.b === bLeft0, JSON.stringify(groupUndo))
    await evalIn(page, 'document.getElementById("btn-redo").click()')
    await sleep(200)
    // Ctrl+再点 A：移出多选
    const afterToggle = await ctrlClick(qa)
    await sleep(150)
    const toggleState = await evalIn(page, `(()=>({
      total: document.querySelectorAll('.block.selected').length,
      a: document.querySelector(".block[data-seltest=a]").classList.contains('selected'),
      b: document.querySelector(".block[data-seltest=b]").classList.contains('selected')
    }))()`)
    check('多选：Ctrl+再点移出选中', afterToggle === 1 && toggleState.a === false && toggleState.b === true, JSON.stringify(toggleState))
    // 点空白清空（页面内合成事件，视口无关）
    const cleared = await evalIn(page, `(()=>{
      const c = document.getElementById('canvas')
      c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 8, isPrimary: true, clientX: 5, clientY: 5 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 8 }))
      return document.querySelectorAll('.block.selected').length
    })()`)
    check('多选：点空白处清空选择', cleared === 0, 'selected=' + cleared)
  }

  // 11. 左右模式滚动同步：滚任一边，另一边跟随（目标值视口无关：取可滚动范围内再断言两边相等）
  await evalIn(page, '(()=>{const el=document.querySelector(".snapshot-scroll");el.scrollTop=Math.min(300,el.scrollHeight-el.clientHeight)})()')
  await sleep(150)
  const expected1 = await evalIn(page, 'document.querySelector(".snapshot-scroll").scrollTop')
  const syncFromSnapshot = await evalIn(page, 'document.querySelector(".canvas-viewport").scrollTop')
  check('滚动同步：滚快照画布跟随', syncFromSnapshot === expected1 && expected1 > 0, 'expected=' + expected1 + ' got=' + syncFromSnapshot)
  await evalIn(page, '(()=>{const el=document.querySelector(".canvas-viewport");el.scrollTop=Math.min(500,el.scrollHeight-el.clientHeight)})()')
  await sleep(150)
  const expected2 = await evalIn(page, 'document.querySelector(".canvas-viewport").scrollTop')
  const syncFromCanvas = await evalIn(page, 'document.querySelector(".snapshot-scroll").scrollTop')
  check('滚动同步：滚画布快照跟随', syncFromCanvas === expected2 && expected2 > expected1, 'expected=' + expected2 + ' got=' + syncFromCanvas)

  // 11.6 竞态：慢图卡片在探测超时窗口内被拖动 → 超时=保持整卡不动，用户拖拽不被回滚、历史不被污染
  await evalIn(page, 'document.querySelector(".canvas-viewport").scrollTop = 0')
  await sleep(150)
  const hang = await evalIn(page, '(()=>{const b=Array.from(document.querySelectorAll(".block.tag-a")).find(x=>x.textContent.includes("慢图卡片"));const r=b.getBoundingClientRect();return {x:r.x+r.width/2, y:r.y+r.height/2, left:parseFloat(b.style.left)}})()')
  await mouse('mouseMoved', hang.x, hang.y, 0)
  await mouse('mousePressed', hang.x, hang.y, 1)
  for (let s = 1; s <= 6; s++) await mouse('mouseMoved', hang.x + 80 * s / 6, hang.y, 1)
  await mouse('mouseReleased', hang.x + 80, hang.y, 0)
  await sleep(3200)
  const hangAfter = await evalIn(page, '(()=>{const b=Array.from(document.querySelectorAll(".block.tag-a")).find(x=>x.textContent.includes("慢图卡片"));return {left:parseFloat(b.style.left), w:parseFloat(b.style.width)}})()')
  check('竞态：慢图卡片超时保持整卡、拖拽不回滚', hangAfter.left === hang.left + 80 && hangAfter.w === 300, JSON.stringify({ before: hang.left, after: hangAfter }))

  // 12. 纠错断言里补充：缩块不产生伪造历史条目（坏图卡从未被操作 → 不进意图；慢图卡只有真实右移、无伪造 resize）
  const noFake = await evalIn(page, '(()=>{const t=document.getElementById("intent-box").value;return { phantomResize: /宽 300 →/.test(t), hangFake: /慢图卡片宽 300/.test(t), hangRealMove: t.includes("慢图卡片") }})()')
  check('幻影卡片：缩块不产生伪造意图条目', noFake.phantomResize === false && noFake.hangFake === false && noFake.hangRealMove === true, JSON.stringify(noFake))

  // 12. 纠错：右键块 → 复制识别报告（含原始 HTML + 抓取诊断）；意图包带诊断
  // 先切半透明再切回左右：probe iframe 会被强制重载，验证报告仍能取到有效原始元素（防回归：曾全是 0/空）
  await evalIn(page, 'document.getElementById("btn-mode-overlay").click()')
  await sleep(150)
  await evalIn(page, 'document.getElementById("btn-mode-side").click()')
  await sleep(500)
  const report = await evalIn(page, `(async () => {
    const b = document.querySelector('.block[data-seltest=a]') || document.querySelector('.block')
    const r = b.getBoundingClientRect()
    b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 4, clientY: r.y + 4 }))
    await new Promise(r => setTimeout(r, 100))
    const open = document.getElementById('ctx-menu').classList.contains('open')
    document.getElementById('ctx-report').click()
    await new Promise(r => setTimeout(r, 200))
    const clips = window.__clip || []
    let parsed = null
    try { parsed = JSON.parse(clips[clips.length - 1]) } catch {}
    return { open, clips: clips.length, parsed }
  })()`)
  check('纠错：右键块弹出识别菜单', report.open === true)
  check('纠错：报告复制成功且含块信息/原始HTML/抓取诊断（iframe 重载后仍有效）',
    !!(report.parsed && report.parsed.block && report.parsed.block.selector &&
       report.parsed.original && !report.parsed.original.stale &&
       report.parsed.original.outerHTML && report.parsed.original.rect.w > 0 &&
       report.parsed.capture && typeof report.parsed.capture.truncated === 'boolean'),
    JSON.stringify(report.parsed).slice(0, 160))
  await evalIn(page, 'document.getElementById("btn-copy").click()')
  await sleep(800)
  const intentDiag = await evalIn(page, `(()=>{const c=window.__clip||[];const p=JSON.parse(c[c.length-1]);return p.diagnostics})()`)
  check('纠错：意图包带抓取诊断（未截断）', !!(intentDiag && typeof intentDiag.blocks === 'number' && intentDiag.truncated === false), JSON.stringify(intentDiag))
  check('纠错：诊断口径——phantomShrunk=1 / pseudoBlocks=1',
    intentDiag && intentDiag.phantomShrunk === 1 && intentDiag.pseudoBlocks === 1, JSON.stringify(intentDiag))
  check('诊断：内部滚动还原计数上报（restored=2 / missed=0）',
    intentDiag && intentDiag.scrollRestored === 2 && intentDiag.scrollMissed === 0, JSON.stringify(intentDiag))

  // 11.5 幻影卡片：背景图加载失败的链接卡，块缩到文字矩形（页面上看不见整卡，就不框整卡）
  await sleep(3000)
  const phantom = await evalIn(page, `(()=>{
    const probeDoc = document.getElementById('probe').contentDocument
    const span = probeDoc.querySelector('.cb-title')
    const spanRect = span.getBoundingClientRect()
    const b = Array.from(document.querySelectorAll('.block.tag-a')).find(x => x.textContent.includes('坏图卡片'))
    const br = b.getBoundingClientRect()
    const a = probeDoc.querySelector('a.card-broken')
    const ar = a.getBoundingClientRect()
    return { spanW: Math.round(spanRect.width), blockW: Math.round(br.width), aW: Math.round(ar.width) }
  })()`)
  check('幻影卡片：背景图加载失败缩到文字矩形', Math.abs(phantom.blockW - phantom.spanW) < 4 && phantom.blockW < phantom.aW, JSON.stringify(phantom))
  const goodCardIntact = await evalIn(page, `(()=>{
    const b = Array.from(document.querySelectorAll('.block.tag-a')).find(x => x.textContent.includes('卡片标题'))
    const probeDoc = document.getElementById('probe').contentDocument
    const a = probeDoc.querySelector('a.card')
    return Math.abs(b.getBoundingClientRect().width - a.getBoundingClientRect().width) < 2
  })()`)
  check('幻影卡片：正常卡片不受影响（仍整卡大小）', goodCardIntact === true)

  const failed = results.filter(r => !r.ok)
  console.log('---')
  // 调试：pointer 事件流（最后 40 条）
  try {
    const evts = await evalIn(page, '(window.__evts || []).filter(s => s.startsWith("DBG") || (s[0] === "P" && (s.slice(0, 7) === "Pdown@" || s.slice(0, 5) === "Pup@"))).join("\\n") + "\\n---MOVES-TAIL---\\n" + (window.__evts || []).slice(-12).join("\\n")')
    if (failed.length > 0) console.log('EVENT TAIL:\n' + evts)
  } catch {}
  console.log(`SMOKE ${failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED'} (${results.length - failed.length}/${results.length})`)
  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => { console.error('SMOKE ERROR', e.message); process.exit(2) })
