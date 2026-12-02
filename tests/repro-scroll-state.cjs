// 复现：快照丢失"内部滚动容器 scrollTop"→ 线框与原页面对不上 + 多抓被裁掉的块。
// 结构照搬 ai-bot.cn 首页 tab 组件：固定高 199px、overflow:auto 的 pane，内容 433px（两行卡片）。
// 原页面已滚 210px（只见第二行）；快照只存 outerHTML，重渲染后 scrollTop=0（第一行露出）。
// 用法：node repro-scroll-state.cjs <browser-ws-url> [page-origin]
const BROWSER_WS = process.argv[2]
const PAGE_URL = (process.argv[3] || 'http://127.0.0.1:10410') + '/wireframe.html?src=1'

const MOCK_HTML = `<!DOCTYPE html><html><head><style>
body{margin:0;font-family:sans-serif}
.pane{position:relative;height:199px;width:600px;overflow:auto;padding:10px;box-sizing:content-box}
.item{display:flex;flex-wrap:wrap}
.card{display:block;width:280px;height:190px;margin:0 8px 16px 0;background:#dde;text-decoration:none;color:#111}
.card span{display:block;padding:8px;font-size:14px}
</style></head><body>
<div class="pane" id="pane"><div class="item">
<a class="card row1" href="#"><span>第一行甲</span></a>
<a class="card row1" href="#"><span>第一行乙</span></a>
<a class="card row2" href="#"><span>OpenAI 指南</span></a>
<a class="card row2" href="#"><span>谷歌白皮书</span></a>
</div></div>
</body></html>`

// 原页面状态：pane 已向下滚 210px
const SCROLL_STATE = [{ path: [0], top: 210, left: 0 }]

function makeMock(withScrollState) {
  const snap = {
    html: MOCK_HTML, url: 'https://example.com/', title: 'Repro',
    viewport: { w: 700, h: 500, scrollX: 0, scrollY: 0 }, beforeShot: null,
    capturedAt: '2026-12-02T16:00:00+08:00'
  }
  if (withScrollState) snap.scrollState = SCROLL_STATE
  return `(function(){
    window.chrome = { runtime: { sendMessage: (m) => {
      if (m.type === 'GET_WIREFRAME_SNAPSHOT') return Promise.resolve(${JSON.stringify(snap)})
      if (m.type === 'CAPTURE_WIREFRAME_AFTER') return Promise.resolve({ dataUrl: null })
      return Promise.resolve({})
    } }, storage: { sync: { get: () => Promise.resolve({ language: 'zh' }) }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {} } } }
  })()`
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const api = {
      nextId: 1, pending: new Map(),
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
    ws.onerror = () => reject(new Error('ws error'))
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.id && api.pending.has(m.id)) {
        const { res, rej } = api.pending.get(m.id)
        api.pending.delete(m.id)
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)
      }
    }
    ws.onopen = () => resolve(api)
  })
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function run(browser, withScrollState) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Network.enable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: makeMock(withScrollState) })
  await page.send('Page.navigate', { url: PAGE_URL })
  await sleep(3500)
  const r = await page.send('Runtime.evaluate', {
    expression: `(()=>{
      const d = document.getElementById('probe').contentDocument
      const pane = d.getElementById('pane')
      const rows = Array.from(d.querySelectorAll('a.card')).map(a => {
        const r = a.getBoundingClientRect()
        return { text: a.textContent.trim(), y: Math.round(r.y), visibleInPane: r.bottom > pane.getBoundingClientRect().top && r.top < pane.getBoundingClientRect().bottom }
      })
      const blocks = Array.from(document.querySelectorAll('.block.tag-a')).map(b => ({
        text: b.textContent.replace(b.querySelector('.tag-chip').textContent, '').trim(),
        top: parseFloat(b.style.top)
      }))
      return { paneScrollTop: pane.scrollTop, rows, blocks }
    })()`, returnByValue: true
  })
  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  return r.result.value
}

async function main() {
  const browser = await connect(BROWSER_WS)
  const without = await run(browser, false)
  const withState = await run(browser, true)
  console.log('--- 无 scrollState（当前线上行为）---')
  console.log(JSON.stringify(without, null, 1))
  console.log('--- 带 scrollState（修复后应还原 210）---')
  console.log(JSON.stringify(withState, null, 1))
  const bugReproduced = without.paneScrollTop === 0 && without.blocks.length === 4
  const fixed = withState.paneScrollTop === 210 && withState.blocks.length === 2 &&
    withState.blocks.every(b => /OpenAI|谷歌/.test(b.text))
  console.log('---')
  console.log('BUG REPRODUCED:', bugReproduced)
  console.log('FIXED:', fixed)
  process.exit(0)
}
main().catch(e => { console.error('REPRO ERROR', e.message); process.exit(2) })