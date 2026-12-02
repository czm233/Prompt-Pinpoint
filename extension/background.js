importScripts('i18n.js')

/**
 * ElementSelector Extension - Background Script (Service Worker)
 * 管理插件状态和处理消息转发
 */

// 存储每个标签页的状态
const tabStates = new Map()

// 1.2.54 起当前选择只在 content script 内存中存在；清理旧版本遗留的会话数据。
chrome.storage.session.remove('elementSelectorData').catch(() => {})

// 监听来自 popup 的消息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'screenshot-clipboard') return false
  if (message.type === 'REFRESH_SCREENSHOT_SHORTCUTS') {
    refreshScreenshotShortcuts().then(() => sendResponse({ ready: true }))
    return true
  }
  if (message.type === 'CAPTURE_SCREENSHOT' && sender.tab) {
    captureScreenshot(sender.tab).then(() => sendResponse({ done: true }))
    return true
  }
  if (message.type === 'OPEN_SCREENSHOT_EDITOR' && sender.tab) {
    openScreenshotEditor(sender.tab, message.dataUrl).catch(() => {})
    sendResponse({ opening: true })
    return true
  }
  if (message.type === 'TOGGLE_SELECTOR') {
    toggleSelector(message.tabId || sender.tab?.id)
    sendResponse({ success: true })
    return true
  }
  if (message.type === 'GET_WIREFRAME_SNAPSHOT') {
    getWireframeSnapshot(message.srcTabId).then(sendResponse)
    return true
  }
  if (message.type === 'CAPTURE_WIREFRAME_AFTER' && sender.tab) {
    chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' })
      .then((dataUrl) => sendResponse({ dataUrl }))
      .catch((error) => sendResponse({ error: error.message }))
    return true
  }
  return false
})

// 监听扩展图标点击（直接启动/停止选择器）
chrome.action.onClicked.addListener(async (tab) => {
  if (tab && tab.id) {
    toggleSelector(tab.id)
  }
})

// 监听来自 content script 的消息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'screenshot-clipboard') return false
  if (message.type === 'STATE_CHANGED' && sender.tab) {
    // 更新标签页状态
    tabStates.set(sender.tab.id, {
      isActive: message.isActive,
      count: message.count
    })

    // 保存到 storage。全局开关 elementSelectorActive 只在用户点图标时改，
    // 页面自己开关（面板上的关闭按钮 / ESC）只影响当前标签页。
    chrome.storage.local.set({
      [`active_${sender.tab.id}`]: message.isActive,
      [`count_${sender.tab.id}`]: message.count
    })
  } else if (message.type === 'GET_FRAME_CONTEXT' && sender.tab) {
    // restoreActive：刷新前这一页确实开着（active_<tabId>），且全局模式没有被图标/快捷键整体关掉。
    // 页面内关闭（面板按钮 / ESC）会把 active_<tabId> 置 false，刷新后即不再自动恢复。
    const respond = (restoreActive) => sendResponse({
      frameId: sender.frameId || 0,
      topUrl: sender.tab.url || message.frameUrl,
      restoreActive
    })
    chrome.storage.local.get([`active_${sender.tab.id}`, 'elementSelectorActive'])
      .then(result => respond(!!result[`active_${sender.tab.id}`] && !!result.elementSelectorActive))
      .catch(() => respond(false))
  } else if (message.type === 'SELECTIONS_CHANGED' && sender.tab) {
    const data = message.data
    // 仅在当前打开期间向所有 frame 同步，不持久化当前选择。
    broadcastToAllFrames(sender.tab.id, {
      type: 'SYNC_SELECTIONS',
      data: data
    })
    sendResponse({ success: true })
  } else if (message.type === 'BROADCAST_SELECTOR_COMMAND' && sender.tab) {
    broadcastToAllFrames(sender.tab.id, { type: message.command })
    sendResponse({ success: true })
  }
  return true
})

// 监听快捷键命令
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-selector') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tab) {
      toggleSelector(tab.id)
    }
  }
})

// 扩展图标右键菜单：整页调整（IntentMark 线框编辑）+ 无需自定义快捷键的截图入口。
chrome.runtime.onInstalled.addListener(async () => {
  await PinpointI18n.ready
  refreshScreenshotShortcuts().catch(() => {})
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'open-wireframe',
      title: PinpointI18n.t('整页调整'),
      contexts: ['action']
    })
    chrome.contextMenus.create({
      id: 'capture-screenshot',
      title: PinpointI18n.t('截图并复制'),
      contexts: ['action']
    })
  })
})


// 重新加载扩展及保存设置后，已打开的页面也要获得当前版本监听器。
async function refreshScreenshotShortcuts() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })
  await Promise.all(tabs.map(tab => chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true }, files: ['screenshot-shortcut.js']
  }).catch(() => {})))
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && 'screenshotShortcut' in changes) refreshScreenshotShortcuts().catch(() => {})
})
chrome.permissions.onAdded.addListener(() => refreshScreenshotShortcuts().catch(() => {}))

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'capture-screenshot' && tab) captureScreenshot(tab)
  if (info.menuItemId === 'open-wireframe' && tab) openWireframe(tab).catch(() => {})
})

/* ---------- 整页调整（IntentMark）：快照 → 新标签页线框编辑 ---------- */

const wireframeSnapshots = new Map() // srcTabId -> snapshot（内存副本，SW 休眠后靠 storage.session）
const wireframeTabs = new Map()      // wireframeTabId -> srcTabId（wireframe 标签页关闭时清理快照）

async function openWireframe(tab) {
  if (!tab || !tab.id) return
  await PinpointI18n.ready
  let snapshot
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        // 内部可滚动容器的滚动位置必须一起存：outerHTML 不含 scrollTop，
        // 快照重渲染后容器回到顶部 → 被裁掉的内容露出来（多抓块）、可见内容整体位移（左右对不上）。
        // path = 从 body 出发的子元素下标路径，与 wireframe.js 的 elPath 同口径。
        const scrollState = []
        const all = document.body ? document.body.querySelectorAll('*') : []
        for (const el of all) {
          if (!el.scrollTop && !el.scrollLeft) continue
          if (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1) continue
          const path = []
          let node = el
          while (node && node !== document.body) {
            const parent = node.parentElement
            if (!parent) break
            path.unshift(Array.prototype.indexOf.call(parent.children, node))
            node = parent
          }
          if (node !== document.body) continue
          scrollState.push({ path, top: el.scrollTop, left: el.scrollLeft })
          if (scrollState.length >= 500) break
        }
        return {
          html: document.documentElement.outerHTML,
          url: location.href,
          title: document.title,
          viewport: { w: innerWidth, h: innerHeight, scrollX: scrollX, scrollY: scrollY },
          scrollState
        }
      }
    })
    snapshot = result && result.result
  } catch (error) {
    flashErrorBadge(tab.id)
    return
  }
  if (!snapshot || !snapshot.html) {
    flashErrorBadge(tab.id)
    return
  }
  // before 截图必须在新标签页打开前截（此刻原页面仍在最前）。
  snapshot.beforeShot = null
  try { snapshot.beforeShot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }) } catch {}
  snapshot.capturedAt = new Date().toISOString()

  wireframeSnapshots.set(tab.id, snapshot)
  try {
    await chrome.storage.session.set({ [`wireframe:${tab.id}`]: snapshot })
  } catch (error) {
    // 超过 session 配额（约 10MB）的巨型页面仅内存持有；SW 一旦休眠快照即失效，页面会提示重开。
  }
  const created = await chrome.tabs.create({ url: chrome.runtime.getURL(`wireframe.html?src=${tab.id}`) })
  if (created && created.id) wireframeTabs.set(created.id, tab.id)
}

async function getWireframeSnapshot(srcTabId) {
  const fromMemory = wireframeSnapshots.get(srcTabId)
  if (fromMemory) return fromMemory
  try {
    const result = await chrome.storage.session.get(`wireframe:${srcTabId}`)
    return result[`wireframe:${srcTabId}`] || null
  } catch (error) {
    return null
  }
}

let screenshotBusy = false
let lastScreenshotAt = 0
let clipboardJob = null

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'screenshot-clipboard' || !clipboardJob ||
      sender.url !== chrome.runtime.getURL('clipboard.html')) return false
  if (message.type === 'READY') sendResponse({ dataUrl: clipboardJob.dataUrl })
  if (message.type === 'RESULT') clipboardJob.resolve(message)
  return false
})

async function copyScreenshot(tabId, dataUrl) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (image) => {
        const blob = await (await fetch(image)).blob()
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
        return true
      },
      args: [dataUrl]
    })
    if (results[0]?.result === true) return
  } catch {
    // HTTP、浏览器内置页或失焦页面通过有焦点的扩展窗口复制。
  }
  let copyWindow
  let timeout
  try {
    const completion = new Promise(resolve => {
      clipboardJob = { dataUrl, resolve }
      timeout = setTimeout(() => resolve({ success: false, error: PinpointI18n.t('复制超时，请保持浏览器在前台重试') }), 10000)
    })
    copyWindow = await chrome.windows.create({
      url: 'clipboard.html', type: 'popup', focused: true, width: 320, height: 160
    })
    const result = await completion
    if (!result.success) throw new Error(result.error || PinpointI18n.t('剪贴板写入失败'))
  } finally {
    clearTimeout(timeout)
    clipboardJob = null
    if (copyWindow) await chrome.windows.remove(copyWindow.id).catch(() => {})
  }
}

/* ---------- 截图编辑窗：点提示缩略图后在截图上画红框 ---------- */

let editorJob = null // { dataUrl, tabId, windowId }

async function openScreenshotEditor(tab, dataUrl) {
  if (!tab || !tab.id) return
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return
  await PinpointI18n.ready
  if (editorJob) await chrome.windows.remove(editorJob.windowId).catch(() => {})
  const created = await chrome.windows.create({
    url: 'editor.html', type: 'popup', width: 960, height: 700, focused: true
  })
  if (!created || !created.id) return
  editorJob = { dataUrl, tabId: tab.id, windowId: created.id }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'screenshot-editor' || !editorJob ||
      sender.url !== chrome.runtime.getURL('editor.html')) return false
  if (message.type === 'READY') {
    sendResponse({ dataUrl: editorJob.dataUrl })
  } else if (message.type === 'DONE') {
    const job = editorJob
    editorJob = null
    chrome.windows.remove(job.windowId).catch(() => {})
    screenshotFeedback(job.tabId, true, '', message.dataUrl).catch(() => {})
    sendResponse({ ok: true })
  }
  return false
})

chrome.windows.onRemoved.addListener((windowId) => {
  if (editorJob && editorJob.windowId === windowId) editorJob = null
})

async function captureScreenshot(tab) {
  // 防止长按快捷键并发写入剪贴板或超过 Chrome 截图频率限制。
  if (screenshotBusy || Date.now() - lastScreenshotAt < 600) return
  screenshotBusy = true
  await PinpointI18n.ready
  lastScreenshotAt = Date.now()
  try {
    const [active] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
    if (active?.id !== tab.id) throw new Error(PinpointI18n.t('当前标签页已切换，请重试'))
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['i18n.js', 'screenshot-feedback.js'] })
      await chrome.tabs.sendMessage(tab.id, { type: 'PREPARE_SCREENSHOT' }, { frameId: 0 })
    } catch {
      // 浏览器内置页禁止注入，仍可截图并通过扩展图标反馈。
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
    const [afterCapture] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
    if (afterCapture?.id !== tab.id) throw new Error(PinpointI18n.t('当前标签页已切换，请重试'))
    await copyScreenshot(tab.id, dataUrl)
    await screenshotFeedback(tab.id, true, '', dataUrl)
  } catch (error) {
    await screenshotFeedback(tab.id, false, error.message).catch(() => {})
  } finally {
    screenshotBusy = false
  }
}

async function screenshotFeedback(tabId, success, error = '', dataUrl) {
  try {
    const result = await chrome.tabs.sendMessage(tabId, {
      type: 'SCREENSHOT_FEEDBACK', success, error, dataUrl
    }, { frameId: 0 })
    if (result?.shown) return
  } catch {}

  await chrome.action.setBadgeText({ tabId, text: success ? '✓' : '!' })
  await chrome.action.setBadgeBackgroundColor({ tabId, color: success ? '#16a34a' : '#dc2626' })
  await chrome.action.setTitle({
    tabId,
    title: success ? PinpointI18n.t('截图已复制') : PinpointI18n.t('截图失败：{error}。请重新按截图快捷键重试。', { error })
  })
  setTimeout(() => {
    chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {})
    chrome.action.setTitle({ tabId, title: PinpointI18n.t('🎯 Prompt-Pinpoint（点击启动/停止）') }).catch(() => {})
  }, 4000)
}


// 将控制与同步消息发送到顶层页面及所有 iframe。tabs.sendMessage 默认只发送到 frame 0，
// 会导致嵌套 iframe 中的选择器没有收到 START/TOGGLE 等命令。
async function broadcastToAllFrames(tabId, message) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId })
    const frameIds = (frames || []).map(frame => frame.frameId)
    await Promise.all(frameIds.map(frameId =>
      chrome.tabs.sendMessage(tabId, message, { frameId }).catch(() => {})
    ))
  } catch (error) {
    // 页面导航或 chrome:// 页面可能暂时无法枚举 frame，至少尝试顶层 frame。
    chrome.tabs.sendMessage(tabId, message).catch(() => {})
  }
}

// 切换选择器：先问页面上的面板到底在不在，再决定开还是关。
// 面板在 -> 关闭整个选择模式（所有页面一起关）；面板不在 -> 打开模式并重建当前页面。
async function toggleSelector(tabId) {
  try {
    await ensureContentScriptInjected(tabId)

    let state = await queryPageState(tabId)
    if (!state) {
      // 页面里还留着失效的旧实例（监听器已死，注入被重复加载保护挡掉），清掉后重来。
      await resetStalePageScript(tabId)
      await ensureContentScriptInjected(tabId)
      state = await queryPageState(tabId)
    }
    if (!state) throw new Error('content script 未能响应')

    if (state.panel) {
      await setSelectorMode(false)
      await broadcastToAllFrames(tabId, { type: 'STOP' })
    } else {
      await setSelectorMode(true)
      await broadcastToAllFrames(tabId, { type: 'START' })
    }
  } catch (error) {
    console.error('切换选择器失败:', error)
    flashErrorBadge(tabId)
  }
}

async function setSelectorMode(enabled) {
  await chrome.storage.local.set({ elementSelectorActive: enabled })
}

async function queryPageState(tabId) {
  if (!tabId) return null
  try {
    // 旧版本 content script 对未知消息只返回 true 不响应，必须加超时，否则会一直挂着。
    const state = await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'GET_STATE' }, { frameId: 0 }),
      new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 1000))
    ])
    return state && typeof state === 'object' ? state : null
  } catch (error) {
    return null
  }
}

async function resetStalePageScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => {
      try { delete window.__ElementSelectorExtension } catch (e) {}
      document.querySelectorAll('[data-element-selector-panel]').forEach(node => node.remove())
      if (document.body) document.body.style.cursor = ''
    }
  }).catch(() => {})
}

function flashErrorBadge(tabId) {
  chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => {})
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#dc2626' }).catch(() => {})
  setTimeout(() => chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}), 4000)
}

// 确保 content script 已注入。某些 frame（沙箱 iframe、受限页面）永远注入不了，
// 不能因为一帧失败就让整次点击失效，所以失败后按帧重试，只要求顶层帧成功。
async function ensureContentScriptInjected(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['i18n.js', 'content.js']
    })
    return
  } catch (error) {
    // 退化为逐帧注入
  }
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)
  const frameIds = (frames || []).map(frame => frame.frameId)
  if (!frameIds.includes(0)) frameIds.unshift(0)
  const results = await Promise.allSettled(frameIds.map(frameId =>
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['i18n.js', 'content.js']
    })
  ))
  const topResult = results[frameIds.indexOf(0)]
  if (!topResult || topResult.status !== 'fulfilled') throw new Error('顶层页面注入失败')
}

// 标签页关闭时清理状态
chrome.tabs.onRemoved.addListener((tabId) => {
  tabStates.delete(tabId)
  chrome.storage.local.remove([`active_${tabId}`, `count_${tabId}`])
  // 源页面关掉，截图编辑窗也一起关，避免它留在无对应页面的状态。
  if (editorJob && editorJob.tabId === tabId) {
    chrome.windows.remove(editorJob.windowId).catch(() => {})
    editorJob = null
  }
  // 整页调整标签页关闭：该源页面没有其他线框标签页时，清掉快照（session 配额有限）。
  const srcTabId = wireframeTabs.get(tabId)
  if (srcTabId !== undefined) {
    wireframeTabs.delete(tabId)
    if (![...wireframeTabs.values()].includes(srcTabId)) {
      wireframeSnapshots.delete(srcTabId)
      chrome.storage.session.remove(`wireframe:${srcTabId}`).catch(() => {})
    }
  }
})

// 标签页更新时清理状态（导航到新页面）
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'loading') {
    tabStates.delete(tabId)
    // active_<tabId> 必须保留：刷新后 content script 依据它判断是否恢复选择器
    //（页面内关闭过的页刷新后保持关闭）。页面加载完成后 STATE_CHANGED 会上报真实状态覆盖它。
    chrome.storage.local.remove(`count_${tabId}`)
  }
  // 页面加载完成后主动注入 content script，确保自定义快捷键立即生效
  // 即使 content_scripts 配置对当前页面未生效（如扩展更新前已打开的页面）也能正常工作
  if (changeInfo.status === 'complete' && tab.url &&
      (tab.url.startsWith('http://') || tab.url.startsWith('https://'))) {
    ensureContentScriptInjected(tabId).catch(() => {})
  }
})

console.log('🎯 ElementSelector Background Service Worker 已启动')

// 页面运行期间动态创建的 iframe（例如点击按钮后才出现的弹窗）需要单独注入。
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) return
  const state = tabStates.get(details.tabId)
  if (!state || !state.isActive) return
  chrome.scripting.executeScript({
    target: { tabId: details.tabId, frameIds: [details.frameId] },
    files: ['i18n.js', 'content.js']
  }).catch(() => {})
  chrome.tabs.sendMessage(details.tabId, { type: 'START' }, { frameId: details.frameId }).catch(() => {})
})

async function updateLanguage() {
  await chrome.contextMenus.update('open-wireframe', { title: PinpointI18n.t('整页调整') }).catch(() => {})
  await chrome.contextMenus.update('capture-screenshot', { title: PinpointI18n.t('截图并复制') }).catch(() => {})
  await chrome.action.setTitle({ title: PinpointI18n.t('🎯 Prompt-Pinpoint（点击启动/停止）') })
}
PinpointI18n.onChange(() => updateLanguage().catch(() => {}))
PinpointI18n.ready.then(updateLanguage).catch(() => {})
