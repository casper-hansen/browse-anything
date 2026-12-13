// browse-anything — Web GUI half: the "Agent browser" panel in DSH's right sidebar.
//
// The panel shows the current tab of the session on screen, live (Chrome's screencast, relayed by index.js from the
// Python server's live socket over DSH's authenticated /api channel), and passes the user's clicks, scrolling, typing
// and pasting to it, so the user can watch the agent browse and step in: sign in, enter a one-time code, solve a
// CAPTCHA. The panel opens by itself when a session starts browsing, once per session and page load.
//
// Client entries are classic scripts that register a factory with window.__ModuleLoader__; the factory gets a
// synchronous `require` for the modules DSH shares (React here). Hand-written, so there is no build step.
window.__ModuleLoader__.load({
  id: 'browse-anything',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { useEffect, useMemo, useRef, useState, useCallback } = React
    const h = React.createElement

    const KIND = 'browse-anything'
    const LIVE = 'api/browse-anything/live'
    const INPUT = 'api/browse-anything/input'
    const ACTIVITY = 'api/browse-anything/activity'
    const TITLE = 'Agent browser'
    const STYLE_ID = 'browse-anything-style'

    const CSS = `
.ba-root{height:100%;min-height:0;display:flex;flex-direction:column;flex:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base)}
.ba-toolbar{box-sizing:border-box;display:flex;align-items:center;gap:4px;flex:none;height:38px;padding:5px 6px;border-bottom:.5px solid var(--dsw-alias-border-l3)}
.ba-tool{width:28px;height:28px;flex:none;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:0 0;cursor:pointer;color:var(--dsw-alias-label-secondary);border-radius:var(--dsw-radius-sm,6px)}
@media (hover:hover){.ba-tool:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}}
.ba-tool:disabled{color:var(--dsw-alias-label-quaternary);cursor:default}
.ba-address{box-sizing:border-box;flex:auto;min-width:0;height:28px;padding:0 9px;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12,12px sans-serif);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px)}
.ba-address:focus{outline:1px solid var(--dsw-alias-state-business-primary);outline-offset:-1px}
.ba-tabs{flex:none;max-width:40%;height:28px;font:var(--dsw-font-xxs-12,12px sans-serif);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,6px)}
.ba-status{display:flex;align-items:center;gap:6px;flex:none;padding:4px 10px;font:var(--dsw-font-xxxs-11,11px sans-serif);color:var(--dsw-alias-label-tertiary);border-bottom:.5px solid var(--dsw-alias-border-l3)}
.ba-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-quaternary)}
.ba-dot[data-tone=live]{background:#22a559}
.ba-dot[data-tone=busy]{background:#e0a100;animation:ba-pulse 1s ease-in-out infinite}
.ba-dot[data-tone=off]{background:var(--dsw-alias-state-error-primary)}
@keyframes ba-pulse{50%{opacity:.35}}
.ba-hint{margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ba-surface{position:relative;flex:auto;min-height:0;display:flex;outline:none;touch-action:none;background:var(--dsw-alias-bg-layer-2)}
.ba-surface[data-focused=true]{box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary)}
.ba-frame{width:100%;height:100%;object-fit:contain;user-select:none;-webkit-user-drag:none;pointer-events:none}
html:has([data-dockkit-pointer]) .ba-surface{pointer-events:none}
.ba-empty{margin:auto;padding:24px;max-width:340px;text-align:center;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13,13px sans-serif)}
.ba-banner{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;font:var(--dsw-font-xxs-12,12px sans-serif);background:var(--dsw-alias-state-warn-tertiary,#fff4d6);color:var(--dsw-alias-label-primary)}
.ba-banner input{flex:1 1 120px;min-width:0;height:24px;padding:0 6px;font:inherit;border:.5px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-1);color:inherit}
.ba-button{height:24px;padding:0 10px;font:inherit;cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-1);color:inherit}
.ba-error{flex:none;padding:5px 10px;font:var(--dsw-font-xxxs-11,11px sans-serif);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
`

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return () => {}
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    // Icons, drawn in the sidebar's own stroke style.
    const icon = (d) => function Icon(props) {
      const size = (props && props.size) || 16
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, ...[].concat(d).map((p, i) => h('path', { key: i, d: p })))
    }
    const GlobeIcon = icon(['M8 14.5A6.5 6.5 0 1 0 8 1.5a6.5 6.5 0 0 0 0 13Z', 'M1.5 8h13', 'M8 1.5c1.8 1.8 2.6 4 2.6 6.5S9.8 12.7 8 14.5C6.2 12.7 5.4 10.5 5.4 8S6.2 3.3 8 1.5Z'])
    const BackIcon = icon('M10 3 5 8l5 5')
    const ForwardIcon = icon('m6 3 5 5-5 5')
    const ReloadIcon = icon(['M13 8a5 5 0 1 1-1.5-3.6', 'M13 2.5V5h-2.5'])

    // DOM modifier keys as CDP's mask: Alt 1, Control 2, Meta 4, Shift 8.
    const modifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)
    const BUTTON = ['left', 'middle', 'right']

    /**
     * An ordered input channel to one session's tab: one request in flight, later events batched behind it, and
     * mouse moves and wheel steps merged while they wait, so a slow link sends fewer, not later, events.
     */
    function createSender(sessionId, onError) {
      let queue = []
      let busy = false
      async function flush() {
        if (busy || !queue.length) return
        busy = true
        const events = queue
        queue = []
        try {
          const response = await fetch(INPUT, {
            method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sessionId, events }),
          })
          const reply = await response.json().catch(() => ({ ok: false, error: `${response.status} ${response.statusText}` }))
          if (!reply.ok) onError(reply.error || 'The browser refused the input')
        } catch (error) {
          onError(String((error && error.message) || error))
        }
        busy = false
        flush()
      }
      return (event) => {
        const last = queue[queue.length - 1]
        if (last && event.kind === 'mouse' && event.type === 'move' && last.kind === 'mouse' && last.type === 'move') {
          queue[queue.length - 1] = event
        } else if (last && event.kind === 'wheel' && last.kind === 'wheel') {
          last.deltaX += event.deltaX
          last.deltaY += event.deltaY
        } else {
          queue.push(event)
        }
        flush()
      }
    }

    function hostOf(url) {
      try { return new URL(url).host } catch { return url }
    }

    /** The panel: toolbar, status line, any dialog the page opened, and the live page. */
    function AgentBrowser(props) {
      const info = props.useTabInfo()
      const visible = info.tab.visible
      const [pageVisible, setPageVisible] = useState(() => typeof document === 'undefined' || !document.hidden)
      const sessionId = props.sessionId
      const [state, setState] = useState(null)
      const [connection, setConnection] = useState('connecting') // connecting | open | unavailable
      const [hasFrame, setHasFrame] = useState(false)
      const [focused, setFocused] = useState(false)
      const [address, setAddress] = useState(null) // Text being edited; null shows the page's URL.
      const [prompt, setPrompt] = useState('')
      const [error, setError] = useState(null)
      const imgRef = useRef(null)
      const surfaceRef = useRef(null)
      const sizeRef = useRef(null) // The frame's CSS size: the page's viewport.

      const showError = useCallback((message) => setError(message), [])
      const send = useMemo(() => createSender(sessionId, showError), [sessionId, showError])

      useEffect(() => {
        if (!error) return undefined
        const timer = setTimeout(() => setError(null), 5000)
        return () => clearTimeout(timer)
      }, [error])

      // Pause the live screencast while the browser tab itself is backgrounded or minimized.
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const onVisibility = () => setPageVisible(!document.hidden)
        document.addEventListener('visibilitychange', onVisibility)
        return () => document.removeEventListener('visibilitychange', onVisibility)
      }, [])

      // Follow the session's tab while the panel and browser tab are on screen.
      useEffect(() => {
        if (!visible || !pageVisible) return undefined
        const source = new EventSource(`${LIVE}?session=${encodeURIComponent(sessionId)}`)
        source.onopen = () => setConnection('open')
        source.onerror = () => setConnection('connecting')
        source.onmessage = (event) => {
          let message
          try { message = JSON.parse(event.data) } catch { return }
          if (message.type === 'frame') {
            if (imgRef.current) imgRef.current.src = `data:image/jpeg;base64,${message.data}`
            sizeRef.current = { width: message.width, height: message.height }
            setHasFrame(true)
          } else if (message.type === 'state') {
            setConnection('open')
            setState(message)
            if (message.current < 0) setHasFrame(false)
          } else if (message.type === 'unavailable') {
            setConnection('unavailable')
          }
        }
        return () => source.close()
      }, [visible, pageVisible, sessionId])

      // The sidebar's refresh shortcut reloads the page.
      useEffect(() => {
        const bind = info.tab.actions && info.tab.actions.bindCommands
        return typeof bind === 'function' ? bind({ refresh: () => send({ kind: 'reload' }) }) : undefined
      }, [info.tab.actions, send])

      // Page coordinates (CSS pixels of its viewport) of a pointer event, through the letterboxed frame.
      const toPage = (e) => {
        const img = imgRef.current
        const size = sizeRef.current
        if (!img || !size || !size.width || !size.height) return null
        const r = img.getBoundingClientRect()
        const scale = Math.min(r.width / size.width, r.height / size.height)
        const left = r.left + (r.width - size.width * scale) / 2
        const top = r.top + (r.height - size.height * scale) / 2
        const x = (e.clientX - left) / scale
        const y = (e.clientY - top) / scale
        return x < 0 || y < 0 || x > size.width || y > size.height ? null : { x, y }
      }

      const live = state && state.current >= 0

      // The wheel needs a non-passive listener to keep the sidebar from scrolling instead.
      useEffect(() => {
        const surface = surfaceRef.current
        if (!surface) return undefined
        const onWheel = (e) => {
          const point = toPage(e)
          if (!point) return
          e.preventDefault()
          const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? surface.clientHeight : 1
          send({ kind: 'wheel', ...point, deltaX: e.deltaX * unit, deltaY: e.deltaY * unit, modifiers: modifiers(e) })
        }
        surface.addEventListener('wheel', onWheel, { passive: false })
        return () => surface.removeEventListener('wheel', onWheel)
      }, [send, live])

      const mouse = (type) => (e) => {
        if (!live) return
        const point = toPage(e)
        if (type === 'down') {
          surfaceRef.current && surfaceRef.current.focus({ preventScroll: true })
          if (point) e.currentTarget.setPointerCapture(e.pointerId)
        }
        if (!point) return
        e.preventDefault()
        send({
          kind: 'mouse', type, ...point,
          button: type === 'move' ? (e.buttons & 1 ? 'left' : e.buttons & 2 ? 'right' : e.buttons & 4 ? 'middle' : 'none') : (BUTTON[e.button] || 'left'),
          buttons: e.buttons, clickCount: type === 'move' ? 0 : Math.max(1, e.detail || 1), modifiers: modifiers(e),
        })
      }

      const onKey = (type) => (e) => {
        if (!live || e.nativeEvent.isComposing) return
        const shortcut = e.ctrlKey || e.metaKey
        if (shortcut && (e.key === 'v' || e.key === 'V')) return // Let the paste event bring the clipboard's text.
        e.preventDefault()
        e.stopPropagation()
        const text = type === 'down' ? (e.key === 'Enter' ? '\r' : e.key.length === 1 && !shortcut ? e.key : undefined) : undefined
        send({ kind: 'key', type, key: e.key, code: e.code, keyCode: e.keyCode, text, modifiers: modifiers(e), location: e.location })
      }

      const onPaste = (e) => {
        if (!live) return
        const text = e.clipboardData && e.clipboardData.getData('text/plain')
        e.preventDefault()
        if (text) send({ kind: 'text', text })
      }

      const current = live ? state.tabs[state.current] : null
      const navigate = (e) => {
        e.preventDefault()
        const url = (address || '').trim()
        if (!url) return
        send({ kind: 'navigate', url })
        setAddress(null)
      }

      let tone = 'idle'
      let label = 'Connecting…'
      if (connection === 'unavailable') { tone = 'off'; label = 'The browser is not running' }
      else if (connection === 'open' && state) {
        if (!live) { label = 'No page open in this session yet' }
        else if (state.busy) { tone = 'busy'; label = 'The agent is using this page' }
        else if (state.loading) { tone = 'busy'; label = 'Loading…' }
        else { tone = 'live'; label = 'Live' }
      }
      const hint = !live ? '' : focused ? 'Keys and paste go to the page' : 'Click the page to use it'

      const dialog = state && state.dialog
      return h('div', { className: 'ba-root' },
        h('form', { className: 'ba-toolbar', onSubmit: navigate },
          h('button', { type: 'button', className: 'ba-tool', title: 'Back', disabled: !live, onClick: () => send({ kind: 'back' }) }, h(BackIcon)),
          h('button', { type: 'button', className: 'ba-tool', title: 'Forward', disabled: !live, onClick: () => send({ kind: 'forward' }) }, h(ForwardIcon)),
          h('button', { type: 'button', className: 'ba-tool', title: 'Reload', disabled: !live, onClick: () => send({ kind: 'reload' }) }, h(ReloadIcon)),
          h('input', {
            className: 'ba-address', spellCheck: false, autoComplete: 'off', 'aria-label': 'Address',
            placeholder: 'Enter an address to open it in the agent\u2019s browser',
            value: address !== null ? address : current ? current.url : '',
            onFocus: (e) => { setAddress(e.target.value); e.target.select() },
            onChange: (e) => setAddress(e.target.value),
            onBlur: () => setAddress(null),
            onKeyDown: (e) => { if (e.key === 'Escape') { setAddress(null); e.currentTarget.blur() } },
          }),
          state && state.tabs.length > 1 && h('select', {
            className: 'ba-tabs', 'aria-label': 'Tab', value: state.current,
            onChange: (e) => send({ kind: 'select', index: Number(e.target.value) }),
          }, state.tabs.map((tab, index) => h('option', { key: index, value: index }, `${index}: ${tab.title || hostOf(tab.url) || 'New tab'}`)))),
        h('div', { className: 'ba-status', role: 'status' },
          h('span', { className: 'ba-dot', 'data-tone': tone }),
          h('span', null, label),
          h('span', { className: 'ba-hint' }, hint)),
        dialog && h('form', {
          className: 'ba-banner',
          onSubmit: (e) => { e.preventDefault(); send({ kind: 'dialog', accept: true, promptText: dialog.type === 'prompt' ? prompt : undefined }) },
        },
          h('span', null, `The page asks (${dialog.type}): ${dialog.message}`),
          dialog.type === 'prompt' && h('input', { value: prompt, placeholder: dialog.defaultPrompt, onChange: (e) => setPrompt(e.target.value) }),
          h('button', { type: 'submit', className: 'ba-button' }, 'OK'),
          dialog.type !== 'alert' && h('button', { type: 'button', className: 'ba-button', onClick: () => send({ kind: 'dialog', accept: false }) }, 'Cancel')),
        error && h('div', { className: 'ba-error', role: 'alert' }, error),
        h('div', {
          ref: surfaceRef, className: 'ba-surface', tabIndex: live ? 0 : -1, 'data-focused': focused && live ? 'true' : 'false',
          'aria-label': current ? `Page: ${current.title || current.url}` : TITLE,
          onPointerDown: mouse('down'), onPointerUp: mouse('up'), onPointerMove: mouse('move'),
          onContextMenu: (e) => { if (live) e.preventDefault() },
          onKeyDown: onKey('down'), onKeyUp: onKey('up'), onPaste,
          onFocus: () => setFocused(true), onBlur: () => setFocused(false),
        },
          h('img', { ref: imgRef, className: 'ba-frame', alt: '', draggable: false, style: { display: live && hasFrame ? 'block' : 'none' } }),
          !(live && hasFrame) && h('div', { className: 'ba-empty' },
            connection === 'unavailable'
              ? 'The browse-anything server is not reachable. It starts with DSH; check Settings \u2192 Plugins if it failed.'
              : live ? 'Waiting for the page\u2026'
                : 'When the agent browses in this session, its page shows up here. You can click, scroll and type in it, for example to sign in. You can also open a page yourself from the address bar.')))
    }

    /** Open the panel when the session on screen starts browsing: once per session and page load. */
    function autoOpen(inner) {
      const sidebar = inner.get('sidebarRight')
      let enabled = true
      const handled = new Set() // Sessions whose panel was opened (or already open): a closed panel stays closed.
      const pending = new Set() // Sessions that browsed while off screen.

      const onScreen = () => (sidebar.mounted && typeof sidebar.mounted.getSnapshot === 'function' ? sidebar.mounted.getSnapshot() : undefined)
      const open = (session) => {
        if (!enabled || handled.has(session)) return
        if (onScreen() !== session) { pending.add(session); return }
        pending.delete(session)
        handled.add(session)
        const open = typeof sidebar.tabsIn === 'function' ? sidebar.tabsIn(session) : []
        if (open.some((tab) => tab.kind === KIND)) return
        // Opening a tab focuses its pane; give focus back to where the user was typing (the composer).
        const focus = document.activeElement
        try {
          sidebar.openTab(KIND)
        } catch (error) {
          console.warn('[browse-anything] could not open the Agent browser panel', error)
          return
        }
        if (focus && focus !== document.body) {
          const restore = () => { if (document.contains(focus) && document.activeElement !== focus) focus.focus({ preventScroll: true }) }
          requestAnimationFrame(() => requestAnimationFrame(restore))
        }
      }

      inner.effect(() => {
        const source = new EventSource(ACTIVITY)
        source.onmessage = (event) => {
          let message
          try { message = JSON.parse(event.data) } catch { return }
          if (message.type === 'hello') enabled = message.autoOpen !== false
          else if (message.type === 'activity' && message.session) open(String(message.session))
        }
        const unsubscribe = sidebar.mounted && typeof sidebar.mounted.subscribe === 'function'
          ? sidebar.mounted.subscribe(() => { const session = onScreen(); if (session && pending.has(session)) open(session) })
          : undefined
        return () => {
          source.close()
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, 'browse-anything.auto-open')
    }

    function registerPanel(inner) {
      const tabs = inner.get('sidebarRightTabs')
      const slots = inner.get('slots')
      inner.effect(() => tabs.register({
        id: KIND,
        kind: KIND,
        title: () => TITLE,
        guide: [{
          id: KIND, order: 45, icon: GlobeIcon, title: () => TITLE,
          description: () => 'Watch the agent browse, and click or type in its page',
        }],
      }), 'browse-anything.tab-type')
      inner.effect(() => slots.inject('sidebar.right.pane.tab', () =>
        slots.register({ name: 'sidebar.right.pane.tab', key: KIND }, AgentBrowser)), 'browse-anything.tab-body')
    }

    function apply(ctx) {
      ctx.effect(() => ensureStyle(), 'browse-anything.style')
      ctx.inject(['sidebarRightTabs', 'slots'], registerPanel)
      ctx.inject(['sidebarRight'], autoOpen)
    }

    exports.name = 'browse-anything'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
