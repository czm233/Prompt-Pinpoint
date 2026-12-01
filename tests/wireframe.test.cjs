const { test } = require('node:test')
const assert = require('node:assert/strict')
const core = require('../extension/wireframe-core.js')

test('snap rounds to the 8px grid', () => {
  assert.equal(core.snap(13), 16)
  assert.equal(core.snap(11), 8)
  assert.equal(core.snap(0), 0)
  assert.equal(core.snap(-3), -0)
})

test('isSignificant ignores sub-noise jitter', () => {
  assert.equal(core.isSignificant('move', 3, 2, 0, 0), false)
  assert.equal(core.isSignificant('move', -4, 0, 0, 0), true)
  assert.equal(core.isSignificant('resize', 0, 0, 3, 3), false)
  assert.equal(core.isSignificant('resize', 0, 0, 0, 4), true)
})

test('collectChanges: compound move+resize keeps the move delta', () => {
  // 元素 1：先移动再改尺寸。起点取第一次 from，终点取当前实际 rect。
  const history = [
    { id: 1, type: 'move', from: { x: 100, y: 100, w: 50, h: 30 }, to: { x: 180, y: 140, w: 50, h: 30 } },
    { id: 1, type: 'resize', from: { x: 180, y: 140, w: 50, h: 30 }, to: { x: 180, y: 140, w: 80, h: 50 } }
  ]
  const current = { 1: { x: 180, y: 140, w: 80, h: 50 } }
  const { moveGroups, resizes } = core.collectChanges(history, current)
  assert.equal(moveGroups.length, 1)
  assert.deepEqual(moveGroups[0].ids, [1])
  assert.equal(moveGroups[0].avgDx, 80)
  assert.equal(moveGroups[0].avgDy, 40)
  assert.equal(resizes.length, 1)
  assert.deepEqual(resizes[0], { id: 1, fromW: 50, toW: 80, fromH: 30, toH: 50 })
})

test('collectChanges: sub-noise net change is dropped', () => {
  const history = [{ id: 2, type: 'move', from: { x: 10, y: 10, w: 20, h: 20 }, to: { x: 12, y: 13, w: 20, h: 20 } }]
  const current = { 2: { x: 12, y: 13, w: 20, h: 20 } }
  const { moveGroups, resizes } = core.collectChanges(history, current)
  assert.deepEqual(moveGroups, [])
  assert.deepEqual(resizes, [])
})

test('clusterMoves groups same-direction similar-distance moves', () => {
  const moves = [
    { id: 3, dx: 80, dy: 40, cur: { x: 100, y: 100, w: 10, h: 10 } },
    { id: 5, dx: 82, dy: 41, cur: { x: 300, y: 300, w: 10, h: 10 } },
    { id: 7, dx: -60, dy: 0, cur: { x: 50, y: 500, w: 10, h: 10 } }
  ]
  const groups = core.clusterMoves(moves)
  assert.equal(groups.length, 2)
  assert.deepEqual(groups[0].ids, [3, 5])
  assert.equal(groups[0].avgDx, 81)
  assert.equal(groups[0].avgDy, 41) // 四舍五入 40.5 → 41
  assert.equal(groups[0].alignedLeft, null)
  assert.deepEqual(groups[1].ids, [7])
})

test('clusterMoves marks left alignment for 3+ same-left blocks', () => {
  const moves = [
    { id: 1, dx: 50, dy: 0, cur: { x: 120, y: 100, w: 10, h: 10 } },
    { id: 2, dx: 50, dy: 0, cur: { x: 122, y: 200, w: 10, h: 10 } },
    { id: 4, dx: 50, dy: 0, cur: { x: 120, y: 300, w: 10, h: 10 } }
  ]
  const groups = core.clusterMoves(moves)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].ids.length, 3)
  assert.equal(groups[0].alignedLeft, 121)
})

test('computeRects time-travels through history including compound ops', () => {
  const initial = { 1: { x: 0, y: 0, w: 40, h: 20 }, 2: { x: 200, y: 0, w: 40, h: 20 } }
  const history = [
    { id: 1, type: 'move', from: { x: 0, y: 0, w: 40, h: 20 }, to: { x: 64, y: 32, w: 40, h: 20 } },
    { id: 2, type: 'resize', from: { x: 200, y: 0, w: 40, h: 20 }, to: { x: 200, y: 0, w: 96, h: 40 } },
    { id: 1, type: 'resize', from: { x: 64, y: 32, w: 40, h: 20 }, to: { x: 64, y: 32, w: 80, h: 20 } }
  ]
  assert.deepEqual(core.computeRects(history, -1, initial), initial)
  assert.deepEqual(core.computeRects(history, 0, initial)[1], { x: 64, y: 32, w: 40, h: 20 })
  assert.deepEqual(core.computeRects(history, 0, initial)[2], initial[2])
  assert.deepEqual(core.computeRects(history, 1, initial)[2], { x: 200, y: 0, w: 96, h: 40 })
  const end = core.computeRects(history, 2, initial)
  assert.deepEqual(end[1], { x: 64, y: 32, w: 80, h: 20 })
  // 跳回第 1 步：元素 1 恢复到它最后一条 ≤1 的操作（第 0 步的 to），复合操作的移动量不丢
  assert.deepEqual(core.computeRects(history, 1, initial)[1], { x: 64, y: 32, w: 40, h: 20 })
})

test('buildIntentPackage matches the downstream schema', () => {
  const pack = core.buildIntentPackage({
    pageUrl: 'https://example.com/',
    capturedAt: '2026-11-30T16:00:00+08:00',
    viewport: { w: 1440, h: 900, scrollX: 0, scrollY: 0 },
    elements: [{ id: 1, tag: 'button', text: '立即注册', rect: { x: 587, y: 297, w: 124, h: 50 }, depth: 5, selector: 'body > main > button' }],
    changes: { moveGroups: [{ ids: [1], avgDx: 80, avgDy: 40, alignedLeft: null }], resizes: [] },
    notes: ''
  })
  assert.equal(pack.version, 1)
  assert.equal(pack.product, 'IntentMark')
  assert.equal(pack.pageUrl, 'https://example.com/')
  assert.deepEqual(pack.screenshots, { before: 'before.png', afterWireframe: 'wireframe.png' })
  assert.equal(pack.notes, '')
  assert.deepEqual(pack.changes.moveGroups[0].ids, [1])
})

test('changesToText renders readable lines', () => {
  const text = core.changesToText({
    moveGroups: [
      { ids: [3, 5], avgDx: 80, avgDy: 40, alignedLeft: null },
      { ids: [2], avgDx: -40, avgDy: 0, alignedLeft: 120 }
    ],
    resizes: [{ id: 9, fromW: 100, toW: 160, fromH: 40, toH: 40 }]
  }, (id) => `#id${id}`)
  assert.match(text, /#id3、#id5右移 80px、下移 40px/)
  assert.match(text, /#id2左移 40px，左边界对齐到 x=120/)
  assert.match(text, /#id9宽 100 → 160/)
  assert.equal(core.changesToText({ moveGroups: [], resizes: [] }), '')
})

/* ---------- background.js：整页调整菜单与数据通道 ---------- */
const vm = require('node:vm')
const fs = require('node:fs')

function setupBackground() {
  const listeners = []
  const menuCreated = []
  const sessionStore = new Map()
  const calls = { captures: [], created: [], removedSession: [] }
  let menuClickHandler = null
  let tabsRemovedHandler = null
  const chrome = {
    permissions: { onAdded: { addListener() {} } },
    storage: {
      onChanged: { addListener() {} },
      session: {
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v) },
        remove: async (k) => { calls.removedSession.push(k); sessionStore.delete(k) },
        get: async (k) => (sessionStore.has(k) ? { [k]: sessionStore.get(k) } : {})
      },
      local: { set: async (o) => { for (const [k, v] of Object.entries(o)) sessionStore.set(k, v) }, remove: async () => {} }
    },
    runtime: {
      onMessage: { addListener(fn) { listeners.push(fn) } },
      onInstalled: { addListener(fn) { installHandler = fn } },
      getURL: path => `chrome-extension://test/${path}`,
      getManifest: () => ({ action: { default_title: 'Selector' } })
    },
    action: { onClicked: { addListener() {} }, setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    commands: { onCommand: { addListener() {} } },
    contextMenus: {
      onClicked: { addListener(fn) { menuClickHandler = fn } },
      create: (opts) => { menuCreated.push(opts) },
      removeAll: (cb) => { cb() },
      update: async () => {}
    },
    webNavigation: { onCommitted: { addListener() {} }, getAllFrames: async () => [] },
    tabs: {
      onRemoved: { addListener(fn) { tabsRemovedHandler = fn } },
      onUpdated: { addListener() {} },
      sendMessage: async () => ({}),
      query: async () => [],
      captureVisibleTab: async (windowId, options) => {
        calls.captures.push(windowId)
        assert.equal(options.format, 'png')
        return 'data:image/png;base64,wire'
      },
      create: async (opts) => { calls.created.push(opts.url); return { id: 99 } }
    },
    scripting: {
      executeScript: async (args) => {
        if (args.files) return []
        if (args.func && String(args.func).includes('outerHTML')) {
          return [{ result: { html: '<html><head></head><body><button>hi</button></body></html>', url: 'https://example.com/', title: 'Example', viewport: { w: 1440, h: 900, scrollX: 0, scrollY: 0 } } }]
        }
        return [{ result: true }]
      }
    },
    windows: { create: async () => ({ id: 8 }), remove: async () => {}, update: async () => {}, onRemoved: { addListener() {} } }
  }
  let installHandler = null
  const context = vm.createContext({
    importScripts() {},
    PinpointI18n: { t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ''), ready: Promise.resolve(), onChange() {} },
    chrome, console: { log() {} }, setTimeout: () => 1, clearTimeout() {}
  })
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'), 'utf8'), context)
  // dispatch: 依注册顺序调用 listeners，第一个 return true 的接管 sendResponse
  const dispatch = (message, sender) => new Promise((resolve) => {
    for (const fn of listeners) {
      let responded = false
      const took = fn(message, sender, (value) => { responded = true; resolve(value) })
      if (took) { if (!responded) setTimeout(resolve, 50); break }
    }
  })
  return {
    chrome, calls, menuCreated, sessionStore, install: () => installHandler(),
    clickMenu: async (id, tab) => {
      menuClickHandler({ menuItemId: id }, tab)      // handler 同步返回；openWireframe 在后台异步执行
      await new Promise(resolve => setTimeout(resolve, 25))
    },
    closeTab: (tabId) => tabsRemovedHandler(tabId),
    getSnapshot: (srcTabId) => dispatch({ type: 'GET_WIREFRAME_SNAPSHOT', srcTabId }),
    captureAfter: () => dispatch({ type: 'CAPTURE_WIREFRAME_AFTER' }, { tab: { id: 99, windowId: 7 } })
  }
}

test('install creates the adjust-menu above the capture menu', async () => {
  const bg = setupBackground()
  await bg.install()
  assert.deepEqual(bg.menuCreated.map(m => m.id), ['open-wireframe', 'capture-screenshot'])
  assert.equal(bg.menuCreated[0].title, '整页调整')
  assert.equal(bg.menuCreated[0].contexts[0], 'action')
})

test('open-wireframe snapshots, captures before-shot, stores and opens the editor tab', async () => {
  const bg = setupBackground()
  await bg.install()
  await bg.clickMenu('open-wireframe', { id: 5, windowId: 7 })
  assert.deepEqual(bg.calls.captures, [7])            // before 截图用原页面窗口
  assert.equal(bg.sessionStore.get('wireframe:5').html.includes('<button>hi</button>'), true)
  assert.equal(bg.sessionStore.get('wireframe:5').beforeShot, 'data:image/png;base64,wire')
  assert.deepEqual(bg.calls.created, ['chrome-extension://test/wireframe.html?src=5'])
})

test('snapshot is served from memory and from session after SW restart', async () => {
  const bg = setupBackground()
  await bg.install()
  await bg.clickMenu('open-wireframe', { id: 5, windowId: 7 })
  const fromMemory = await bg.getSnapshot(5)
  assert.equal(fromMemory.url, 'https://example.com/')
  // 模拟 SW 休眠重启：清空内存（重新加载脚本会重置 Map），改从 session 读取
  const bg2 = setupBackground()
  bg2.sessionStore.set('wireframe:5', bg.sessionStore.get('wireframe:5'))
  const fromSession = await bg2.getSnapshot(5)
  assert.equal(fromSession.viewport.w, 1440)
  assert.equal(await bg2.getSnapshot(404), null)
})

test('after-capture message screenshots the wireframe tab window', async () => {
  const bg = setupBackground()
  await bg.install()
  const resp = await bg.captureAfter()
  assert.equal(resp.dataUrl, 'data:image/png;base64,wire')
})

test('closing the wireframe tab frees the session snapshot', async () => {
  const bg = setupBackground()
  await bg.install()
  await bg.clickMenu('open-wireframe', { id: 5, windowId: 7 })
  bg.closeTab(99)                                     // wireframe 标签页关闭
  assert.equal(bg.calls.removedSession.includes('wireframe:5'), true)
  assert.equal(bg.sessionStore.has('wireframe:5'), false)
})

test('computeRects folds group entries (changes array) in one step', () => {
  const initial = { 1: { x: 0, y: 0, w: 100, h: 40 }, 2: { x: 50, y: 60, w: 80, h: 30 } }
  const history = [
    { type: 'move', changes: [
      { id: 1, from: { x: 0, y: 0, w: 100, h: 40 }, to: { x: 80, y: 80, w: 100, h: 40 } },
      { id: 2, from: { x: 50, y: 60, w: 80, h: 30 }, to: { x: 130, y: 140, w: 80, h: 30 } }
    ] }
  ]
  const rects = core.computeRects(history, 0, initial)
  assert.equal(rects[1].x, 80)
  assert.equal(rects[2].x, 130)
  const undone = core.computeRects(history, -1, initial)
  assert.equal(undone[1].x, 0)
  assert.equal(undone[2].x, 50)
})

test('collectChanges reads group entry members for from-baseline', () => {
  const history = [
    { type: 'move', changes: [
      { id: 1, from: { x: 0, y: 0, w: 100, h: 40 }, to: { x: 80, y: 80, w: 100, h: 40 } },
      { id: 2, from: { x: 50, y: 60, w: 80, h: 30 }, to: { x: 130, y: 140, w: 80, h: 30 } }
    ] }
  ]
  const rects = core.computeRects(history, 0, { 1: initial1(), 2: initial2() })
  function initial1() { return { x: 0, y: 0, w: 100, h: 40 } }
  function initial2() { return { x: 50, y: 60, w: 80, h: 30 } }
  const { moveGroups } = core.collectChanges(history, rects)
  assert.equal(moveGroups.length, 1)
  assert.deepEqual(moveGroups[0].ids.sort(), [1, 2])
})
