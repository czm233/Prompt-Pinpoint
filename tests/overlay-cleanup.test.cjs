const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')

const source = fs.readFileSync(require.resolve('../extension/content.js'), 'utf8')

// 从 content.js 里取出方法原文（按大括号配平），直接跑真实实现。
function method(name) {
  const start = source.indexOf(`    ${name}(`)
  assert.ok(start > 0, `content.js 里找不到 ${name}`)
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1)
  }
  throw new Error(`无法解析 ${name} 的方法体`)
}

// 只实现这几个方法用到的最小 DOM：属性匹配、父子关系、remove。
function makeNode(tag, attrs = {}) {
  const node = {
    tagName: tag,
    attrs,
    children: [],
    parentNode: null,
    appendChild(child) {
      child.parentNode = node
      node.children.push(child)
      return child
    },
    removeChild(child) {
      node.children = node.children.filter(item => item !== child)
      child.parentNode = null
      return child
    },
    remove() {
      if (node.parentNode) node.parentNode.removeChild(node)
    }
  }
  return node
}

const SELECTOR_ATTRS = /\[([^\]]+)\]/g
// 只支持 "[attr]" / "[a], [b]" 这类属性选择器，够这几个方法用。
function matches(node, selector) {
  return selector.split(',').some(part => {
    const names = [...part.matchAll(SELECTOR_ATTRS)].map(match => match[1])
    return names.length > 0 && names.every(name => node.attrs[name] === 'true')
  })
}

function walk(node, visit) {
  visit(node)
  node.children.forEach(child => walk(child, visit))
}

function setup() {
  const body = makeNode('body')
  const container = makeNode('div')
  const dialog = makeNode('dialog', { open: 'true' })
  const hover = makeNode('div', { 'data-pinpoint-hover-overlay': 'true' })
  const first = makeNode('div', { 'data-element-selector-overlay': 'true' })
  const second = makeNode('div', { 'data-element-selector-overlay': 'true' })
  // 目标元素在 dialog 里时，覆盖层被挂进 dialog（顶层渲染），不在容器里。
  body.appendChild(container)
  body.appendChild(dialog)
  dialog.appendChild(hover)
  dialog.appendChild(first)
  dialog.appendChild(second)

  const document = {
    querySelectorAll(selector) {
      const found = []
      walk(body, node => { if (matches(node, selector)) found.push(node) })
      return found
    },
    removeEventListener() {}
  }

  const context = vm.createContext({ document })
  const methods = vm.runInContext(`({ ${method('_removeUI')}, ${method('_purgeOverlayNodes')} })`, context)

  const selector = Object.assign({
    _container: container,
    _hoverOverlay: hover,
    _selectedOverlays: [first, second],
    _panel: null,
    _historyOverlay: null,
    _isDragging: false,
    _handleDragMouseMove: null,
    _handleDragMouseUp: null,
    _handleDragPointerCancel: null,
    _releaseDragPointer() {}
  }, methods)

  return { selector, body, container, dialog, hover, first, second }
}

test('退出选择器时清掉挂进 dialog 的覆盖层（ESC 后边框残留的 bug）', () => {
  const { selector, body, dialog } = setup()
  selector._removeUI()
  assert.equal(dialog.children.length, 0, 'dialog 里的悬停框与选中边框都必须移除')
  assert.ok(!body.children.includes(selector._container), '容器也要从页面上移除')
})

test('退出后清空覆盖层引用，避免下次判断还在', () => {
  const { selector } = setup()
  selector._removeUI()
  assert.equal(selector._hoverOverlay, null)
  assert.equal(selector._selectedOverlays.length, 0)
  assert.equal(selector._container, null)
})

test('引用已丢失的遗留覆盖层也能按属性清掉', () => {
  const { selector, dialog } = setup()
  const orphan = makeNode('div', { 'data-element-selector-overlay': 'true' })
  const orphanHover = makeNode('div', { 'data-pinpoint-hover-overlay': 'true' })
  dialog.appendChild(orphan)
  dialog.appendChild(orphanHover)
  selector._selectedOverlays = []
  selector._hoverOverlay = null

  selector._purgeOverlayNodes()

  assert.equal(dialog.children.length, 0, '旧版本或旧会话留下的覆盖层同样要清掉')
})

test('ESC 先收本帧，再广播给其他 frame', () => {
  const context = vm.createContext({})
  const calls = []
  const selector = vm.runInContext(`({ ${method('_stopAll')} })`, context)
  selector.stop = () => calls.push('stop')
  selector._broadcastCommand = command => calls.push('broadcast:' + command)
  selector._stopAll()
  assert.deepEqual(calls, ['stop', 'broadcast:STOP'], '广播失败时本帧也不能留下残留')
})

test('覆盖层关闭按钮先移除自己所在的节点', () => {
  assert.match(source, /overlayEl\.parentNode\.removeChild\(overlayEl\)/,
    '✕ 不能只依赖选择状态，状态已清空时也要能关掉标签')
  assert.match(source, /document\s*\n?\s*\.querySelectorAll\('\[data-element-selector-overlay\]'\)\s*\n?\s*\.forEach\(node => node\.remove\(\)\)/,
    '刷新覆盖层时要按属性清一遍旧的，别让 dialog 里的节点成为孤儿')
})