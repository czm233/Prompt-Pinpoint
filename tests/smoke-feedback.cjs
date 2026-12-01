// 截图提示（右上角缩略图）无头冒烟：验证缩略图停留时间够点击、点击后发出 OPEN_SCREENSHOT_EDITOR
// 并带走原始截图、提示随即移除。
// 直接在 about:blank 里注入真实 screenshot-feedback.js（chrome API 用 mock）。
// 用法：node tests/smoke-feedback.cjs <browser-ws-url>
const BROWSER_WS = process.argv[2]
const fs = require('node:fs')
const path = require('node:path')

const FEEDBACK_SOURCE = fs.readFileSync(path.resolve(__dirname, '../extension/screenshot-feedback.js'), 'utf8')

const MOCK = `(function() {
  window.__msgs = []
  window.__listeners = []
  window.chrome = {
    runtime: {
      sendMessage: async (msg) => { window.__msgs.push(msg); return {} },
      onMessage: { addListener(fn) { window.__listeners.push(fn) }, removeListener(fn) {
        window.__listeners = window.__listeners.filter(item => item !== fn)
      } }
    }
  }
  window.PinpointI18n = { t: key => key, ready: Promise.resolve(), render() {} }
})()`

// 1x1 白色 PNG
const SHOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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
  results.push({ name, ok })
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail !== undefined ? ' | ' + detail : ''))
}

const hasCard = `!!document.querySelector('[data-pinpoint-screenshot-feedback]')`

async function main() {
  if (!BROWSER_WS) throw new Error('用法: node tests/smoke-feedback.cjs <browser-ws-url>')
  const browser = await connect(BROWSER_WS)
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await evalIn(page, MOCK)
  await evalIn(page, FEEDBACK_SOURCE)

  const dispatched = await evalIn(page, `(new Promise((resolve) => {
    for (const fn of window.__listeners) {
      fn({ type: 'SCREENSHOT_FEEDBACK', success: true, error: '', dataUrl: ${JSON.stringify(SHOT)} }, {}, value => resolve(!!value && value.shown))
    }
    setTimeout(() => resolve(false), 1000)
  }))`)
  check('反馈消息被处理', dispatched === true)

  await sleep(400)
  check('缩略图出现', await evalIn(page, hasCard))

  await sleep(1300)  // 累计约 1.7s：旧实现此时已消失
  check('缩略图停留超过 1.5 秒', await evalIn(page, hasCard))

  const clickable = await evalIn(page, `(() => {
    const card = document.querySelector('[data-pinpoint-screenshot-feedback]').shadowRoot.querySelector('.card')
    return { editable: card.classList.contains('editable'), cursor: getComputedStyle(card).cursor, title: card.title }
  })()`)
  check('缩略图可点击', clickable.editable === true && clickable.cursor === 'pointer', JSON.stringify(clickable))

  await evalIn(page, `document.querySelector('[data-pinpoint-screenshot-feedback]').shadowRoot.querySelector('.card').click()`)
  await sleep(200)
  const sent = await evalIn(page, `(() => {
    const msg = window.__msgs.find(item => item.type === 'OPEN_SCREENSHOT_EDITOR')
    return { count: window.__msgs.length, type: msg && msg.type, dataUrl: msg && msg.dataUrl, stillThere: ${hasCard} }
  })()`)
  check('点击发出打开编辑窗消息', sent.type === 'OPEN_SCREENSHOT_EDITOR' && sent.dataUrl === SHOT, JSON.stringify({ ...sent, dataUrl: sent.dataUrl && sent.dataUrl.slice(0, 22) }))
  check('点击后提示移除', sent.stillThere === false)

  // 失败提示没有截图，不能点开编辑
  await evalIn(page, `(() => {
    for (const fn of window.__listeners) fn({ type: 'SCREENSHOT_FEEDBACK', success: false, error: 'denied' }, {}, () => {})
  })()`)
  await sleep(200)
  const errorCard = await evalIn(page, `(() => {
    const card = document.querySelector('[data-pinpoint-screenshot-feedback]').shadowRoot.querySelector('.card')
    return { editable: card.classList.contains('editable') }
  })()`)
  check('失败提示不可点击', errorCard.editable === false)

  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(error => { console.error(error); process.exit(1) })