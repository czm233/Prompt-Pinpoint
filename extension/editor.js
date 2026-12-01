// 截图编辑窗：在截图上画红框，复制回剪贴板。由截图提示缩略图打开。
;(() => {
  'use strict'

  const { normalizeRect, isDrawable, lineWidthFor } = window.ScreenshotEditorCore
  const t = (key, values) => window.PinpointI18n.t(key, values)

  const canvas = document.getElementById('canvas')
  const ctx = canvas.getContext('2d')
  const stage = document.getElementById('stage')
  const status = document.getElementById('status')
  const btnUndo = document.getElementById('btn-undo')
  const btnCopy = document.getElementById('btn-copy')

  const STROKE = '#ff3b30'
  const STAGE_PADDING = 24

  let image = null
  let rects = []        // { x, y, width, height }，单位是图片像素
  let drag = null       // { start, current }
  let frame = 0
  let copying = false

  PinpointI18n.ready.then(() => {
    PinpointI18n.render()
    return chrome.runtime.sendMessage({ target: 'screenshot-editor', type: 'READY' })
  }).then(boot).catch(fail)

  function fail() {
    status.textContent = t('截图加载失败，请重新截图')
  }

  /* ---------- 载入与布局 ---------- */

  async function boot(payload) {
    if (!payload?.dataUrl) throw new Error('no screenshot')
    image = await loadImage(payload.dataUrl)
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    layout()
    await resizeWindowOnce()
    layout()
    redraw()
    bind()
    document.body.classList.add('ready')
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('decode failed'))
      img.src = src
    })
  }

  // 图片按窗口可用空间等比缩放显示；导出始终用原始像素。
  function layout() {
    if (!image) return
    const availW = Math.max(120, stage.clientWidth - STAGE_PADDING * 2)
    const availH = Math.max(120, stage.clientHeight - STAGE_PADDING * 2)
    const scale = Math.min(1, availW / image.naturalWidth, availH / image.naturalHeight)
    canvas.style.width = Math.round(image.naturalWidth * scale) + 'px'
    canvas.style.height = Math.round(image.naturalHeight * scale) + 'px'
  }

  // 初始窗口按图片原始尺寸伸开（受屏幕限制），避免小截图周围一大片空白。
  async function resizeWindowOnce() {
    try {
      const current = await chrome.windows.getCurrent()
      const width = Math.min(screen.availWidth - 40, Math.max(480, image.naturalWidth + STAGE_PADDING * 2))
      const height = Math.min(screen.availHeight - 60, Math.max(360, image.naturalHeight + 104))
      if (Math.abs(width - current.width) > 8 || Math.abs(height - current.height) > 8) {
        await chrome.windows.update(current.id, { width, height })
      }
    } catch {}
  }

  /* ---------- 绘制 ---------- */

  function bind() {
    window.addEventListener('resize', layout)
    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerCancel)
    btnUndo.addEventListener('click', undo)
    btnCopy.addEventListener('click', copy)
    window.addEventListener('keydown', onKeyDown)
  }

  function displayScale() {
    const box = canvas.getBoundingClientRect()
    return box.width ? canvas.width / box.width : 1
  }

  function toImage(event) {
    const box = canvas.getBoundingClientRect()
    const sx = box.width ? canvas.width / box.width : 1
    const sy = box.height ? canvas.height / box.height : 1
    return {
      x: Math.min(canvas.width, Math.max(0, (event.clientX - box.left) * sx)),
      y: Math.min(canvas.height, Math.max(0, (event.clientY - box.top) * sy))
    }
  }

  function onPointerDown(event) {
    if (!image || event.button !== 0) return
    canvas.setPointerCapture(event.pointerId)
    drag = { start: toImage(event), current: toImage(event) }
    schedule()
  }

  function onPointerMove(event) {
    if (!drag) return
    drag.current = toImage(event)
    schedule()
  }

  function onPointerUp(event) {
    if (!drag) return
    drag.current = toImage(event)
    const rect = normalizeRect(drag.start, drag.current)
    const min = Math.max(2, Math.round(4 * displayScale()))
    drag = null
    if (isDrawable(rect, min)) {
      rects.push(rect)
      updateUndo()
    }
    schedule()
  }

  function onPointerCancel() {
    drag = null
    schedule()
  }

  function schedule() {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      redraw()
    })
  }

  function redraw() {
    if (!image) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(image, 0, 0)
    ctx.strokeStyle = STROKE
    ctx.lineWidth = lineWidthFor(canvas.width)
    for (const rect of rects) ctx.strokeRect(rect.x, rect.y, rect.width, rect.height)
    if (drag) {
      const preview = normalizeRect(drag.start, drag.current)
      if (isDrawable(preview, 1)) ctx.strokeRect(preview.x, preview.y, preview.width, preview.height)
    }
  }

  function updateUndo() {
    btnUndo.disabled = rects.length === 0
  }

  function undo() {
    if (!rects.length) return
    rects.pop()
    updateUndo()
    status.textContent = ''
    schedule()
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      window.close()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault()
      undo()
      return
    }
    if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      copy()
    }
  }

  /* ---------- 复制 ---------- */

  async function copy() {
    if (!image || copying) return
    copying = true
    btnCopy.disabled = true
    status.textContent = ''
    try {
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob(value => value ? resolve(value) : reject(new Error('encode failed')), 'image/png')
      })
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
      await chrome.runtime.sendMessage({
        target: 'screenshot-editor', type: 'DONE', dataUrl: canvas.toDataURL('image/png')
      }).catch(() => {})
      const current = await chrome.windows.getCurrent()
      await chrome.windows.remove(current.id)
    } catch (error) {
      status.textContent = t('复制失败，请重试')
      copying = false
      btnCopy.disabled = false
    }
  }
})()