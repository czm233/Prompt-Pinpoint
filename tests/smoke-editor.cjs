// 截图编辑窗无头冒烟：真实 CDP 鼠标拖拽画红框 → 撤销 → 复制，验证坐标换算、矩形提交、
// 撤销按钮状态、复制结果与窗口关闭。
// 页面层跑真实 editor.html / editor.js；chrome API 与剪贴板用 mock（background 消息链路由
// tests/screenshot.test.cjs 的 vm 单测覆盖）。
// 用法：node tests/smoke-editor.cjs <browser-ws-url> [editor.html 的 file:// 或 http:// 地址]
const BROWSER_WS = process.argv[2]
const PAGE_URL = process.argv[3] || 'file://' + require('node:path').resolve(__dirname, '../extension/editor.html')

const CHROME_MOCK = `(function() {
  if (window.chrome && window.chrome.runtime) return
  window.__msgs = []
  window.__clip = 0
  window.__closed = null
  function shot() {
    const c = document.createElement('canvas')
    c.width = 400; c.height = 300
    const x = c.getContext('2d')
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, 400, 300)
    x.fillStyle = '#888888'; x.font = '24px sans-serif'; x.fillText('shot', 24, 48)
    return c.toDataURL('image/png')
  }
  window.chrome = {
    runtime: { sendMessage: async (msg) => {
      window.__msgs.push(msg)
      if (msg.type === 'READY') return { dataUrl: window.__shot || (window.__shot = shot()) }
      return { ok: true }
    } },
    storage: {
      sync: { get: async () => ({ language: 'zh' }) },
      onChanged: { addListener() {} }
    },
    windows: {
      getCurrent: async () => ({ id: 1, width: 960, height: 700 }),
      update: async () => ({}),
      remove: async (id) => { window.__closed = id }
    }
  }
  if (!window.ClipboardItem) window.ClipboardItem = function (parts) { this.parts = parts }
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { write: async (items) => { window.__clip = items.length } }
  })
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
  results.push({ name, ok })
  console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (detail !== undefined ? ' | ' + detail : ''))
}

const RED_PIXELS = `(() => {
  const canvas = document.getElementById('canvas')
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 180 && data[i + 1] < 90 && data[i + 2] < 90) count++
  }
  return count
})()`

async function main() {
  if (!BROWSER_WS) throw new Error('用法: node tests/smoke-editor.cjs <browser-ws-url>')
  const browser = await connect(BROWSER_WS)

  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true })
  const page = { send: (m, p = {}) => browser.send(m, p, sessionId) }
  await page.send('Page.enable')
  await page.send('Network.enable')
  await page.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: CHROME_MOCK })
  await page.send('Page.navigate', { url: PAGE_URL })

  let ready = false
  for (let i = 0; i < 40 && !ready; i++) {
    ready = await evalIn(page, `!!(document.body && document.body.classList.contains('ready'))`)
    if (!ready) await sleep(100)
  }
  check('页面载入并显示截图', ready)
  if (!ready) return finish(browser, targetId)

  const geometry = await evalIn(page, `(() => {
    const canvas = document.getElementById('canvas')
    const box = canvas.getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height, imageW: canvas.width, imageH: canvas.height }
  })()`)
  check('画布保持截图原始像素', geometry.imageW === 400 && geometry.imageH === 300, JSON.stringify(geometry))

  const scale = geometry.width / geometry.imageW
  const at = (x, y) => ({ x: geometry.left + x * scale, y: geometry.top + y * scale })

  async function drag(from, to) {
    const a = at(from[0], from[1])
    const b = at(to[0], to[1])
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y, button: 'left', buttons: 1 })
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 })
    await sleep(150)
  }

  const empty = await evalIn(page, RED_PIXELS)
  check('初始画面没有红框', empty === 0, empty)

  await drag([100, 80], [230, 180])
  const drawn = await evalIn(page, RED_PIXELS)
  const undoEnabled = await evalIn(page, `!document.getElementById('btn-undo').disabled`)
  check('拖拽画出红框', drawn > 200, drawn)
  check('撤销按钮变可用', undoEnabled === true)

  // 只点一下不拖动，不应留下框
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at(300, 240).x, y: at(300, 240).y, button: 'left', buttons: 1, clickCount: 1 })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at(300, 240).x, y: at(300, 240).y, button: 'left', buttons: 0, clickCount: 1 })
  await sleep(120)
  const afterClick = await evalIn(page, RED_PIXELS)
  check('单击不产生红框', afterClick === drawn, `${drawn} -> ${afterClick}`)

  await drag([60, 40], [160, 120])
  const two = await evalIn(page, RED_PIXELS)
  check('可以画多个红框', two > drawn, `${drawn} -> ${two}`)

  await evalIn(page, `document.getElementById('btn-undo').click()`)
  await sleep(120)
  const undid = await evalIn(page, RED_PIXELS)
  check('撤销回退一个红框', Math.abs(undid - drawn) <= 4, `${two} -> ${undid}`)

  await evalIn(page, `document.getElementById('btn-undo').click()`)
  await sleep(120)
  const cleared = await evalIn(page, RED_PIXELS)
  const undoDisabled = await evalIn(page, `document.getElementById('btn-undo').disabled`)
  check('撤销到空后按钮变灰', cleared === 0 && undoDisabled === true, `${cleared} / ${undoDisabled}`)

  await drag([120, 90], [260, 190])
  await evalIn(page, `document.getElementById('btn-copy').click()`)
  await sleep(300)
  const sent = await evalIn(page, `(() => {
    const done = window.__msgs.filter(m => m.type === 'DONE')
    return { count: done.length, dataUrl: done.length ? done.at(-1).dataUrl.slice(0, 22) : '', clip: window.__clip, closed: window.__closed }
  })()`)
  check('复制写入剪贴板', sent.clip === 1, JSON.stringify(sent))
  check('复制后回传编辑结果', sent.count === 1 && sent.dataUrl === 'data:image/png;base64,', JSON.stringify(sent))
  check('复制后关闭编辑窗', sent.closed === 1, sent.closed)

  return finish(browser, targetId)
}

async function finish(browser, targetId) {
  await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  const failed = results.filter(r => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(error => { console.error(error); process.exit(1) })