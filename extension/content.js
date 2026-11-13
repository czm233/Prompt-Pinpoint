/**
 * ElementSelector Extension - Content Script
 * 注入到页面中，实现元素选择功能
 *
 * 功能：
 * 1. 悬停高亮：鼠标悬停时，元素显示蓝色虚线边框
 * 2. 点击选中：点击元素后，显示选中状态（彩色边框）
 * 3. 多元素选择：支持选中最多10个元素
 * 4. 选择器生成：优先使用 data-testid，其次生成唯一 CSS 选择器
 * 5. 浮动面板：显示已选中的元素信息，提供复制/清除/关闭按钮
 */

;(function() {
  'use strict'

  const IS_TOP_FRAME = window === window.top

  // 防止重复加载
  if (window.__ElementSelectorExtension) {
    return
  }

  // ==================== 面板尺寸预设 ====================

  const PANEL_SIZE_PRESETS = {
    small: {
      panelWidth: '233px',
      panelHeight: '300px',
      panelBorderRadius: '12px',
      headerPadding: '4px 2px 4px 8px',
      headerGap: '6px',
      iconBtnSize: '36px',
      iconBtnPadding: '6px',
      svgIconSize: 20,
      selectedInfoFontSize: '13px',
      selectedInfoMarginLeft: '2px',
      copyBarHeight: '44px',
      copyBarFontSize: '13px',
      contentPadding: '4px 6px',
      promptInputPadding: '6px 8px',
      promptInputFontSize: '12px',
      placeholderFontSize: '11px',
      hintFontSize: '11px',
      urlLabelFontSize: '11px',
      urlLabelPadding: '4px 8px',
      cardPadding: '2px 4px',
      labelElFontSize: '12px',
      labelElMinWidth: '24px',
      smallBtnSize: '24px',
      smallBtnPadding: '4px',
      btnGroupGap: '4px',
      dividerHeight: '16px',
    },
    medium: {
      panelWidth: '280px',
      panelHeight: '360px',
      panelBorderRadius: '14px',
      headerPadding: '6px 4px 6px 10px',
      headerGap: '8px',
      iconBtnSize: '42px',
      iconBtnPadding: '8px',
      svgIconSize: 24,
      selectedInfoFontSize: '15px',
      selectedInfoMarginLeft: '4px',
      copyBarHeight: '52px',
      copyBarFontSize: '15px',
      contentPadding: '6px 8px',
      promptInputPadding: '8px 10px',
      promptInputFontSize: '14px',
      placeholderFontSize: '13px',
      hintFontSize: '13px',
      urlLabelFontSize: '13px',
      urlLabelPadding: '5px 10px',
      cardPadding: '4px 6px',
      labelElFontSize: '14px',
      labelElMinWidth: '28px',
      smallBtnSize: '30px',
      smallBtnPadding: '5px',
      btnGroupGap: '5px',
      dividerHeight: '20px',
    },
    large: {
      panelWidth: '340px',
      panelHeight: '440px',
      panelBorderRadius: '16px',
      headerPadding: '8px 6px 8px 14px',
      headerGap: '10px',
      iconBtnSize: '50px',
      iconBtnPadding: '10px',
      svgIconSize: 28,
      selectedInfoFontSize: '17px',
      selectedInfoMarginLeft: '6px',
      copyBarHeight: '62px',
      copyBarFontSize: '17px',
      contentPadding: '8px 12px',
      promptInputPadding: '10px 14px',
      promptInputFontSize: '16px',
      placeholderFontSize: '15px',
      hintFontSize: '15px',
      urlLabelFontSize: '15px',
      urlLabelPadding: '6px 12px',
      cardPadding: '6px 8px',
      labelElFontSize: '16px',
      labelElMinWidth: '34px',
      smallBtnSize: '36px',
      smallBtnPadding: '6px',
      btnGroupGap: '6px',
      dividerHeight: '24px',
    },
  }

  // ==================== 工具函数 ====================

  /**
   * 生成元素的唯一选择器
   */
  function generateSelector(element) {
    // 1. 优先使用 data-testid
    const testId = element.getAttribute('data-testid')
    if (testId) {
      return '[data-testid="' + testId + '"]'
    }

    // 2. 尝试使用 id
    if (element.id) {
      return '#' + element.id
    }

    // 3. 生成唯一 CSS 选择器
    const parts = []
    let current = element

    while (current && current !== document.body) {
      let selector = current.tagName.toLowerCase()

      // 添加类名（取第一个有意义的类名）
      if (current.className && typeof current.className === 'string') {
        const classes = current.className.trim().split(/\s+/).filter(c => c && !c.startsWith('_'))
        if (classes.length > 0) {
          selector += '.' + classes[0]
        }
      }

      // 如果有多个相同元素，添加 nth-of-type
      const parent = current.parentElement
      if (parent) {
        const siblings = Array.from(parent.children).filter(child => child.tagName === current.tagName)
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1
          selector += ':nth-of-type(' + index + ')'
        }
      }

      parts.unshift(selector)
      current = current.parentElement

      // 限制深度
      if (parts.length >= 4) break
    }

    return parts.join(' > ')
  }

  /**
   * 获取元素的文本内容（截取前50字符）
   */
  function getTextContent(element) {
    const text = element.textContent ? element.textContent.trim() : ''
    return text.length > 50 ? text.substring(0, 50) + '...' : text
  }

  /**
   * 收集元素的完整信息，返回结构化对象
   */
  function collectElementInfo(element) {
    const info = {}
    const tagName = element.tagName.toLowerCase()
    info.tagName = tagName
    info.selector = generateSelector(element)

    // 语义属性
    const attrConfig = [
      ['type', ['input', 'button']],
      ['placeholder', ['input', 'textarea']],
      ['name', ['input', 'select', 'textarea', 'button']],
      ['href', ['a']],
      ['src', ['img', 'video', 'audio', 'iframe']],
      ['alt', ['img']],
      ['role', null],
      ['aria-label', null],
      ['for', ['label']],
      ['action', ['form']],
      ['method', ['form']],
      ['data-testid', null]
    ]
    const attrs = []
    for (const [attr, tags] of attrConfig) {
      if (tags === null || tags.includes(tagName)) {
        const val = element.getAttribute(attr)
        if (val !== null && val !== '') {
          attrs.push(attr + '=' + val)
        }
      }
    }
    if (['input', 'select', 'textarea'].includes(tagName) && element.value) {
      attrs.push('value=' + element.value)
    }
    info.attrs = attrs

    // 状态信息
    const states = []
    if (element.disabled) states.push('disabled')
    if (element.checked) states.push('checked')
    if (element.readOnly) states.push('readOnly')
    if (element.required) states.push('required')
    if (element.hidden) states.push('hidden')
    info.states = states

    // 文本内容
    info.text = getTextContent(element)

    // 关联标签（仅表单元素）
    if (['input', 'select', 'textarea'].includes(tagName)) {
      let labelText = ''
      if (element.id) {
        const label = document.querySelector('label[for="' + element.id + '"]')
        if (label) labelText = label.textContent.trim()
      }
      if (!labelText) {
        const parentLabel = element.closest('label')
        if (parentLabel) {
          const clone = parentLabel.cloneNode(true)
          clone.querySelectorAll('input, select, textarea').forEach(i => i.remove())
          labelText = clone.textContent.trim()
        }
      }
      if (labelText) {
        info.label = labelText.length > 50 ? labelText.substring(0, 50) + '...' : labelText
      }
    }

    // 尺寸与位置
    const rect = element.getBoundingClientRect()
    info.size = Math.round(rect.width) + 'x' + Math.round(rect.height)
    info.coords = {
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY)
    }

    const vw = window.innerWidth
    const vh = window.innerHeight
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    const posY = centerY < vh / 3 ? PinpointI18n.t('顶部') : centerY < vh * 2 / 3 ? PinpointI18n.t('中部') : PinpointI18n.t('底部')
    const posX = centerX < vw / 3 ? PinpointI18n.t('偏左') : centerX < vw * 2 / 3 ? PinpointI18n.t('居中') : PinpointI18n.t('偏右')
    info.position = PinpointI18n.t('页面') + posY + posX

    // 层级上下文（最近的语义化祖先）
    const semanticTags = ['form', 'nav', 'header', 'footer', 'main', 'aside', 'section', 'article', 'dialog']
    let parent = element.parentElement
    while (parent && parent !== document.body) {
      const parentTag = parent.tagName.toLowerCase()
      if (semanticTags.includes(parentTag) || parent.getAttribute('role')) {
        let ctx = '<' + parentTag
        if (parent.id) {
          ctx += '#' + parent.id
        } else if (parent.className && typeof parent.className === 'string') {
          const cls = parent.className.trim().split(/\s+/)[0]
          if (cls) ctx += '.' + cls
        }
        ctx += '>'
        info.context = ctx + PinpointI18n.t(' 内')
        break
      }
      parent = parent.parentElement
    }

    return info
  }

  /**
   * 将结构化信息格式化为文本
   */
  function formatElementInfo(info, id) {
    const lines = []

    // 标题行
    let title = PinpointI18n.t('[元素 ') + id + '] <' + info.tagName
    const typeAttr = info.attrs.find(function(a) { return a.startsWith('type=') })
    if (typeAttr) title += ' ' + typeAttr
    title += '>'
    if (info.text) title += ' "' + info.text + '"'
    lines.push(title)

    // 选择器
    lines.push(PinpointI18n.t('  选择器: ') + info.selector)

    // iframe 内的选择器需要先定位 frame，再在 frame 文档内查询
    if (info.frame) {
      lines.push('  iframe: ' + info.frame.url + ' (frameId=' + info.frame.id + ')')
    }

    // 属性
    if (info.attrs.length > 0) {
      lines.push(PinpointI18n.t('  属性: ') + info.attrs.join(' | '))
    }

    // 关联标签
    if (info.label) {
      lines.push(PinpointI18n.t('  关联标签: "') + info.label + '"')
    }

    // 状态
    if (info.states.length > 0) {
      lines.push(PinpointI18n.t('  状态: ') + info.states.join(' | '))
    }

    // 位置
    let posLine = PinpointI18n.t('  位置: ') + info.position + ' (' + info.size + ')'
    if (info.coords) {
      posLine += ' @(' + info.coords.x + ', ' + info.coords.y + ')'
    }
    lines.push(posLine)

    // 上下文
    if (info.context) {
      lines.push(PinpointI18n.t('  上下文: ') + info.context)
    }

    return lines.join('\n')
  }

  /**
   * 创建带样式的元素
   */
  function createElement(tag, styles, attrs) {
    const el = document.createElement(tag)
    if (styles) {
      Object.assign(el.style, styles)
    }
    if (attrs) {
      for (const key in attrs) {
        if (attrs.hasOwnProperty(key)) {
          if (key === 'textContent') {
            el.textContent = attrs[key]
          } else if (key === 'innerHTML') {
            el.innerHTML = attrs[key]
          } else {
            el.setAttribute(key, attrs[key])
          }
        }
      }
    }
    return el
  }

  // ==================== ElementSelector 主类 ====================

  const ElementSelector = {
    _isActive: false,
    _isPaused: false,  // 暂停选择状态
    _devMode: false,   // 开发者模式：允许选中插件自身元素
    _panelSize: 'small', // 面板尺寸预设
    _selectedElements: [],
    _hoveredElement: null,
    _nextId: 1, // 用于生成唯一 ID（编号不再回收）
    _frameId: 0,
    _topUrl: window.location.href,
    _isTopFrame: IS_TOP_FRAME,

    // DOM 元素引用
    _container: null,
    _hoverOverlay: null,
    _selectedOverlays: [],
    _panel: null,

    // 拖拽相关状态
    _isDragging: false,
    _dragStartX: 0,
    _dragStartY: 0,
    _panelStartX: 0,
    _panelStartY: 0,
    _handleDragMouseMove: null,
    _handleDragMouseUp: null,
    _handleDragPointerCancel: null,
    _dragHandle: null,
    _dragPointerId: null,

    // 拖拽结束后防止 click 误触发
    _wasDragging: false,

    // 历史记录浮层
    _historyOverlay: null,

    // 事件处理函数
    _handleMouseMove: null,
    _handleClick: null,
    _handleKeyDown: null,
    _handleScroll: null,
    _handleResize: null,

    // URL 变化检测
    _lastUrl: null,
    _urlCheckInterval: null,

    /**
     * 启动选择器
     */
    start() {
      if (this._isActive) {
        // 状态说“开着”但面板已经被页面清掉时不能直接返回，否则会一直卡在无面板状态。
        if (this._container && this._container.isConnected && this._container.contains(this._panel)) return
        this.stop()
      }
      // 每次打开都是一次新的选择会话；复制历史使用独立 storage.local，不受影响。
      this._resetState()
      // 上一次会话（或旧版本脚本）可能在本帧留下覆盖层，开新会话前先清干净。
      this._purgeOverlayNodes()
      this._isActive = true
      this._isPaused = false
      try {
        this._createUI()
        this._bindEvents()
        if (document.body) document.body.style.cursor = 'crosshair'
      } catch (error) {
        // 建面板失败时把状态复位，避免留下“记着开着却没有面板”的僵尸态。
        this._isActive = false
        try { this._removeUI() } catch (e) {}
        throw error
      }
      this._notifyStateChange()
      console.log('ElementSelector 已启动')
    },

    /**
     * 停止选择器
     */
    stop() {
      if (!this._isActive) return
      this._isActive = false
      this._isPaused = false
      this._unbindEvents()
      this._removeUI()
      this._resetState()
      if (document.body) document.body.style.cursor = ''
      this._notifyStateChange()
      console.log('ElementSelector 已停止')
    },

    /**
     * 退出选择模式：先收掉本帧，再通知其他 frame 一起收。
     * 广播（background / webNavigation 枚举 frame）失败时，本帧也不会留下残留。
     */
    _stopAll() {
      this.stop()
      this._broadcastCommand('STOP')
    },

    /**
     * 切换状态
     */
    toggle() {
      if (this._isActive) {
        const panelAlive = !!(this._container && this._container.isConnected &&
          this._panel && this._container.contains(this._panel))
        this.stop()
        // 面板本来就不在 = 状态残留，直接重建，而不是“关掉一个看不见的面板”。
        if (panelAlive) return
      }
      this.start()
    },

    /**
     * 获取选中的元素信息
     */
    getSelected() {
      return this._selectedElements.map(el => ({
        selector: el.selector,
        info: el.info
      }))
    },

    // ==================== 内部方法 ====================

    _resetState() {
      this._selectedElements = []
      this._hoveredElement = null
      this._nextId = 1
    },

    _sizeConfig() {
      return PANEL_SIZE_PRESETS[this._panelSize] || PANEL_SIZE_PRESETS.small
    },

    _createUI() {
      // 创建容器
      this._container = createElement('div', {
        position: 'fixed',
        top: '0',
        left: '0',
        width: '0',
        height: '0',
        zIndex: '2147483647',
        pointerEvents: 'none'
      })

      // 创建悬停遮罩
      this._hoverOverlay = createElement('div', {
        position: 'fixed',
        pointerEvents: 'none',
        border: '2px dashed #3b82f6',
        background: 'rgba(59, 130, 246, 0.1)',
        zIndex: '2147483646',
        transition: 'all 0.1s ease',
        display: 'none'
      }, { 'data-pinpoint-hover-overlay': 'true' })
      this._container.appendChild(this._hoverOverlay)

      // 创建浮动面板
      if (this._isTopFrame) {
        this._panel = this._createPanel()
        this._container.appendChild(this._panel)
      }

      document.body.appendChild(this._container)
    },

    // SVG 图标定义（不含固定 width/height，由代码动态设置）
    _icons: {
      copyAll: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
      clear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>',
      clearAll: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="9" y1="10" x2="15" y2="16"></line><line x1="15" y1="10" x2="9" y2="16"></line></svg>',
      pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>',
      resume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>',
      close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>',
      history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>'
    },

    /**
     * 创建标题栏图标按钮
     */
    _createIconButton(iconKey, title, onClick) {
      const sc = this._sizeConfig()
      const btn = createElement('button', {
        background: 'transparent',
        border: 'none',
        color: '#fff',
        width: sc.iconBtnSize,
        height: sc.iconBtnSize,
        borderRadius: '6px',
        cursor: 'pointer',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: sc.iconBtnPadding,
        transition: 'background 0.15s ease, opacity 0.15s ease',
        flexShrink: '0',
        opacity: '0.85'
      }, { title: title })
      btn.innerHTML = this._icons[iconKey]
      // 动态设置 SVG 图标尺寸
      const svg = btn.querySelector('svg')
      if (svg) {
        svg.setAttribute('width', sc.svgIconSize)
        svg.setAttribute('height', sc.svgIconSize)
      }
      btn.addEventListener('mouseenter', () => {
        btn.style.background = 'rgba(255,255,255,0.2)'
        btn.style.opacity = '1'
      })
      btn.addEventListener('mouseleave', () => {
        btn.style.background = 'transparent'
        btn.style.opacity = '0.85'
      })
      btn.onclick = (e) => {
        e.stopPropagation()
        onClick()
      }
      return btn
    },

    _createPanel() {
      const self = this
      const sc = this._sizeConfig()
      const panel = createElement('div', {
        position: 'fixed',
        bottom: '20px',
        right: '20px',
        width: sc.panelWidth,
        height: sc.panelHeight,
        background: '#fff',
        borderRadius: sc.panelBorderRadius,
        boxShadow: '0 4px 20px rgba(0,0,0,0.15)',
        zIndex: '2147483646',
        overflow: 'hidden',
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        pointerEvents: 'auto',
        display: 'flex',
        flexDirection: 'column'
      }, { 'data-element-selector-panel': 'true' })

      // 标题栏（同时作为拖拽手柄）
      const header = createElement('div', {
        background: 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)',
        color: '#fff',
        padding: sc.headerPadding,
        display: 'flex',
        alignItems: 'center',
        flexShrink: '0',
        cursor: self._devMode ? 'default' : 'grab',
        userSelect: 'none',
        touchAction: 'none',
        gap: sc.headerGap
      }, { id: 'es-panel-header' })

      // 左侧：已选择元素信息（利用剩余空间）
      const selectedInfo = createElement('span', {
        flex: '0 0 ' + sc.labelElMinWidth,
        width: sc.labelElMinWidth,
        minWidth: sc.labelElMinWidth,
        marginLeft: sc.selectedInfoMarginLeft,
        fontSize: sc.selectedInfoFontSize,
        fontWeight: '500',
        color: 'rgba(255,255,255,0.9)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        textAlign: 'center',
        boxSizing: 'border-box'
      }, { id: 'es-selected-info', textContent: '0' })
      header.appendChild(selectedInfo)

      // 右侧：图标按钮组
      const btnGroup = createElement('div', {
        display: 'flex',
        alignItems: 'center',
        gap: '2px',
        flexShrink: '0',
        marginLeft: 'auto'
      }, { id: 'es-header-buttons' })
      header.appendChild(btnGroup)

      // 绑定拖拽事件（开发者模式下禁用，避免与元素选择冲突）
      header.addEventListener('pointerdown', (e) => {
        if (self._devMode) return
        if (e.button !== 0) return
        if (e.target.closest('button')) return
        self._startDrag(e)
      })

      panel.appendChild(header)

      // 初始化标题栏按钮（此时 this._panel 尚未赋值，直接操作 btnGroup）
      this._populateHeaderButtons(btnGroup, selectedInfo)

      // 中间区域：内容 + Prompt 横向排列
      const middleRow = createElement('div', {
        display: 'flex',
        flex: '1',
        minHeight: '0'
      })

      // 左侧：内容区域
      const content = createElement('div', {
        padding: sc.contentPadding,
        flex: '1',
        minHeight: '0',
        overflowY: 'auto',
        // 始终预留滚动条槽位，避免列表达到滚动阈值时卡片宽度和按钮间距跳变。
        scrollbarGutter: 'stable'
      }, { id: 'es-panel-content' })
      this._updatePanelContent(content)
      middleRow.appendChild(content)

      // 右侧：Prompt 输入区
      const promptSection = createElement('div', {
        width: '50%',
        flexShrink: '0',
        borderLeft: 'none',
        background: '#1e1e1e',
        position: 'relative'
      })

      const promptInput = createElement('textarea', {
        width: '100%',
        height: '100%',
        border: 'none',
        borderRadius: '0',
        padding: sc.promptInputPadding,
        fontSize: sc.promptInputFontSize,
        fontFamily: 'inherit',
        resize: 'none',
        outline: 'none',
        boxSizing: 'border-box',
        pointerEvents: 'auto',
        display: 'block',
        background: 'transparent',
        color: '#fff',
        wordWrap: 'break-word',
        overflowWrap: 'break-word',
        whiteSpace: 'pre-wrap',
        position: 'relative',
        zIndex: '1'
      }, { id: 'es-prompt-input', placeholder: '' })

      // 自定义居中 placeholder
      const placeholderDiv = createElement('div', {
        position: 'absolute',
        top: '0',
        left: '0',
        right: '0',
        bottom: '0',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#666',
        fontSize: sc.placeholderFontSize,
        textAlign: 'center',
        lineHeight: '1.6',
        pointerEvents: 'none',
        zIndex: '0'
      })
      placeholderDiv.innerHTML = PinpointI18n.t('prompt编写区域<br>将prompt写在这里<br>点击复制会一起复制到剪切板')

      const togglePlaceholder = () => {
        placeholderDiv.style.display = promptInput.value ? 'none' : 'flex'
      }
      promptInput.addEventListener('input', togglePlaceholder)
      promptInput.addEventListener('focus', () => {
        promptInput.style.borderColor = '#3b82f6'
      })
      promptInput.addEventListener('blur', () => {
        promptInput.style.borderColor = '#e2e8f0'
      })
      promptInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          self._copyAllSelectors()
        }
      })
      promptSection.appendChild(placeholderDiv)
      promptSection.appendChild(promptInput)
      middleRow.appendChild(promptSection)
      panel.appendChild(middleRow)

      // 复制全部按钮（占满宽度）
      const copyBar = createElement('button', {
        width: '100%',
        height: sc.copyBarHeight,
        padding: '0',
        background: '#3b82f6',
        color: '#fff',
        border: 'none',
        fontSize: sc.copyBarFontSize,
        fontWeight: '500',
        cursor: 'pointer',
        flexShrink: '0',
        transition: 'background 0.15s ease'
      }, { id: 'es-copy-bar', textContent: PinpointI18n.t('复制') })
      copyBar.addEventListener('mouseenter', () => {
        if (!copyBar._isFeedback) copyBar.style.background = '#2563eb'
      })
      copyBar.addEventListener('mouseleave', () => {
        if (!copyBar._isFeedback) copyBar.style.background = '#3b82f6'
      })
      copyBar.onclick = () => self._copyAllSelectors()
      panel.appendChild(copyBar)

      return panel
    },

    _updatePanelContent(content) {
      const self = this
      const sc = this._sizeConfig()
      content.innerHTML = ''

      if (this._selectedElements.length === 0) {
        content.innerHTML =
          '<div style="color: #b0b0b0; font-size: ' + sc.hintFontSize + '; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; line-height: 1.6;">' +
            PinpointI18n.t('<span>Cmd+点击 临时恢复交互</span>') +
            PinpointI18n.t('<span>⏸ 长期恢复交互</span>') +
          '</div>'
        return
      }

      // 颜色数组，用于区分不同元素
      const colors = [
        '#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6',
        '#ec4899', '#14b8a6', '#f97316', '#06b6d4', '#84cc16'
      ]

      // 按 URL 分组
      const currentUrl = window.location.href
      const grouped = {}
      this._selectedElements.forEach((el) => {
        const url = el.url || currentUrl
        if (!grouped[url]) grouped[url] = []
        grouped[url].push(el)
      })

      // 当前页面排在最前面
      const urls = Object.keys(grouped).sort((a, b) => {
        if (a === currentUrl) return -1
        if (b === currentUrl) return 1
        return a.localeCompare(b)
      })

      urls.forEach((url, urlIndex) => {
        const elements = grouped[url]
        const isCurrentPage = url === currentUrl

        // 如果有多个页面，显示页面 URL 标题
        if (urls.length > 1) {
          const urlLabel = createElement('div', {
            fontSize: sc.urlLabelFontSize,
            color: isCurrentPage ? '#3b82f6' : '#94a3b8',
            marginBottom: '6px',
            marginTop: urlIndex > 0 ? '12px' : '0',
            padding: sc.urlLabelPadding,
            background: isCurrentPage ? '#eff6ff' : '#f8fafc',
            borderRadius: '4px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }, { textContent: (isCurrentPage ? PinpointI18n.t('📍 当前页面: ') : '🔗 ') + url, title: url })
          content.appendChild(urlLabel)
        }

        elements.forEach((el, index) => {
          const color = colors[(el.id - 1) % colors.length]
          const label = '' + el.id

          // 卡片样式：其他页面用灰色
          const card = createElement('div', {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: sc.cardPadding,
            marginBottom: index < elements.length - 1 ? '2px' : '0',
            background: isCurrentPage ? '#fff' : '#f8fafc',
            borderRadius: '4px',
            border: 'none',
            opacity: isCurrentPage ? '1' : '0.75'
          })

          // 标签
          const labelEl = createElement('span', {
            background: isCurrentPage ? color : '#94a3b8',
            color: '#fff',
            padding: '2px 0',
            borderRadius: '3px',
            fontSize: sc.labelElFontSize,
            fontWeight: '500',
            minWidth: sc.labelElMinWidth,
            textAlign: 'center',
            display: 'inline-block'
          }, { textContent: label })
          card.appendChild(labelEl)

          // 按钮容器
          const btnGroup = createElement('div', {
            display: 'flex',
            gap: sc.btnGroupGap
          })

          // 复制按钮（图标）
          const copyBtn = createElement('button', {
            background: 'transparent',
            border: 'none',
            borderRadius: '4px',
            padding: sc.smallBtnPadding,
            width: sc.smallBtnSize,
            height: sc.smallBtnSize,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            color: '#94a3b8',
            transition: 'color 0.15s ease, background 0.15s ease'
          }, { title: PinpointI18n.t('复制') })
          copyBtn.innerHTML = self._icons.copyAll
          // 动态设置小按钮中 SVG 图标尺寸（使用较小的尺寸）
          const copySvg = copyBtn.querySelector('svg')
          if (copySvg) {
            const smallIconSize = Math.round(sc.svgIconSize * 0.7)
            copySvg.setAttribute('width', smallIconSize)
            copySvg.setAttribute('height', smallIconSize)
          }
          copyBtn.addEventListener('mouseenter', () => { copyBtn.style.color = '#3b82f6'; copyBtn.style.background = '#eff6ff' })
          copyBtn.addEventListener('mouseleave', () => { copyBtn.style.color = '#94a3b8'; copyBtn.style.background = 'transparent' })
          copyBtn.onclick = () => self._copySelector(el)
          btnGroup.appendChild(copyBtn)

          // 删除按钮（图标）
          const deleteBtn = createElement('button', {
            background: 'transparent',
            border: 'none',
            borderRadius: '4px',
            padding: sc.smallBtnPadding,
            width: sc.smallBtnSize,
            height: sc.smallBtnSize,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            color: '#94a3b8',
            transition: 'color 0.15s ease, background 0.15s ease'
          }, { title: PinpointI18n.t('删除') })
          deleteBtn.innerHTML = self._icons.clear
          // 动态设置小按钮中 SVG 图标尺寸
          const deleteSvg = deleteBtn.querySelector('svg')
          if (deleteSvg) {
            const smallIconSize = Math.round(sc.svgIconSize * 0.7)
            deleteSvg.setAttribute('width', smallIconSize)
            deleteSvg.setAttribute('height', smallIconSize)
          }
          deleteBtn.addEventListener('mouseenter', () => { deleteBtn.style.color = '#ef4444'; deleteBtn.style.background = '#fef2f2' })
          deleteBtn.addEventListener('mouseleave', () => { deleteBtn.style.color = '#94a3b8'; deleteBtn.style.background = 'transparent' })
          deleteBtn.onclick = () => self._removeElement(el.id)
          btnGroup.appendChild(deleteBtn)

          card.appendChild(btnGroup)
          content.appendChild(card)
        })
      })
    },

    /**
     * 更新标题栏中的图标按钮组和选择信息
     */
    _updateHeaderButtons() {
      if (!this._panel) return

      const btnGroup = this._panel.querySelector('#es-header-buttons')
      const infoEl = this._panel.querySelector('#es-selected-info')
      if (!btnGroup) return

      this._populateHeaderButtons(btnGroup, infoEl)
    },

    /**
     * 填充标题栏按钮和选择信息（可在 panel 初始化和刷新时复用）
     */
    _populateHeaderButtons(btnGroup, infoEl) {
      const self = this
      const sc = this._sizeConfig()
      btnGroup.innerHTML = ''

      const urls = new Set(this._selectedElements.map(el => el.url))
      const hasMultiplePages = urls.size > 1

      const appendDivider = () => {
        btnGroup.appendChild(createElement('div', {
          width: '1px',
          height: sc.dividerHeight,
          background: 'rgba(255,255,255,0.3)',
          flexShrink: '0'
        }, { 'data-element-selector-divider': 'true' }))
      }

      const appendButton = (button) => {
        if (btnGroup.children.length > 0) appendDivider()
        btnGroup.appendChild(button)
      }

      // 清除按钮（始终显示）
      const clearBtn = this._createIconButton('clear', hasMultiplePages ? PinpointI18n.t('清除本页') : PinpointI18n.t('清除选择'), () => self._clearSelection())
      appendButton(clearBtn)

      // 清除所有按钮（多页面时显示）
      if (hasMultiplePages) {
        const clearAllBtn = this._createIconButton('clearAll', PinpointI18n.t('清除所有'), () => self._clearAllSelections())
        appendButton(clearAllBtn)
      }

      // 历史记录按钮
      const historyBtn = this._createIconButton('history', PinpointI18n.t('复制历史'), () => self._toggleHistoryOverlay())
      appendButton(historyBtn)

      // 暂停/继续按钮
      const pauseBtn = this._createIconButton(
        this._isPaused ? 'resume' : 'pause',
        this._isPaused ? PinpointI18n.t('继续选择') : PinpointI18n.t('暂停选择'),
        () => self._togglePause()
      )
      appendButton(pauseBtn)

      // 关闭按钮
      const closeBtn = this._createIconButton('close', PinpointI18n.t('关闭'), () => self._stopAll())
      appendButton(closeBtn)

      // 更新选择信息
      if (infoEl) {
        this._updateSelectedInfoEl(infoEl)
      }
    },

    /**
     * 更新标题栏中间的已选择元素信息
     */
    _updateSelectedInfoEl(infoEl) {
      const count = this._selectedElements.length
      const urls = new Set(this._selectedElements.map(el => el.url))
      infoEl.textContent = String(Math.min(count, 99))

      let title = PinpointI18n.t('已选择 ') + count + PinpointI18n.t(' 个元素')
      if (urls.size > 1) title += PinpointI18n.t('（') + urls.size + PinpointI18n.t(' 个页面）')
      if (this._isPaused) title += PinpointI18n.t(' | 已暂停')
      infoEl.title = title
    },

    _removeUI() {
      // 清理拖拽事件
      if (this._handleDragMouseMove) {
        document.removeEventListener('pointermove', this._handleDragMouseMove, true)
        this._handleDragMouseMove = null
      }
      if (this._handleDragMouseUp) {
        document.removeEventListener('pointerup', this._handleDragMouseUp, true)
        this._handleDragMouseUp = null
      }
      if (this._handleDragPointerCancel) {
        document.removeEventListener('pointercancel', this._handleDragPointerCancel, true)
        this._handleDragPointerCancel = null
      }
      this._releaseDragPointer()
      this._isDragging = false

      if (this._container) {
        this._container.remove()
        this._container = null
      }
      // 覆盖层不一定在容器里：目标元素在 dialog 里时，覆盖层被挂进 dialog（顶层渲染）。
      // 只删容器带不走它们，必须单独清理，否则退出后边框/标签会永远留在页面上。
      this._purgeOverlayNodes()
      this._panel = null
      this._historyOverlay = null
    },

    /**
     * 清掉本帧所有覆盖层节点及其引用，不依赖它们挂在哪个父节点下。
     */
    _purgeOverlayNodes() {
      const detach = (node) => {
        if (node && node.parentNode) node.parentNode.removeChild(node)
      }
      detach(this._hoverOverlay)
      this._selectedOverlays.forEach(detach)
      // 兜底：上一版脚本留下的、或者引用已经丢失的覆盖层同样按属性清掉。
      document
        .querySelectorAll('[data-element-selector-overlay], [data-pinpoint-hover-overlay]')
        .forEach(node => node.remove())
      this._hoverOverlay = null
      this._selectedOverlays = []
    },

    _bindEvents() {
      const self = this

      this._handleMouseMove = (e) => {
        if (!self._isActive) return
        if (self._isPaused) return
        if (self._isDragging) return
        if (e.metaKey) {
          self._hideHoverOverlay()
          return
        }

        const target = e.target
        if (target.closest?.('[data-pinpoint-screenshot-feedback]')) return
        const isPanel = target.closest && target.closest('[data-element-selector-panel]')

        // 开发者模式：仅捕获面板自身元素
        if (self._devMode) {
          if (!isPanel) return
        } else {
          if (isPanel) return
        }

        e.stopPropagation()
        self._hoveredElement = target
        self._updateHoverOverlay(target.getBoundingClientRect(), target)
      }

      this._handleClick = (e) => {
        if (!self._isActive) return
        // Disabled native controls suppress click in Chrome, but still emit
        // pointerdown. Ignore any later click from their descendants.
        if (e.type === 'click' && e.target.closest?.(':disabled')) return
        if (self._wasDragging) { self._wasDragging = false; return }

        const target = e.target
        if (target.closest?.('[data-pinpoint-screenshot-feedback]')) return
        const isPanel = target.closest && target.closest('[data-element-selector-panel]')

        // 开发者模式：仅捕获面板自身元素
        if (self._devMode) {
          if (!isPanel) return
        } else {
          if (isPanel) return
        }
        // 忽略选中元素标签（overlay）内的元素
        if (target.closest && target.closest('[data-element-selector-overlay]')) return

        // Cmd+Click 穿透：允许正常导航
        if (e.metaKey) return

        // 暂停时不拦截点击
        if (self._isPaused) return

        e.preventDefault()
        e.stopPropagation()

        self._selectElement(target)
      }

      this._handleDisabledPointerDown = (e) => {
        if (e.button !== 0 || e.isPrimary === false) return
        if (!e.target.closest?.(':disabled')) return
        self._handleClick(e)
      }

      this._handleKeyDown = (e) => {
        // 按下 Cmd 键时隐藏高亮框（避免 Cmd+Tab 等操作时干扰）
        if (e.key === 'Meta' && self._isActive) {
          self._hideHoverOverlay()
        }
        // ESC 关闭选择模式
        if (e.key === 'Escape' && self._isActive) {
          self._stopAll()
        }
      }

      this._handleScroll = () => {
        self._updateSelectedOverlays()
      }

      this._handleResize = () => {
        self._updateSelectedOverlays()
      }

      document.addEventListener('mousemove', this._handleMouseMove, true)
      document.addEventListener('click', this._handleClick, true)
      document.addEventListener('pointerdown', this._handleDisabledPointerDown, true)
      document.addEventListener('keydown', this._handleKeyDown, true)
      window.addEventListener('scroll', this._handleScroll, true)
      window.addEventListener('resize', this._handleResize)

      // SPA 路由变化检测 + 元素 DOM 重绑定（轮询方式，兼容所有框架）
      this._lastUrl = window.location.href
      this._urlCheckInterval = setInterval(() => {
        if (window.location.href !== self._lastUrl) {
          self._onUrlChanged()
        } else {
          // 尝试为当前页面缺少 DOM 引用的元素恢复绑定（SPA 渲染延迟）
          self._tryRebindElements()
        }
      }, 200)
    },

    _unbindEvents() {
      if (this._handleMouseMove) {
        document.removeEventListener('mousemove', this._handleMouseMove, true)
      }
      if (this._handleClick) {
        document.removeEventListener('click', this._handleClick, true)
      }
      if (this._handleDisabledPointerDown) {
        document.removeEventListener('pointerdown', this._handleDisabledPointerDown, true)
      }
      if (this._handleKeyDown) {
        document.removeEventListener('keydown', this._handleKeyDown, true)
      }
      if (this._handleScroll) {
        window.removeEventListener('scroll', this._handleScroll, true)
      }
      if (this._handleResize) {
        window.removeEventListener('resize', this._handleResize)
      }
      if (this._urlCheckInterval) {
        clearInterval(this._urlCheckInterval)
        this._urlCheckInterval = null
      }
    },

    _updateHoverOverlay(rect, target) {
      if (!this._hoverOverlay) return
      const dialog = target && target.closest ? target.closest('dialog[open]') : null
      const overlay = this._hoverOverlay
      const currentRoot = overlay.parentElement
      const root = dialog || this._container
      if (root && currentRoot !== root) root.appendChild(overlay)
      overlay.style.display = 'block'
      overlay.style.zIndex = this._devMode ? '2147483648' : '2147483646'
      if (dialog) {
        const dialogRect = dialog.getBoundingClientRect()
        overlay.style.position = 'absolute'
        overlay.style.left = (rect.left - dialogRect.left + dialog.scrollLeft) + 'px'
        overlay.style.top = (rect.top - dialogRect.top + dialog.scrollTop) + 'px'
      } else {
        overlay.style.position = 'fixed'
        overlay.style.left = rect.left + 'px'
        overlay.style.top = rect.top + 'px'
      }
      overlay.style.width = rect.width + 'px'
      overlay.style.height = rect.height + 'px'
    },

    _hideHoverOverlay() {
      if (this._hoverOverlay) {
        this._hoverOverlay.style.display = 'none'
      }
    },

    _updateSelectedOverlays() {
      const self = this

      // 移除旧的遮罩。覆盖层可能被挂进 dialog，不在容器里，所以按属性整帧清一遍。
      document.querySelectorAll('[data-element-selector-overlay]').forEach(node => node.remove())
      this._selectedOverlays = []

      // 颜色数组
      const colors = [
        '#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6',
        '#ec4899', '#14b8a6', '#f97316', '#06b6d4', '#84cc16'
      ]

      // 只为有 DOM 引用的当前页面元素创建遮罩
      this._selectedElements.forEach((el, index) => {
        if (!el.element) return  // 其他页面的元素没有 DOM 引用
        const rect = el.element.getBoundingClientRect()
        const color = colors[(el.id - 1) % colors.length]  // 颜色基于 ID，不是索引
        const label = '' + el.id  // 使用固定 ID

        const dialog = el.element.closest ? el.element.closest('dialog[open]') : null
        const dialogRect = dialog ? dialog.getBoundingClientRect() : null
        const overlay = createElement('div', {
          position: dialog ? 'absolute' : 'fixed',
          pointerEvents: 'none',
          border: '2px solid ' + color,
          background: color + '20',
          zIndex: self._devMode ? '2147483648' : '2147483645',
          left: dialog ? (rect.left - dialogRect.left + dialog.scrollLeft) + 'px' : rect.left + 'px',
          top: dialog ? (rect.top - dialogRect.top + dialog.scrollTop) + 'px' : rect.top + 'px',
          width: rect.width + 'px',
          height: rect.height + 'px'
        }, { 'data-element-selector-overlay': 'true' })

        // 标签容器
        const labelContainer = createElement('div', {
          position: 'absolute',
          top: '-28px',
          left: '0',
          display: 'flex',
          alignItems: 'center',
          pointerEvents: 'auto'
        })

        // 标签文字
        const labelEl = createElement('span', {
          background: color,
          color: '#fff',
          padding: '3px 8px',
          borderRadius: '4px 0 0 4px',
          fontSize: '12px',
          fontWeight: '500',
          whiteSpace: 'nowrap'
        }, { textContent: label })
        labelContainer.appendChild(labelEl)

        // 关闭按钮
        const closeBtn = createElement('span', {
          background: color,
          color: '#fff',
          padding: '3px 6px',
          borderRadius: '0 4px 4px 0',
          fontSize: '12px',
          cursor: 'pointer',
          fontWeight: 'bold',
          borderLeft: '1px solid rgba(255,255,255,0.3)'
        }, { textContent: '✕' })
        closeBtn.onclick = ((elementId, overlayEl) => (event) => {
          event.stopPropagation()
          event.preventDefault()
          // 先移除自己所在的覆盖层：选择状态里已经没有这个元素时（插件退出后残留的标签）也能关掉。
          if (overlayEl && overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl)
          self._removeElement(elementId)
        })(el.id, overlay)  // 传递 ID 而不是索引
        labelContainer.appendChild(closeBtn)

        overlay.appendChild(labelContainer)

        if (dialog) {
          dialog.appendChild(overlay)
        } else if (self._container) {
          self._container.appendChild(overlay)
        }
        self._selectedOverlays.push(overlay)
      })
    },

    _selectElement(target) {
      const info = collectElementInfo(target)
      if (!this._isTopFrame) {
        info.frame = { url: window.location.href, id: this._frameId }
      }
      const existingIndex = this._selectedElements.findIndex(el =>
        el.selector === info.selector &&
        (typeof el.frameId === 'number' ? el.frameId : 0) === this._frameId
      )

      if (existingIndex !== -1) {
        // 取消选中
        this._selectedElements.splice(existingIndex, 1)
      } else {
        // 添加选中（无数量限制）
        this._selectedElements.push({
          id: this._nextId++,  // 分配固定 ID
          selector: info.selector,
          element: target,
          info: info,
          url: this._topUrl,
          frameUrl: window.location.href,
          frameId: this._frameId
        })
      }

      this._updateSelectedOverlays()
      this._refreshPanel()
      this._notifyStateChange()
      this._broadcastSelections()
    },

    _removeElement(id) {
      // 根据 ID 删除元素（不是索引）
      this._selectedElements = this._selectedElements.filter(el => el.id !== id)
      this._updateSelectedOverlays()
      this._refreshPanel()
      this._notifyStateChange()
      this._broadcastSelections()
    },

    _refreshPanel() {
      if (!this._panel) return

      const content = this._panel.querySelector('#es-panel-content')
      if (content) this._updatePanelContent(content)
      this._updateHeaderButtons()

      // 开发者模式下禁用拖拽光标
      const header = this._panel.querySelector('#es-panel-header')
      if (header) header.style.cursor = this._devMode ? 'default' : 'grab'
    },

    // ==================== 拖拽相关方法 ====================

    /**
     * 开始拖拽面板
     */
    _startDrag(e) {
      if (!this._panel) return
      const self = this
      this._isDragging = true
      this._dragHandle = e.currentTarget
      this._dragPointerId = e.pointerId

      // 捕获指针后，即使快速移出面板或经过 iframe，也会继续收到移动与松开事件。
      if (this._dragHandle && this._dragHandle.setPointerCapture) {
        try { this._dragHandle.setPointerCapture(this._dragPointerId) } catch (error) {}
      }

      // 记录鼠标起始位置
      this._dragStartX = e.clientX
      this._dragStartY = e.clientY

      // 获取面板当前位置，将 bottom/right 定位转换为 top/left 定位
      const panelRect = this._panel.getBoundingClientRect()
      this._panelStartX = panelRect.left
      this._panelStartY = panelRect.top

      // 切换为 top/left 定位（方便拖拽偏移计算）
      this._panel.style.bottom = 'auto'
      this._panel.style.right = 'auto'
      this._panel.style.top = this._panelStartY + 'px'
      this._panel.style.left = this._panelStartX + 'px'

      // 拖拽时切换鼠标样式
      const header = this._panel.firstChild
      if (header) header.style.cursor = 'grabbing'

      // 捕获后的 pointer 事件仍会冒泡到 document，在这里统一处理和清理。
      this._handleDragMouseMove = (e) => {
        self._onDrag(e)
      }
      this._handleDragMouseUp = (e) => {
        self._stopDrag(e)
      }
      this._handleDragPointerCancel = (e) => {
        self._stopDrag(e)
      }
      document.addEventListener('pointermove', this._handleDragMouseMove, true)
      document.addEventListener('pointerup', this._handleDragMouseUp, true)
      document.addEventListener('pointercancel', this._handleDragPointerCancel, true)

      // 阻止传播，避免触发元素选择逻辑
      e.preventDefault()
      e.stopPropagation()
    },

    /**
     * 拖拽进行中
     */
    _onDrag(e) {
      if (!this._isDragging || !this._panel) return
      if (e.pointerId !== this._dragPointerId) return

      // 计算偏移量
      const deltaX = e.clientX - this._dragStartX
      const deltaY = e.clientY - this._dragStartY

      let newX = this._panelStartX + deltaX
      let newY = this._panelStartY + deltaY

      // 获取面板尺寸和视口尺寸，限制在视口范围内
      const panelRect = this._panel.getBoundingClientRect()
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight

      // 限制左边界
      if (newX < 0) newX = 0
      // 限制右边界
      if (newX + panelRect.width > viewportWidth) newX = viewportWidth - panelRect.width
      // 限制上边界
      if (newY < 0) newY = 0
      // 限制下边界
      if (newY + panelRect.height > viewportHeight) newY = viewportHeight - panelRect.height

      this._panel.style.left = newX + 'px'
      this._panel.style.top = newY + 'px'

      // 阻止传播，避免触发元素选择逻辑
      e.preventDefault()
      e.stopPropagation()
    },

    /**
     * 结束拖拽
     */
    _stopDrag(e) {
      if (!this._isDragging) return
      if (typeof e.pointerId === 'number' && e.pointerId !== this._dragPointerId) return

      // 标记拖拽刚结束，防止 click 误触发
      this._wasDragging = true

      this._isDragging = false

      // 恢复鼠标样式
      const header = this._panel ? this._panel.firstChild : null
      if (header) header.style.cursor = 'grab'

      this._releaseDragPointer()

      // 清除 document 级别的事件监听
      if (this._handleDragMouseMove) {
        document.removeEventListener('pointermove', this._handleDragMouseMove, true)
        this._handleDragMouseMove = null
      }
      if (this._handleDragMouseUp) {
        document.removeEventListener('pointerup', this._handleDragMouseUp, true)
        this._handleDragMouseUp = null
      }
      if (this._handleDragPointerCancel) {
        document.removeEventListener('pointercancel', this._handleDragPointerCancel, true)
        this._handleDragPointerCancel = null
      }

      // 阻止传播
      e.preventDefault()
      e.stopPropagation()
    },

    _releaseDragPointer() {
      if (this._dragHandle && this._dragHandle.releasePointerCapture && this._dragPointerId !== null) {
        try {
          if (!this._dragHandle.hasPointerCapture || this._dragHandle.hasPointerCapture(this._dragPointerId)) {
            this._dragHandle.releasePointerCapture(this._dragPointerId)
          }
        } catch (error) {}
      }
      this._dragHandle = null
      this._dragPointerId = null
    },

    _clearSelection() {
      // 只清除当前页面的元素，保留其他页面的元素
      const currentUrl = window.location.href
      this._selectedElements = this._selectedElements.filter(el => el.url !== currentUrl)
      this._updateSelectedOverlays()
      this._refreshPanel()
      this._notifyStateChange()
      this._broadcastSelections()
    },

    _clearAllSelections() {
      // 清除所有页面的所有选择
      this._selectedElements = []
      this._nextId = 1
      this._updateSelectedOverlays()
      this._refreshPanel()
      this._notifyStateChange()
      this._broadcastSelections()
    },

    _getPromptText() {
      const promptInput = document.getElementById('es-prompt-input')
      return promptInput ? promptInput.value.trim() : ''
    },

    _copySelector(el) {
      const self = this
      const prompt = this._getPromptText()
      let text = ''
      if (prompt) {
        text += prompt + '\n\n'
      }
      if (el.url && !self._devMode) {
        text += PinpointI18n.t('页面: ') + el.url + '\n'
      }
      text += formatElementInfo(el.info, el.id)
      navigator.clipboard.writeText(text).then(() => {
        self._showCopyFeedback(PinpointI18n.t('已复制！'))
        self._saveToHistory(text)
      })
    },

    _copyAllSelectors() {
      const self = this
      const prompt = this._getPromptText()

      // 无元素且无 prompt 时不执行
      if (this._selectedElements.length === 0 && !prompt) return

      const currentUrl = window.location.href

      // 按 URL 分组
      const grouped = {}
      this._selectedElements.forEach((el) => {
        const url = el.url || currentUrl
        if (!grouped[url]) grouped[url] = []
        grouped[url].push(el)
      })

      // 当前页面排在最前面
      const urls = Object.keys(grouped).sort((a, b) => {
        if (a === currentUrl) return -1
        if (b === currentUrl) return 1
        return a.localeCompare(b)
      })

      let text = ''
      if (prompt) {
        text += prompt + '\n\n'
      }

      urls.forEach((url, index) => {
        if (index > 0) text += '\n'
        // 开发者模式不带 URL
        if (!self._devMode) {
          text += PinpointI18n.t('页面: ') + url + '\n'
        }
        const elements = grouped[url]
        text += elements.map((el) => {
          return formatElementInfo(el.info, el.id)
        }).join('\n\n')
        text += '\n'
      })

      navigator.clipboard.writeText(text.trimEnd()).then(() => {
        self._showCopyFeedback(PinpointI18n.t('已复制所有选择器！'))
        self._saveToHistory(text.trimEnd())
      })
    },

    _showCopyFeedback(message) {
      const copyBar = this._panel ? this._panel.querySelector('#es-copy-bar') : null
      if (copyBar) {
        copyBar._isFeedback = true
        copyBar.textContent = PinpointI18n.t('复制成功')
        copyBar.style.background = 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)'
        setTimeout(() => {
          copyBar._isFeedback = false
          copyBar.textContent = PinpointI18n.t('复制')
          copyBar.style.background = '#3b82f6'
        }, 1500)
      }
    },

    /**
     * 切换暂停/继续状态
     */
    _togglePause() {
      if (this._isTopFrame) {
        this._broadcastCommand(this._isPaused ? 'RESUME' : 'PAUSE')
        return
      }
      this._setPaused(!this._isPaused)
    },

    _setPaused(paused) {
      this._isPaused = paused
      if (this._isPaused) {
        document.body.style.cursor = ''
        this._hideHoverOverlay()
      } else {
        document.body.style.cursor = 'crosshair'
      }
      // 切换标题栏颜色
      const header = this._panel ? this._panel.querySelector('#es-panel-header') : null
      if (header) {
        header.style.background = this._isPaused
          ? 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)'
          : 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)'
      }
      this._refreshPanel()
    },

    _broadcastCommand(command) {
      try {
        chrome.runtime.sendMessage({
          type: 'BROADCAST_SELECTOR_COMMAND',
          command: command
        })
      } catch (e) {}
    },

    /**
     * 应用新的面板尺寸预设（销毁并重建面板，恢复位置）
     */
    _applyPanelSize(newSize) {
      this._panelSize = newSize
      if (this._panel) {
        // 记录当前面板位置
        const left = this._panel.style.left
        const top = this._panel.style.top
        // 保存 prompt 输入内容
        const promptInput = this._panel.querySelector('#es-prompt-input')
        const promptValue = promptInput ? promptInput.value : ''
        // 清理拖拽状态
        if (this._isDragging) {
          this._isDragging = false
          if (this._handleDragMouseMove) {
            document.removeEventListener('pointermove', this._handleDragMouseMove, true)
            this._handleDragMouseMove = null
          }
          if (this._handleDragMouseUp) {
            document.removeEventListener('pointerup', this._handleDragMouseUp, true)
            this._handleDragMouseUp = null
          }
          if (this._handleDragPointerCancel) {
            document.removeEventListener('pointercancel', this._handleDragPointerCancel, true)
            this._handleDragPointerCancel = null
          }
          this._releaseDragPointer()
        }
        // 销毁面板
        this._panel.remove()
        this._panel = null
        // 重建面板
        this._panel = this._createPanel()
        if (this._container) {
          this._container.appendChild(this._panel)
        }
        // 恢复位置（同时清除对向属性，避免 left/right、top/bottom 冲突）
        if (left) {
          this._panel.style.left = left
          this._panel.style.right = 'auto'
        }
        if (top) {
          this._panel.style.top = top
          this._panel.style.bottom = 'auto'
        }
        // 恢复 prompt 输入内容
        if (promptValue) {
          const newPromptInput = this._panel.querySelector('#es-prompt-input')
          if (newPromptInput) {
            newPromptInput.value = promptValue
            // 触发 input 事件以隐藏 placeholder
            newPromptInput.dispatchEvent(new Event('input'))
          }
        }
        // 恢复暂停状态的标题栏颜色
        if (this._isPaused) {
          const header = this._panel.querySelector('#es-panel-header')
          if (header) {
            header.style.background = 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)'
          }
        }
        // 刷新面板内容
        this._refreshPanel()
      }
    },

    /**
     * URL 变化时的处理（SPA 路由切换）
     */
    _onUrlChanged() {
      const newUrl = window.location.href
      if (newUrl === this._lastUrl) return
      const oldUrl = this._lastUrl
      this._lastUrl = newUrl

      // 旧页面的元素清空 DOM 引用
      this._selectedElements.forEach(el => {
        if (el.frameUrl === oldUrl) {
          el.element = null
        }
      })

      this._updateSelectedOverlays()
      this._refreshPanel()
      this._broadcastSelections()
    },

    /**
     * 尝试为当前页面缺少 DOM 引用的元素恢复绑定
     * 由轮询定时器调用，处理 SPA 渲染延迟的情况
     */
    _tryRebindElements() {
      let changed = false
      this._selectedElements.forEach(el => {
        const itemFrameId = typeof el.frameId === 'number' ? el.frameId : 0
        if (itemFrameId === this._frameId && el.frameUrl === window.location.href && !el.element) {
          try {
            const dom = document.querySelector(el.selector)
            if (dom) {
              el.element = dom
              changed = true
            }
          } catch (e) {}
        }
      })
      if (changed) {
        this._updateSelectedOverlays()
        this._refreshPanel()
      }
    },

    /**
     * 通过 background 向顶层页面和其他 frame 即时广播当前选择。
     * 当前选择不落盘，关闭后自然清空；复制历史仍单独保存在 storage.local。
     */
    _broadcastSelections() {
      const data = {
        selections: this._selectedElements.map(el => ({
          id: el.id,
          url: el.url || window.location.href,
          frameUrl: el.frameUrl || window.location.href,
          frameId: typeof el.frameId === 'number' ? el.frameId : 0,
          info: el.info,
          selector: el.selector
        })),
        nextId: this._nextId,
        isActive: this._isActive
      }
      try {
        chrome.runtime.sendMessage({
          type: 'SELECTIONS_CHANGED',
          data: data
        })
      } catch (e) {}
    },

    _syncSelections(data) {
      const oldElements = this._selectedElements
      const selections = data && Array.isArray(data.selections) ? data.selections : []
      this._selectedElements = selections.map((item) => {
        const frameId = typeof item.frameId === 'number' ? item.frameId : 0
        const frameUrl = item.frameUrl || item.url
        const old = oldElements.find(el => el.id === item.id)
        const entry = {
          id: item.id,
          url: item.url,
          frameUrl: frameUrl,
          frameId: frameId,
          info: item.info,
          selector: item.selector,
          element: old && old.element ? old.element : null
        }
        if (!entry.element && frameId === this._frameId && frameUrl === window.location.href) {
          try { entry.element = document.querySelector(item.selector) } catch (e) {}
        }
        return entry
      })
      this._nextId = Math.max(data && data.nextId ? data.nextId : 1, this._nextId)
      this._updateSelectedOverlays()
      this._refreshPanel()
      this._notifyStateChange()
    },

    // ==================== 历史记录相关方法 ====================

    /**
     * 保存复制内容到历史记录
     */
    _saveToHistory(content) {
      if (!chrome || !chrome.storage || !chrome.storage.local) return
      const summary = content.length > 50 ? content.substring(0, 50) + '...' : content
      const record = {
        content: content,
        timestamp: Date.now(),
        summary: summary
      }
      chrome.storage.local.get('copyHistory', (result) => {
        const history = result.copyHistory || []
        history.unshift(record)
        // 最多保留5条
        if (history.length > 5) history.length = 5
        chrome.storage.local.set({ copyHistory: history })
      })
    },

    /**
     * 格式化相对时间
     */
    _formatRelativeTime(timestamp) {
      const diff = Date.now() - timestamp
      const seconds = Math.floor(diff / 1000)
      if (seconds < 60) return PinpointI18n.t('刚刚')
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return minutes + PinpointI18n.t(' 分钟前')
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return hours + PinpointI18n.t(' 小时前')
      const days = Math.floor(hours / 24)
      return days + PinpointI18n.t(' 天前')
    },

    /**
     * 切换历史记录浮层显示/隐藏
     */
    _toggleHistoryOverlay() {
      if (this._historyOverlay) {
        this._hideHistoryOverlay()
      } else {
        this._showHistoryOverlay()
      }
    },

    /**
     * 显示历史记录浮层
     */
    _showHistoryOverlay() {
      if (!this._panel || this._historyOverlay) return
      const self = this
      const sc = this._sizeConfig()

      const overlay = createElement('div', {
        position: 'absolute',
        top: '0',
        left: '0',
        right: '0',
        bottom: '0',
        background: '#1a1a2e',
        zIndex: '10',
        display: 'flex',
        flexDirection: 'column',
        borderRadius: sc.panelBorderRadius,
        overflow: 'hidden'
      })

      // 浮层标题栏
      const header = createElement('div', {
        background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
        color: '#fff',
        padding: sc.headerPadding,
        display: 'flex',
        alignItems: 'center',
        flexShrink: '0',
        gap: sc.headerGap
      })
      const title = createElement('span', {
        flex: '1',
        fontSize: sc.selectedInfoFontSize,
        fontWeight: '500'
      }, { textContent: PinpointI18n.t('复制历史') })
      header.appendChild(title)

      // 关闭浮层按钮
      const closeBtn = this._createIconButton('close', PinpointI18n.t('关闭历史'), () => self._hideHistoryOverlay())
      header.appendChild(closeBtn)
      overlay.appendChild(header)

      // 列表区域
      const listContainer = createElement('div', {
        flex: '1',
        overflowY: 'auto',
        padding: sc.contentPadding
      })

      // 从 storage 加载历史并渲染
      chrome.storage.local.get('copyHistory', (result) => {
        const history = result.copyHistory || []
        if (history.length === 0) {
          listContainer.innerHTML =
            '<div style="color: #666; font-size: ' + sc.hintFontSize + '; display: flex; align-items: center; justify-content: center; height: 100%;">' + PinpointI18n.t('暂无历史记录') + '</div>'
        } else {
          history.forEach((record, index) => {
            const item = createElement('div', {
              display: 'flex',
              alignItems: 'center',
              padding: '6px 8px',
              marginBottom: '4px',
              background: '#252540',
              borderRadius: '6px',
              cursor: 'pointer',
              transition: 'background 0.15s ease',
              gap: '8px'
            })
            item.addEventListener('mouseenter', () => { item.style.background = '#2d2d50' })
            item.addEventListener('mouseleave', () => { item.style.background = '#252540' })

            // 左侧内容区
            const infoArea = createElement('div', {
              flex: '1',
              minWidth: '0',
              overflow: 'hidden'
            })
            // 时间
            const timeEl = createElement('div', {
              fontSize: '10px',
              color: '#8888aa',
              marginBottom: '2px'
            }, { textContent: self._formatRelativeTime(record.timestamp) })
            infoArea.appendChild(timeEl)
            // 摘要
            const summaryEl = createElement('div', {
              fontSize: sc.labelElFontSize,
              color: '#ccc',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }, { textContent: record.summary })
            infoArea.appendChild(summaryEl)

            // 点击复制
            infoArea.onclick = () => {
              navigator.clipboard.writeText(record.content).then(() => {
                summaryEl.textContent = PinpointI18n.t('已复制!')
                summaryEl.style.color = '#22c55e'
                setTimeout(() => {
                  summaryEl.textContent = record.summary
                  summaryEl.style.color = '#ccc'
                }, 1000)
              })
            }
            item.appendChild(infoArea)

            // 删除按钮
            const delBtn = createElement('button', {
              background: 'transparent',
              border: 'none',
              color: '#666',
              cursor: 'pointer',
              padding: '4px',
              borderRadius: '4px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: '0',
              transition: 'color 0.15s ease'
            }, { title: PinpointI18n.t('删除') })
            delBtn.innerHTML = self._icons.close
            const delSvg = delBtn.querySelector('svg')
            if (delSvg) {
              delSvg.setAttribute('width', 14)
              delSvg.setAttribute('height', 14)
            }
            delBtn.addEventListener('mouseenter', () => { delBtn.style.color = '#ef4444' })
            delBtn.addEventListener('mouseleave', () => { delBtn.style.color = '#666' })
            delBtn.onclick = (e) => {
              e.stopPropagation()
              chrome.storage.local.get('copyHistory', (res) => {
                const h = res.copyHistory || []
                h.splice(index, 1)
                chrome.storage.local.set({ copyHistory: h }, () => {
                  // 重新渲染浮层
                  self._hideHistoryOverlay()
                  self._showHistoryOverlay()
                })
              })
            }
            item.appendChild(delBtn)

            listContainer.appendChild(item)
          })
        }
      })

      overlay.appendChild(listContainer)
      this._panel.appendChild(overlay)
      this._historyOverlay = overlay
    },

    /**
     * 隐藏历史记录浮层
     */
    _hideHistoryOverlay() {
      if (this._historyOverlay) {
        this._historyOverlay.remove()
        this._historyOverlay = null
      }
    },

    _notifyStateChange() {
      if (!this._isTopFrame) return
      // 发送消息给 background script（检查 runtime 是否存在）
      if (chrome && chrome.runtime && chrome.runtime.sendMessage) {
        try {
          chrome.runtime.sendMessage({
            type: 'STATE_CHANGED',
            isActive: this._isActive,
            count: this._selectedElements.length
          })
        } catch (e) {
          // 忽略错误（扩展可能已被重新加载）
        }
      }
    }
  }

  // 监听来自 background/popup 的消息
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message.type === 'TOGGLE') {
        ElementSelector.toggle()
        sendResponse({ success: true })
      } else if (message.type === 'START') {
        ElementSelector.start()
        sendResponse({ success: true })
      } else if (message.type === 'STOP') {
        ElementSelector.stop()
        sendResponse({ success: true })
      } else if (message.type === 'PAUSE') {
        ElementSelector._setPaused(true)
        sendResponse({ success: true })
      } else if (message.type === 'RESUME') {
        ElementSelector._setPaused(false)
        sendResponse({ success: true })
      } else if (message.type === 'SYNC_SELECTIONS') {
        if (ElementSelector._isActive) {
          ElementSelector._syncSelections(message.data || {})
        }
        sendResponse({ success: true })
      } else if (message.type === 'PING') {
        // 响应 PING，表示 content script 已加载
        sendResponse({ success: true, loaded: true })
      } else if (message.type === 'GET_STATE') {
        // 后台据此判断这一页的面板是否真的还在，避免“记着开着却没有面板”。
        const container = ElementSelector._container
        const panelAlive = !!(container && container.isConnected &&
          ElementSelector._panel && container.contains(ElementSelector._panel))
        sendResponse({
          success: true,
          active: ElementSelector._isActive,
          panel: panelAlive
        })
      }
      // 已经同步 sendResponse 过，这里返回 false 即可；返回 true 会让未识别的消息
      // 一直占着通道，后台等不到回应。
      return false
    })
  } catch (e) {
    // 忽略错误（扩展可能已被重新加载）
  }

  function refreshPanelLanguage() {
    if (ElementSelector._panel) ElementSelector._applyPanelSize(ElementSelector._panelSize)
  }
  PinpointI18n.ready.then(refreshPanelLanguage)
  PinpointI18n.onChange(refreshPanelLanguage)

  // 挂载到全局（用于防止重复加载检测）
  window.__ElementSelectorExtension = ElementSelector

  // 获取 background 提供的稳定 frameId 和顶层页面 URL（跨域 frame 不能直接读取 window.top.location）。
  // restoreActive 是本标签页刷新前的真实开关状态：页面内关闭过的标签页刷新后不再自动恢复。
  try {
    chrome.runtime.sendMessage({ type: 'GET_FRAME_CONTEXT', frameUrl: window.location.href }, (context) => {
      if (!context) return
      ElementSelector._frameId = context.frameId || 0
      ElementSelector._topUrl = context.topUrl || window.location.href
      if (context.restoreActive && !ElementSelector._isActive) ElementSelector.start()
    })
  } catch (e) {}

  // 全局自定义快捷键监听（自动注入后立即生效，无需先激活选择器）
  let _customShortcut = null

  function _matchesShortcut(e, s) {
    return e.code === s.key &&
      e.ctrlKey === s.ctrl &&
      e.metaKey === s.meta &&
      e.shiftKey === s.shift &&
      e.altKey === s.alt
  }

  try {
    chrome.storage.sync.get(['customShortcut', 'devMode', 'panelSize'], (result) => {
      _customShortcut = result.customShortcut || null
      ElementSelector._devMode = !!result.devMode
      ElementSelector._panelSize = result.panelSize || 'small'
    })

    chrome.storage.onChanged.addListener((changes) => {
      if ('customShortcut' in changes) {
        _customShortcut = changes.customShortcut.newValue || null
      }
      if ('elementSelectorActive' in changes) {
        if (changes.elementSelectorActive.newValue && !ElementSelector._isActive) ElementSelector.start()
        if (!changes.elementSelectorActive.newValue && ElementSelector._isActive) ElementSelector.stop()
      }
      if ('devMode' in changes) {
        ElementSelector._devMode = !!changes.devMode.newValue
      }
      if ('panelSize' in changes) {
        ElementSelector._applyPanelSize(changes.panelSize.newValue || 'small')
      }
    })

    document.addEventListener('keydown', (e) => {
      if (!e.isTrusted || e.repeat || e.isComposing) return
      if (!_customShortcut) return
      if (_matchesShortcut(e, _customShortcut)) {
        e.preventDefault()
        e.stopPropagation()
        // 与点击工具栏图标一致：全局开关选择模式。
        chrome.runtime.sendMessage({ type: 'TOGGLE_SELECTOR' }).catch(() => {})
      }
    }, true)
  } catch (e) {
    // 忽略错误（扩展可能已被重新加载）
  }

  console.log('🎯 ElementSelector Content Script 已加载！')
})()
