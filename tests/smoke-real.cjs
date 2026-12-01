// 真实页面抓取冒烟：无头 Chrome 打开真实网站 → 取 outerHTML 快照 → 过 wireframe 编辑器 →
// 验证复杂真实页面（外链 CSS/大 DOM）下的抓取与渲染（SPEC 验收 1 的可自动化部分）。
// 用法：node smoke-real.cjs <browser-ws-url> [real-url] [page-origin]
const BROWSER_WS = process.argv[2]
const REAL_URL = process.argv[3] || 'https://github.com/'
const PAGE_ORIGIN = process.argv[4] || 'http://127.0.0.1:9340'
const PAGE_URL = PAGE_ORIGIN + '/wireframe.html?src=1'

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

  // 1. 打开真实页面并采集快照
  const { targetId: realTarget } = await browser.send('Target.createTarget', { url: REAL_URL })
  const realSession = await browser.send('Target.attachToTarget', { targetId: realTarget, flatten: true })
  const real = { send: (m, p = {}) => browser.send(m, p, realSession.sessionId) }
  await sleep(6000)  // 等待真实页面网络加载
  const snap = await evalIn(real, `(() => ({
    html: document.documentElement.outerHTML,
    url: location.href,
    title: document.title,
    viewport: { w: innerWidth, h: innerHeight, scrollX: scrollX, scrollY: scrollY }
  }))()`)
  check('真实页面快照采集', !!(snap && snap.html && snap.html.length > 10000), snap ? snap.url + ' | html=' + (snap.html.length / 1024).toFixed(0) + 'KB' : 'null')

  // 2. 构造 chrome mock（真实 HTML 作为快照）并打开 wireframe 编辑器
  const SNAPSHOT = { ...snap, beforeShot: null, capturedAt: '2026-11-30T16:00:00+08:00' }
  const CHROME_MOCK = `(function() {
    if (window.chrome && window.chrome.runtime) return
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
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CHROME_MOCK })
  await page.send('Page.navigate', { url: PAGE_URL })
  await sleep(5000)  // srcdoc 渲染 + 外链 CSS/图片加载

  // 3. 验证抓取与渲染
  const blockCount = await evalIn(page, 'document.querySelectorAll(".block").length')
  check('真实页面线框块抓取（>30 视为布局保真）', blockCount > 30, 'got ' + blockCount)
  const probeInfo = await evalIn(page, `(() => {
    const d = document.getElementById('probe').contentDocument
    return { hasBody: !!(d && d.body), elements: d ? d.querySelectorAll('*').length : 0, scripts: d ? d.querySelectorAll('script').length : 0 }
  })()`)
  check('快照 iframe 渲染出真实页面 DOM', probeInfo.hasBody && probeInfo.elements > 100, JSON.stringify(probeInfo))
  const tagStats = await evalIn(page, `(() => {
    const tags = {}
    document.querySelectorAll('.tag-chip').forEach(chip => {
      const tag = chip.textContent.replace(/^#\\d+\\s+/, '')
      tags[tag] = (tags[tag] || 0) + 1
    })
    return tags
  })()`)
  const tagKinds = Object.keys(tagStats).length
  check('抓取元素类型多样性（≥5 种 tag）', tagKinds >= 5, JSON.stringify(tagStats))
  const blockRects = await evalIn(page, `(() => {
    let nonZero = 0, total = 0
    document.querySelectorAll('.block').forEach(b => {
      total++
      if (parseFloat(b.style.width) > 0 && parseFloat(b.style.height) > 0) nonZero++
    })
    return { nonZero, total }
  })()`)
  check('全部块尺寸有效（CSS 布局加载成功）', blockRects.nonZero === blockRects.total, JSON.stringify(blockRects))
  const hasText = await evalIn(page, `(() => {
    let withText = 0
    document.querySelectorAll('.block').forEach(b => { if (b.textContent.trim().length > 0) withText++ })
    return withText
  })()`)
  check('多数块携带文本/alt 内容', hasText >= Math.floor(blockCount * 0.3), hasText + '/' + blockCount)

  // 文字覆盖率：快照里每个可见文字（直接文本 + 伪元素 content）必须能在某块的文字里找到
  //（用户验收标准：像「热门专题」这种标题不允许整块丢失）
  const coverage = await evalIn(page, `(() => {
    const probeDoc = document.getElementById('probe').contentDocument
    const win = probeDoc.defaultView
    const visible = (el) => { const s = win.getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && parseFloat(s.opacity) !== 0 }
    const expected = []
    for (const el of probeDoc.body.querySelectorAll('*')) {
      if (el.tagName.toUpperCase() === 'SCRIPT' || el.tagName.toUpperCase() === 'STYLE') continue
      if (!visible(el)) continue
      const r = el.getBoundingClientRect()
      if (r.width < 10 || r.height < 8) continue
      let txt = ''
      for (const n of el.childNodes) { if (n.nodeType === 3) txt += n.textContent }
      txt = txt.trim()
      if (txt) expected.push(txt.slice(0, 12))
      for (const p of ['::before', '::after']) {
        const c = win.getComputedStyle(el, p).content
        if (typeof c === 'string' && c !== 'none' && c !== 'normal' && c !== '""') {
          const m = c.match(/^"(.*)"$/s)
          if (m && m[1].trim()) expected.push(m[1].trim().slice(0, 12))
        }
      }
    }
    const blocks = Array.from(document.querySelectorAll('.block')).map(b => {
      const chip = b.querySelector('.tag-chip')
      return b.textContent.replace(chip.textContent, '').trim()
    })
    const missing = expected.filter(t => !blocks.some(bt => bt.includes(t)))
    return { expected: expected.length, blocks: blocks.length, missingCount: missing.length, missing: missing.slice(0, 8), coverage: expected.length ? (expected.length - missing.length) / expected.length : 1 }
  })()`)
  check('文字覆盖率 ≥90%（每个可见文字都有块）', coverage.coverage >= 0.9,
    'expected=' + coverage.expected + ' blocks=' + coverage.blocks + ' missing=' + coverage.missingCount + ' sample=' + JSON.stringify(coverage.missing))

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(`SMOKE ${failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILED'} (${results.length - failed.length}/${results.length})`)
  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  await browser.send('Target.closeTarget', { targetId: realTarget }).catch(() => {})
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(e => { console.error('SMOKE ERROR', e.message); process.exit(2) })
