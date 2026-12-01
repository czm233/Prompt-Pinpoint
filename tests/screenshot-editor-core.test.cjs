const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')

function load() {
  const context = vm.createContext({})
  vm.runInContext(fs.readFileSync(require.resolve('../extension/editor-core.js'), 'utf8'), context)
  return context.ScreenshotEditorCore
}

test('rectangles normalize regardless of drag direction', () => {
  const core = load()
  const down = core.normalizeRect({ x: 10, y: 20 }, { x: 50, y: 60 })
  assert.equal(down.x, 10); assert.equal(down.y, 20); assert.equal(down.width, 40); assert.equal(down.height, 40)
  const up = core.normalizeRect({ x: 50, y: 60 }, { x: 10, y: 20 })
  assert.equal(up.x, 10); assert.equal(up.y, 20); assert.equal(up.width, 40); assert.equal(up.height, 40)
})

test('tiny drags do not create a box', () => {
  const core = load()
  assert.equal(core.isDrawable(core.normalizeRect({ x: 5, y: 5 }, { x: 7, y: 40 }), 4), false)
  assert.equal(core.isDrawable(core.normalizeRect({ x: 5, y: 5 }, { x: 15, y: 20 }), 4), true)
  assert.equal(core.isDrawable(null, 4), false)
})

test('stroke width follows the capture resolution', () => {
  const core = load()
  assert.equal(core.lineWidthFor(600), 3)
  assert.equal(core.lineWidthFor(1440), 4)
  assert.equal(core.lineWidthFor(2560), 6)
})