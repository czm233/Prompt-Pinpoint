// 意图包端到端冒烟：真实拖拽三个块（构造聚类/对齐场景）→ 点「复制意图包」→
// 校验剪贴板捕获的 JSON 符合 SPEC §5 下游契约 + 截图下载触发。
// 用法：node smoke-intent.cjs <browser-ws-url> [page-origin]
const BROWSER_WS = process.argv[2]
const PAGE_URL = (process.argv[3] || 'http://127.0.0.1:10410') + '/wireframe.html?src=1'

const MOCK_HTML = `<!DOCTYPE html><html><head><style>
body{margin:0;font-family:sans-serif}
h1{margin:0;padding:20px;background:#eee;font-size:24px}
p{padding:12px;margin:0}
button{margin:12px;padding:8px 16px}
.spacer{height:400px}
</style></head><body>
<h1>Smoke Test Page</h1>
<p>First paragraph with some text content here.</p>
<button>Click me</button>
<div class="spacer"></div>
<p>Second paragraph near the bottom.</p>
</body></html>`

// 1x1 透明 PNG，充当 after 截图
const FAKE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const SNAPSHOT = {
  html: MOCK_HTML, url: 'https://example.com/page', title: 'Smoke',
  viewport: { w: 500, h: 800, scrollX: 0, scrollY: 0 }, beforeShot: null, capturedAt: '2026-11-30T16:00:00+08:00'
}

const CHROME_MOCK = `(function() {
  if (window.chrome && window.chrome.runtime) return
  window.__downloads = []
  // 拦截 a[download].click()：记录文件名但不真下载
  // （无头实例未设独立下载目录，默认下载目录是真实 ~/Downloads，不能污染）
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function() {
    if (this.download) { window.__downloads.push(this.download); return }
    return origClick.call(this)
  }
  if (navigator.clipboard) {
    navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve() }
  }
  window.chrome = {
    runtime: {
      sendMessage: (msg) => {
        if (msg.type === 'GET_WIREFRAME_SNAPSHOT') return Promise.resolve(${JSON.stringify(SNAPSHOT)})
        if (msg.type === 'CAPTURE_WIREFRAME_AFTER') return Promise.resolve({ dataUrl: ${JSON.stringify(FAKE_PNG)} })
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

async function dragBlock(page, mouse, blockIndex, dx, dy) {
  const b = await evalIn(page, `(()=>{const b=document.querySelectorAll(".block")[${blockIndex}];const r=b.getBoundingClientRect();return {x:r.x+r.width/2, y:r.y+r.height/2}})()`)
  await mouse('mouseMoved', b.x, b.y, 0)
  await mouse('mousePressed', b.x, b.y, 1)
  const steps = 6
  for (let s = 1; s <= steps; s++) {
    await mouse('mouseMoved', b.x + dx * s / steps, b.y + dy * s / steps, 1)
    await sleep(25)
  }
  await mouse('mouseReleased', b.x + dx, b.y + dy, 0)
  await sleep(200)
}

async function main() {
  const browser = await connect(BROWSER_WS)
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CHROME_MOCK })
  await page.send('Page.navigate', { url: PAGE_URL })
  await sleep(2000)

  const mouse = async (type, x, y, buttons) => page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mousePressed' || type === 'mouseReleased' ? 'left' : 'none', buttons: buttons || 0, clickCount: type.includes('Pressed') || type.includes('Released') ? 1 : 0 })

  // 三个块拖到同一左边界（x=80）：p(2) +80（0→80）、button(3) +64（snap 初值 16→80）、h1(1) +80（0→80）；y 均 +80
  // 渲染层按面积降序，button（面积最小）排最后：querySelectorAll [0]=h1 [1]=p [2]=p2 [3]=button
  // 预期聚类：1 组 [2,3,1]，avgDx=75 avgDy=80，alignedLeft=80
  await dragBlock(page, mouse, 1, 80, 80)   // [1] = p (#2)
  await dragBlock(page, mouse, 3, 64, 80)   // [3] = button (#3)
  await dragBlock(page, mouse, 0, 80, 80)   // [0] = h1 (#1)
  const hist = await evalIn(page, 'document.querySelectorAll("#history-list li:not(.muted)").length')
  check('三块拖动入历史 3 条', hist === 3, 'got ' + hist)
  const intentText = await evalIn(page, 'document.getElementById("intent-box").value')
  check('人类可读意图含左对齐标注', /左边界对齐到 x=80/.test(intentText), JSON.stringify(intentText))

  // 填 notes 后点复制
  await evalIn(page, 'document.getElementById("notes-box").value = "整体右移，留出左侧导航"')
  await evalIn(page, 'document.getElementById("btn-copy").click()')
  await sleep(800)

  const copied = await evalIn(page, 'window.__copied || ""')
  check('剪贴板收到 JSON', copied.length > 0, 'len=' + copied.length)
  let pack = null
  try { pack = JSON.parse(copied) } catch (e) { check('JSON 可解析', false, e.message) }

  if (pack) {
    check('JSON 可解析', true)
    check('version=1 / product=IntentMark', pack.version === 1 && pack.product === 'IntentMark')
    check('pageUrl / capturedAt 回传', pack.pageUrl === 'https://example.com/page' && pack.capturedAt === '2026-11-30T16:00:00+08:00')
    check('viewport 快照值', pack.viewport.w === 500 && pack.viewport.h === 800)
    check('elements 含全部 4 块且字段齐全', Array.isArray(pack.elements) && pack.elements.length === 4 &&
      pack.elements.every(e => e.id > 0 && e.tag && typeof e.text === 'string' && e.rect && e.rect.x !== undefined && e.depth > 0 && e.selector.startsWith('body')))
    const h1el = pack.elements.find(e => e.id === 1)
    check('#1 是 h1 且文本正确', h1el && h1el.tag === 'h1' && h1el.text === 'Smoke Test Page', JSON.stringify(h1el && { tag: h1el.tag, text: h1el.text }))
    const mg = pack.changes.moveGroups
    check('聚类合并为 1 组', mg.length === 1, JSON.stringify(mg.map(g => g.ids)))
    if (mg.length === 1) {
      check('组内 ids = [2,3,1]（拖动顺序）', JSON.stringify(mg[0].ids) === '[2,3,1]', JSON.stringify(mg[0].ids))
      check('avgDx=75 / avgDy=80', mg[0].avgDx === 75 && mg[0].avgDy === 80, 'dx=' + mg[0].avgDx + ' dy=' + mg[0].avgDy)
      check('alignedLeft=80', mg[0].alignedLeft === 80, String(mg[0].alignedLeft))
    }
    check('resizes 为空', Array.isArray(pack.changes.resizes) && pack.changes.resizes.length === 0)
    check('screenshots.afterWireframe 引用', pack.screenshots.afterWireframe === 'wireframe.png', JSON.stringify(pack.screenshots))
    check('before 无截图时为 null', pack.screenshots.before === null)
    check('notes 回传', pack.notes === '整体右移，留出左侧导航')
  }

  const downloads = await evalIn(page, 'window.__downloads || []')
  check('触发 1 张 after 截图下载（before 无图不下载）', downloads.length === 1 && /^intentmark-after-\d{6}\.png$/.test(downloads[0]), JSON.stringify(downloads))

  const btnText = await evalIn(page, 'document.getElementById("btn-copy").textContent')
  check('复制成功反馈显示', btnText === '✓ 已复制', btnText)
  await sleep(2300)
  const btnRestored = await evalIn(page, 'document.getElementById("btn-copy").textContent')
  check('反馈 2 秒后恢复原文案', btnRestored === '复制意图包', btnRestored)

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(`SMOKE ${failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED'} (${results.length - failed.length}/${results.length})`)
  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => { console.error('SMOKE ERROR', e.message); process.exit(2) })
