// 截图编辑器的纯逻辑：矩形归一化、可绘制判定、线宽。不碰 DOM，便于单测。
;(() => {
  if (globalThis.ScreenshotEditorCore) return

  // 拖动方向任意，统一成左上角 + 宽高。
  function normalizeRect(start, end) {
    return {
      x: Math.min(start.x, end.x),
      y: Math.min(start.y, end.y),
      width: Math.abs(end.x - start.x),
      height: Math.abs(end.y - start.y)
    }
  }

  // 手抖点一下不产生框；min 以图片像素为单位。
  function isDrawable(rect, min) {
    return !!rect && rect.width >= min && rect.height >= min
  }

  // 截图是设备像素宽度（Retina 通常是 CSS 宽的两倍），线宽要跟着放大。
  function lineWidthFor(imageWidth) {
    return Math.max(3, Math.round(imageWidth / 400))
  }

  globalThis.ScreenshotEditorCore = { normalizeRect, isDrawable, lineWidthFor }
})()