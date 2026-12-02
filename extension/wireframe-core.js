;((root, factory) => {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.WireframeCore = api
})(typeof self !== 'undefined' ? self : globalThis, () => {
  'use strict'

  // 整页调整（IntentMark）纯逻辑层：不碰 DOM，供 wireframe.js 与 node --test 共用。
  // 约定：rect 一律 { x, y, w, h }（数字，px，文档坐标）；
  //       history 条目 { id, type: 'move'|'resize', from, to }，按发生顺序排列。

  const GRID = 8   // 网格吸附
  const NOISE = 4  // 小于该像素视为手抖，忽略

  const snap = (v) => Math.round(v / GRID) * GRID

  // 单次拖拽结束后的降噪判定：位移/尺寸变化是否有效
  function isSignificant(mode, dx, dy, dW, dH) {
    if (mode === 'move') return Math.abs(dx) >= NOISE || Math.abs(dy) >= NOISE
    return Math.abs(dW) >= NOISE || Math.abs(dH) >= NOISE
  }

  // 聚类：初始快照 → 当前快照的差异（不是逐条轨迹）。
  // 同一元素多次操作：起点取第一次的 from，终点取当前实际 rect（复合操作不能丢移动量）。
  // currentRects: { [id]: rect } 每个块当前实际位置
  function collectChanges(history, currentRects) {
    const firstOf = new Map()
    for (const entry of history) {
      // 组操作（多选整体移动）：一条历史带 changes 数组，每个成员独立记录 from
      if (entry.changes) {
        for (const c of entry.changes) {
          if (!firstOf.has(c.id)) firstOf.set(c.id, c)
        }
      } else if (!firstOf.has(entry.id)) {
        firstOf.set(entry.id, entry)
      }
    }
    const moves = []
    const resizes = []
    for (const [id, first] of firstOf) {
      const cur = currentRects[id]
      if (!cur) continue
      const base = first.from
      const dx = Math.round(cur.x - base.x)
      const dy = Math.round(cur.y - base.y)
      const dW = Math.round(cur.w - base.w)
      const dH = Math.round(cur.h - base.h)
      if (Math.abs(dW) >= NOISE || Math.abs(dH) >= NOISE) {
        resizes.push({ id, fromW: base.w, toW: cur.w, fromH: base.h, toH: cur.h })
      }
      if (Math.abs(dx) >= NOISE || Math.abs(dy) >= NOISE) {
        moves.push({ id, dx, dy, cur: { x: cur.x, y: cur.y, w: cur.w, h: cur.h } })
      }
    }
    return { moveGroups: clusterMoves(moves), resizes }
  }

  // 组移动：方向相同（角度差 <12°）且距离接近（比值 0.7~1.3）合并；
  // 组内 ≥3 个元素且拖后左边界一致（±4px）→ 标注左对齐。
  function clusterMoves(moves) {
    const groups = []
    for (const m of moves) {
      const g = groups.find((g) => {
        const ref = g.items[0]
        const angleRef = Math.atan2(ref.dy, ref.dx)
        const angleM = Math.atan2(m.dy, m.dx)
        const distRef = Math.hypot(ref.dx, ref.dy)
        const distM = Math.hypot(m.dx, m.dy)
        const sameDir = Math.abs(angleRef - angleM) < 0.22
        const similar = distRef === 0 ? distM === 0 : Math.abs(distM / distRef - 1) < 0.3
        return sameDir && similar
      })
      if (g) g.items.push(m)
      else groups.push({ items: [m] })
    }
    return groups.map((g) => {
      const n = g.items.length
      const avgDx = Math.round(g.items.reduce((s, m) => s + m.dx, 0) / n)
      const avgDy = Math.round(g.items.reduce((s, m) => s + m.dy, 0) / n)
      const lefts = g.items.map((m) => m.cur.x)
      const aligned = n >= 3 && Math.max(...lefts) - Math.min(...lefts) <= 4
      return {
        ids: g.items.map((m) => m.id),
        avgDx,
        avgDy,
        alignedLeft: aligned ? Math.round(lefts.reduce((s, v) => s + v, 0) / n) : null
      }
    })
  }

  // 历史时间跳转（PS 式）：返回游标为 k（-1 = 初始）时每个块应有的 rect。
  // 等价于增量式 forward 应用 to / backward 应用 from。
  function computeRects(history, k, initialRects) {
    const rects = {}
    for (const id of Object.keys(initialRects)) {
      const r = initialRects[id]
      rects[id] = { x: r.x, y: r.y, w: r.w, h: r.h }
    }
    for (let i = 0; i <= k && i < history.length; i++) {
      const e = history[i]
      if (e.changes) {
        for (const c of e.changes) rects[c.id] = { x: c.to.x, y: c.to.y, w: c.to.w, h: c.to.h }
      } else {
        const to = e.to
        rects[e.id] = { x: to.x, y: to.y, w: to.w, h: to.h }
      }
    }
    return rects
  }

  // 意图包（下游契约，SPEC §5）
  function buildIntentPackage({ pageUrl, capturedAt, viewport, elements, changes, notes, screenshots }) {
    return {
      version: 1,
      product: 'IntentMark',
      pageUrl,
      capturedAt,
      viewport,
      elements,
      changes,
      screenshots: screenshots || { before: 'before.png', afterWireframe: 'wireframe.png' },
      notes: notes || ''
    }
  }

  // 人类可读的差异清单（历史面板核对用；nameOf: id → "tag·文本"）
  function changesToText({ moveGroups, resizes }, nameOf) {
    const name = (id) => (nameOf ? nameOf(id) : `#${id}`)
    const lines = []
    for (const g of moveGroups) {
      const dir = []
      if (g.avgDx > 0) dir.push(`右移 ${g.avgDx}px`)
      if (g.avgDx < 0) dir.push(`左移 ${-g.avgDx}px`)
      if (g.avgDy > 0) dir.push(`下移 ${g.avgDy}px`)
      if (g.avgDy < 0) dir.push(`上移 ${-g.avgDy}px`)
      const who = g.ids.length > 1 ? `${g.ids.map(name).join('、')}` : name(g.ids[0])
      lines.push(`- ${who}${dir.join('、')}${g.alignedLeft !== null ? `，左边界对齐到 x=${g.alignedLeft}` : ''}`)
    }
    for (const r of resizes) {
      const parts = []
      if (r.fromW !== r.toW) parts.push(`宽 ${r.fromW} → ${r.toW}`)
      if (r.fromH !== r.toH) parts.push(`高 ${r.fromH} → ${r.toH}`)
      lines.push(`- ${name(r.id)}${parts.join('、')}`)
    }
    return lines.length ? lines.join('\n') : ''
  }

  // 滚动状态还原：快照只存 HTML，内部可滚动容器的 scrollTop/Left 会丢。
  // 不还原 → 容器回到顶部，被裁掉的内容露出来（多抓块），可见内容整体位移（左右对照对不上）。
  // path = 从 body 出发的子元素下标路径（与 wireframe.js elPath 同口径）。
  // 返回 { restored, missed }：missed 是路径失效或滚不动的条目数，供诊断上报。
  function restoreScrollState(doc, state) {
    const result = { restored: 0, missed: 0 }
    if (!doc || !doc.body || !Array.isArray(state)) return result
    for (const item of state) {
      if (!item || !Array.isArray(item.path)) { result.missed++; continue }
      let node = doc.body
      for (const i of item.path) {
        node = node && node.children ? node.children[i] : null
        if (!node) break
      }
      if (!node) { result.missed++; continue }
      const top = Number(item.top) || 0
      const left = Number(item.left) || 0
      try {
        node.scrollTop = top
        node.scrollLeft = left
      } catch (e) { result.missed++; continue }
      if (Math.abs(node.scrollTop - top) > 1 || Math.abs(node.scrollLeft - left) > 1) result.missed++
      else result.restored++
    }
    return result
  }

  return { GRID, NOISE, snap, isSignificant, collectChanges, clusterMoves, computeRects, buildIntentPackage, changesToText, restoreScrollState }
})
