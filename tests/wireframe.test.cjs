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
