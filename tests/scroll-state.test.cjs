const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const core = require('../extension/wireframe-core.js')

// 极简 DOM 桩：只实现 restoreScrollState 用到的 children / scrollTop / scrollLeft。
function el(children = [], scroll = {}) {
  const node = { children, scrollTop: 0, scrollLeft: 0, maxTop: scroll.maxTop ?? Infinity, maxLeft: scroll.maxLeft ?? Infinity }
  Object.defineProperty(node, 'scrollTop', {
    get() { return this._t || 0 },
    set(v) { this._t = Math.max(0, Math.min(v, this.maxTop)) }
  })
  Object.defineProperty(node, 'scrollLeft', {
    get() { return this._l || 0 },
    set(v) { this._l = Math.max(0, Math.min(v, this.maxLeft)) }
  })
  return node
}

test('restoreScrollState 按下标路径还原容器滚动位置', () => {
  const pane = el([], { maxTop: 400 })
  const wrap = el([el(), pane])
  const doc = { body: el([wrap]) }
  const r = core.restoreScrollState(doc, [{ path: [0, 1], top: 210, left: 0 }])
  assert.equal(pane.scrollTop, 210)
  assert.deepEqual(r, { restored: 1, missed: 0 })
})

test('restoreScrollState 横向滚动一并还原', () => {
  const row = el([], { maxLeft: 300 })
  const doc = { body: el([row]) }
  core.restoreScrollState(doc, [{ path: [0], top: 0, left: 120 }])
  assert.equal(row.scrollLeft, 120)
})

test('restoreScrollState 路径失效计入 missed，不抛异常', () => {
  const doc = { body: el([el()]) }
  const r = core.restoreScrollState(doc, [{ path: [5, 2], top: 100 }, { path: 'bad', top: 1 }])
  assert.deepEqual(r, { restored: 0, missed: 2 })
})

test('restoreScrollState 内容变短滚不动时计入 missed（诊断可见，不静默）', () => {
  const short = el([], { maxTop: 30 })
  const doc = { body: el([short]) }
  const r = core.restoreScrollState(doc, [{ path: [0], top: 210 }])
  assert.equal(short.scrollTop, 30)
  assert.deepEqual(r, { restored: 0, missed: 1 })
})

test('restoreScrollState 无 state / 无 body 时安全返回', () => {
  assert.deepEqual(core.restoreScrollState({ body: el() }, undefined), { restored: 0, missed: 0 })
  assert.deepEqual(core.restoreScrollState(null, [{ path: [0], top: 1 }]), { restored: 0, missed: 0 })
})

// background 采集端：executeScript 注入函数必须把内部滚动容器一起存进快照。
test('background 快照采集函数记录 scrollState（跳过未滚动/不可滚动元素）', () => {
  const bg = fs.readFileSync(require.resolve('../extension/background.js'), 'utf8')
  const anchor = bg.indexOf('async function openWireframe')
  const start = bg.indexOf('func: () => {', anchor)
  assert.ok(start > 0, '采集函数应为具名 body 形式')
  const end = bg.indexOf('\n      }\n    })', start)
  assert.ok(end > start, '采集函数结束边界可定位')
  const src = bg.slice(start + 'func: '.length, end + '\n      }'.length)
  const scrolled = { scrollTop: 210, scrollLeft: 0, scrollHeight: 433, clientHeight: 199, scrollWidth: 600, clientWidth: 600 }
  const idle = { scrollTop: 0, scrollLeft: 0, scrollHeight: 100, clientHeight: 100, scrollWidth: 100, clientWidth: 100 }
  const notScrollable = { scrollTop: 5, scrollLeft: 0, scrollHeight: 100, clientHeight: 100, scrollWidth: 100, clientWidth: 100 }
  scrolled.parentElement = null
  const body = { children: [scrolled], querySelectorAll: () => [idle, notScrollable, scrolled] }
  scrolled.parentElement = body
  const context = vm.createContext({
    document: { body, documentElement: { outerHTML: '<html></html>' }, title: 'T' },
    location: { href: 'https://example.com/' },
    innerWidth: 1440, innerHeight: 900, scrollX: 0, scrollY: 0,
    Array
  })
  // vm 上下文里的 Array/Object 与宿主不同 realm，deepEqual 会因原型不同失败：跨 realm 走 JSON
  const fn = vm.runInContext('(' + src + ')', context)
  const snap = JSON.parse(JSON.stringify(fn()))
  assert.equal(snap.viewport.w, 1440)
  assert.deepEqual(snap.scrollState, [{ path: [0], top: 210, left: 0 }])
})