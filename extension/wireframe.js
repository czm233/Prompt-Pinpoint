;(() => {
  'use strict'

  const { snap, isSignificant, collectChanges, computeRects, buildIntentPackage, changesToText } = window.WireframeCore
  const t = (key, values) => window.PinpointI18n.t(key, values)

  const srcTabId = Number(new URLSearchParams(location.search).get('src'))
  const probe = document.getElementById('probe')
  const canvas = document.getElementById('canvas')
  const historyList = document.getElementById('history-list')
  const intentBox = document.getElementById('intent-box')
  const notesBox = document.getElementById('notes-box')
  const captureInfo = document.getElementById('capture-info')
  const blockCount = document.getElementById('block-count')
  const btnUndo = document.getElementById('btn-undo')
  const btnRedo = document.getElementById('btn-redo')
  const btnCopy = document.getElementById('btn-copy')
  const btnChips = document.getElementById('btn-chips')

  const MAX_BLOCKS = 2400
  const EDGE = 6 // 靠近块边缘 6px 内按住 = 改大小，其余 = 移动

  let elements = []   // { id, tag, text, rect, depth, selector, block }
  let history = []    // { id, type, from, to }
  let cursor = -1
  let selectedBlock = null
  const selection = new Set()
  let drag = null
  let captureDiag = null
  let snapshotMeta = null
  let canvasW = 1440

  /* ---------- 快照加载 ---------- */

  chrome.runtime.sendMessage({ type: 'GET_WIREFRAME_SNAPSHOT', srcTabId }).then((snapData) => {
    if (!snapData || !snapData.html) {
      captureInfo.textContent = t('快照加载失败，请回到原页面重新打开整页调整')
      captureInfo.classList.add('error')
      return
    }
    snapshotMeta = snapData
    canvasW = snapData.viewport.w
    probe.style.width = snapData.viewport.w + 'px'
    probe.style.height = snapData.viewport.h + 'px'
    canvas.style.width = snapData.viewport.w + 'px'
    probe.srcdoc = injectBase(snapData.html, snapData.url)

    let done = false
    const tryCapture = () => {
      if (done) return
      if (!probe.contentDocument || !probe.contentDocument.body) return
      done = true
      capture()
    }
    probe.addEventListener('load', tryCapture)
    // 兜底：个别跨域资源挂起时 load 迟迟不来，CSS 布局通常早已就位。
    setTimeout(tryCapture, 6000)
  }).catch(() => {
    captureInfo.textContent = t('快照加载失败，请回到原页面重新打开整页调整')
    captureInfo.classList.add('error')
  })

  function injectBase(html, url) {
    const base = '<base href="' + url.replace(/"/g, '&quot;') + '">'
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + base)
    if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + base)
    return base + html
  }

  /* ---------- 抓取与线框块（算法平移自原型 app.js） ---------- */

  function visible(el) {
    // Walk up ancestor chain: if any ancestor has display:none / visibility:hidden / opacity:0,
    // the element is effectively invisible even though its own computed style looks fine.
    // (getComputedStyle does not reflect ancestor opacity multiplication.)
    // Also check overflow:hidden / overflow:clip ancestors: if the element is completely
    // outside the ancestor's visible rect, it's clipped → effectively invisible.
    const win = probe.contentDocument.defaultView
    const body = probe.contentDocument.body
    const elRect = el.getBoundingClientRect()
    for (let node = el; node && node !== body; node = node.parentElement) {
      const s = win.getComputedStyle(node)
      if (s.display === 'none' || s.visibility === 'hidden') return false
      if (parseFloat(s.opacity) === 0) return false
      // Ancestor overflow clipping (skip element itself — always "inside" itself)
      if (node !== el) {
        const ov = s.overflowX + s.overflowY
        if (ov.includes('hidden') || ov.includes('clip')) {
          const pRect = node.getBoundingClientRect()
          if (elRect.right <= pRect.left || elRect.bottom <= pRect.top ||
              elRect.left >= pRect.right || elRect.top >= pRect.bottom) {
            return false
          }
        }
      }
    }
    return true
  }

  function directText(el) {
    let text = ''
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent
    }
    return text.trim()
  }

  function sizeOk(el) {
    const r = el.getBoundingClientRect()
    return r.width >= 10 && r.height >= 8
  }

  // 控件/媒体类：整体一个叶子块，不深入（内部结构对意图表达无意义）
  const CONTROL_TAGS = ['img', 'input', 'button', 'textarea', 'select']
  const isControl = (el) => CONTROL_TAGS.includes(el.tagName.toLowerCase())

  // 量出容器"自己的那部分文字"的矩形（Range 只圈文本节点，不含子元素）
  function textRangeRect(el) {
    const doc = probe.contentDocument
    const range = doc.createRange()
    let started = false
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        if (!started) { range.setStart(node, 0); started = true }
        try { range.setEnd(node, node.textContent.length) } catch (e) { return null }
      }
    }
    if (!started) return null
    try {
      const r = range.getBoundingClientRect()
      return (r.width >= 10 && r.height >= 8) ? r : null
    } catch (e) { return null }
  }

  // 伪元素文字（::before/::after content）不在 DOM 里，DOM 遍历看不到，单独读 computed style
  function pseudoText(el) {
    const win = probe.contentDocument.defaultView
    for (const pseudo of ['::before', '::after']) {
      let c = null
      try { c = win.getComputedStyle(el, pseudo).content } catch (e) {}
      if (typeof c === 'string' && c !== 'none' && c !== 'normal' && c !== '""' && c !== "''") {
        const m = c.match(/^"(.*)"$/s)
        // 单字符内容基本是图标字体（iconfont），不属于文字块
        if (m && m[1].trim().length >= 2) return m[1]
      }
    }
    return ''
  }

  // 深度优先抓取。目标：**每一个用户看得见的文字/控件都要有块**。
  // 1) 链接是原子单位：<a> 整卡一个块（文字取内部第一个文字叶子，放精确位置），
  //    内部的按钮/图片/输入框保留独立块，其余文字碎块不再产生（卡片标题重影的根源）。
  // 2) 控件直接成块；其余容器一律深入（卡片内部 h3/p 独立成块）。
  // 3) 容器自己的直接文本：子树没产出时容器整体成块；子树有产出时用 Range
  //    单独把文字部分量出来成块（<div>热门专题<a>更多</a></div> 不能丢字）。
  // 4) 子树没产出也没文字时，读伪元素 content 兜底（组件库标题常用 ::before 渲染）。
  function firstTextLeaf(el) {
    for (const c of el.children) {
      if (directText(c) && sizeOk(c)) return c
      const deep = firstTextLeaf(c)
      if (deep) return deep
    }
    return null
  }

  function collect(el, out, depth, ownDone) {
    let produced = false
    for (const child of el.children) {
      const tag = child.tagName.toUpperCase()
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue
      if (tag === 'A') {
        if (sizeOk(child) && visible(child)) {
          const leaf = firstTextLeaf(child)
          // 框 = 整个 <a>（卡片大小）；文字 = 内部第一个文字叶子，镜像到它的精确位置
          const tr = leaf ? textRangeRect(leaf) : textRangeRect(child)
          const text = leaf ? directText(leaf) : directText(child)
          out.push({ el: child, depth, tr, text: text || undefined, fontEl: leaf || child, atomicCard: true })
          produced = true
          if (out.length >= MAX_BLOCKS) return true
          // 卡片里的控件保留独立块（GO 按钮/图片/输入框）；图片框不带 alt 文字——
          // 卡片图片的 alt 通常就是工具名，会跟卡片标题重复（"Loomy" 显示两份的根源）
          for (const c of child.querySelectorAll('button,input,textarea,select,img')) {
            if (!sizeOk(c) || !visible(c)) continue
            out.push({ el: c, depth: depth + 1, tr: textRangeRect(c), plainFrame: c.tagName.toLowerCase() === 'img' })
            if (out.length >= MAX_BLOCKS) return true
          }
        }
        continue
      }
      if (isControl(child)) {
        if (sizeOk(child) && visible(child)) {
          out.push({ el: child, depth, tr: textRangeRect(child) })
          produced = true
          if (out.length >= MAX_BLOCKS) return true
          // 按钮深入一层：内层 span 的文字单独成块（精确位置），按钮框本身不重复显示内层文字
          if (child.tagName.toLowerCase() === 'button') {
            if (collect(child, out, depth + 1, true)) produced = true
            if (out.length >= MAX_BLOCKS) return true
          }
        }
        continue
      }
      if (collect(child, out, depth + 1)) produced = true
      if (out.length >= MAX_BLOCKS) return true
    }
    const own = directText(el)
    const ok = sizeOk(el) && visible(el)
    if (own && ok && !ownDone) {
      const tr = textRangeRect(el)
      if (produced) {
        if (tr) out.push({ el, depth, rect: tr, tr })
      } else {
        out.push({ el, depth, tr })
      }
      produced = true
    } else if (!produced && ok && !ownDone) {
      const p = pseudoText(el)
      if (p) out.push({ el, depth, text: p, pseudo: true })
    }
    return produced
  }

  function roughSelector(el) {
    const doc = probe.contentDocument
    const parts = []
    let node = el
    while (node && node !== doc.body && parts.length < 6) {
      let part = node.tagName.toLowerCase()
      if (node.id) {
        parts.unshift('#' + node.id)
        return 'body > ' + parts.join(' > ')
      }
      const parent = node.parentElement
      if (parent) {
        const same = Array.prototype.filter.call(parent.children, (c) => c.tagName === node.tagName)
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')'
      }
      parts.unshift(part)
      node = parent
    }
    return 'body' + (parts.length ? ' > ' + parts.join(' > ') : '')
  }

  function capture() {
    const doc = probe.contentDocument
    const captureStart = performance.now()
    const found = []
    collect(doc.body, found, 1)
    let pseudoBlocks = 0

    canvas.innerHTML = ''
    elements = []
    const docH = Math.max(doc.documentElement.scrollHeight, snapshotMeta.viewport.h)
    probe.style.height = docH + 'px'
    canvas.style.height = docH + 'px'

    found.forEach((item, i) => {
      const el = item.el
      const r = item.rect || el.getBoundingClientRect()
      const tag = el.tagName.toLowerCase()
      const block = document.createElement('div')
      block.className = 'block tag-' + tag
      block.style.left = snap(r.x) + 'px'
      block.style.top = snap(r.y) + 'px'
      block.style.width = r.width + 'px'
      block.style.height = r.height + 'px'
      // 块文字：按钮等控件只显示自己直接的文字（内层结构由各自的块负责，避免重影）；
      // 输入框取值/占位符，图片取 alt
      let text
      if (item.text !== undefined) text = item.text
      else if (item.plainFrame) text = ''
      else if (tag === 'img') text = el.getAttribute('alt') || '🖼'
      else if (item.tr) text = directText(el)
      else text = el.value || el.getAttribute('placeholder') || ''
      // 文字镜像层：按原页面文字的精确位置与字体摆放，半透明模式下与原文字严丝合缝重叠
      const probeWin = probe.contentDocument.defaultView
      const cs = probeWin.getComputedStyle(item.fontEl || el)
      const mirror = document.createElement('span')
      mirror.className = 'mirror'
      mirror.textContent = text.slice(0, 40) || '　'
      if (item.tr) {
        mirror.style.left = (item.tr.x - r.x) + 'px'
        mirror.style.top = (item.tr.y - r.y) + 'px'
        const padL = parseFloat(cs.paddingLeft) || 0
        const padR = parseFloat(cs.paddingRight) || 0
        mirror.style.width = Math.max(10, el.clientWidth - padL - padR) + 'px'
      } else {
        mirror.style.left = '6px'
        mirror.style.top = '2px'
      }
      mirror.style.fontSize = cs.fontSize
      mirror.style.fontWeight = cs.fontWeight
      mirror.style.fontFamily = cs.fontFamily
      mirror.style.lineHeight = cs.lineHeight
      mirror.style.letterSpacing = cs.letterSpacing
      mirror.style.setProperty('--pc', cs.color)
      block.appendChild(mirror)
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = '#' + (i + 1) + ' ' + tag
      block.appendChild(chip)

      const info = {
        id: i + 1,
        tag,
        text: text.trim().slice(0, 40),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        depth: item.depth,
        selector: roughSelector(el)
      }
      info.block = block
      info.elPath = elPath(el)
      if (item.atomicCard) {
        info.atomicCard = true
        info.trRect = item.tr ? { x: item.tr.x, y: item.tr.y, w: item.tr.width, h: item.tr.height } : null
      }
      bindBlock(block, info)
      elements.push(info)
      if (item.pseudo) pseudoBlocks++
    })

    captureDiag = {
      blocks: elements.length,
      found: found.length,
      truncated: found.length >= MAX_BLOCKS,
      pseudoBlocks,
      ms: Math.round(performance.now() - captureStart)
    }
    adjustPhantomCards().catch(() => {})

    // 渲染层级与编号解耦：按面积降序垫底——大块在下、小块浮上层。
    // 视觉重叠时小块永远可点可拖（编号仍按 DOM 抓取序，刷新重开保持一致）。
    const byArea = elements.slice().sort((a, b) => (b.rect.w * b.rect.h) - (a.rect.w * a.rect.h))
    for (const e of byArea) canvas.appendChild(e.block)

    history = []
    cursor = -1
    renderHistory()
    blockCount.textContent = t('{n} 个元素', { n: elements.length })
    document.title = t('整页调整') + ' — ' + (snapshotMeta.title || snapshotMeta.url)
  }

  // 视觉存在性检查：原子卡片若背景图在 probe 里根本没渲染出来（页面上看不见这张卡），
  // 整卡框就是"画了一个不存在的东西"——把块缩到文字矩形，只框真实可见的那行字。
  //
  // 三类背景：
  // (a) CSS background-image → 已经在 computed style 里 → 用 <img> 测试 URL 是否存活
  //     存活=真实卡片保持整卡；失败=背景已死 → 缩块
  // (b) data-bg / data-background 懒加载属性 → 依赖页面 JS 转成 CSS
  //     probe iframe 不执行 JS → 永不渲染 → 直接缩块（不测试 URL，测了也没用）
  // (c) 无任何背景 → 不属于幻影卡，保留整卡
  //
  // 缩块落地时若用户已对该块做过操作，同步重写该块的历史矩形并保留用户平移——
  // 用户的拖拽不被静默回滚，意图包不产生伪造条目，redo 不会让幻影整卡框复活。
  async function adjustPhantomCards() {
    const win = probe.contentDocument.defaultView
    const tasks = []
    const lazyShrink = []

    for (const info of elements) {
      if (!info.atomicCard || !info.trRect) continue
      const el = resolveEl(info.elPath)
      if (!el) continue
      let url = null
      for (const d of [el, ...el.querySelectorAll('*')]) {
        const bg = win.getComputedStyle(d).backgroundImage
        const m = bg && bg.match(/url\((['"]?)(.*?)\1\)/)
        if (m && m[2] && m[2] !== 'none') { url = m[2]; break }
      }
      if (!url) {
        // (b) 懒加载属性：probe 里永远不会渲染 → 直接缩，不等网络测试
        let hasLazy = false
        for (const d of [el, ...el.querySelectorAll('*')]) {
          if ((d.getAttribute('data-bg') || d.getAttribute('data-background') || '').trim()) {
            hasLazy = true; break
          }
        }
        if (hasLazy) { lazyShrink.push(info); continue }
        // (c) 无背景 → 保持整卡
        continue
      }
      // (a) CSS background-image → 测试 URL
      tasks.push(new Promise((resolve) => {
        const img = probe.contentDocument.createElement('img')
        let done = false
        const finish = (ok) => { if (!done) { done = true; resolve({ info, ok }) } }
        img.onload = () => finish(img.naturalWidth > 0)
        img.onerror = () => finish(false)
        setTimeout(() => finish(true), 2500)
        try { img.src = url } catch (e) { finish(false) }
      }))
    }

    // 懒加载背景卡片直接缩（无需异步等待网络测试）
    let shrunk = lazyShrink.length
    for (const info of lazyShrink) shrinkPhantomCard(info)

    if (tasks.length) {
      const results = await Promise.all(tasks)
      for (const { info, ok } of results) {
        if (ok) continue
        shrinkPhantomCard(info)
        shrunk++
      }
    }

    if (shrunk) {
      captureDiag.phantomShrunk = shrunk
      history = history.slice(0, cursor + 1)
      renderHistory()
    }
  }

  function shrinkPhantomCard(info) {
    const tr = info.trRect
    if (!tr) return
    const b = info.block
    const old = info.rect
    const curLeft = parseFloat(b.style.left)
    const curTop = parseFloat(b.style.top)
    // 用户在探测期间做的平移保留：块 = 文字矩形 + 用户位移
    const userDx = (isNaN(curLeft) ? old.x : curLeft) - old.x
    const userDy = (isNaN(curTop) ? old.y : curTop) - old.y
    const nl = tr.x + userDx
    const nt = tr.y + userDy
    b.style.left = snap(nl) + 'px'
    b.style.top = snap(nt) + 'px'
    b.style.width = tr.w + 'px'
    b.style.height = tr.h + 'px'
    const mirror = b.querySelector('.mirror')
    if (mirror) { mirror.style.left = '0px'; mirror.style.top = '0px' }
    // 重写历史中该块的矩形：抹掉幻影尺寸差，保留用户平移
    const dxH = Math.round(tr.x - old.x)
    const dyH = Math.round(tr.y - old.y)
    const dwH = Math.round(tr.w - old.w)
    const dhH = Math.round(tr.h - old.h)
    const fixRect = (rct) => ({ x: rct.x + dxH, y: rct.y + dyH, w: rct.w + dwH, h: rct.h + dhH })
    for (const e of history) {
      if (e.changes) {
        for (const c of e.changes) if (c.id === info.id) { c.from = fixRect(c.from); c.to = fixRect(c.to) }
      } else if (e.id === info.id) {
        e.from = fixRect(e.from)
        e.to = fixRect(e.to)
      }
    }
    info.rect = { x: Math.round(nl), y: Math.round(nt), w: Math.round(tr.w), h: Math.round(tr.h) }
    info.atomicShrunk = true
  }

  /* ---------- 拖拽与改尺寸（平移自原型，历史改为纯数据条目） ---------- */

  function resizeDirAt(block, clientX, clientY) {
    const r = block.getBoundingClientRect()
    const band = Math.min(EDGE, r.width / 4, r.height / 4)
    const nearR = r.right - clientX <= band
    const nearB = r.bottom - clientY <= band
    if (nearR && nearB) return 'resize-both'
    if (nearR) return 'resize-r'
    if (nearB) return 'resize-b'
    return 'move'
  }

  function cursorFor(dir) {
    if (dir === 'resize-r') return 'ew-resize'
    if (dir === 'resize-b') return 'ns-resize'
    if (dir === 'resize-both') return 'nwse-resize'
    return 'grab'
  }

  function bindBlock(block, info) {
    block.addEventListener('pointermove', (e) => {
      if (drag) return
      block.style.cursor = cursorFor(resizeDirAt(block, e.clientX, e.clientY))
    })

    block.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      // Ctrl/Cmd/Shift + 点击：加入/移出多选，不进入拖拽（框图工具习惯）
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        select(block, true)
        e.preventDefault()
        return
      }
      if (!selection.has(info.id)) select(block, false)
      const mode = selection.size > 1 ? 'move' : resizeDirAt(block, e.clientX, e.clientY)
      const origs = {}
      for (const id of selection) {
        const b = elements.find(el => el.id === id).block
        origs[id] = { x: parseFloat(b.style.left), y: parseFloat(b.style.top), w: parseFloat(b.style.width), h: parseFloat(b.style.height) }
        b.classList.add('dragging')
      }
      drag = {
        mode,
        id: info.id,
        block,
        ids: [...selection],
        origs,
        startX: e.clientX,
        startY: e.clientY,
        orig: origs[info.id]
      }
      block.style.cursor = mode === 'move' ? 'grabbing' : cursorFor(mode)
      try { block.setPointerCapture(e.pointerId) } catch (err) { /* capture 失效不阻塞拖拽 */ }
      e.preventDefault()
    })
  }

  // 拖拽/改尺寸的 move/up 挂在 document 级：不依赖 setPointerCapture 的 target 重定向
  // （capture 在部分场景不生效，鼠标移出块后事件 target 变回画布，块级监听会丢事件）。
  document.addEventListener('pointermove', (e) => {
    if (!drag) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY
    if (drag.mode === 'move') {
      for (const id of drag.ids) {
        const o = drag.origs[id]
        const b = elements.find(el => el.id === id).block
        b.style.left = o.x + dx + 'px'
        b.style.top = o.y + dy + 'px'
      }
    }
    if (drag.mode.includes('resize')) {
      const block = drag.block
      if (drag.mode !== 'resize-b') block.style.width = Math.max(20, drag.orig.w + dx) + 'px'
      if (drag.mode !== 'resize-r') block.style.height = Math.max(16, drag.orig.h + dy) + 'px'
    }
  })

  document.addEventListener('pointerup', () => {
    if (!drag) return
    const block = drag.block
    for (const id of drag.ids) elements.find(el => el.id === id).block.classList.remove('dragging')
    const o = drag.orig
    const mode = drag.mode
    const dragIds = drag.ids
    const dragOrigs = drag.origs
    drag = null
    block.style.cursor = 'grab'

    // 吸附到网格 + 下限 clamp（上限不限制——块拖出画布时撑大画布）
    const fix = (orig, nxRaw, nyRaw) => {
      const nx = Math.max(0, snap(nxRaw))
      const ny = Math.max(0, snap(nyRaw))
      return { nx, ny, nw: orig.w, nh: orig.h }
    }
    const primary = fix(o, parseFloat(block.style.left), parseFloat(block.style.top))
    if (mode.includes('resize')) {
      primary.nw = Math.max(20, snap(parseFloat(block.style.width)))
      primary.nh = Math.max(16, snap(parseFloat(block.style.height)))
    }
    const dx = Math.round(primary.nx - o.x)
    const dy = Math.round(primary.ny - o.y)
    const dW = Math.round(primary.nw - o.w)
    const dH = Math.round(primary.nh - o.h)

    // 降噪：手抖忽略（整组按同一主增量判定）
    if (!isSignificant(mode, dx, dy, dW, dH)) {
      for (const gid of dragIds) {
        const go = dragOrigs[gid]
        const gb = elements.find(el => el.id === gid).block
        gb.style.left = go.x + 'px'
        gb.style.top = go.y + 'px'
        gb.style.width = go.w + 'px'
        gb.style.height = go.h + 'px'
      }
      return
    }

    const applied = []
    for (const gid of dragIds) {
      const go = dragOrigs[gid]
      const gb = elements.find(el => el.id === gid).block
      let g = { nx: go.x, ny: go.y, nw: go.w, nh: go.h }
      if (mode === 'move') g = fix(go, parseFloat(gb.style.left), parseFloat(gb.style.top))
      if (mode.includes('resize')) { g.nw = primary.nw; g.nh = primary.nh }
      gb.style.left = g.nx + 'px'
      gb.style.top = g.ny + 'px'
      gb.style.width = g.nw + 'px'
      gb.style.height = g.nh + 'px'
      applied.push({ id: gid, from: go, to: { x: g.nx, y: g.ny, w: g.nw, h: g.nh } })

      // 块的右/下边界超出画布时撑大画布，滚动条自动出现
      const right = g.nx + g.nw
      if (right > canvasW) {
        canvasW = right
        canvas.style.width = right + 'px'
        if (document.body.classList.contains('mode-overlay')) probe.style.width = right + 'px'
      }
      const bottom = g.ny + g.nh
      const canvasH = parseFloat(canvas.style.height) || 0
      if (bottom > canvasH) canvas.style.height = bottom + 'px'
    }

    history = history.slice(0, cursor + 1)
    if (applied.length > 1) {
      // 多选整组移动：一条历史记录承载全部成员，撤销/重做整组一步
      history.push({ type: 'move', changes: applied })
    } else {
      const a = applied[0]
      history.push({ id: a.id, type: mode === 'move' ? 'move' : 'resize', from: a.from, to: a.to })
    }
    cursor = history.length - 1
    renderHistory()
  })

  function select(block, additive = false) {
    const info = elements.find(e => e.block === block)
    if (!info) return
    if (additive) {
      if (selection.has(info.id)) {
        selection.delete(info.id)
        block.classList.remove('selected')
        if (selectedBlock === block) selectedBlock = null
        return
      }
    } else {
      clearSelection()
    }
    selection.add(info.id)
    block.classList.add('selected')
    selectedBlock = block
  }

  function clearSelection() {
    for (const e of elements) e.block.classList.remove('selected')
    selection.clear()
    selectedBlock = null
  }

  // 点空白处 / Esc 清空多选
  canvas.addEventListener('pointerdown', (e) => {
    if (e.target === canvas && !e.ctrlKey && !e.metaKey && !e.shiftKey) clearSelection()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !(e.ctrlKey || e.metaKey)) clearSelection()
  })

  /* ---------- 历史与时间跳转 ---------- */

  const initialRects = () => {
    const rects = {}
    for (const e of elements) rects[e.id] = { x: snap(e.rect.x), y: snap(e.rect.y), w: e.rect.w, h: e.rect.h }
    return rects
  }

  function currentRects() {
    const rects = {}
    for (const e of elements) {
      rects[e.id] = {
        x: parseFloat(e.block.style.left),
        y: parseFloat(e.block.style.top),
        w: parseFloat(e.block.style.width),
        h: parseFloat(e.block.style.height)
      }
    }
    return rects
  }

  function nameOf(id) {
    const e = elements.find((el) => el.id === id)
    if (!e) return '#' + id
    return e.tag + '·' + (e.text ? e.text.slice(0, 12) : '(空)')
  }

  function setCursor(k) {
    const rects = computeRects(history, k, initialRects())
    for (const e of elements) {
      const r = rects[e.id]
      if (!r) continue
      e.block.style.left = r.x + 'px'
      e.block.style.top = r.y + 'px'
      e.block.style.width = r.w + 'px'
      e.block.style.height = r.h + 'px'
    }
    cursor = k
    renderHistory()
  }

  function undo() { if (cursor >= 0) setCursor(cursor - 1) }
  function redo() { if (cursor < history.length - 1) setCursor(cursor + 1) }

  function describe(entry) {
    if (entry.changes) {
      return '[' + t('移') + '] ' + t('{n} 个元素', { n: entry.changes.length })
    }
    if (entry.type === 'resize') {
      return '[' + t('尺寸') + '] ' + nameOf(entry.id)
    }
    return '[' + t('移') + '] ' + nameOf(entry.id)
  }

  function renderHistory() {
    historyList.innerHTML = ''
    if (history.length === 0) {
      const li = document.createElement('li')
      li.className = 'muted'
      li.textContent = t('还没有操作')
      historyList.appendChild(li)
    }
    history.forEach((entry, i) => {
      const li = document.createElement('li')
      if (i === cursor) li.className = 'current'
      if (i > cursor) li.className = 'future'
      const no = document.createElement('span')
      no.className = 'no'
      no.textContent = '#' + (i + 1)
      const label = document.createElement('span')
      label.textContent = describe(entry)
      const dxdy = document.createElement('span')
      dxdy.className = 'dxdy'
      if (entry.changes) {
        const dx = entry.changes[0].to.x - entry.changes[0].from.x
        const dy = entry.changes[0].to.y - entry.changes[0].from.y
        dxdy.textContent = '(' + (dx > 0 ? '+' : '') + dx + ', ' + (dy > 0 ? '+' : '') + dy + ')'
      } else if (entry.type === 'resize') {
        const dW = entry.to.w - entry.from.w
        const dH = entry.to.h - entry.from.h
        dxdy.textContent = '(' + (dW > 0 ? '+' : '') + dW + ', ' + (dH > 0 ? '+' : '') + dH + ')'
      } else {
        const dx = entry.to.x - entry.from.x
        const dy = entry.to.y - entry.from.y
        dxdy.textContent = '(' + (dx > 0 ? '+' : '') + dx + ', ' + (dy > 0 ? '+' : '') + dy + ')'
      }
      li.appendChild(no)
      li.appendChild(label)
      li.appendChild(dxdy)
      li.addEventListener('click', () => setCursor(i))
      historyList.appendChild(li)
    })
    btnUndo.disabled = cursor < 0
    btnRedo.disabled = cursor >= history.length - 1
    intentBox.value = changesToText(collectChanges(history, currentRects()), nameOf)
  }

  /* ---------- 意图包：截图 + 复制 JSON + 下载两张图 ---------- */

  async function copyIntent() {
    btnCopy.disabled = true
    try {
      // after 截图：临时只显示画布（隐藏顶栏与左右栏），截完还原
      document.body.classList.add('capturing')
      await doubleRaf()
      let afterShot = null
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'CAPTURE_WIREFRAME_AFTER' })
        afterShot = (resp && resp.dataUrl) || null
      } catch { /* 截图失败不阻塞意图包复制 */ }
      document.body.classList.remove('capturing')

      const changes = collectChanges(history, currentRects())
      const pack = buildIntentPackage({
        pageUrl: snapshotMeta.url,
        capturedAt: snapshotMeta.capturedAt,
        viewport: snapshotMeta.viewport,
        elements: elements.map((e) => ({
          id: e.id, tag: e.tag, text: e.text, rect: e.rect, depth: e.depth, selector: e.selector
        })),
        changes,
        notes: notesBox.value.trim(),
        screenshots: {
          before: snapshotMeta.beforeShot ? 'before.png' : null,
          afterWireframe: afterShot ? 'wireframe.png' : null
        }
      })

      pack.diagnostics = captureDiag

      await navigator.clipboard.writeText(JSON.stringify(pack, null, 2))

      const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '')
      if (snapshotMeta.beforeShot) await downloadDataUrl(snapshotMeta.beforeShot, 'intentmark-before-' + stamp + '.png')
      if (afterShot) await downloadDataUrl(afterShot, 'intentmark-after-' + stamp + '.png')

      flashButton(btnCopy, t('✓ 已复制'))
    } catch (error) {
      flashButton(btnCopy, t('复制失败：{error}', { error: error.message || error }))
    } finally {
      btnCopy.disabled = false
    }
  }

  async function downloadDataUrl(dataUrl, filename) {
    const blob = await (await fetch(dataUrl)).blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }

  function flashButton(button, text) {
    const original = button.textContent
    button.textContent = text
    setTimeout(() => { button.textContent = original }, 2000)
  }

  function flashText(el, text) {
    const original = el.textContent
    el.textContent = text
    setTimeout(() => { el.textContent = original }, 2000)
  }

  /* ---------- 纠错：右键块 → 复制识别报告 ---------- */

  // 元素定位存"从 body 出发的下标路径"而不是元素引用：
  // 切换左右/半透明会移动 probe iframe，浏览器会强制重载 iframe——
  // 旧的元素引用会脱离文档（读位置/样式全是零），路径可以在新文档里重新找到它
  function elPath(el) {
    const path = []
    let node = el
    const body = probe.contentDocument.body
    while (node && node !== body) {
      const parent = node.parentElement
      if (!parent) break
      path.unshift(Array.prototype.indexOf.call(parent.children, node))
      node = parent
    }
    return path
  }

  function resolveEl(path) {
    let node = probe.contentDocument.body
    for (const i of path) {
      node = node.children[i]
      if (!node) return null
    }
    return node
  }

  function buildErrorReport(info) {
    const el = resolveEl(info.elPath)
    const live = el && el.isConnected
    const cs = live ? probe.contentDocument.defaultView.getComputedStyle(el) : {}
    const r = live ? el.getBoundingClientRect() : { x: 0, y: 0, w: 0, h: 0 }
    return {
      type: 'wireframe-error-report',
      page: { url: snapshotMeta.url, title: snapshotMeta.title, viewport: snapshotMeta.viewport, capturedAt: snapshotMeta.capturedAt },
      block: { id: info.id, tag: info.tag, text: info.text, rect: info.rect, depth: info.depth, selector: info.selector },
      original: live ? {
        outerHTML: (el.outerHTML || '').slice(0, 2000),
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        style: { fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight, color: cs.color, display: cs.display, position: cs.position }
      } : { stale: true },
      capture: captureDiag,
      historyOps: history.length
    }
  }

  const ctxMenu = document.getElementById('ctx-menu')
  let ctxTarget = null
  canvas.addEventListener('contextmenu', (e) => {
    const b = e.target.closest('.block')
    if (!b) return
    e.preventDefault()
    ctxTarget = b
    ctxMenu.style.left = e.clientX + 'px'
    ctxMenu.style.top = e.clientY + 'px'
    ctxMenu.classList.add('open')
  })
  document.getElementById('ctx-report').addEventListener('click', async () => {
    ctxMenu.classList.remove('open')
    if (!ctxTarget) return
    const info = elements.find(el => el.block === ctxTarget)
    if (!info) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(buildErrorReport(info), null, 2))
      flashText(captureInfo, t('识别报告已复制'))
    } catch (err) {
      flashText(captureInfo, t('复制失败：{error}', { error: err.message || err }))
    }
  })
  document.addEventListener('pointerdown', (e) => {
    if (!ctxMenu.contains(e.target)) ctxMenu.classList.remove('open')
  }, true)

  function doubleRaf() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }

  /* ---------- 事件绑定与 i18n ---------- */

  btnUndo.addEventListener('click', undo)
  btnRedo.addEventListener('click', redo)
  btnCopy.addEventListener('click', copyIntent)

  // 编号 chip 默认隐藏，顶栏「编号」切换（隐藏时块的文字照常显示，编号仍进意图包）
  document.body.classList.add('hide-chips')
  btnChips.addEventListener('click', () => {
    const hidden = document.body.classList.toggle('hide-chips')
    btnChips.classList.toggle('on', !hidden)
  })

  // 显示模式：左右（快照 | 线框并排）/ 半透明（快照垫底，线框半透明覆盖其上，同容器滚动天然同步）
  const btnModeSide = document.getElementById('btn-mode-side')
  const btnModeOverlay = document.getElementById('btn-mode-overlay')
  const snapshotScroll = document.querySelector('.snapshot-scroll')
  const canvasViewport = document.querySelector('.canvas-viewport')

  function setMode(overlay) {
    document.body.classList.toggle('mode-overlay', overlay)
    btnModeSide.classList.toggle('on', !overlay)
    btnModeOverlay.classList.toggle('on', overlay)
    if (overlay) {
      canvasViewport.insertBefore(probe, canvas)
      probe.style.width = canvasW + 'px'
    } else {
      snapshotScroll.appendChild(probe)
      probe.style.width = snapshotMeta.viewport.w + 'px'
      // 切回左右时先对齐滚动位置，之后由滚动同步保持一致
      snapshotScroll.scrollTop = canvasViewport.scrollTop
      snapshotScroll.scrollLeft = canvasViewport.scrollLeft
    }
  }
  btnModeSide.addEventListener('click', () => setMode(false))
  btnModeOverlay.addEventListener('click', () => setMode(true))

  // 左右模式滚动同步：任一边滚动，另一边跟着滚，始终对照页面同一区域
  //（半透明模式两边在同一滚动容器里天然同步，无需处理）
  let scrollSyncing = false
  function syncScrollFrom(src, dst) {
    if (scrollSyncing || document.body.classList.contains('mode-overlay')) return
    scrollSyncing = true
    dst.scrollTop = src.scrollTop
    dst.scrollLeft = src.scrollLeft
    scrollSyncing = false
  }
  snapshotScroll.addEventListener('scroll', () => syncScrollFrom(snapshotScroll, canvasViewport))
  canvasViewport.addEventListener('scroll', () => syncScrollFrom(canvasViewport, snapshotScroll))
  // 滚动时收起右键识别菜单（菜单位置是固定定位，会飘）
  snapshotScroll.addEventListener('scroll', () => ctxMenu.classList.remove('open'))
  canvasViewport.addEventListener('scroll', () => ctxMenu.classList.remove('open'))

  // 蒙版浓度滑杆（仅半透明模式可见）：0.1–0.9，默认 0.6
  const ovAlpha = document.getElementById('ov-alpha')
  ovAlpha.addEventListener('input', () => {
    document.body.style.setProperty('--mask', ovAlpha.value / 100)
  })

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault()
      if (e.shiftKey) redo()
      else undo()
    }
  })

  window.PinpointI18n.ready.then(() => {
    window.PinpointI18n.render(document)
    notesBox.placeholder = t('补充说明（可选）')
    document.title = t('整页调整')
  })
})()
