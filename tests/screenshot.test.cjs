const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')

function setup({ switched = false, captureError = false, fallback = false, copyError = false } = {}) {
  const listeners = []
  const calls = { captures: 0, copies: 0, closed: 0, badges: [], events: [], editors: [], previews: [], removed: [] }
  const event = () => ({ addListener() {} })
  const noop = async () => {}
  let queryCount = 0
  let onWindowRemoved = null

  const chrome = {
    permissions: { onAdded: event() },
    storage: { onChanged: event(), session: { remove: noop }, local: { set: noop, remove: noop } },
    runtime: {
      onMessage: { addListener(fn) { listeners.push(fn) } }, onInstalled: event(),
      getURL: path => `chrome-extension://test/${path}`,
      getManifest: () => ({ action: { default_title: 'Selector' } })
    },
    action: { onClicked: event(), setBadgeText: async ({ text }) => calls.badges.push(text), setBadgeBackgroundColor: noop, setTitle: noop },
    commands: { onCommand: event() },
    contextMenus: { onClicked: event() },
    webNavigation: { onCommitted: event() },
    tabs: {
      onRemoved: event(), onUpdated: event(),
      sendMessage: async (_id, message) => {
        if (message.type === 'PREPARE_SCREENSHOT') calls.events.push('hide-preview')
        else {
          calls.events.push(message.success ? 'success-preview' : 'error-preview')
          calls.previews.push(message.dataUrl)
        }
        return {}
      },
      query: async () => [{ id: switched && ++queryCount > 1 ? 2 : 1 }],
      captureVisibleTab: async (windowId, options) => {
        calls.events.push('capture'); calls.captures++; assert.equal(windowId, 7); assert.equal(options.format, 'png')
        if (captureError) throw new Error('capture denied')
        return 'data:image/png;base64,test'
      }
    },
    scripting: { executeScript: async (args) => {
      if (args.files) return []
      calls.events.push('copy'); calls.copies++
      if (fallback) throw new Error('Restricted page')
      return [{ result: true }]
    } },
    windows: {
      onRemoved: { addListener(fn) { onWindowRemoved = fn } },
      create: async (options) => {
        if (options.url === 'editor.html') {
          calls.editors.push(options)
          return { id: 9 }
        }
        respond({ target: 'screenshot-clipboard', type: 'READY' }, { url: 'chrome-extension://test/clipboard.html' })
        respond({ target: 'screenshot-clipboard', type: 'RESULT', success: !copyError, error: 'copy denied' }, { url: 'chrome-extension://test/clipboard.html' })
        return { id: 8 }
      },
      update: noop,
      remove: async (id) => { calls.removed.push(id); if (id === 8) calls.closed++ }
    }
  }

  function respond(message, sender = {}) {
    let answer
    for (const handler of listeners) {
      handler(message, sender, value => { answer = value })
    }
    return answer
  }

  const context = vm.createContext({
    importScripts() {},
    PinpointI18n: { t: (key, values = {}) => key.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? ''), ready: Promise.resolve(), onChange() {} },
    chrome, console: { log() {} }, setTimeout: () => 1, clearTimeout() {}
  })
  vm.runInContext(fs.readFileSync(require.resolve('../extension/background.js'), 'utf8'), context)
  return {
    calls, respond,
    run: () => vm.runInContext('captureScreenshot({id: 1, windowId: 7})', context),
    closeWindow: id => onWindowRemoved && onWindowRemoved(id)
  }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

test('captures PNG once and ignores simultaneous/repeated requests', async () => {
  const { calls, run } = setup()
  await Promise.all([run(), run()]); await run()
  assert.equal(calls.captures, 1); assert.equal(calls.copies, 1); assert.deepEqual(calls.badges, ['✓'])
  assert.deepEqual(calls.events, ['hide-preview', 'capture', 'copy', 'success-preview'])
})

test('does not overwrite clipboard when active tab changes during capture', async () => {
  const { calls, run } = setup({ switched: true }); await run()
  assert.equal(calls.copies, 0); assert.deepEqual(calls.badges, ['!'])
})

test('capture rejection does not attempt clipboard write', async () => {
  const { calls, run } = setup({ captureError: true }); await run()
  assert.equal(calls.copies, 0); assert.deepEqual(calls.badges, ['!'])
})

for (const copyError of [false, true]) test(`restricted-page fallback closes its window on ${copyError ? 'failure' : 'success'}`, async () => {
  const { calls, run } = setup({ fallback: true, copyError }); await run()
  assert.equal(calls.closed, 1); assert.deepEqual(calls.badges, [copyError ? '!' : '✓'])
})

test('clicking the preview opens the editor with the captured image', async () => {
  const { calls, respond, run } = setup(); await run()
  respond({ type: 'OPEN_SCREENSHOT_EDITOR', dataUrl: 'data:image/png;base64,test' }, { tab: { id: 1, windowId: 7 } })
  await flush()
  assert.equal(calls.editors.length, 1)
  assert.equal(calls.editors[0].url, 'editor.html')
  assert.equal(calls.editors[0].type, 'popup')
  const ready = respond({ target: 'screenshot-editor', type: 'READY' }, { url: 'chrome-extension://test/editor.html' })
  assert.equal(ready.dataUrl, 'data:image/png;base64,test')
})

test('finishing the editor refreshes the preview, closes its window and drops the job', async () => {
  const { calls, respond, run } = setup(); await run()
  respond({ type: 'OPEN_SCREENSHOT_EDITOR', dataUrl: 'data:image/png;base64,test' }, { tab: { id: 1, windowId: 7 } })
  await flush()
  const edited = 'data:image/png;base64,edited'
  respond({ target: 'screenshot-editor', type: 'DONE', dataUrl: edited }, { url: 'chrome-extension://test/editor.html' })
  await flush()
  assert.equal(calls.events.at(-1), 'success-preview')
  assert.equal(calls.previews.at(-1), edited)
  assert.ok(calls.removed.includes(9))
  const afterClose = respond({ target: 'screenshot-editor', type: 'READY' }, { url: 'chrome-extension://test/editor.html' })
  assert.equal(afterClose, undefined)
})

test('closing the editor window discards the job and ignores foreign senders', async () => {
  const { calls, respond, run, closeWindow } = setup(); await run()
  respond({ type: 'OPEN_SCREENSHOT_EDITOR', dataUrl: 'data:image/png;base64,test' }, { tab: { id: 1, windowId: 7 } })
  await flush()
  const foreign = respond({ target: 'screenshot-editor', type: 'READY' }, { url: 'https://example.com/' })
  assert.equal(foreign, undefined)
  assert.equal(calls.editors.length, 1)
  closeWindow(9)
  const closed = respond({ target: 'screenshot-editor', type: 'READY' }, { url: 'chrome-extension://test/editor.html' })
  assert.equal(closed, undefined)
})