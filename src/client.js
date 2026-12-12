window.__ModuleLoader__.load({
  id: 'dsh-session-ledger',
  factory(require) {
    const { createElement: h } = require('react')
    const panel = 'dsh-session-ledger'
    const language = () => (document.documentElement.lang || navigator.language).startsWith('zh') ? 'zh' : 'en'
    const label = () => language() === 'zh' ? '记忆账本' : 'Session Ledger'

    function LedgerPanel({ onLoad }) {
      const url = new URL('./dsh-session-ledger/', document.baseURI)
      url.searchParams.set('lang', language())
      return h('iframe', {
        title: label(), src: url.href, onLoad,
        style: { display: 'block', width: '100%', height: '100%', minHeight: 0, border: 0 },
      })
    }

    function Book({ size = 20 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: 'M5 19V6a3 3 0 0 1 3-3h11v18H7a2 2 0 1 1 0-4h12M11 3v8l2.5-1.8L16 11V3' }))
    }

    return {
      inject: ['slots', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        // Listen only on the panel document. Recheck current membership before
        // asking Harness to select the conversation, including for old memories.
        const onLoad = ({ currentTarget }) => {
          currentTarget.contentDocument.addEventListener('ledger-open', event => {
            const { workspace, sessionId } = event.detail
            const items = ctx.get('workspaces').list.getSnapshot().items
            const item = items.find(row => row.workspaceId === workspace)
            if (!item?.sessionIds.includes(sessionId)) return
            ctx.get('uiWorkspace').openSession(sessionId)
            event.preventDefault()
          })
        }
        const mount = (name, props, component) => ctx.effect(() => ctx.slots.inject(name,
          () => ctx.slots.register({ name, ...props }, component)), 'Session Ledger ' + name)
        mount('main', { key: panel }, () => h(LedgerPanel, { onLoad }))
        mount('sidebar.panellist', { id: panel, label, order: 28 }, Book)
      },
    }
  },
})
